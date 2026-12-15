@echo off
setlocal
chcp 65001 >nul
where node >nul 2>&1
if errorlevel 1 (
  echo 请先到 https://nodejs.org/ 安装 Node.js 长期支持版，再重新双击打开看板。
  pause
  exit /b 1
)
if "%~1"=="" (
  node "%~dp0bin\wish.js" ui
) else (
  node "%~dp0bin\wish.js" ui import "%~f1"
)
if errorlevel 1 pause
