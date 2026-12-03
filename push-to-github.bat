@echo off
cd /d "%~dp0"
echo === Save YMP to GitHub ===
git status --short
echo.
set "MSG="
set /p "MSG=What did you change? (Enter = Update): "
if "%MSG%"=="" set "MSG=Update"
git add -A
git commit -q -m "%MSG%" || echo Nothing new to commit.
echo Getting changes from GitHub...
git pull --no-rebase --no-edit -X ours origin main
git push -u origin main
if errorlevel 1 (echo. & echo PUSH FAILED - copy the text above and send it to Claude.) else (echo. & echo DONE!)
pause
