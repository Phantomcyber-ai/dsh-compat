/**
 * dsh-compat / tools/vendor-local.mjs — 把兼容层「单一事实源」铺到各插件与桌包 profile
 *
 * 三个动作（可组合，默认 = check + vendor + deploy）：
 *   --check    只校验：各插件的 vendored 副本 sha256 是否与 lib/local.cjs / lib/client-helpers.js 一致
 *   --vendor   生成/刷新副本：<plugin>/lib/compat.cjs 与 client.js 里的内联片段标记
 *   --deploy   把源码同步进 DSH profile 的 node_modules 运行时副本（含 dsh-compat 自身）
 *   --json     机器可读输出
 *
 * 退出码：0 = 一致；1 = 有漂移（check 模式）/ 有失败。
 *
 * 为什么要有这个工具：用户口径「单一事实源 + 机器可校验」。兼容逻辑只写一遍（lib/），
 * 插件里的副本是**生成的**，谁改了副本会被 sha256 立刻抓出来。
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync, readdirSync, statSync } from 'node:fs';
import { dirname, join, resolve, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const LOCAL_SRC = join(PKG_ROOT, 'lib', 'local.cjs');
const CLIENT_SRC = join(PKG_ROOT, 'lib', 'client-helpers.js');
const MANIFEST = join(PKG_ROOT, 'plugins.json');

const BEGIN = '/* dsh-compat:client-helpers:begin';
const END = '/* dsh-compat:client-helpers:end */';

const args = new Set(process.argv.slice(2));
const wantCheck = args.has('--check') || args.size === 0;
const wantVendor = args.has('--vendor') || args.size === 0;
const wantDeploy = args.has('--deploy') || args.size === 0;
const asJson = args.has('--json');

const results = [];
function record(kind, target, ok, detail) {
  results.push({ kind, target, ok, detail: detail || '' });
  if (!asJson) console.log(`${ok ? 'OK  ' : 'FAIL'} [${kind}] ${target}${detail ? ' — ' + detail : ''}`);
}

const sha = (buf) => createHash('sha256').update(buf).digest('hex');

const localSource = readFileSync(LOCAL_SRC, 'utf8');
const localSha = sha(localSource);
const clientSource = readFileSync(CLIENT_SRC, 'utf8');
const clientSha = sha(clientSource);

const manifest = JSON.parse(readFileSync(MANIFEST, 'utf8'));

/** vendored 宿主副本内容（generated 头 + 源） */
function hostCopy() {
  return [
    '/*',
    ' * dsh-compat vendored copy — 由 dsh-compat/tools/vendor-local.mjs 生成，请勿手改。',
    ` * source: lib/local.cjs  sha256: ${localSha}`,
    ' * 改兼容逻辑请改 dsh-compat/lib/local.cjs，然后 `node tools/vendor-local.mjs --vendor --deploy`。',
    ' */',
    localSource.trimStart(),
    '',
  ].join('\n');
}

/** 客户端内联片段（含 generated 标记） */
function clientInline() {
  return [
    `${BEGIN} generated from lib/client-helpers.js sha256=${clientSha} — 请勿手改 */`,
    clientSource.trim(),
    END,
  ].join('\n');
}

/** dsh-compat 自己的客户端模块（__ModuleLoader__ 注册形态） */
function clientModule() {
  return [
    '/**',
    ' * dsh-compat — 客户端半段（由 tools/vendor-local.mjs 从 lib/client-helpers.js 生成）',
    ' *',
    ' * 注册 id = dsh-compat，其他插件可 `require(\'dsh-compat/client\')` 拿到同一份helper；',
    ' * 拿不到时各自用 lib/client.js 里 vendored 的内联副本（双层保险）。',
    ` * generated sha256: ${clientSha}`,
    ' */',
    'window.__ModuleLoader__.load({',
    "  id: 'dsh-compat',",
    '  factory: (require) => {',
    '    var module = { exports: {} };',
    '    var exports = module.exports;',
    clientSource.trim(),
    '',
    '    var apply = function () {};',
    '    var inject = [];',
    '    exports.apply = apply;',
    '    exports.inject = inject;',
    '    exports.bridge = compatClientBridge;',
    '    exports.registerSlotsSafe = compatRegisterSlotsSafe;',
    '    exports.injectCssOnce = compatInjectCssOnce;',
    '    exports.makeRpcId = compatMakeRpcId;',
    '    exports.note = compatNote;',
    '    exports.FOOTER_LAYOUT_CSS = COMPAT_FOOTER_LAYOUT_CSS;',
    '    return module.exports;',
    '  },',
    '});',
    '',
  ].join('\n');
}

function writeIfChanged(path, content, kind, target) {
  const before = existsSync(path) ? readFileSync(path, 'utf8') : null;
  if (before === content) { record(kind, target, true, 'already in sync'); return false; }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, 'utf8');
  record(kind, target, true, before === null ? 'created' : 'updated');
  return true;
}

function checkHostCopy(path, target) {
  if (!existsSync(path)) { record('check:host', target, false, 'missing vendored copy'); return; }
  const text = readFileSync(path, 'utf8');
  const m = text.match(/sha256:\s*([0-9a-f]{64})/);
  const ok = m !== null && m[1] === localSha;
  record('check:host', target, ok, ok ? localSha.slice(0, 12) : `drift (copy=${m ? m[1].slice(0, 12) : 'none'} source=${localSha.slice(0, 12)})`);
}

function replaceInline(path, target) {
  let text = readFileSync(path, 'utf8');
  const start = text.indexOf(BEGIN);
  const end = text.indexOf(END);
  if (start === -1 || end === -1) { record('vendor:client', target, false, 'markers not found'); return false; }
  const next = text.slice(0, start) + clientInline() + text.slice(end + END.length);
  if (next === text) { record('vendor:client', target, true, 'already in sync'); return false; }
  writeFileSync(path, next, 'utf8');
  record('vendor:client', target, true, 'inline block refreshed');
  return true;
}

function checkInline(path, target) {
  const text = readFileSync(path, 'utf8');
  const m = text.match(/client-helpers\.js sha256=([0-9a-f]{64})/);
  const ok = m !== null && m[1] === clientSha;
  record('check:client', target, ok, ok ? clientSha.slice(0, 12) : `drift (copy=${m ? m[1].slice(0, 12) : 'none'} source=${clientSha.slice(0, 12)})`);
}

/* ---------------- 1) dsh-compat 自身的客户端模块 ---------------- */
if (wantVendor) writeIfChanged(join(PKG_ROOT, 'lib', 'client.js'), clientModule(), 'vendor:self-client', 'dsh-compat/lib/client.js');

/* ---------------- 2) 各插件的 vendored 副本 ---------------- */
for (const t of manifest.targets) {
  const hostPath = join(t.root, t.host);
  if (wantVendor) writeIfChanged(hostPath, hostCopy(), 'vendor:host', `${t.id}/${t.host}`);
  if (wantCheck && existsSync(hostPath)) checkHostCopy(hostPath, `${t.id}/${t.host}`);
  else if (wantCheck) record('check:host', `${t.id}/${t.host}`, false, 'missing');

  if (t.client) {
    const clientPath = join(t.root, t.client);
    if (!existsSync(clientPath)) { record('vendor:client', `${t.id}/${t.client}`, false, 'file missing'); continue; }
    if (wantVendor) replaceInline(clientPath, `${t.id}/${t.client}`);
    if (wantCheck) checkInline(clientPath, `${t.id}/${t.client}`);
  }
}

/* ---------------- 3) 部署到 DSH profile 运行时副本 ---------------- */
const profileRoot = manifest.runtime?.profileRoot;
const profileNm = profileRoot ? join(profileRoot, 'node_modules') : null;

/* ---------------- 2b) 运行副本自证：dsh-compat 自己的文件不许悄悄滞后 ----------------
 *
 * 2026-11-03 加。以前只核对「插件源码里的 vendored 副本」，从不核对「profile 运行副本」，
 * 于是 `kernel-baseline.json` / `plugins.json` 从 09-22 起一直停在 0.1.5-rc.2 + 旧清单，
 * 直到有人**从运行副本**跑 preflight 才暴露（「事件类型 vs 基线（56 → 62）」多报 3 类 +
 * 契约取证按旧基线逐项对 = 静默少检）。这类漂移必须机器可校验，就放在 --check 里。
 */
if (wantCheck && profileNm && existsSync(join(profileNm, 'dsh-compat'))) {
  const selfRuntime = join(profileNm, 'dsh-compat');
  const selfFiles = ['package.json', 'cordis.patch.yml', 'README.md', 'kernel-baseline.json', 'plugins.json'];
  const compare = (rel, label) => {
    const a = join(PKG_ROOT, rel);
    const b = join(selfRuntime, rel);
    if (!existsSync(a)) return;
    const ok = existsSync(b) && sha(readFileSync(a)) === sha(readFileSync(b));
    if (!ok) record('check:runtime', label, false, existsSync(b) ? 'drift（运行副本是旧内容 → 跑 --deploy）' : 'missing in runtime copy');
  };
  for (const rel of selfFiles) compare(rel, `dsh-compat/${rel}`);
  const walk = (dir, base) => readdirSync(dir).flatMap((entry) => {
    const p = join(dir, entry);
    return statSync(p).isDirectory() ? walk(p, join(base, entry)) : [[join(base, entry), p]];
  });
  const libRoot = join(PKG_ROOT, 'lib');
  if (existsSync(libRoot)) {
    for (const [rel, p] of walk(libRoot, 'lib')) compare(rel, `dsh-compat/${rel}`);
  }
  if (!results.some((r) => r.kind === 'check:runtime')) record('check:runtime', 'dsh-compat（运行副本）', true, 'in sync');
}

function copyTree(from, to, filter) {
  for (const entry of readdirSync(from)) {
    if (entry === 'node_modules' || entry === '.git') continue;
    const src = join(from, entry);
    const dst = join(to, entry);
    const st = statSync(src);
    if (st.isDirectory()) { mkdirSync(dst, { recursive: true }); copyTree(src, dst, filter); continue; }
    if (filter && !filter(src)) continue;
    mkdirSync(dirname(dst), { recursive: true });
    copyFileSync(src, dst);
    record('deploy', relative(profileNm ?? profileRoot, dst).replace(/\\/g, '/'), true, 'copied');
  }
}

if (wantDeploy && profileNm) {
  if (!existsSync(profileNm)) {
    record('deploy', profileNm, false, 'profile node_modules not found');
  } else {
    // 3a) dsh-compat 自己（整包：package.json / cordis.patch.yml / lib / bin / locale / 两份数据文件）
    //
    // ⚠️ 2026-11-03 修：以前只搬 package.json + cordis.patch.yml + README + lib/，
    // `kernel-baseline.json`（preflight 的契约基线）、`plugins.json`（verify/vendor 的清单）、
    // `bin/`、`locale/` 全留在 09-22 的旧版 → 从**运行副本**跑 preflight 会拿 0.1.5-rc.2 的基线
    // 去比 0.2.1-rc.5（实测「事件类型 vs 基线（56 → 62）」多报 3 类并给出误导性 WARN，
    // 且契约取证按旧基线逐项对 = 静默少检）；locale 漂移则直接影响插件页标题。
    // 一律跟着走，运行副本必须是可自证的一套。
    const selfDest = join(profileNm, 'dsh-compat');
    mkdirSync(selfDest, { recursive: true });
    for (const rel of ['package.json', 'cordis.patch.yml', 'README.md', 'kernel-baseline.json', 'plugins.json']) {
      const src = join(PKG_ROOT, rel);
      if (!existsSync(src)) continue;
      mkdirSync(dirname(join(selfDest, rel)), { recursive: true });
      copyFileSync(src, join(selfDest, rel));
      record('deploy', `dsh-compat/${rel}`, true, 'copied');
    }
    copyTree(join(PKG_ROOT, 'lib'), join(selfDest, 'lib'));
    for (const extraDir of ['bin', 'locale']) {
      const src = join(PKG_ROOT, extraDir);
      if (existsSync(src)) copyTree(src, join(selfDest, extraDir));
    }

    // 3b) 每个插件：只同步 manifest 里声明的文件（避免把 tests/corpus 之类搬进运行时）
    for (const t of manifest.targets) {
      const dest = join(profileNm, t.id);
      if (!existsSync(dest)) { record('deploy', t.id, false, 'not installed in profile — skipped'); continue; }
      for (const rel of [t.host, t.client].filter(Boolean)) {
        const src = join(t.root, rel);
        if (!existsSync(src)) { record('deploy', `${t.id}/${rel}`, false, 'source missing'); continue; }
        mkdirSync(dirname(join(dest, rel)), { recursive: true });
        copyFileSync(src, join(dest, rel));
        record('deploy', `${t.id}/${rel}`, true, 'copied');
      }
      // 插件源码目录里声明要同步的额外文件
      for (const rel of t.extra || []) {
        const src = join(t.root, rel);
        if (!existsSync(src)) { record('deploy', `${t.id}/${rel}`, false, 'source missing'); continue; }
        mkdirSync(dirname(join(dest, rel)), { recursive: true });
        copyFileSync(src, join(dest, rel));
        record('deploy', `${t.id}/${rel}`, true, 'copied');
      }
    }
  }
}

/* ---------------- 4) 结论 ---------------- */
const failed = results.filter((r) => !r.ok);
if (asJson) {
  console.log(JSON.stringify({ localSha, clientSha, results, failed: failed.length }, null, 2));
} else {
  console.log('');
  console.log(`===== dsh-compat vendor: ${results.length - failed.length}/${results.length} ok, ${failed.length} failed =====`);
  if (failed.length) console.log('FAIL 项 = 副本与单一事实源不一致（跑 --vendor 刷新）或缺件。');
}
process.exit(failed.length ? 1 : 0);
