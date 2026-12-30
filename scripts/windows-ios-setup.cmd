@echo off
setlocal DisableDelayedExpansion
chcp 65001 >nul 2>&1
set "_LS_SCRIPT=%~f0"
set "_LS_ARGC=0"
:collect_args
if "%~1"=="" goto args_done
set "_LS_ARG_%_LS_ARGC%=%~1"
set /a _LS_ARGC+=1
shift
goto collect_args
:args_done
where powershell.exe >nul 2>&1
if errorlevel 1 (
    echo [ERROR] powershell.exe was not found on this machine.
    echo Please run this script on Windows 10/11 with Windows PowerShell 5.1+.
    pause
    endlocal & exit /b 1
)
powershell.exe -NoLogo -NoProfile -ExecutionPolicy Bypass -Command "$m='###_'+'LOGCAT_STUDIO_PS_BEGIN'+'###';$raw=[System.IO.File]::ReadAllText($env:_LS_SCRIPT,[System.Text.Encoding]::UTF8);$idx=$raw.IndexOf($m);if($idx -lt 0){Write-Host '[ERROR] Embedded script marker not found.' -ForegroundColor Red;exit 2};$code=$raw.Substring($idx+$m.Length);$argList=@();$n=0;[void][int]::TryParse($env:_LS_ARGC,[ref]$n);for($i=0;$i -lt $n;$i++){$k='_LS_ARG_'+$i;$v=[Environment]::GetEnvironmentVariable($k);if($null -ne $v){$argList+=$v;[Environment]::SetEnvironmentVariable($k,$null)}};try{& ([ScriptBlock]::Create($code)) $argList;if($LASTEXITCODE -is [int]){exit $LASTEXITCODE}else{exit 0}}catch{Write-Error $_;exit 1}"
set "_LS_EXIT=%errorlevel%"
endlocal & exit /b %_LS_EXIT%
###_LOGCAT_STUDIO_PS_BEGIN###
# ==============================================================================
# Logcat Studio - Windows 免管理员 iOS 一键安装与环境体检脚本 (v2)
# 文件名: logcat-studio-windows-ios-setup.cmd (UTF-8 无 BOM, CRLF)
# 说明:
#   - 100% 明文可读，无 Base64 混淆，全程 0 UAC 提权，不修改系统执行策略。
#   - 兼容 Windows 10/11 内置 Windows PowerShell 5.1 与 PowerShell 7+。
#   - 直接双击即可打开交互菜单；也支持命令行参数:
#       -CheckOnly      仅执行 7 项环境体检
#       -InstallBasic   基础安装（Apple Devices + 27015 端口与 USBDevice 通信驱动检查）
#       -InstallAll     完整安装（基础安装 + 用户级 Python 3.12 + 隔离 venv + pymobiledevice3 + 挂载 DDI）
#       -MountDdi       仅执行 DDI 自动挂载
#       -RevealDevMode  检查/显示 iPhone「开发者模式」开关，等待重启后自动挂载 DDI
#       -Proxy <url>    显式指定 HTTP/HTTPS 代理（如 http://127.0.0.1:7890）
#       -NoPause        运行结束后及交互节点不等待按键（便于自动化调用）
#       -Help           显示帮助信息
# ==============================================================================

param(
    [string[]]$CliArgs = @()
)

Set-StrictMode -Version Latest
$ErrorActionPreference = "Stop"

try {
    [Console]::InputEncoding = [System.Text.Encoding]::UTF8
    [Console]::OutputEncoding = [System.Text.Encoding]::UTF8
    $OutputEncoding = [System.Text.Encoding]::UTF8
} catch {
}

try {
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
} catch {
}

# 常量与路径（与 Logcat Studio Rust 后端 src-tauri/src/host/windows.rs 及 host/mod.rs 保持一致）
$AppleDevicesStoreId = "9NP83LWLPZ9K"
$AppleDevicesStoreUri = "ms-windows-store://pdp/?ProductId=$AppleDevicesStoreId"
$AppleDevicesPkgName = "AppleInc.AppleDevices"
$PythonVersion = "3.12.9"
$PythonAmd64Url = "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-amd64.exe"
$PythonArm64Url = "https://www.python.org/ftp/python/$PythonVersion/python-$PythonVersion-arm64.exe"
$PythonAmd64Sha256 = "2A52993092A19CFDFFE126E2EEAC46A4265E25705614546604AD44988E040C0F"

$LocalAppDataDir = [Environment]::GetEnvironmentVariable("LOCALAPPDATA")
$UserProfileDir = [Environment]::GetEnvironmentVariable("USERPROFILE")
if ([string]::IsNullOrWhiteSpace($UserProfileDir)) { $UserProfileDir = [Environment]::GetFolderPath("UserProfile") }
if ([string]::IsNullOrWhiteSpace($LocalAppDataDir)) { $LocalAppDataDir = Join-Path $UserProfileDir "AppData\Local" }
$ProgramFilesDir = [Environment]::GetFolderPath("ProgramFiles")
$ProgramFilesX86Dir = [Environment]::GetFolderPath("ProgramFilesX86")
$StudioLocalRoot = Join-Path $LocalAppDataDir "LogcatStudio"
$StudioDdiDir = Join-Path $StudioLocalRoot "ios-ddi"
$StudioVenvDir = Join-Path $StudioLocalRoot "ios-tools\venv"
$VenvPythonExe = Join-Path $StudioVenvDir "Scripts\python.exe"

$EnvCustomDdiDir = [Environment]::GetEnvironmentVariable("LOGCAT_STUDIO_IOS_DDI_DIR")
$DdiSearchRoots = @(
    $(if (-not [string]::IsNullOrWhiteSpace($EnvCustomDdiDir)) { $EnvCustomDdiDir } else { $null }),
    (Join-Path $LocalAppDataDir "LogcatStudio\ios-ddi"),
    (Join-Path $LocalAppDataDir "pymobiledevice3\DeveloperDiskImages"),
    (Join-Path $LocalAppDataDir "pymobiledevice3"),
    (Join-Path $UserProfileDir ".pymobiledevice3\DeveloperDiskImages"),
    (Join-Path $UserProfileDir ".pymobiledevice3"),
    (Join-Path $UserProfileDir ".logcat-studio\ios-ddi")
) | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique

# 解析命令行参数
$OptCheckOnly = $false
$OptInstallBasic = $false
$OptInstallAll = $false
$OptMountDdi = $false
$OptRevealDevMode = $false
$OptNoPause = $false
$OptHelp = $false
$OptProxy = ""

for ($i = 0; $i -lt $CliArgs.Count; $i++) {
    $a = [string]$CliArgs[$i]
    switch -Regex ($a.ToLowerInvariant()) {
        '^(-checkonly|--check-only|-check)$' { $OptCheckOnly = $true }
        '^(-installbasic|--install-basic|-basic)$' { $OptInstallBasic = $true }
        '^(-installall|--install-all|-all)$' { $OptInstallAll = $true }
        '^(-mountddi|--mount-ddi|-mount)$' { $OptMountDdi = $true }
        '^(-revealdevmode|--reveal-dev-mode|-reveal)$' { $OptRevealDevMode = $true }
        '^(-nopause|--no-pause)$' { $OptNoPause = $true }
        '^(-help|--help|-h|/\?)$' { $OptHelp = $true }
        '^(-proxy|--proxy)$' {
            if (($i + 1) -lt $CliArgs.Count) {
                $i++
                $OptProxy = [string]$CliArgs[$i]
            }
        }
        default {
            if ($a -like "-Proxy:*" -or $a -like "--proxy=*") {
                $OptProxy = ($a -split '[:=]', 2)[1]
            }
        }
    }
}

$HasCliMode = $OptCheckOnly -or $OptInstallBasic -or $OptInstallAll -or $OptMountDdi -or $OptRevealDevMode -or $OptHelp

# ------------------------------------------------------------------------------
# 输出辅助函数
# ------------------------------------------------------------------------------
function Write-Banner {
    Write-Host ""
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host "  Logcat Studio - Windows 免管理员 iOS 一键安装与环境体检 (v2)" -ForegroundColor Cyan
    Write-Host "==================================================================" -ForegroundColor Cyan
    Write-Host "  全程无需管理员权限 (0 UAC) | 不修改系统执行策略 | 幂等可重跑" -ForegroundColor DarkGray
    Write-Host ""
}

function Write-Step([string]$Msg) {
    Write-Host ""
    Write-Host ">>> $Msg" -ForegroundColor Cyan
}

function Write-Status([string]$Level, [string]$Title, [string]$Detail, [string]$Advice) {
    $color = "Gray"
    if ($Level -eq "PASS") { $color = "Green" }
    elseif ($Level -eq "WARN") { $color = "Yellow" }
    elseif ($Level -eq "FAIL") { $color = "Red" }

    Write-Host ("  [{0}] {1}" -f $Level, $Title) -ForegroundColor $color
    if (-not [string]::IsNullOrWhiteSpace($Detail)) {
        Write-Host "         详情: $Detail" -ForegroundColor Gray
    }
    if (-not [string]::IsNullOrWhiteSpace($Advice)) {
        Write-Host "         建议: $Advice" -ForegroundColor DarkYellow
    }
}

function Show-Help {
    Write-Banner
    Write-Host "用法:"
    Write-Host "  双击直接运行 -> 打开交互菜单"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -CheckOnly"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -InstallBasic"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -InstallAll"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -MountDdi"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -RevealDevMode"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -Proxy http://127.0.0.1:7890 -MountDdi"
    Write-Host "  logcat-studio-windows-ios-setup.cmd -CheckOnly -NoPause"
    Write-Host ""
}

function Refresh-ProcessPath {
    $machinePath = [Environment]::GetEnvironmentVariable("Path", "Machine")
    $userPath = [Environment]::GetEnvironmentVariable("Path", "User")
    $parts = @()
    if ($machinePath) { $parts += $machinePath }
    if ($userPath) { $parts += $userPath }
    if ($parts.Count -gt 0) {
        $env:Path = ($parts -join ";")
    }
}

function Pause-IfNeeded {
    if (-not $OptNoPause) {
        Write-Host ""
        [void](Read-Host "按回车键继续 / 退出")
    }
}

function Invoke-NativeCommand([string]$FilePath, [string[]]$Arguments) {
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        & $FilePath @Arguments
        return $LASTEXITCODE
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

# ------------------------------------------------------------------------------
# 代理只读探测、PAC 感知与进程级注入（含 NO_PROXY 回环保护）
# ------------------------------------------------------------------------------
$script:DetectedPacUrl = ""

function Normalize-ProxyUrl([string]$Raw) {
    $trimmed = $Raw.Trim()
    if ([string]::IsNullOrWhiteSpace($trimmed)) { return "" }
    if ($trimmed -match '^[a-zA-Z][a-zA-Z0-9+\-.]*://') {
        return $trimmed
    }
    return "http://$trimmed"
}

function Format-RedactedProxyUrl([string]$Raw) {
    if ([string]::IsNullOrWhiteSpace($Raw)) { return "" }
    try {
        $uri = [Uri]$Raw
        if (-not [string]::IsNullOrEmpty($uri.UserInfo)) {
            $portPart = if ($uri.IsDefaultPort) { "" } else { ":$($uri.Port)" }
            return "$($uri.Scheme)://***@$($uri.Host)$portPart"
        }
    } catch {
        return ($Raw -replace '://[^/@\s]+@', '://***@')
    }
    return $Raw
}

function Get-DetectedProxy {
    if (-not [string]::IsNullOrWhiteSpace($OptProxy)) {
        return [pscustomobject]@{ Url = (Normalize-ProxyUrl $OptProxy); Source = "命令行 -Proxy" }
    }
    $envHttpsProxy = [Environment]::GetEnvironmentVariable("HTTPS_PROXY")
    if (-not [string]::IsNullOrWhiteSpace($envHttpsProxy)) {
        return [pscustomobject]@{ Url = (Normalize-ProxyUrl $envHttpsProxy); Source = "环境变量 HTTPS_PROXY" }
    }
    $envHttpProxy = [Environment]::GetEnvironmentVariable("HTTP_PROXY")
    if (-not [string]::IsNullOrWhiteSpace($envHttpProxy)) {
        return [pscustomobject]@{ Url = (Normalize-ProxyUrl $envHttpProxy); Source = "环境变量 HTTP_PROXY" }
    }
    try {
        $regPath = "HKCU:\Software\Microsoft\Windows\CurrentVersion\Internet Settings"
        if (Test-Path $regPath) {
            $inet = Get-ItemProperty -Path $regPath -ErrorAction SilentlyContinue
            if ($inet) {
                $pEnable = if ($inet.PSObject.Properties['ProxyEnable']) { [int]$inet.ProxyEnable } else { 0 }
                $pServer = if ($inet.PSObject.Properties['ProxyServer']) { [string]$inet.ProxyServer } else { "" }
                $pacUrl = if ($inet.PSObject.Properties['AutoConfigURL']) { [string]$inet.AutoConfigURL } else { "" }

                if (($pEnable -eq 1) -and (-not [string]::IsNullOrWhiteSpace($pServer))) {
                    $picked = ""
                    if ($pServer -match '=') {
                        foreach ($seg in ($pServer -split ';')) {
                            $kv = $seg -split '=', 2
                            if ($kv.Count -eq 2) {
                                $k = $kv[0].Trim().ToLowerInvariant()
                                $v = $kv[1].Trim()
                                if ($k -eq "https" -and $v) { $picked = $v; break }
                                if ($k -eq "http" -and $v -and -not $picked) { $picked = $v }
                            }
                        }
                    } else {
                        $picked = $pServer.Trim()
                    }
                    if ($picked) {
                        return [pscustomobject]@{ Url = (Normalize-ProxyUrl $picked); Source = "Windows 系统代理 (WinINET)" }
                    }
                } elseif (-not [string]::IsNullOrWhiteSpace($pacUrl)) {
                    $script:DetectedPacUrl = $pacUrl.Trim()
                }
            }
        }
    } catch {
    }
    return $null
}

$script:ActiveProxy = Get-DetectedProxy
if ($script:ActiveProxy -and $script:ActiveProxy.Url) {
    $env:HTTP_PROXY = $script:ActiveProxy.Url
    $env:HTTPS_PROXY = $script:ActiveProxy.Url
    $env:http_proxy = $script:ActiveProxy.Url
    $env:https_proxy = $script:ActiveProxy.Url

    # 防止本地回环地址（如 127.0.0.1:27015）被误走代理
    $existingNoProxy = [Environment]::GetEnvironmentVariable("NO_PROXY")
    $loopbackEntries = @("localhost", "127.0.0.1", "::1")
    $mergedNoProxy = @()
    if (-not [string]::IsNullOrWhiteSpace($existingNoProxy)) {
        $mergedNoProxy += ($existingNoProxy -split ',' | ForEach-Object { $_.Trim() } | Where-Object { $_ })
    }
    foreach ($entry in $loopbackEntries) {
        if ($mergedNoProxy -notcontains $entry) {
            $mergedNoProxy += $entry
        }
    }
    $noProxyValue = ($mergedNoProxy -join ",")
    $env:NO_PROXY = $noProxyValue
    $env:no_proxy = $noProxyValue
}

# ------------------------------------------------------------------------------
# 系统探测辅助函数
# ------------------------------------------------------------------------------
function Get-WingetPath {
    $cmd = Get-Command winget.exe -ErrorAction SilentlyContinue
    if ($cmd -and $cmd.Source -and (Test-Path $cmd.Source)) {
        return $cmd.Source
    }
    $fallback = Join-Path $LocalAppDataDir "Microsoft\WindowsApps\winget.exe"
    if (Test-Path $fallback) {
        return $fallback
    }
    return $null
}

function Get-AppleDevicesPackage {
    try {
        $pkg = Get-AppxPackage -Name $AppleDevicesPkgName -ErrorAction SilentlyContinue | Select-Object -First 1
        return $pkg
    } catch {
        return $null
    }
}

function Test-LegacyITunesInstalled {
    $found = $false
    $details = @()
    try {
        $svc = Get-Service -Name "Apple Mobile Device Service" -ErrorAction SilentlyContinue
        if ($svc) {
            $found = $true
            $details += "服务 AMDS ($($svc.Status))"
        }
    } catch {
    }
    $itunesPaths = @()
    if (-not [string]::IsNullOrWhiteSpace($ProgramFilesDir)) {
        $itunesPaths += (Join-Path $ProgramFilesDir "iTunes\iTunes.exe")
    }
    if (-not [string]::IsNullOrWhiteSpace($ProgramFilesX86Dir)) {
        $itunesPaths += (Join-Path $ProgramFilesX86Dir "iTunes\iTunes.exe")
    }
    foreach ($p in $itunesPaths) {
        if ($p -and (Test-Path $p)) {
            $found = $true
            $details += "桌面版 iTunes ($p)"
            break
        }
    }
    try {
        $storeItunes = Get-AppxPackage -Name "AppleInc.iTunes" -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($storeItunes) {
            $found = $true
            $details += "商店版 iTunes ($($storeItunes.Version))"
        }
    } catch {
    }
    return [pscustomobject]@{ Found = $found; Details = ($details -join ", ") }
}

function Test-TcpPort([string]$HostName, [int]$Port, [int]$TimeoutMs = 1500) {
    $client = $null
    $ar = $null
    try {
        $client = New-Object System.Net.Sockets.TcpClient
        $ar = $client.BeginConnect($HostName, $Port, $null, $null)
        $connected = $ar.AsyncWaitHandle.WaitOne($TimeoutMs, $false)
        if ($connected -and $client.Connected) {
            $client.EndConnect($ar)
            return $true
        }
        return $false
    } catch {
        return $false
    } finally {
        if ($ar -and $ar.AsyncWaitHandle) {
            try { $ar.AsyncWaitHandle.Close() } catch {}
        }
        if ($client) {
            try { $client.Close() } catch {}
        }
    }
}

function Get-AppleUsbDevices {
    $items = @()
    try {
        if (Get-Command Get-PnpDevice -ErrorAction SilentlyContinue) {
            $devs = @(Get-PnpDevice -PresentOnly -ErrorAction SilentlyContinue | Where-Object {
                $_.InstanceId -match 'VID_05AC'
            })
            foreach ($d in $devs) {
                $items += [pscustomobject]@{
                    Name   = [string]$d.FriendlyName
                    Status = [string]$d.Status
                    Class  = [string]$d.Class
                }
            }
            return ,$items
        }
    } catch {
    }
    try {
        $wmi = @(Get-CimInstance -ClassName Win32_PnPEntity -ErrorAction SilentlyContinue | Where-Object {
            $_.DeviceID -match 'VID_05AC'
        })
        foreach ($d in $wmi) {
            $items += [pscustomobject]@{
                Name   = [string]$d.Name
                Status = [string]$d.Status
                Class  = [string]$d.PNPClass
            }
        }
    } catch {
    }
    return ,$items
}

function Find-DdiFiles {
    $hits = @()
    foreach ($root in $DdiSearchRoots) {
        if ([string]::IsNullOrWhiteSpace($root) -or -not (Test-Path $root -PathType Container)) { continue }
        # 受限深度扫描（最多 6 层，与 Rust 后端一致），避免误挂大目录时卡顿
        $stack = New-Object System.Collections.Stack
        $stack.Push(@{ Path = $root; Depth = 0 })
        $visited = 0
        while ($stack.Count -gt 0 -and $visited -lt 600) {
            $cur = $stack.Pop()
            $visited++
            $p = $cur.Path
            $depth = $cur.Depth
            $manifest = Join-Path $p "BuildManifest.plist"
            $legacy = Join-Path $p "DeveloperDiskImage.dmg"
            if (Test-Path $manifest -PathType Leaf) {
                $hits += $manifest
            } elseif (Test-Path $legacy -PathType Leaf) {
                $hits += $legacy
            }
            if ($depth -lt 6) {
                try {
                    $subDirs = @(Get-ChildItem -Path $p -Directory -ErrorAction SilentlyContinue | Where-Object {
                        -not ($_.Attributes -band [System.IO.FileAttributes]::ReparsePoint)
                    })
                    foreach ($sd in $subDirs) {
                        $stack.Push(@{ Path = $sd.FullName; Depth = ($depth + 1) })
                    }
                } catch {
                }
            }
        }
    }
    $uniqueHits = @($hits | Where-Object { -not [string]::IsNullOrWhiteSpace($_) } | Select-Object -Unique)
    return ,$uniqueHits
}

function Test-RealPythonCandidate([string]$ExePath) {
    if ([string]::IsNullOrWhiteSpace($ExePath)) { return $null }
    if (-not (Test-Path $ExePath -PathType Leaf)) { return $null }
    # 严格跳过 Microsoft Store 的 WindowsApps 假别名占位符
    if ($ExePath -match '\\Microsoft\\WindowsApps\\') { return $null }
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $verOut = & $ExePath -c "import sys; print('{}.{}.{}'.format(*sys.version_info[:3]))" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $verOut) { return $null }
        $verText = ([string](@($verOut) | Select-Object -Last 1)).Trim()
        if ($verText -match '^(\d+)\.(\d+)\.') {
            $maj = [int]$matches[1]
            $min = [int]$matches[2]
            if ($maj -eq 3 -and $min -ge 10 -and $min -le 13) {
                return [pscustomobject]@{ Exe = $ExePath; Version = $verText; Minor = $min }
            }
        }
    } catch {
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return $null
}

function Find-UsablePython {
    $candidates = @()
    # 优先推荐 3.12 用户级目录
    foreach ($verTag in @("Python312", "Python312-arm64", "Python311", "Python311-arm64", "Python313", "Python313-arm64", "Python310", "Python310-arm64")) {
        $candidates += (Join-Path $LocalAppDataDir "Programs\Python\$verTag\python.exe")
        if (-not [string]::IsNullOrWhiteSpace($ProgramFilesDir)) {
            $candidates += (Join-Path $ProgramFilesDir "$verTag\python.exe")
        }
    }
    # 尝试 py 启动器
    $pyLauncher = Get-Command py.exe -ErrorAction SilentlyContinue
    if ($pyLauncher -and $pyLauncher.Source) {
        foreach ($sel in @("-3.12", "-3.11", "-3.13", "-3.10")) {
            $prevEap = $ErrorActionPreference
            try {
                $ErrorActionPreference = "Continue"
                $resolved = & $pyLauncher.Source $sel -c "import sys; print(sys.executable)" 2>$null
                if ($LASTEXITCODE -eq 0 -and $resolved) {
                    $candidates += ([string](@($resolved) | Select-Object -Last 1)).Trim()
                }
            } catch {
            } finally {
                $ErrorActionPreference = $prevEap
            }
        }
    }
    # 检查 PATH 中的 python.exe
    try {
        $cmds = @(Get-Command python.exe -All -ErrorAction SilentlyContinue)
        foreach ($c in $cmds) {
            if ($c.Source) { $candidates += $c.Source }
        }
    } catch {
    }

    $seen = @{}
    foreach ($path in $candidates) {
        if ([string]::IsNullOrWhiteSpace($path)) { continue }
        $key = $path.ToLowerInvariant()
        if ($seen.ContainsKey($key)) { continue }
        $seen[$key] = $true
        $ok = Test-RealPythonCandidate $path
        if ($ok) { return $ok }
    }
    return $null
}

function Get-VenvPymobiledevice3Version {
    if (-not (Test-Path $VenvPythonExe -PathType Leaf)) { return $null }
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $ver = & $VenvPythonExe -c "import importlib.metadata as m; print(m.version('pymobiledevice3'))" 2>$null
        if ($LASTEXITCODE -eq 0 -and $ver) {
            return ([string](@($ver) | Select-Object -Last 1)).Trim()
        }
    } catch {
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return $null
}

function Get-UsbIosUdids {
    if (-not (Test-Path $VenvPythonExe -PathType Leaf)) { return @() }
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $raw = & $VenvPythonExe -m pymobiledevice3 usbmux list --no-color 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $raw) { return @() }
        $parsed = ($raw | Out-String) | ConvertFrom-Json -ErrorAction Stop
        $udids = @()
        foreach ($item in @($parsed)) {
            if ($null -eq $item) { continue }
            if ($item.ConnectionType -eq "USB" -and -not [string]::IsNullOrWhiteSpace($item.Identifier)) {
                $udids += [string]$item.Identifier
            }
        }
        return $udids
    } catch {
        return @()
    } finally {
        $ErrorActionPreference = $prevEap
    }
}

function Get-DeveloperModeStatus {
    param([string]$Udid = "")
    if (-not (Test-Path $VenvPythonExe -PathType Leaf)) { return "unknown" }
    $argsList = @("-m", "pymobiledevice3", "amfi", "developer-mode-status")
    if (-not [string]::IsNullOrWhiteSpace($Udid)) { $argsList += @("--udid", $Udid) }
    $prevEap = $ErrorActionPreference
    try {
        $ErrorActionPreference = "Continue"
        $out = & $VenvPythonExe @argsList 2>$null
        if ($LASTEXITCODE -eq 0 -and $out) {
            $text = (($out | Out-String).Trim()).ToLowerInvariant()
            if ($text -eq "true") { return "enabled" }
            if ($text -eq "false") { return "disabled" }
        }
    } catch {
    } finally {
        $ErrorActionPreference = $prevEap
    }
    return "unknown"
}

function Start-AppleDevicesApp {
    $pkg = Get-AppleDevicesPackage
    if (-not $pkg) { return $false }
    try {
        $entryId = "App"
        try {
            $manifest = Get-AppxPackageManifest -Package $pkg -ErrorAction SilentlyContinue
            if ($manifest) {
                $appNode = @($manifest.Package.Applications.Application) | Select-Object -First 1
                if ($appNode -and -not [string]::IsNullOrWhiteSpace($appNode.Id)) {
                    $entryId = [string]$appNode.Id
                }
            }
        } catch {
        }
        $appUri = "shell:AppsFolder\$($pkg.PackageFamilyName)!$entryId"
        Start-Process -FilePath "explorer.exe" -ArgumentList $appUri | Out-Null
        Write-Host "  已拉起「Apple 设备（Apple Devices）」，请保持窗口最小化在后台运行（切勿关闭）。" -ForegroundColor Green
        return $true
    } catch {
        Write-Host "  自动拉起失败，请从「开始菜单 -> Apple 设备」手动打开并最小化。" -ForegroundColor Yellow
        return $false
    }
}

function Wait-AmdsPort([int]$TimeoutSec = 30) {
    Write-Host "  等待 127.0.0.1:27015 端口就绪（最长 $TimeoutSec 秒）..." -ForegroundColor Gray
    for ($t = 0; $t -lt $TimeoutSec; $t++) {
        if (Test-TcpPort "127.0.0.1" 27015 1000) {
            Write-Host "  127.0.0.1:27015 已就绪！" -ForegroundColor Green
            return $true
        }
        Start-Sleep -Seconds 1
    }
    Write-Host "  暂未检测到 27015 端口：请保持「Apple 设备」窗口打开，解锁 iPhone 并重新插拔数据线点击「信任」。" -ForegroundColor Yellow
    return $false
}

# ------------------------------------------------------------------------------
# 安装与操作流程
# ------------------------------------------------------------------------------
function Install-AppleDevicesFlow {
    Write-Step "安装并启动 Apple 设备（Apple Devices，免管理员）"
    $existing = Get-AppleDevicesPackage
    if ($existing) {
        Write-Host "  检测到已安装 Apple Devices ($($existing.Version))，跳过下载。" -ForegroundColor Green
        if (Test-TcpPort "127.0.0.1" 27015 1000) {
            Write-Host "  127.0.0.1:27015 已在监听，无需重复拉起。" -ForegroundColor Green
            return $true
        }
        [void](Start-AppleDevicesApp)
        [void](Wait-AmdsPort 30)
        return $true
    }

    $winget = Get-WingetPath
    if ($winget) {
        Write-Host "  正在通过 winget 从 Microsoft Store 安装 Apple 设备..." -ForegroundColor Gray
        try {
            $rc = Invoke-NativeCommand $winget @(
                "install", "--id", $AppleDevicesStoreId, "--source", "msstore",
                "--accept-package-agreements", "--accept-source-agreements"
            )
            if ($rc -eq 0) {
                Start-Sleep -Seconds 2
            } else {
                Write-Host "  winget 安装返回错误码 $rc，准备回退到微软商店直链..." -ForegroundColor Yellow
            }
        } catch {
            Write-Host "  winget 执行异常: $($_.Exception.Message)，准备回退到微软商店直链..." -ForegroundColor Yellow
        }
    } else {
        Write-Host "  当前系统未检测到 winget，正在打开微软商店直链..." -ForegroundColor Yellow
    }

    $existing = Get-AppleDevicesPackage
    if (-not $existing) {
        try {
            Start-Process $AppleDevicesStoreUri | Out-Null
            Write-Host ""
            Write-Host "  已在微软商店打开「Apple 设备」页面，请点击「获取 / 安装」。" -ForegroundColor Cyan
            Write-Host "  （注意：不要与旧版桌面 iTunes 同时混装）" -ForegroundColor DarkYellow
            if (-not $OptNoPause) {
                [void](Read-Host "  安装完成后请按回车键继续检测")
            }
        } catch {
            Write-Host "  无法自动打开微软商店，请手动打开 Microsoft Store 搜索「Apple 设备 / Apple Devices」安装。" -ForegroundColor Red
            return $false
        }
        $existing = Get-AppleDevicesPackage
    }

    if ($existing) {
        [void](Start-AppleDevicesApp)
        [void](Wait-AmdsPort 30)
        return $true
    }

    Write-Host "  尚未检测到 Apple Devices 安装完成。如公司组策略禁用商店，请联系 IT 一次性安装。" -ForegroundColor Red
    return $false
}

function Install-UserPython312 {
    Write-Step "检查 / 安装用户级 Python 3.12（免管理员）"
    $py = Find-UsablePython
    if ($py) {
        Write-Host "  已检测到可用 Python $($py.Version): $($py.Exe)" -ForegroundColor Green
        return $py
    }

    $winget = Get-WingetPath
    if ($winget) {
        Write-Host "  正在通过 winget 安装用户级 Python 3.12..." -ForegroundColor Gray
        try {
            $rc = Invoke-NativeCommand $winget @(
                "install", "--id", "Python.Python.3.12", "--scope", "user",
                "--accept-package-agreements", "--accept-source-agreements"
            )
            if ($rc -eq 0) {
                Refresh-ProcessPath
                $py = Find-UsablePython
                if ($py) {
                    Write-Host "  Python $($py.Version) 安装完成: $($py.Exe)" -ForegroundColor Green
                    return $py
                }
            }
        } catch {
            Write-Host "  winget 安装 Python 异常: $($_.Exception.Message)，尝试官方安装包兜底..." -ForegroundColor Yellow
        }
    }

    $arch = [string]([Environment]::GetEnvironmentVariable("PROCESSOR_ARCHITEW6432"))
    if ([string]::IsNullOrWhiteSpace($arch)) {
        $arch = [string]([Environment]::GetEnvironmentVariable("PROCESSOR_ARCHITECTURE"))
    }
    $isArm64 = ($arch.ToUpperInvariant() -eq "ARM64")
    $url = if ($isArm64) { $PythonArm64Url } else { $PythonAmd64Url }
    $tempDir = [Environment]::GetEnvironmentVariable("TEMP")
    if ([string]::IsNullOrWhiteSpace($tempDir)) { $tempDir = [System.IO.Path]::GetTempPath() }
    $nonce = [Guid]::NewGuid().ToString("N").Substring(0, 8)
    $installer = Join-Path $tempDir ("python-{0}-{1}-setup.exe" -f $PythonVersion, $nonce)
    $prevProgress = $ProgressPreference
    try {
        Write-Host "  正在从 python.org 下载官方用户级安装包: $url" -ForegroundColor Gray
        $ProgressPreference = "SilentlyContinue"
        if ($script:ActiveProxy -and $script:ActiveProxy.Url) {
            $proxyUri = [Uri]$script:ActiveProxy.Url
            if ($proxyUri.Scheme -notin @("http", "https")) {
                throw "PowerShell 5.1 仅支持 http/https 代理，不支持 $($proxyUri.Scheme) 代理协议"
            }
            $portPart = if ($proxyUri.IsDefaultPort) { "" } else { ":$($proxyUri.Port)" }
            $cleanProxy = "$($proxyUri.Scheme)://$($proxyUri.Host)$portPart"
            Write-Host "  使用代理: $(Format-RedactedProxyUrl $script:ActiveProxy.Url) ($($script:ActiveProxy.Source))" -ForegroundColor DarkGray
            $iwrParams = @{
                Uri             = $url
                OutFile         = $installer
                UseBasicParsing = $true
                Proxy           = $cleanProxy
            }
            if (-not [string]::IsNullOrEmpty($proxyUri.UserInfo)) {
                $parts = $proxyUri.UserInfo -split ":", 2
                $u = [Uri]::UnescapeDataString($parts[0])
                $p = if ($parts.Count -gt 1) { [Uri]::UnescapeDataString($parts[1]) } else { "" }
                $sec = ConvertTo-SecureString $p -AsPlainText -Force
                $iwrParams["ProxyCredential"] = New-Object System.Management.Automation.PSCredential($u, $sec)
            }
            Invoke-WebRequest @iwrParams
        } else {
            Invoke-WebRequest -Uri $url -OutFile $installer -UseBasicParsing
        }
        $sig = Get-AuthenticodeSignature -FilePath $installer
        if ($sig.Status -ne "Valid" -or -not ($sig.SignerCertificate -and $sig.SignerCertificate.Subject -match "(^|,\s*)CN=Python Software Foundation(,|$)")) {
            throw "Python 安装包数字签名校验失败（Status=$($sig.Status)），已中止执行"
        }
        if (-not $isArm64) {
            $actualSha256 = (Get-FileHash -Path $installer -Algorithm SHA256).Hash.ToUpperInvariant()
            if ($actualSha256 -ne $PythonAmd64Sha256) {
                throw "Python 安装包 SHA-256 校验不匹配（实际: $actualSha256），已中止执行"
            }
        }
        Write-Host "  正在静默安装 Python $PythonVersion 到当前用户目录（0 UAC，不安装全局启动器）..." -ForegroundColor Gray
        $pyArgs = @(
            "/passive",
            "InstallAllUsers=0",
            "InstallLauncherAllUsers=0",
            "Include_launcher=0",
            "PrependPath=1",
            "Include_test=0",
            "Include_doc=0",
            "AssociateFiles=0",
            "SimpleInstall=1"
        )
        $proc = Start-Process -FilePath $installer -ArgumentList $pyArgs -Wait -PassThru
        if ($proc.ExitCode -ne 0) {
            throw "Python 安装器返回退出码 $($proc.ExitCode)"
        }
    } catch {
        Write-Host "  下载或安装 Python 失败: $($_.Exception.Message)" -ForegroundColor Red
        Write-Host "  可手动从 https://www.python.org/downloads/windows/ 下载 Python 3.12（勾选 Add python.exe to PATH）后重跑本脚本。" -ForegroundColor Yellow
        return $null
    } finally {
        $ProgressPreference = $prevProgress
        if (Test-Path $installer) {
            Remove-Item -Path $installer -Force -ErrorAction SilentlyContinue
        }
    }

    Refresh-ProcessPath
    $py = Find-UsablePython
    if ($py) {
        Write-Host "  Python $($py.Version) 安装完成: $($py.Exe)" -ForegroundColor Green
        return $py
    }
    Write-Host "  安装后未自动探测到 Python，请重开终端或检查 %LOCALAPPDATA%\Programs\Python\Python312。" -ForegroundColor Red
    return $null
}

function Ensure-Pymobiledevice3Venv {
    Write-Step "创建隔离虚拟环境并安装 pymobiledevice3"
    if (-not (Test-Path $StudioDdiDir)) {
        New-Item -Path $StudioDdiDir -ItemType Directory -Force | Out-Null
    }
    $py = Install-UserPython312
    if (-not $py) { return $false }

    $venvHealthy = $false
    if (Test-Path $VenvPythonExe -PathType Leaf) {
        $rcSmoke = Invoke-NativeCommand $VenvPythonExe @("-c", "import sys")
        $venvHealthy = ($rcSmoke -eq 0)
        if (-not $venvHealthy) {
            Write-Host "  检测到已有 venv 损坏（可能原 Python 已卸载/升级），正在重建..." -ForegroundColor Yellow
        }
    }
    if (-not $venvHealthy) {
        $venvParent = Split-Path -Parent $StudioVenvDir
        if (-not (Test-Path $venvParent)) {
            New-Item -Path $venvParent -ItemType Directory -Force | Out-Null
        }
        Write-Host "  正在创建隔离 venv: $StudioVenvDir" -ForegroundColor Gray
        $venvArgs = if (Test-Path $StudioVenvDir) { @("-m", "venv", "--clear", $StudioVenvDir) } else { @("-m", "venv", $StudioVenvDir) }
        $rcVenv = Invoke-NativeCommand $py.Exe $venvArgs
        if ($rcVenv -ne 0 -or -not (Test-Path $VenvPythonExe -PathType Leaf)) {
            Write-Host "  创建 venv 失败，请确认当前用户对 %LOCALAPPDATA%\LogcatStudio 有写入权限。" -ForegroundColor Red
            return $false
        }
    } else {
        Write-Host "  已存在可用隔离 venv: $StudioVenvDir" -ForegroundColor Green
    }

    if ($script:ActiveProxy -and $script:ActiveProxy.Url) {
        Write-Host "  pip 将透传代理: $(Format-RedactedProxyUrl $script:ActiveProxy.Url) ($($script:ActiveProxy.Source))" -ForegroundColor DarkGray
    } elseif (-not [string]::IsNullOrWhiteSpace($script:DetectedPacUrl)) {
        Write-Host "  [提示] 检测到系统 PAC 自动代理 ($($script:DetectedPacUrl))；若 pip 下载失败请使用 -Proxy http://host:port 重跑。" -ForegroundColor DarkYellow
    }

    Write-Host "  正在升级 pip（启用 Windows 系统根证书信任）..." -ForegroundColor Gray
    $rcPip = Invoke-NativeCommand $VenvPythonExe @("-m", "pip", "install", "--disable-pip-version-check", "--use-feature=truststore", "--upgrade", "pip")
    if ($rcPip -ne 0) {
        Write-Host "  truststore 模式升级 pip 未成功，回退标准模式重试..." -ForegroundColor DarkGray
        [void](Invoke-NativeCommand $VenvPythonExe @("-m", "pip", "install", "--disable-pip-version-check", "--upgrade", "pip"))
    }

    Write-Host "  正在安装 / 更新 pymobiledevice3 与系统证书集成（首次可能耗时 1-2 分钟）..." -ForegroundColor Gray
    $rcPkg = Invoke-NativeCommand $VenvPythonExe @("-m", "pip", "install", "--disable-pip-version-check", "--use-feature=truststore", "--upgrade", "pymobiledevice3", "pip-system-certs")
    if ($rcPkg -ne 0) {
        $rcPkg = Invoke-NativeCommand $VenvPythonExe @("-m", "pip", "install", "--disable-pip-version-check", "--upgrade", "pymobiledevice3")
    }
    if ($rcPkg -ne 0) {
        Write-Host "  安装 pymobiledevice3 失败。请检查网络或代理设置（可使用 -Proxy http://host:port 参数重试）。" -ForegroundColor Red
        return $false
    }

    $pmdVer = Get-VenvPymobiledevice3Version
    Write-Host "  pymobiledevice3 已就绪 (v$pmdVer)，调用方式: python.exe -m pymobiledevice3" -ForegroundColor Green
    return $true
}

function Invoke-RevealAndMountDdi([bool]$DoReveal) {
    if (-not (Test-Path $VenvPythonExe -PathType Leaf) -or -not (Get-VenvPymobiledevice3Version)) {
        Write-Host "  隔离 venv 中尚未安装 pymobiledevice3，正在先执行安装..." -ForegroundColor Yellow
        if (-not (Ensure-Pymobiledevice3Venv)) { return $false }
    }
    if (-not (Test-TcpPort "127.0.0.1" 27015 1500)) {
        Write-Host "  [提示] 当前 127.0.0.1:27015 未监听，先尝试启动「Apple 设备」..." -ForegroundColor Yellow
        [void](Start-AppleDevicesApp)
        [void](Wait-AmdsPort 20)
    }

    if ($DoReveal) {
        Write-Step "检查 iPhone「开发者模式」状态"
        $usbUdids = @(Get-UsbIosUdids)
        $needReveal = $false
        $rcReveal = 0
        if ($usbUdids.Count -gt 0) {
            foreach ($u in $usbUdids) {
                $devStatus = Get-DeveloperModeStatus -Udid $u
                if ($devStatus -eq "enabled") {
                    Write-Host "  设备 $u 已开启开发者模式，跳过显示开关步骤。" -ForegroundColor Green
                } else {
                    $needReveal = $true
                    Write-Host "  设备 $u 未确认开启开发者模式（状态: $devStatus），正在显示开关..." -ForegroundColor Gray
                    Write-Host "  请确保 iPhone 已通过 USB 连接、解锁屏幕并已点击「信任此电脑」。" -ForegroundColor Gray
                    $r = Invoke-NativeCommand $VenvPythonExe @("-m", "pymobiledevice3", "amfi", "reveal-developer-mode", "--udid", $u)
                    if ($r -ne 0) { $rcReveal = $r }
                }
            }
        } else {
            $devStatus = Get-DeveloperModeStatus
            if ($devStatus -eq "enabled") {
                Write-Host "  iPhone 已开启开发者模式，跳过显示开关步骤。" -ForegroundColor Green
            } else {
                $needReveal = $true
                Write-Host "  当前未确认开启开发者模式（状态: $devStatus），正在向 iPhone 显示开关..." -ForegroundColor Gray
                Write-Host "  请确保 iPhone 已通过 USB 连接、解锁屏幕并已点击「信任此电脑」。" -ForegroundColor Gray
                $rcReveal = Invoke-NativeCommand $VenvPythonExe @("-m", "pymobiledevice3", "amfi", "reveal-developer-mode")
            }
        }
        if ($needReveal) {
            if ($rcReveal -eq 0) {
                Write-Host "  已发送显示请求：请在 iPhone 前往「设置 -> 隐私与安全性 -> 开发者模式」开启，按提示重启并重新解锁信任。" -ForegroundColor Yellow
            } else {
                Write-Host "  显示开关未成功（若设备已开启开发者模式、未解锁或未点信任可按情况处理）。" -ForegroundColor Yellow
            }
            if (-not $OptNoPause) {
                [void](Read-Host "  完成开启/重启并解锁信任后，按回车键继续挂载 DDI")
            }
        }
    }

    Write-Step "自动下载并挂载 Developer Disk Image (DDI)"
    if ($script:ActiveProxy -and $script:ActiveProxy.Url) {
        Write-Host "  已自动透传代理: $(Format-RedactedProxyUrl $script:ActiveProxy.Url) ($($script:ActiveProxy.Source))" -ForegroundColor DarkGray
    } elseif (-not [string]::IsNullOrWhiteSpace($script:DetectedPacUrl)) {
        Write-Host "  [提示] 检测到系统 PAC 代理 ($($script:DetectedPacUrl))，Python 不会自动解析 PAC；如挂载超时请带 -Proxy http://host:port 重跑。" -ForegroundColor DarkYellow
    } else {
        Write-Host "  未检测到代理，将直连 GitHub 与 gs.apple.com（如需代理可传 -Proxy http://host:port）。" -ForegroundColor DarkGray
    }
    Write-Host "  （兼容 iOS 17-26 个性化 DDI 与 iOS 27+ Cryptex DDI，iOS 17.4+ 全程走免管理员用户态隧道）" -ForegroundColor DarkGray

    $usbUdidsMount = @(Get-UsbIosUdids)
    if ($usbUdidsMount.Count -gt 0) {
        $rcMount = 0
        foreach ($u in $usbUdidsMount) {
            Write-Host "  正在为设备 $u 挂载 DDI..." -ForegroundColor DarkGray
            $r = Invoke-NativeCommand $VenvPythonExe @("-m", "pymobiledevice3", "mounter", "auto-mount", "--udid", $u)
            if ($r -ne 0) { $rcMount = $r }
        }
    } else {
        $rcMount = Invoke-NativeCommand $VenvPythonExe @("-m", "pymobiledevice3", "mounter", "auto-mount")
    }
    if ($rcMount -eq 0) {
        Write-Host "  DDI 已就绪！镜像已缓存至 $UserProfileDir\.pymobiledevice3（Logcat Studio 会自动识别复用）。" -ForegroundColor Green
        return $true
    }
    Write-Host "  DDI 挂载失败。常见原因:" -ForegroundColor Yellow
    Write-Host "    1) iPhone 未解锁、未点击「信任此电脑」或未开启「开发者模式」并重启；" -ForegroundColor Gray
    Write-Host "    2) 公司网络拦截 GitHub 或 gs.apple.com（请配置 -Proxy 后重跑，或从 Mac 拷贝 DDI 到 $StudioDdiDir）；" -ForegroundColor Gray
    Write-Host "    3) iOS 17.0-17.3 需管理员内核隧道（不支持免提权挂载，请升级至 iOS 17.4+）。" -ForegroundColor Gray
    return $false
}

# ------------------------------------------------------------------------------
# 7 项全量环境体检
# ------------------------------------------------------------------------------
function Invoke-FullCheckup {
    Write-Step "开始执行 Windows iOS 环境全量体检（7 项）"
    if ($script:ActiveProxy -and $script:ActiveProxy.Url) {
        Write-Host "  (代理感知: $(Format-RedactedProxyUrl $script:ActiveProxy.Url) - 来源: $($script:ActiveProxy.Source))" -ForegroundColor DarkGray
    } elseif (-not [string]::IsNullOrWhiteSpace($script:DetectedPacUrl)) {
        Write-Host "  (代理感知: 检测到系统 PAC 脚本 $($script:DetectedPacUrl)，如需代理请显式传 -Proxy)" -ForegroundColor DarkYellow
    }
    Write-Host ""

    $failCount = 0
    $warnCount = 0

    # 1. Apple Devices / iTunes 安装状态与冲突检查
    $applePkg = Get-AppleDevicesPackage
    $legacy = Test-LegacyITunesInstalled
    if ($applePkg -and $legacy.Found) {
        $warnCount++
        Write-Status "WARN" "1/7 Apple 设备 / iTunes 安装状态" `
            "同时检测到 Apple Devices ($($applePkg.Version)) 与旧版组件 ($($legacy.Details))" `
            "建议仅保留 Microsoft Store 版「Apple 设备」，避免 USB 驱动/AMDS 冲突。"
    } elseif ($applePkg) {
        Write-Status "PASS" "1/7 Apple 设备 / iTunes 安装状态" `
            "已安装 Microsoft Store 版 Apple Devices ($($applePkg.Version))" ""
    } elseif ($legacy.Found) {
        $warnCount++
        Write-Status "WARN" "1/7 Apple 设备 / iTunes 安装状态" `
            "仅检测到旧版组件: $($legacy.Details)" `
            "免管理员环境推荐使用 Microsoft Store 版「Apple 设备」(9NP83LWLPZ9K)。"
    } else {
        $failCount++
        Write-Status "FAIL" "1/7 Apple 设备 / iTunes 安装状态" `
            "未安装 Apple Devices 或 iTunes" `
            "请运行本脚本菜单 [2] 安装，或手动在微软商店搜索「Apple 设备」。"
    }

    # 2. 127.0.0.1:27015 (AMDS) 连通性
    if (Test-TcpPort "127.0.0.1" 27015 1500) {
        Write-Status "PASS" "2/7 AMDS 本地端口 (127.0.0.1:27015)" `
            "TcpTestSucceeded = True，通信服务就绪" ""
    } else {
        $failCount++
        Write-Status "FAIL" "2/7 AMDS 本地端口 (127.0.0.1:27015)" `
            "端口未监听" `
            "请打开「Apple 设备」并保持窗口最小化在后台（切勿关闭窗口），然后重插 USB 数据线。"
    }

    # 3. Apple USB 设备识别与通信驱动状态 (VID_05AC，严格区分 WPD 与 USBDevice)
    $usbDevs = @(Get-AppleUsbDevices)
    if ($usbDevs.Count -gt 0) {
        $commDevs = @($usbDevs | Where-Object {
            ($_.Class -eq "USBDevice") -or ($_.Name -match "Apple Mobile Device")
        })
        $badDevs = @($commDevs | Where-Object { $_.Status -and ($_.Status -ne "OK") })
        $summary = ($usbDevs | ForEach-Object { "$($_.Name) [$($_.Class)/$($_.Status)]" }) -join "; "

        if ($commDevs.Count -gt 0 -and $badDevs.Count -eq 0) {
            Write-Status "PASS" "3/7 Apple USB 设备与通信驱动 (VID_05AC)" $summary ""
        } elseif ($commDevs.Count -eq 0) {
            $iosWpdDevs = @($usbDevs | Where-Object {
                ($_.Class -eq "WPD") -or ($_.Name -match "iPhone|iPad|Apple Mobile")
            })
            if ($iosWpdDevs.Count -gt 0) {
                $failCount++
                Write-Status "FAIL" "3/7 Apple USB 设备与通信驱动 (VID_05AC)" `
                    "仅检测到系统传照片驱动 (WPD)，缺少 Apple Mobile Device USB 通信驱动: $summary" `
                    "请保持「Apple 设备」打开并重插数据线等待系统自动匹配驱动（10-60 秒）；若公司屏蔽 Windows Update，需联系 IT 一次性安装驱动。"
            } else {
                $warnCount++
                Write-Status "WARN" "3/7 Apple USB 设备与通信驱动 (VID_05AC)" `
                    "仅检测到非 iPhone 的 Apple 外设，未检测到已插入的 iPhone / iPad: $summary" `
                    "请使用支持数据传输的 USB 线直连 iPhone，解锁屏幕并点击「信任此电脑」。"
            }
        } else {
            $warnCount++
            Write-Status "WARN" "3/7 Apple USB 设备与通信驱动 (VID_05AC)" $summary `
                "Apple USB 通信驱动状态异常，请等待驱动安装完成或在设备管理器检查感叹号。"
        }
    } else {
        $warnCount++
        Write-Status "WARN" "3/7 Apple USB 设备与通信驱动 (VID_05AC)" `
            "当前未检测到已插入的 Apple USB 设备" `
            "请使用支持数据传输的 USB 线直连 iPhone，解锁屏幕并点击「信任此电脑」。"
    }

    # 4. 本地 DDI 缓存检查（与 Logcat Studio 后端探测路径完全一致）
    $ddiHits = @(Find-DdiFiles)
    if ($ddiHits.Count -gt 0) {
        $firstHit = $ddiHits[0]
        Write-Status "PASS" "4/7 本地 DDI 缓存（高级控制/录屏/投屏）" `
            "发现 $($ddiHits.Count) 个镜像清单，首个: $firstHit" ""
    } else {
        $warnCount++
        Write-Status "WARN" "4/7 本地 DDI 缓存（高级控制/录屏/投屏）" `
            "默认扫描路径内暂未发现 DDI 镜像" `
            "仅影响需要 DDI 的高级控制/录屏/旧版系统截屏；可执行菜单 [3] 或 [4] 自动挂载，或从 Mac 拷贝 Xcode DDI 到 $StudioDdiDir。"
    }

    # 5. Python 与隔离 venv 中 pymobiledevice3
    $pmdVer = Get-VenvPymobiledevice3Version
    $sysPy = Find-UsablePython
    if ($pmdVer) {
        Write-Status "PASS" "5/7 Python 与隔离 pymobiledevice3" `
            "venv 就绪: pymobiledevice3 v$pmdVer ($VenvPythonExe)" ""
    } elseif ($sysPy) {
        $warnCount++
        Write-Status "WARN" "5/7 Python 与隔离 pymobiledevice3" `
            "已检测到可用 Python $($sysPy.Version)，但隔离 venv 尚未安装 pymobiledevice3" `
            "若仅使用日志、配对与文件浏览可忽略；iOS 17.4+ 截图、剪贴板、进程控制与录屏需挂载 DDI，请执行菜单 [3]。"
    } else {
        $warnCount++
        Write-Status "WARN" "5/7 Python 与隔离 pymobiledevice3" `
            "未检测到可用真实 Python（已自动忽略 WindowsApps 假别名）" `
            "若仅使用 Rust idevice 基础日志可忽略；如需纯 Windows 挂载 DDI 请运行菜单 [3] 自动免管理员安装。"
    }

    # 6. gs.apple.com:80 直连测试
    if (Test-TcpPort "gs.apple.com" 80 2000) {
        Write-Status "PASS" "6/7 Apple 签名服务器直连 (gs.apple.com:80)" `
            "可直连，Logcat Studio 内置 DDI 挂载可直接工作" ""
    } else {
        $warnCount++
        Write-Status "WARN" "6/7 Apple 签名服务器直连 (gs.apple.com:80)" `
            "当前无法直连 gs.apple.com:80（Logcat Studio 内置 TSS 不走系统 HTTP 代理）" `
            "若处于公司代理环境，请使用本脚本菜单 [4] 通过 pymobiledevice3 自动透传代理挂载 DDI。"
    }

    # 7. HEVC 视频扩展检测（仅影响 WebCodecs 投屏预览）
    $hevcPkg = $null
    try {
        $hevcPkg = Get-AppxPackage -Name "*HEVCVideoExtension*" -ErrorAction SilentlyContinue | Select-Object -First 1
    } catch {
    }
    if ($hevcPkg) {
        Write-Status "PASS" "7/7 HEVC 视频扩展（投屏预览解码）" `
            "已安装: $($hevcPkg.Name) ($($hevcPkg.Version))" ""
    } else {
        $warnCount++
        Write-Status "WARN" "7/7 HEVC 视频扩展（投屏预览解码）" `
            "未检测到 Microsoft HEVC 视频扩展" `
            "不影响 HEVC MP4 录屏保存；仅影响 WebView2 实时投屏预览窗口解码。"
    }

    Write-Host ""
    Write-Host "------------------------------------------------------------------" -ForegroundColor DarkGray
    Write-Host ("体检汇总: FAIL={0}  WARN={1}  (PASS={2}/7)" -f $failCount, $warnCount, (7 - $failCount - $warnCount)) -ForegroundColor White
    if ($failCount -eq 0) {
        Write-Host "基础连接环境已就绪！现在即可打开 Logcat Studio 使用 iOS 实时日志、配对与文件浏览器。" -ForegroundColor Green
    } else {
        Write-Host "存在 $failCount 项基础阻塞（FAIL），请按上方建议处理后再重跑体检。" -ForegroundColor Yellow
    }
    return $failCount
}

# ------------------------------------------------------------------------------
# 主入口
# ------------------------------------------------------------------------------
if ($OptHelp) {
    Show-Help
    exit 0
}

Write-Banner

if ($HasCliMode) {
    $exitCode = 0
    if ($OptInstallBasic) {
        if (-not (Install-AppleDevicesFlow)) { $exitCode = 1 }
    }
    if ($OptInstallAll) {
        if (-not (Install-AppleDevicesFlow)) { $exitCode = 1 }
        if (-not (Ensure-Pymobiledevice3Venv)) { $exitCode = 1 }
        else { if (-not (Invoke-RevealAndMountDdi $true)) { $exitCode = 1 } }
    }
    if ($OptRevealDevMode) {
        if (-not (Invoke-RevealAndMountDdi $true)) { $exitCode = 1 }
    } elseif ($OptMountDdi) {
        if (-not (Invoke-RevealAndMountDdi $false)) { $exitCode = 1 }
    }
    if ($OptCheckOnly -or $OptInstallBasic -or $OptInstallAll) {
        $fails = Invoke-FullCheckup
        if ($fails -gt 0) { $exitCode = 1 }
    }
    Pause-IfNeeded
    exit $exitCode
}

while ($true) {
    Write-Host "请选择要执行的操作:" -ForegroundColor White
    Write-Host "  [1] 仅执行全量环境体检（7 项，纯只读）"
    Write-Host "  [2] 基础安装：安装/启动「Apple 设备」+ 校验 27015 端口与 USB 通信驱动（适合日志、配对与文件浏览；截图/控制/录屏需挂载 DDI）"
    Write-Host "  [3] 完整安装：基础安装 + Python 3.12 隔离 venv + pymobiledevice3 + 自动挂载 DDI"
    Write-Host "  [4] 检查/显示 iPhone「开发者模式」开关并自动挂载 DDI"
    Write-Host "  [0] 退出"
    Write-Host ""
    $choice = Read-Host "输入数字并按回车 [0-4]"
    if ($null -eq $choice) {
        exit 0
    }
    switch ($choice.Trim()) {
        "1" {
            [void](Invoke-FullCheckup)
            Pause-IfNeeded
        }
        "2" {
            [void](Install-AppleDevicesFlow)
            [void](Invoke-FullCheckup)
            Pause-IfNeeded
        }
        "3" {
            [void](Install-AppleDevicesFlow)
            if (Ensure-Pymobiledevice3Venv) {
                [void](Invoke-RevealAndMountDdi $true)
            }
            [void](Invoke-FullCheckup)
            Pause-IfNeeded
        }
        "4" {
            [void](Invoke-RevealAndMountDdi $true)
            Pause-IfNeeded
        }
        "0" {
            exit 0
        }
        default {
            Write-Host "无效选项，请输入 0 到 4。" -ForegroundColor Yellow
        }
    }
    Write-Host ""
}
