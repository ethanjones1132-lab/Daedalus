<#
.SYNOPSIS
  Qwen4 work-session acceptance: check machine preconditions, scaffold one trial, and later collect its ledger.

.DESCRIPTION
  Prepare a trial (refuses below 10% free on C: or 4 GB free RAM):
    .\scripts\qwen4-acceptance\run.ps1 -Brief tuning-night-shift -Trial 1
  After the trial ends in the desktop app, collect the saved work ledger for that workspace:
    .\scripts\qwen4-acceptance\run.ps1 -Collect -RunDir <the trial folder printed above>

  The live trial itself is run by a person in the installed Jarvis desktop app (see README.md).
  This script never installs, starts or drives the app, and it reads the app's state database read-only.
  Windows PowerShell 5.1 compatible.
#>
[CmdletBinding(DefaultParameterSetName = 'Prepare')]
param(
  [Parameter(ParameterSetName = 'Prepare', Mandatory = $true)]
  [ValidateSet('tuning-night-shift', 'held-out-a-python-cli', 'held-out-b-typescript-lib')]
  [string]$Brief,

  [Parameter(ParameterSetName = 'Prepare', Mandatory = $true)]
  [ValidateRange(1, 99)]
  [int]$Trial,

  [Parameter(ParameterSetName = 'Prepare')]
  [string]$OutputRoot = 'D:\jarvis-lab\qwen4-acceptance',

  # Lower only on the operator's explicit say-so; the value used is recorded in preconditions.json.
  [Parameter(ParameterSetName = 'Prepare')]
  [ValidateRange(5, 50)]
  [double]$MinFreeDiskPercent = 10,

  # Free RAM is measured before the trial starts; with Jarvis's llama-server already loaded it reads low.
  [Parameter(ParameterSetName = 'Prepare')]
  [ValidateRange(0, 64)]
  [double]$MinFreeRamGB = 4,

  [Parameter(ParameterSetName = 'Collect', Mandatory = $true)]
  [switch]$Collect,

  [Parameter(ParameterSetName = 'Collect', Mandatory = $true)]
  [string]$RunDir
)

$ErrorActionPreference = 'Stop'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Path


function Get-Preconditions {
  $drive = Get-PSDrive -Name C
  $total = [double]($drive.Used + $drive.Free)
  $freePercent = if ($total -gt 0) { [math]::Round(100 * $drive.Free / $total, 1) } else { 0 }
  $os = Get-CimInstance -ClassName Win32_OperatingSystem
  $freeRamGB = [math]::Round(([double]$os.FreePhysicalMemory) / 1MB, 2)
  [ordered]@{
    checkedAt          = (Get-Date).ToString('o')
    cFreePercent       = $freePercent
    cFreeGB            = [math]::Round($drive.Free / 1GB, 1)
    freeRamGB          = $freeRamGB
    totalRamGB         = [math]::Round(([double]$os.TotalVisibleMemorySize) / 1MB, 2)
    minFreeDiskPercent = $MinFreeDiskPercent
    minFreeRamGB       = $MinFreeRamGB
    ok                 = ($freePercent -ge $MinFreeDiskPercent -and $freeRamGB -ge $MinFreeRamGB)
  }
}

function Get-JarvisBuild {
  # Read-only GET of the running app's health endpoint to record which build ran the trial.
  try {
    $health = Invoke-RestMethod -Uri 'http://127.0.0.1:19877/health' -TimeoutSec 3
    return [ordered]@{ reachable = $true; git_sha = $health.git_sha; version = $health.version }
  } catch {
    return [ordered]@{ reachable = $false; git_sha = $null; version = $null }
  }
}

if ($PSCmdlet.ParameterSetName -eq 'Collect') {
  $workspace = Join-Path $RunDir 'workspace'
  if (-not (Test-Path -LiteralPath $workspace -PathType Container)) { throw "No workspace folder under $RunDir" }
  $collector = Join-Path $scriptDir 'collect-ledger.ts'
  $json = & bun $collector $workspace
  if ($LASTEXITCODE -ne 0) { throw "collect-ledger.ts failed with exit code $LASTEXITCODE" }
  $out = Join-Path $RunDir 'ledger.json'
  [System.IO.File]::WriteAllText($out, ($json -join "`n"), (New-Object System.Text.UTF8Encoding($false)))
  Write-Host "Wrote $out"
  exit 0
}

$pre = Get-Preconditions
if (-not $pre.ok) {
  Write-Host ("Refusing to start: C: free {0}% (need {1}%), RAM free {2} GB (need {3} GB)." -f $pre.cFreePercent, $MinFreeDiskPercent, $pre.freeRamGB, $MinFreeRamGB)
  exit 2
}

$day = (Get-Date).ToString('yyyy-MM-dd')
$runDir = Join-Path (Join-Path $OutputRoot $day) ("{0}-trial{1}" -f $Brief, $Trial)
if (Test-Path -LiteralPath $runDir) { throw "Trial folder already exists: $runDir (use a new -Trial number)" }
$workspace = Join-Path $runDir 'workspace'
New-Item -ItemType Directory -Force -Path $workspace | Out-Null

$briefPath = Join-Path (Join-Path $scriptDir 'briefs') ("{0}.md" -f $Brief)
$briefText = [System.IO.File]::ReadAllText($briefPath)
$utf8 = New-Object System.Text.UTF8Encoding($false)
[System.IO.File]::WriteAllText((Join-Path $runDir 'brief.md'), $briefText, $utf8)
[System.IO.File]::WriteAllText((Join-Path $runDir 'preconditions.json'), ($pre | ConvertTo-Json), $utf8)
$trialRecord = [ordered]@{
  brief     = $Brief
  trial     = $Trial
  preparedAt = (Get-Date).ToString('o')
  workspace = $workspace
  build     = Get-JarvisBuild
  heldOut   = $Brief.StartsWith('held-out-')
}
[System.IO.File]::WriteAllText((Join-Path $runDir 'trial.json'), ($trialRecord | ConvertTo-Json -Depth 4), $utf8)

Write-Host "Trial folder: $runDir"
Write-Host "Empty workspace: $workspace"
Write-Host "Preconditions: C: free $($pre.cFreePercent)%, RAM free $($pre.freeRamGB) GB"
Write-Host ''
Write-Host 'Operator steps (see README.md):'
Write-Host '  1. In the Jarvis desktop app, open a new Session bound to the empty workspace above (local Qwen4, llama.cpp backend).'
Write-Host '  2. Paste brief.md as ONE message. Approve normal tool prompts. Send NO continuation messages.'
Write-Host '  3. When the session ends, note the final Stop line, then run:'
Write-Host "     .\scripts\qwen4-acceptance\run.ps1 -Collect -RunDir `"$runDir`""
