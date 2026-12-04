function Get-JarvisReleaseProbeRegistryRoots {
    [CmdletBinding()]
    param(
        [string]$UninstallPath = 'Software\Microsoft\Windows\CurrentVersion\Uninstall',
        [string[]]$HiveNames = @('CurrentUser')
    )

    # The installer is per-user. The machine-wide hive is read-only without admin
    # rights, and HKCU is the same key in the 32 and 64 bit views.
    foreach ($hiveName in $HiveNames) {
        [pscustomobject]@{
            HiveName = $hiveName
            RegistryViewName = 'Default'
            RootPath = $UninstallPath
        }
    }
}

function Get-JarvisReleaseProbeShortcutRoots {
    [CmdletBinding()]
    param()

    $specialFolders = @(
        [Environment+SpecialFolder]::StartMenu,
        [Environment+SpecialFolder]::Desktop
    )
    $seen = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($specialFolder in $specialFolders) {
        $path = [Environment]::GetFolderPath($specialFolder)
        if (-not [string]::IsNullOrWhiteSpace($path) -and $seen.Add($path)) {
            $path
        }
    }
}

function Get-JarvisReleaseProbeRegistryNode {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$Key,
        [Parameter(Mandatory = $true)][string]$Name
    )

    $values = @(
        foreach ($valueName in $Key.GetValueNames()) {
            [pscustomobject]@{
                Name = $valueName
                Kind = $Key.GetValueKind($valueName).ToString()
                Data = $Key.GetValue($valueName, $null, [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
            }
        }
    )
    $children = @(
        foreach ($childName in $Key.GetSubKeyNames()) {
            $child = $Key.OpenSubKey($childName, $false)
            if ($child) {
                try {
                    Get-JarvisReleaseProbeRegistryNode -Key $child -Name $childName
                } finally {
                    $child.Dispose()
                }
            }
        }
    )
    [pscustomobject]@{ Name = $Name; Values = $values; Children = $children }
}

function Test-JarvisReleaseProbeRegistryEntry {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$Key,
        [Parameter(Mandatory = $true)][string]$EntryName,
        [Parameter(Mandatory = $true)][string]$DisplayNamePattern,
        [Parameter(Mandatory = $true)][string]$EntryNamePattern
    )

    if ($EntryName -match $EntryNamePattern) { return $true }
    $displayName = $Key.GetValue('DisplayName', $null)
    return ($displayName -is [string] -and $displayName -match $DisplayNamePattern)
}

function Get-JarvisReleaseProbeRegistryCandidates {
    param(
        [Parameter(Mandatory = $true)][object]$RegistryRoot,
        [Parameter(Mandatory = $true)][string]$DisplayNamePattern,
        [Parameter(Mandatory = $true)][string]$EntryNamePattern
    )

    $hive = [Enum]::Parse([Microsoft.Win32.RegistryHive], $RegistryRoot.HiveName)
    $view = [Enum]::Parse([Microsoft.Win32.RegistryView], $RegistryRoot.RegistryViewName)
    $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
    try {
        $parent = $base.OpenSubKey($RegistryRoot.RootPath, $false)
        if (-not $parent) { return }
        try {
            foreach ($entryName in $parent.GetSubKeyNames()) {
                $entry = $parent.OpenSubKey($entryName, $false)
                if (-not $entry) { continue }
                try {
                    if (Test-JarvisReleaseProbeRegistryEntry -Key $entry -EntryName $entryName -DisplayNamePattern $DisplayNamePattern -EntryNamePattern $EntryNamePattern) {
                        [pscustomobject]@{
                            HiveName = $RegistryRoot.HiveName
                            RegistryViewName = $RegistryRoot.RegistryViewName
                            RootPath = $RegistryRoot.RootPath
                            EntryName = $entryName
                        }
                    }
                } finally {
                    $entry.Dispose()
                }
            }
        } finally {
            $parent.Dispose()
        }
    } finally {
        $base.Dispose()
    }
}

function Get-JarvisReleaseProbeRegistrySnapshot {
    param(
        [Parameter(Mandatory = $true)][object[]]$RegistryRoots,
        [Parameter(Mandatory = $true)][string]$DisplayNamePattern,
        [Parameter(Mandatory = $true)][string]$EntryNamePattern
    )

    $rootSnapshots = @()
    $entries = @()
    foreach ($registryRoot in $RegistryRoots) {
        $hive = [Enum]::Parse([Microsoft.Win32.RegistryHive], $registryRoot.HiveName)
        $view = [Enum]::Parse([Microsoft.Win32.RegistryView], $registryRoot.RegistryViewName)
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
            $parent = $base.OpenSubKey($registryRoot.RootPath, $false)
            $rootSnapshots += [pscustomobject]@{
                HiveName = $registryRoot.HiveName
                RegistryViewName = $registryRoot.RegistryViewName
                RootPath = $registryRoot.RootPath
                RootExisted = ($null -ne $parent)
            }
            if (-not $parent) { continue }
            try {
                foreach ($entryName in $parent.GetSubKeyNames()) {
                    $entry = $parent.OpenSubKey($entryName, $false)
                    if (-not $entry) { continue }
                    try {
                        if (Test-JarvisReleaseProbeRegistryEntry -Key $entry -EntryName $entryName -DisplayNamePattern $DisplayNamePattern -EntryNamePattern $EntryNamePattern) {
                            $entries += [pscustomobject]@{
                                HiveName = $registryRoot.HiveName
                                RegistryViewName = $registryRoot.RegistryViewName
                                RootPath = $registryRoot.RootPath
                                EntryName = $entryName
                                Tree = Get-JarvisReleaseProbeRegistryNode -Key $entry -Name $entryName
                            }
                        }
                    } finally {
                        $entry.Dispose()
                    }
                }
            } finally {
                $parent.Dispose()
            }
        } finally {
            $base.Dispose()
        }
    }
    [pscustomobject]@{
        Roots = $rootSnapshots
        Entries = $entries
        DisplayNamePattern = $DisplayNamePattern
        EntryNamePattern = $EntryNamePattern
    }
}

function Get-JarvisReleaseProbeShortcutCandidates {
    param(
        [Parameter(Mandatory = $true)][string[]]$ShortcutRoots,
        [Parameter(Mandatory = $true)][string]$ShortcutNamePattern
    )

    foreach ($root in $ShortcutRoots) {
        if (-not (Test-Path -LiteralPath $root -PathType Container)) { continue }
        $normalizedRoot = [IO.Path]::GetFullPath($root).TrimEnd('\')
        foreach ($shortcut in Get-ChildItem -LiteralPath $normalizedRoot -Filter '*.lnk' -File -Force -Recurse -ErrorAction Stop) {
            $relativePath = $shortcut.FullName.Substring($normalizedRoot.Length).TrimStart('\')
            $segments = $relativePath -split '[\\/]'
            if ($segments | Where-Object { $_ -match $ShortcutNamePattern } | Select-Object -First 1) {
                $shortcut
            }
        }
    }
}

function Get-JarvisReleaseProbeShortcutSnapshot {
    param(
        [Parameter(Mandatory = $true)][string[]]$ShortcutRoots,
        [Parameter(Mandatory = $true)][string]$ShortcutNamePattern
    )

    $files = @(
        foreach ($shortcut in Get-JarvisReleaseProbeShortcutCandidates -ShortcutRoots $ShortcutRoots -ShortcutNamePattern $ShortcutNamePattern) {
            [pscustomobject]@{
                Path = $shortcut.FullName
                Bytes = [IO.File]::ReadAllBytes($shortcut.FullName)
                Attributes = [int]$shortcut.Attributes
                CreationTimeUtc = $shortcut.CreationTimeUtc
                LastWriteTimeUtc = $shortcut.LastWriteTimeUtc
            }
        }
    )
    [pscustomobject]@{ Roots = @($ShortcutRoots); NamePattern = $ShortcutNamePattern; Files = $files }
}

function Get-JarvisReleaseProbeHostStateSnapshot {
    [CmdletBinding()]
    param(
        [Parameter(Mandatory = $true)][object[]]$RegistryRoots,
        [Parameter(Mandatory = $true)][string[]]$ShortcutRoots,
        [string]$DisplayNamePattern = '(?i)^Jarvis(?:$|\s|[-_(])',
        [string]$EntryNamePattern = '(?i)^Jarvis(?:$|[._\s-])',
        [string]$ShortcutNamePattern = '(?i)Jarvis'
    )

    [pscustomobject]@{
        Registry = Get-JarvisReleaseProbeRegistrySnapshot -RegistryRoots $RegistryRoots -DisplayNamePattern $DisplayNamePattern -EntryNamePattern $EntryNamePattern
        Shortcuts = Get-JarvisReleaseProbeShortcutSnapshot -ShortcutRoots $ShortcutRoots -ShortcutNamePattern $ShortcutNamePattern
    }
}

function Restore-JarvisReleaseProbeRegistryNode {
    param(
        [Parameter(Mandatory = $true)][Microsoft.Win32.RegistryKey]$Parent,
        [Parameter(Mandatory = $true)][object]$Node
    )

    $key = $Parent.CreateSubKey([string]$Node.Name, $true)
    try {
        # Write before removing: a failure part-way must not leave the user
        # with less than they had.
        foreach ($value in $Node.Values) {
            $kind = [Enum]::Parse([Microsoft.Win32.RegistryValueKind], $value.Kind)
            $key.SetValue([string]$value.Name, $value.Data, $kind)
        }
        $savedValueNames = @($Node.Values | ForEach-Object { $_.Name })
        foreach ($valueName in $key.GetValueNames()) {
            if ($savedValueNames -notcontains $valueName) { $key.DeleteValue($valueName, $false) }
        }
        $savedChildNames = @($Node.Children | ForEach-Object { $_.Name })
        foreach ($childName in $key.GetSubKeyNames()) {
            if ($savedChildNames -notcontains $childName) { $key.DeleteSubKeyTree($childName, $false) }
        }
        foreach ($child in $Node.Children) {
            Restore-JarvisReleaseProbeRegistryNode -Parent $key -Node $child
        }
    } finally {
        $key.Dispose()
    }
}

function Restore-JarvisReleaseProbeRegistrySnapshot {
    param([Parameter(Mandatory = $true)][object]$Snapshot)

    foreach ($rootSnapshot in $Snapshot.Roots) {
        $registryRoot = [pscustomobject]@{
            HiveName = $rootSnapshot.HiveName
            RegistryViewName = $rootSnapshot.RegistryViewName
            RootPath = $rootSnapshot.RootPath
        }
        $currentCandidates = @(Get-JarvisReleaseProbeRegistryCandidates -RegistryRoot $registryRoot -DisplayNamePattern $Snapshot.DisplayNamePattern -EntryNamePattern $Snapshot.EntryNamePattern)
        $savedNames = @(
            $Snapshot.Entries |
                Where-Object { $_.HiveName -eq $rootSnapshot.HiveName -and $_.RegistryViewName -eq $rootSnapshot.RegistryViewName -and $_.RootPath -eq $rootSnapshot.RootPath } |
                ForEach-Object { $_.EntryName }
        )
        $hive = [Enum]::Parse([Microsoft.Win32.RegistryHive], $rootSnapshot.HiveName)
        $view = [Enum]::Parse([Microsoft.Win32.RegistryView], $rootSnapshot.RegistryViewName)
        $base = [Microsoft.Win32.RegistryKey]::OpenBaseKey($hive, $view)
        try {
            $parent = $base.OpenSubKey($rootSnapshot.RootPath, $true)
            if (-not $parent -and ($savedNames.Count -gt 0 -or $currentCandidates.Count -gt 0)) {
                $parent = $base.CreateSubKey($rootSnapshot.RootPath, $true)
            }
            if ($parent) {
                try {
                    foreach ($candidate in $currentCandidates) {
                        if ($savedNames -notcontains $candidate.EntryName) {
                            $parent.DeleteSubKeyTree($candidate.EntryName, $false)
                        }
                    }
                    foreach ($saved in $Snapshot.Entries) {
                        if ($saved.HiveName -ne $rootSnapshot.HiveName -or $saved.RegistryViewName -ne $rootSnapshot.RegistryViewName -or $saved.RootPath -ne $rootSnapshot.RootPath) { continue }
                        Restore-JarvisReleaseProbeRegistryNode -Parent $parent -Node $saved.Tree
                    }
                    $rootIsEmpty = $parent.ValueCount -eq 0 -and $parent.SubKeyCount -eq 0
                } finally {
                    $parent.Dispose()
                }
                if (-not $rootSnapshot.RootExisted -and $rootIsEmpty) {
                    $base.DeleteSubKey($rootSnapshot.RootPath, $false)
                }
            }
        } finally {
            $base.Dispose()
        }
    }
}

function Restore-JarvisReleaseProbeShortcutSnapshot {
    param([Parameter(Mandatory = $true)][object]$Snapshot)

    $savedPaths = [System.Collections.Generic.HashSet[string]]::new([StringComparer]::OrdinalIgnoreCase)
    foreach ($file in $Snapshot.Files) { $null = $savedPaths.Add([IO.Path]::GetFullPath($file.Path)) }

    foreach ($shortcut in Get-JarvisReleaseProbeShortcutCandidates -ShortcutRoots $Snapshot.Roots -ShortcutNamePattern $Snapshot.NamePattern) {
        if (-not $savedPaths.Contains([IO.Path]::GetFullPath($shortcut.FullName))) {
            Remove-Item -LiteralPath $shortcut.FullName -Force
        }
    }
    foreach ($file in $Snapshot.Files) {
        $parentPath = Split-Path -Parent $file.Path
        if (-not (Test-Path -LiteralPath $parentPath -PathType Container)) {
            New-Item -ItemType Directory -Force -Path $parentPath | Out-Null
        }
        if (Test-Path -LiteralPath $file.Path -PathType Leaf) {
            $current = [IO.File]::ReadAllBytes($file.Path)
            if ([Convert]::ToBase64String($current) -ceq [Convert]::ToBase64String([byte[]]$file.Bytes)) { continue }
            [IO.File]::SetAttributes($file.Path, [IO.FileAttributes]::Normal)
        }
        [IO.File]::WriteAllBytes($file.Path, [byte[]]$file.Bytes)
        [IO.File]::SetCreationTimeUtc($file.Path, [datetime]$file.CreationTimeUtc)
        [IO.File]::SetLastWriteTimeUtc($file.Path, [datetime]$file.LastWriteTimeUtc)
        [IO.File]::SetAttributes($file.Path, [IO.FileAttributes]$file.Attributes)
    }
}

function Restore-JarvisReleaseProbeHostState {
    param([Parameter(Mandatory = $true)][object]$Snapshot)

    $failures = @()
    try {
        Restore-JarvisReleaseProbeRegistrySnapshot -Snapshot $Snapshot.Registry
    } catch {
        $failures += "registry: $($_.Exception.Message)"
    }
    try {
        Restore-JarvisReleaseProbeShortcutSnapshot -Snapshot $Snapshot.Shortcuts
    } catch {
        $failures += "shortcuts: $($_.Exception.Message)"
    }
    if ($failures.Count -gt 0) {
        throw "release_probe_state_restore_failed: $($failures -join '; ')"
    }
}
