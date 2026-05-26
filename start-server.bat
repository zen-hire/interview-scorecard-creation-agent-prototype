@echo off
setlocal
set "PATH=C:\Program Files\nodejs;C:\Windows\System32;C:\Windows;C:\Windows\System32\Wbem"
rem Node 22+ flag — fall back to the Windows certificate store when validating
rem TLS certificates. Fixes UNABLE_TO_VERIFY_LEAF_SIGNATURE errors caused by
rem corporate VPNs / antivirus / endpoint protection doing TLS inspection
rem with a CA Node's bundled list doesn't recognize.
set "NODE_OPTIONS=--use-system-ca"
cd /d "%~dp0"
call npm run dev:server
