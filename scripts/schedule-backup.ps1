# Registers the daily DayTrail backup for the signed-in Windows user. Run again to update it.
# Remove it with: Unregister-ScheduledTask -TaskName 'DayTrail Backup'
$ErrorActionPreference = 'Stop'
$project = Split-Path -Parent $PSScriptRoot
$node = (Get-Command node.exe).Source
# conhost --headless keeps a console window from appearing.
$action = New-ScheduledTaskAction -Execute 'conhost.exe' -WorkingDirectory $project `
  -Argument "--headless `"$node`" --import tsx src/scripts/backup.ts --scheduled"
$trigger = New-ScheduledTaskTrigger -Daily -At '21:00'
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries `
  -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 2)
Register-ScheduledTask -TaskName 'DayTrail Backup' -Description 'Daily copy of DayTrail data and photos to this computer' `
  -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Get-ScheduledTask -TaskName 'DayTrail Backup' | Get-ScheduledTaskInfo | Select-Object TaskName, NextRunTime
