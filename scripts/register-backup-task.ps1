# One-time setup: registers the BOSBA Drink Snack D1 + source backup as a Windows
# Scheduled Task. Run this once (as the Demo user, no admin rights needed).
#
# Triggers weekly on Saturday at 3:00 AM, matching the other sites' (and
# NOVA POS's) backup day. backup.mjs --auto still skips if the newest dump
# is < 6.5 days old, which is harmless here (a week apart always clears that)
# but guards against a double-run if this is ever triggered twice in a row.
#
# "Run only when user is logged on" - no password is stored, but the task
# is skipped for that week if the machine is off or logged out at trigger
# time (it will just run next Saturday).

$TaskName = "BosbaDrinkSnack-DailyBackupCheck"
$ScriptPath = "D:\Website\Ecommerce Website\BOSBA Drink Snack\scripts\backup.cmd"

$Action = New-ScheduledTaskAction -Execute $ScriptPath

$Trigger = New-ScheduledTaskTrigger -Weekly -DaysOfWeek Saturday -At 3:00AM

$Settings = New-ScheduledTaskSettingsSet `
  -StartWhenAvailable `
  -DontStopOnIdleEnd `
  -ExecutionTimeLimit (New-TimeSpan -Hours 1)

Register-ScheduledTask -TaskName $TaskName `
  -Action $Action `
  -Trigger $Trigger `
  -Settings $Settings `
  -Description "Weekly (Saturday) D1 database export + source snapshot for BOSBA Drink Snack, saved to D:\Backups\bosba-drink-snack" `
  -Force

Write-Output "Registered scheduled task '$TaskName' - runs Saturdays at 3:00 AM."
