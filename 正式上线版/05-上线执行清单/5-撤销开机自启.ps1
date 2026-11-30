<#
===============================================================================
 亏了 · 撤销「开机自动启动」
===============================================================================

【怎么用】

  右键本文件 → 「使用 PowerShell 运行」
  或在 PowerShell 里执行： powershell -ExecutionPolicy Bypass -File "本文件路径"

【撤销什么】

  任务计划程序里这两个任务：
    · 亏了 - 隧道
    · 亏了 - 本地后端

【注意】

  撤销只影响「开机自动启动」这件事。
  当前已经跑着的隧道和后端不受影响 ——
  想停它们，双击 3-停止本地服务.bat。

===============================================================================
#>

$ErrorActionPreference = 'Continue'

Write-Host ''
Write-Host '============================================================'
Write-Host '  亏了 · 撤销开机自动启动'
Write-Host '============================================================'
Write-Host ''

$names = @('亏了 - 隧道', '亏了 - 本地后端')
$removed = 0

foreach ($name in $names) {
    $task = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($task) {
        Unregister-ScheduledTask -TaskName $name -Confirm:$false -ErrorAction SilentlyContinue
        Write-Host "  [OK] 已移除：$name"
        $removed++
    } else {
        Write-Host "  [跳过] 本来就没有：$name"
    }
}

Write-Host ''
Write-Host '  [检查] 剩余的「亏了」任务：'
$left = Get-ScheduledTask -TaskName '亏了 - *' -ErrorAction SilentlyContinue
if ($left) {
    $left | Select-Object TaskName, State | Format-Table -AutoSize | Out-String | Write-Host
} else {
    Write-Host '    （没有了）'
}

Write-Host ''
Write-Host '============================================================'
if ($removed -gt 0) {
    Write-Host "  已撤销 ✅  以后开机不会自动启动本地环境了。"
} else {
    Write-Host '  本来就没注册过，无需撤销。'
}
Write-Host '  想手动启动的话，双击 0-一键启动.bat'
Write-Host '============================================================'
Write-Host ''
