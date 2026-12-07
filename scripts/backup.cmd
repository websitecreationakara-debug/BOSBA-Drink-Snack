@echo off
REM Wrapper invoked by the "BosbaDrinkSnack-DailyBackupCheck" Windows Scheduled Task.
REM Sets PATH so node/npx resolve under the task's environment, then runs the
REM backup and appends all output (with a timestamp) to D:\Backups\bosba-drink-snack\backup.log.
set "PATH=C:\Program Files\nodejs;%PATH%"
cd /d "D:\Website\Ecommerce Website\BOSBA Drink Snack"
REM Pin the Cloudflare account via API token (see .env.deploy) so this doesn't
REM silently break if `wrangler login`'s ambient session gets switched to a
REM different project's account (e.g. LOKA) between scheduled runs.
for /f "usebackq tokens=1,* delims==" %%a in (".env.deploy") do set "%%a=%%b"
if not exist "D:\Backups\bosba-drink-snack" mkdir "D:\Backups\bosba-drink-snack"
echo. >> "D:\Backups\bosba-drink-snack\backup.log"
echo ===== %DATE% %TIME% ===== >> "D:\Backups\bosba-drink-snack\backup.log"
call npm run backup:auto >> "D:\Backups\bosba-drink-snack\backup.log" 2>&1
