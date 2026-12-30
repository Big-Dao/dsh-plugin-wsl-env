//! Shipped native in-distro agent binary (`dsh-wsl-agent`, ADR 0002).
//!
//! Static musl binary implementing the v7 stdio line protocol (`HELLO`,
//! `PING`, `SHUTDOWN`, `SETENV`, `EXEC`, `KILL`, `FS`, `FSB`) with concurrent
//! command execution, per-request process groups (`setsid`), and atomic
//! ext4 filesystem operations.
use std::collections::HashMap;
use std::ffi::{CString, OsString};
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::ffi::{OsStrExt, OsStringExt};
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, PoisonError};
use std::thread;
use std::time::{Duration, Instant};

use base64::engine::general_purpose::STANDARD;
use base64::Engine as _;
use sha2::{Digest, Sha256};
/// The largest read window a host may request. Whole reads are chunked at the
/// host's `FS_READ_CHUNK_BYTES` (1 MiB); a much larger frame is a broken or
/// hostile request, and allocating it blindly would abort the agent.
const MAX_READ_BYTES: usize = 16 * 1024 * 1024;

/// Decode a protocol field that MUST be well-formed: a malformed value is
/// refused, never turned into an empty word the command would then run with
/// (the shell agent's `b64dec_strict` contract).
fn b64_decode_strict(text: &str) -> Option<Vec<u8>> {
    STANDARD.decode(text).ok()
}

/// The most argv words, batch ops or op arguments one frame may declare. The
/// host bounds a frame by bytes already; the cap keeps a malformed count from
/// reserving gigabytes before the first line is even read.
const MAX_FRAME_ITEMS: usize = 4096;

fn frame_item_count(text: Option<&str>) -> Option<usize> {
    match text.and_then(|v| v.parse::<usize>().ok()) {
        Some(n) if n <= MAX_FRAME_ITEMS => Some(n),
        _ => None,
    }
}

/// The shell agent's `valid_mode` contract: strictly three or four octal
/// digits (`/^[0-7]{3,4}$/`), so a raw mode string like `644; rm ...` or the
/// five-digit `07777` is refused before anything is staged or moved.
fn is_octal_mode(text: &str) -> bool {
    (3..=4).contains(&text.len()) && text.bytes().all(|byte| (b'0'..=b'7').contains(&byte))
}

/// A POSIX environment variable name, as `Command::envs` requires: anything
/// else would fail every later EXEC with `InvalidInput`.
fn is_env_name(text: &str) -> bool {
    let mut chars = text.chars();
    match chars.next() {
        Some(first) if first == '_' || first.is_ascii_alphabetic() => {}
        _ => return false,
    }
    chars.all(|c| c == '_' || c.is_ascii_alphanumeric())
}

/// Shell-reserved variable names refused by SETENV on both agents (they would
/// alter a child shell's parsing/state rather than behave as plain env data).
fn is_reserved_setenv_key(key: &str) -> bool {
    matches!(key, "IFS" | "PWD" | "OLDPWD" | "SHELLOPTS" | "BASHOPTS")
}

fn is_setenv_key(key: &str) -> bool {
    is_env_name(key) && !is_reserved_setenv_key(key)
}

/// A SETENV value must never carry NUL: an embedded NUL makes `Command` fail
/// `spawn` with `InvalidInput`, poisoning every later EXEC on this resident.
fn is_valid_setenv_value(bytes: &[u8]) -> bool {
    !bytes.contains(&0)
}

fn b64_encode(data: &[u8]) -> String {
    STANDARD.encode(data)
}

type Out = Arc<Mutex<()>>;

struct ActiveRequest {
    cancelled: Arc<AtomicBool>,
    pgid: Option<i32>,
}

type Active = Arc<Mutex<HashMap<String, ActiveRequest>>>;

struct RequestGuard {
    active: Active,
    id: String,
}

impl Drop for RequestGuard {
    fn drop(&mut self) {
        self.active.lock().unwrap_or_else(PoisonError::into_inner).remove(&self.id);
    }
}

fn write_line(out: &Out, line: &str) {
    let _guard = out.lock().unwrap_or_else(PoisonError::into_inner);
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(line.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

fn read_bounded<R: Read + AsRawFd>(mut reader: R, cap: usize, finished: Arc<AtomicBool>) -> (Vec<u8>, bool) {
    let raw_fd = reader.as_raw_fd();
    // SAFETY: `reader` owns this open fd for the duration of the call.
    let flags = unsafe { libc::fcntl(raw_fd, libc::F_GETFL) };
    if flags < 0 {
        return (Vec::new(), false);
    }
    if unsafe { libc::fcntl(raw_fd, libc::F_SETFL, flags | libc::O_NONBLOCK) } < 0 {
        return (Vec::new(), false);
    }
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut cut = false;
    let mut remaining = None;
    loop {
        if remaining.is_none() && finished.load(Ordering::Acquire) {
            let mut available: libc::c_int = 0;
            if unsafe { libc::ioctl(raw_fd, libc::FIONREAD, &mut available) } < 0 {
                break;
            }
            remaining = Some(available.max(0) as usize);
        }
        let limit = remaining.unwrap_or(chunk.len()).min(chunk.len());
        if limit == 0 {
            break;
        }
        match reader.read(&mut chunk[..limit]) {
            Ok(0) => break,
            Ok(n) => {
                if let Some(left) = remaining.as_mut() {
                    *left -= n;
                }
                if cap == 0 {
                    // Product contract: zero means unlimited. The host frame
                    // ceiling (MAX_FRAME_BYTES) remains the transport hard wall;
                    // this reader must not invent a smaller, inconsistent agent
                    // limit or set `cut` for an unlimited stream.
                    buffer.extend_from_slice(&chunk[..n]);
                } else if buffer.len() < cap {
                    // Once the budget is full the pipe is still DRAINED: a
                    // writer that blocks on a full pipe would hang the child
                    // (and the request) after the cut.
                    let take = n.min(cap - buffer.len());
                    buffer.extend_from_slice(&chunk[..take]);
                    if take < n {
                        cut = true;
                    }
                } else {
                    cut = true;
                }
            }
            Err(error) if error.kind() == io::ErrorKind::WouldBlock => {
                if finished.load(Ordering::Acquire) {
                    // The child has exited, so no new writer bytes are coming
                    // from it — but its last writes may already sit in the pipe
                    // buffer. Re-run the loop-top FIONREAD snapshot (via
                    // `remaining = None`) instead of breaking past it; only a
                    // WouldBlock AFTER that snapshot is drained is a dead end.
                    if remaining.is_some() {
                        break;
                    }
                    continue;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (buffer, cut)
}

fn signal_group(pgid: i32, signal: libc::c_int) {
    if pgid <= 0 {
        return;
    }
    // SAFETY: positive `pgid` becomes `-pgid`, targeting the process group.
    unsafe {
        let _ = libc::kill(-pgid, signal);
    }
}

fn cancel_group(active: &Active, id: &str, pgid: i32) {
    {
        let requests = active.lock().unwrap_or_else(PoisonError::into_inner);
        if requests.get(id).and_then(|request| request.pgid) != Some(pgid) {
            return;
        }
        signal_group(pgid, libc::SIGTERM);
    }
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(3000));
        // The leader may have exited on TERM well before the grace ends; a
        // descendant that ignores TERM is still in the captured group and
        // must get the KILL. The shell agent's detached killee behaves the
        // same way. Checking the active map here used to skip the KILL once
        // the leader cleared its pgid.
        signal_group(pgid, libc::SIGKILL);
    });
}

/// Whether an optional FS/EXEC deadline has passed.
fn timed_out(deadline: Option<Instant>) -> bool {
    deadline.is_some_and(|at| Instant::now() >= at)
}

/// The structured refusal an expired FS request answers with.
fn timeout_error() -> (String, String) {
    ("io".to_string(), "request timed out".to_string())
}

/// A bounded request deadline. Huge timeout args are clamped instead of
/// overflowing `Instant`; the host's own maximum is well below the clamp.
fn deadline_from(timeout_secs: u64) -> Option<Instant> {
    if timeout_secs == 0 {
        None
    } else {
        Some(Instant::now() + Duration::from_secs(timeout_secs.min(86_400)))
    }
}

/// How long the cancelled child is given to die before its request gives up
/// on reaping it. Covers `cancel_group`'s TERM→KILL grace with room for the
/// kernel to act, and is far below the host's own request deadlines.
const CANCEL_REAP_LIMIT: Duration = Duration::from_secs(30);

/// Reap a cancelled child, but only for so long.
///
/// A synchronous `wait()` here had no bound. `cancel_group` sends TERM and,
/// three seconds on, KILL, but a child in an uninterruptible kernel wait
/// (hung 9p/NFS) cannot act on either until its syscall returns, so `wait()`
/// blocked for as long as the hang lasted: the request thread never finished,
/// its `RequestGuard` never dropped, the active map never emptied and the
/// lease watchdog never saw the agent go idle, so it never expired
/// (#176 item 3).
///
/// Polls `try_wait` for at most `limit` and returns the real status when the
/// child exits in time. A child still running at the limit is left to the
/// kernel: its status is `None`, the caller reports the request as timed out
/// either way, and the orphan is reaped by init when it finally dies.
fn wait_bounded(child: &mut std::process::Child, limit: Duration) -> Option<std::process::ExitStatus> {
    let give_up_at = Instant::now() + limit;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Some(status),
            Ok(None) if Instant::now() < give_up_at => thread::sleep(Duration::from_millis(10)),
            _ => return None,
        }
    }
}

/// Wait for the mutation lock while honoring cancellation and the request
/// deadline. `Mutex::lock` blocked forever behind a slow write, so a timed-out
/// FS/FSB frame could never answer.
fn lock_fs<'a>(
    lock: &'a Mutex<()>,
    deadline: Option<Instant>,
    cancelled: &Arc<AtomicBool>,
) -> Result<std::sync::MutexGuard<'a, ()>, (String, String)> {
    loop {
        match lock.try_lock() {
            Ok(guard) => return Ok(guard),
            Err(std::sync::TryLockError::Poisoned(poisoned)) => return Ok(poisoned.into_inner()),
            Err(std::sync::TryLockError::WouldBlock) => {
                if cancelled.load(Ordering::Acquire) {
                    return Err(("io".to_string(), "request cancelled".to_string()));
                }
                if timed_out(deadline) {
                    return Err(timeout_error());
                }
                thread::sleep(Duration::from_millis(10));
            }
        }
    }
}

fn exit_code(status: std::process::ExitStatus) -> i32 {
    use std::os::unix::process::ExitStatusExt;
    status.code().unwrap_or_else(|| 128 + status.signal().unwrap_or(0))
}


fn reason_for(error: &std::io::Error) -> &'static str {
    match error.kind() {
        io::ErrorKind::NotFound => "notfound",
        io::ErrorKind::PermissionDenied => "perm",
        io::ErrorKind::AlreadyExists => "exists",
        _ => match error.raw_os_error() {
            Some(20) => "notdir",
            Some(40) => "loop",
            _ => "io",
        },
    }
}

fn fs_fail(out: &Out, id: &str, reason: &str, message: &str) {
    // Protocol 7: the structured FSERR line carries the reason and message
    // directly; the host maps the reason onto its FsErrorCode vocabulary
    // without sniffing the RES's stderr.
    write_line(out, &format!("FSERR|{id}|{reason}|{}", b64_encode(message.as_bytes())));
}

fn stat_record(path: &Path, follow: bool) -> Result<String, (String, String)> {
    let metadata = if follow { fs::metadata(path) } else { fs::symlink_metadata(path) };
    match metadata {
        Ok(m) => {
            let ft = m.file_type();
            let kind = if ft.is_file() {
                "f"
            } else if ft.is_dir() {
                "d"
            } else if ft.is_symlink() {
                "l"
            } else if ft.is_fifo() {
                "p"
            } else if ft.is_socket() {
                "s"
            } else if ft.is_block_device() {
                "b"
            } else if ft.is_char_device() {
                "c"
            } else {
                "o"
            };
            let mode = m.permissions().mode() & 0o7777;
            Ok(format!(
                "{}\t{:o}\t{}\t{}\t{}\t{}.{:09}\t{}.{:09}",
                kind,
                mode,
                m.size(),
                m.dev(),
                m.ino(),
                m.mtime(),
                m.mtime_nsec(),
                m.ctime(),
                m.ctime_nsec()
            ))
        }
        Err(error) => Err((
            reason_for(&error).to_string(),
            format!("cannot stat \"{}\": {error}", path.display()),
        )),
    }
}

fn version_of(path: &Path) -> Option<String> {
    let m = fs::symlink_metadata(path).ok()?;
    Some(format!(
        "{}:{}:{}:{}{:09}:{}{:09}",
        m.dev(),
        m.ino(),
        m.size(),
        m.mtime(),
        m.mtime_nsec(),
        m.ctime(),
        m.ctime_nsec()
    ))
}


fn list_records(directory: &Path) -> Result<Vec<u8>, (String, String)> {
    let resolved = fs::canonicalize(directory).map_err(|error| {
        (reason_for(&error).to_string(), format!("cannot list \"{}\": {error}", directory.display()))
    })?;
    let entries = fs::read_dir(&resolved).map_err(|error| {
        (reason_for(&error).to_string(), format!("cannot list \"{}\": {error}", directory.display()))
    })?;
    let mut output = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| (reason_for(&error).to_string(), format!("cannot list \"{}\": {error}", directory.display())))?;
        let path = entry.path();
        let metadata = match fs::symlink_metadata(&path) {
            Ok(metadata) => metadata,
            // The entry was created and removed again between the directory
            // read and this stat — a build output directory, a package manager
            // mid-install. It is simply not in the directory any more, which
            // makes a listing without it a true answer; failing the whole
            // listing turned a third of the listings of such a directory into
            // "notfound" while the directory itself never went away.
            Err(error) if error.kind() == io::ErrorKind::NotFound => continue,
            Err(error) => {
                return Err((reason_for(&error).to_string(), format!("cannot list \"{}\": {error}", directory.display())));
            }
        };
        let file_type = metadata.file_type();
        let kind = if file_type.is_file() {
            "f"
        } else if file_type.is_dir() {
            "d"
        } else if file_type.is_symlink() {
            "l"
        } else if file_type.is_fifo() {
            "p"
        } else if file_type.is_socket() {
            "s"
        } else if file_type.is_block_device() {
            "b"
        } else if file_type.is_char_device() {
            "c"
        } else {
            "o"
        };
        // The path rides as raw bytes: a Linux name may hold any non-NUL byte,
        // and `to_string_lossy` would replace them before the host ever saw
        // the real name. TAB inside a name is safe — the record's path is the
        // last field and the host rejoins the tail.
        output.extend_from_slice(
            format!(
                "{}\t{}\t{}\t{}\t{}.{:09}\t{}.{:09}\t",
                kind,
                metadata.size(),
                metadata.dev(),
                metadata.ino(),
                metadata.mtime(),
                metadata.mtime_nsec(),
                metadata.ctime(),
                metadata.ctime_nsec(),
            )
            .as_bytes(),
        );
        output.extend_from_slice(path.as_os_str().as_bytes());
        output.push(0);
    }
    Ok(output)
}

fn resolve_path(path: &Path) -> Result<String, (String, String)> {
    if let Ok(resolved) = fs::canonicalize(path) {
        return Ok(resolved.to_string_lossy().into_owned());
    }
    let mut current = path.to_path_buf();
    let mut missing: Vec<String> = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(resolved) => {
                if missing.iter().any(|part| part == "..") {
                    return Err((
                        "notfound".to_string(),
                        format!("cannot resolve \"{}\": parent traversal crosses a missing directory", path.display()),
                    ));
                }
                let mut result = resolved.to_string_lossy().into_owned();
                for part in missing.iter().rev() {
                    if !result.ends_with('/') {
                        result.push('/');
                    }
                    result.push_str(part);
                }
                return Ok(result);
            }
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                let Some(name) = current.file_name() else {
                    return Err((reason_for(&error).to_string(), format!("cannot resolve \"{}\": {error}", path.display())));
                };
                missing.push(name.to_string_lossy().into_owned());
                if !current.pop() {
                    return Err((reason_for(&error).to_string(), format!("cannot resolve \"{}\": {error}", path.display())));
                }
            }
            Err(error) => {
                return Err((reason_for(&error).to_string(), format!("cannot resolve \"{}\": {error}", path.display())));
            }
        }
    }
}

/// How many bytes of a target's name ride in its staging directory's name:
/// enough to tie the directory to its target, and few enough that a
/// maximum-length file name still leaves room for the pid and the token.
const STAGING_BASE_BYTES: usize = 64;

/// The first at most {@link STAGING_BASE_BYTES} bytes of a name, cut on a
/// character boundary.
fn staging_base(base: &str) -> &str {
    let mut end = 0;
    for (index, character) in base.char_indices() {
        if index + character.len_utf8() > STAGING_BASE_BYTES {
            break;
        }
        end = index + character.len_utf8();
    }
    &base[..end]
}

/// Whether a process with this pid exists. `kill(pid, 0)` signals nothing: it
/// only answers the question, and every answer but `ESRCH` — including an
/// error this agent cannot interpret — counts as "exists", the safe side.
fn process_exists(pid: i32) -> bool {
    if pid <= 0 {
        return false;
    }
    // SAFETY: signal 0 performs only the existence/permission check.
    if unsafe { libc::kill(pid, 0) } == 0 {
        true
    } else {
        io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
    }
}

/// Remove this target's leftover staging directories whose creating process
/// is gone. A killed agent cannot clean up after itself, and its half-written
/// directory would sit in the target's directory forever and show up in
/// listings. The creator's pid is the second component of the name, so a
/// dead pid means an orphan; a live pid keeps its directory (pid reuse
/// included), and so does this agent's own pid, which may have another
/// request's staging in flight.
///
/// The name is the shell agent's — `.<base>.<pid>.<token>.tmpdir` — so each
/// agent's sweep recognises the other's leftovers.
fn sweep_staging(directory: &Path, base: &str) {
    let prefix = format!(".{}.", staging_base(base));
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(name) = name.to_str() else {
            continue;
        };
        let Some(middle) = name.strip_prefix(&prefix).and_then(|rest| rest.strip_suffix(".tmpdir")) else {
            continue;
        };
        let Some((pid, token)) = middle.split_once('.') else {
            continue;
        };
        if pid.is_empty() || !pid.bytes().all(|byte| byte.is_ascii_digit()) || token.is_empty() || token.contains('.') {
            continue;
        }
        let Ok(creator) = pid.parse::<i32>() else {
            continue;
        };
        if creator == std::process::id() as i32 || process_exists(creator) {
            continue;
        }
        let _ = fs::remove_dir_all(entry.path());
    }
}

fn create_staging(directory: &Path, base: &str) -> io::Result<std::path::PathBuf> {
    sweep_staging(directory, base);
    let mut random = File::open("/dev/urandom")?;
    for _ in 0..16 {
        let mut bytes = [0u8; 16];
        random.read_exact(&mut bytes)?;
        let token: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
        let staging = directory.join(format!(".{}.{}.{token}.tmpdir", staging_base(base), std::process::id()));
        match fs::DirBuilder::new().mode(0o700).create(&staging) {
            Ok(()) => {
                // Restore 0700 after creation so a restrictive umask (e.g. 200)
                // cannot strip the owner write bit needed to stage content.
                if let Err(error) = fs::set_permissions(&staging, fs::Permissions::from_mode(0o700)) {
                    let _ = fs::remove_dir(&staging);
                    return Err(error);
                }
                return Ok(staging);
            }
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => continue,
            Err(error) => return Err(error),
        }
    }
    Err(io::Error::new(io::ErrorKind::AlreadyExists, "cannot allocate staging directory"))
}

/// Move a file by renaming it, when the kernel allows that.
///
/// The caller has already verified both version guards. A no-replace move
/// uses `renameat2(RENAME_NOREPLACE)`, so a destination that appeared since
/// the guard fails with `exists` instead of being replaced; the requested
/// mode is applied to the moved file itself, as the copy applied it to its
/// new file. `Ok(false)` is "not this way": the two paths are on different
/// filesystems, or this filesystem lacks the flag — a cross-filesystem move
/// has to copy, and a replace-rename needs nothing special.
fn rename_move(source: &Path, destination: &Path, mode: &str, no_replace: bool) -> Result<bool, (String, String)> {
    let failed = |error: &io::Error| {
        (reason_for(error).to_string(), format!("cannot move \"{}\" to \"{}\": {error}", source.display(), destination.display()))
    };
    let renamed = if no_replace {
        // The flag is refused as unsupported on some filesystems (and by the
        // kernel on old versions): `EINVAL`/`ENOSYS` are the cue to copy.
        const RENAME_NOREPLACE: libc::c_uint = 1;
        let src_c = CString::new(source.as_os_str().as_bytes())
            .map_err(|_| failed(&io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL")))?;
        let dst_c = CString::new(destination.as_os_str().as_bytes())
            .map_err(|_| failed(&io::Error::new(io::ErrorKind::InvalidInput, "path contains NUL")))?;
        // SAFETY: both pointers reference live NUL-terminated C strings for the syscall.
        let rc = unsafe {
            libc::syscall(
                libc::SYS_renameat2,
                libc::AT_FDCWD as libc::c_long,
                src_c.as_ptr(),
                libc::AT_FDCWD as libc::c_long,
                dst_c.as_ptr(),
                RENAME_NOREPLACE as libc::c_long,
            )
        };
        if rc == 0 {
            true
        } else {
            let error = io::Error::last_os_error();
            match error.raw_os_error() {
                Some(libc::EINVAL) | Some(libc::ENOSYS) | Some(libc::EXDEV) => return Ok(false),
                _ => return Err(failed(&error)),
            }
        }
    } else {
        match fs::rename(source, destination) {
            Ok(()) => true,
            Err(error) if error.kind() == io::ErrorKind::CrossesDevices => return Ok(false),
            Err(error) => return Err(failed(&error)),
        }
    };
    if renamed && mode != "-" {
        if let Ok(parsed) = u32::from_str_radix(mode, 8) {
            // lstat guard: chmod/set_permissions follows a symlink to its
            // target, and the move must only ever change the moved entry
            // itself, never an unrelated file the link points at.
            if fs::symlink_metadata(destination).map(|m| !m.file_type().is_symlink()).unwrap_or(false) {
                let _ = fs::set_permissions(destination, fs::Permissions::from_mode(parsed & 0o7777));
            }
        }
    }
    Ok(renamed)
}

/// Best-effort fsync of a directory after a rename, hard link, or unlink so
/// directory entries are as durable as file contents. Filesystems refusing
/// directory fsync degrade silently, matching `agent/wsl-agent.sh` (`sync -d`).
fn sync_dir(directory: &Path) {
    let dir = if directory.as_os_str().is_empty() { Path::new(".") } else { directory };
    let _ = File::open(dir).and_then(|entry| entry.sync_all());
}

fn fs_execute(
    op: &str,
    args: &[Vec<u8>],
    cancelled: &Arc<AtomicBool>,
    deadline: Option<Instant>,
) -> Result<Vec<u8>, (String, String)> {
    // One FS op: stat/lstat/read/write/list/realpath plus protocol 7's
    // delete/move. Returns the op's payload, or the (reason, message) the
    // structured FSERR/OK-BAD record carries.
    if cancelled.load(Ordering::Acquire) {
        return Err(("io".to_string(), "request cancelled".to_string()));
    }
    if timed_out(deadline) {
        return Err(timeout_error());
    }
    let text = |index: usize| -> String {
        args.get(index)
            .map(|v| String::from_utf8_lossy(v).into_owned())
            .unwrap_or_default()
    };
    // Path arguments are raw bytes end to end: a Linux name may hold any
    // non-NUL byte, and `from_utf8_lossy` would silently rename the target.
    // Error messages render them with `Path::display`, which is allowed to
    // lossy-decode — the syscall always sees the real bytes.
    let path_arg = |index: usize| -> std::path::PathBuf {
        args.get(index)
            .map(|v| std::path::PathBuf::from(OsString::from_vec(v.clone())))
            .unwrap_or_default()
    };
    match op {
        "stat" | "lstat" => {
            let path = path_arg(0);
            stat_record(&path, op == "stat").map(String::into_bytes)
        }
        "read" => {
            let path = path_arg(0);
            let pd = path.display();
            let offset_text = text(1);
            let max_text = text(2);
            let offset: u64 = if offset_text.bytes().all(|b| b.is_ascii_digit()) {
                offset_text
                    .parse()
                    .map_err(|_| ("protocol".to_string(), "fs read: offset is not a number".to_string()))?
            } else {
                return Err(("protocol".to_string(), "fs read: offset is not a number".to_string()));
            };
            let max: usize = if max_text.bytes().all(|b| b.is_ascii_digit()) {
                max_text
                    .parse()
                    .map_err(|_| ("protocol".to_string(), "fs read: max is not a number".to_string()))?
            } else {
                return Err(("protocol".to_string(), "fs read: max is not a number".to_string()));
            };
            if max == 0 {
                return Err(("protocol".to_string(), format!("fs read: max must be positive, got {max}")));
            }
            if max > MAX_READ_BYTES {
                return Err(("io".to_string(), format!("cannot read \"{pd}\": requested window {max} exceeds the {MAX_READ_BYTES}-byte cap")));
            }
            // A hinted read must open non-blocking and judge the opened fd.
            // A low-level read carrying a deadline gets the same guard so a
            // path swapped to a FIFO cannot pin this worker past its timeout.
            // Deadline-less historical reads keep the blocking streaming open.
            let hinted_regular = args.get(3).is_some_and(|value| value.as_slice() == b"regular");
            let enforce_regular = hinted_regular || deadline.is_some();
            let mut file = OpenOptions::new()
                .read(true)
                .custom_flags(if enforce_regular { libc::O_NONBLOCK } else { 0 })
                .open(&path)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{pd}\": {error}")))?;
            if enforce_regular
                && !file
                    .metadata()
                    .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{pd}\": {error}")))?
                    .is_file()
            {
                return Err(("io".to_string(), format!("cannot read \"{pd}\": not a regular file")));
            }
            file.seek(SeekFrom::Start(offset))
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{pd}\": {error}")))?;
            // Fill the window: one `read(2)` may return fewer bytes than asked
            // (9P/DrvFs/FUSE do, line-buffered pipes do), and the host reads
            // a short chunk as end-of-file — a silent truncation. Loop until
            // the window is full, the file ends, or an error other than EINTR.
            let mut buffer = vec![0u8; max];
            let mut filled = 0usize;
            while filled < max {
                match file.read(&mut buffer[filled..]) {
                    Ok(0) => break,
                    Ok(n) => filled += n,
                    Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                    Err(error) => {
                        return Err((reason_for(&error).to_string(), format!("cannot read \"{pd}\": {error}")));
                    }
                }
            }
            buffer.truncate(filled);
            Ok(buffer)
        }
        "write" => {
            let path = path_arg(0);
            let pd = path.display();
            let mode = text(1);
            let publish = text(2);
            let expected = text(3);
            let content = args.get(4).cloned().unwrap_or_default();
            let target = path.as_path();
            let (create_mode, exact_mode) = if mode == "-" {
                (None, None)
            } else if let Some(oct) = mode.strip_prefix('c') {
                if !is_octal_mode(oct) {
                    return Err(("io".to_string(), format!("cannot write \"{pd}\": invalid mode \"{mode}\"")));
                }
                let parsed = u32::from_str_radix(oct, 8).unwrap_or(0);
                if parsed > 0o777 {
                    return Err(("io".to_string(), format!("cannot write \"{pd}\": invalid mode \"{mode}\"")));
                }
                (Some(parsed), None)
            } else {
                if !is_octal_mode(&mode) {
                    return Err(("io".to_string(), format!("cannot write \"{pd}\": invalid mode \"{mode}\"")));
                }
                let parsed = u32::from_str_radix(&mode, 8).unwrap_or(0);
                (None, Some(parsed & 0o7777))
            };
            let directory = target.parent().unwrap_or_else(|| Path::new("."));
            if !directory.is_dir() {
                if let Err(error) = fs::create_dir(directory) {
                    if !directory.is_dir() {
                        return Err((reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}")));
                    }
                }
            }
            let base = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if base.is_empty() {
                return Err(("notfound".to_string(), "empty file name".to_string()));
            }
            let staging = create_staging(directory, &base)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}")))?;
            let temp = staging.join("content");
            let staged: Result<Option<u32>, io::Error> = (|| {
                let (mut file, final_mode) = if let Some(requested) = create_mode {
                    // Let the kernel mask `requested` with the process umask before
                    // restricting the staged file to owner-only while content writes.
                    let file = OpenOptions::new().write(true).create_new(true).mode(requested).open(&temp)?;
                    let masked = file.metadata()?.permissions().mode() & requested;
                    file.set_permissions(fs::Permissions::from_mode(0o600))?;
                    (file, Some(masked))
                } else {
                    let file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
                    (file, exact_mode)
                };
                file.write_all(&content)?;
                file.sync_all()?;
                Ok(final_mode)
            })();
            let final_mode = match staged {
                Ok(final_mode) => final_mode,
                Err(error) => {
                    let _ = fs::remove_dir_all(&staging);
                    return Err((reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}")));
                }
            };
            if let Some(target_mode) = final_mode {
                fs::set_permissions(&temp, fs::Permissions::from_mode(target_mode))
                    .map_err(|error| {
                        let _ = fs::remove_dir_all(&staging);
                        (reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}"))
                    })?;
            }
            if publish == "replace" && expected != "-" {
                let current = version_of(&path);
                if current.as_deref() != Some(expected.as_str()) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(("stale".to_string(), format!("cannot write \"{pd}\": file changed since it was read")));
                }
            }
            // Last cancellation check BEFORE the publish: a KILL that arrived
            // while this op queued on fs_lock is processed by the main loop
            // at its own pace, so the flag must be re-read here — publishing
            // a write the host cancelled is exactly the failure the
            // queued-cancel test exists to catch.
            if cancelled.load(Ordering::Acquire) {
                let _ = fs::remove_dir_all(&staging);
                return Err(("io".to_string(), "request cancelled".to_string()));
            }
            if timed_out(deadline) {
                let _ = fs::remove_dir_all(&staging);
                return Err(timeout_error());
            }
            let published = if publish == "no-replace" {
                if fs::symlink_metadata(&path).is_ok() {
                    Err(("exists".to_string(), format!("cannot write \"{pd}\": it already exists")))
                } else {
                    fs::hard_link(&temp, &path).map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}")))
                }
            } else {
                // lstat-based check: a real directory refuses EISDIR as `io`
                // (matching the shell agent's `mv -fT` guard), while a symlink
                // to a directory is replaced at the link itself, never followed.
                if fs::symlink_metadata(&path).map(|m| m.is_dir()).unwrap_or(false) {
                    Err(("io".to_string(), format!("cannot write \"{pd}\": is a directory")))
                } else {
                    fs::rename(&temp, &path).map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{pd}\": {error}")))
                }
            };
            let _ = fs::remove_dir_all(&staging);
            if published.is_ok() {
                sync_dir(directory);
            }
            published.map(|()| Vec::new())
        }
        "list" => {
            let path = path_arg(0);
            list_records(&path)
        }
        "realpath" => {
            let path = path_arg(0);
            resolve_path(&path).map(String::into_bytes)
        }
        "delete" => {
            let path = path_arg(0);
            let pd = path.display();
            let expected = text(1);
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => return Err(("stale".to_string(), format!("cannot delete \"{pd}\": file changed since it was read"))),
            };
            if metadata.is_dir() {
                return Err(("notdir".to_string(), format!("cannot delete \"{pd}\": not a regular file")));
            }
            if expected != "-" && version_of(&path).as_deref() != Some(expected.as_str()) {
                return Err(("stale".to_string(), format!("cannot delete \"{pd}\": file changed since it was read")));
            }
            fs::remove_file(&path)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot delete \"{pd}\": {error}")))?;
            sync_dir(path.parent().unwrap_or_else(|| Path::new(".")));
            Ok(Vec::new())
        }
        "move" => {
            let source = path_arg(0);
            let destination = path_arg(1);
            let sd = source.display();
            let dd = destination.display();
            let mode = text(2);
            let guard = text(3);
            let source_expected = text(4);
            let destination_expected = text(5);
            if mode != "-" && !is_octal_mode(&mode) {
                return Err(("io".to_string(), format!("cannot move \"{sd}\" to \"{dd}\": invalid mode \"{mode}\"")));
            }
            let metadata = match fs::symlink_metadata(&source) {
                Ok(metadata) => metadata,
                Err(_) => return Err(("stale".to_string(), format!("cannot move \"{sd}\": file changed since it was read"))),
            };
            if metadata.is_dir() {
                return Err(("notdir".to_string(), format!("cannot move \"{sd}\": not a regular file")));
            }
            if source_expected != "-" && version_of(&source).as_deref() != Some(source_expected.as_str()) {
                return Err(("stale".to_string(), format!("cannot move \"{sd}\": file changed since it was read")));
            }
            let target = destination.as_path();
            let directory = target.parent().unwrap_or_else(|| Path::new("."));
            match fs::symlink_metadata(&destination) {
                Ok(existing) => {
                    if existing.is_dir() {
                        return Err(("notdir".to_string(), format!("cannot move \"{sd}\" to \"{dd}\": not a regular file")));
                    }
                    if destination_expected != "-" && version_of(&destination).as_deref() != Some(destination_expected.as_str()) {
                        return Err(("stale".to_string(), format!("cannot move \"{sd}\" to \"{dd}\": file changed since it was read")));
                    }
                }
                Err(_) => {
                    if destination_expected != "-" {
                        return Err(("stale".to_string(), format!("cannot move \"{sd}\" to \"{dd}\": file no longer exists")));
                    }
                }
            }
            // Same filesystem: the rename IS the move. The inode changes
            // directory, nothing is copied or rewritten, and the lock is held
            // for microseconds instead of the copy's whole length — a 256 MiB
            // move used to copy 256 MiB under `fs_lock`, with every FS frame
            // behind it waiting. `None` means the kernel declined (another
            // filesystem, or a filesystem without the no-replace flag) and
            // the copy below is the move.
            match rename_move(&source, &destination, &mode, guard == "no-replace") {
                Ok(true) => {
                    sync_dir(directory);
                    let source_dir = source.parent().unwrap_or_else(|| Path::new("."));
                    if source_dir != directory {
                        sync_dir(source_dir);
                    }
                    // lstat (not stat): the post-move record describes the
                    // moved entry itself, so a moved symlink — including a
                    // dangling one — reports its real link metadata instead of
                    // failing with notfound after the rename already committed.
                    return stat_record(&destination, false).map(String::into_bytes);
                }
                Ok(false) => {}
                Err((reason, message)) => return Err((reason, message)),
            }
            let dbase = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let staging = create_staging(directory, &dbase)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{sd}\": {error}")))?;
            let temp = staging.join("content");
            let staged = (|| -> io::Result<()> {
                let mut src_file = OpenOptions::new()
                    .read(true)
                    .custom_flags(libc::O_NONBLOCK)
                    .open(&source)?;
                if !src_file.metadata()?.is_file() {
                    return Err(io::Error::new(io::ErrorKind::InvalidInput, "not a regular file"));
                }
                let mut dst_file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
                let mut buffer = [0u8; 256 * 1024];
                loop {
                    if cancelled.load(Ordering::Acquire) {
                        return Err(io::Error::other("request cancelled"));
                    }
                    if timed_out(deadline) {
                        return Err(io::Error::new(io::ErrorKind::TimedOut, "request timed out"));
                    }
                    let read = src_file.read(&mut buffer)?;
                    if read == 0 {
                        break;
                    }
                    dst_file.write_all(&buffer[..read])?;
                }
                dst_file.sync_all()?;
                // Best-effort, matching the shell agent's `chmod ... || :` on
                // the published move and rename_move's ignored set_permissions:
                // the move already happened by publish time, so a refused
                // chmod must not report a failed move.
                if mode != "-" {
                    if let Ok(parsed) = u32::from_str_radix(&mode, 8) {
                        let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(parsed & 0o7777));
                    }
                }
                Ok(())
            })();
            if let Err(error) = staged {
                let _ = fs::remove_dir_all(&staging);
                return Err((reason_for(&error).to_string(), format!("cannot move \"{sd}\": {error}")));
            }
            // Re-verify the destination guard right before publication: the
            // check above ran before the whole copy, so a concurrent change
            // during staging could otherwise be overwritten.
            if destination_expected != "-" {
                let current = version_of(&destination);
                if current.as_deref() != Some(destination_expected.as_str()) {
                    let _ = fs::remove_dir_all(&staging);
                    let message = if current.is_none() {
                        format!("cannot move \"{sd}\" to \"{dd}\": file no longer exists")
                    } else {
                        format!("cannot move \"{sd}\" to \"{dd}\": file changed since it was read")
                    };
                    return Err(("stale".to_string(), message));
                }
            }
            // Same pre-publish cancellation check as the write arm.
            if cancelled.load(Ordering::Acquire) {
                let _ = fs::remove_dir_all(&staging);
                return Err(("io".to_string(), "request cancelled".to_string()));
            }
            if timed_out(deadline) {
                let _ = fs::remove_dir_all(&staging);
                return Err(timeout_error());
            }
            let published = if guard == "no-replace" {
                if fs::symlink_metadata(&destination).is_ok() {
                    Err(("exists".to_string(), format!("cannot move \"{sd}\" to \"{dd}\": it already exists")))
                } else {
                    fs::hard_link(&temp, &destination).map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{sd}\" to \"{dd}\": {error}")))
                }
            } else {
                fs::rename(&temp, &destination).map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{sd}\" to \"{dd}\": {error}")))
            };
            let _ = fs::remove_dir_all(&staging);
            published?;
            sync_dir(directory);
            let mut payload = stat_record(&destination, false)?;
            match fs::remove_file(&source) {
                Ok(()) => sync_dir(source.parent().unwrap_or_else(|| Path::new("."))),
                Err(error) => {
                    payload.push('\n');
                    payload.push_str(&format!("SRCFAIL|{}|{}", reason_for(&error), b64_encode(format!("cannot remove \"{sd}\": {error}").as_bytes())));
                }
            }
            Ok(payload.into_bytes())
        }
        _ => Err(("protocol".to_string(), format!("unknown fs op: {op}"))),
    }
}

/// Whether an FS op changes anything. These and only these take `fs_lock`.
fn is_mutation(op: &str) -> bool {
    matches!(op, "write" | "delete" | "move")
}

fn handle_fs(
    id: String,
    op: String,
    timeout_secs: u64,
    args: Vec<Vec<u8>>,
    out: Out,
    fs_lock: Arc<Mutex<()>>,
    active: Active,
    cancelled: Arc<AtomicBool>,
) {
    let _guard = RequestGuard { active, id: id.clone() };
    // The ACK reports the DEQUEUE and nothing else: the host arms its
    // execution watchdog on it. Taken after the lock, a read-only op queued
    // behind a slow write announced itself only when it started to run.
    write_line(&out, &format!("ACK|{id}"));
    let deadline = deadline_from(timeout_secs);
    // Only mutations serialize, with each other. Behind one lock, every
    // stat and read waited for the slowest write or move in front of them.
    let _serial = if is_mutation(&op) {
        match lock_fs(&fs_lock, deadline, &cancelled) {
            Ok(guard) => Some(guard),
            Err((reason, message)) => {
                fs_fail(&out, &id, &reason, &message);
                return;
            }
        }
    } else {
        None
    };
    if cancelled.load(Ordering::Acquire) {
        fs_fail(&out, &id, "io", "request cancelled");
        return;
    }
    if timed_out(deadline) {
        let (reason, message) = timeout_error();
        fs_fail(&out, &id, &reason, &message);
        return;
    }
    // Deadline and cancellation are checked BEFORE fs_execute (and by
    // fs_execute itself before any commit). Once fs_execute returns, a write
    // or move may already be on disk: always report its real result, never
    // rewrite a committed operation into a "request timed out" failure.
    match fs_execute(&op, &args, &cancelled, deadline) {
        Ok(payload) => {
            write_line(&out, &format!("RES|{id}|0|{}||0|0", b64_encode(&payload)));
        }
        Err((reason, message)) => fs_fail(&out, &id, &reason, &message),
    }
}

fn handle_fsb(
    id: String,
    timeout_secs: u64,
    ops: Vec<(String, Vec<Vec<u8>>)>,
    out: Out,
    fs_lock: Arc<Mutex<()>>,
    active: Active,
    cancelled: Arc<AtomicBool>,
) {
    // One worker, in-order execution, one RES: the batch's records
    // (`OK <i>|<b64 payload>` / `BAD <i>|<reason>|<b64 message>`) are the
    // payload, so the host gets N op answers for one round trip.
    let _guard = RequestGuard { active, id: id.clone() };
    write_line(&out, &format!("ACK|{id}"));
    let deadline = deadline_from(timeout_secs);
    // A batch holding one mutation is a mutation: its reads run under the
    // same lock, in order, with that mutation.
    let _serial = if ops.iter().any(|(op, _)| is_mutation(op)) {
        match lock_fs(&fs_lock, deadline, &cancelled) {
            Ok(guard) => Some(guard),
            Err((reason, message)) => {
                fs_fail(&out, &id, &reason, &message);
                return;
            }
        }
    } else {
        None
    };
    if cancelled.load(Ordering::Acquire) {
        fs_fail(&out, &id, "io", "request cancelled");
        return;
    }
    let mut records = String::new();
    for (index, (op, args)) in ops.iter().enumerate() {
        let number = index + 1;
        if timed_out(deadline) {
            let (reason, message) = timeout_error();
            fs_fail(&out, &id, &reason, &message);
            return;
        }
        // The deadline check above runs before executing this op. Once
        // fs_execute returns, report its real outcome (a mutation may already
        // be committed) instead of rechecking the deadline post-commit.
        match fs_execute(op, args, &cancelled, deadline) {
            Ok(payload) => {
                records.push_str(&format!("OK {number}|{}\n", b64_encode(&payload)));
            }
            Err((reason, message)) => {
                records.push_str(&format!("BAD {number}|{reason}|{}\n", b64_encode(message.as_bytes())));
            }
        }
    }
    write_line(&out, &format!("RES|{id}|0|{}||0|0", b64_encode(records.as_bytes())));
}

fn handle_exec(
    id: String,
    cwd: OsString,
    argv: Vec<OsString>,
    timeout_secs: u64,
    cap: usize,
    stdin_payload: Vec<u8>,
    envs: Arc<Mutex<HashMap<String, OsString>>>,
    active: Active,
    cancelled: Arc<AtomicBool>,
    out: Out,
) {
    let _guard = RequestGuard { active: Arc::clone(&active), id: id.clone() };
    write_line(&out, &format!("ACK|{id}"));
    if cancelled.load(Ordering::Acquire) {
        write_line(&out, &format!("RES|{id}|143|||0|0"));
        return;
    }
    if argv.is_empty() {
        write_line(&out, &format!("ERR|{id}|protocol|{}", b64_encode(b"empty argv")));
        return;
    }
    let mut command = Command::new(&argv[0]);
    command.args(&argv[1..]);
    // A non-empty stdin payload pipes those bytes into the child and closes
    // its stdin (EOF at the payload's end); otherwise the child reads null.
    if !stdin_payload.is_empty() {
        command.stdin(Stdio::piped());
    } else {
        command.stdin(Stdio::null());
    }
    command.stdout(Stdio::piped());
    command.stderr(Stdio::piped());
    command.process_group(0);
    if !cwd.is_empty() {
        command.current_dir(Path::new(&cwd));
    }
    let pairs: Vec<(String, OsString)> = envs.lock().unwrap_or_else(PoisonError::into_inner).iter().map(|(k, v)| (k.clone(), v.clone())).collect();
    command.envs(pairs);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            write_line(&out, &format!("ERR|{id}|spawn|{}", b64_encode(error.to_string().as_bytes())));
            return;
        }
    };
    let pgid = child.id() as i32;
    let cancel_after_spawn = {
        let mut requests = active.lock().unwrap_or_else(PoisonError::into_inner);
        if let Some(request) = requests.get_mut(&id) {
            request.pgid = Some(pgid);
            request.cancelled.load(Ordering::Acquire)
        } else {
            false
        }
    };
    if cancel_after_spawn {
        cancel_group(&active, &id, pgid);
    }
    let stop_out = child.stdout.take();
    let stop_err = child.stderr.take();
    let finished = Arc::new(AtomicBool::new(false));
    let out_finished = Arc::clone(&finished);
    let err_finished = Arc::clone(&finished);
    let out_reader = thread::spawn(move || stop_out.map(|pipe| read_bounded(pipe, cap, out_finished)).unwrap_or_default());
    let err_reader = thread::spawn(move || stop_err.map(|pipe| read_bounded(pipe, cap, err_finished)).unwrap_or_default());
    // The stdin feed runs on its OWN thread, and only now that both output
    // readers are running. Fed from this thread before the readers started,
    // a payload larger than the OS pipe buffer deadlocked a child that
    // echoes: the child filled its stdout pipe and blocked there, stopped
    // reading stdin, and this thread blocked in the write — with the wait
    // loop and its timeout queued behind it, so not even the agent's own
    // timeout could fire. The pipe is dropped when the feed ends, which is
    // the child's EOF.
    let stdin_writer = if stdin_payload.is_empty() {
        None
    } else {
        child.stdin.take().map(|mut pipe| {
            thread::spawn(move || {
                let _ = pipe.write_all(&stdin_payload);
            })
        })
    };
    let started = Instant::now();
    let status = loop {
        let result = {
            let mut requests = active.lock().unwrap_or_else(PoisonError::into_inner);
            let result = child.try_wait();
            if matches!(result, Ok(Some(_))) {
                if let Some(request) = requests.get_mut(&id) {
                    request.pgid = None;
                }
            }
            result
        };
        match result {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if timeout_secs > 0 && started.elapsed() >= Duration::from_secs(timeout_secs) {
                    // The cancel path's own TERM, then KILL once its grace
                    // runs out: a command that cleans up on TERM gets the
                    // time to. A fixed 100 ms then KILL reported 137 and
                    // skipped the cleanup the shell agent's grace allows.
                    cancel_group(&active, &id, pgid);
                    // Bounded: a child the kernel cannot reap yet must not
                    // hold this request open forever (#176 item 3). Whether it
                    // is reaped or given up on, the pgid is cleared and the
                    // readers are released below.
                    let status = wait_bounded(&mut child, CANCEL_REAP_LIMIT);
                    if let Some(request) = active.lock().unwrap_or_else(PoisonError::into_inner).get_mut(&id) {
                        request.pgid = None;
                    }
                    break status.unwrap_or_else(std::process::ExitStatus::default);
                }
                thread::sleep(Duration::from_millis(10));
            }
            // A failed try_wait means the child is no longer waitable on this
            // handle; the same bound applies rather than an unbounded wait.
            Err(_) => break wait_bounded(&mut child, CANCEL_REAP_LIMIT).unwrap_or_else(std::process::ExitStatus::default),
        }
    };
    finished.store(true, Ordering::Release);
    let (stdout, stdout_cut) = out_reader.join().unwrap_or_default();
    let (stderr, stderr_cut) = err_reader.join().unwrap_or_default();
    // A feed still blocked here belongs to a read end the child left behind
    // (a descendant that inherited stdin and does not read it). It is given a
    // moment to finish and then left alone: the thread ends when that end
    // closes, and whether it did is not part of the command's outcome.
    if let Some(writer) = stdin_writer {
        let deadline = Instant::now() + Duration::from_millis(1000);
        while !writer.is_finished() && Instant::now() < deadline {
            thread::sleep(Duration::from_millis(10));
        }
        if writer.is_finished() {
            let _ = writer.join();
        }
    }
    write_line(
        &out,
        &format!(
            "RES|{id}|{}|{}|{}|{}|{}",
            exit_code(status),
            b64_encode(&stdout),
            b64_encode(&stderr),
            if stdout_cut { 1 } else { 0 },
            if stderr_cut { 1 } else { 0 }
        ),
    );
}

struct ActivityLines<R: io::BufRead> {
    inner: io::Lines<R>,
    last: Arc<Mutex<Instant>>,
}

impl<R: io::BufRead> Iterator for ActivityLines<R> {
    type Item = io::Result<String>;

    fn next(&mut self) -> Option<Self::Item> {
        let next = self.inner.next();
        if matches!(next, Some(Ok(_))) {
            *self.last.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
        }
        next
    }
}

fn main() {
    let out: Out = Arc::new(Mutex::new(()));
    let fs_lock: Arc<Mutex<()>> = Arc::new(Mutex::new(()));
    let active: Active = Arc::new(Mutex::new(HashMap::new()));
    let last_activity = Arc::new(Mutex::new(Instant::now()));
    // The client lease, matching the shell agent's DSH_AGENT_LEASE_MS: a host
    // that wedges without closing the pipe would otherwise leave this agent
    // and its temp resources behind. It is idle-since-last-activity: every
    // received line refreshes the clock, and an active request keeps it fresh
    // until it settles.
    if let Ok(raw) = std::env::var("DSH_AGENT_LEASE_MS") {
        if let Ok(lease_ms) = raw.parse::<u64>() {
            if lease_ms > 0 {
                let lease_active = Arc::clone(&active);
                let lease_last = Arc::clone(&last_activity);
                let tick = lease_ms.min(200).max(1);
                thread::spawn(move || loop {
                    thread::sleep(Duration::from_millis(tick));
                    if !lease_active.lock().unwrap_or_else(PoisonError::into_inner).is_empty() {
                        *lease_last.lock().unwrap_or_else(PoisonError::into_inner) = Instant::now();
                        continue;
                    }
                    if lease_last.lock().unwrap_or_else(PoisonError::into_inner).elapsed() >= Duration::from_millis(lease_ms) {
                        std::process::exit(0);
                    }
                });
            }
        }
    }
    let envs: Arc<Mutex<HashMap<String, OsString>>> = Arc::new(Mutex::new(HashMap::new()));
    // The host binds the running process to the binary it copied: the digest
    // is the sha256 of this executable, read through `/proc/self/exe`.
    let hello_digest = fs::read("/proc/self/exe").map(|bytes| format!("{:x}", Sha256::digest(&bytes))).unwrap_or_default();
    write_line(&out, &format!("HELLO|wsl-agent|7|{}|{}|conc,batch", hello_digest, std::process::id()));
    let stdin = io::stdin();
    let mut lines = ActivityLines { inner: stdin.lock().lines(), last: Arc::clone(&last_activity) };
    while let Some(Ok(line)) = lines.next() {
        let fields: Vec<&str> = line.split('|').collect();
        match fields.get(0).copied().unwrap_or("") {
            "PING" => write_line(&out, "PONG"),
            "SHUTDOWN" => break,
            "KILL" => {
                if let Some(id) = fields.get(1) {
                    let pgid = active.lock().unwrap_or_else(PoisonError::into_inner).get(*id).and_then(|request| {
                        request.cancelled.store(true, Ordering::Release);
                        request.pgid
                    });
                    if let Some(pgid) = pgid {
                        cancel_group(&active, id, pgid);
                    }
                }
            }
            "SETENV" => {
                match (fields.get(1), fields.get(2)) {
                    (Some(key), Some(value)) if is_setenv_key(key) => match b64_decode_strict(value) {
                        Some(decoded) if is_valid_setenv_value(&decoded) => {
                            envs.lock().unwrap_or_else(PoisonError::into_inner).insert((*key).to_string(), OsString::from_vec(decoded));
                        }
                        // A NUL in a value would make Command::spawn fail with
                        // InvalidInput on EVERY later EXEC. Refuse it now.
                        Some(_) => write_line(&out, &format!("ERR||protocol|{}", b64_encode(b"SETENV value must not contain NUL"))),
                        None => write_line(&out, &format!("ERR||protocol|{}", b64_encode(b"SETENV value failed to decode"))),
                    },
                    _ => write_line(&out, &format!("ERR||protocol|{}", b64_encode(b"SETENV needs a valid name and value"))),
                }
            }
            "EXEC" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                // cwd and argv words are raw bytes end to end: a Linux path
                // or argument may hold any non-NUL byte, and `Command` takes
                // OsStr — lossy UTF-8 would silently rename the target. Strict
                // base64 for cwd: lenient decode turned malformed base64 into
                // an empty cwd, and handle_exec skips current_dir for an empty
                // cwd — silently running in the agent's default directory.
                let cwd_decoded = fields.get(2).and_then(|v| b64_decode_strict(v));
                let bad_cwd = cwd_decoded.as_ref().map(|v| v.contains(&0)).unwrap_or(true);
                let cwd = cwd_decoded.map(OsString::from_vec).unwrap_or_default();
                let timeout_secs = fields.get(3).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nargs = match frame_item_count(fields.get(4).copied()) {
                    Some(n) => n,
                    None => {
                        write_line(&out, &format!("ERR|{id}|protocol|{}", b64_encode(b"EXEC declares too many arguments")));
                        break;
                    }
                };
                let cap: usize = fields.get(5).and_then(|v| v.parse().ok()).unwrap_or(0);
                // An optional seventh header field flags one stdin payload
                // line after the argv words. Absent or 0 means the child
                // reads an empty stdin and immediate EOF.
                let stdin_flag = fields
                    .get(6)
                    .and_then(|v| v.parse::<u8>().ok())
                    .map(|v| v == 1)
                    .unwrap_or(false);
                let mut argv = Vec::with_capacity(nargs);
                let mut truncated = false;
                let mut bad_decode = false;
                for _ in 0..nargs {
                    match lines.next() {
                        Some(Ok(arg)) => match b64_decode_strict(&arg) {
                            Some(decoded) => argv.push(OsString::from_vec(decoded)),
                            None => bad_decode = true,
                        },
                        _ => {
                            truncated = true;
                            break;
                        }
                    }
                }
                let mut stdin_payload: Vec<u8> = Vec::new();
                if stdin_flag && !truncated {
                    match lines.next() {
                        Some(Ok(payload)) if !bad_decode => match b64_decode_strict(&payload) {
                            Some(decoded) => stdin_payload = decoded,
                            None => bad_decode = true,
                        },
                        // The payload line is consumed even when the frame is
                        // already refused, so the loop stays in step.
                        Some(Ok(_)) => {}
                        _ => truncated = true,
                    }
                }
                // All payload lines (argv and optional stdin) are consumed
                // above before this refusal, keeping the stream in sync with
                // the shell agent's cwd refusal path.
                if bad_cwd && !truncated {
                    write_line(&out, &format!("ERR|{id}|cwd|{}", b64_encode(b"EXEC cwd failed to decode")));
                    continue;
                }
                if bad_decode && !truncated {
                    write_line(&out, &format!("ERR|{id}|protocol|{}", b64_encode(b"an argv payload failed to decode")));
                    continue;
                }
                // A frame whose lines ran out mid-read is a host that died
                // writing it: dispatching the partial request would run a
                // partial argv. Refuse and exit, like the shell agent's
                // `|| exit 0` on a failed read.
                if truncated {
                    write_line(&out, &format!("ERR|{id}|protocol|{}", b64_encode(b"truncated EXEC frame")));
                    break;
                }
                let envs = Arc::clone(&envs);
                let active = Arc::clone(&active);
                let out = Arc::clone(&out);
                let cancelled = Arc::new(AtomicBool::new(false));
                active.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_exec(id, cwd, argv, timeout_secs, cap, stdin_payload, envs, active, cancelled, out));
            }
            "FSB" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                let timeout_secs: u64 = fields.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nops = match frame_item_count(fields.get(3).copied()) {
                    Some(n) => n,
                    None => {
                        write_line(&out, &format!("FSERR|{id}|protocol|{}", b64_encode(b"FSB declares too many operations")));
                        break;
                    }
                };
                let mut ops: Vec<(String, Vec<Vec<u8>>)> = Vec::with_capacity(nops);
                let mut truncated = false;
                let mut malformed = false;
                for _ in 0..nops {
                    let spec = match lines.next() {
                        Some(Ok(spec)) => spec,
                        _ => {
                            truncated = true;
                            break;
                        }
                    };
                    let spec_fields: Vec<&str> = spec.split('|').collect();
                    let op = spec_fields.get(1).copied().unwrap_or("");
                    let nargs = if spec_fields.len() == 3 && spec_fields.first() == Some(&"OP") && !op.is_empty() {
                        frame_item_count(spec_fields.get(2).copied())
                    } else {
                        None
                    };
                    let nargs = match nargs {
                        Some(n) => n,
                        None => {
                            malformed = true;
                            break;
                        }
                    };
                    let op = op.to_string();
                    let mut args = Vec::with_capacity(nargs);
                    for _ in 0..nargs {
                        match lines.next() {
                            Some(Ok(arg)) => match b64_decode_strict(&arg) {
                                Some(decoded) => args.push(decoded),
                                None => {
                                    malformed = true;
                                    break;
                                }
                            },
                            _ => {
                                truncated = true;
                                break;
                            }
                        }
                    }
                    if truncated || malformed {
                        break;
                    }
                    ops.push((op, args));
                }
                if truncated || malformed {
                    let message: &[u8] = if malformed { b"malformed FSB frame" } else { b"truncated FSB frame" };
                    write_line(&out, &format!("FSERR|{id}|protocol|{}", b64_encode(message)));
                    break;
                }
                let out = Arc::clone(&out);
                let fs_lock = Arc::clone(&fs_lock);
                let active = Arc::clone(&active);
                let cancelled = Arc::new(AtomicBool::new(false));
                active.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_fsb(id, timeout_secs, ops, out, fs_lock, active, cancelled));
            }
            "FS" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                let op = fields.get(2).copied().unwrap_or("").to_string();
                let timeout_secs: u64 = fields.get(3).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nargs = match frame_item_count(fields.get(4).copied()) {
                    Some(n) => n,
                    None => {
                        write_line(&out, &format!("FSERR|{id}|protocol|{}", b64_encode(b"FS declares too many arguments")));
                        break;
                    }
                };
                let mut args = Vec::with_capacity(nargs);
                let mut truncated = false;
                for _ in 0..nargs {
                    match lines.next() {
                        Some(Ok(arg)) => match b64_decode_strict(&arg) {
                            Some(decoded) => args.push(decoded),
                            None => {
                                truncated = true;
                                break;
                            }
                        },
                        _ => {
                            truncated = true;
                            break;
                        }
                    }
                }
                // A short read means the host died mid-frame; a write missing
                // its content line would publish an empty file. Refuse.
                if truncated {
                    write_line(&out, &format!("FSERR|{id}|protocol|{}", b64_encode(b"truncated FS frame")));
                    break;
                }
                let out = Arc::clone(&out);
                let fs_lock = Arc::clone(&fs_lock);
                let active = Arc::clone(&active);
                let cancelled = Arc::new(AtomicBool::new(false));
                active.lock().unwrap_or_else(PoisonError::into_inner).insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_fs(id, op, timeout_secs, args, out, fs_lock, active, cancelled));
            }
            _ => write_line(&out, &format!("ERR||protocol|{}", b64_encode(b"unknown frame"))),
        }
    }
    for request in active.lock().unwrap_or_else(PoisonError::into_inner).values() {
        if let Some(pgid) = request.pgid {
            signal_group(pgid, libc::SIGTERM);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn an_expired_fs_deadline_refuses_before_io() {
        let cancelled = Arc::new(AtomicBool::new(false));
        let error = fs_execute("stat", &[b"/".to_vec()], &cancelled, Some(Instant::now()))
            .expect_err("an expired deadline must refuse the op");
        assert_eq!(error.0, "io");
        assert!(error.1.contains("timed out"), "{}", error.1);
        let error = fs_execute("write", &[], &cancelled, Some(Instant::now()))
            .expect_err("an expired deadline must refuse even an empty write");
        assert!(error.1.contains("timed out"), "{}", error.1);
    }

    #[test]
    fn waiting_for_the_fs_lock_honors_the_deadline_and_cancellation() {
        let lock = Mutex::new(());
        let guard = lock.lock().unwrap_or_else(PoisonError::into_inner);
        let cancelled = Arc::new(AtomicBool::new(false));
        let started = Instant::now();
        let error = lock_fs(&lock, Some(started + Duration::from_millis(30)), &cancelled)
            .expect_err("a waiter must not block past its deadline");
        assert_eq!(error.0, "io");
        assert!(error.1.contains("timed out"), "{}", error.1);
        assert!(started.elapsed() >= Duration::from_millis(20), "it waited for the lock instead of failing immediately");
        assert!(started.elapsed() < Duration::from_secs(2), "the wait is bounded");
        cancelled.store(true, Ordering::Release);
        let error = lock_fs(&lock, Some(Instant::now() + Duration::from_secs(30)), &cancelled)
            .expect_err("a cancelled waiter must refuse even with time left");
        assert!(error.1.contains("cancelled"), "{}", error.1);
        drop(guard);
        assert!(lock_fs(&lock, None, &Arc::new(AtomicBool::new(false))).is_ok(), "a free lock still acquires");
    }

    #[test]
    fn base64_codec_round_trips_and_rejects_malformed_input() {
        let bytes: Vec<u8> = (0..=255).collect();
        let encoded = b64_encode(&bytes);
        assert_eq!(b64_decode_strict(&encoded).as_deref(), Some(bytes.as_slice()));
        assert_eq!(b64_decode_strict(&b64_encode(b"SHUTDOWN\n")).as_deref(), Some(&b"SHUTDOWN\n"[..]));
        assert!(b64_decode_strict("not base64!!").is_none(), "malformed input is refused, never emptied");
        assert_eq!(b64_encode(b"ab"), "YWI=");
    }

    #[test]
    fn huge_timeouts_are_clamped_instead_of_overflowing_instant() {
        assert!(deadline_from(0).is_none());
        assert!(deadline_from(1).is_some());
        assert!(deadline_from(u64::MAX).is_some(), "a huge frame timeout must not panic");
    }

    /// A child that will not die on request: it ignores TERM and sleeps on,
    /// the stand-in for a process stuck in an uninterruptible kernel wait
    /// (`D` state on hung 9p/NFS), which `KILL` cannot reach until the
    /// syscall returns.
    fn stubborn_child() -> std::process::Child {
        std::process::Command::new("sh")
            .args(["-c", "trap '' TERM INT HUP; exec sleep 60"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("sh is available to spawn a stubborn child")
    }

    #[test]
    fn wait_bounded_gives_up_on_a_child_that_never_exits() {
        // The timeout path used to block in a synchronous `wait()` after
        // cancelling; a child the kernel could not reap hung the request
        // thread forever, and with it the RequestGuard, so the lease watchdog
        // never saw an empty active map and the agent never expired
        // (#176 item 3).
        let mut child = stubborn_child();
        let started = Instant::now();
        let status = wait_bounded(&mut child, Duration::from_millis(300));
        let elapsed = started.elapsed();
        let _ = child.kill();
        let _ = child.wait();
        assert!(status.is_none(), "a child that has not exited yields None, not a fabricated status");
        assert!(elapsed >= Duration::from_millis(300), "the full grace window is honoured before giving up");
        assert!(elapsed < Duration::from_secs(5), "giving up is bounded: {:?} for a 300 ms window", elapsed);
    }

    #[test]
    fn wait_bounded_returns_the_real_status_of_a_child_that_exits() {
        // A cooperative child is reaped with its true exit status, and well
        // before the window closes, so the normal cancel path is unchanged.
        let mut child = std::process::Command::new("sh")
            .args(["-c", "exit 7"])
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
            .expect("sh is available");
        let started = Instant::now();
        let status = wait_bounded(&mut child, Duration::from_secs(30));
        assert_eq!(status.and_then(|status| status.code()), Some(7), "the real exit status is returned");
        assert!(started.elapsed() < Duration::from_secs(5), "an exiting child is not waited out");
    }

    #[test]
    fn strict_decoding_frame_counts_and_env_names_fail_closed() {
        assert_eq!(b64_decode_strict(&b64_encode(b"echo hi")).as_deref(), Some(&b"echo hi"[..]));
        assert!(b64_decode_strict("not base64!!").is_none(), "malformed input is refused, not emptied");
        assert_eq!(frame_item_count(Some("0")), Some(0));
        assert_eq!(frame_item_count(Some("4096")), Some(4096));
        assert_eq!(frame_item_count(Some("4097")), None, "a count over the cap is refused before any reservation");
        assert_eq!(frame_item_count(Some("99999999999999999999")), None);
        assert_eq!(frame_item_count(None), None);
        assert!(is_env_name("PATH"));
        assert!(is_env_name("_dsh_x1"));
        assert!(!is_env_name("1PATH"));
        assert!(!is_env_name("A=B"));
        assert!(!is_env_name(""));
        assert!(!is_env_name("A B"));
    }

    #[test]
    fn file_modes_are_strict_three_or_four_octal_digits() {
        for good in ["000", "644", "0644", "755", "4755", "7777"] {
            assert!(is_octal_mode(good), "{good} is a valid mode");
        }
        for bad in ["", "64", "07777", "77777", "888", "+x", "0o644", "644; rm -rf /"] {
            assert!(!is_octal_mode(bad), "{bad} must be refused as a mode");
        }
    }

    #[test]
    fn a_read_returns_the_whole_window_or_the_whole_file() {
        let dir = std::env::temp_dir().join(format!("dsh-wsl-agent-read-{}", std::process::id()));
        std::fs::create_dir_all(&dir).expect("temp dir");
        let path = dir.join("bytes");
        std::fs::write(&path, b"hello world").expect("fixture");
        let cancelled = Arc::new(AtomicBool::new(false));
        let read = |offset: &str, max: &str| {
            fs_execute(
                "read",
                &[path.to_string_lossy().into_owned().into_bytes(), offset.as_bytes().to_vec(), max.as_bytes().to_vec()],
                &cancelled,
                None,
            )
            .expect("read succeeds")
        };
        assert_eq!(read("0", "64"), b"hello world", "a short file ends the window with its bytes intact");
        assert_eq!(read("6", "64"), b"world", "the offset is honoured");
        assert_eq!(read("0", "5"), b"hello", "the window is capped");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn process_exists_sees_the_current_process_and_rejects_impossible_pids() {
        assert!(process_exists(std::process::id() as i32));
        assert!(!process_exists(0));
        assert!(!process_exists(-1));
        assert!(!process_exists(i32::MAX));
    }

    /// A socketpair FD supports FIONREAD and O_NONBLOCK on Linux like a pipe,
    /// and lets a test own both ends without extra crates or features. The
    /// wrapper injects bytes into the peer and flips `finished` at the exact
    /// moment a `WouldBlock` is returned — the precise interleaving of the
    /// dropped-output race (reader sees WouldBlock, child writes and exits,
    /// main thread stores `finished = true` before the reader loops).
    struct RaceSocketReader {
        stream: std::os::unix::net::UnixStream,
        peer: std::os::unix::net::UnixStream,
        finished: Arc<AtomicBool>,
        payload: Vec<u8>,
        fire_on_read: bool,
        always_would_block: bool,
    }

    impl Read for RaceSocketReader {
        fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
            if self.always_would_block {
                return Err(io::Error::from(io::ErrorKind::WouldBlock));
            }
            if self.fire_on_read {
                self.fire_on_read = false;
                self.peer.write_all(&self.payload)?;
                self.finished.store(true, Ordering::Release);
                return Err(io::Error::from(io::ErrorKind::WouldBlock));
            }
            self.stream.read(buf)
        }
    }

    impl AsRawFd for RaceSocketReader {
        fn as_raw_fd(&self) -> std::os::fd::RawFd {
            self.stream.as_raw_fd()
        }
    }

    #[test]
    fn read_bounded_drains_pipe_bytes_written_across_the_finished_race() {
        let payload = b"late stdout after finished race";
        let (reader_stream, writer_stream) = std::os::unix::net::UnixStream::pair().expect("socketpair");
        let finished = Arc::new(AtomicBool::new(false));
        let reader = RaceSocketReader {
            stream: reader_stream,
            peer: writer_stream,
            finished: Arc::clone(&finished),
            payload: payload.to_vec(),
            fire_on_read: true,
            always_would_block: false,
        };
        let (read, cut) = read_bounded(reader, 0, finished);
        assert_eq!(read, payload, "bytes buffered between WouldBlock and finished=true must not be dropped");
        assert!(!cut);

        // Same race with an output cap: the bounded budget still holds.
        let (reader_stream, writer_stream) = std::os::unix::net::UnixStream::pair().expect("socketpair");
        let finished = Arc::new(AtomicBool::new(false));
        let reader = RaceSocketReader {
            stream: reader_stream,
            peer: writer_stream,
            finished: Arc::clone(&finished),
            payload: payload.to_vec(),
            fire_on_read: true,
            always_would_block: false,
        };
        let (capped, cut) = read_bounded(reader, 4, finished);
        assert_eq!(capped, &payload[..4]);
        assert!(cut, "cap cut flag reflects the discarded remainder");
    }

    #[test]
    fn read_bounded_breaks_when_post_finish_snapshot_hits_would_block() {
        // FIONREAD sees bytes in the socket, so remaining becomes Some(n), but
        // reads keep answering WouldBlock: with finished=true and remaining
        // Some the loop must break instead of spinning forever.
        let (reader_stream, mut writer_stream) = std::os::unix::net::UnixStream::pair().expect("socketpair");
        writer_stream.write_all(b"unreadable").expect("write peer");
        let finished = Arc::new(AtomicBool::new(true));
        let reader = RaceSocketReader {
            stream: reader_stream,
            peer: writer_stream,
            finished: Arc::clone(&finished),
            payload: Vec::new(),
            fire_on_read: false,
            always_would_block: true,
        };
        let started = Instant::now();
        let (read, cut) = read_bounded(reader, 0, finished);
        assert!(read.is_empty());
        assert!(!cut);
        assert!(started.elapsed() < Duration::from_secs(2), "loop terminated promptly");
    }

    #[test]
    fn read_bounded_returns_snapshot_without_waiting_for_background_writer_eof() {
        // A background descendant still holds the write end open after the
        // leader exits (finished=true): only the FIONREAD snapshot is read.
        let (reader_stream, mut writer_stream) = std::os::unix::net::UnixStream::pair().expect("socketpair");
        writer_stream.write_all(b"snapshot-bytes").expect("write peer");
        let finished = Arc::new(AtomicBool::new(true));
        struct PlainStream(std::os::unix::net::UnixStream);
        impl Read for PlainStream {
            fn read(&mut self, buf: &mut [u8]) -> io::Result<usize> {
                self.0.read(buf)
            }
        }
        impl AsRawFd for PlainStream {
            fn as_raw_fd(&self) -> std::os::fd::RawFd {
                self.0.as_raw_fd()
            }
        }
        let (read, cut) = read_bounded(PlainStream(reader_stream), 0, finished);
        assert_eq!(read, b"snapshot-bytes");
        assert!(!cut);
        drop(writer_stream);
    }

    #[test]
    fn setenv_refuses_shell_reserved_names_and_nul_values() {
        for good in ["GOOD_KEY", "PARITY_TOKEN", "_dsh_x1", "PATH"] {
            assert!(is_setenv_key(good), "{good} is a valid SETENV key");
        }
        for bad in ["IFS", "PWD", "OLDPWD", "SHELLOPTS", "BASHOPTS", "1BAD", "A=B", "", "A B"] {
            assert!(!is_setenv_key(bad), "{bad} must be refused as a SETENV key");
        }
        assert!(is_valid_setenv_value(b"plain value\nwith newline"));
        assert!(is_valid_setenv_value(b""));
        assert!(!is_valid_setenv_value(b"a\0b"), "NUL-bearing value is refused");
        assert!(!is_valid_setenv_value(b"\0"));
    }

    #[test]
    fn move_symlinks_do_not_chmod_targets_and_report_lstat_metadata() {
        let root = std::env::temp_dir().join(format!(
            "dsh-agent-move-sym-{}-{:?}",
            std::process::id(),
            std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap_or_default().as_nanos()
        ));
        fs::create_dir_all(&root).expect("create root");
        let target = root.join("target.txt");
        fs::write(&target, b"target-body").expect("write target");
        fs::set_permissions(&target, fs::Permissions::from_mode(0o644)).expect("chmod target");
        let link = root.join("link");
        std::os::unix::fs::symlink(&target, &link).expect("symlink");

        let cancelled = Arc::new(AtomicBool::new(false));
        let moved_dst = root.join("moved-link");
        let payload = fs_execute(
            "move",
            &[
                link.to_string_lossy().into_owned().into_bytes(),
                moved_dst.to_string_lossy().into_owned().into_bytes(),
                b"600".to_vec(),
                b"replace".to_vec(),
                b"-".to_vec(),
                b"-".to_vec(),
            ],
            &cancelled,
            None,
        )
        .expect("moving a symlink to a file succeeds and reports lstat");
        let row = String::from_utf8(payload).expect("utf8 record");
        assert!(row.starts_with("l\t"), "post-move record is the link's own lstat row, got: {row}");
        assert_eq!(fs::metadata(&target).expect("stat target").permissions().mode() & 0o777, 0o644, "chmod never followed the symlink onto the target");
        assert!(fs::symlink_metadata(&moved_dst).expect("lstat moved").file_type().is_symlink());
        assert!(fs::symlink_metadata(&link).is_err(), "source link is gone");

        // A dangling symlink: move commits, and the answer is its lstat row,
        // never a post-commit `notfound` from stat-following the dead link.
        let dangling = root.join("dangling");
        std::os::unix::fs::symlink("nowhere-target", &dangling).expect("dangling symlink");
        let moved_dangling = root.join("moved-dangling");
        let payload = fs_execute(
            "move",
            &[
                dangling.to_string_lossy().into_owned().into_bytes(),
                moved_dangling.to_string_lossy().into_owned().into_bytes(),
                b"600".to_vec(),
                b"replace".to_vec(),
                b"-".to_vec(),
                b"-".to_vec(),
            ],
            &cancelled,
            None,
        )
        .expect("moving a dangling symlink reports its lstat record");
        let row = String::from_utf8(payload).expect("utf8 record");
        assert!(row.starts_with("l\t"), "dangling link record has type l: {row}");
        assert_eq!(fs::read_link(&moved_dangling).expect("read moved link"), std::path::PathBuf::from("nowhere-target"));
        assert!(fs::symlink_metadata(&dangling).is_err(), "dangling source link moved");

        // write replace onto a real directory refuses io without clobbering it;
        // write replace onto a symlink-to-directory replaces the link itself.
        let dir = root.join("real-dir");
        fs::create_dir(&dir).expect("mkdir");
        fs::write(dir.join("keep.txt"), b"keep").expect("write inside dir");
        let refused = fs_execute(
            "write",
            &[
                dir.to_string_lossy().into_owned().into_bytes(),
                b"644".to_vec(),
                b"replace".to_vec(),
                b"-".to_vec(),
                b"payload".to_vec(),
            ],
            &cancelled,
            None,
        );
        assert_eq!(refused.expect_err("directory write replace must fail").0, "io");
        assert_eq!(fs::read(dir.join("keep.txt")).expect("dir intact"), b"keep");

        let dir_link = root.join("dir-link");
        std::os::unix::fs::symlink(&dir, &dir_link).expect("dir symlink");
        let replaced = fs_execute(
            "write",
            &[
                dir_link.to_string_lossy().into_owned().into_bytes(),
                b"644".to_vec(),
                b"replace".to_vec(),
                b"-".to_vec(),
                b"payload".to_vec(),
            ],
            &cancelled,
            None,
        );
        assert!(replaced.is_ok(), "replacing a symlink-to-dir replaces the link, not inside it: {replaced:?}");
        assert!(fs::symlink_metadata(&dir_link).expect("lstat").is_file());
        assert_eq!(fs::read(&dir_link).expect("read replaced link"), b"payload");
        assert!(fs::read_dir(&dir).expect("readdir real-dir").count() == 1, "nothing was moved into the real directory");

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn resolve_path_fails_closed_on_notdir_and_loop_but_walks_enoent() {
        assert_eq!(
            resolve_path(Path::new("/etc/passwd/child")).expect_err("file is not a directory").0,
            "notdir"
        );
        let root = std::env::temp_dir().join(format!("dsh-agent-realpath-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create root");
        std::os::unix::fs::symlink("loop-b", root.join("loop-a")).expect("loop a");
        std::os::unix::fs::symlink("loop-a", root.join("loop-b")).expect("loop b");
        let loop_err = resolve_path(&root.join("loop-a")).expect_err("symlink loop must fail");
        assert_eq!(loop_err.0, "loop", "ELOOP maps to loop: {loop_err:?}");

        let missing = resolve_path(&root.join("missing").join("child")).expect("ENOENT walks to existing ancestor");
        assert_eq!(missing, root.join("missing").join("child").to_string_lossy().into_owned());

        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn write_create_mode_validates_prefix_and_range() {
        let root = std::env::temp_dir().join(format!("dsh-agent-cmode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).expect("create root");
        let cancelled = Arc::new(AtomicBool::new(false));
        for bad in [b"c999".as_slice(), b"c1755".as_slice(), b"c64".as_slice(), b"cbad".as_slice()] {
            let target = root.join("bad.txt");
            let err = fs_execute(
                "write",
                &[
                    target.to_string_lossy().into_owned().into_bytes(),
                    bad.to_vec(),
                    b"no-replace".to_vec(),
                    b"-".to_vec(),
                    b"x".to_vec(),
                ],
                &cancelled,
                None,
            );
            assert_eq!(err.expect_err("invalid createMode must fail").0, "io");
        }
        let target = root.join("ok.txt");
        let ok = fs_execute(
            "write",
            &[
                target.to_string_lossy().into_owned().into_bytes(),
                b"c600".to_vec(),
                b"no-replace".to_vec(),
                b"-".to_vec(),
                b"hello".to_vec(),
            ],
            &cancelled,
            None,
        );
        assert!(ok.is_ok(), "c600 createMode must succeed: {ok:?}");
        assert_eq!(fs::read(&target).expect("read ok.txt"), b"hello");
        assert_eq!(fs::metadata(&target).expect("stat ok.txt").permissions().mode() & 0o177, 0);
        let _ = fs::remove_dir_all(&root);
    }
}
