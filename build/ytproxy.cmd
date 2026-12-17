@echo off
setlocal
set ELECTRON_RUN_AS_NODE=1
"%~dp0ytProxy.exe" "%~dp0resources\app\bin\ytproxy.js" %*
exit /b %ERRORLEVEL%
