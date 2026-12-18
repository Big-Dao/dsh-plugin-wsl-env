# Runs inside the guest (copied there by autounattend.xml) at first logon.
#
# Everything here is part of the measurement: the guest starts with a bare Windows, and
# this script does what a new user would — enable WSL 2, get a distro, install Node,
# install the harness, install the plugin, run the doctor. Progress is written to
# C:\dsh-timing.json after every step, which is also the resume state: if a step needs a
# reboot, a RunOnce entry re-runs this script and finished steps are skipped.
#
# The host reads both files over PowerShell Direct (Measure-FirstRun.ps1), so the guest
# needs no share and opens no port.

$ErrorActionPreference = "Continue"
$log = "C:\dsh-timing.log"
$report = "C:\dsh-timing.json"
$self = "C:\provision-in-vm.ps1"

function Now { (Get-Date).ToUniversalTime().ToString("o") }
function Say([string] $m) { ("[{0}] {1}" -f (Now), $m) | Tee-Object -FilePath $log -Append }
function Load {
  if (Test-Path $report) {
    try { return (Get-Content -Raw $report | ConvertFrom-Json) } catch { return $null }
  }
  return $null
}
function Save($state) { $state | ConvertTo-Json -Depth 8 | Set-Content -Path $report -Encoding UTF8 }
function StepDone($state, [string] $name) {
  $steps = $state.PSObject.Properties["steps"]
  if (-not $steps -or -not $steps.Value) { return $false }
  $one = $steps.Value.PSObject.Properties[$name]
  return [bool]($one -and $one.Value.ok)
}
function Run-Step($state, [string] $name, [scriptblock] $body) {
  if (StepDone $state $name) { Say "skip (done): $name"; return }
  Say "start: $name"
  $t0 = Get-Date
  if (-not $state.PSObject.Properties["steps"]) {
    $state | Add-Member -NotePropertyName steps -NotePropertyValue ([pscustomobject]@{}) -Force
  }
  try {
    & $body
    $entry = [pscustomobject]@{ seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1); ok = $true }
    $state.steps | Add-Member -NotePropertyName $name -NotePropertyValue $entry -Force
    Save $state
    Say ("done: {0} ({1:N1}s)" -f $name, $entry.seconds)
  } catch {
    $entry = [pscustomobject]@{ seconds = [math]::Round(((Get-Date) - $t0).TotalSeconds, 1); ok = $false; error = "$_" }
    $state.steps | Add-Member -NotePropertyName $name -NotePropertyValue $entry -Force
    $state | Add-Member -NotePropertyName ok -NotePropertyValue $false -Force
    $state | Add-Member -NotePropertyName error -NotePropertyValue "$_" -Force
    Save $state
    Say ("FAILED: {0}: {1}" -f $name, $_)
    throw
  }
}

# ---------------------------------------------------------------------------
$state = Load
if (-not $state) {
  $state = [pscustomobject]@{ firstLogon = (Now); steps = [pscustomobject]@{} }
  Save $state
} else {
  Say "resuming after reboot"
}

$env:Path = [Environment]::GetEnvironmentVariable("Path", "Machine") + ";" + [Environment]::GetEnvironmentVariable("Path", "User")

try {
  Run-Step $state "windows-ready" {
    $deadline = (Get-Date).AddMinutes(5)
    while (-not (Get-Process explorer -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 2 }
    powercfg /change standby-timeout-ac 0
    powercfg /change monitor-timeout-ac 30
  }

  Run-Step $state "wsl-features" {
    $r1 = Enable-WindowsOptionalFeature -Online -FeatureName Microsoft-Windows-Subsystem-Linux -NoRestart -WarningAction SilentlyContinue
    $r2 = Enable-WindowsOptionalFeature -Online -FeatureName VirtualMachinePlatform -NoRestart -WarningAction SilentlyContinue
    if ($r1.RestartNeeded -or $r2.RestartNeeded) {
      # Reboot once, then this script resumes from C:\dsh-timing.json.
      $cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $self"
      New-ItemProperty -Path "HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\RunOnce" -Name "dsh-provision" -Value $cmd -PropertyType String -Force | Out-Null
      $state | Add-Member -NotePropertyName rebootedAt -NotePropertyValue (Now) -Force
      Save $state
      Say "rebooting to finish the WSL feature install"
      Restart-Computer -Force
      Start-Sleep -Seconds 600
      throw "reboot scheduled"
    }
  }

  Run-Step $state "wsl-runtime" {
    # Gets the WSL 2 kernel and the store-free WSL executable.
    & wsl.exe --version 2>&1 | ForEach-Object { Say $_ }
    if ($LASTEXITCODE -ne 0) {
      Start-Process -FilePath wsl.exe -ArgumentList "--install","--no-distribution","--web-download" -Wait -NoNewWindow
      Start-Sleep -Seconds 30
    }
    $status = (& wsl.exe --status 2>&1 | Out-String) -replace "\s+", " "
    Say ("wsl --status: " + $status.Trim())
    $version = (& wsl.exe --version 2>&1 | Out-String) -replace "\s+", " "
    $state | Add-Member -NotePropertyName wslVersion -NotePropertyValue $version.Trim() -Force
    Save $state
  }

  Run-Step $state "distro" {
    $rootfs = "C:\ubuntu-base.tar.gz"
    $url = "https://cdimage.ubuntu.com/ubuntu-base/releases/24.04/release/ubuntu-base-24.04.3-base-amd64.tar.gz"
    Say "downloading $url"
    Invoke-WebRequest -Uri $url -OutFile $rootfs -UseBasicParsing
    & wsl.exe --import Ubuntu C:\wsl\Ubuntu $rootfs --version 2 2>&1 | ForEach-Object { Say $_ }
    # systemd inside the distro is what the plugin's session scope needs.
    & wsl.exe -d Ubuntu -u root -- bash -lc "printf '[user]\ndefault=root\n[boot]\nsystemd=true\n[interop]\nenabled=true\n' > /etc/wsl.conf"
    & wsl.exe --terminate Ubuntu | Out-Null
    & wsl.exe --set-default Ubuntu | Out-Null
    & wsl.exe -d Ubuntu -u root -- bash -lc "export DEBIAN_FRONTEND=noninteractive; apt-get update -qq && apt-get install -y -qq bubblewrap curl git ca-certificates >/dev/null && echo apt-ok"
    $kernel = (& wsl.exe -d Ubuntu -u root -- bash -lc "uname -sr" 2>&1 | Out-String).Trim()
    Say "kernel: $kernel"
    $systemd = (& wsl.exe -d Ubuntu -u root -- bash -lc "systemctl is-system-running 2>&1 || true" | Out-String).Trim()
    Say "systemd: $systemd"
    $state | Add-Member -NotePropertyName distroKernel -NotePropertyValue $kernel -Force
    $state | Add-Member -NotePropertyName distroSystemd -NotePropertyValue $systemd -Force
    Save $state
  }

  Run-Step $state "node" {
    $shasums = Invoke-WebRequest -Uri "https://nodejs.org/dist/latest-v24.x/SHASUMS256.txt" -UseBasicParsing
    $line = ($shasums.Content -split "`n" | Where-Object { $_ -match "win-x64\.zip$" } | Select-Object -First 1).Trim()
    $file = $line.Split(" ")[-1]
    Say "node artifact: $file"
    Invoke-WebRequest -Uri "https://nodejs.org/dist/latest-v24.x/$file" -OutFile "C:\node.zip" -UseBasicParsing
    Expand-Archive -Path "C:\node.zip" -DestinationPath "C:\node" -Force
    $dir = (Get-ChildItem C:\node -Recurse -Filter node.exe | Select-Object -First 1).DirectoryName
    [Environment]::SetEnvironmentVariable("Path", "$dir;" + [Environment]::GetEnvironmentVariable("Path", "Machine"), "Machine")
    $env:Path = "$dir;" + $env:Path
    $nodeVersion = (& node.exe --version).Trim()
    Say "node $nodeVersion"
    $state | Add-Member -NotePropertyName node -NotePropertyValue $nodeVersion -Force
    Save $state
  }

  Run-Step $state "harness" {
    # The plugin's engines.dsh floor is >=0.3.0-rc.1. npm `latest` has satisfied it since
    # 0.3.0-rc.3 (2026-12-18), while `@alpha` (0.3.0-alpha.1) is BELOW the floor and would
    # stop the run at `incompatible-version` for the wrong reason. The installed version is
    # recorded in the report, so a later floor raise shows up as a failed `plugin` step.
    & npm.cmd install -g @deepseek-ai/dsh@latest 2>&1 | ForEach-Object { Say $_ }
    $root = (& npm.cmd root -g).Trim()
    $bin = Join-Path $root "@deepseek-ai\dsh\bin\dsh.js"
    if (-not (Test-Path $bin)) { throw "dsh entry not found at $bin" }
    $version = (& node.exe $bin --version 2>&1 | Out-String).Trim()
    Say "dsh --version: $version"
    $state | Add-Member -NotePropertyName dshVersion -NotePropertyValue $version -Force
    $state | Add-Member -NotePropertyName dshBin -NotePropertyValue $bin -Force
    Save $state
  }

  Run-Step $state "plugin" {
    $bin = $state.dshBin
    & node.exe $bin plugin --profile web add dsh-plugin-wsl-env 2>&1 | ForEach-Object { Say $_ }
    $installed = (& node.exe $bin plugin --profile web list 2>&1 | Out-String)
    Say $installed
    $state | Add-Member -NotePropertyName pluginList -NotePropertyValue $installed.Trim() -Force
    Save $state
  }

  Run-Step $state "doctor" {
    $out = "C:\doctor"
    New-Item -ItemType Directory -Force -Path $out | Out-Null
    Push-Location $out
    & cmd.exe /c "npx -y dsh-plugin-wsl-env --bundle doctor.json" 2>&1 | ForEach-Object { Say $_ }
    $code = $LASTEXITCODE
    Pop-Location
    $bundle = Join-Path $out "doctor.json"
    if (Test-Path $bundle) {
      $json = Get-Content -Raw $bundle
      $verdict = "unknown"
      try { $verdict = ($json | ConvertFrom-Json).verdict } catch { }
      $state | Add-Member -NotePropertyName doctorBundle -NotePropertyValue $bundle -Force
      $state | Add-Member -NotePropertyName doctorVerdict -NotePropertyValue $verdict -Force
      Say "doctor verdict: $verdict (exit $code)"
    } else {
      throw "doctor produced no bundle (exit $code)"
    }
    Save $state
  }

  $state | Add-Member -NotePropertyName finished -NotePropertyValue (Now) -Force
  $state | Add-Member -NotePropertyName ok -NotePropertyValue $true -Force
  Save $state
  Say "all steps finished"
} catch {
  if ("$($state.error)" -notmatch "reboot scheduled") {
    $state | Add-Member -NotePropertyName ok -NotePropertyValue $false -Force
    $state | Add-Member -NotePropertyName error -NotePropertyValue "$_" -Force
    Save $state
    Say "FAILED: $_"
  }
}
