@echo off
chcp 65001 >nul
setlocal
echo ================================================
echo  dsh-workspace-vfs - INSTALL / REPAIR
echo.
echo  DSH MUST BE FULLY QUIT before this runs.
echo  Tray -^> Quit, and make sure no process is left.
echo ================================================
echo.
call :findnode
if not defined NODE_EXE goto nonode
"%NODE_EXE%" "%~dp0tools\install.mjs" %*
echo.
echo exit code: %ERRORLEVEL%
echo.
pause
exit /b 0

:findnode
set "NODE_EXE="
where node >nul 2>nul && set "NODE_EXE=node"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
exit /b 0

:nonode
echo [ERROR] no node.exe found (neither on PATH nor in the DSH runtime).
pause
exit /b 1
