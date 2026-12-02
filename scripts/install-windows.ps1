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

  Not yet exercised on a real server by the author. Read it before you run it.

.EXAMPLE
  .\scripts\install-windows.ps1 -Config D:\ForgeFactory\factory.config.json `
      -ControlPlaneUser 'DOMAIN\svc-factory-web' -WorkerUser 'DOMAIN\svc-factory-worker'
#>
[CmdletBinding(SupportsShouldProcess = $true)]
param(
  [Parameter(Mandatory = $true)][string]$Config,
  [Parameter(Mandatory = $true)][string]$ControlPlaneUser,
  [Parameter(Mandatory = $true)][string]$WorkerUser,
  [string]$Node = (Get-Command node -ErrorAction Stop).Source,
  [switch]$Uninstall
)

$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$entry = Join-Path $root 'dist\factory.cjs'
$folder = '\ForgeFactory\'
$names = @{ 'Forge Factory control plane' = @('serve', $ControlPlaneUser); 'Forge Factory worker' = @('worker', $WorkerUser) }

if ($Uninstall) {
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

Write-Host ''
Write-Host 'Next steps (not done by this script):'
Write-Host '  1. Start both tasks, or restart the server.'
Write-Host '  2. Read the setup token from the control plane output and create the administrator in the browser.'
Write-Host '     Scheduled tasks have no console: run "node dist\factory.cjs serve --config <file>" once by hand for the first run.'
Write-Host '  3. Configure TLS in factory.config.json before binding to anything other than 127.0.0.1.'
Write-Host '  4. If laptops must reach it, ask your network team for an inbound rule limited to the office subnet.'
