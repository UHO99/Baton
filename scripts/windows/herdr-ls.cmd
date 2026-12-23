@echo off
cd /d "%~dp0..\.."
if not exist logs mkdir logs
set HC=%LOCALAPPDATA%\Programs\herdr-core\hc.exe
"%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe" ls > logs\herdr-ls.json 2>&1
"%LOCALAPPDATA%\Programs\herdr-app\herdr-app.exe" commands > logs\herdr-help.txt 2>&1
"%HC%" --help > logs\hc-help.txt 2>&1
"%HC%" ls >> logs\hc-help.txt 2>&1
"%HC%" agent --help >> logs\hc-help.txt 2>&1
"%HC%" wait --help >> logs\hc-help.txt 2>&1
