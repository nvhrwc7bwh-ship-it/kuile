<#
===============================================================================
 亏了 · 注册「本地环境看门狗」
===============================================================================

【这个脚本做什么】

  注册一个 Windows 计划任务，每 5 分钟跑一次
  `02-后端\scripts\watchdog.js`：

    · 检查 13306（SSH 隧道）没在监听 → 悄悄拉起
    · 检查 3000 （本地后端）没在监听 → 悄悄拉起

  为什么需要：
    现在的「开机自启」跑的是两个 .bat（命令行窗口）。
    窗口一被关掉，服务就跟着没了 ——
    小程序立刻报「ERR_CONNECTION_REFUSED 127.0.0.1:3000」。
    2026-12-07 实测就是这样：两个计划任务的上次结果都是
    3221225786（0xC000013A = 被外部终止），
    而 3000 / 13306 两个端口当时都是空的。

  看门狗是「兜底」：不管服务怎么掉的，5 分钟内自己补回来。

【要不要管理员权限】

  不需要。注册到「当前用户」即可（跟 4-注册开机自启.ps1 一致）。

【怎么撤销】

  powershell -ExecutionPolicy Bypass -File "scripts\unregister-watchdog.ps1"

【怎么手动试一次】

  node scripts\watchdog.js

===============================================================================
#>

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$backendDir = Split-Path -Parent $scriptDir
$watchdogJs = Join-Path $scriptDir 'watchdog.js'
$watchdogBat = Join-Path $scriptDir 'watchdog-run.bat'

Write-Host ''
Write-Host '============================================================'
Write-Host '  亏了 · 注册本地环境看门狗'
Write-Host '============================================================'
Write-Host ''

# ---------------------------------------------------------------------------
# 一、检查文件在不在
# ---------------------------------------------------------------------------
if (-not (Test-Path $watchdogJs)) {
    Write-Host "  [错误] 找不到文件：$watchdogJs" -ForegroundColor Red
    exit 1
}
if (-not (Test-Path $watchdogBat)) {
    Write-Host "  [错误] 找不到文件：$watchdogBat" -ForegroundColor Red
    exit 1
}
Write-Host '  [OK] 看门狗脚本在位'

# ---------------------------------------------------------------------------
# 二、删掉旧的同名任务（重跑不报错）
# ---------------------------------------------------------------------------
$taskName = '亏了 - 看门狗'
$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host '  [OK] 移除旧任务'
}

# ---------------------------------------------------------------------------
# 三、注册任务（每 5 分钟一次）
# ---------------------------------------------------------------------------
# ⚠️【为什么走 .bat 而不是把命令直接写进 Arguments】
#   计划任务的 Arguments 里再套一层引号，cmd 解析会错 ——
#   实测 `node "x.js" > "y.log" 2>&1` 跑出来是 MODULE_NOT_FOUND。
#   绕一层 .bat 最稳（引号只在 bat 内部解析一次）。
$action = New-ScheduledTaskAction `
    -Execute 'cmd.exe' `
    -Argument "/c `"$watchdogBat`"" `
    -WorkingDirectory $scriptDir

# 每 5 分钟重复一次
$trigger = New-ScheduledTaskTrigger `
    -Once `
    -At (Get-Date).AddMinutes(1) `
    -RepetitionInterval (New-TimeSpan -Minutes 5)

# 不弹窗、不限时长、允许断电继续
$principal = New-ScheduledTaskPrincipal `
    -UserId $env:USERNAME `
    -LogonType Interactive `
    -RunLevel Limited

$settings = New-ScheduledTaskSettingsSet `
    -AllowStartIfOnBatteries `
    -DontStopIfGoingOnBatteries `
    -ExecutionTimeLimit ([TimeSpan]::Zero) `
    -RestartCount 3 `
    -RestartInterval (New-TimeSpan -Minutes 1) `
    -MultipleInstances IgnoreNew

Register-ScheduledTask `
    -TaskName $taskName `
    -Action $action `
    -Trigger $trigger `
    -Principal $principal `
    -Settings $settings `
    -Description '亏了 · 本地环境看门狗：每 5 分钟检查 SSH 隧道(13306)和本地后端(3000)，掉了就自动拉起。' `
    -Force | Out-Null

Write-Host '  [OK] 已注册：亏了 - 看门狗（每 5 分钟）'

# ---------------------------------------------------------------------------
# 四、立刻试跑一次，确认能工作
# ---------------------------------------------------------------------------
Write-Host ''
Write-Host '  [测试] 立刻手动跑一次看门狗 ...'
& node $watchdogJs
Write-Host ''

# ---------------------------------------------------------------------------
# 五、验证
# ---------------------------------------------------------------------------
Write-Host '  [检查] 已注册的任务：'
Get-ScheduledTask -TaskName '亏了 - *' -ErrorAction SilentlyContinue |
    Select-Object TaskName, State |
    Format-Table -AutoSize |
    Out-String |
    Write-Host

Write-Host '============================================================'
Write-Host '  注册完成 ✅'
Write-Host ''
Write-Host '  现在就算你把隧道/后端的窗口关掉了，5 分钟内也会自动补回来。'
Write-Host '  小程序再也不会莫名其妙报「连接被拒绝」。'
Write-Host ''
Write-Host '  想撤销？执行 scripts\unregister-watchdog.ps1'
Write-Host '============================================================'
Write-Host ''
