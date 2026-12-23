#!/usr/bin/env pwsh
# Open a WSL folder in VS Code through Remote-WSL — the full Linux
# integration (distro shell, extensions in the distro, local ext4 speed) —
# instead of the degraded UNC share (9p files, Windows terminal, Windows
# extensions).
#
#   scripts/open-wsl-vscode.ps1 -Path "\\wsl.localhost\ubuntu\home\me\proj"
#   scripts/open-wsl-vscode.ps1 -Path "\\wsl$\ubuntu\home\me\proj"
#   scripts/open-wsl-vscode.ps1 -Path "/home/me/proj" -Distro ubuntu
#
# Requires VS Code on PATH (the `code` shim) and the Remote-WSL extension.

param(
  [Parameter(Mandatory = $true)][string]$Path,
  [string]$Distro
)

$ErrorActionPreference = "Stop"

# Shape 1: a WSL UNC path carries its own distro name. Both share spellings
# are accepted: the modern `\\wsl.localhost\<distro>\...` and `\\wsl$\<distro>\...`.
if ($Path -match '^\\\\wsl(?:\$|\.localhost)?\\([^\\]+)(?:\\(.*))?$') {
  $Distro = $Matches[1]
  $rest = if ($Matches.Count -gt 2 -and $null -ne $Matches[2]) { $Matches[2] } else { "" }
  $LinuxPath = "/" + ($rest -replace '\\', '/')
}
elseif ($Path -match '^/') {
  # Shape 2: a Linux path needs the distro named explicitly.
  if (-not $Distro) { throw "open-wsl-vscode: a Linux path requires -Distro" }
  $LinuxPath = $Path -replace '\\', '/'
}
else {
  throw "open-wsl-vscode: not a WSL UNC path or a Linux path: $Path"
}
$Distro = $Distro.Trim()
if (-not $Distro) { throw "open-wsl-vscode: the distro name is empty" }

# Percent-encode every path segment: spaces, '#', '?' and '%' are URI syntax,
# not path text. `[Uri]::EscapeDataString` encodes a segment without touching
# the '/' separators between segments.
$segments = @($LinuxPath -split '/' | Where-Object { $_.Length -gt 0 } | ForEach-Object { [System.Uri]::EscapeDataString($_) })
$encodedPath = "/" + ($segments -join "/")
$encodedDistro = [System.Uri]::EscapeDataString($Distro)
$Uri = "vscode-remote://wsl+$encodedDistro$encodedPath"
Write-Output "opening $Uri"

$codeCommand = $null
foreach ($candidate in @("code", "code.cmd", "code.exe")) {
  if ($null -ne $codeCommand) { break }
  $codeCommand = Get-Command $candidate -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
}
if ($null -eq $codeCommand) { throw "open-wsl-vscode: code was not found on PATH" }
$codePath = $codeCommand.Source

$arguments = @("--folder-uri", $Uri)
$onWindows = $env:OS -eq "Windows_NT"
# A leftover ELECTRON_RUN_AS_NODE from the calling terminal makes VS Code start
# as a plain Node process instead of opening the folder. Hide it from the
# child and restore it after, so the caller's environment is untouched.
$previousNodeMode = [Environment]::GetEnvironmentVariable("ELECTRON_RUN_AS_NODE")
$exitCode = 0
try {
  Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
  if ($onWindows -and $codePath -match '\.(?:cmd|bat)$') {
    # A .cmd shim runs through cmd.exe, which expands `%...%` in quoted
    # arguments (percent-encoded URIs contain several) and reads other
    # metacharacters specially. Pass the URI through an environment variable:
    # cmd expands the value once as data, never as syntax.
    $env:DSH_OPEN_VSCODE_URI = $Uri
    try {
      $info = [System.Diagnostics.ProcessStartInfo]::new()
      $info.FileName = $env:ComSpec
      $info.UseShellExecute = $false
      $info.Arguments = "/d /s /c `"`"$codePath`" --folder-uri `"%DSH_OPEN_VSCODE_URI%`"`""
      $process = [System.Diagnostics.Process]::Start($info)
      $process.WaitForExit()
      $exitCode = $process.ExitCode
    }
    finally {
      Remove-Item Env:\DSH_OPEN_VSCODE_URI -ErrorAction SilentlyContinue
    }
  }
  else {
    & $codePath @arguments
    $exitCode = $LASTEXITCODE
  }
}
finally {
  if ($null -ne $previousNodeMode) { $env:ELECTRON_RUN_AS_NODE = $previousNodeMode }
  else { Remove-Item Env:\ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue }
}

if ($exitCode -ne 0) { throw "code exited $exitCode" }
