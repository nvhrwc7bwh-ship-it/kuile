@echo off
chcp 65001 > nul
title 亏了 · 一键启动本地环境

rem ============================================================
rem  亏了 · 一键启动本地调试环境
rem ----------------------------------------------------------
rem  [作用] 一条命令搞定全部：
rem           1. 开 SSH 隧道   (窗口 A)
rem           2. 开本地后端   (窗口 B)
rem           3. 跑自测脚本   (几秒后自动出结果)
rem
rem  [怎么用] 双击本文件, 等 20 秒左右, 看最后的结果。
rem
rem  [幂等] 已经跑着的部分会跳过, 所以可以放心重复双击。
rem
rem  [怎么停] 双击 3-停止本地服务.bat
rem
rem  [注意] 窗口 A 和 B 开完就不能关 ——
rem         关了隧道, 后端就连不上数据库；
rem         关了后端, 小程序就报「网络连接失败」。
rem ============================================================

set "SCRIPT_DIR=%~dp0"
set "BACKEND_DIR=e:\9.小程序自己做\02-立了\正式上线版\02-后端"

echo ============================================================
echo   亏了 · 一键启动本地环境
echo ============================================================
echo.

rem ============================================================
rem  [1/3] SSH 隧道
rem ============================================================
echo [1/3] 检查 SSH 隧道 ...
powershell -NoProfile -Command ^
  "if (Get-NetTCPConnection -LocalPort 13306 -State Listen -ErrorAction SilentlyContinue) { Write-Host '  [跳过] 隧道已在运行 (端口 13306)'; exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
  echo       隧道没在跑, 正在启动 ...
  start "亏了 - 隧道(别关)" "%SCRIPT_DIR%1-开隧道.bat"
  set /a WAITED=0
  :WAIT_TUNNEL
  powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 13306 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>&1
  if not errorlevel 1 goto :TUNNEL_OK
  set /a WAITED+=1
  if !WAITED! GEQ 30 (
    echo   [!] 等了 30 秒隧道还没起来。
    echo       请看「亏了 - 隧道」那个窗口里的报错。
    echo       常见原因：首次连接要手动输密码, 或者公钥没配好。
    echo.
    pause
    exit /b 1
  )
  ping -n 2 127.0.0.1 > nul
  goto :WAIT_TUNNEL
)
:TUNNEL_OK
echo       [OK] 隧道就绪 (本机 13306)

rem ============================================================
rem  [2/3] 本地后端
rem ============================================================
echo [2/3] 检查本地后端 ...
powershell -NoProfile -Command ^
  "if (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue) { Write-Host '  [跳过] 本地后端已在运行 (端口 3000)'; exit 0 } else { exit 1 }" >nul 2>&1
if errorlevel 1 (
  echo       后端没在跑, 正在启动 ...
  start "亏了 - 本地后端(别关)" "%SCRIPT_DIR%2-开后端.bat"
  set /a WAITED=0
  :WAIT_BACKEND
  powershell -NoProfile -Command "if (Get-NetTCPConnection -LocalPort 3000 -State Listen -ErrorAction SilentlyContinue) { exit 0 } else { exit 1 }" >nul 2>&1
  if not errorlevel 1 goto :BACKEND_OK
  set /a WAITED+=1
  if !WAITED! GEQ 40 (
    echo   [!] 等了 40 秒后端还没起来。
    echo       请看「亏了 - 本地后端」那个窗口里的报错。
    echo.
    pause
    exit /b 1
  )
  ping -n 2 127.0.0.1 > nul
  goto :WAIT_BACKEND
)
:BACKEND_OK
echo       [OK] 后端就绪 (本机 3000)

rem ============================================================
rem  [3/3] 自测
rem ============================================================
echo [3/3] 跑自测脚本 ...
echo.
rem 用 ping 代替 timeout —— timeout 在某些 PowerShell 环境下会被抢
ping -n 3 127.0.0.1 > nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%BACKEND_DIR%\test-local.ps1"

echo.
echo ============================================================
echo   搞定！现在可以打开微信开发者工具了。
echo.
echo   窗口 A（隧道）和窗口 B（后端）别关。
echo   要停的话，双击 3-停止本地服务.bat
echo ============================================================
echo.
pause
