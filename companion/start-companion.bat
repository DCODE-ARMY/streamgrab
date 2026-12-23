@echo off
setlocal
title StreamGrab companion
echo.
echo   StreamGrab companion
echo   --------------------
echo.

call :find_python
if defined PY goto :python_ready

echo   Python 3.11 or later is needed, and it was not found on this PC.
echo.
where winget >nul 2>nul
if errorlevel 1 goto :manual_python
choice /c YN /m "  Install Python now, only for your Windows account"
if errorlevel 2 goto :manual_python
echo.
call winget install --id Python.Python.3.13 --exact --source winget --scope user --accept-package-agreements --accept-source-agreements
call :find_python
if defined PY goto :python_ready
echo.
echo   Python could not be installed automatically.

:manual_python
echo.
echo   Please install Python yourself, then run this file again:
echo     1. Download it from https://www.python.org/downloads/
echo     2. In the installer, tick "Add python.exe to PATH".
echo.
pause
exit /b 1

:python_ready
echo   [1/3] Getting the latest yt-dlp...
%PY% -m pip install --upgrade --quiet --disable-pip-version-check "yt-dlp[default]"
if errorlevel 1 echo         Could not update yt-dlp. Check your internet connection.
echo   [2/3] Checking ffmpeg...
%PY% "%~dp0ffmpeg_setup.py"
echo   [3/3] Starting...
%PY% "%~dp0server.py"
echo.
pause
exit /b

rem Sets PY to a command that runs Python 3.11 or later. The last place is where a fresh install
rem goes, because this window does not see a PATH that changed after it was opened.
:find_python
set "PY="
call :try_python python
call :try_python py -3
for /d %%D in ("%LOCALAPPDATA%\Programs\Python\Python3*") do call :try_python "%%D\python.exe"
exit /b

:try_python
if defined PY exit /b
%* -c "import sys; sys.exit(sys.version_info < (3, 11))" >nul 2>nul
if not errorlevel 1 set PY=%*
exit /b
