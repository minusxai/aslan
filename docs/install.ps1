# Install Aslan for the current user. No admin rights, PATH edits or symlinks.
& {
    Set-StrictMode -Version Latest
    $ErrorActionPreference = 'Stop'
    $ProgressPreference = 'SilentlyContinue'

    Add-Type -AssemblyName System.IO.Compression
    Add-Type -AssemblyName System.IO.Compression.FileSystem

    function Get-EnvTrimmed([string]$Name) {
        $value = [Environment]::GetEnvironmentVariable($Name)
        if ([string]::IsNullOrWhiteSpace($value)) {
            return $null
        }
        return $value.Trim()
    }

    function Get-RootErrorMessage($Exception) {
        $cur = $Exception
        while ($null -ne $cur -and ($cur -is [System.Management.Automation.MethodInvocationException]) -and $null -ne $cur.InnerException) {
            $cur = $cur.InnerException
        }
        if ($null -eq $cur) {
            return 'Unknown error'
        }
        return $cur.Message
    }

    function Test-PathEntryExists([string]$Path) {
        try {
            $null = [System.IO.File]::GetAttributes($Path)
            return $true
        } catch {
            return $false
        }
    }

    function Test-IsReparsePoint([string]$Path) {
        try {
            $attrs = [System.IO.File]::GetAttributes($Path)
            return (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
        } catch {
            return $false
        }
    }

    function Remove-DirectoryForce([string]$Path) {
        if (-not [System.IO.Directory]::Exists($Path)) {
            return
        }
        $stack = New-Object System.Collections.Generic.Stack[string]
        $dirs = New-Object System.Collections.Generic.List[string]
        $stack.Push($Path)
        while ($stack.Count -gt 0) {
            $current = $stack.Pop()
            $dirs.Add($current)
            if (Test-IsReparsePoint $current) {
                continue
            }
            foreach ($file in [System.IO.Directory]::GetFiles($current)) {
                try {
                    $attrs = [System.IO.File]::GetAttributes($file)
                    if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                        [System.IO.File]::SetAttributes($file, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
                    }
                } catch {}
                [System.IO.File]::Delete($file)
            }
            foreach ($subDir in [System.IO.Directory]::GetDirectories($current)) {
                $stack.Push($subDir)
            }
        }
        for ($i = $dirs.Count - 1; $i -ge 0; $i--) {
            $dir = $dirs[$i]
            try {
                $attrs = [System.IO.File]::GetAttributes($dir)
                if (($attrs -band [System.IO.FileAttributes]::ReadOnly) -ne 0) {
                    [System.IO.File]::SetAttributes($dir, ($attrs -band (-bnot [System.IO.FileAttributes]::ReadOnly)))
                }
            } catch {}
            [System.IO.Directory]::Delete($dir, $false)
        }
    }

    function Get-PlatformName {
        $override = Get-EnvTrimmed 'ASLAN_INSTALL_PLATFORM'
        if ($null -ne $override) {
            return $override
        }
        if ([System.Environment]::OSVersion.Platform -ne [System.PlatformID]::Win32NT) {
            throw 'This installer is for Windows. See https://github.com/minusxai/aslan'
        }
        $archRaw = $null
        $rtInfo = 'System.Runtime.InteropServices.RuntimeInformation' -as [type]
        if ($null -ne $rtInfo) {
            $archRaw = $rtInfo::OSArchitecture.ToString()
        }
        if ([string]::IsNullOrWhiteSpace($archRaw)) {
            $archRaw = Get-EnvTrimmed 'PROCESSOR_ARCHITEW6432'
        }
        if ([string]::IsNullOrWhiteSpace($archRaw)) {
            $archRaw = Get-EnvTrimmed 'PROCESSOR_ARCHITECTURE'
        }
        if ([string]::IsNullOrWhiteSpace($archRaw)) {
            return 'Windows-unknown'
        }
        switch ($archRaw.ToUpperInvariant()) {
            'X64'   { return 'Windows-x86_64' }
            'AMD64' { return 'Windows-x86_64' }
            'ARM64' { return 'Windows-arm64' }
            'X86'   { return 'Windows-x86' }
            default { return "Windows-$archRaw" }
        }
    }

    function Assert-AllowedUri([string]$RawUrl, [bool]$AllowLoopbackHttp) {
        $parsed = $null
        if (-not [System.Uri]::TryCreate($RawUrl, [System.UriKind]::Absolute, [ref]$parsed)) {
            throw "Invalid download URL: $RawUrl"
        }
        if ($parsed.Scheme -eq 'https') {
            return $parsed
        }
        if ($AllowLoopbackHttp -and $parsed.Scheme -eq 'http' -and $parsed.Host -eq '127.0.0.1') {
            return $parsed
        }
        throw "Refusing non-HTTPS download URL: $RawUrl"
    }

    function Invoke-AslanDownload([string]$Url, [string]$OutFile, [string]$VersionTag, [bool]$AllowLoopbackHttp) {
        $maxAttempts = 3
        $maxRedirects = 10

        for ($attempt = 1; $attempt -le $maxAttempts; $attempt++) {
            $currentUri = Assert-AllowedUri -RawUrl $Url -AllowLoopbackHttp $AllowLoopbackHttp
            $retryable = $false

            try {
                for ($hop = 0; $hop -le $maxRedirects; $hop++) {
                    $null = Assert-AllowedUri -RawUrl $currentUri.AbsoluteUri -AllowLoopbackHttp $AllowLoopbackHttp
                    $request = [System.Net.HttpWebRequest][System.Net.WebRequest]::Create($currentUri)
                    $request.Method = 'GET'
                    $request.AllowAutoRedirect = $false
                    $request.KeepAlive = $false
                    $request.Timeout = 45000
                    $request.ReadWriteTimeout = 30000
                    $request.UserAgent = "aslan-installer/$VersionTag"

                    $response = $null
                    try {
                        try {
                            $response = [System.Net.HttpWebResponse]$request.GetResponse()
                        } catch [System.Net.WebException] {
                            $webEx = $_.Exception
                            while ($null -ne $webEx -and -not ($webEx -is [System.Net.WebException])) {
                                $webEx = $webEx.InnerException
                            }
                            if ($null -ne $webEx -and $null -ne $webEx.Response -and ($webEx.Response -is [System.Net.HttpWebResponse])) {
                                $errResp = [System.Net.HttpWebResponse]$webEx.Response
                                $errCode = [int]$errResp.StatusCode
                                if ($errCode -in @(301, 302, 303, 307, 308)) {
                                    $response = $errResp
                                } else {
                                    $errResp.Dispose()
                                    if ($errCode -eq 408 -or $errCode -eq 429 -or ($errCode -ge 500 -and $errCode -le 599)) {
                                        $retryable = $true
                                    }
                                    throw "Download failed with HTTP $errCode for $($currentUri.AbsoluteUri)"
                                }
                            } else {
                                $retryable = $true
                                $msg = if ($null -ne $webEx) { $webEx.Message } else { Get-RootErrorMessage $_.Exception }
                                throw "Network error downloading $($currentUri.AbsoluteUri): $msg"
                            }
                        }

                        $statusCode = [int]$response.StatusCode
                        if ($statusCode -in @(301, 302, 303, 307, 308)) {
                            if ($hop -eq $maxRedirects) {
                                throw "Too many redirects downloading $Url"
                            }
                            $location = $response.Headers['Location']
                            if ([string]::IsNullOrWhiteSpace($location)) {
                                throw "Redirect response missing Location header for $($currentUri.AbsoluteUri)"
                            }
                            $nextUri = New-Object System.Uri($currentUri, $location)
                            $currentUri = Assert-AllowedUri -RawUrl $nextUri.AbsoluteUri -AllowLoopbackHttp $AllowLoopbackHttp
                            continue
                        }

                        if ($statusCode -ne 200) {
                            if ($statusCode -eq 408 -or $statusCode -eq 429 -or ($statusCode -ge 500 -and $statusCode -le 599)) {
                                $retryable = $true
                            }
                            throw "Unexpected HTTP status $statusCode for $($currentUri.AbsoluteUri)"
                        }

                        $expectedLength = $response.ContentLength
                        $bytesWritten = [int64]0
                        $respStream = $response.GetResponseStream()
                        $fileStream = [System.IO.File]::Create($OutFile)
                        try {
                            $buffer = New-Object byte[] 65536
                            while ($true) {
                                $read = $respStream.Read($buffer, 0, $buffer.Length)
                                if ($read -le 0) {
                                    break
                                }
                                $fileStream.Write($buffer, 0, $read)
                                $bytesWritten += $read
                            }
                        } finally {
                            $fileStream.Dispose()
                            if ($null -ne $respStream) {
                                $respStream.Dispose()
                            }
                        }

                        if ($expectedLength -ge 0 -and $bytesWritten -ne $expectedLength) {
                            $retryable = $true
                            throw "Incomplete download for $($currentUri.AbsoluteUri): expected $expectedLength bytes, got $bytesWritten"
                        }
                        return
                    } finally {
                        if ($null -ne $response) {
                            $response.Dispose()
                        }
                    }
                }
            } catch {
                if ([System.IO.File]::Exists($OutFile)) {
                    try { [System.IO.File]::Delete($OutFile) } catch {}
                }
                $lastError = Get-RootErrorMessage $_.Exception
                if (-not $retryable -or $attempt -ge $maxAttempts) {
                    throw $lastError
                }
                $delayMs = if ($AllowLoopbackHttp) { 200 * $attempt } else { 1000 * $attempt }
                Start-Sleep -Milliseconds $delayMs
            }
        }
    }

    function Get-Sha256Hex([string]$Path) {
        $sha = [System.Security.Cryptography.SHA256]::Create()
        $stream = [System.IO.File]::OpenRead($Path)
        try {
            $hashBytes = $sha.ComputeHash($stream)
            return ([System.BitConverter]::ToString($hashBytes).Replace('-', '').ToLowerInvariant())
        } finally {
            $stream.Dispose()
            $sha.Dispose()
        }
    }

    function Get-ExpectedChecksum([string]$SumsPath, [string]$AssetName) {
        $lines = [System.IO.File]::ReadAllLines($SumsPath, [System.Text.Encoding]::UTF8)
        $matched = New-Object System.Collections.Generic.List[string]
        foreach ($line in $lines) {
            if ($line -match '^([0-9a-fA-F]{64})[ \t]+\*?(.+)$') {
                $hash = $Matches[1].ToLowerInvariant()
                $file = $Matches[2].TrimEnd()
                if ($file -ceq $AssetName) {
                    $matched.Add($hash)
                }
            }
        }
        if ($matched.Count -eq 0) {
            throw "Checksum for $AssetName was not found in SHA256SUMS."
        }
        if ($matched.Count -gt 1) {
            throw "Multiple checksum entries for $AssetName found in SHA256SUMS."
        }
        return $matched[0]
    }

    function Expand-ZipSafely([string]$ZipPath, [string]$DestinationDir) {
        $null = [System.IO.Directory]::CreateDirectory($DestinationDir)
        $destRoot = [System.IO.Path]::GetFullPath($DestinationDir)
        if (-not $destRoot.EndsWith([System.IO.Path]::DirectorySeparatorChar.ToString())) {
            $destRoot += [System.IO.Path]::DirectorySeparatorChar
        }

        $seenFiles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $zip = [System.IO.Compression.ZipFile]::OpenRead($ZipPath)
        try {
            foreach ($entry in $zip.Entries) {
                $rawName = $entry.FullName
                if ([string]::IsNullOrEmpty($rawName)) {
                    throw 'Archive contains an empty entry name.'
                }
                if ($rawName.IndexOf([char]0) -ge 0 -or $rawName.IndexOf(':') -ge 0) {
                    throw "Archive contains unsafe entry name: $rawName"
                }
                if ($rawName.StartsWith('/') -or $rawName.StartsWith('\')) {
                    throw "Archive contains absolute entry path: $rawName"
                }
                $unixMode = (($entry.ExternalAttributes -shr 16) -band 0xF000)
                if ($unixMode -eq 0xA000) {
                    throw "Archive contains unsupported symlink entry: $rawName"
                }

                $isDir = $rawName.EndsWith('/') -or $rawName.EndsWith('\')
                $trimmed = $rawName.TrimEnd('/', '\')
                if ([string]::IsNullOrEmpty($trimmed)) {
                    throw "Archive contains invalid directory entry: $rawName"
                }

                $segments = $trimmed -split '[/\\]'
                foreach ($seg in $segments) {
                    if ([string]::IsNullOrEmpty($seg) -or $seg -eq '.' -or $seg -eq '..') {
                        throw "Archive contains unsafe path traversal entry: $rawName"
                    }
                }

                $relPath = $segments -join [System.IO.Path]::DirectorySeparatorChar
                $targetPath = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($destRoot, $relPath))
                if (-not $targetPath.StartsWith($destRoot, [System.StringComparison]::OrdinalIgnoreCase)) {
                    throw "Archive entry escapes extraction directory: $rawName"
                }

                if ($isDir) {
                    $null = [System.IO.Directory]::CreateDirectory($targetPath)
                    continue
                }

                if (-not $seenFiles.Add($relPath)) {
                    throw "Archive contains duplicate entry: $rawName"
                }

                $parentDir = [System.IO.Path]::GetDirectoryName($targetPath)
                if (-not [string]::IsNullOrEmpty($parentDir)) {
                    $null = [System.IO.Directory]::CreateDirectory($parentDir)
                }

                $inStream = $entry.Open()
                try {
                    $outStream = [System.IO.File]::Create($targetPath)
                    try {
                        $inStream.CopyTo($outStream)
                    } finally {
                        $outStream.Dispose()
                    }
                } finally {
                    $inStream.Dispose()
                }
            }
        } finally {
            $zip.Dispose()
        }
    }

    function Test-AslanBinaryHealth([string]$ExePath) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $ExePath
        $psi.Arguments = '--help'
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        try {
            if (-not $proc.Start()) {
                throw 'Failed to start downloaded aslan.exe for health check.'
            }
            $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
            $stderrTask = $proc.StandardError.ReadToEndAsync()
            if (-not $proc.WaitForExit(30000)) {
                try { $proc.Kill() } catch {}
                throw 'Downloaded aslan.exe --help timed out.'
            }
            $null = $stdoutTask.Wait(5000)
            $stderrText = ''
            if ($stderrTask.Wait(5000)) {
                $stderrText = $stderrTask.GetAwaiter().GetResult()
            }
            if ($proc.ExitCode -ne 0) {
                $detail = if (-not [string]::IsNullOrWhiteSpace($stderrText)) { ": $($stderrText.Trim())" } else { '' }
                throw "Downloaded aslan.exe failed health check (--help exited with code $($proc.ExitCode))$detail"
            }
        } finally {
            $proc.Dispose()
        }
    }

    function Get-BundleInventory([string]$BundleDir) {
        $files = New-Object 'System.Collections.Generic.SortedDictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $dirs = New-Object 'System.Collections.Generic.SortedSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

        foreach ($topFile in @('aslan.exe', 'LICENSE')) {
            $fullPath = Join-Path $BundleDir $topFile
            if (-not [System.IO.File]::Exists($fullPath)) {
                throw "Expected file missing in bundle: $topFile"
            }
            if (Test-IsReparsePoint $fullPath) {
                throw "Refusing symlink or reparse point: $fullPath"
            }
            $files[$topFile] = Get-Sha256Hex $fullPath
        }

        $extDir = Join-Path $BundleDir 'extension'
        if (-not [System.IO.Directory]::Exists($extDir)) {
            throw 'Expected directory missing in bundle: extension'
        }
        if (Test-IsReparsePoint $extDir) {
            throw "Refusing symlink or reparse point: $extDir"
        }

        $extRootFull = [System.IO.Path]::GetFullPath($extDir)
        if (-not $extRootFull.EndsWith([System.IO.Path]::DirectorySeparatorChar.ToString())) {
            $extRootFull += [System.IO.Path]::DirectorySeparatorChar
        }

        $stack = New-Object System.Collections.Generic.Stack[string]
        $stack.Push($extDir)
        while ($stack.Count -gt 0) {
            $current = $stack.Pop()
            foreach ($file in [System.IO.Directory]::GetFiles($current)) {
                if (Test-IsReparsePoint $file) {
                    throw "Refusing symlink or reparse point: $file"
                }
                $rel = [System.IO.Path]::GetFullPath($file).Substring($extRootFull.Length).Replace('\', '/')
                $files["extension/$rel"] = Get-Sha256Hex $file
            }
            foreach ($subDir in [System.IO.Directory]::GetDirectories($current)) {
                if (Test-IsReparsePoint $subDir) {
                    throw "Refusing symlink or reparse point: $subDir"
                }
                $relDir = [System.IO.Path]::GetFullPath($subDir).Substring($extRootFull.Length).Replace('\', '/')
                $null = $dirs.Add("extension/$relDir")
                $stack.Push($subDir)
            }
        }

        return @{
            Files       = $files
            Directories = $dirs
        }
    }

    function Test-InventoryEqual($InvA, $InvB) {
        if ($InvA.Files.Count -ne $InvB.Files.Count) {
            return $false
        }
        foreach ($key in $InvA.Files.Keys) {
            if (-not $InvB.Files.ContainsKey($key)) {
                return $false
            }
            if ($InvA.Files[$key] -cne $InvB.Files[$key]) {
                return $false
            }
        }
        if ($InvA.Directories.Count -ne $InvB.Directories.Count) {
            return $false
        }
        foreach ($dir in $InvA.Directories) {
            if (-not $InvB.Directories.Contains($dir)) {
                return $false
            }
        }
        return $true
    }

    function Assert-SafeExtensionRelPath([string]$RelPath) {
        if (-not $RelPath.StartsWith('extension/') -or $RelPath.IndexOf('\') -ge 0 -or $RelPath.IndexOf(':') -ge 0) {
            throw "Unsafe path in install metadata: $RelPath. Move existing Aslan files aside and rerun."
        }
        $parts = $RelPath.Split('/')
        foreach ($part in $parts) {
            if ([string]::IsNullOrEmpty($part) -or $part -eq '.' -or $part -eq '..') {
                throw "Unsafe path in install metadata: $RelPath. Move existing Aslan files aside and rerun."
            }
        }
    }

    function Read-AndVerifyInstalledManifest([string]$RootDir, [string]$ManifestPath) {
        if (Test-IsReparsePoint $ManifestPath) {
            throw "Refusing symlink or reparse point at $ManifestPath. Move it aside first."
        }
        try {
            $raw = [System.IO.File]::ReadAllText($ManifestPath, [System.Text.Encoding]::UTF8)
            $manifest = $raw | ConvertFrom-Json
        } catch {
            throw "Existing install metadata at $ManifestPath is unreadable. Move existing Aslan files aside and rerun."
        }

        if ($null -eq $manifest -or $null -eq $manifest.PSObject.Properties['schemaVersion'] -or [int]$manifest.schemaVersion -ne 1) {
            throw "Unsupported install metadata format at $ManifestPath. Move existing Aslan files aside and rerun."
        }
        if ($null -eq $manifest.PSObject.Properties['version'] -or [string]::IsNullOrWhiteSpace([string]$manifest.version)) {
            throw "Invalid install metadata at $ManifestPath (missing version). Move existing Aslan files aside and rerun."
        }
        if ($null -eq $manifest.PSObject.Properties['platform'] -or [string]::IsNullOrWhiteSpace([string]$manifest.platform)) {
            throw "Invalid install metadata at $ManifestPath (missing platform). Move existing Aslan files aside and rerun."
        }
        if ($null -eq $manifest.PSObject.Properties['files'] -or $null -eq $manifest.files) {
            throw "Invalid install metadata at $ManifestPath (missing file list). Move existing Aslan files aside and rerun."
        }

        $expectedFiles = New-Object 'System.Collections.Generic.SortedDictionary[string,string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $expectedDirs = New-Object 'System.Collections.Generic.SortedSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)

        foreach ($prop in $manifest.files.PSObject.Properties) {
            $relKey = [string]$prop.Name
            $hashVal = [string]$prop.Value
            if ($hashVal -notmatch '^[0-9a-fA-F]{64}$') {
                throw "Invalid checksum in install metadata for $relKey. Move existing Aslan files aside and rerun."
            }
            if ($relKey -ne 'aslan.exe' -and $relKey -ne 'LICENSE') {
                Assert-SafeExtensionRelPath $relKey
                $parts = $relKey.Split('/')
                for ($i = 1; $i -lt ($parts.Length - 1); $i++) {
                    $null = $expectedDirs.Add(($parts[0..$i] -join '/'))
                }
            }
            $expectedFiles[$relKey] = $hashVal.ToLowerInvariant()
        }

        if ($null -ne $manifest.PSObject.Properties['directories'] -and $null -ne $manifest.directories) {
            foreach ($dirEntry in @($manifest.directories)) {
                $relDir = [string]$dirEntry
                Assert-SafeExtensionRelPath $relDir
                $null = $expectedDirs.Add($relDir)
            }
        }

        if (-not $expectedFiles.ContainsKey('aslan.exe') -or -not $expectedFiles.ContainsKey('LICENSE') -or -not $expectedFiles.ContainsKey('extension/manifest.json')) {
            throw "Incomplete install metadata at $ManifestPath. Move existing Aslan files aside and rerun."
        }

        foreach ($topFile in @('aslan.exe', 'LICENSE')) {
            $full = Join-Path $RootDir $topFile
            if (Test-IsReparsePoint $full) {
                throw "Existing $full is a symlink or reparse point. Move it aside and rerun."
            }
            if ([System.IO.Directory]::Exists($full)) {
                throw "Existing $full is a directory. Move it aside and rerun."
            }
            if (-not [System.IO.File]::Exists($full)) {
                throw "Existing installation is incomplete (missing $full). Move remaining files aside and rerun."
            }
            $actual = Get-Sha256Hex $full
            if ($actual -cne $expectedFiles[$topFile]) {
                throw "Existing $full has local changes. Move it aside and rerun."
            }
        }

        $extDir = Join-Path $RootDir 'extension'
        if (Test-IsReparsePoint $extDir) {
            throw "Existing $extDir is a symlink or reparse point. Move it aside and rerun."
        }
        if ([System.IO.File]::Exists($extDir)) {
            throw "Existing $extDir is a file. Move it aside and rerun."
        }
        if (-not [System.IO.Directory]::Exists($extDir)) {
            throw "Existing installation is incomplete (missing $extDir). Move remaining files aside and rerun."
        }

        $extRootFull = [System.IO.Path]::GetFullPath($extDir)
        if (-not $extRootFull.EndsWith([System.IO.Path]::DirectorySeparatorChar.ToString())) {
            $extRootFull += [System.IO.Path]::DirectorySeparatorChar
        }

        $actualExtFiles = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $actualExtDirs = New-Object 'System.Collections.Generic.HashSet[string]' ([System.StringComparer]::OrdinalIgnoreCase)
        $stack = New-Object System.Collections.Generic.Stack[string]
        $stack.Push($extDir)
        while ($stack.Count -gt 0) {
            $current = $stack.Pop()
            foreach ($file in [System.IO.Directory]::GetFiles($current)) {
                if (Test-IsReparsePoint $file) {
                    throw "Existing $file is a symlink or reparse point. Move $extDir aside and rerun."
                }
                $rel = 'extension/' + [System.IO.Path]::GetFullPath($file).Substring($extRootFull.Length).Replace('\', '/')
                if (-not $expectedFiles.ContainsKey($rel)) {
                    throw "Existing $extDir contains untracked file $rel. Move $extDir aside first."
                }
                $actualHash = Get-Sha256Hex $file
                if ($actualHash -cne $expectedFiles[$rel]) {
                    throw "Existing $extDir has local changes in $rel. Move $extDir aside first."
                }
                $null = $actualExtFiles.Add($rel)
            }
            foreach ($subDir in [System.IO.Directory]::GetDirectories($current)) {
                if (Test-IsReparsePoint $subDir) {
                    throw "Existing $subDir is a symlink or reparse point. Move $extDir aside and rerun."
                }
                $relDir = 'extension/' + [System.IO.Path]::GetFullPath($subDir).Substring($extRootFull.Length).Replace('\', '/')
                if (-not $expectedDirs.Contains($relDir)) {
                    throw "Existing $extDir contains untracked folder $relDir. Move $extDir aside first."
                }
                $null = $actualExtDirs.Add($relDir)
                $stack.Push($subDir)
            }
        }

        foreach ($key in $expectedFiles.Keys) {
            if ($key.StartsWith('extension/') -and (-not $actualExtFiles.Contains($key))) {
                throw "Existing installation is incomplete (missing $key). Move existing Aslan files aside and rerun."
            }
        }
        foreach ($dir in $expectedDirs) {
            if (-not $actualExtDirs.Contains($dir)) {
                throw "Existing installation is incomplete (missing folder $dir). Move existing Aslan files aside and rerun."
            }
        }

        return @{
            Version     = [string]$manifest.version
            Platform    = [string]$manifest.platform
            Files       = $expectedFiles
            Directories = $expectedDirs
        }
    }

    function Assert-FileNotInUse([string]$Path) {
        if (-not [System.IO.File]::Exists($Path)) {
            return
        }
        try {
            $stream = [System.IO.File]::Open($Path, [System.IO.FileMode]::Open, [System.IO.FileAccess]::ReadWrite, [System.IO.FileShare]::None)
            $stream.Dispose()
        } catch [System.IO.IOException] {
            throw "Cannot replace $Path because it is currently in use. Stop Aslan and rerun the installer."
        } catch [System.UnauthorizedAccessException] {
            throw "Cannot replace $Path (access denied or file in use). Stop Aslan and rerun the installer."
        }
    }

    function Move-ItemWithRetry([string]$Source, [string]$Destination, [bool]$IsDirectory) {
        $maxTries = 4
        for ($i = 1; $i -le $maxTries; $i++) {
            try {
                if ($IsDirectory) {
                    [System.IO.Directory]::Move($Source, $Destination)
                } else {
                    [System.IO.File]::Move($Source, $Destination)
                }
                return
            } catch [System.IO.IOException] {
                if ($i -eq $maxTries) {
                    throw
                }
                Start-Sleep -Milliseconds (150 * $i)
            }
        }
    }

    $version = Get-EnvTrimmed 'ASLAN_INSTALL_VERSION'
    if ($null -eq $version) {
        $version = 'v0.1.6'
    }
    if ($version -notmatch '^v[0-9]+\.[0-9]+\.[0-9]+([-.][0-9A-Za-z.]+)?$') {
        throw "Invalid Aslan version: $version"
    }

    $platform = Get-PlatformName
    if ($platform -cne 'Windows-x86_64') {
        throw "Aslan has no binary for $platform. See https://github.com/minusxai/aslan"
    }

    $asset = "aslan-$platform.zip"
    $allowLoopbackHttp = ((Get-EnvTrimmed 'ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP') -eq '1')
    $baseUrl = Get-EnvTrimmed 'ASLAN_INSTALL_BASE_URL'
    if ($null -eq $baseUrl) {
        $baseUrl = "https://github.com/minusxai/aslan/releases/download/$version"
    }
    $baseUrl = $baseUrl.TrimEnd('/')
    $null = Assert-AllowedUri -RawUrl "$baseUrl/$asset" -AllowLoopbackHttp $allowLoopbackHttp
    $null = Assert-AllowedUri -RawUrl "$baseUrl/SHA256SUMS" -AllowLoopbackHttp $allowLoopbackHttp

    $userHome = if (Test-Path Variable:HOME) { $HOME } else { $null }
    if ([string]::IsNullOrWhiteSpace($userHome)) {
        $userHome = Get-EnvTrimmed 'USERPROFILE'
    }
    if ([string]::IsNullOrWhiteSpace($userHome)) {
        $userHome = [Environment]::GetFolderPath('UserProfile')
    }
    if ([string]::IsNullOrWhiteSpace($userHome)) {
        throw 'Could not determine the current user home directory.'
    }

    $defaultRoot = [System.IO.Path]::GetFullPath((Join-Path $userHome 'Aslan'))
    $rootOverride = Get-EnvTrimmed 'ASLAN_INSTALL_ROOT'
    $root = if ($null -ne $rootOverride) { [System.IO.Path]::GetFullPath($rootOverride) } else { $defaultRoot }
    $isDefaultRoot = ($root.Equals($defaultRoot, [System.StringComparison]::OrdinalIgnoreCase))

    if ([System.IO.File]::Exists($root)) {
        throw "Cannot install into $root because a file already exists at that path."
    }
    $rootExistedBefore = [System.IO.Directory]::Exists($root)
    if (-not $rootExistedBefore) {
        $null = [System.IO.Directory]::CreateDirectory($root)
    }

    $stageDir = Join-Path $root ('.install.' + [System.Guid]::NewGuid().ToString('N').Substring(0, 12))
    $manifestName = '.aslan-install-manifest.json'
    $manifestPath = Join-Path $root $manifestName
    $prevSecurityProtocol = $null

    if ($PSVersionTable.PSVersion.Major -lt 6) {
        $prevSecurityProtocol = [Net.ServicePointManager]::SecurityProtocol
        if (([int]$prevSecurityProtocol -band 3072) -eq 0) {
            [Net.ServicePointManager]::SecurityProtocol = $prevSecurityProtocol -bor [Net.SecurityProtocolType]3072
        }
    }

    try {
        $null = [System.IO.Directory]::CreateDirectory($stageDir)
        $zipPath = Join-Path $stageDir $asset
        $sumsPath = Join-Path $stageDir 'SHA256SUMS'
        $extractDir = Join-Path $stageDir 'extract'
        $bundleDir = Join-Path $stageDir 'bundle'

        Write-Host "Downloading Aslan $version for $platform..."
        Invoke-AslanDownload -Url "$baseUrl/$asset" -OutFile $zipPath -VersionTag $version -AllowLoopbackHttp $allowLoopbackHttp

        Write-Host 'Checking the download...'
        Invoke-AslanDownload -Url "$baseUrl/SHA256SUMS" -OutFile $sumsPath -VersionTag $version -AllowLoopbackHttp $allowLoopbackHttp

        $expectedHash = Get-ExpectedChecksum -SumsPath $sumsPath -AssetName $asset
        $actualHash = Get-Sha256Hex $zipPath
        if ($actualHash -cne $expectedHash) {
            throw "SHA-256 mismatch for $asset (expected $expectedHash, got $actualHash)."
        }
        Write-Host "${asset}: OK"

        Expand-ZipSafely -ZipPath $zipPath -DestinationDir $extractDir

        $extractedExe = Join-Path $extractDir 'aslan.exe'
        $extractedLicense = Join-Path $extractDir 'LICENSE'
        $extractedExt = Join-Path $extractDir 'extension'
        $extractedExtManifest = Join-Path $extractedExt 'manifest.json'

        if (-not [System.IO.File]::Exists($extractedExe)) {
            throw "Downloaded archive $asset is missing aslan.exe."
        }
        if (-not [System.IO.File]::Exists($extractedLicense)) {
            throw "Downloaded archive $asset is missing LICENSE."
        }
        if (-not [System.IO.Directory]::Exists($extractedExt) -or -not [System.IO.File]::Exists($extractedExtManifest)) {
            throw "Downloaded archive $asset is missing extension/manifest.json."
        }

        $null = [System.IO.Directory]::CreateDirectory($bundleDir)
        [System.IO.File]::Move($extractedExe, (Join-Path $bundleDir 'aslan.exe'))
        [System.IO.File]::Move($extractedLicense, (Join-Path $bundleDir 'LICENSE'))
        [System.IO.Directory]::Move($extractedExt, (Join-Path $bundleDir 'extension'))

        Test-AslanBinaryHealth -ExePath (Join-Path $bundleDir 'aslan.exe')

        $stagedInventory = Get-BundleInventory -BundleDir $bundleDir

        $existingInstall = $null
        if (Test-PathEntryExists $manifestPath) {
            $existingInstall = Read-AndVerifyInstalledManifest -RootDir $root -ManifestPath $manifestPath
        } else {
            $existingExtPath = Join-Path $root 'extension'
            $existingExePath = Join-Path $root 'aslan.exe'
            $existingLicPath = Join-Path $root 'LICENSE'
            if (Test-PathEntryExists $existingExtPath) {
                throw "Move the existing $existingExtPath aside first."
            }
            if (Test-PathEntryExists $existingExePath) {
                throw "Existing $existingExePath left unchanged. Move it aside and rerun to switch."
            }
            if (Test-PathEntryExists $existingLicPath) {
                throw "Move the existing $existingLicPath aside first."
            }
        }

        $needsSwap = $true
        if ($null -ne $existingInstall) {
            if ($existingInstall.Version -ceq $version -and $existingInstall.Platform -ceq $platform) {
                if (Test-InventoryEqual -InvA $existingInstall -InvB $stagedInventory) {
                    $needsSwap = $false
                } else {
                    throw "Existing installation for $version differs from the downloaded package. Move it aside first."
                }
            } else {
                Assert-FileNotInUse -Path (Join-Path $root 'aslan.exe')
            }
        }

        if ($needsSwap) {
            $filesOrdered = [ordered]@{}
            foreach ($key in $stagedInventory.Files.Keys) {
                $filesOrdered[$key] = $stagedInventory.Files[$key]
            }
            $dirsArray = New-Object System.Collections.Generic.List[string]
            foreach ($dir in $stagedInventory.Directories) {
                $dirsArray.Add($dir)
            }
            $newManifestObj = [ordered]@{
                schemaVersion = 1
                version       = $version
                platform      = $platform
                asset         = $asset
                directories   = @($dirsArray)
                files         = $filesOrdered
            }
            $stagedManifestPath = Join-Path $stageDir $manifestName
            $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
            [System.IO.File]::WriteAllText($stagedManifestPath, ($newManifestObj | ConvertTo-Json -Depth 5), $utf8NoBom)

            $backupDir = Join-Path $stageDir 'backup'
            $discardDir = Join-Path $stageDir 'discard'
            $null = [System.IO.Directory]::CreateDirectory($backupDir)
            $null = [System.IO.Directory]::CreateDirectory($discardDir)

            $targets = @(
                @{ Name = 'extension'; IsDir = $true },
                @{ Name = 'aslan.exe'; IsDir = $false },
                @{ Name = 'LICENSE';   IsDir = $false }
            )

            $movedToBackup = New-Object System.Collections.Generic.List[hashtable]
            $placedInRoot = New-Object System.Collections.Generic.List[hashtable]

            try {
                foreach ($item in $targets) {
                    $livePath = Join-Path $root $item.Name
                    $exists = if ($item.IsDir) { [System.IO.Directory]::Exists($livePath) } else { [System.IO.File]::Exists($livePath) }
                    if ($exists) {
                        $bakPath = Join-Path $backupDir $item.Name
                        Move-ItemWithRetry -Source $livePath -Destination $bakPath -IsDirectory $item.IsDir
                        $movedToBackup.Add(@{ Name = $item.Name; IsDir = $item.IsDir; LivePath = $livePath; BackupPath = $bakPath })
                    }
                }
                if ([System.IO.File]::Exists($manifestPath)) {
                    $bakManifest = Join-Path $backupDir $manifestName
                    Move-ItemWithRetry -Source $manifestPath -Destination $bakManifest -IsDirectory $false
                    $movedToBackup.Add(@{ Name = $manifestName; IsDir = $false; LivePath = $manifestPath; BackupPath = $bakManifest })
                }

                foreach ($item in $targets) {
                    $srcPath = Join-Path $bundleDir $item.Name
                    $livePath = Join-Path $root $item.Name
                    Move-ItemWithRetry -Source $srcPath -Destination $livePath -IsDirectory $item.IsDir
                    $placedInRoot.Add(@{ Name = $item.Name; IsDir = $item.IsDir; LivePath = $livePath })
                }

                Move-ItemWithRetry -Source $stagedManifestPath -Destination $manifestPath -IsDirectory $false
                $placedInRoot.Add(@{ Name = $manifestName; IsDir = $false; LivePath = $manifestPath })
            } catch {
                $swapError = Get-RootErrorMessage $_.Exception
                for ($i = $placedInRoot.Count - 1; $i -ge 0; $i--) {
                    $placed = $placedInRoot[$i]
                    try {
                        $discardPath = Join-Path $discardDir $placed.Name
                        if ($placed.IsDir -and [System.IO.Directory]::Exists($placed.LivePath)) {
                            [System.IO.Directory]::Move($placed.LivePath, $discardPath)
                        } elseif ((-not $placed.IsDir) -and [System.IO.File]::Exists($placed.LivePath)) {
                            [System.IO.File]::Move($placed.LivePath, $discardPath)
                        }
                    } catch {}
                }
                for ($i = $movedToBackup.Count - 1; $i -ge 0; $i--) {
                    $bak = $movedToBackup[$i]
                    try {
                        if ($bak.IsDir -and [System.IO.Directory]::Exists($bak.BackupPath)) {
                            [System.IO.Directory]::Move($bak.BackupPath, $bak.LivePath)
                        } elseif ((-not $bak.IsDir) -and [System.IO.File]::Exists($bak.BackupPath)) {
                            [System.IO.File]::Move($bak.BackupPath, $bak.LivePath)
                        }
                    } catch {}
                }
                throw "Failed to install files into ${root} (previous state restored): $swapError"
            }
        }

        $installedExe = Join-Path $root 'aslan.exe'
        $installedExt = Join-Path $root 'extension'
        $runHint = if ($isDefaultRoot) {
            '~\Aslan\aslan.exe service install'
        } else {
            $escapedExe = $installedExe.Replace("'", "''")
            "& '$escapedExe' service install"
        }

        Write-Host 'Aslan is installed. To start it, run:'
        Write-Host "  $runHint"
        Write-Host "This enables automatic startup at sign-in. In Chrome, load the extension from $installedExt."
    } finally {
        if ($null -ne $prevSecurityProtocol) {
            try { [Net.ServicePointManager]::SecurityProtocol = $prevSecurityProtocol } catch {}
        }
        try {
            Remove-DirectoryForce -Path $stageDir
        } catch {}
        if (-not $rootExistedBefore -and [System.IO.Directory]::Exists($root)) {
            try {
                if (@([System.IO.Directory]::GetFileSystemEntries($root)).Count -eq 0) {
                    [System.IO.Directory]::Delete($root, $false)
                }
            } catch {}
        }
    }
}
