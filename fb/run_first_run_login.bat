@echo off
REM ============================================================
REM  One-time first run: opens your Windows Chrome, you log into
REM  Facebook once inside the opened window, then re-run
REM  RUN_ON_WINDOWS.bat (which uses this saved login forever).
REM
REM  Double-click this file (it pauses at the end so errors stay
REM  visible) or run it from cmd:
REM     cd /d %~dp0
REM     run_first_run_login.bat
REM ============================================================
setlocal
cd /d "%~dp0"

if not exist .venv\Scripts\python.exe (
    echo Creating Python venv...
    py -3 -m venv .venv || (echo venv creation failed & pause & exit /b 1)
    .venv\Scripts\python -m pip install --quiet --upgrade pip
    .venv\Scripts\python -m pip install --quiet selenium requests
)

echo Opening Facebook in Chrome - please log in inside the opened window...
.venv\Scripts\python scraper\fb_scrape.py --skip-interactive
echo.
echo If Chrome showed a login page and the script exited with a login notice,
echo that was expected: the login is NOT saved yet. If you already logged in
echo inside that window before it closed, just re-run this file once more.
echo.
pause
endlocal
