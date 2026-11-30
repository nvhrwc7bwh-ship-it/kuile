@echo off
chcp 65001 > nul
title SSH 隧道 -- 别关这个窗口, 关了就断

rem ============================================================
rem  亏了 · 一键开隧道
rem ----------------------------------------------------------
rem  [作用] 把本机 13306 端口接到服务器 3306 (MySQL)
rem         让你电脑上的本地后端能连到线上那个数据库
rem
rem  [为什么需要它]
rem         服务器的 MySQL 只监听它自己 (127.0.0.1),
rem         公网上 [没有] 开 3306 端口。
rem         隧道借用已加密的 SSH 连接来传输 -- 安全,
rem         不用改服务器任何配置, 也不用开任何公网端口。
rem
rem  [成功后这个窗口会卡住不动]
rem         这是正常的, -N 的意思就是只开隧道, 不给你 shell。
rem         窗口卡住 = 隧道通了。
rem
rem  [怎么关] 直接关窗口 / 按 Ctrl+C
rem ============================================================

set "GIT_SSH=D:\1、Software\Git\usr\bin\ssh.exe"
set "SSH_KEY=%USERPROFILE%\.ssh\id_ed25519"

if not exist "%GIT_SSH%" (
  echo [错误] 找不到 Git 自带的 ssh: %GIT_SSH%
  echo.
  echo 你的 Git 装在别的地方吗? 用这条找一下:
  echo    where /R D:\ ssh.exe
  echo.
  pause
  exit /b 1
)

if not exist "%SSH_KEY%" (
  echo [错误] 找不到 SSH 私钥: %SSH_KEY%
  echo.
  echo 请先照着 一次性-服务器免密登录.txt 做一遍免密配置。
  echo.
  pause
  exit /b 1
)

echo ============================================================
echo   亏了 · SSH 隧道
echo ============================================================
echo   本机 13306  --加密隧道--^>  服务器 3306 (MySQL)
echo   服务器: 203.195.180.12    用户: ubuntu
echo.
echo   [成功标志] 本窗口卡住不动, 没有新输出
echo   (用私钥免密登录, 不会问密码)
echo ============================================================
echo.

"%GIT_SSH%" -i "%SSH_KEY%" -o IdentitiesOnly=yes -o ServerAliveInterval=30 -o ServerAliveCountMax=3 -N -L 13306:127.0.0.1:3306 ubuntu@203.195.180.12

echo.
echo [隧道已断开]
echo 如果是意外断开, 重新双击本文件即可。
echo.
pause
