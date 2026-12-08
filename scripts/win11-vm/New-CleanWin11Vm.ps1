#Requires -RunAsAdministrator
<#
.SYNOPSIS
  Create the clean Windows 11 VM that Measures/FirstRun timing is taken on.

.DESCRIPTION
  Builds three things under -Root:
    os.vhdx        the guest's system disk (dynamic, -DiskGB)
    answers.vhdx   a tiny FAT32 disk holding autounattend.xml, provision-in-vm.ps1
                   and the install log; Windows Setup picks the answer file up from any
                   drive, and the guest reads the provisioning script from the same disk
    dsh-a4-clean   the VM itself: generation 2, vTPM, Secure Boot, nested virtualization

  The install is unattended: no key presses, no OOBE, no Microsoft account. The password
  for the `demo` account is generated here and stored next to the disks (the guest's
  PowerShell Direct channel needs it), so nothing in this repository contains a secret.

.PARAMETER Iso
  Path to Windows 11 installation media. When omitted the LTSC evaluation ISO is
  downloaded once into -Root.

.PARAMETER Root
  Working directory for disks and the generated answer file.

.PARAMETER DiskGB
  System disk size. 64 GB leaves room for Windows, WSL and a distro.

.PARAMETER MemoryGB
  Startup memory; dynamic memory is enabled with the same value as maximum.
#>
[CmdletBinding()]
param(
  [string] $Iso,
  [string] $Root = "C:\Hyper-V\dsh-a4",
  [int] $DiskGB = 64,
  [int] $MemoryGB = 8,
  [int] $Cpu = 4,
  [string] $VmName = "dsh-a4-clean",
  [string] $Switch = ""
)

$ErrorActionPreference = "Stop"
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

function Say([string] $message) { Write-Host "==> $message" -ForegroundColor Cyan }

# --- preconditions -----------------------------------------------------------
if (-not (Get-Command New-VM -ErrorAction SilentlyContinue)) {
  throw "Hyper-V is not available. Enable the Hyper-V feature (requires a reboot) and rerun."
}
if (Get-VM -Name $VmName -ErrorAction SilentlyContinue) {
  throw "VM '$VmName' already exists. Remove it first: Remove-VM $VmName -Force"
}
if ((Get-CimInstance Win32_ComputerSystem).HypervisorPresent -ne $true) {
  throw "The hypervisor is not running; Hyper-V must be enabled for nested WSL 2 inside the guest."
}
$free = (Get-PSDrive C).Free / 1GB
if ($free -lt ($DiskGB + 15)) {
  throw ("Not enough free space on C: {0:N1} GB free, {1:N1} GB wanted for disks plus the ISO." -f $free, ($DiskGB + 15))
}

New-Item -ItemType Directory -Force -Path $Root | Out-Null

if (-not $Switch) {
  $Switch = (Get-VMSwitch | Select-Object -First 1 -ExpandProperty Name)
  if (-not $Switch) { throw "No virtual switch found; pass -Switch." }
}

# --- media -------------------------------------------------------------------
if (-not $Iso) {
  $Iso = Join-Path $Root "Win11-LTSC-Eval-x64.iso"
  if (-not (Test-Path $Iso)) {
    Say "downloading Windows 11 Enterprise LTSC evaluation (~5 GB, once)"
    $job = Start-BitsTransfer -DisplayName "Win11 LTSC eval" -Source "https://go.microsoft.com/fwlink/?linkid=2289029" `
      -Destination $Iso -Asynchronous -Priority Foreground
    $last = -1
    while ($job.JobState -in @("Connecting", "Transferring", "Queued")) {
      Start-Sleep -Seconds 10
      $pct = if ($job.BytesTotal -gt 0) { [int](100 * $job.BytesTransferred / $job.BytesTotal) } else { 0 }
      if ($pct -ne $last) { Write-Host ("    {0}% of {1:N1} GB" -f $pct, ($job.BytesTotal / 1GB)); $last = $pct }
    }
    Complete-BitsTransfer -BitsJob $job
  }
}
if (-not (Test-Path $Iso)) { throw "ISO not found: $Iso" }
$isoSize = [math]::Round((Get-Item $Iso).Length / 1GB, 2)
Say "media: $Iso ($isoSize GB)"

# --- disks -------------------------------------------------------------------
$osDisk = Join-Path $Root "os.vhdx"
$answerDisk = Join-Path $Root "answers.vhdx"
$password = -join ((48..57) + (65..90) + (97..122) | Get-Random -Count 24 | ForEach-Object { [char]$_ })
$password | Set-Content -Path (Join-Path $Root "admin-password.txt") -NoNewline
# The guest gets its own random password: a fixed one would be a credential in the repo.

if (-not (Test-Path $osDisk)) {
  Say "creating a $DiskGB GB dynamic system disk"
  New-VHD -Path $osDisk -SizeBytes ($DiskGB * 1GB) -Dynamic | Out-Null
}

Say "building the answer disk"
$answerVhd = New-VHD -Path $answerDisk -SizeBytes 256MB -Dynamic -ErrorAction Stop
$disk = Mount-VHD -Path $answerDisk -PassThru
$diskNumber = ($disk | Get-Disk).Number
Initialize-Disk -Number $diskNumber -PartitionStyle MBR -ErrorAction SilentlyContinue | Out-Null
$partition = New-Partition -DiskNumber $diskNumber -UseMaximumSize -AssignDriveLetter
$letter = $partition.DriveLetter
Format-Volume -Partition $partition -FileSystem FAT32 -NewFileSystemLabel "ANSWERS" -Confirm:$false | Out-Null
$answerText = Get-Content -Raw (Join-Path $here "autounattend.xml")
$answerText.Replace("__ADMIN_PASSWORD__", [Security.SecurityElement]::Escape($password)) |
  Set-Content -Path "${letter}:\autounattend.xml" -Encoding ASCII -NoNewline
Copy-Item (Join-Path $here "provision-in-vm.ps1") "${letter}:\provision-in-vm.ps1"
"# dsh first-run harness: provisioning runs at first logon" | Set-Content "${letter}:\README.txt" -Encoding ASCII
Dismount-VHD -Path $answerDisk

# --- vm ----------------------------------------------------------------------
Say "creating $VmName (gen 2, vTPM, nested virtualization, $Cpu vCPU, $MemoryGB GB)"
$vm = New-VM -Name $VmName -Generation 2 -MemoryStartupBytes ($MemoryGB * 1GB) -VHDPath $osDisk -SwitchName $Switch
Set-VM -Name $VmName -ProcessorCount $Cpu -DynamicMemory -MemoryMinimumBytes (2GB) -MemoryMaximumBytes ($MemoryGB * 1GB) -AutomaticStartAction Nothing
Set-VMProcessor -VMName $VmName -ExposeVirtualizationExtensions $true   # WSL 2 inside the guest
Set-VMFirmware -VMName $VmName -EnableSecureBoot On -SecureBootTemplate "MicrosoftWindows"
Set-VMKeyProtector -VMName $VmName -NewLocalKeyProtector
Enable-VMTPM -VMName $VmName
Add-VMHardDiskDrive -VMName $VmName -Path $answerDisk -ControllerType SCSI -ControllerNumber 0 -ControllerLocation 1
Add-VMDvdDrive -VMName $VmName -Path $Iso -ControllerNumber 0 -ControllerLocation 2
$dvd = Get-VMDvdDrive -VMName $VmName
Set-VMFirmware -VMName $VmName -FirstBootDevice $dvd
Set-VM -Name $VmName -CheckpointType Disabled

Say "starting the VM; unattended install takes roughly 15-25 minutes"
Start-VM -Name $VmName
Write-Host ""
Write-Host "next: powershell -ExecutionPolicy Bypass -File $(Join-Path $here 'Measure-FirstRun.ps1') -VmName $VmName -Root $Root"
