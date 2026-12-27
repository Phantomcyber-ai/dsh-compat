# dsh-compat / tools/fetch-kernel.ps1 — 抓取某个未发布内核版本（alpha / next）到预研树
#
# 用途：升级 DSH 之前，先把候选内核版本抓下来做静态对拍 + 运行时冒烟，不动正在用的桌包。
#
# 用法：
#   pwsh -File tools/fetch-kernel.ps1 -Version 0.1.7-alpha.1
#   pwsh -File tools/fetch-kernel.ps1 -Version 0.1.7-alpha.1 -Force           # 重下
#
# 依赖策略（避免"打地鼠"）：
#   - `@deepseek-ai/*` 依赖按**同一列车同版本**递归下载（自动解析传递闭包，闭包深度有上限）
#   - 该版本不存在的（如 @deepseek-ai/schemastery 走独立版本线）→ junction 到在跑的内核
#   - 第三方依赖（zod / compression / negotiator / @standard-schema/spec）→ junction 到在跑的内核
#     注意：作用域包放 node_modules\@deepseek-ai\，无作用域包必须放 node_modules\ 根
#
# 产物：<repo>/.alpha-cache/<version>/node_modules/{@deepseek-ai/<pkg>,<pkg>}/…（.gitignore 已排除）
# 直接可喂给：
#   pwsh -File tools/run-node.ps1 bin/preflight.mjs --kernel-root .alpha-cache/<version>/node_modules/@deepseek-ai
#   pwsh -File tools/run-node.ps1 tools/alpha-check.mjs

param(
  [Parameter(Mandatory = $true)][string] $Version,
  [string[]] $Packages = @(
    'dsh-session', 'dsh-tools', 'dsh-system-prompt', 'dsh-client-connection', 'dsh-host-webserver',
    'dsh-client-ui-sidebar', 'dsh-client-ui-layout', 'dsh-client-ui-settings-general'
  ),
  [switch] $Force,
  [int] $MaxPackages = 60,
  # 预研树落点（默认 <repo>\.alpha-cache）。可指向工作区根等「受限进程可写」的位置：
  # 受限 pwsh 子进程是 Low 完整性级别，只能写带 DSH 低标签的目录；插件仓库子树丢标签后写不进去。
  [string] $CacheDir = ''
)

$ErrorActionPreference = 'Stop'
# 容错：`pwsh -File x.ps1 -Packages a,b` 传进来的是单个逗号串，这里摊平
$Packages = @($Packages | ForEach-Object { ([string]$_).Split(',') } | Where-Object { $_ -ne '' })
$repo = Split-Path -Parent $PSScriptRoot
if (-not $CacheDir) { $CacheDir = Join-Path $repo '.alpha-cache' }
$outDir = Join-Path $CacheDir $Version
$nmRoot = Join-Path $outDir 'node_modules'
$nm = Join-Path $nmRoot '@deepseek-ai'
$tmp = Join-Path $outDir '.tgz'
New-Item -ItemType Directory -Force -Path $nm, $tmp | Out-Null

$tar = (Get-Command tar -ErrorAction SilentlyContinue)?.Source
if (-not $tar) { Write-Error 'tar.exe 不可用（Windows 10+ 自带）；无法解包 .tgz'; exit 2 }

# 下载走 Electron 自带 node（OpenSSL）：沙箱下 schannel 凭据不可用，
# Invoke-WebRequest / curl.exe 都会 SEC_E_NO_CREDENTIALS（见 tools/fetch-tgz.mjs 头注释）
$exe = @(
  $env:DSH_DESKTOP_EXE,
  '<dsh-desktop>\DeepSeek Harness.exe',
  '<dsh-desktop>\DSH Desktop.exe'
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $exe) { Write-Error 'DSH Desktop not found（下载需要它自带的 Electron node）'; exit 2 }
$env:ELECTRON_RUN_AS_NODE = '1'
$fetchTgz = Join-Path $PSScriptRoot 'fetch-tgz.mjs'

# junction 源（在跑内核的第三方依赖）：优先 kernel-mirror 整树（真实目录，asar 内虚拟路径不可 junction），
# 回落旧第三方桌包布局。$env:DSH_KERNEL_NM_ROOT 可显式覆盖。
$mirrorRoot = Get-ChildItem '<home>\.dsh-wsl-panel\kernel-mirror\dsh-*' -Directory -ErrorAction SilentlyContinue |
  Sort-Object Name -Descending | Select-Object -First 1
$installedRoot = @(
  $env:DSH_KERNEL_NM_ROOT,
  $(if ($mirrorRoot) { Join-Path $mirrorRoot.FullName 'node_modules' }),
  '<dsh-desktop>\resources\app\node_modules'
) | Where-Object { $_ -and (Test-Path $_) } | Select-Object -First 1
if (-not $installedRoot) { Write-Error 'junction 源找不到（kernel-mirror / 旧桌包布局均不存在）；设 $env:DSH_KERNEL_NM_ROOT'; exit 2 }
$installedScoped = Join-Path $installedRoot '@deepseek-ai'
Write-Host "junction source: $installedRoot"

$rows = @()
$seen = @{}

function New-Junction($link, $src, $label) {
  if (-not (Test-Path $src)) { $script:rows += [pscustomobject]@{ pkg = $label; version = '-'; status = 'source missing locally'; }; return $false }
  if (Test-Path $link) { return $true }
  try { New-Item -ItemType Junction -Path $link -Target $src | Out-Null; $script:rows += [pscustomobject]@{ pkg = $label; version = 'junction'; status = 'linked from installed kernel' }; return $true }
  catch {
    # 受限 pwsh 子进程是 Low 完整性级别、token 里没有创建符号链接的特权 → junction 报「拒绝访问」。
    # 退化为复制：读源（允许）+ 写目标（低标签目录内允许）都不受影响。
    try {
      Copy-Item -Recurse -Force -Path $src -Destination $link -ErrorAction Stop
      $script:rows += [pscustomobject]@{ pkg = $label; version = 'copied'; status = "junction denied → copied ($($_.Exception.Message))" }
      return $true
    } catch {
      $script:rows += [pscustomobject]@{ pkg = $label; version = '-'; status = "junction+copy failed: $($_.Exception.Message)" }
      return $false
    }
  }
}

function Download-AlphaPackage($pkg) {
  $dest = Join-Path $nm $pkg
  if ((Test-Path "$dest\package.json") -and -not $Force) {
    $v = (Get-Content "$dest\package.json" -Raw | ConvertFrom-Json).version
    $script:rows += [pscustomobject]@{ pkg = $pkg; version = $v; status = 'cached' }
    return $true
  }
  $short = $pkg.Split('/')[-1]
  $url = "https://registry.npmjs.org/@deepseek-ai/$pkg/-/$short-$Version.tgz"
  $tgz = Join-Path $tmp "$short-$Version.tgz"
  try {
    & $exe $fetchTgz $url $tgz 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { throw "download failed ($LASTEXITCODE)" }
    if (-not (Test-Path $tgz)) { throw 'download produced no file' }
    if (Test-Path $dest) { Remove-Item $dest -Recurse -Force }
    New-Item -ItemType Directory -Force -Path $dest | Out-Null
    & $tar -xzf $tgz -C $dest --strip-components=1
    if ($LASTEXITCODE -ne 0) { throw "tar 解包失败 ($LASTEXITCODE)" }
    $v = (Get-Content "$dest\package.json" -Raw | ConvertFrom-Json).version
    $script:rows += [pscustomobject]@{ pkg = $pkg; version = $v; status = ($(if ($v -eq $Version) { 'ok' } else { "VERSION MISMATCH (got $v)" })) }
    return ($v -eq $Version)
  } catch {
    $script:rows += [pscustomobject]@{ pkg = $pkg; version = '-'; status = "not on $Version (→ 改走 junction)" }
    # 该包不在本列车（独立版本线）→ 用本机在跑的那份
    New-Junction (Join-Path $nm $pkg) (Join-Path $installedScoped $pkg) "$pkg（本机版）" | Out-Null
    return $false
  }
}

$queue = [System.Collections.Generic.Queue[string]]::new()
foreach ($p in $Packages) { $queue.Enqueue($p) }
# 已经落在树里的包（含上一次抓的）也要参与依赖闭包扫描，否则会漏掉它们的依赖
foreach ($d in (Get-ChildItem $nm -Directory -ErrorAction SilentlyContinue)) { $queue.Enqueue($d.Name) }
$downloaded = 0

while ($queue.Count -gt 0 -and $downloaded -lt $MaxPackages) {
  $pkg = $queue.Dequeue()
  if ($seen.ContainsKey($pkg)) { continue }
  $seen[$pkg] = $true
  $got = Download-AlphaPackage $pkg
  $dest = Join-Path $nm $pkg
  if (-not (Test-Path "$dest\package.json")) { continue }
  $downloaded += 1
  # 递归解析 @deepseek-ai/* 依赖（同列车同版本）
  # ⚠️ 必须先把两个集合**摊平**成字符串数组：@($a.Props.Name, $b.Props.Name) 会得到嵌套数组，
  #     foreach 拿到的就是数组而不是包名（曾经因此漏掉 dsh-util-crypto）。
  $manifest = Get-Content "$dest\package.json" -Raw | ConvertFrom-Json
  $depNames = @()
  if ($manifest.dependencies) { $depNames += @($manifest.dependencies.PSObject.Properties.Name) }
  if ($manifest.peerDependencies) { $depNames += @($manifest.peerDependencies.PSObject.Properties.Name) }
  foreach ($dep in $depNames) {
    if ($dep -isnot [string]) { continue }
    if ($dep -like '@deepseek-ai/*') {
      $short = $dep.Split('/')[-1]
      if (-not $seen.ContainsKey($short)) { $queue.Enqueue($short) }
    }
  }
}

# 第三方 / 异版本依赖（peer 型、独立版本线）：junction（受限时复制）到在跑的内核
$shared = @(
  @{ name = 'schemastery'; scoped = $true },
  @{ name = 'cosmokit'; scoped = $true },
  @{ name = 'cordis'; scoped = $true },
  @{ name = 'zod'; scoped = $false },
  @{ name = 'compression'; scoped = $false },
  @{ name = 'negotiator'; scoped = $false }
)
foreach ($s in $shared) {
  $src = if ($s.scoped) { Join-Path $installedScoped $s.name } else { Join-Path $installedRoot $s.name }
  $base = if ($s.scoped) { $nm } else { $nmRoot }
  New-Item -ItemType Directory -Force -Path $base | Out-Null
  New-Junction (Join-Path $base $s.name) $src $s.name | Out-Null
}

# ---- 依赖闭包补齐（2026-10-15 新增）------------------------------------------
# 只给上面那张固定表会「打地鼠」：alpha-check 真 import 时缺一个传递依赖
# （如 dsh-host-webserver 链上的 safe-buffer）就退化成 WATCH，白丢一档真契约覆盖。
# 这里对树里每个包（含刚补的第三方）递归解析 dependencies，缺谁就从在跑内核复制谁。
# 只走 dependencies（peer/optional 交给上面的固定表，避免把 react 之类拉进来）。
$closureSeen = @{}
$closureQueue = [System.Collections.Generic.Queue[string]]::new()
function Get-NodeModulesPath($name) {
  if ($name -like '@*') { Join-Path $nmRoot ($name.Replace('/', '\')) } else { Join-Path $nmRoot $name }
}
foreach ($d in (Get-ChildItem $nm -Directory -ErrorAction SilentlyContinue)) { $closureQueue.Enqueue("@deepseek-ai/$($d.Name)") }
foreach ($d in (Get-ChildItem $nmRoot -Directory -ErrorAction SilentlyContinue | Where-Object { $_.Name -notlike '@*' })) { $closureQueue.Enqueue($d.Name) }
$closureCopied = 0
while ($closureQueue.Count -gt 0 -and $closureCopied -lt 120) {
  $name = $closureQueue.Dequeue()
  if (-not $name -or $closureSeen.ContainsKey($name)) { continue }
  $closureSeen[$name] = $true
  $dir = Get-NodeModulesPath $name
  if (-not (Test-Path (Join-Path $dir 'package.json'))) { continue }
  $manifest = Get-Content (Join-Path $dir 'package.json') -Raw | ConvertFrom-Json
  $deps = @()
  if ($manifest.dependencies) { $deps += @($manifest.dependencies.PSObject.Properties.Name) }
  foreach ($dep in $deps) {
    if ($dep -isnot [string] -or -not $dep) { continue }
    $depDir = Get-NodeModulesPath $dep
    $present = Test-Path (Join-Path $depDir 'package.json')
    if (-not $present) {
      $srcDir = if ($dep -like '@*') { Join-Path $installedRoot $dep.Replace('/', '\') } else { Join-Path $installedRoot $dep }
      if (Test-Path (Join-Path $srcDir 'package.json')) {
        New-Item -ItemType Directory -Force -Path (Split-Path -Parent $depDir) | Out-Null
        New-Junction $depDir $srcDir $dep | Out-Null
        $closureCopied += 1
      } else {
        $script:rows += [pscustomobject]@{ pkg = $dep; version = '-'; status = 'dependency not found in running kernel (closure)'; }
      }
    }
    if (-not $closureSeen.ContainsKey($dep)) { $closureQueue.Enqueue($dep) }
  }
}
# @standard-schema/spec 是作用域包但不在 @deepseek-ai 下
New-Junction (Join-Path $nmRoot '@standard-schema\spec') (Join-Path $installedRoot '@standard-schema\spec') '@standard-schema/spec' | Out-Null

Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue

Write-Host "alpha tree: $nm"
$rows | Sort-Object pkg | Format-Table -AutoSize
$bad = ($rows | Where-Object { $_.status -like 'FAILED*' -or $_.status -like 'VERSION*' }).Count
Write-Host "===== fetch-kernel $Version : 下载 $downloaded 个包 / 共 $($rows.Count) 项，bad=$bad ====="
exit ($(if ($bad) { 1 } else { 0 }))
