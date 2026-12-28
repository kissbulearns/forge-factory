# Forge Factory runtime script: manages the factory's OWN scheduled tasks, and nothing else.
# Input: one JSON object on stdin. Output: one JSON object on stdout.
# Every task is in a \ForgeFactory\...\ folder, is named forge-<catalog id>, and runs as the account running this
# script (the worker) with S4U, so no password is stored. It never touches IIS, app pools or any other task.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'

function Done($obj) { $obj | ConvertTo-Json -Compress -Depth 6; exit 0 }
function Fail($msg) { Done @{ ok = $false; error = [string]$msg } }

try { $Spec = [Console]::In.ReadToEnd() | ConvertFrom-Json } catch { Fail 'The input is not a JSON object.' }

$folder = [string]$Spec.folder
$name = [string]$Spec.name
if ($folder -notmatch '^\\ForgeFactory\\([A-Za-z0-9 _-]+\\)*$') { Fail "Refused: task folder '$folder' is not a Forge Factory folder." }
if ($name -notmatch '^forge-[a-z0-9][a-z0-9-]{0,62}$') { Fail "Refused: task name '$name' is not a Forge Factory task name." }

function Get-Ours { Get-ScheduledTask -TaskPath $folder -TaskName $name -ErrorAction SilentlyContinue }

function Get-Listener([int]$port) {
  if (-not $port) { return $null }
  $c = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $c) { return $null }
  $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
  @{ pid = [int]$c.OwningProcess; name = [string]$p.Name; commandLine = [string]$p.CommandLine; executablePath = [string]$p.ExecutablePath }
}

function Get-Status {
  $t = Get-Ours
  $s = @{ ok = $true; exists = $false }
  if ($t) {
    $i = $t | Get-ScheduledTaskInfo
    $s.exists = $true
    $s.state = [string]$t.State
    $s.principal = [string]$t.Principal.UserId
    $s.logonType = [string]$t.Principal.LogonType
    $s.lastRunTime = if ($i.LastRunTime -and $i.LastRunTime.Year -gt 2000) { $i.LastRunTime.ToString('o') } else { '' }
    $s.nextRunTime = if ($i.NextRunTime) { $i.NextRunTime.ToString('o') } else { '' }
    $s.lastResult = [int64]$i.LastTaskResult
    $s.missedRuns = [int]$i.NumberOfMissedRuns
    $s.triggers = @($t.Triggers | ForEach-Object { $_.CimClass.CimClassName -replace '^MSFT_Task', '' -replace 'Trigger$', '' })
    $s.bootTrigger = $s.triggers -contains 'Boot'
  }
  if ($Spec.port) { $s.listener = Get-Listener ([int]$Spec.port) }
  $s
}

function New-Triggers {
  $sc = $Spec.schedule
  if ($Spec.kind -eq 'service') {
    # A watchdog: every 5 minutes the task starts the service if it is not running (IgnoreNew), so it also
    # comes back after a crash, and after a reboot even when the boot trigger could not be added.
    return @(New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes 5))
  }
  # 'startup' gets only the boot trigger, added by the caller.
  if (-not $sc -or $sc.type -eq 'none' -or $sc.type -eq 'startup') { return @() }
  $at = [datetime]::ParseExact([string]$sc.at, 'HH:mm', $null)
  switch ([string]$sc.type) {
    'daily' { return @(New-ScheduledTaskTrigger -Daily -At $at) }
    'weekly' { return @(New-ScheduledTaskTrigger -Weekly -DaysOfWeek ([string[]]$sc.days) -At $at) }
    'minutes' { return @(New-ScheduledTaskTrigger -Once -At (Get-Date).Date -RepetitionInterval (New-TimeSpan -Minutes ([int]$sc.every))) }
  }
  Fail "Unknown schedule type '$($sc.type)'."
}

try {
  switch ([string]$Spec.op) {
    'status' { Done (Get-Status) }

    'register' {
      $action = New-ScheduledTaskAction -Execute ([string]$Spec.execute) -Argument ([string]$Spec.arguments) -WorkingDirectory ([string]$Spec.workingDirectory)
      $user = '{0}\{1}' -f $env:USERDOMAIN, $env:USERNAME
      $principal = New-ScheduledTaskPrincipal -UserId $user -LogonType S4U -RunLevel Limited
      if ($Spec.kind -eq 'service') {
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable -RestartCount 3 -RestartInterval (New-TimeSpan -Minutes 1)
      } else {
        $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit (New-TimeSpan -Minutes ([int]$Spec.timeLimitMinutes)) -MultipleInstances IgnoreNew -StartWhenAvailable
      }
      # @() matters: a function returning one trigger hands back the trigger itself, which has no Count.
      $triggers = @(New-Triggers)
      $reg = @{ TaskPath = $folder; TaskName = $name; Action = $action; Principal = $principal; Settings = $settings; Description = [string]$Spec.description; Force = $true }
      $wantBoot = $Spec.kind -eq 'service' -or ($Spec.schedule -and $Spec.schedule.type -eq 'startup')
      $bootError = ''
      $registered = $false
      if ($wantBoot) {
        $boot = New-ScheduledTaskTrigger -AtStartup
        $boot.Delay = 'PT1M'
        try {
          Register-ScheduledTask @reg -Trigger (@($triggers) + $boot) -ErrorAction Stop | Out-Null
          $registered = $true
        } catch {
          # A boot trigger needs an administrator. Without one, the worker starts the task after a boot.
          $bootError = $_.Exception.Message
        }
      }
      if (-not $registered) {
        if ($triggers.Count -gt 0) { $reg.Trigger = $triggers }
        Register-ScheduledTask @reg | Out-Null
      }
      if ($Spec.enabled -eq $false) { Disable-ScheduledTask -TaskPath $folder -TaskName $name | Out-Null }
      $s = Get-Status
      if ($bootError) { $s.bootTriggerError = $bootError }
      Done $s
    }

    'unregister' {
      if (Get-Ours) {
        Stop-ScheduledTask -TaskPath $folder -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskPath $folder -TaskName $name -Confirm:$false
      }
      Done (Get-Status)
    }

    'enable' { if (-not (Get-Ours)) { Fail 'The task is not registered.' }; Enable-ScheduledTask -TaskPath $folder -TaskName $name | Out-Null; Done (Get-Status) }
    'disable' { if (-not (Get-Ours)) { Fail 'The task is not registered.' }; Disable-ScheduledTask -TaskPath $folder -TaskName $name | Out-Null; Done (Get-Status) }

    'start' {
      if (-not (Get-Ours)) { Fail 'The task is not registered.' }
      Enable-ScheduledTask -TaskPath $folder -TaskName $name | Out-Null
      Start-ScheduledTask -TaskPath $folder -TaskName $name
      $wait = if ($Spec.waitSeconds) { [int]$Spec.waitSeconds } else { 3 }
      Start-Sleep -Seconds $wait
      Done (Get-Status)
    }

    'stop' {
      if (-not (Get-Ours)) { Fail 'The task is not registered.' }
      Disable-ScheduledTask -TaskPath $folder -TaskName $name | Out-Null
      Stop-ScheduledTask -TaskPath $folder -TaskName $name -ErrorAction SilentlyContinue
      Start-Sleep -Seconds 2
      $stopped = $null
      $l = Get-Listener ([int]$Spec.port)
      # The task's own process tree may leave the server process behind. Stop it only if it is provably ours:
      # its command line or executable is inside this application's published folder.
      if ($l -and $Spec.ownPath) {
        $own = ([string]$Spec.ownPath).TrimEnd('\').ToLowerInvariant() + '\'
        if ($l.commandLine.ToLowerInvariant().Contains($own) -or $l.executablePath.ToLowerInvariant().StartsWith($own)) {
          Stop-Process -Id $l.pid
          $stopped = $l.pid
          Start-Sleep -Seconds 1
        }
      }
      $s = Get-Status
      $s.stoppedPid = $stopped
      Done $s
    }

    default { Fail "Unknown operation '$($Spec.op)'." }
  }
} catch {
  Fail $_.Exception.Message
}
