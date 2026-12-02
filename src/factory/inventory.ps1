# Read-only inventory of IIS and Task Scheduler. Emits one JSON document on stdout.
# Every cmdlet here is a Get-*; nothing is started, stopped, recycled or changed.
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
$out = [ordered]@{
  host = $env:COMPUTERNAME
  collectedAt = (Get-Date).ToUniversalTime().ToString('o')
  iisAvailable = $false
  sites = @()
  appPools = @()
  tasks = @()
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
  $out.tasks = @(Get-ScheduledTask | ForEach-Object {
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
