#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Wait for the clean VM to finish provisioning, then pull its timing report out.

.DESCRIPTION
  Talks to the guest over PowerShell Direct (the VMBus), so the guest needs no network
  share and no open port. Polls for C:\dsh-timing.json, which provision-in-vm.ps1 writes
  after every step, and copies it to the host when the guest is done (ok = true or false).
  Prints the step table and writes docs/performance/first-run-clean-vm.json next to the
  repository so the result can be quoted.

.PARAMETER TimeoutMinutes
  How long to wait for the guest. A clean install plus provisioning usually lands between
  25 and 45 minutes; the default allows for a slow network.
#>
[CmdletBinding()]
param(
  [string] $VmName = "dsh-a4-clean",
  [string] $Root = "C:\Hyper-V\dsh-a4",
  [int] $TimeoutMinutes = 120,
  [string] $Out = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
$repo = Resolve-Path (Join-Path $here "..\..")
if (-not $Out) { $Out = Join-Path $repo "docs\performance\first-run-clean-vm.json" }

if (-not (Get-VM -Name $VmName -ErrorAction SilentlyContinue)) { throw "VM '$VmName' not found." }
$passwordFile = Join-Path $Root "admin-password.txt"
if (-not (Test-Path $passwordFile)) { throw "Missing $passwordFile (created by New-CleanWin11Vm.ps1)." }
$password = Get-Content -Raw $passwordFile
$secure = ConvertTo-SecureString $password -AsPlainText -Force
$cred = New-Object System.Management.Automation.PSCredential("demo", $secure)

function Say([string] $m) { Write-Host "==> $m" -ForegroundColor Cyan }

Say "waiting for PowerShell Direct to answer inside $VmName"
$deadline = (Get-Date).AddMinutes($TimeoutMinutes)
$session = $null
while ((Get-Date) -lt $deadline) {
  try {
    $session = New-PSSession -VMName $VmName -Credential $cred -ErrorAction Stop
    break
  } catch {
    Start-Sleep -Seconds 20
  }
}
if (-not $session) { throw "The guest never accepted PowerShell Direct." }

try {
  Say "waiting for the provisioning report"
  $last = ""
  while ((Get-Date) -lt $deadline) {
    $exists = Invoke-Command -Session $session -ScriptBlock { Test-Path C:\dsh-timing.json }
    if ($exists) {
      $raw = Invoke-Command -Session $session -ScriptBlock { Get-Content -Raw C:\dsh-timing.json }
      try { $report = $raw | ConvertFrom-Json } catch { $report = $null }
      if ($report) {
        $state = ($report.PSObject.Properties.Name -join ",")
        if ($state -ne $last) {
          Say ("report now: " + $state)
          $last = $state
        }
        if ($report.PSObject.Properties.Name -contains "ok") { break }
      }
    }
    Start-Sleep -Seconds 15
  }

  $log = Invoke-Command -Session $session -ScriptBlock { if (Test-Path C:\dsh-timing.log) { Get-Content -Raw C:\dsh-timing.log } else { "" } }
  $report | Add-Member -NotePropertyName log -NotePropertyValue $log -Force
  New-Item -ItemType Directory -Force -Path (Split-Path -Parent $Out) | Out-Null
  $report | ConvertTo-Json -Depth 8 | Set-Content -Path $Out -Encoding UTF8

  Write-Host ""
  if ($report.ok -eq $true) { Write-Host "RESULT: ok" -ForegroundColor Green } else { Write-Host "RESULT: failed — $($report.error)" -ForegroundColor Red }
  if ($report.steps) {
    $report.steps.PSObject.Properties | ForEach-Object {
      $s = $_.Value
      Write-Host ("  {0,-16} {1,7:N1}s {2}" -f $_.Name, $s.seconds, ($(if ($s.ok) { "" } else { "FAILED: " + $s.error })))
    }
  }
  Write-Host ""
  Write-Host "report: $Out"
} finally {
  Remove-PSSession $session -ErrorAction SilentlyContinue
}
