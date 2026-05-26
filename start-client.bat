@echo off
setlocal
set "PATH=C:\Program Files\nodejs;C:\Windows\System32;C:\Windows;C:\Windows\System32\Wbem"
cd /d "%~dp0"
call npm run dev:client
