@echo off
rem 本文件在仓库里是 UTF-8；打安装包时转成 GBK（中文 Windows 的默认编码），cmd 读 UTF-8 批处理会把中文行切坏
title 复刻工坊
cd /d "%~dp0"

rem 便携版的数据和工具固定在安装目录，不继承其它项目或系统的覆盖路径。
if not defined REMAKE_DATA set "REMAKE_DATA=%~dp0data"
if exist "%~dp0bin\ffmpeg.exe" set "FFMPEG_PATH=%~dp0bin\ffmpeg.exe"
if exist "%~dp0bin\ffprobe.exe" set "FFPROBE_PATH=%~dp0bin\ffprobe.exe"
set "PATH=%~dp0runtime;%~dp0bin;%PATH%"

rem 优先用安装包里自带的 Node；开发时用电脑上装的 Node
set "NODE=%~dp0runtime\node.exe"
if not exist "%NODE%" (
  where node >nul 2>nul
  if errorlevel 1 (
    echo 没有找到 Node.js。请用完整的安装包，或者先安装 Node.js 22 以上版本：https://nodejs.org/
    pause
    exit /b 1
  )
  set "NODE=node"
)

if not exist "web\dist\index.html" (
  echo 网页文件不全。请重新解压完整的安装包。
  pause
  exit /b 1
)

if not defined OPEN_BROWSER set OPEN_BROWSER=1
if "%OPEN_BROWSER%"=="0" (echo 正在启动复刻工坊。) else (echo 正在启动复刻工坊，浏览器会自动打开。)
echo 用的时候不要关掉这个窗口；关掉它，复刻工坊就停了。
echo.
"%NODE%" server\index.mjs
echo.
echo 复刻工坊已停止。
if not "%OPEN_BROWSER%"=="0" pause
