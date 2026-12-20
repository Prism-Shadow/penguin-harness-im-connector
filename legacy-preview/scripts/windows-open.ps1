#requires -Version 5.1
param([switch]$AllowQQAndModel, [switch]$NoDialog)
$ErrorActionPreference = 'Stop'
try {
  if (-not $AllowQQAndModel) { throw 'live_mode_not_selected' }
  $runtime = Join-Path $PSScriptRoot 'runtime'
  $options = @{
    Joint = $runtime
    Plugin = Join-Path $runtime 'plugin'
    TrialRoot = Join-Path $env:LOCALAPPDATA 'PenguinQQPreview'
    Data = Join-Path $env:USERPROFILE '.penguin\data'
    Electron = Join-Path $PSScriptRoot 'electron\electron.exe'
    Node = Join-Path $PSScriptRoot 'node\node.exe'
    AllowQQAndModel = $true
  }
  & (Join-Path $runtime 'preview\open.ps1') @options
} catch {
  if ($NoDialog) { throw }
  $reason = switch ($_.Exception.Message) {
    'profile_busy' { '试用版正在运行或退出中，请先检查原窗口。' }
    'daily_server_active' { '日用 Penguin 正在运行。请先退出日用版，避免连接同一机器人两次。' }
    'edited_qq_agent' { 'QQ 试用 Agent 有手动改动，已保留。请检查配置。' }
    'expected_one_account' { '请在日用 Penguin 中仅启用一个 QQ 官方机器人，再退出日用版。' }
    'account_missing' { '未找到可用的 QQ 账号配置。' }
    'missing_trial_path' { '请确认已完整解压，并且本机有可用的 Penguin 数据目录。' }
    'unsupported_profile' { '请先在日用 Penguin 的默认项目里设置可用的 MMSP 模型。' }
    'window_not_ready' { '等待窗口已超过 55 秒，可能仍在加载，请先查看日志。' }
    default { '启动失败。请核对解压目录与本机 Penguin 配置。' }
  }
  Add-Type -AssemblyName System.Windows.Forms
  $folder = Join-Path $env:LOCALAPPDATA 'PenguinQQPreviewLogs'
  $message = $reason + [Environment]::NewLine + '日志目录  ' + $folder
  [void][System.Windows.Forms.MessageBox]::Show($message, 'Penguin · QQ 试用', 'OK', 'Warning')
  exit 1
}
