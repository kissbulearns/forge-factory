# Read-only inventory of IIS and Task Scheduler. Emits one JSON document on stdout.
# Every cmdlet here is a Get-*; nothing is started, stopped, recycled or changed.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
# Input on stdin: {"taskAuthors": ["DOMAIN\*", ...]}. When given, only tasks whose author matches one of them
# (-like, case-insensitive) are read; the others are counted and nothing else about them is collected.
# Tasks under one of "taskFolders" (the factory's own folder) are always read: tasks registered by a script have no author.
$taskAuthors = @()
$taskFolders = @()
try {
  $in = [Console]::In.ReadToEnd() | ConvertFrom-Json
  if ($in.taskAuthors) { $taskAuthors = @($in.taskAuthors | ForEach-Object { [string]$_ }) }
  if ($in.taskFolders) { $taskFolders = @($in.taskFolders | ForEach-Object { [string]$_ }) }
} catch { }
function Is-Ours($task) {
  if (-not $taskAuthors.Count) { return $true }
  foreach ($f in $taskFolders) { if ([string]$task.TaskPath -like "$f*") { return $true } }
  foreach ($p in $taskAuthors) { if ([string]$task.Author -like $p) { return $true } }
  return $false
}
$out = [ordered]@{
  host = $env:COMPUTERNAME
  collectedAt = (Get-Date).ToUniversalTime().ToString('o')
  iisAvailable = $false
  sites = @()
  appPools = @()
  tasks = @()
  tasksNotRead = 0
  errors = @()
}
function Expand([string]$p) { if ($p) { [Environment]::ExpandEnvironmentVariables($p) } else { '' } }
try {
  Import-Module WebAdministration -ErrorAction Stop
  $out.iisAvailable = $true
  $out.sites = @(Get-Website | ForEach-Object {
    $site = $_
    $apps = @(Get-WebApplication -Site $site.Name | ForEach-Object {
      [ordered]@{ path = "$($_.path)"; physicalPath = (Expand $_.PhysicalPath); appPool = "$($_.applicationPool)" }
    })
    [ordered]@{
      name = "$($site.Name)"; id = [int]$site.Id; state = "$($site.State)"
      physicalPath = (Expand $site.PhysicalPath); appPool = "$($site.applicationPool)"
      bindings = @($site.Bindings.Collection | ForEach-Object { "$($_.protocol) $($_.bindingInformation)" })
      applications = $apps
    }
  })
  $out.appPools = @(Get-ChildItem IIS:\AppPools | ForEach-Object {
    [ordered]@{
      name = "$($_.Name)"; state = "$($_.State)"; runtime = "$($_.managedRuntimeVersion)"
      pipeline = "$($_.managedPipelineMode)"; identityType = "$($_.processModel.identityType)"
      identityUser = "$($_.processModel.userName)"
    }
  })
} catch { $out.errors += "IIS: $($_.Exception.Message)" }
try {
  $all = @(Get-ScheduledTask)
  $ours = @($all | Where-Object { Is-Ours $_ })
  $out.tasksNotRead = $all.Count - $ours.Count
  $out.tasks = @($ours | ForEach-Object {
    $t = $_
    $info = $null
    try { $info = $t | Get-ScheduledTaskInfo -ErrorAction Stop } catch { }
    [ordered]@{
      name = "$($t.TaskName)"; path = "$($t.TaskPath)"; state = "$($t.State)"; author = "$($t.Author)"
      principal = "$($t.Principal.UserId)"
      actions = @($t.Actions | ForEach-Object {
        [ordered]@{ execute = "$($_.Execute)"; arguments = "$($_.Arguments)"; workingDirectory = "$($_.WorkingDirectory)" }
      })
      triggers = @($t.Triggers | ForEach-Object {
        $kind = "$($_.CimClass.CimClassName)" -replace '^MSFT_Task', '' -replace 'Trigger$', ''
        $rep = "$($_.Repetition.Interval)"
        "$kind$(if ($_.StartBoundary) { " from $($_.StartBoundary)" })$(if ($rep) { " every $rep" })$(if ($_.Enabled -eq $false) { ' (disabled)' })"
      })
      lastRunTime = $(if ($info -and $info.LastRunTime) { $info.LastRunTime.ToUniversalTime().ToString('o') } else { '' })
      nextRunTime = $(if ($info -and $info.NextRunTime) { $info.NextRunTime.ToUniversalTime().ToString('o') } else { '' })
      lastResult = $(if ($info) { [int64]$info.LastTaskResult } else { $null })
    }
  })
} catch { $out.errors += "Task Scheduler: $($_.Exception.Message)" }
$out | ConvertTo-Json -Depth 6 -Compress
