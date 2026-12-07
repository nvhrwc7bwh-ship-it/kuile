<#
===============================================================================
 亏了 · 撤销「本地环境看门狗」
===============================================================================

  删掉「亏了 - 看门狗」这个计划任务。
  （不影响「亏了 - 隧道」「亏了 - 本地后端」那两个开机自启任务。）

===============================================================================
#>

$ErrorActionPreference = 'Stop'

$taskName = '亏了 - 看门狗'

Write-Host ''
Write-Host '============================================================'
Write-Host '  亏了 · 撤销本地环境看门狗'
Write-Host '============================================================'
Write-Host ''

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction SilentlyContinue
    Write-Host "  [OK] 已删除任务：$taskName"
} else {
    Write-Host "  [跳过] 任务不存在：$taskName"
}

Write-Host ''
Write-Host '  [检查] 剩下的「亏了 - *」任务：'
Get-ScheduledTask -TaskName '亏了 - *' -ErrorAction SilentlyContinue |
    Select-Object TaskName, State |
    Format-Table -AutoSize |
    Out-String |
    Write-Host

Write-Host '  撤销完成 ✅'
Write-Host ''
