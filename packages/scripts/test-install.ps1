# Local fixture tests for docs/install.ps1 (Windows PowerShell 5.1 and pwsh).
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

Add-Type -AssemblyName System.IO.Compression
Add-Type -AssemblyName System.IO.Compression.FileSystem

$repoRoot = Split-Path -Parent (Split-Path -Parent $PSScriptRoot)
$installerPath = Join-Path (Join-Path $repoRoot 'docs') 'install.ps1'
if (-not [System.IO.File]::Exists($installerPath)) {
    throw "Installer not found at $installerPath"
}

$psExe = [System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName
$workRoot = Join-Path ([System.IO.Path]::GetTempPath()) ('aslan-install-test-' + [System.Guid]::NewGuid().ToString('N').Substring(0, 12))
$null = [System.IO.Directory]::CreateDirectory($workRoot)

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) {
        throw "Assertion failed: $Message"
    }
}

function Assert-Equal($Actual, $Expected, [string]$Message) {
    if ($Actual -cne $Expected) {
        throw "Assertion failed: $Message (expected '$Expected', got '$Actual')"
    }
}

function Assert-Match([string]$Text, [string]$Pattern, [string]$Message) {
    if (($Text -replace '\s+', ' ') -notmatch $Pattern) {
        throw "Assertion failed: $Message`nPattern: $Pattern`nText:`n$Text"
    }
}

function Test-IsReparsePoint([string]$Path) {
    $attrs = [System.IO.File]::GetAttributes($Path)
    return (($attrs -band [System.IO.FileAttributes]::ReparsePoint) -ne 0)
}

function Get-Sha256Hex([string]$Path) {
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try {
        $bytes = $sha.ComputeHash($stream)
        return ([System.BitConverter]::ToString($bytes).Replace('-', '').ToLowerInvariant())
    } finally {
        $stream.Dispose()
        $sha.Dispose()
    }
}

function Build-StubAslanExe([string]$OutExePath, [string]$VersionLabel, [bool]$FailHelp, [bool]$FailServiceInstall = $false) {
    $srcPath = "$OutExePath.cs"
    $helpCode = if ($FailHelp) {
        'Console.Error.WriteLine("broken binary"); return 1;'
    } else {
        'Console.WriteLine("Aslan CLI " + version); return 0;'
    }
    $serviceCode = if ($FailServiceInstall) {
        'Console.Error.WriteLine("Error: Startup folder unavailable (simulated permission denied)"); return 1;'
    } else {
        'Console.WriteLine("Installed and started Aslan user service (Windows Startup stub) for " + version); Console.WriteLine("Aslan daemon is running with Control Panel at http://127.0.0.1:4311."); Console.WriteLine("Opened Aslan Control Panel at http://127.0.0.1:4311."); Console.WriteLine("Run `aslan service open` anytime to reopen the Control Panel."); return 0;'
    }
    $code = @"
using System;
using System.IO;
using System.Threading;
class Program {
    static int Main(string[] args) {
        string version = "$VersionLabel";
        if (args.Length > 0 && args[0] == "--help") {
            $helpCode
        }
        if (args.Length > 0 && args[0] == "--version") {
            Console.WriteLine(version);
            return 0;
        }
        if (args.Length >= 2 && args[0] == "service" && args[1] == "install") {
            string logPath = Environment.GetEnvironmentVariable("ASLAN_TEST_SERVICE_LOG");
            if (!string.IsNullOrEmpty(logPath)) {
                File.AppendAllText(logPath, version + "|" + string.Join(" ", args) + Environment.NewLine);
            }
            $serviceCode
        }
        if (args.Length > 1 && args[0] == "--hold") {
            int ms;
            if (int.TryParse(args[1], out ms)) {
                Thread.Sleep(ms);
            }
            return 0;
        }
        Console.WriteLine("aslan " + version);
        return 0;
    }
}
"@
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    [System.IO.File]::WriteAllText($srcPath, $code, $utf8NoBom)

    $cscCandidates = @(
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'),
        (Join-Path $env:WINDIR 'Microsoft.NET\Framework\v4.0.30319\csc.exe')
    )
    $csc = $null
    foreach ($candidate in $cscCandidates) {
        if ([System.IO.File]::Exists($candidate)) {
            $csc = $candidate
            break
        }
    }

    if ($null -ne $csc) {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $csc
        $psi.Arguments = "/nologo /optimize+ /target:exe /out:`"$OutExePath`" `"$srcPath`""
        $psi.UseShellExecute = $false
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.CreateNoWindow = $true
        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        try {
            $null = $proc.Start()
            $outTask = $proc.StandardOutput.ReadToEndAsync()
            $errTask = $proc.StandardError.ReadToEndAsync()
            if (-not $proc.WaitForExit(30000)) {
                try { $proc.Kill() } catch {}
                throw 'csc.exe timed out building fixture binary.'
            }
            $outText = $outTask.GetAwaiter().GetResult()
            $errText = $errTask.GetAwaiter().GetResult()
            if ($proc.ExitCode -ne 0) {
                throw "csc.exe failed ($($proc.ExitCode)): $outText $errText"
            }
        } finally {
            $proc.Dispose()
        }
    } elseif ($PSVersionTable.PSVersion.Major -lt 6) {
        Add-Type -TypeDefinition $code -OutputAssembly $OutExePath -OutputType ConsoleApplication
    } else {
        throw 'Could not locate .NET Framework csc.exe to build fixture aslan.exe.'
    }
    Assert-True ([System.IO.File]::Exists($OutExePath)) "Fixture executable created at $OutExePath"
}

function New-ZipFromEntries([string]$ZipPath, [hashtable]$Entries) {
    if ([System.IO.File]::Exists($ZipPath)) {
        [System.IO.File]::Delete($ZipPath)
    }
    $utf8NoBom = New-Object System.Text.UTF8Encoding($false)
    $zip = [System.IO.Compression.ZipFile]::Open($ZipPath, [System.IO.Compression.ZipArchiveMode]::Create)
    try {
        foreach ($name in $Entries.Keys) {
            $val = $Entries[$name]
            $entry = $zip.CreateEntry($name)
            if ($name.EndsWith('/') -or $name.EndsWith('\')) {
                continue
            }
            $bytes = if ($val -is [byte[]]) {
                $val
            } else {
                $utf8NoBom.GetBytes([string]$val)
            }
            $stream = $entry.Open()
            try {
                if ($bytes.Length -gt 0) {
                    $stream.Write($bytes, 0, $bytes.Length)
                }
            } finally {
                $stream.Dispose()
            }
        }
    } finally {
        $zip.Dispose()
    }
}

function Start-LoopbackServer {
    $routes = [hashtable]::Synchronized(@{})
    $errors = [System.Collections.ArrayList]::Synchronized((New-Object System.Collections.ArrayList))
    $state = [hashtable]::Synchronized(@{ Running = $true; Errors = $errors })
    $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
    $listener.Start()
    $port = ([System.Net.IPEndPoint]$listener.LocalEndpoint).Port

    $ps = [powershell]::Create()
    $null = $ps.AddScript({
        param($Listener, $Routes, $State)
        $statusTextMap = @{
            200 = 'OK'
            302 = 'Found'
            404 = 'Not Found'
            503 = 'Service Unavailable'
        }
        while ($State.Running) {
            $client = $null
            try {
                $client = $Listener.AcceptTcpClient()
            } catch {
                if (-not $State.Running) { break }
                continue
            }
            try {
                $client.ReceiveTimeout = 5000
                $client.SendTimeout = 10000
                $stream = $client.GetStream()
                $reader = New-Object System.IO.StreamReader($stream, [System.Text.Encoding]::ASCII, $false, 1024, $true)
                $reqLine = $reader.ReadLine()
                if ([string]::IsNullOrEmpty($reqLine)) {
                    $reader.Dispose()
                    continue
                }
                while ($true) {
                    $hdrLine = $reader.ReadLine()
                    if ([string]::IsNullOrEmpty($hdrLine)) { break }
                }
                $reader.Dispose()

                $parts = $reqLine.Split(' ')
                $reqPath = if ($parts.Length -ge 2) { $parts[1] } else { '/' }
                $route = $Routes[$reqPath]
                $respSpec = $null
                if ($null -ne $route) {
                    if ($route.ContainsKey('Queue')) {
                        $q = $route['Queue']
                        if ($q.Count -gt 0) {
                            $respSpec = $q.Dequeue()
                        }
                    } else {
                        $respSpec = $route
                    }
                }
                if ($null -eq $respSpec) {
                    $respSpec = @{ Status = 404; Body = [System.Text.Encoding]::ASCII.GetBytes('Not Found') }
                }

                $code = [int]$respSpec['Status']
                $reason = if ($statusTextMap.ContainsKey($code)) { $statusTextMap[$code] } else { 'Error' }
                $body = if ($respSpec.ContainsKey('Body') -and $null -ne $respSpec['Body']) { [byte[]]$respSpec['Body'] } else { New-Object byte[] 0 }

                $sb = New-Object System.Text.StringBuilder
                $null = $sb.Append("HTTP/1.1 $code $reason`r`n")
                $null = $sb.Append("Content-Length: $($body.Length)`r`n")
                $null = $sb.Append("Connection: close`r`n")
                if ($respSpec.ContainsKey('ContentType') -and -not [string]::IsNullOrWhiteSpace([string]$respSpec['ContentType'])) {
                    $null = $sb.Append("Content-Type: $($respSpec['ContentType'])`r`n")
                }
                if ($respSpec.ContainsKey('Location') -and -not [string]::IsNullOrWhiteSpace([string]$respSpec['Location'])) {
                    $null = $sb.Append("Location: $($respSpec['Location'])`r`n")
                }
                $null = $sb.Append("`r`n")

                $hdrBytes = [System.Text.Encoding]::ASCII.GetBytes($sb.ToString())
                $stream.Write($hdrBytes, 0, $hdrBytes.Length)
                if ($body.Length -gt 0) {
                    $stream.Write($body, 0, $body.Length)
                }
                $stream.Flush()
            } catch {
                try { $null = $State.Errors.Add($_.Exception.Message) } catch {}
            } finally {
                if ($null -ne $client) {
                    try { $client.Close() } catch {}
                }
            }
        }
    }).AddArgument($listener).AddArgument($routes).AddArgument($state)

    $async = $ps.BeginInvoke()
    return @{
        Listener = $listener
        Port     = $port
        Routes   = $routes
        State    = $state
        PS       = $ps
        Async    = $async
        BaseUrl  = "http://127.0.0.1:$port"
    }
}

function Stop-LoopbackServer($Server) {
    if ($null -eq $Server) { return }
    $Server.State.Running = $false
    try { $Server.Listener.Stop() } catch {}
    try { $null = $Server.Async.AsyncWaitHandle.WaitOne(5000) } catch {}
    try { $Server.PS.EndInvoke($Server.Async) } catch {}
    try { $Server.PS.Dispose() } catch {}
}

function Invoke-ChildProcess([string]$FilePath, [string]$Arguments, [hashtable]$EnvOverrides) {
    $psi = New-Object System.Diagnostics.ProcessStartInfo
    $psi.FileName = $FilePath
    $psi.Arguments = $Arguments
    $psi.UseShellExecute = $false
    $psi.RedirectStandardOutput = $true
    $psi.RedirectStandardError = $true
    $psi.CreateNoWindow = $true

    foreach ($key in @(
        'ASLAN_INSTALL_VERSION',
        'ASLAN_INSTALL_ROOT',
        'ASLAN_INSTALL_BASE_URL',
        'ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP',
        'ASLAN_INSTALL_PLATFORM',
        'ASLAN_TEST_SERVICE_LOG'
    )) {
        if ($psi.EnvironmentVariables.ContainsKey($key)) {
            $psi.EnvironmentVariables.Remove($key)
        }
    }
    # Pin the fixture independently of the published installer version unless overridden.
    $psi.EnvironmentVariables['ASLAN_INSTALL_VERSION'] = 'v0.1.7'
    if ($null -ne $EnvOverrides) {
        foreach ($key in $EnvOverrides.Keys) {
            $val = $EnvOverrides[$key]
            if ($null -eq $val) {
                if ($psi.EnvironmentVariables.ContainsKey($key)) {
                    $psi.EnvironmentVariables.Remove($key)
                }
            } else {
                $psi.EnvironmentVariables[$key] = [string]$val
            }
        }
    }

    $proc = New-Object System.Diagnostics.Process
    $proc.StartInfo = $psi
    try {
        $null = $proc.Start()
        $outTask = $proc.StandardOutput.ReadToEndAsync()
        $errTask = $proc.StandardError.ReadToEndAsync()
        if (-not $proc.WaitForExit(60000)) {
            try { $proc.Kill() } catch {}
            throw "Child process timed out: $FilePath $Arguments"
        }
        $stdout = $outTask.GetAwaiter().GetResult()
        $stderr = $errTask.GetAwaiter().GetResult()
        return @{
            ExitCode = $proc.ExitCode
            Stdout   = $stdout
            Stderr   = $stderr
            Combined = "$stdout`n$stderr"
        }
    } finally {
        $proc.Dispose()
    }
}

function Invoke-InstallerFile([hashtable]$EnvOverrides) {
    $psArgs = "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$installerPath`""
    return Invoke-ChildProcess -FilePath $psExe -Arguments $psArgs -EnvOverrides $EnvOverrides
}

function Invoke-AslanVersion([string]$ExePath) {
    $res = Invoke-ChildProcess -FilePath $ExePath -Arguments '--version' -EnvOverrides $null
    Assert-Equal $res.ExitCode 0 "Running $ExePath --version should exit 0 (stderr: $($res.Stderr))"
    return $res.Stdout.Trim()
}

function New-LegacyV016Install([string]$RootDir, [string]$ExeSourcePath) {
    $utf8 = New-Object System.Text.UTF8Encoding($false)
    $extLibDir = Join-Path (Join-Path $RootDir 'extension') 'lib'
    $null = [System.IO.Directory]::CreateDirectory($extLibDir)
    $exeDest = Join-Path $RootDir 'aslan.exe'
    $licDest = Join-Path $RootDir 'LICENSE'
    $extManifest = Join-Path (Join-Path $RootDir 'extension') 'manifest.json'
    $extHelper = Join-Path $extLibDir 'v6.js'

    [System.IO.File]::Copy($ExeSourcePath, $exeDest, $true)
    [System.IO.File]::WriteAllText($licDest, "MIT License v0.1.6`n", $utf8)
    [System.IO.File]::WriteAllText($extManifest, '{"name":"Aslan","version":"0.1.6"}', $utf8)
    [System.IO.File]::WriteAllText($extHelper, 'export const v = 6;', $utf8)

    $manifestObj = [ordered]@{
        schemaVersion = 1
        version       = 'v0.1.6'
        platform      = 'Windows-x86_64'
        asset         = 'aslan-Windows-x86_64.zip'
        directories   = @('extension/lib')
        files         = [ordered]@{
            'aslan.exe'               = (Get-Sha256Hex $exeDest)
            'extension/lib/v6.js'     = (Get-Sha256Hex $extHelper)
            'extension/manifest.json' = (Get-Sha256Hex $extManifest)
            'LICENSE'                 = (Get-Sha256Hex $licDest)
        }
    }
    [System.IO.File]::WriteAllText(
        (Join-Path $RootDir '.aslan-install-manifest.json'),
        ($manifestObj | ConvertTo-Json -Depth 5),
        $utf8
    )
}

function Read-ServiceLogLines([string]$LogPath) {
    if (-not [System.IO.File]::Exists($LogPath)) {
        return ,([string[]]@())
    }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($line in [System.IO.File]::ReadAllLines($LogPath)) {
        if (-not [string]::IsNullOrWhiteSpace($line)) {
            $lines.Add($line)
        }
    }
    return ,$lines.ToArray()
}

$passed = 0
function Run-Test([string]$Name, [scriptblock]$Body) {
    Write-Host "RUN  $Name"
    & $Body
    $script:passed += 1
    Write-Host "PASS $Name"
}

$server = $null
$utf8NoBom = New-Object System.Text.UTF8Encoding($false)
$realStartupScript = if (-not [string]::IsNullOrWhiteSpace($env:APPDATA)) {
    Join-Path $env:APPDATA 'Microsoft\Windows\Start Menu\Programs\Startup\dev.aslan.daemon.cmd'
} else {
    $null
}
$realStartupExistedBefore = ($null -ne $realStartupScript) -and [System.IO.File]::Exists($realStartupScript)
$realStartupHashBefore = if ($realStartupExistedBefore) { Get-Sha256Hex $realStartupScript } else { $null }

try {
    $fixtureDir = Join-Path $workRoot 'fixtures'
    $null = [System.IO.Directory]::CreateDirectory($fixtureDir)

    $exeV6 = Join-Path $fixtureDir 'aslan-v0.1.6.exe'
    $exeV7 = Join-Path $fixtureDir 'aslan-v0.1.7.exe'
    $exeV7Alt = Join-Path $fixtureDir 'aslan-v0.1.7-alt.exe'
    $exeV8 = Join-Path $fixtureDir 'aslan-v0.1.8.exe'
    $exeV9 = Join-Path $fixtureDir 'aslan-v0.1.9.exe'
    $exeBroken = Join-Path $fixtureDir 'aslan-broken.exe'
    $exeServiceFail = Join-Path $fixtureDir 'aslan-service-fail.exe'

    Build-StubAslanExe -OutExePath $exeV6 -VersionLabel 'v0.1.6' -FailHelp $false
    Build-StubAslanExe -OutExePath $exeV7 -VersionLabel 'v0.1.7' -FailHelp $false
    Build-StubAslanExe -OutExePath $exeV7Alt -VersionLabel 'v0.1.7-alt' -FailHelp $false
    Build-StubAslanExe -OutExePath $exeV8 -VersionLabel 'v0.1.8' -FailHelp $false
    Build-StubAslanExe -OutExePath $exeV9 -VersionLabel 'v0.1.9' -FailHelp $false
    Build-StubAslanExe -OutExePath $exeBroken -VersionLabel 'v0.1.7-broken' -FailHelp $true
    Build-StubAslanExe -OutExePath $exeServiceFail -VersionLabel 'v0.1.7-svc-fail' -FailHelp $false -FailServiceInstall $true

    $zipV7 = Join-Path $fixtureDir 'v0.1.7.zip'
    New-ZipFromEntries -ZipPath $zipV7 -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeV7)
        'LICENSE'   = "MIT License v0.1.7`n"
    }
    $zipV7Bytes = [System.IO.File]::ReadAllBytes($zipV7)
    $zipV7Hash = Get-Sha256Hex $zipV7

    $zipV7Alt = Join-Path $fixtureDir 'v0.1.7-alt.zip'
    New-ZipFromEntries -ZipPath $zipV7Alt -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeV7Alt)
        'LICENSE'   = "MIT License v0.1.7-alt`n"
    }
    $zipV7AltBytes = [System.IO.File]::ReadAllBytes($zipV7Alt)
    $zipV7AltHash = Get-Sha256Hex $zipV7Alt

    $zipV8 = Join-Path $fixtureDir 'v0.1.8.zip'
    New-ZipFromEntries -ZipPath $zipV8 -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeV8)
        'LICENSE'   = "MIT License v0.1.8`n"
    }
    $zipV8Bytes = [System.IO.File]::ReadAllBytes($zipV8)
    $zipV8Hash = Get-Sha256Hex $zipV8

    $zipV9 = Join-Path $fixtureDir 'v0.1.9.zip'
    New-ZipFromEntries -ZipPath $zipV9 -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeV9)
        'LICENSE'   = "MIT License v0.1.9`n"
    }
    $zipV9Bytes = [System.IO.File]::ReadAllBytes($zipV9)
    $zipV9Hash = Get-Sha256Hex $zipV9

    $zipTraversal = Join-Path $fixtureDir 'traversal.zip'
    New-ZipFromEntries -ZipPath $zipTraversal -Entries @{
        '../escaped.txt' = 'nope'
        'aslan.exe'      = [System.IO.File]::ReadAllBytes($exeV7)
        'LICENSE'        = "MIT`n"
    }
    $zipTraversalBytes = [System.IO.File]::ReadAllBytes($zipTraversal)
    $zipTraversalHash = Get-Sha256Hex $zipTraversal

    $zipMissingLicense = Join-Path $fixtureDir 'missing-license.zip'
    New-ZipFromEntries -ZipPath $zipMissingLicense -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeV7)
    }
    $zipMissingLicenseBytes = [System.IO.File]::ReadAllBytes($zipMissingLicense)
    $zipMissingLicenseHash = Get-Sha256Hex $zipMissingLicense

    $zipBrokenExe = Join-Path $fixtureDir 'broken-exe.zip'
    New-ZipFromEntries -ZipPath $zipBrokenExe -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeBroken)
        'LICENSE'   = "MIT`n"
    }
    $zipBrokenExeBytes = [System.IO.File]::ReadAllBytes($zipBrokenExe)
    $zipBrokenExeHash = Get-Sha256Hex $zipBrokenExe

    $zipServiceFail = Join-Path $fixtureDir 'service-fail.zip'
    New-ZipFromEntries -ZipPath $zipServiceFail -Entries @{
        'aslan.exe' = [System.IO.File]::ReadAllBytes($exeServiceFail)
        'LICENSE'   = "MIT License v0.1.7`n"
    }
    $zipServiceFailBytes = [System.IO.File]::ReadAllBytes($zipServiceFail)
    $zipServiceFailHash = Get-Sha256Hex $zipServiceFail

    $server = Start-LoopbackServer

    # Route: v0.1.7 with 302 redirect on zip and transient 503 retry on SHA256SUMS.
    $sumsV7Text = "0000000000000000000000000000000000000000000000000000000000000000  aslan-Darwin-arm64.tar.gz`r`n$zipV7Hash *aslan-Windows-x86_64.zip`r`n"
    $sumsV7Queue = [System.Collections.Queue]::Synchronized((New-Object System.Collections.Queue))
    $sumsV7Queue.Enqueue(@{ Status = 503; Body = $utf8NoBom.GetBytes('temporary error') })
    $sumsV7Queue.Enqueue(@{ Status = 200; Body = $utf8NoBom.GetBytes($sumsV7Text) })

    $server.Routes['/install.ps1'] = @{ Status = 200; ContentType = 'text/plain; charset=utf-8'; Body = [System.IO.File]::ReadAllBytes($installerPath) }
    $server.Routes['/v0.1.7-retry/aslan-Windows-x86_64.zip'] = @{ Status = 302; Location = '/assets/v0.1.7.zip' }
    $server.Routes['/assets/v0.1.7.zip'] = @{ Status = 200; Body = $zipV7Bytes }
    $server.Routes['/v0.1.7-retry/SHA256SUMS'] = @{ Queue = $sumsV7Queue }

    # Stable routes for repeated tests.
    $server.Routes['/v0.1.7/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV7Bytes }
    $server.Routes['/v0.1.7/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV7Hash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/v0.1.7-alt/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV7AltBytes }
    $server.Routes['/v0.1.7-alt/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV7AltHash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/v0.1.8/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV8Bytes }
    $server.Routes['/v0.1.8/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV8Hash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/v0.1.9/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV9Bytes }
    $server.Routes['/v0.1.9/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV9Hash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/bad-hash/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV7Bytes }
    $server.Routes['/bad-hash/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("ffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/missing-sum/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipV7Bytes }
    $server.Routes['/missing-sum/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV7Hash  aslan-Linux-x86_64.tar.gz`n") }

    $server.Routes['/bad-redirect/aslan-Windows-x86_64.zip'] = @{ Status = 302; Location = 'http://example.com/aslan-Windows-x86_64.zip' }
    $server.Routes['/bad-redirect/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipV7Hash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/traversal/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipTraversalBytes }
    $server.Routes['/traversal/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipTraversalHash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/missing-license/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipMissingLicenseBytes }
    $server.Routes['/missing-license/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipMissingLicenseHash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/broken-exe/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipBrokenExeBytes }
    $server.Routes['/broken-exe/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipBrokenExeHash  aslan-Windows-x86_64.zip`n") }

    $server.Routes['/service-fail/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $zipServiceFailBytes }
    $server.Routes['/service-fail/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$zipServiceFailHash  aslan-Windows-x86_64.zip`n") }

    $mainInstallRoot = Join-Path $workRoot 'main-aslan'
    $null = [System.IO.Directory]::CreateDirectory($mainInstallRoot)
    $preExistingUserFile = Join-Path $mainInstallRoot 'existing-user-file.txt'
    [System.IO.File]::WriteAllText($preExistingUserFile, 'pre-existing user content', $utf8NoBom)
    $userPathBefore = [Environment]::GetEnvironmentVariable('Path', 'User')

    # Exercise the current public default separately from the fixed upgrade fixtures.
    Run-Test 'default-release' {
        $root = Join-Path $workRoot 'default-release'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = $null
            ASLAN_INSTALL_ROOT                = $root
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.8"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = Join-Path $workRoot 'svc-default.log'
        }
        Assert-Equal $res.ExitCode 0 "Default install should succeed`n$($res.Combined)"
        Assert-Match $res.Stdout 'Downloading Aslan v0\.1\.8 for Windows-x86_64' 'Default version is v0.1.8'
        Assert-Equal (Invoke-AslanVersion (Join-Path $root 'aslan.exe')) 'v0.1.8' 'Default binary runs'
    }

    Run-Test 'fresh-install-with-redirect-and-retry' {
        $svcLog = Join-Path $workRoot 'svc-fresh.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.7'
            ASLAN_INSTALL_ROOT                = $mainInstallRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7-retry"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $res.ExitCode 0 "Fresh install should succeed`n$($res.Combined)"
        Assert-Match $res.Stdout 'Downloading Aslan v0\.1\.7 for Windows-x86_64\.\.\.' 'Prints requested version in download banner'
        Assert-Match $res.Stdout 'Checking the download\.\.\.' 'Prints checksum banner'
        Assert-Match $res.Stdout 'aslan-Windows-x86_64\.zip: OK' 'Prints checksum OK'
        Assert-Match $res.Stdout 'Starting Aslan and enabling automatic startup at sign-in\.\.\.' 'Starts service install automatically'
        Assert-Match $res.Stdout 'Opened Aslan Control Panel at http://127\.0\.0\.1:4311\.' 'Surfaces service install control panel output'
        Assert-Match $res.Stdout 'service open' 'Prints reopen panel guidance'
        Assert-True ($res.Stdout -notmatch 'load the extension') 'Does not instruct loading unpacked extension'

        $svcCalls = Read-ServiceLogLines $svcLog
        Assert-Equal $svcCalls.Count 1 'Stub service install invoked exactly once'
        Assert-Equal $svcCalls[0] 'v0.1.7|service install' 'Stub invoked with service install'

        $exePath = Join-Path $mainInstallRoot 'aslan.exe'
        $extPath = Join-Path $mainInstallRoot 'extension'
        $licPath = Join-Path $mainInstallRoot 'LICENSE'
        $manifestPath = Join-Path $mainInstallRoot '.aslan-install-manifest.json'
        Assert-True ([System.IO.File]::Exists($exePath)) 'aslan.exe installed'
        Assert-True ([System.IO.File]::Exists($licPath)) 'LICENSE installed'
        Assert-True (-not [System.IO.Directory]::Exists($extPath)) 'CLI-only install does not create extension directory'
        Assert-True (-not (Test-IsReparsePoint $exePath)) 'aslan.exe is a regular file (no symlink)'
        Assert-Equal (Invoke-AslanVersion $exePath) 'v0.1.7' 'Installed aslan.exe runs and reports v0.1.7'
        Assert-Equal ([System.IO.File]::ReadAllText($preExistingUserFile)) 'pre-existing user content' 'Pre-existing user data preserved'

        $manifest = ([System.IO.File]::ReadAllText($manifestPath)) | ConvertFrom-Json
        Assert-Equal $manifest.version 'v0.1.7' 'Manifest records v0.1.7'
        Assert-Equal @($manifest.files.PSObject.Properties).Count 2 'CLI-only manifest tracks aslan.exe and LICENSE'

        $leftovers = @([System.IO.Directory]::GetDirectories($mainInstallRoot, '.install.*'))
        Assert-Equal $leftovers.Count 0 'No leftover .install.* staging directories'

        $userPathAfter = [Environment]::GetEnvironmentVariable('Path', 'User')
        Assert-Equal $userPathAfter $userPathBefore 'User PATH must not be modified'
    }

    Run-Test 'iex-one-liner-scope-isolation' {
        $iexRoot = Join-Path $workRoot 'iex-aslan'
        $iexSvcLog = Join-Path $workRoot 'svc-iex.log'
        $harnessPath = Join-Path $workRoot 'run-iex.ps1'
        $installUrl = "$($server.BaseUrl)/install.ps1"
        $harness = @"
`$ErrorActionPreference = 'Continue'
`$beforeVars = @(Get-Variable | ForEach-Object { `$_.Name })
irm '$installUrl' | iex
if (`$ErrorActionPreference -ne 'Continue') { throw 'ErrorActionPreference leaked' }
`$afterVars = @(Get-Variable | ForEach-Object { `$_.Name })
foreach (`$leaked in @('version', 'platform', 'asset', 'stageDir', 'root', 'baseUrl')) {
    if (`$afterVars -contains `$leaked -and `$beforeVars -notcontains `$leaked) {
        throw "Variable leaked into caller scope: `$leaked"
    }
}
# Verify errors inside iex throw without terminating the interactive shell process.
`$env:ASLAN_INSTALL_PLATFORM = 'Windows-arm64'
`$caught = `$false
try {
    irm '$installUrl' | iex
} catch {
    `$caught = `$true
}
if (-not `$caught) { throw 'Expected failing iex call to throw catchable error' }
Write-Host 'IEX_SHELL_SURVIVED'
"@
        [System.IO.File]::WriteAllText($harnessPath, $harness, $utf8NoBom)
        $res = Invoke-ChildProcess -FilePath $psExe -Arguments "-NoProfile -NonInteractive -ExecutionPolicy Bypass -File `"$harnessPath`"" -EnvOverrides @{
            ASLAN_INSTALL_ROOT                = $iexRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $iexSvcLog
        }
        Assert-Equal $res.ExitCode 0 "iex test harness should pass`n$($res.Combined)"
        Assert-Match $res.Stdout 'IEX_SHELL_SURVIVED' 'Caller shell survived failing iex without closing'
        Assert-Equal (Invoke-AslanVersion (Join-Path $iexRoot 'aslan.exe')) 'v0.1.7' 'iex install placed working aslan.exe'
        $iexCalls = Read-ServiceLogLines $iexSvcLog
        Assert-Equal $iexCalls.Count 1 'iex install ran stub service install once'
    }

    # Add user data inside install root to ensure reruns and upgrades never touch it.
    $userNotePath = Join-Path $mainInstallRoot 'user-notes.txt'
    $userDataDir = Join-Path $mainInstallRoot 'user-state'
    $userDataFile = Join-Path $userDataDir 'state.json'
    $null = [System.IO.Directory]::CreateDirectory($userDataDir)
    [System.IO.File]::WriteAllText($userNotePath, 'keep me safe', $utf8NoBom)
    [System.IO.File]::WriteAllText($userDataFile, '{"ok":true}', $utf8NoBom)

    Run-Test 'idempotent-rerun-preserves-user-data-even-while-running' {
        $svcLog = Join-Path $workRoot 'svc-idempotent.log'
        $runningProc = Start-Process -FilePath (Join-Path $mainInstallRoot 'aslan.exe') -ArgumentList '--hold', '20000' -WindowStyle Hidden -PassThru
        try {
            Start-Sleep -Milliseconds 300
            $res = Invoke-InstallerFile @{
                ASLAN_INSTALL_ROOT                = $mainInstallRoot
                ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
                ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
                ASLAN_TEST_SERVICE_LOG            = $svcLog
            }
            Assert-Equal $res.ExitCode 0 "Idempotent rerun while running should succeed`n$($res.Combined)"
            Assert-True (-not $runningProc.HasExited) 'Running aslan.exe was not killed during idempotent rerun'
            Assert-Equal ([System.IO.File]::ReadAllText($userNotePath)) 'keep me safe' 'User file preserved'
            Assert-Equal ([System.IO.File]::ReadAllText($userDataFile)) '{"ok":true}' 'User data folder preserved'
            $svcCalls = Read-ServiceLogLines $svcLog
            Assert-Equal $svcCalls.Count 1 'Idempotent rerun still invokes service install'
        } finally {
            if (-not $runningProc.HasExited) {
                try { $runningProc.Kill() } catch {}
                $null = $runningProc.WaitForExit(5000)
                Start-Sleep -Milliseconds 150
            }
            $runningProc.Dispose()
        }
    }

    Run-Test 'same-version-different-content-fails-closed' {
        $svcLog = Join-Path $workRoot 'svc-same-ver-diff.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $mainInstallRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7-alt"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-True ($res.ExitCode -ne 0) 'Same version with different content must fail closed'
        Assert-Match $res.Combined 'differs from the downloaded package' 'Explains content mismatch'
        Assert-Equal (Invoke-AslanVersion (Join-Path $mainInstallRoot 'aslan.exe')) 'v0.1.7' 'Existing v0.1.7 kept intact'
        Assert-Equal ([System.IO.File]::ReadAllText($userNotePath)) 'keep me safe' 'User data untouched'
        Assert-Equal (Read-ServiceLogLines $svcLog).Count 0 'service install not called on failed install'
    }

    Run-Test 'upgrade-while-running-fails-closed-without-corruption' {
        $svcLog = Join-Path $workRoot 'svc-upgrade-busy.log'
        $runningProc = Start-Process -FilePath (Join-Path $mainInstallRoot 'aslan.exe') -ArgumentList '--hold', '20000' -WindowStyle Hidden -PassThru
        try {
            Start-Sleep -Milliseconds 300
            $res = Invoke-InstallerFile @{
                ASLAN_INSTALL_VERSION             = 'v0.1.8'
                ASLAN_INSTALL_ROOT                = $mainInstallRoot
                ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.8"
                ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
                ASLAN_TEST_SERVICE_LOG            = $svcLog
            }
            Assert-True ($res.ExitCode -ne 0) 'Upgrade while aslan.exe is running must fail closed'
            Assert-Match $res.Combined 'currently in use|Stop Aslan' 'Explains to stop Aslan first'
            Assert-Equal (Invoke-AslanVersion (Join-Path $mainInstallRoot 'aslan.exe')) 'v0.1.7' 'v0.1.7 binary intact after blocked upgrade'
            Assert-Equal ([System.IO.File]::ReadAllText($userNotePath)) 'keep me safe' 'User data intact'
            $leftovers = @([System.IO.Directory]::GetDirectories($mainInstallRoot, '.install.*'))
            Assert-Equal $leftovers.Count 0 'No leftover .install.* staging dirs after blocked upgrade'
            Assert-Equal (Read-ServiceLogLines $svcLog).Count 0 'service install not called on blocked upgrade'
        } finally {
            if (-not $runningProc.HasExited) {
                try { $runningProc.Kill() } catch {}
                $null = $runningProc.WaitForExit(5000)
                Start-Sleep -Milliseconds 150
            }
            $runningProc.Dispose()
        }
    }

    Run-Test 'safe-upgrade-after-stopping' {
        $svcLog = Join-Path $workRoot 'svc-upgrade-v8.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.8'
            ASLAN_INSTALL_ROOT                = $mainInstallRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.8"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $res.ExitCode 0 "Upgrade to v0.1.8 should succeed`n$($res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $mainInstallRoot 'aslan.exe')) 'v0.1.8' 'Upgraded binary reports v0.1.8'
        Assert-Equal ([System.IO.File]::ReadAllText((Join-Path $mainInstallRoot 'LICENSE'))) "MIT License v0.1.8`n" 'LICENSE updated to v0.1.8'
        Assert-Equal ([System.IO.File]::ReadAllText($userNotePath)) 'keep me safe' 'User file survived upgrade'
        Assert-Equal ([System.IO.File]::ReadAllText($userDataFile)) '{"ok":true}' 'User directory survived upgrade'
        $svcCalls = Read-ServiceLogLines $svcLog
        Assert-Equal $svcCalls.Count 1 'Upgrade invoked stub service install once'
        Assert-Equal $svcCalls[0] 'v0.1.8|service install' 'Upgraded v0.1.8 binary ran service install'
    }

    Run-Test 'upgrade-from-v0.1.6-preserves-extension-and-managed-metadata' {
        $legacyRoot = Join-Path $workRoot 'legacy-v016'
        New-LegacyV016Install -RootDir $legacyRoot -ExeSourcePath $exeV6

        $manifestPath = Join-Path $legacyRoot '.aslan-install-manifest.json'
        $beforeManifest = ([System.IO.File]::ReadAllText($manifestPath)) | ConvertFrom-Json
        $extManifestHashBefore = [string]$beforeManifest.files.'extension/manifest.json'
        $extHelperHashBefore = [string]$beforeManifest.files.'extension/lib/v6.js'

        $svcLog = Join-Path $workRoot 'svc-legacy-upgrade.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.7'
            ASLAN_INSTALL_ROOT                = $legacyRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $res.ExitCode 0 "Upgrade from v0.1.6 to v0.1.7 should succeed`n$($res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $legacyRoot 'aslan.exe')) 'v0.1.7' 'Upgraded binary reports v0.1.7'
        Assert-Equal ([System.IO.File]::ReadAllText((Join-Path $legacyRoot 'LICENSE'))) "MIT License v0.1.7`n" 'LICENSE updated to v0.1.7'
        Assert-Equal ([System.IO.File]::ReadAllText((Join-Path (Join-Path $legacyRoot 'extension') 'manifest.json'))) '{"name":"Aslan","version":"0.1.6"}' 'Legacy extension/manifest.json preserved'
        Assert-Equal ([System.IO.File]::ReadAllText((Join-Path (Join-Path (Join-Path $legacyRoot 'extension') 'lib') 'v6.js'))) 'export const v = 6;' 'Legacy extension/lib/v6.js preserved'

        $afterManifest = ([System.IO.File]::ReadAllText($manifestPath)) | ConvertFrom-Json
        Assert-Equal $afterManifest.version 'v0.1.7' 'Manifest version updated to v0.1.7'
        Assert-Equal ([string]$afterManifest.files.'aslan.exe') (Get-Sha256Hex (Join-Path $legacyRoot 'aslan.exe')) 'Manifest aslan.exe hash updated'
        Assert-Equal ([string]$afterManifest.files.'LICENSE') (Get-Sha256Hex (Join-Path $legacyRoot 'LICENSE')) 'Manifest LICENSE hash updated'
        Assert-Equal ([string]$afterManifest.files.'extension/manifest.json') $extManifestHashBefore 'Managed metadata for extension/manifest.json preserved'
        Assert-Equal ([string]$afterManifest.files.'extension/lib/v6.js') $extHelperHashBefore 'Managed metadata for extension/lib/v6.js preserved'
        Assert-Equal @($afterManifest.directories).Count 1 'Managed extension directories preserved'
        Assert-Equal ([string]@($afterManifest.directories)[0]) 'extension/lib' 'Managed extension/lib directory preserved'

        $svcCalls = Read-ServiceLogLines $svcLog
        Assert-Equal $svcCalls.Count 1 'Upgrade from v0.1.6 invoked stub service install'
        Assert-Equal $svcCalls[0] 'v0.1.7|service install' 'Upgraded v0.1.7 ran service install'

        # Idempotent rerun after v0.1.6 -> v0.1.7 upgrade keeps preserved extension and metadata intact.
        $rerunRes = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.7'
            ASLAN_INSTALL_ROOT                = $legacyRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $rerunRes.ExitCode 0 "Idempotent rerun after v0.1.6 upgrade should succeed`n$($rerunRes.Combined)"

        # Subsequent upgrade v0.1.7 -> v0.1.8 keeps extension and managed metadata intact.
        $v8Res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.8'
            ASLAN_INSTALL_ROOT                = $legacyRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.8"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $v8Res.ExitCode 0 "Subsequent upgrade to v0.1.8 should succeed`n$($v8Res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $legacyRoot 'aslan.exe')) 'v0.1.8' 'Upgraded binary reports v0.1.8'
        $v8Manifest = ([System.IO.File]::ReadAllText($manifestPath)) | ConvertFrom-Json
        Assert-Equal ([string]$v8Manifest.files.'extension/manifest.json') $extManifestHashBefore 'Managed extension metadata survives subsequent upgrades'

        # Removing legacy extension folder later does not block future upgrades and prunes stale extension metadata.
        Remove-Item -LiteralPath (Join-Path $legacyRoot 'extension') -Recurse -Force
        $v9Res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.9'
            ASLAN_INSTALL_ROOT                = $legacyRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.9"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $v9Res.ExitCode 0 "Upgrade after manually deleting legacy extension should succeed`n$($v9Res.Combined)"
        $v9Manifest = ([System.IO.File]::ReadAllText($manifestPath)) | ConvertFrom-Json
        Assert-Equal @($v9Manifest.files.PSObject.Properties).Count 2 'Stale extension metadata pruned once extension folder is gone'
        Assert-True ($null -ne $v9Manifest.directories) 'Manifest directories field remains an array'
        Assert-Equal @($v9Manifest.directories).Count 0 'Stale extension directories pruned once extension folder is gone'
    }

    Run-Test 'upgrade-from-v0.1.6-preserves-edited-extension' {
        $editedRoot = Join-Path $workRoot 'legacy-v016-edited'
        New-LegacyV016Install -RootDir $editedRoot -ExeSourcePath $exeV6

        $extManifest = Join-Path (Join-Path $editedRoot 'extension') 'manifest.json'
        $untracked = Join-Path (Join-Path $editedRoot 'extension') 'my-custom.js'
        [System.IO.File]::WriteAllText($extManifest, '{"name":"ModifiedByUser"}', $utf8NoBom)
        [System.IO.File]::WriteAllText($untracked, '// user edit', $utf8NoBom)

        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_VERSION             = 'v0.1.7'
            ASLAN_INSTALL_ROOT                = $editedRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-Equal $res.ExitCode 0 "Upgrade to CLI-only v0.1.7 should preserve edited extension folder`n$($res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $editedRoot 'aslan.exe')) 'v0.1.7' 'CLI upgraded to v0.1.7'
        Assert-Equal ([System.IO.File]::ReadAllText($extManifest)) '{"name":"ModifiedByUser"}' 'User edit in extension preserved'
        Assert-Equal ([System.IO.File]::ReadAllText($untracked)) '// user edit' 'Untracked user file in extension preserved'
    }

    Run-Test 'modified-managed-file-fails-closed' {
        $svcLog = Join-Path $workRoot 'svc-modified-lic.log'
        $licPath = Join-Path $mainInstallRoot 'LICENSE'
        $origLic = [System.IO.File]::ReadAllText($licPath)
        [System.IO.File]::WriteAllText($licPath, 'ModifiedByUser', $utf8NoBom)
        try {
            $res = Invoke-InstallerFile @{
                ASLAN_INSTALL_VERSION             = 'v0.1.9'
                ASLAN_INSTALL_ROOT                = $mainInstallRoot
                ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.9"
                ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
                ASLAN_TEST_SERVICE_LOG            = $svcLog
            }
            Assert-True ($res.ExitCode -ne 0) 'Upgrade must fail closed on modified managed CLI file'
            Assert-Match $res.Combined 'local changes' 'Mentions local changes'
            Assert-Equal ([System.IO.File]::ReadAllText($licPath)) 'ModifiedByUser' 'User edit preserved'
            Assert-Equal (Read-ServiceLogLines $svcLog).Count 0 'service install not called on failed upgrade'
        } finally {
            [System.IO.File]::WriteAllText($licPath, $origLic, $utf8NoBom)
        }
    }

    Run-Test 'unmanaged-existing-extension-preserved-on-fresh-install' {
        $unmanagedRoot = Join-Path $workRoot 'unmanaged-ext'
        $extDir = Join-Path $unmanagedRoot 'extension'
        $null = [System.IO.Directory]::CreateDirectory($extDir)
        $customFile = Join-Path $extDir 'custom.txt'
        [System.IO.File]::WriteAllText($customFile, 'user extension', $utf8NoBom)

        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $unmanagedRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-Equal $res.ExitCode 0 "Pre-existing unmanaged extension directory should be preserved on CLI-only install`n$($res.Combined)"
        Assert-Equal ([System.IO.File]::ReadAllText($customFile)) 'user extension' 'Unmanaged extension untouched'
        Assert-Equal (Invoke-AslanVersion (Join-Path $unmanagedRoot 'aslan.exe')) 'v0.1.7' 'aslan.exe installed alongside preserved extension'
    }

    Run-Test 'unmanaged-existing-exe-fails-closed' {
        $unmanagedRoot = Join-Path $workRoot 'unmanaged-exe'
        $null = [System.IO.Directory]::CreateDirectory($unmanagedRoot)
        $customExe = Join-Path $unmanagedRoot 'aslan.exe'
        [System.IO.File]::WriteAllText($customExe, 'not-from-installer', $utf8NoBom)

        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $unmanagedRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Pre-existing unmanaged aslan.exe must fail closed'
        Assert-Match $res.Combined 'left unchanged' 'Clear refusal message'
        Assert-Equal ([System.IO.File]::ReadAllText($customExe)) 'not-from-installer' 'Unmanaged aslan.exe untouched'
    }

    Run-Test 'service-install-unavailable-fails-with-clear-guidance' {
        $failRoot = Join-Path $workRoot 'service-fail-root'
        $svcLog = Join-Path $workRoot 'svc-fail.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $failRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/service-fail"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-True ($res.ExitCode -ne 0) 'Failed service install must exit non-zero'
        # PowerShell 7 wraps long exception messages with colored line gutters.
        $message = $res.Stderr -replace '\x1b\[[0-9;]*m', '' -replace '[\s|]+', ' '
        Assert-Match $message 'was installed at .*aslan\.exe, but automatic startup could not be enabled' 'Explains install succeeded but startup failed'
        Assert-Match $message 'Startup folder unavailable' 'Includes service install error details'
        Assert-Match $message 'Windows Startup|Startup folder' 'Explains Windows Startup requirement'
        Assert-Match $message '--web' 'Provides foreground --web fallback guidance'
        Assert-Match $message 'service install' 'Provides retry service install guidance'
        Assert-True ([System.IO.File]::Exists((Join-Path $failRoot 'aslan.exe'))) 'Installed aslan.exe kept on disk'
        Assert-True ([System.IO.File]::Exists((Join-Path $failRoot '.aslan-install-manifest.json'))) 'Managed manifest kept on disk'
        $leftovers = @([System.IO.Directory]::GetDirectories($failRoot, '.install.*'))
        Assert-Equal $leftovers.Count 0 'No leftover .install.* staging dirs after service install failure'
        $svcCalls = Read-ServiceLogLines $svcLog
        Assert-Equal $svcCalls.Count 1 'Failing stub service install was invoked once'
    }

    Run-Test 'sha256-mismatch-fails-closed' {
        $badRoot = Join-Path $workRoot 'bad-hash-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/bad-hash"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'SHA-256 mismatch must fail closed'
        Assert-Match $res.Combined 'SHA-256 mismatch' 'Reports checksum mismatch'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Fresh empty root cleaned up on failure'
    }

    Run-Test 'missing-sha256-entry-fails-closed' {
        $badRoot = Join-Path $workRoot 'missing-sum-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/missing-sum"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Missing SHA256SUMS entry must fail closed'
        Assert-Match $res.Combined 'not found in SHA256SUMS' 'Reports missing checksum entry'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing left behind'
    }

    Run-Test 'non-https-url-fails-closed' {
        $badRoot = Join-Path $workRoot 'non-https-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT     = $badRoot
            ASLAN_INSTALL_BASE_URL = "$($server.BaseUrl)/v0.1.7"
        }
        Assert-True ($res.ExitCode -ne 0) 'Non-HTTPS URL without loopback opt-in must fail closed'
        Assert-Match $res.Combined 'Refusing non-HTTPS' 'Refuses non-HTTPS URL'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing created before URL validation'
    }

    Run-Test 'redirect-to-non-https-external-fails-closed' {
        $badRoot = Join-Path $workRoot 'bad-redirect-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/bad-redirect"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Redirect to non-HTTPS external host must fail closed'
        Assert-Match $res.Combined 'Refusing non-HTTPS' 'Refuses redirect to external HTTP'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing left behind'
    }

    Run-Test 'zip-slip-traversal-fails-closed' {
        $badRoot = Join-Path $workRoot 'traversal-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/traversal"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Zip-slip path traversal must fail closed'
        Assert-Match $res.Combined 'unsafe path traversal' 'Reports traversal rejection'
        Assert-True (-not [System.IO.File]::Exists((Join-Path $workRoot 'escaped.txt'))) 'Traversal file was never written'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing left behind'
    }

    Run-Test 'missing-archive-entries-fails-closed' {
        $badRoot = Join-Path $workRoot 'missing-license-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/missing-license"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Archive missing LICENSE must fail closed'
        Assert-Match $res.Combined 'missing LICENSE' 'Reports missing LICENSE'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing left behind'
    }

    Run-Test 'broken-binary-healthcheck-fails-closed' {
        $badRoot = Join-Path $workRoot 'broken-exe-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/broken-exe"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Binary failing --help must fail closed'
        Assert-Match $res.Combined 'failed health check' 'Reports health check failure'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing installed when health check fails'
    }

    Run-Test 'unsupported-platform-fails-closed' {
        $badRoot = Join-Path $workRoot 'arm64-root'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $badRoot
            ASLAN_INSTALL_PLATFORM            = 'Windows-arm64'
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
        }
        Assert-True ($res.ExitCode -ne 0) 'Unsupported platform must fail closed'
        Assert-Match $res.Combined 'Aslan has no binary for Windows-arm64' 'Reports unsupported platform'
        Assert-True (-not [System.IO.Directory]::Exists($badRoot)) 'Nothing created for unsupported platform'
    }

    Run-Test 'install-root-with-spaces' {
        $spacedRoot = Join-Path (Join-Path $workRoot 'Jane Doe') 'Aslan'
        $svcLog = Join-Path $workRoot 'svc-spaced.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $spacedRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/v0.1.7"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $res.ExitCode 0 "Install into path with spaces should succeed`n$($res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $spacedRoot 'aslan.exe')) 'v0.1.7' 'Installed exe works in path with spaces'
        Assert-Match $res.Stdout "& '.*Jane Doe\\Aslan\\aslan\.exe' service open" 'Quotes custom path with spaces in guidance'
        Assert-Equal (Read-ServiceLogLines $svcLog).Count 1 'Stub service install ran in path with spaces'
    }

    Run-Test 'compress-archive-packaging-compatibility' {
        $pkgBundle = Join-Path $fixtureDir 'compress-bundle'
        $null = [System.IO.Directory]::CreateDirectory($pkgBundle)
        [System.IO.File]::Copy($exeV7, (Join-Path $pkgBundle 'aslan.exe'), $true)
        [System.IO.File]::WriteAllText((Join-Path $pkgBundle 'LICENSE'), "MIT License`n", $utf8NoBom)

        $caZip = Join-Path $fixtureDir 'compress-archive.zip'
        if ([System.IO.File]::Exists($caZip)) { [System.IO.File]::Delete($caZip) }
        Compress-Archive -Path (Join-Path $pkgBundle 'aslan.exe'), (Join-Path $pkgBundle 'LICENSE') -DestinationPath $caZip
        $caBytes = [System.IO.File]::ReadAllBytes($caZip)
        $caHash = Get-Sha256Hex $caZip

        $server.Routes['/ca/aslan-Windows-x86_64.zip'] = @{ Status = 200; Body = $caBytes }
        $server.Routes['/ca/SHA256SUMS'] = @{ Status = 200; Body = $utf8NoBom.GetBytes("$caHash  aslan-Windows-x86_64.zip`n") }

        $caRoot = Join-Path $workRoot 'compress-archive-root'
        $svcLog = Join-Path $workRoot 'svc-ca.log'
        $res = Invoke-InstallerFile @{
            ASLAN_INSTALL_ROOT                = $caRoot
            ASLAN_INSTALL_BASE_URL            = "$($server.BaseUrl)/ca"
            ASLAN_INSTALL_ALLOW_LOOPBACK_HTTP = '1'
            ASLAN_TEST_SERVICE_LOG            = $svcLog
        }
        Assert-Equal $res.ExitCode 0 "Install from Compress-Archive zip should succeed`n$($res.Combined)"
        Assert-Equal (Invoke-AslanVersion (Join-Path $caRoot 'aslan.exe')) 'v0.1.7' 'Installed exe works'
        Assert-True ([System.IO.File]::Exists((Join-Path $caRoot 'LICENSE'))) 'LICENSE extracted'
        Assert-True (-not [System.IO.Directory]::Exists((Join-Path $caRoot 'extension'))) 'No extension folder extracted'
        Assert-Equal (Read-ServiceLogLines $svcLog).Count 1 'Stub service install ran after Compress-Archive install'
    }

    if ($null -ne $realStartupScript) {
        $realStartupExistedAfter = [System.IO.File]::Exists($realStartupScript)
        Assert-Equal $realStartupExistedAfter $realStartupExistedBefore 'Tests must never create or remove real user Startup service registration'
        if ($realStartupExistedBefore) {
            Assert-Equal (Get-Sha256Hex $realStartupScript) $realStartupHashBefore 'Tests must never modify existing user Startup service registration'
        }
    }

    $edition = if ($PSVersionTable.ContainsKey('PSEdition')) { $PSVersionTable.PSEdition } else { 'Desktop' }
    Write-Host "ALL $passed TESTS PASSED ($edition $($PSVersionTable.PSVersion))"
} finally {
    Stop-LoopbackServer $server
    if ([System.IO.Directory]::Exists($workRoot)) {
        try { Remove-Item -LiteralPath $workRoot -Recurse -Force } catch {}
    }
}
