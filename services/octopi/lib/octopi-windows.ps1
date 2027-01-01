param(
  [Parameter(Mandatory = $true)][ValidateSet("query", "admin", "write", "boot")][string]$Action,
  [int]$Disk = -1,
  [string]$ImagePath = "",
  [string]$BootRoot = ""
)

$ErrorActionPreference = "Stop"

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

if ($Action -eq "admin") {
  @{ admin = (Test-Admin) } | ConvertTo-Json -Compress
  exit 0
}

if ($Disk -lt 0) { throw "Disk number is required" }

if ($Action -eq "query") {
  $disk = Get-Disk -Number $Disk
  $physical = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq "$Disk" } | Select-Object -First 1
  $parts = @(Get-Partition -DiskNumber $Disk -ErrorAction SilentlyContinue)
  $volumes = @()
  foreach ($part in $parts) {
    if (-not $part.DriveLetter) { continue }
    $vol = Get-Volume -DriveLetter $part.DriveLetter -ErrorAction SilentlyContinue
    $volumes += @{
      DriveLetter = [string]$part.DriveLetter
      FileSystemLabel = if ($vol) { [string]$vol.FileSystemLabel } else { "" }
      Path = ""
    }
  }
  $oneDrive = [string]$env:OneDrive
  $oneLetter = ""
  if ($oneDrive -match "^([A-Za-z]):") { $oneLetter = $Matches[1] }
  $systemDrive = ([string]$env:SystemDrive).TrimEnd(":")
  @{
    number = [int]$disk.Number
    SerialNumber = [string]$disk.SerialNumber
    Size = [int64]$disk.Size
    BusType = [string]$disk.BusType
    FriendlyName = [string]$disk.FriendlyName
    Model = if ($physical) { [string]$physical.Model } else { [string]$disk.FriendlyName }
    IsBoot = [bool]$disk.IsBoot
    IsSystem = [bool]$disk.IsSystem
    volumes = $volumes
    systemDrive = $systemDrive
    oneDriveLetter = $oneLetter
  } | ConvertTo-Json -Compress -Depth 5
  exit 0
}

if (-not (Test-Admin)) {
  throw "Flashing a disk requires an elevated Administrator shell."
}

if ($Action -eq "write") {
  if (-not $ImagePath -or -not (Test-Path -LiteralPath $ImagePath)) { throw "Image path is missing" }
  $disk = Get-Disk -Number $Disk
  if ($disk.IsBoot -or $disk.IsSystem) { throw "Refusing to write the boot or system disk" }
  try { Set-Disk -Number $Disk -IsReadOnly $false } catch { }
  try { Set-Disk -Number $Disk -IsOffline $true } catch { }
  $parts = @(Get-Partition -DiskNumber $Disk -ErrorAction SilentlyContinue)
  foreach ($part in $parts) {
    if ($part.DriveLetter) {
      try { Remove-PartitionAccessPath -DiskNumber $Disk -PartitionNumber $part.PartitionNumber -AccessPath "$($part.DriveLetter):\" -ErrorAction SilentlyContinue } catch { }
    }
  }
  $image = [System.IO.File]::Open($ImagePath, "Open", "Read", "Read")
  $destPath = "\\.\PhysicalDrive$Disk"
  $dest = New-Object System.IO.FileStream($destPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
  try {
    $buffer = New-Object byte[] (4MB)
    while (($read = $image.Read($buffer, 0, $buffer.Length)) -gt 0) {
      $dest.Write($buffer, 0, $read)
    }
    $dest.Flush()
  } finally {
    $dest.Close()
    $image.Close()
  }
  try { Set-Disk -Number $Disk -IsOffline $false } catch { }
  Update-HostStorageCache
  @{ wrote = $true; disk = $Disk } | ConvertTo-Json -Compress
  exit 0
}

if ($Action -eq "boot") {
  Update-HostStorageCache
  Start-Sleep -Seconds 2
  $part = Get-Partition -DiskNumber $Disk | Where-Object { $_.DriveLetter } | Select-Object -First 1
  if (-not $part) { throw "The flashed card has no drive letter. Reinsert the reader and retry the first-boot file write." }
  @{ bootRoot = "$($part.DriveLetter):\" } | ConvertTo-Json -Compress
  exit 0
}
