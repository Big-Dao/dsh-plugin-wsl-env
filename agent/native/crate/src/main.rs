//! Shipped native in-distro agent binary (`dsh-wsl-agent`, ADR 0002).
//!
//! Static musl binary implementing the v7 stdio line protocol (`HELLO`,
//! `PING`, `SHUTDOWN`, `SETENV`, `EXEC`, `KILL`, `FS`, `FSB`) with concurrent
//! command execution, per-request process groups (`setsid`), and atomic
//! ext4 filesystem operations.
use std::collections::HashMap;
use std::fs::{self, File, OpenOptions};
use std::io::{self, BufRead, Read, Seek, SeekFrom, Write};
use std::os::fd::AsRawFd;
use std::os::unix::fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt, PermissionsExt};
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Command, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

mod sha256;
use std::time::{Duration, Instant};

const SIGTERM: i32 = 15;
const SIGKILL: i32 = 9;

extern "C" {
    fn kill(pid: i32, sig: i32) -> i32;
    fn fcntl(fd: i32, command: i32, ...) -> i32;
    fn ioctl(fd: i32, request: u64, ...) -> i32;
    fn syscall(number: i64, ...) -> i64;
}

/// `AT_FDCWD`: the path arguments are absolute or relative to the cwd.
const AT_FDCWD: i32 = -100;
/// `renameat2` flag: fail with `EEXIST` instead of replacing the target.
const RENAME_NOREPLACE: i32 = 1;
/// The `renameat2` system call's number. It is called by number rather than
/// through a libc wrapper: the wrapper only exists in newer libcs (the musl
/// this toolchain links against has none), the call does.
#[cfg(target_arch = "x86_64")]
const SYS_RENAMEAT2: i64 = 316;
#[cfg(target_arch = "aarch64")]
const SYS_RENAMEAT2: i64 = 276;
/// `ESRCH`: no such process — what `kill(pid, 0)` reports for a dead pid.
const ESRCH: i32 = 3;
/// The largest read window a host may request. Whole reads are chunked at the
/// host's `FS_READ_CHUNK_BYTES` (1 MiB); a much larger frame is a broken or
/// hostile request, and allocating it blindly would abort the agent.
const MAX_READ_BYTES: usize = 16 * 1024 * 1024;
/// `O_NONBLOCK`: the `regular`-hinted read opens under it, so the open cannot
/// hang on a path swapped to a FIFO between the host's stat and this read
/// (a FIFO answers `EAGAIN` instead of waiting for a writer). Linux's
/// generic value; both musl targets share it.
const O_NONBLOCK: i32 = 0o4000;

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_decode(text: &str) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf: u32 = 0;
    let mut bits = 0u32;
    for &c in text.as_bytes() {
        if c == b'=' {
            break;
        }
        let value = match B64.iter().position(|&x| x == c) {
            Some(v) => v as u32,
            None => continue,
        };
        buf = (buf << 6) | value;
        bits += 6;
        if bits >= 8 {
            bits -= 8;
            out.push((buf >> bits) as u8);
        }
    }
    out
}

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity((data.len() + 2) / 3 * 4);
    for chunk in data.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        let n = ((b[0] as u32) << 16) | ((b[1] as u32) << 8) | b[2] as u32;
        out.push(B64[(n >> 18) as usize & 63] as char);
        out.push(B64[(n >> 12) as usize & 63] as char);
        out.push(if chunk.len() > 1 { B64[(n >> 6) as usize & 63] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[n as usize & 63] as char } else { '=' });
    }
    out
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
        self.active.lock().unwrap().remove(&self.id);
    }
}

fn write_line(out: &Out, line: &str) {
    let _guard = out.lock().unwrap();
    let mut stdout = io::stdout().lock();
    let _ = stdout.write_all(line.as_bytes());
    let _ = stdout.write_all(b"\n");
    let _ = stdout.flush();
}

fn read_bounded<R: Read + AsRawFd>(mut reader: R, cap: usize, finished: Arc<AtomicBool>) -> (Vec<u8>, bool) {
    let fd = reader.as_raw_fd();
    let flags = unsafe { fcntl(fd, 3) };
    if flags < 0 || unsafe { fcntl(fd, 4, flags | 0x800) } < 0 {
        return (Vec::new(), false);
    }
    let mut buffer = Vec::new();
    let mut chunk = [0u8; 8192];
    let mut cut = false;
    let mut remaining = None;
    loop {
        if remaining.is_none() && finished.load(Ordering::Acquire) {
            let mut available = 0i32;
            if unsafe { ioctl(fd, 0x541b, &mut available) } < 0 {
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
                    break;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    (buffer, cut)
}

fn cancel_group(active: &Active, id: &str, pgid: i32) {
    {
        let requests = active.lock().unwrap();
        if requests.get(id).and_then(|request| request.pgid) != Some(pgid) {
            return;
        }
        unsafe { kill(-pgid, SIGTERM) };
    }
    let active = Arc::clone(active);
    let id = id.to_string();
    thread::spawn(move || {
        thread::sleep(Duration::from_millis(3000));
        // The leader may have exited on TERM well before the grace ends; a
        // descendant that ignores TERM is still in the captured group and
        // must get the KILL. The shell agent's detached killee behaves the
        // same way. Checking the active map here used to skip the KILL once
        // the leader cleared its pgid.
        let _ = active;
        let _ = id;
        unsafe { kill(-pgid, SIGKILL) };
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

fn stat_record(path: &str, follow: bool) -> Result<String, (String, String)> {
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
            format!("cannot stat \"{path}\": {error}"),
        )),
    }
}

fn version_of(path: &str) -> Option<String> {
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


fn list_records(directory: &str) -> Result<Vec<u8>, (String, String)> {
    let resolved = fs::canonicalize(directory).map_err(|error| {
        (reason_for(&error).to_string(), format!("cannot list \"{directory}\": {error}"))
    })?;
    let entries = fs::read_dir(&resolved).map_err(|error| {
        (reason_for(&error).to_string(), format!("cannot list \"{directory}\": {error}"))
    })?;
    let mut output = Vec::new();
    for entry in entries {
        let entry = entry.map_err(|error| (reason_for(&error).to_string(), format!("cannot list \"{directory}\": {error}")))?;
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
                return Err((reason_for(&error).to_string(), format!("cannot list \"{directory}\": {error}")));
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
        output.extend_from_slice(
            format!(
                "{}\t{}\t{}\t{}\t{}.{:09}\t{}.{:09}\t{}\0",
                kind,
                metadata.size(),
                metadata.dev(),
                metadata.ino(),
                metadata.mtime(),
                metadata.mtime_nsec(),
                metadata.ctime(),
                metadata.ctime_nsec(),
                path.to_string_lossy()
            )
            .as_bytes(),
        );
    }
    Ok(output)
}

fn resolve_path(path: &str) -> Result<String, (String, String)> {
    if let Ok(resolved) = fs::canonicalize(path) {
        return Ok(resolved.to_string_lossy().into_owned());
    }
    let mut current = Path::new(path).to_path_buf();
    let mut missing: Vec<String> = Vec::new();
    loop {
        match fs::canonicalize(&current) {
            Ok(resolved) => {
                if missing.iter().any(|part| part == "..") {
                    return Err((
                        "notfound".to_string(),
                        format!("cannot resolve \"{path}\": parent traversal crosses a missing directory"),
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
                    return Err((reason_for(&error).to_string(), format!("cannot resolve \"{path}\": {error}")));
                };
                missing.push(name.to_string_lossy().into_owned());
                if !current.pop() {
                    return Err((reason_for(&error).to_string(), format!("cannot resolve \"{path}\": {error}")));
                }
            }
            Err(error) => {
                return Err((reason_for(&error).to_string(), format!("cannot resolve \"{path}\": {error}")));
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
    let result = unsafe { kill(pid, 0) };
    result == 0 || std::io::Error::last_os_error().raw_os_error() != Some(ESRCH)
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
            Ok(()) => return Ok(staging),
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
fn rename_move(source: &str, destination: &str, mode: &str, no_replace: bool) -> Result<bool, (String, String)> {
    let failed = |error: &io::Error| (reason_for(error).to_string(), format!("cannot move \"{source}\" to \"{destination}\": {error}"));
    let renamed = if no_replace {
        let (Ok(source), Ok(destination)) = (std::ffi::CString::new(source), std::ffi::CString::new(destination)) else {
            return Err(("io".to_string(), "path contains a NUL byte".to_string()));
        };
        // The flag is refused as unsupported on some filesystems (and by the
        // system call on old kernels): `EINVAL`/`ENOSYS` are the cue to copy.
        // Every argument is passed at the call's full word width: a variadic
        // caller's `int` leaves the upper half of the register undefined, and
        // the kernel reads whole words.
        let result = unsafe {
            syscall(
                SYS_RENAMEAT2,
                i64::from(AT_FDCWD),
                source.as_ptr() as usize,
                i64::from(AT_FDCWD),
                destination.as_ptr() as usize,
                i64::from(RENAME_NOREPLACE),
            )
        };
        match result {
            0 => true,
            _ => {
                let error = std::io::Error::last_os_error();
                match error.raw_os_error() {
                    Some(22) | Some(38) => return Ok(false),
                    _ => return Err(failed(&error)),
                }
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
            let _ = fs::set_permissions(destination, fs::Permissions::from_mode(parsed & 0o7777));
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
    match op {
        "stat" | "lstat" => {
            let path = text(0);
            stat_record(&path, op == "stat").map(String::into_bytes)
        }
        "read" => {
            let path = text(0);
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
                return Err(("io".to_string(), format!("cannot read \"{path}\": requested window {max} exceeds the {MAX_READ_BYTES}-byte cap")));
            }
            // The host sends `regular` on the speculative first window of a
            // text read. Open before judging, and judge the opened fd: the
            // old metadata-then-open left a window where a path swapped to a
            // FIFO answered the check and then blocked the open until a
            // writer showed up. Under `O_NONBLOCK` that open cannot hang, and
            // a regular file neither notices the flag nor reads differently
            // under it, so the hint now refuses a non-regular fd — same
            // dialect, after the open, with no check-then-open gap left.
            // Low-level callers that omit the hint keep the old streaming
            // behaviour, blocking open included: the host only sends that
            // road after its own stat confirmed a regular file.
            let hinted_regular = args.get(3).is_some_and(|value| value.as_slice() == b"regular");
            let mut file = OpenOptions::new()
                .read(true)
                .custom_flags(if hinted_regular { O_NONBLOCK } else { 0 })
                .open(&path)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{path}\": {error}")))?;
            if hinted_regular
                && !file
                    .metadata()
                    .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{path}\": {error}")))?
                    .is_file()
            {
                return Err(("io".to_string(), format!("cannot read \"{path}\": not a regular file")));
            }
            file.seek(SeekFrom::Start(offset))
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{path}\": {error}")))?;
            let mut buffer = vec![0u8; max];
            let read = file
                .read(&mut buffer)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot read \"{path}\": {error}")))?;
            buffer.truncate(read);
            Ok(buffer)
        }
        "write" => {
            let path = text(0);
            let mode = text(1);
            let publish = text(2);
            let expected = text(3);
            let content = args.get(4).cloned().unwrap_or_default();
            let target = Path::new(&path);
            let directory = target.parent().unwrap_or_else(|| Path::new("."));
            if !directory.is_dir() {
                if let Err(error) = fs::create_dir(directory) {
                    if !directory.is_dir() {
                        return Err((reason_for(&error).to_string(), format!("cannot write \"{path}\": {error}")));
                    }
                }
            }
            let base = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if base.is_empty() {
                return Err(("notfound".to_string(), "empty file name".to_string()));
            }
            let staging = create_staging(directory, &base)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{path}\": {error}")))?;
            let temp = staging.join("content");
            let staged = (|| {
                let mut file = OpenOptions::new().write(true).create_new(true).mode(0o600).open(&temp)?;
                file.write_all(&content)?;
                file.sync_all()?;
                Ok(())
            })();
            if let Err(error) = staged {
                let _ = fs::remove_dir_all(&staging);
                return Err((reason_for(&error).to_string(), format!("cannot write \"{path}\": {error}")));
            }
            if mode != "-" {
                if let Ok(parsed) = u32::from_str_radix(&mode, 8) {
                    let _ = fs::set_permissions(&temp, fs::Permissions::from_mode(parsed & 0o7777));
                }
            }
            if publish == "replace" && expected != "-" {
                let current = version_of(&path);
                if current.as_deref() != Some(expected.as_str()) {
                    let _ = fs::remove_dir_all(&staging);
                    return Err(("stale".to_string(), format!("cannot write \"{path}\": file changed since it was read")));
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
                    Err(("exists".to_string(), format!("cannot write \"{path}\": it already exists")))
                } else {
                    fs::hard_link(&temp, &path).map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{path}\": {error}")))
                }
            } else {
                fs::rename(&temp, &path).map_err(|error| (reason_for(&error).to_string(), format!("cannot write \"{path}\": {error}")))
            };
            let _ = fs::remove_dir_all(&staging);
            if published.is_ok() {
                sync_dir(directory);
            }
            published.map(|()| Vec::new())
        }
        "list" => {
            let path = text(0);
            list_records(&path)
        }
        "realpath" => {
            let path = text(0);
            resolve_path(&path).map(String::into_bytes)
        }
        "delete" => {
            let path = text(0);
            let expected = text(1);
            let metadata = match fs::symlink_metadata(&path) {
                Ok(metadata) => metadata,
                Err(_) => return Err(("stale".to_string(), format!("cannot delete \"{path}\": file changed since it was read"))),
            };
            if metadata.is_dir() {
                return Err(("notdir".to_string(), format!("cannot delete \"{path}\": not a regular file")));
            }
            if expected != "-" && version_of(&path).as_deref() != Some(expected.as_str()) {
                return Err(("stale".to_string(), format!("cannot delete \"{path}\": file changed since it was read")));
            }
            fs::remove_file(&path)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot delete \"{path}\": {error}")))?;
            sync_dir(Path::new(&path).parent().unwrap_or_else(|| Path::new(".")));
            Ok(Vec::new())
        }
        "move" => {
            let source = text(0);
            let destination = text(1);
            let mode = text(2);
            let guard = text(3);
            let source_expected = text(4);
            let destination_expected = text(5);
            let metadata = match fs::symlink_metadata(&source) {
                Ok(metadata) => metadata,
                Err(_) => return Err(("stale".to_string(), format!("cannot move \"{source}\": file changed since it was read"))),
            };
            if metadata.is_dir() {
                return Err(("notdir".to_string(), format!("cannot move \"{source}\": not a regular file")));
            }
            if source_expected != "-" && version_of(&source).as_deref() != Some(source_expected.as_str()) {
                return Err(("stale".to_string(), format!("cannot move \"{source}\": file changed since it was read")));
            }
            let target = Path::new(&destination);
            let directory = target.parent().unwrap_or_else(|| Path::new("."));
            match fs::symlink_metadata(&destination) {
                Ok(existing) => {
                    if existing.is_dir() {
                        return Err(("notdir".to_string(), format!("cannot move \"{source}\" to \"{destination}\": not a regular file")));
                    }
                    if destination_expected != "-" && version_of(&destination).as_deref() != Some(destination_expected.as_str()) {
                        return Err(("stale".to_string(), format!("cannot move \"{source}\" to \"{destination}\": file changed since it was read")));
                    }
                }
                Err(_) => {
                    if destination_expected != "-" {
                        return Err(("stale".to_string(), format!("cannot move \"{source}\" to \"{destination}\": file no longer exists")));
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
                    let source_dir = Path::new(&source).parent().unwrap_or_else(|| Path::new("."));
                    if source_dir != directory {
                        sync_dir(source_dir);
                    }
                    return stat_record(&destination, true).map(String::into_bytes);
                }
                Ok(false) => {}
                Err((reason, message)) => return Err((reason, message)),
            }
            let dbase = target.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            let staging = create_staging(directory, &dbase)
                .map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{source}\": {error}")))?;
            let temp = staging.join("content");
            let staged = (|| -> io::Result<()> {
                let mut src_file = File::open(&source)?;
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
                if mode != "-" {
                    if let Ok(parsed) = u32::from_str_radix(&mode, 8) {
                        fs::set_permissions(&temp, fs::Permissions::from_mode(parsed & 0o7777))?;
                    }
                }
                Ok(())
            })();
            if let Err(error) = staged {
                let _ = fs::remove_dir_all(&staging);
                return Err((reason_for(&error).to_string(), format!("cannot move \"{source}\": {error}")));
            }
            // Re-verify the destination guard right before publication: the
            // check above ran before the whole copy, so a concurrent change
            // during staging could otherwise be overwritten.
            if destination_expected != "-" {
                let current = version_of(&destination);
                if current.as_deref() != Some(destination_expected.as_str()) {
                    let _ = fs::remove_dir_all(&staging);
                    let message = if current.is_none() {
                        format!("cannot move \"{source}\" to \"{destination}\": file no longer exists")
                    } else {
                        format!("cannot move \"{source}\" to \"{destination}\": file changed since it was read")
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
                    Err(("exists".to_string(), format!("cannot move \"{source}\" to \"{destination}\": it already exists")))
                } else {
                    fs::hard_link(&temp, &destination).map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{source}\" to \"{destination}\": {error}")))
                }
            } else {
                fs::rename(&temp, &destination).map_err(|error| (reason_for(&error).to_string(), format!("cannot move \"{source}\" to \"{destination}\": {error}")))
            };
            let _ = fs::remove_dir_all(&staging);
            published?;
            sync_dir(directory);
            let mut payload = stat_record(&destination, true)?;
            match fs::remove_file(&source) {
                Ok(()) => sync_dir(Path::new(&source).parent().unwrap_or_else(|| Path::new("."))),
                Err(error) => {
                    payload.push('\n');
                    payload.push_str(&format!("SRCFAIL|{}|{}", reason_for(&error), b64_encode(format!("cannot remove \"{source}\": {error}").as_bytes())));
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
    let deadline = (timeout_secs > 0).then(|| Instant::now() + Duration::from_secs(timeout_secs));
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
    match fs_execute(&op, &args, &cancelled, deadline) {
        Ok(payload) => write_line(&out, &format!("RES|{id}|0|{}||0|0", b64_encode(&payload))),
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
    let deadline = (timeout_secs > 0).then(|| Instant::now() + Duration::from_secs(timeout_secs));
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
        match fs_execute(op, args, &cancelled, deadline) {
            Ok(payload) => {
                if timed_out(deadline) {
                    let (reason, message) = timeout_error();
                    fs_fail(&out, &id, &reason, &message);
                    return;
                }
                records.push_str(&format!("OK {number}|{}\n", b64_encode(&payload)));
            }
            Err((reason, message)) => {
                if timed_out(deadline) {
                    let (reason, message) = timeout_error();
                    fs_fail(&out, &id, &reason, &message);
                    return;
                }
                records.push_str(&format!("BAD {number}|{reason}|{}\n", b64_encode(message.as_bytes())));
            }
        }
    }
    write_line(&out, &format!("RES|{id}|0|{}||0|0", b64_encode(records.as_bytes())));
}

fn handle_exec(
    id: String,
    cwd: String,
    argv: Vec<String>,
    timeout_secs: u64,
    cap: usize,
    stdin_payload: Vec<u8>,
    envs: Arc<Mutex<HashMap<String, String>>>,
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
    // A non-empty v6 stdin payload pipes those bytes into the child and closes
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
        command.current_dir(&cwd);
    }
    let pairs: Vec<(String, String)> = envs.lock().unwrap().iter().map(|(k, v)| (k.clone(), v.clone())).collect();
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
        let mut requests = active.lock().unwrap();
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
            let mut requests = active.lock().unwrap();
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
                    let status = child.wait().unwrap_or_else(|_| std::process::ExitStatus::default());
                    if let Some(request) = active.lock().unwrap().get_mut(&id) {
                        request.pgid = None;
                    }
                    break status;
                }
                thread::sleep(Duration::from_millis(10));
            }
            Err(_) => break child.wait().unwrap_or_else(|_| std::process::ExitStatus::default()),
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

fn main() {
    let out: Out = Arc::new(Mutex::new(()));
    let fs_lock: Arc<Mutex<()>> = Arc::new(Mutex::new(()));
    let active: Active = Arc::new(Mutex::new(HashMap::new()));
    // The client lease, matching the shell agent's DSH_AGENT_LEASE_MS: a host
    // that wedges without closing the pipe would otherwise leave this agent
    // and its temp resources behind. Checked only while no request is active;
    // an in-flight request pauses the lease.
    if let Ok(raw) = std::env::var("DSH_AGENT_LEASE_MS") {
        if let Ok(lease_ms) = raw.parse::<u64>() {
            if lease_ms > 0 {
                let lease_active = Arc::clone(&active);
                thread::spawn(move || loop {
                    thread::sleep(Duration::from_millis(lease_ms));
                    if lease_active.lock().unwrap().is_empty() {
                        std::process::exit(0);
                    }
                });
            }
        }
    }
    let envs: Arc<Mutex<HashMap<String, String>>> = Arc::new(Mutex::new(HashMap::new()));
    // The host binds the running process to the binary it copied: the digest
    // is the sha256 of this executable, read through `/proc/self/exe`.
    let hello_digest = fs::read("/proc/self/exe").map(|bytes| sha256::sha256_hex(&bytes)).unwrap_or_default();
    write_line(&out, &format!("HELLO|wsl-agent|7|{}|{}|conc,batch", hello_digest, std::process::id()));
    let stdin = io::stdin();
    let mut lines = stdin.lock().lines();
    while let Some(Ok(line)) = lines.next() {
        let fields: Vec<&str> = line.split('|').collect();
        match fields.get(0).copied().unwrap_or("") {
            "PING" => write_line(&out, "PONG"),
            "SHUTDOWN" => break,
            "KILL" => {
                if let Some(id) = fields.get(1) {
                    let pgid = active.lock().unwrap().get(*id).and_then(|request| {
                        request.cancelled.store(true, Ordering::Release);
                        request.pgid
                    });
                    if let Some(pgid) = pgid {
                        cancel_group(&active, id, pgid);
                    }
                }
            }
            "SETENV" => {
                if let (Some(key), Some(value)) = (fields.get(1), fields.get(2)) {
                    envs.lock().unwrap().insert((*key).to_string(), String::from_utf8_lossy(&b64_decode(value)).into_owned());
                }
            }
            "EXEC" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                let cwd = fields.get(2).map(|v| String::from_utf8_lossy(&b64_decode(v)).into_owned()).unwrap_or_default();
                let timeout_secs = fields.get(3).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nargs: usize = fields.get(4).and_then(|v| v.parse().ok()).unwrap_or(0);
                let cap: usize = fields.get(5).and_then(|v| v.parse().ok()).unwrap_or(0);
                // Protocol v6: an optional seventh header field flags one
                // stdin payload line after the argv words. Absent (a stale
                // peer) or 0 keeps the v5 shape — the child reads an empty
                // stdin and immediate EOF.
                let stdin_flag = fields
                    .get(6)
                    .and_then(|v| v.parse::<u8>().ok())
                    .map(|v| v == 1)
                    .unwrap_or(false);
                let mut argv = Vec::with_capacity(nargs);
                let mut truncated = false;
                for _ in 0..nargs {
                    match lines.next() {
                        Some(Ok(arg)) => argv.push(String::from_utf8_lossy(&b64_decode(&arg)).into_owned()),
                        _ => {
                            truncated = true;
                            break;
                        }
                    }
                }
                let mut stdin_payload: Vec<u8> = Vec::new();
                if stdin_flag && !truncated {
                    match lines.next() {
                        Some(Ok(payload)) => stdin_payload = b64_decode(&payload),
                        _ => truncated = true,
                    }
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
                active.lock().unwrap().insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_exec(id, cwd, argv, timeout_secs, cap, stdin_payload, envs, active, cancelled, out));
            }
            "FSB" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                let timeout_secs: u64 = fields.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nops: usize = fields.get(3).and_then(|v| v.parse().ok()).unwrap_or(0);
                let mut ops: Vec<(String, Vec<Vec<u8>>)> = Vec::with_capacity(nops);
                let mut truncated = false;
                for _ in 0..nops {
                    let spec = match lines.next() {
                        Some(Ok(spec)) => spec,
                        _ => {
                            truncated = true;
                            break;
                        }
                    };
                    let spec_fields: Vec<&str> = spec.split('|').collect();
                    let op = spec_fields.get(1).copied().unwrap_or("").to_string();
                    let nargs: usize = spec_fields.get(2).and_then(|v| v.parse().ok()).unwrap_or(0);
                    let mut args = Vec::with_capacity(nargs);
                    for _ in 0..nargs {
                        match lines.next() {
                            Some(Ok(arg)) => args.push(b64_decode(&arg)),
                            _ => {
                                truncated = true;
                                break;
                            }
                        }
                    }
                    if truncated {
                        break;
                    }
                    ops.push((op, args));
                }
                if truncated {
                    write_line(&out, &format!("FSERR|{id}|protocol|{}", b64_encode(b"truncated FSB frame")));
                    break;
                }
                let out = Arc::clone(&out);
                let fs_lock = Arc::clone(&fs_lock);
                let active = Arc::clone(&active);
                let cancelled = Arc::new(AtomicBool::new(false));
                active.lock().unwrap().insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_fsb(id, timeout_secs, ops, out, fs_lock, active, cancelled));
            }
            "FS" => {
                let id = fields.get(1).copied().unwrap_or("").to_string();
                let op = fields.get(2).copied().unwrap_or("").to_string();
                let timeout_secs: u64 = fields.get(3).and_then(|v| v.parse().ok()).unwrap_or(0);
                let nargs: usize = fields.get(4).and_then(|v| v.parse().ok()).unwrap_or(0);
                let mut args = Vec::with_capacity(nargs);
                let mut truncated = false;
                for _ in 0..nargs {
                    match lines.next() {
                        Some(Ok(arg)) => args.push(b64_decode(&arg)),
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
                active.lock().unwrap().insert(id.clone(), ActiveRequest { cancelled: Arc::clone(&cancelled), pgid: None });
                thread::spawn(move || handle_fs(id, op, timeout_secs, args, out, fs_lock, active, cancelled));
            }
            _ => write_line(&out, &format!("ERR||protocol|{}", b64_encode(b"unknown frame"))),
        }
    }
    for request in active.lock().unwrap().values() {
        if let Some(pgid) = request.pgid {
            unsafe { kill(-pgid, SIGTERM) };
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
        let guard = lock.lock().unwrap();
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
}
