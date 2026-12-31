@echo off
setlocal
rem Switch to UTF-8 and run this file again: cmd misreads Chinese lines if the code page changes midway.
if not defined WISHBOARD_UTF8 (
  set "WISHBOARD_UTF8=1"
  chcp 65001 >nul
  cmd /d /s /c ^""%~f0" %*^"
  exit /b
)
if not exist "%~dp0bin\wish.js" (
  echo 请先解压：右键压缩包，选“全部解压缩”，再到解压出来的文件夹里双击“打开看板”。
  pause
  exit /b 1
)
where node >nul 2>&1
if errorlevel 1 if exist "%ProgramFiles%\nodejs\node.exe" set "PATH=%ProgramFiles%\nodejs;%PATH%"
set "ready="
node -e "process.exit(parseInt(process.versions.node)<20?1:0)" >nul 2>&1 && set "ready=1"
if not defined ready (
  echo 还差 Node.js 20 或更新的版本。
  echo 按任意键打开下载页，下载长期支持版（LTS），一路点“下一步”，装好后再双击“打开看板”。
  pause >nul
  rundll32.exe url.dll,FileProtocolHandler https://nodejs.org/zh-cn/download
  exit /b 1
)
if "%~1"=="" (
  node "%~dp0bin\wish.js" ui
) else (
  node "%~dp0bin\wish.js" ui import "%~f1"
)
if errorlevel 1 pause
