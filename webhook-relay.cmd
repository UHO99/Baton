@echo off
chcp 65001 >nul
rem GitHub 웹훅 중계만 따로 띄운다. (.env의 WEBHOOK_PROXY_URL → http://localhost:4310/github/webhook)
cd /d "%~dp0"
node scripts\webhook-relay.mjs
pause
