Describe 'release probe host-state snapshot' {
    . (Join-Path $PSScriptRoot 'lib\release-probe-state.ps1')

    BeforeEach {
        $script:probeTestId = [guid]::NewGuid().ToString('N')
        $script:probeTestRegistryBasePath = "Software\JarvisReleaseProbeStateTests\$PID\$probeTestId"
        $script:probeTestRegistryPath = Join-Path $probeTestRegistryBasePath 'Uninstall'
        $script:probeTestRegistryRoots = @(
            [pscustomobject]@{
                HiveName = 'CurrentUser'
                RegistryViewName = 'Default'
                RootPath = $probeTestRegistryPath
            }
        )
        $script:probeTestShortcutRoot = Join-Path ([IO.Path]::GetTempPath()) "JarvisReleaseProbeStateTests-$PID-$probeTestId"
        New-Item -ItemType Directory -Path $probeTestShortcutRoot -Force | Out-Null
        $script:probeTestBaseKey = [Microsoft.Win32.RegistryKey]::OpenBaseKey(
            [Microsoft.Win32.RegistryHive]::CurrentUser,
            [Microsoft.Win32.RegistryView]::Default
        )
    }

    AfterEach {
        if ($script:probeTestBaseKey) {
            try {
                $script:probeTestBaseKey.DeleteSubKeyTree($script:probeTestRegistryBasePath, $false)
            } finally {
                $script:probeTestBaseKey.Dispose()
                $script:probeTestBaseKey = $null
            }
        }
        if (Test-Path -LiteralPath $script:probeTestShortcutRoot -PathType Container) {
            Remove-Item -LiteralPath $script:probeTestShortcutRoot -Recurse -Force
        }
    }

    It 'restores an existing uninstall entry and shortcut bytes, types, and paths' {
        $parent = $script:probeTestBaseKey.CreateSubKey($script:probeTestRegistryPath, $true)
        try {
            $entry = $parent.CreateSubKey('Jarvis', $true)
            try {
                $entry.SetValue('DisplayName', 'Jarvis', [Microsoft.Win32.RegistryValueKind]::String)
                $entry.SetValue('InstallLocation', 'C:\Jarvis', [Microsoft.Win32.RegistryValueKind]::String)
                $entry.SetValue('NoModify', 1, [Microsoft.Win32.RegistryValueKind]::DWord)
                $nested = $entry.CreateSubKey('Settings', $true)
                try {
                    $nested.SetValue('Original', 'preserve me', [Microsoft.Win32.RegistryValueKind]::String)
                } finally {
                    $nested.Dispose()
                }
            } finally {
                $entry.Dispose()
            }
        } finally {
            $parent.Dispose()
        }

        $oldShortcut = Join-Path $script:probeTestShortcutRoot 'Programs\Jarvis\Jarvis.lnk'
        $newShortcut = Join-Path $script:probeTestShortcutRoot 'Programs\Jarvis.lnk'
        New-Item -ItemType Directory -Path (Split-Path -Parent $oldShortcut) -Force | Out-Null
        [IO.File]::WriteAllBytes($oldShortcut, [byte[]]@(0, 1, 17, 255))
        $oldWriteTime = [datetime]::SpecifyKind([datetime]'2020-02-03T04:05:06', [DateTimeKind]::Utc)
        [IO.File]::SetLastWriteTimeUtc($oldShortcut, $oldWriteTime)

        $snapshot = Get-JarvisReleaseProbeHostStateSnapshot -RegistryRoots $script:probeTestRegistryRoots -ShortcutRoots @($script:probeTestShortcutRoot) -DisplayNamePattern '^Jarvis$' -EntryNamePattern '^Jarvis$' -ShortcutNamePattern 'Jarvis'

        $parent = $script:probeTestBaseKey.OpenSubKey($script:probeTestRegistryPath, $true)
        try {
            $parent.DeleteSubKeyTree('Jarvis', $false)
            $entry = $parent.CreateSubKey('Jarvis', $true)
            try {
                $entry.SetValue('DisplayName', 'Jarvis', [Microsoft.Win32.RegistryValueKind]::String)
                $entry.SetValue('InstallLocation', 'C:\scratch\probe', [Microsoft.Win32.RegistryValueKind]::String)
                $entry.SetValue('ProbeOnly', 'remove me', [Microsoft.Win32.RegistryValueKind]::String)
                $entry.CreateSubKey('ProbeOnlyKey', $true).Dispose()
            } finally {
                $entry.Dispose()
            }
        } finally {
            $parent.Dispose()
        }
        [IO.File]::WriteAllBytes($oldShortcut, [byte[]]@(9, 9, 9))
        [IO.File]::WriteAllBytes($newShortcut, [byte[]]@(7, 7))

        Restore-JarvisReleaseProbeHostState -Snapshot $snapshot

        $parent = $script:probeTestBaseKey.OpenSubKey($script:probeTestRegistryPath, $false)
        try {
            $entry = $parent.OpenSubKey('Jarvis', $false)
            try {
                $entry.GetValue('InstallLocation') | Should Be 'C:\Jarvis'
                $entry.GetValueKind('NoModify') | Should Be ([Microsoft.Win32.RegistryValueKind]::DWord)
                $entry.GetValue('NoModify') | Should Be 1
                $entry.GetValue('ProbeOnly') | Should Be $null
                $entry.OpenSubKey('ProbeOnlyKey', $false) | Should Be $null
                $nested = $entry.OpenSubKey('Settings', $false)
                try { $nested.GetValue('Original') | Should Be 'preserve me' } finally { $nested.Dispose() }
            } finally {
                $entry.Dispose()
            }
        } finally {
            $parent.Dispose()
        }
        [Convert]::ToBase64String([IO.File]::ReadAllBytes($oldShortcut)) | Should Be ([Convert]::ToBase64String([byte[]]@(0, 1, 17, 255)))
        [IO.File]::GetLastWriteTimeUtc($oldShortcut) | Should Be $oldWriteTime
        Test-Path -LiteralPath $newShortcut | Should Be $false
    }

    It 'removes probe-only registry entries and shortcuts after a failed probe' {
        $snapshot = Get-JarvisReleaseProbeHostStateSnapshot -RegistryRoots $script:probeTestRegistryRoots -ShortcutRoots @($script:probeTestShortcutRoot) -DisplayNamePattern '^Jarvis$' -EntryNamePattern '^Jarvis$' -ShortcutNamePattern 'Jarvis'

        try {
            $parent = $script:probeTestBaseKey.CreateSubKey($script:probeTestRegistryPath, $true)
            try {
                $entry = $parent.CreateSubKey('Jarvis', $true)
                try {
                    $entry.SetValue('DisplayName', 'Jarvis', [Microsoft.Win32.RegistryValueKind]::String)
                    $entry.SetValue('InstallLocation', 'C:\scratch\failed-probe', [Microsoft.Win32.RegistryValueKind]::String)
                } finally {
                    $entry.Dispose()
                }
            } finally {
                $parent.Dispose()
            }
            $probeShortcut = Join-Path $script:probeTestShortcutRoot 'Jarvis.lnk'
            [IO.File]::WriteAllBytes($probeShortcut, [byte[]]@(5, 4, 3))
            throw 'simulated_probe_failure'
        } catch {
            $_.Exception.Message | Should Be 'simulated_probe_failure'
        } finally {
            Restore-JarvisReleaseProbeHostState -Snapshot $snapshot
        }

        $script:probeTestBaseKey.OpenSubKey($script:probeTestRegistryPath, $false) | Should Be $null
        Test-Path -LiteralPath (Join-Path $script:probeTestShortcutRoot 'Jarvis.lnk') | Should Be $false
    }
}
