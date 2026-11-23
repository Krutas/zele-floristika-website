@echo off
REM ============================================================
REM  Main pipeline: scrape -> import to portable DB -> download
REM  media -> export website_latest.json
REM
REM  First time: log into Facebook once via run_first_run_login.bat
REM  Then this file does the whole collection unattended.
REM ============================================================
setlocal
cd /d "%~dp0"

if not exist .venv\Scripts\python.exe (
    echo Creating Python venv...
    py -3 -m venv .venv || (echo venv creation failed & pause & exit /b 1)
    .venv\Scripts\python -m pip install --quiet --upgrade pip
    .venv\Scripts\python -m pip install --quiet selenium requests
)

echo [1/4] Scraping Facebook page 61558847143511 ...
.venv\Scripts\python scraper\fb_scrape.py --skip-interactive
if errorlevel 1 (
    echo.
    echo [!] Scrape failed. If the message says a login is needed, run
    echo     run_first_run_login.bat once, log into Facebook, then re-run this file.
    pause
    exit /b 1
)

echo [2/4] Importing into portable DB (db\facebook_page.db) ...
.venv\Scripts\python scraper\fb_import.py export\scrape_latest.json
if errorlevel 1 goto :fail

echo [3/4] Downloading media (images/videos) ...
.venv\Scripts\python scraper\fb_media.py

echo [4/4] Exporting website feed ...
.venv\Scripts\python scraper\fb_export.py

echo.
echo Done. Website feed: export\website_latest.json   Portable DB: db\facebook_page.db
pause
endlocal
exit /b 0

:fail
echo.
echo [!] Pipeline failed at the import step. Check the messages above.
pause
exit /b 1
