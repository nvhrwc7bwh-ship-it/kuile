@echo off
chcp 65001 > nul
title 亏了 - 看门狗

rem ============================================================
rem  亏了 · 本地环境看门狗（计划任务用）
rem ----------------------------------------------------------
rem  [作用] 每 5 分钟被计划任务调一次，检查两个端口：
rem           · 13306  SSH 隧道（连线上 MySQL）
rem           · 3000   本地后端（小程序接口）
rem         掉了就悄悄拉起来。
rem
rem  [为什么用 .bat 而不是直接把命令写进计划任务]
rem    计划任务的 Arguments 里再套一层引号，cmd 会解析错 ——
rem    实测直接写 `node "x.js" > "y.log" 2>&1` 会因为双引号嵌套
rem    变成 MODULE_NOT_FOUND。绕一层 .bat 最稳。
rem
rem  [日志] logs\_watchdog.log
rem ============================================================

set "BACKEND_DIR=%~dp0.."
set "LOG_DIR=%BACKEND_DIR%\logs"

if not exist "%LOG_DIR%" mkdir "%LOG_DIR%"

"%ProgramFiles%\nodejs\node.exe" "%BACKEND_DIR%\scripts\watchdog.js" >> "%LOG_DIR%\_watchdog.log" 2>&1

exit /b 0
