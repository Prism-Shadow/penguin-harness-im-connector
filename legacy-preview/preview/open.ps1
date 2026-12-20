#requires -Version 5.1
# Windows desktop entry. Keep per-machine paths outside the repository.
[CmdletBinding()]
param(
  [Parameter(Mandatory)] [string]$Joint,
  [Parameter(Mandatory)] [string]$Plugin,
  [Parameter(Mandatory)] [string]$Electron,
  [Parameter(Mandatory)] [string]$Data,
  [Parameter(Mandatory)] [string]$TrialRoot,
  [string]$Node = (Get-Command node.exe -ErrorAction Stop).Source,
  [switch]$AllowQQAndModel
)
$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT' -or -not $AllowQQAndModel) { throw 'explicit_windows_qq_and_model_required' }

function Get-TrialPath([string]$Source, [string]$Kind) {
  if (-not (Test-Path -LiteralPath $Source -PathType $Kind)) { throw 'missing_trial_path' }
  return (Get-Item -LiteralPath $Source).FullName
}

$entry = Get-TrialPath (Join-Path $PSScriptRoot 'start.mjs') 'Leaf'
$build = Get-TrialPath $Joint 'Container'
$package = Get-TrialPath $Plugin 'Container'
$exe = Get-TrialPath $Electron 'Leaf'
$runtime = Get-TrialPath $Node 'Leaf'
$source = Get-TrialPath $Data 'Container'
$trial = [IO.Path]::GetFullPath($TrialRoot).TrimEnd('\', '/')
if ($trial.Length -lt 4) { throw 'ambiguous_profile' }
$comparison = [StringComparison]::OrdinalIgnoreCase
if ($source -eq $trial -or $trial.StartsWith($source + '\', $comparison) -or $source.StartsWith($trial + '\', $comparison)) {
  throw 'ambiguous_profile'
}
$logs = Join-Path $env:LOCALAPPDATA 'PenguinQQPreviewLogs'
[IO.Directory]::CreateDirectory($logs) | Out-Null
$log = Join-Path $logs ('window-' + (Get-Date -Format 'yyyyMMdd-HHmmss-fff') + '-' + $PID)
$arguments = @($entry, $build, $package, $trial, $exe, '--allow-qq-and-model', $source) |
  ForEach-Object { '"' + $_.TrimEnd('\', '/') + '"' }
$child = Start-Process -FilePath $runtime -WorkingDirectory $PSScriptRoot -WindowStyle Hidden -PassThru -ArgumentList $arguments -RedirectStandardOutput "$log.log" -RedirectStandardError "$log.err"
$deadline = [DateTime]::UtcNow.AddSeconds(55)
do {
  Start-Sleep -Milliseconds 350
  $lines = Get-Content -LiteralPath "$log.log" -Tail 20
  if ($lines -match 'Z already_running$') { return 'already_running' }
  if ($lines -match 'Z window_ready$') { return 'window_ready' }
  if ($child.HasExited) {
    $known = @($lines -match 'Z (daily_server_active|profile_busy|edited_qq_agent|other_connector_active|expected_one_account|account_missing|missing_web_build|build_mismatch|unsupported_profile)$')
    if ($known.Count) { throw ($known[-1].Split(' ')[-1]) }
    throw 'launch_failed'
  }
} while ([DateTime]::UtcNow -lt $deadline)
throw 'window_not_ready'
