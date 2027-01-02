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
    $volumes += @{
      DriveLetter = $letter
      FileSystemLabel = if ($vol) { [string]$vol.FileSystemLabel } else { "" }
      Path = if ($paths.Count -gt 0) { [string]$paths[0] } else { "" }
      AccessPaths = @($paths)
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
    Clear-Disk -Number $Disk -RemoveData -Confirm:$false
    $erased = $true
    Set-Disk -Number $Disk -IsOffline $true
    $locked = Get-Disk -Number $Disk
    if (-not $locked.IsOffline) { throw "failed to take disk $Disk offline" }

    $image = [System.IO.File]::Open($ImagePath, "Open", "Read", "Read")
    $destPath = "\\.\PhysicalDrive$Disk"
    $dest = New-Object System.IO.FileStream($destPath, [System.IO.FileMode]::Open, [System.IO.FileAccess]::Write, [System.IO.FileShare]::ReadWrite)
    try {
      $buffer = New-Object byte[] (4MB)
      while (($read = $image.Read($buffer, 0, $buffer.Length)) -gt 0) {
        $writeLen = $read
        if (($writeLen % 512) -ne 0) {
          $writeLen = [int]([math]::Ceiling($read / 512) * 512)
          for ($i = $read; $i -lt $writeLen; $i++) { $buffer[$i] = 0 }
        }
        $dest.Write($buffer, 0, $writeLen)
        $wroteAny = $true
      }
      $dest.Flush()
    } finally {
      $dest.Close()
      $image.Close()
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

    Set-DiskOnlineSafe -DiskNumber $Disk
    Update-HostStorageCache
    @{ wrote = $true; disk = $Disk; readback_sha256 = $hash; bytes = $imgLen } | ConvertTo-Json -Compress
    exit 0
  } catch {
    $message = $_.Exception.Message
    $onlineNote = ""
    try { Set-DiskOnlineSafe -DiskNumber $Disk } catch { $onlineNote = " Could not bring the disk back online." }
    if ($wroteAny) {
      throw "card partially written; reflash.$onlineNote $message"
    }
    if ($erased) {
      throw "card erased but not written; reflash.$onlineNote $message"
    }
    if ($onlineNote) { throw "$message$onlineNote" }
    throw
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
