param(
  [Parameter(Mandatory = $true)][ValidateSet("query", "admin", "write", "boot", "online")][string]$Action,
  [int]$Disk = -1,
  [string]$ImagePath = "",
  [string]$ExpectedJson = "",
  [string]$BootRoot = ""
)

$ErrorActionPreference = "Stop"

function Test-Admin {
  $id = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($id)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-DiskSnapshot {
  param([int]$DiskNumber)

  $disk = Get-Disk -Number $DiskNumber
  $physical = Get-PhysicalDisk | Where-Object { $_.DeviceId -eq "$DiskNumber" } | Select-Object -First 1
  $drive = Get-CimInstance -ClassName Win32_DiskDrive -Filter "Index=$DiskNumber" -ErrorAction SilentlyContinue
  $isRemovable = $false
  if ($disk.PSObject.Properties.Name -contains "IsRemovable") { $isRemovable = [bool]$disk.IsRemovable }
  elseif ($drive -and $drive.Capabilities -contains 7) { $isRemovable = $true }
  elseif ($drive -and ([string]$drive.MediaType -match "Removable")) { $isRemovable = $true }

  $parts = @(Get-Partition -DiskNumber $DiskNumber -ErrorAction SilentlyContinue)
  $volumes = @()
  foreach ($part in $parts) {
    $letter = ""
    if ($part.DriveLetter) { $letter = [string]$part.DriveLetter }
    $vol = $null
    if ($letter) {
      $vol = Get-Volume -DriveLetter $letter -ErrorAction SilentlyContinue
    } else {
      $vol = Get-Volume -Partition $part -ErrorAction SilentlyContinue
    }
    $paths = @()
    if ($part.AccessPaths) { $paths = @($part.AccessPaths | ForEach-Object { [string]$_ }) }
    $uniqueId = ""
    if ($vol -and $vol.UniqueId) { $uniqueId = [string]$vol.UniqueId }
    $volumes += @{
      DriveLetter = $letter
      FileSystemLabel = if ($vol) { [string]$vol.FileSystemLabel } else { "" }
      Path = if ($paths.Count -gt 0) { [string]$paths[0] } else { "" }
      AccessPaths = @($paths)
      UniqueId = $uniqueId
      IsSystem = [bool]$part.IsSystem
      IsBoot = [bool]$part.IsBoot
    }
  }
  $volumes = @($volumes)
  $parts = @($parts)

  $oneDrive = [string]$env:OneDrive
  $oneLetter = ""
  if ($oneDrive -match "^([A-Za-z]):") { $oneLetter = $Matches[1] }
  $systemDrive = ([string]$env:SystemDrive).TrimEnd(":")
  return @{
    number = [int]$disk.Number
    SerialNumber = [string]$disk.SerialNumber
    Size = [int64]$disk.Size
    BusType = [string]$disk.BusType
    FriendlyName = [string]$disk.FriendlyName
    Model = if ($physical) { [string]$physical.Model } else { [string]$disk.FriendlyName }
    IsBoot = [bool]$disk.IsBoot
    IsSystem = [bool]$disk.IsSystem
    IsRemovable = [bool]$isRemovable
    MediaType = if ($physical) { [string]$physical.MediaType } else { "" }
    IsOffline = [bool]$disk.IsOffline
    volumes = @($volumes)
    partitions = @($parts | ForEach-Object { [int]$_.PartitionNumber })
    systemDrive = $systemDrive
    oneDriveLetter = $oneLetter
    oneDrivePath = $oneDrive
  }
}

function Assert-DiskSafe {
  param($Snapshot, $Expected)

  if ([int]$Snapshot.number -ne [int]$Expected.number) { throw "disk number changed before write" }
  if ($Snapshot.IsBoot -or $Snapshot.IsSystem) { throw "Refusing to write the boot or system disk" }
  $bus = ([string]$Snapshot.BusType).ToUpperInvariant()
  if ($bus -ne "USB" -and $bus -ne "SD") { throw "BusType $($Snapshot.BusType) is not USB or SD" }
  if ($bus -ne "USB" -and -not [bool]$Snapshot.IsRemovable) { throw "non-USB disk is not removable" }
  if ([int64]$Snapshot.Size -gt 256GB) { throw "disk is larger than 256 GB" }

  $systemDrive = ([string]$Snapshot.systemDrive).TrimEnd(":").ToUpperInvariant()
  if (-not $systemDrive) { $systemDrive = "C" }
  $oneLetter = ([string]$Snapshot.oneDriveLetter).TrimEnd(":").ToUpperInvariant()
  $onePath = [string]$Snapshot.oneDrivePath
  foreach ($vol in @($Snapshot.volumes)) {
    $letter = ([string]$vol.DriveLetter).TrimEnd(":").ToUpperInvariant()
    if ($letter -and $letter -eq $systemDrive) { throw "disk holds the Windows volume ${letter}:" }
    if ($oneLetter -and $letter -eq $oneLetter) { throw "disk holds the OneDrive volume ${letter}:" }
    if ([bool]$vol.IsSystem) { throw "disk holds a system volume" }
    $label = [string]$vol.FileSystemLabel
    if ($label -match "onedrive") { throw "disk holds a OneDrive volume" }
    foreach ($path in @($vol.AccessPaths + @($vol.Path))) {
      $text = [string]$path
      if (-not $text) { continue }
      if ($text -match "onedrive") { throw "disk holds a OneDrive volume" }
      if ($onePath -and $text.StartsWith($onePath, [StringComparison]::OrdinalIgnoreCase)) { throw "disk holds a OneDrive volume" }
      if ($text -match "^${systemDrive}:\\?$") { throw "disk holds the Windows volume" }
    }
  }

  $expectedSerial = [string]$Expected.serial
  $expectedModel = [string]$Expected.model
  $expectedSize = [int64]$Expected.size
  $tolerance = [int64]$Expected.tolerance
  $serial = [string]$Snapshot.SerialNumber
  $model = [string]$Snapshot.Model
  $friendly = [string]$Snapshot.FriendlyName
  $serialMatch = $expectedSerial -and $serial -and ($serial.ToLowerInvariant() -eq $expectedSerial.ToLowerInvariant())
  if ($expectedSerial -and $serial -and -not $serialMatch) { throw "disk serial does not match the expected serial" }
  $modelMatch = $expectedModel -and (
    ($model.ToLowerInvariant() -eq $expectedModel.ToLowerInvariant()) -or
    ($friendly.ToLowerInvariant() -eq $expectedModel.ToLowerInvariant())
  )
  $sizeMatch = [math]::Abs([int64]$Snapshot.Size - $expectedSize) -le $tolerance
  if (-not ($serialMatch -or ($modelMatch -and $sizeMatch))) {
    throw "disk identity matches neither the expected serial nor the expected model and size"
  }
  if (-not $sizeMatch) { throw "disk size is outside the expected size tolerance" }

  if ([int]$Snapshot.number -ne [int]$Expected.number) { throw "disk number differs from the initial check" }
  if (([string]$Snapshot.BusType) -ne ([string]$Expected.busType)) { throw "disk bus differs from the initial check" }
  if (([string]$Snapshot.Model) -ne ([string]$Expected.diskModel)) { throw "disk model differs from the initial check" }
  if (([string]$Snapshot.FriendlyName) -ne ([string]$Expected.friendlyName)) { throw "disk name differs from the initial check" }
  if (([string]$Snapshot.SerialNumber) -ne ([string]$Expected.diskSerial)) { throw "disk serial differs from the initial check" }
  if ([int64]$Snapshot.Size -ne [int64]$Expected.diskSize) { throw "disk size differs from the initial check" }
  if ([bool]$Snapshot.IsBoot -ne [bool]$Expected.isBoot) { throw "disk boot flag differs from the initial check" }
  if ([bool]$Snapshot.IsSystem -ne [bool]$Expected.isSystem) { throw "disk system flag differs from the initial check" }
  if ([bool]$Snapshot.IsRemovable -ne [bool]$Expected.isRemovable) { throw "disk removable flag differs from the initial check" }
}

function Set-DiskOnlineSafe {
  param([int]$DiskNumber)
  $disk = Get-Disk -Number $DiskNumber
  if ($disk.IsOffline) {
    Set-Disk -Number $DiskNumber -IsOffline $false
  }
  $after = Get-Disk -Number $DiskNumber
  if ($after.IsOffline) { throw "disk $DiskNumber is still offline" }
}

function Initialize-VolumeLockType {
  if ("HdcVolumeLock" -as [type]) { return }
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class HdcVolumeLock {
  public const uint GENERIC_READ = 0x80000000;
  public const uint GENERIC_WRITE = 0x40000000;
  public const uint FILE_SHARE_READ = 0x00000001;
  public const uint FILE_SHARE_WRITE = 0x00000002;
  public const uint OPEN_EXISTING = 3;
  public const uint FSCTL_LOCK_VOLUME = 0x00090018;
  public const uint FSCTL_UNLOCK_VOLUME = 0x0009001C;
  public const uint FSCTL_DISMOUNT_VOLUME = 0x00090020;
  public static readonly IntPtr InvalidHandle = new IntPtr(-1);

  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
  public static extern IntPtr CreateFile(
    string lpFileName,
    uint dwDesiredAccess,
    uint dwShareMode,
    IntPtr lpSecurityAttributes,
    uint dwCreationDisposition,
    uint dwFlagsAndAttributes,
    IntPtr hTemplateFile);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool DeviceIoControl(
    IntPtr hDevice,
    uint dwIoControlCode,
    IntPtr lpInBuffer,
    uint nInBufferSize,
    IntPtr lpOutBuffer,
    uint nOutBufferSize,
    out uint lpBytesReturned,
    IntPtr lpOverlapped);

  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool CloseHandle(IntPtr hObject);

  public static IntPtr OpenVolume(string path) {
    return CreateFile(
      path,
      GENERIC_READ | GENERIC_WRITE,
      FILE_SHARE_READ | FILE_SHARE_WRITE,
      IntPtr.Zero,
      OPEN_EXISTING,
      0,
      IntPtr.Zero);
  }

  public static bool Ioctl(IntPtr handle, uint code) {
    uint returned;
    return DeviceIoControl(handle, code, IntPtr.Zero, 0, IntPtr.Zero, 0, out returned, IntPtr.Zero);
  }
}
"@
}

function ConvertTo-VolumeDevicePath {
  param([string]$UniqueId)
  $text = [string]$UniqueId
  if (-not $text) { return "" }
  $text = $text.TrimEnd("\")
  if ($text.StartsWith("\\?\Volume", [StringComparison]::OrdinalIgnoreCase)) {
    return "\\.\" + $text.Substring(4)
  }
  if ($text.StartsWith("\\.\Volume", [StringComparison]::OrdinalIgnoreCase)) {
    return $text
  }
  return ""
}

function Get-VolumeDevicePath {
  param($Volume, $Partition)
  $candidates = New-Object System.Collections.Generic.List[string]
  if ($Volume -and $Volume.UniqueId) { [void]$candidates.Add([string]$Volume.UniqueId) }
  if ($Partition -and $Partition.AccessPaths) {
    foreach ($path in @($Partition.AccessPaths)) {
      if ($path) { [void]$candidates.Add([string]$path) }
    }
  }
  foreach ($candidate in $candidates) {
    $device = ConvertTo-VolumeDevicePath -UniqueId $candidate
    if ($device) { return $device }
  }
  return ""
}

function Unlock-DiskVolumes {
  param($Handles)
  if (-not $Handles) { return }
  foreach ($handle in @($Handles)) {
    if ($handle -eq [IntPtr]::Zero) { continue }
    if ("HdcVolumeLock" -as [type]) {
      if ($handle -eq [HdcVolumeLock]::InvalidHandle) { continue }
      [void][HdcVolumeLock]::Ioctl($handle, [HdcVolumeLock]::FSCTL_UNLOCK_VOLUME)
      [void][HdcVolumeLock]::CloseHandle($handle)
    }
  }
  if ($Handles -is [System.Collections.IList]) { $Handles.Clear() }
}

function Lock-DiskVolumes {
  param([int]$DiskNumber, [bool]$Erased)
  Initialize-VolumeLockType
  $handles = New-Object System.Collections.Generic.List[IntPtr]
  $eraseNote = if ($Erased) { "card was erased" } else { "card was not erased" }
  try {
    $parts = @(Get-Partition -DiskNumber $DiskNumber -ErrorAction SilentlyContinue)
    foreach ($part in $parts) {
      $letter = ""
      if ($part.DriveLetter) { $letter = [string]$part.DriveLetter }
      $vol = $null
      if ($letter) {
        $vol = Get-Volume -DriveLetter $letter -ErrorAction SilentlyContinue
      } else {
        $vol = Get-Volume -Partition $part -ErrorAction SilentlyContinue
      }
      if (-not $vol -and -not $letter) { continue }
      $device = Get-VolumeDevicePath -Volume $vol -Partition $part
      if (-not $device) {
        throw "failed to lock volume on disk ${DiskNumber}: no Volume GUID path; $eraseNote"
      }
      $handle = [HdcVolumeLock]::OpenVolume($device)
      if ($handle -eq [HdcVolumeLock]::InvalidHandle -or $handle -eq [IntPtr]::Zero) {
        throw "failed to open $device on disk ${DiskNumber}; $eraseNote"
      }
      [void]$handles.Add($handle)
      if (-not [HdcVolumeLock]::Ioctl($handle, [HdcVolumeLock]::FSCTL_LOCK_VOLUME)) {
        throw "failed to lock $device on disk ${DiskNumber}; $eraseNote"
      }
      if (-not [HdcVolumeLock]::Ioctl($handle, [HdcVolumeLock]::FSCTL_DISMOUNT_VOLUME)) {
        throw "failed to dismount $device on disk ${DiskNumber}; $eraseNote"
      }
    }
    return $handles
  } catch {
    Unlock-DiskVolumes -Handles $handles
    throw
  }
}

function Clear-DiskEnds {
  param([int]$DiskNumber, [int64]$Size)
  $destPath = "\\.\PhysicalDrive$DiskNumber"
  $dest = New-Object System.IO.FileStream($destPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
  try {
    $chunk = 1MB
    if ($Size -lt $chunk) { $chunk = [int]$Size }
    $zeros = New-Object byte[] $chunk
    $dest.Write($zeros, 0, $chunk)
    if ($Size -gt (2 * $chunk)) {
      [void]$dest.Seek(($Size - $chunk), [System.IO.SeekOrigin]::Begin)
      $dest.Write($zeros, 0, $chunk)
    }
    $dest.Flush()
  } finally {
    $dest.Close()
  }
}

function Write-AlignedBuffer {
  param($Stream, [byte[]]$Buffer, [int]$Count)
  $writeLen = $Count
  if (($writeLen % 512) -ne 0) {
    $writeLen = [int]([math]::Ceiling($Count / 512) * 512)
    for ($i = $Count; $i -lt $writeLen; $i++) { $Buffer[$i] = 0 }
  }
  $Stream.Write($Buffer, 0, $writeLen)
}

function Write-ImageFirstBlockLast {
  param([string]$ImagePath, [string]$DestPath)
  $headCap = 4MB
  $image = [System.IO.File]::Open($ImagePath, "Open", "Read", "Read")
  $dest = New-Object System.IO.FileStream($DestPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
  $wroteAny = $false
  try {
    $head = New-Object byte[] $headCap
    $headRead = 0
    while ($headRead -lt $headCap) {
      $got = $image.Read($head, $headRead, $headCap - $headRead)
      if ($got -le 0) { break }
      $headRead += $got
    }
    if ($headRead -le 0) { throw "image is empty" }

    $zeroLen = $headCap
    $zeros = New-Object byte[] $zeroLen
    $dest.Write($zeros, 0, $zeroLen)
    $wroteAny = $true

    if ($headRead -eq $headCap) {
      [void]$dest.Seek($headCap, [System.IO.SeekOrigin]::Begin)
      $buffer = New-Object byte[] $headCap
      while (($read = $image.Read($buffer, 0, $buffer.Length)) -gt 0) {
        Write-AlignedBuffer -Stream $dest -Buffer $buffer -Count $read
        $wroteAny = $true
      }
    }
    $dest.Flush()

    [void]$dest.Seek(0, [System.IO.SeekOrigin]::Begin)
    Write-AlignedBuffer -Stream $dest -Buffer $head -Count $headRead
    $wroteAny = $true
    $dest.Flush()
    return $wroteAny
  } catch {
    if ($wroteAny) {
      $_.Exception.Data["wroteAny"] = $true
    }
    throw
  } finally {
    $dest.Close()
    $image.Close()
  }
}

if ($Action -eq "admin") {
  @{ admin = (Test-Admin) } | ConvertTo-Json -Compress
  exit 0
}

if ($Disk -lt 0) { throw "Disk number is required" }

if ($Action -eq "query") {
  Get-DiskSnapshot -DiskNumber $Disk | ConvertTo-Json -Compress -Depth 8
  exit 0
}

if ($Action -eq "online") {
  if (-not (Test-Admin)) { throw "Bringing a disk online requires an elevated Administrator shell." }
  Set-DiskOnlineSafe -DiskNumber $Disk
  @{ online = $true; disk = $Disk } | ConvertTo-Json -Compress
  exit 0
}

if (-not (Test-Admin)) {
  throw "Flashing a disk requires an elevated Administrator shell."
}

if ($Action -eq "write") {
  if (-not $ImagePath -or -not (Test-Path -LiteralPath $ImagePath)) { throw "Image path is missing" }
  if (-not $ExpectedJson) { throw "Expected disk identity is missing" }
  $expected = $ExpectedJson | ConvertFrom-Json
  $snapshot = Get-DiskSnapshot -DiskNumber $Disk
  Assert-DiskSafe -Snapshot $snapshot -Expected $expected

  $wroteAny = $false
  $erased = $false
  $volumeHandles = $null
  $tookOffline = $false
  try {
    Set-Disk -Number $Disk -IsReadOnly $false
    $parts = @(Get-Partition -DiskNumber $Disk)
    foreach ($part in @($parts)) {
      foreach ($path in @($part.AccessPaths)) {
        if (-not $path) { continue }
        $text = [string]$path
        if ($text.StartsWith("\\?\Volume", [StringComparison]::OrdinalIgnoreCase)) { continue }
        Remove-PartitionAccessPath -DiskNumber $Disk -PartitionNumber $part.PartitionNumber -AccessPath $text
      }
    }

    $volumeHandles = Lock-DiskVolumes -DiskNumber $Disk -Erased $false

    $cleared = $false
    $clearDiskError = ""
    try {
      Clear-Disk -Number $Disk -RemoveData -Confirm:$false
      $cleared = $true
    } catch {
      $clearDiskError = [string]$_.Exception.Message
      [Console]::Error.WriteLine("Clear-Disk failed: $clearDiskError")
      Clear-DiskEnds -DiskNumber $Disk -Size ([int64]$snapshot.Size)
      $cleared = $true
    }
    if (-not $cleared) { throw "failed to clear disk $Disk; card was not erased" }
    $erased = $true

    $bus = ([string]$snapshot.BusType).ToUpperInvariant()
    $skipOffline = [bool]$snapshot.IsRemovable -or $bus -eq "USB" -or $bus -eq "SD"
    if (-not $skipOffline) {
      Set-Disk -Number $Disk -IsOffline $true
      $locked = Get-Disk -Number $Disk
      if (-not $locked.IsOffline) { throw "failed to take disk $Disk offline; card was erased" }
      $tookOffline = $true
    }

    $destPath = "\\.\PhysicalDrive$Disk"
    try {
      $wroteAny = [bool](Write-ImageFirstBlockLast -ImagePath $ImagePath -DestPath $destPath)
    } catch {
      if ($_.Exception.Data["wroteAny"] -eq $true) { $wroteAny = $true }
      throw
    }

    $imgLen = (Get-Item -LiteralPath $ImagePath).Length
    $sector = 512
    $readLen = [int64]([math]::Ceiling($imgLen / $sector) * $sector)
    $reader = New-Object System.IO.FileStream($destPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::ReadWrite)
    try {
      $sha = [System.Security.Cryptography.SHA256]::Create()
      $left = [int64]$imgLen
      $buf = New-Object byte[] (4MB)
      $consumed = [int64]0
      while ($consumed -lt $readLen) {
        $want = [int][math]::Min($buf.Length, $readLen - $consumed)
        $got = $reader.Read($buf, 0, $want)
        if ($got -le 0) { throw "read-back ended before the image length" }
        $take = [int][math]::Min($got, $left)
        if ($take -gt 0) {
          [void]$sha.TransformBlock($buf, 0, $take, $null, 0)
          $left -= $take
        }
        $consumed += $got
      }
      [void]$sha.TransformFinalBlock([byte[]]@(), 0, 0)
      $hash = ([BitConverter]::ToString($sha.Hash) -replace "-", "").ToLowerInvariant()
    } finally {
      $reader.Close()
    }

    Unlock-DiskVolumes -Handles $volumeHandles
    $volumeHandles = $null
    if ($tookOffline) { Set-DiskOnlineSafe -DiskNumber $Disk }
    Update-HostStorageCache
    @{ wrote = $true; disk = $Disk; readback_sha256 = $hash; bytes = $imgLen; clear_disk_error = $clearDiskError } | ConvertTo-Json -Compress
    exit 0
  } catch {
    $message = $_.Exception.Message
    try { Unlock-DiskVolumes -Handles $volumeHandles } catch { }
    $onlineNote = ""
    if ($tookOffline) {
      try { Set-DiskOnlineSafe -DiskNumber $Disk } catch { $onlineNote = " Could not bring the disk back online." }
    }
    if ($wroteAny) {
      throw "card partially written; reflash.$onlineNote $message"
    }
    if ($erased) {
      throw "card erased but not written; reflash.$onlineNote $message"
    }
    if ($message -notmatch "card was not erased") {
      $message = "$message; card was not erased"
    }
    if ($onlineNote) { throw "$message$onlineNote" }
    throw $message
  }
}

if ($Action -eq "boot") {
  Update-HostStorageCache
  Start-Sleep -Seconds 2
  $part = Get-Partition -DiskNumber $Disk | Where-Object { $_.DriveLetter } | Select-Object -First 1
  if (-not $part) { throw "The card has no boot drive letter. Reinsert the reader and retry the first-boot file write." }
  @{ bootRoot = "$($part.DriveLetter):\" } | ConvertTo-Json -Compress
  exit 0
}
