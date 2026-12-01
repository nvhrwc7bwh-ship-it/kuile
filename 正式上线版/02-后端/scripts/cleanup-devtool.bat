@echo off
chcp 65001 > nul
title 亏了 · 开发工具面板 · 一键清理

rem ============================================================
rem  亏了 · 开发工具面板 —— 一键清理干净
rem ----------------------------------------------------------
rem  [作用] 把内部测试面板的所有痕迹从数据库里抹掉
rem         并且删掉 devtool 文件夹
rem
rem  [会清掉什么]
rem     · 所有测试账号（usr_test_% 且 user_type='test'）
rem     · 这些账号名下的所有数据（Flag / 打卡 / 见证 / 通知 / 会话 …）
rem     · test_account / test_asset 两张表
rem     · user 表上的 user_type 列
rem     · devtool/ 文件夹（源码）
rem
rem  [不会碰什么]
rem     · 真实用户（一个都不会删）
rem     · 押金逻辑 / 状态机 / 登录鉴权 / 接口 / 数据库业务逻辑
rem     · 小程序前端（一行都不用改）
rem
rem  [⚠️ 手动的事]
rem     COS 上的测试图片删不掉（那是文件存储）——
rem     请自己到腾讯云 COS 控制台按 devtool/ 前缀批量删。
rem ============================================================

set "BACKEND=e:\9.小程序自己做\02-立了\正式上线版\02-后端"
set "DEVTOOL=%BACKEND%\devtool"

echo ============================================================
echo   亏了 · 开发工具面板 一键清理
echo ============================================================
echo.
echo   要删的东西:
echo     1. 数据库里的全部测试账号 + 它们的全部数据
echo     2. test_account / test_asset 两张表
echo     3. user 表上的 user_type 列
echo     4. %DEVTOOL%
echo.
echo   真实用户【一个都不会删】。
echo.

choice /C YN /N /M "确认清理？(Y/N)"
if errorlevel 2 goto :cancel

echo.
echo [1/2] 清理数据库…
cd /d "%BACKEND%"
node scripts/cleanup-devtool.js
if errorlevel 1 (
  echo.
  echo [错误] 数据库清理失败 —— 面板文件仍然保留，先处理上面的报错。
  pause
  exit /b 1
)

echo.
echo [2/2] 删除面板源码…
if exist "%DEVTOOL%" (
  rmdir /s /q "%DEVTOOL%"
  echo       已删除 %DEVTOOL%
) else (
  echo       面板源码本来就不在，跳过。
)

echo.
echo ============================================================
echo   清理完成
echo ------------------------------------------------------------
echo   ✅ 数据库：测试账号 / 测试表 / user_type 列 已清除
echo   ✅ 代码：devtool/ 文件夹已删除
echo   ✅ 业务：src/ 与 03-小程序前端/ 一行都没动过
echo.
echo   ⚠️ 还需要你手动做的:
echo      · 到 COS 控制台按 devtool/ 前缀删掉测试图片
echo      · 到 .env 里删掉 DEVTOOL_ENABLED / DEVTOOL_PASSWORD 两行
echo      · 重启业务后端（pm2 restart kuile-api）
echo ============================================================
echo.
pause
exit /b 0

:cancel
echo.
echo 已取消，什么都没删。
pause
exit /b 0
