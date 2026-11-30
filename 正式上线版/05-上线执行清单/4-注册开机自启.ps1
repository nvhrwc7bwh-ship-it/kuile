<#
===============================================================================
 亏了 · 一键注册「开机自动启动本地调试环境」
===============================================================================

【这个脚本做什么】

  在 Windows 任务计划程序里注册两个任务：
    · 亏了 - 隧道       登录时启动，静默跑 1-开隧道.bat
    · 亏了 - 本地后端   登录后延迟 15 秒启动，跑 2-开后端.bat

  以后开机登录 Windows，隧道和后端就自动起来了，
  什么都不用管，直接打开微信开发者工具写代码。

【怎么用】

  1. 右键本文件 → 「使用 PowerShell 运行」
     （或者在 PowerShell 里执行： powershell -ExecutionPolicy Bypass -File "本文件路径"）

  2. 看到「注册完成」就成功了。

【要不要管理员权限】

  注册到「当前用户」不需要管理员。
  本脚本默认就是注册到当前用户 —— 不用提权，也更安全
  （开机自启的东西尽量别给管理员权限）。

【怎么撤销】

  执行「4-撤销开机自启.ps1」

【注意】

  · 自动启动时窗口是「隐藏」的 —— 看不到窗口，别以为没跑。
    要看状态就跑： 0-一键启动.bat（它会显示"已在运行"并跳过）

  · 登录后延迟 15 秒，是为了让隧道先起来
    （后端要连数据库，隧道没通会启动失败）

  · 服务器如果重启了，隧道会断。
    这时候双击 0-一键启动.bat 重新拉起来就行。

===============================================================================
#>

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$tunnelBat  = Join-Path $scriptDir '1-开隧道.bat'
$backendBat = Join-Path $scriptDir '2-开后端.bat'

Write-Host ''
Write-Host '============================================================'
Write-Host '  亏了 · 注册开机自动启动'
Write-Host '============================================================'
Write-Host ''

# ---------------------------------------------------------------------------
# 一、检查文件在不在
# ---------------------------------------------------------------------------
foreach ($f in @($tunnelBat, $backendBat)) {
    if (-not (Test-Path $f)) {
        Write-Host "  [错误] 找不到文件：$f" -ForegroundColor Red
        Write-Host '         请在同一个目录下运行本脚本。' -ForegroundColor Red
        exit 1
    }
}
Write-Host '  [OK] 脚本文件都在'

# ---------------------------------------------------------------------------
# 二、先把旧的同名任务删掉（重跑不报错）
# ---------------------------------------------------------------------------
foreach ($name in @('亏了 - 隧道', '亏了 - 本地后端')) {
    $existing = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($existing) {
        Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "  [OK] 移除旧任务：$name"
    }
}

# ---------------------------------------------------------------------------
# 三、注册两个任务
# ---------------------------------------------------------------------------

# ---- 任务 1：隧道（登录即启动）----
$actionTunnel = New-ScheduledTaskAction `
    -Execute 'cmd.exe' `
    -Argument "/c `"$tunnelBat`"" `
    -WorkingDirectory $scriptDir

$triggerTunnel = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME

# 不弹窗（登录后隐藏运行）、不限制时长、允许断电继续运行
$principalTunnel = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

$settingsTunnel = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName '亏了 - 隧道' `
    -Action $actionTunnel `
    -Trigger $triggerTunnel `
    -Principal $principalTunnel `
    -Settings $settingsTunnel `
    -Description '亏了 · SSH 隧道：把本机 13306 接到服务器 3306（MySQL）。开机自动启动。' `
    -Force | Out-Null

Write-Host '  [OK] 已注册：亏了 - 隧道'

# ---- 任务 2：后端（登录后延迟 15 秒）----
$actionBackend = New-ScheduledTaskAction `
    -Execute 'cmd.exe' `
    -Argument "/c `"$backendBat`"" `
    -WorkingDirectory (Split-Path -Parent $tunnelBat)

$triggerBackend = New-ScheduledTaskTrigger -AtLogOn -User $env:USERNAME
$triggerBackend.Delay = 'PT15S'

Register-ScheduledTask `
    -TaskName '亏了 - 本地后端' `
    -Action $actionBackend `
    -Trigger $triggerBackend `
    -Principal $principalTunnel `
    -Settings $settingsTunnel `
    -Description '亏了 · 本地后端：监听 3000 端口。登录后延迟 15 秒启动（等隧道先就绪）。' `
    -Force | Out-Null

Write-Host '  [OK] 已注册：亏了 - 本地后端'

# ---------------------------------------------------------------------------
# 四、验证
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host '  [检查] 已注册的任务：'
Get-ScheduledTask -TaskName '亏了 - *' -ErrorAction SilentlyContinue |
    Select-Object TaskName, State |
    Format-Table -AutoSize |
    Out-String |
    Write-Host

Write-Host '============================================================'
Write-Host '  注册完成 ✅'
Write-Host ''
Write-Host '  下次开机登录 Windows，隧道和后端会自动启动。'
Write-Host '  直接打开微信开发者工具就能干活，不用手动开窗口。'
Write-Host ''
Write-Host '  想撤销？执行 5-撤销开机自启.ps1'
Write-Host '============================================================'
Write-Host ''
