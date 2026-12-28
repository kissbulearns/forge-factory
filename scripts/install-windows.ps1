<#
.SYNOPSIS
  Registers Forge Factory as two startup tasks: the control plane and the worker.

.DESCRIPTION
  Run from an elevated PowerShell on the server, after `npm ci` and `npm run build`.
  It creates two Task Scheduler entries under \ForgeFactory\ and nothing else. It does not
  touch IIS, does not open a firewall port, and does not start, stop or change any other task.

  The two processes share only the data folder. Give each its own least-privilege account:
    - control plane: read/write on the data folder; no access to the model .env file
    - worker: read/write on the data folder and the allowedRoots; read on the model .env file

  It also creates the task folder the worker uses for the applications it runs and schedules
  (\ForgeFactory\Apps\ by default) and gives the worker account, and nobody else besides
  administrators and SYSTEM, the right to create and change tasks in it. The worker cannot
  change tasks anywhere else.

  With -FirewallPorts and -FirewallRemoteAddress it adds ONE inbound rule, limited to those
  ports and that address range. Without them, the firewall is not touched.

  Not yet exercised on a real server by the author. Read it before you run it.

.EXAMPLE
  .\scripts\install-windows.ps1 -Config D:\ForgeFactory\factory.config.json `
      -ControlPlaneUser 'DOMAIN\svc-factory-web' -WorkerUser 'DOMAIN\svc-factory-worker'

.EXAMPLE
  .\scripts\install-windows.ps1 -Config D:\ForgeFactory\factory.config.json `
      -ControlPlaneUser 'DOMAIN\svc-factory-web' -WorkerUser 'DOMAIN\svc-factory-worker' `
      -FirewallPorts '8787,8801-8899' -FirewallRemoteAddress '10.0.0.0/8'
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$Config,
  [Parameter(Mandatory = $true)][string]$ControlPlaneUser,
  [Parameter(Mandatory = $true)][string]$WorkerUser,
  [string]$Node = (Get-Command node -ErrorAction Stop).Source,
  [string]$AppsTaskFolder = '\ForgeFactory\Apps\',
  [string]$FirewallPorts,
  [string]$FirewallRemoteAddress,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'dist\factory.cjs'
$folder = '\ForgeFactory\'
$names = @{ 'Forge Factory control plane' = @('serve', $ControlPlaneUser); 'Forge Factory worker' = @('worker', $WorkerUser) }
$ruleName = 'Forge Factory (inbound)'
if ($AppsTaskFolder -notmatch '^\\ForgeFactory\\([A-Za-z0-9 _-]+\\)+$') { throw "AppsTaskFolder must be a folder under \ForgeFactory\, e.g. \ForgeFactory\Apps\" }
if ([bool]$FirewallPorts -ne [bool]$FirewallRemoteAddress) { throw 'Give both -FirewallPorts and -FirewallRemoteAddress, or neither.' }

if ($Uninstall) {
  Write-Host "Application tasks in $AppsTaskFolder are left in place; remove them from the factory first (Runtime > Remove)."
  if (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue) {
    if ($PSCmdlet.ShouldProcess($ruleName, 'Remove firewall rule')) { Remove-NetFirewallRule -DisplayName $ruleName }
  }
  foreach ($name in $names.Keys) {
    if (Get-ScheduledTask -TaskPath $folder -TaskName $name -ErrorAction SilentlyContinue) {
      if ($PSCmdlet.ShouldProcess($name, 'Unregister scheduled task')) {
        Stop-ScheduledTask -TaskPath $folder -TaskName $name -ErrorAction SilentlyContinue
        Unregister-ScheduledTask -TaskPath $folder -TaskName $name -Confirm:$false
      }
    }
  }
  return
}

if (-not (Test-Path $entry)) { throw "Build output not found at $entry. Run 'npm ci' and 'npm run build' first." }
if (-not (Test-Path $Config)) { throw "Config file not found: $Config" }

foreach ($name in $names.Keys) {
  $command, $user = $names[$name]
  $action = New-ScheduledTaskAction -Execute $Node -Argument "`"$entry`" $command --config `"$Config`"" -WorkingDirectory $root
  $trigger = New-ScheduledTaskTrigger -AtStartup
  $settings = New-ScheduledTaskSettingsSet -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1) `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew -StartWhenAvailable
  if ($PSCmdlet.ShouldProcess($name, "Register scheduled task running as $user")) {
    $cred = Get-Credential -UserName $user -Message "Password for $user (used by Task Scheduler to run '$name')"
    Register-ScheduledTask -TaskPath $folder -TaskName $name -Action $action -Trigger $trigger -Settings $settings `
      -User $user -Password $cred.GetNetworkCredential().Password -RunLevel Limited -Force | Out-Null
    Write-Host "Registered $folder$name ($command) as $user"
  }
}

# The applications' task folder: administrators and SYSTEM keep full control, the worker gets full
# control of this folder only. Registering the worker above with a password also grants it the
# "Log on as a batch job" right, which S4U tasks need.
$workerSid = (New-Object Security.Principal.NTAccount($WorkerUser)).Translate([Security.Principal.SecurityIdentifier]).Value
$sddl = "D:P(A;OICI;FA;;;BA)(A;OICI;FA;;;SY)(A;OICI;FA;;;$workerSid)"
if ($PSCmdlet.ShouldProcess($AppsTaskFolder, "Create task folder, writable by $WorkerUser")) {
  $svc = New-Object -ComObject Schedule.Service
  $svc.Connect()
  $parent = $svc.GetFolder('\')
  foreach ($part in $AppsTaskFolder.Trim('\').Split('\')) {
    $path = ($parent.Path.TrimEnd('\') + '\' + $part)
    try { $parent = $svc.GetFolder($path) } catch { $parent = $parent.CreateFolder($part) }
  }
  $parent.SetSecurityDescriptor($sddl, 0)
  Write-Host "Task folder $AppsTaskFolder is ready; $WorkerUser can manage tasks in it."
}

if ($FirewallPorts) {
  $ports = $FirewallPorts.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
  foreach ($p in $ports) { if ($p -notmatch '^\d{1,5}(-\d{1,5})?$') { throw "Not a port or port range: $p" } }
  if ($PSCmdlet.ShouldProcess($ruleName, "Allow inbound TCP $FirewallPorts from $FirewallRemoteAddress")) {
    Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue | Remove-NetFirewallRule
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Action Allow -Protocol TCP `
      -LocalPort $ports -RemoteAddress $FirewallRemoteAddress -Profile Domain,Private | Out-Null
    Write-Host "Firewall rule '$ruleName': TCP $FirewallPorts from $FirewallRemoteAddress."
  }
}

Write-Host ''
Write-Host 'Next steps (not done by this script):'
Write-Host '  1. Start both tasks, or restart the server.'
Write-Host '  2. Read the setup token from the control plane output and create the administrator in the browser.'
Write-Host '     Scheduled tasks have no console: run "node dist\factory.cjs serve --config <file>" once by hand for the first run.'
Write-Host '  3. Configure TLS in factory.config.json before binding to anything other than 127.0.0.1.'
if (-not $FirewallPorts) { Write-Host '  4. If laptops must reach it, rerun with -FirewallPorts and -FirewallRemoteAddress, or ask your network team.' }
