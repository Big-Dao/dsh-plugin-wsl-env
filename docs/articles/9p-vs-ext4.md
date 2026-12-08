# Where 9p actually costs you: a small measurement of WSL file I/O from the Windows side

> Takeaway: **listing is fine; reading file after file is not.** On this machine, reading 200
> small files sequentially through `\\wsl.localhost\…` took 3.7–4.5 s (19–22 ms each),
> while reading the same files in one distro command took 0.38–0.64 s. The disk is not the
> problem — one VM-boundary round trip per file is.

This post gives the method, the numbers, and what the numbers do not say.

## 1. Method

One machine (Windows 11 + WSL 2 Ubuntu, x86_64), one file set: 200 text files, 200 lines
each, ~800 KiB total, on the distro's ext4.

**A. The 9p path** (read the UNC path from Windows):

```powershell
$unc = "\\wsl.localhost\ubuntu\home\andy\...\bench"
Measure-Command { Get-ChildItem -LiteralPath $unc -File | Out-Null }
$files = Get-ChildItem -LiteralPath $unc -File
Measure-Command { foreach ($f in $files) { Get-Content -LiteralPath $f.FullName -Raw | Out-Null } }
```

**B. The in-distro path** (one `wsl.exe` call, read inside the process):

```powershell
Measure-Command { & wsl.exe -d ubuntu --exec sh -c 'cat /home/andy/.../bench/*.txt' | Out-Null }
```

Each item ran 3–5 times; the first run is recorded separately (cold cache).

## 2. Numbers

| Operation | 9p (Windows side) | In the distro (one call) |
|---|---|---|
| List 200 files | 10.3–10.7 ms (135 ms cold) | — |
| Read 200 small files sequentially | **3,732–4,524 ms** (19–22 ms/file) | **380–636 ms** (includes process start) |
| First cold read of the 200 files | 10,170 ms | — |

Against the numbers the repository already records
([PERFORMANCE.md](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/PERFORMANCE.md)):

| Scenario | Value | Source |
|---|---|---|
| 16 concurrent shared reads (resident native agent) | **2.4–4.1 ms each** | ADR 0002, after A7 |
| One file operation including the host round trip | p95 ≈ 22 ms | ROADMAP-1.0 metrics |
| `listDir` | p95 5.1 ms | `probe:gui-preview`, 20 runs |

So: a single 9p read (19–22 ms) and one agent round trip (p95 22 ms) are in the same
order — but the plugin batches requests into one frame, and at 16-way concurrency each
read costs 2.4–4.1 ms. That is what turns "4 seconds for 200 files" into "tens of
milliseconds".

## 3. Where the time goes

1. **One boundary round trip per file.** Open, read and close each cross 9p; with many
   small files the fixed cost dominates and file size barely matters.
2. **`wsl.exe` is not a substitute.** One `wsl.exe` invocation carries roughly 270–350 ms
   of process startup (the `ls` row above is that order), so "read a batch with one
   `wsl.exe cat`" only pays off for large batches; per-call use is slower.
3. **Caching only helps hot files.** Cold 10.2 s versus warm 3.7 s shows the system cache
   rescuing some of it — but not the first file-tree open or the first `git status`, which
   are exactly the cold-and-many cases.
4. **Writes mirror reads.** And on 9p, symlinks and permission bits are not faithful —
   that part is a correctness problem, not a performance one.

## 4. How the plugin avoids it

In one sentence: **move the reads inside the distro, and keep them resident.**

- a resident static-musl agent serves file operations over one stdio pipe; `resolve`,
  `listDir`, `stat` and `readText` all complete inside the distro, on ext4;
- requests batch into a single frame (the A7 shared read agent): 2.4–4.1 ms at 16-way
  concurrency;
- path routing sends `\\wsl.localhost\…` to the distro backend and drive paths to the host
  backend, so the GUI file tree, previews and the model's file tools share one path;
- commands run in the distro's login shell and the terminal opens inside the distro — one
  execution world.

## 5. What these numbers do not say

- **Not about other machines.** Absolute values depend on CPU, AV software and how `/mnt`
  is mounted; the ratio and the cold/warm split are what transfer.
- **Not about all of `git`.** A `git status` includes process and index work; the plugin's
  snapshot call dropping from ~232 ms to ~1.6 ms is the file-side segment, not the whole
  command's wall clock.
- **Not "9p is useless".** A few large files, a one-off copy — 9p is fine. The problem is
  "many small files × many operations".
- **Not "the sandbox is stronger".** Performance and isolation are separate; the boundary
  is described in [LIMITATIONS](https://github.com/Big-Dao/dsh-plugin-wsl-env/blob/main/docs/LIMITATIONS.md).

## 6. Reproduce it

Save the PowerShell snippets as a `.ps1`; generate the files with
`for f in $(seq 200); do seq 1 200 > f$f.txt; done`. Different absolute numbers are
expected — record cold and warm separately and compare the milliseconds-per-file ratio.

If you measure something more interesting on your machine (9p behaving badly under a
particular AV setup, say), post it in
[Discussions](https://github.com/Big-Dao/dsh-plugin-wsl-env/discussions/142). And if the
plugin is useful, a [star](https://github.com/Big-Dao/dsh-plugin-wsl-env?ref=article3-en) helps.
