@echo off
chcp 65001 > nul
title 亏了 · 停止本地服务

rem ============================================================
rem  亏了 · 停止本地调试环境
rem ----------------------------------------------------------
rem  [作用] 关掉隧道和后端, 释放 13306 和 3000 两个端口。
rem
rem  [怎么用] 双击本文件。
rem
rem  [安全] 只杀自己起的进程, 不碰别的：
rem         · cmd 窗口 —— 标题含「隧道」或「后端」
rem         · ssh.exe   —— 命令行含 13306 转发
rem         · node.exe  —— 监听 3000 端口的那个
rem
rem  [数据会丢吗] 不会。数据全在线上数据库里, 这里只是接口服务。
rem ============================================================

echo ============================================================
echo   亏了 · 停止本地服务
echo ============================================================
echo.

rem ---------- ① 关标题带「隧道」/「后端」的 cmd 窗口 ----------
echo [1/3] 关闭隧道和后端的命令行窗口 ...
powershell -NoProfile -Command ^
  "$procs = Get-Process cmd -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like '*隧道*' -or $_.MainWindowTitle -like '*后端*' }; if ($procs) { $procs | ForEach-Object { Write-Host ('  · 关闭: ' + $_.MainWindowTitle); $_.CloseMainWindow() | Out-Null }; Start-Sleep -Seconds 1 } else { Write-Host '  [跳过] 没找到相关窗口' }"

rem ---------- ② 杀 ssh 隧道进程（命令行含 13306 转发）----------
echo [2/3] 结束 SSH 隧道进程 ...
powershell -NoProfile -Command ^
  "$procs = Get-CimInstance Win32_Process -Filter \"Name='ssh.exe'\" -ErrorAction SilentlyContinue | Where-Object { $_.CommandLine -like '*13306*' }; if ($procs) { $procs | ForEach-Object { Write-Host ('  · 结束 ssh PID ' + $_.ProcessId); Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } } else { Write-Host '  [跳过] 没找到隧道进程' }"

rem ---------- ③ 杀监听 3000 端口的 node 进程 ----------
echo [3/3] 结束本地后端进程 ...
powershell -NoProfile -Command ^
  "$pids = (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue).OwningProcess | Select-Object -Unique; if ($pids) { $pids | ForEach-Object { Write-Host ('  · 结束 node PID ' + $_); Stop-Process -Id $_ -Force -ErrorAction SilentlyContinue } } else { Write-Host '  [跳过] 没找到后端进程' }"

echo.
ping -n 2 127.0.0.1 > nul

rem ---------- ④ 确认端口已释放 ----------
echo.
echo [检查] 端口状态 ...
powershell -NoProfile -Command ^
  "$t = Get-NetTCPConnection -LocalPort 13306 -State Listen -ErrorAction SilentlyContinue; $b = Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue; Write-Host ('  13306 (隧道): ' + $(if ($t) { '还在监听' } else { '已释放' })); Write-Host ('  3000  (后端): ' + $(if ($b) { '还在监听' } else { '已释放' }))"

echo.
echo ============================================================
echo   已停止。下次开工双击 0-一键启动.bat 就行。
echo ============================================================
echo.
pause
