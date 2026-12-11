@echo off
cd /d "%~dp0"
set "HOST=127.0.0.1"
call npm.cmd start
pause
