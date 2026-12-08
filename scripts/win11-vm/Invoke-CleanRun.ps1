#Requires -RunAsAdministrator
<#
.SYNOPSIS
  One elevated entry point: wait for the ISO, create the clean VM, then collect the timing.

.DESCRIPTION
  New-CleanWin11Vm.ps1 needs administrator rights once; Measure-FirstRun.ps1 does not care,
  but running both from the same elevated window keeps the whole A4 run to a single UAC
  prompt. The ISO download can be in flight already (the BITS job started by
  docs/superpowers has the same destination), so this script waits for it instead of
  downloading twice.

.PARAMETER Iso
  Where the Windows 11 media is (or will be).

.PARAMETER SkipMeasure
  Create and start the VM, then return immediately instead of waiting for the guest.
#>
[CmdletBinding()]
param(
  [string] $Iso = "C:\Users\andyz\Downloads\Win11-LTSC-Eval-x64.iso",
  [string] $Root = "C:\Hyper-V\dsh-a4",
  [string] $VmName = "dsh-a4-clean",
  [switch] $SkipMeasure,
  [int] $IsoTimeoutMinutes = 180
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path
function Say([string] $m) { Write-Host ("[{0}] {1}" -f (Get-Date).ToString("HH:mm:ss"), $m) -ForegroundColor Cyan }

Say "waiting for media at $Iso"
$deadline = (Get-Date).AddMinutes($IsoTimeoutMinutes)
$lastSize = -1
$stableFor = 0
while ((Get-Date) -lt $deadline) {
  $job = Get-BitsTransfer -ErrorAction SilentlyContinue | Where-Object { $_.DisplayName -eq "Win11 ISO" -and $_.JobState -ne "Transferred" } | Select-Object -First 1
  if ($job) {
    $pct = if ($job.BytesTotal -gt 0) { [int](100 * $job.BytesTransferred / $job.BytesTotal) } else { 0 }
    if ($pct -ne $lastSize) { Say ("iso {0}% ({1:N1}/{2:N1} GB)" -f $pct, ($job.BytesTransferred / 1GB), ($job.BytesTotal / 1GB)); $lastSize = $pct }
    Start-Sleep -Seconds 20
    continue
  }
  if (Test-Path $Iso) {
    $size = (Get-Item $Iso).Length
    if ($size -eq $lastSize) { $stableFor++ } else { $stableFor = 0 }
    if ($stableFor -ge 2 -and $size -gt 4GB) { Say ("iso ready: {0:N1} GB" -f ($size / 1GB)); break }
    $lastSize = $size
  }
  Start-Sleep -Seconds 20
}

if (-not (Test-Path $Iso)) { throw "ISO never arrived: $Iso" }
if ((Get-Item $Iso).Length -lt 4GB) { throw "ISO looks truncated: $Iso" }

Say "creating the clean VM"
& (Join-Path $here "New-CleanWin11Vm.ps1") -Iso $Iso -Root $Root -VmName $VmName

if ($SkipMeasure) { Say "VM started; run Measure-FirstRun.ps1 when the guest is up"; return }

Say "waiting for the guest to provision (this includes the Windows install)"
& (Join-Path $here "Measure-FirstRun.ps1") -VmName $VmName -Root $Root
