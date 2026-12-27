# dsh-compat / tools/run-node.ps1 — 用 DSH Desktop 的 Electron 当 node 跑脚本（本机 PATH 无 node）
#
# 用法：
#   pwsh -File tools/run-node.ps1 bin/preflight.mjs --json
#   pwsh -File tools/run-node.ps1 tools/vendor-local.mjs --check --json
#   pwsh -File tools/run-node.ps1 tools/run-node.mjs --check lib/local.cjs lib/index.js
#
# 说明：GUI 子系统进程抓不到 stdout，包装器把输出落到 $env:DSH_COMPAT_CONSOLE_OUT，本脚本回显后
# 原样透传子进程退出码（FAIL 能被 CI/人工立刻看见）。

param(
  [Parameter(ValueFromRemainingArguments = $true)]
  [string[]] $ScriptArgs
)

$ErrorActionPreference = 'Continue'
# 运行时优先官方桌面端（2.0.13+），回落原第三方桌面；$env:DSH_DESKTOP_EXE 可显式覆盖
$exe = @(
  $env:DSH_DESKTOP_EXE,
  '<dsh-desktop>\DeepSeek Harness.exe',
  '<dsh-desktop>\DSH Desktop.exe'
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $exe) { Write-Error "DSH Desktop not found (checked 官方桌面端 / 第三方桌面 / `$env:DSH_DESKTOP_EXE)"; exit 2 }

$env:ELECTRON_RUN_AS_NODE = '1'
$log = Join-Path $env:TEMP 'dsh-compat-console.txt'
$env:DSH_COMPAT_CONSOLE_OUT = $log
Remove-Item $log -ErrorAction SilentlyContinue

$runner = Join-Path $PSScriptRoot 'run-node.mjs'
# 注意：DSH Desktop.exe 是 GUI 子系统进程 —— 不挂管道时 PowerShell **不会等待**它，
# 日志还没落盘就被读取（表现为「(no output)」）。挂一个管道强制等待。
& $exe $runner @ScriptArgs 2>$null | Out-Null
$code = $LASTEXITCODE

# 极端情况下文件系统还没刷新：短暂重试
for ($i = 0; $i -lt 20 -and -not (Test-Path $log); $i++) { Start-Sleep -Milliseconds 50 }
if (Test-Path $log) { Get-Content $log }
exit $code
