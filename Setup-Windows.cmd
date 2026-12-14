@echo off
setlocal EnableExtensions DisableDelayedExpansion
chcp 65001 >nul
pushd "%~dp0" || exit /b 1
node -e "if (Number(process.versions.node.split('.')[0]) < 24) process.exit(1)"
if errorlevel 1 (
  echo Install Node.js 24 or later.
  if /i not "%~1"=="--no-pause" pause
  exit /b 1
)
node tools\setup.mjs
set "result=%errorlevel%"
popd
if /i not "%~1"=="--no-pause" pause
exit /b %result%
