@echo off
setlocal
cd /d "%~dp0"
set "SALA_NODE=node.exe"
where node.exe >nul 2>nul
if errorlevel 1 set "SALA_NODE=%USERPROFILE%\.cache\codex-runtimes\codex-primary-runtime\dependencies\node\bin\node.exe"
"%SALA_NODE%" preparar-acesso.mjs
if errorlevel 1 (
  pause
  exit /b 1
)
"%SALA_NODE%" server.mjs
if errorlevel 1 pause
