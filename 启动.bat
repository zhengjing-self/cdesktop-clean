@echo off
chcp 65001 >nul 2>nul
setlocal enabledelayedexpansion
cd /d "%~dp0"

title C 盘空间分析器
echo.
echo    C 盘空间分析器
echo    ---------------------------------------------
echo.

rem ── 1. 检查 Node.js ───────────────────────────────────────
where node >nul 2>nul
if errorlevel 1 goto NO_NODE

for /f "delims=" %%v in ('node -v 2^>nul') do set "NODE_VERSION=%%v"
if not defined NODE_VERSION goto NO_NODE
for /f "tokens=1 delims=v." %%a in ("%NODE_VERSION%") do set "NODE_MAJOR=%%a"
if not defined NODE_MAJOR goto NO_NODE
if %NODE_MAJOR% LSS 20 goto NODE_OLD
echo    [1/3] Node.js %NODE_VERSION%

rem ── 2. 检查依赖 ───────────────────────────────────────────
if not exist "node_modules\electron\dist\electron.exe" goto NO_DEPS
echo    [2/3] 依赖已就绪

goto LAUNCH

rem ── 启动 ─────────────────────────────────────────────────
:LAUNCH
echo    [3/3] 正在启动，窗口将在数秒内出现...
echo.
rem 清除可能干扰 Electron 的变量，避免退化为纯 Node 模式
set "ELECTRON_RUN_AS_NODE="
start "" "node_modules\electron\dist\electron.exe" "%CD%"
exit /b 0

rem ── 异常分支 ─────────────────────────────────────────────
:NO_NODE
echo    [缺少环境] 未检测到 Node.js
echo.
echo    本工具以 Electron 运行，需要 Node.js 20 或更高版本。
echo.
echo     下载地址  https://nodejs.org/zh-cn/download
echo     安装时请勾选 "Add to PATH"，装完重新双击本文件即可。
echo.
echo    如果已经安装却仍提示缺失，请先关闭并重新打开本窗口。
echo.
pause
exit /b 1

:NODE_OLD
echo    [版本过低] 当前 Node.js %NODE_VERSION%，需要 20 或更高版本
echo.
echo     下载地址  https://nodejs.org/zh-cn/download
echo.
pause
exit /b 1

:NO_DEPS
echo    [2/3] 依赖未安装，首次运行需要先安装
echo.
where npm >nul 2>nul
if errorlevel 1 goto NO_NPM
echo    依赖约 300 MB，耗时 1-3 分钟，需要联网。
echo.
choice /c yn /n /m "> 现在安装吗？[Y/n] "
if errorlevel 2 goto DEPS_HINT
echo.
echo    正在安装依赖，请勿关闭窗口，结束后会自动启动
echo.
call npm install --no-audit --no-fund
if errorlevel 1 goto INSTALL_FAIL
if not exist "node_modules\electron\dist\electron.exe" goto INSTALL_FAIL
echo.
echo    安装完成。
echo.
goto LAUNCH

:NO_NPM
echo    检测到 Node.js，但未找到 npm，通常说明安装不完整。
echo    请重新安装 Node.js 后重试：https://nodejs.org/zh-cn/download
echo.
pause
exit /b 1

:INSTALL_FAIL
echo.
echo    依赖安装失败。常见原因：网络不通、代理未配置、磁盘空间不足。
echo.
echo    可手动执行：npm install --registry=https://registry.npmmirror.com
echo.
pause
exit /b 1

:DEPS_HINT
echo.
echo    已取消。准备好后可在本目录执行：
echo      npm install
echo    随后再次双击本文件启动。
echo.
pause
exit /b 1
