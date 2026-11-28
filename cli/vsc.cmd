@echo off
setlocal
set "NODE_BIN=node"
where node >nul 2>&1
if errorlevel 1 (
  if exist "%ProgramFiles%\nodejs\node.exe" set "NODE_BIN=%ProgramFiles%\nodejs\node.exe"
)
"%NODE_BIN%" "%~dp0vsc.mjs" %*
exit /b %ERRORLEVEL%
