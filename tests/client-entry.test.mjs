/**
 * dsh-compat / tests/client-entry.test.mjs — 内核客户端入口解析回归（不依赖内核，跑的就是将发布的那份代码）
 *
 * 背景（2026-10-15 实测，内核 0.2.1-alpha.4）：`@deepseek-ai/dsh-client-connection` 的
 * `exports["./client"]` 从单一 `lib/client.js` 变成**条件映射**
 * （node → lib/client.node.js，browser/default → lib/client.browser.js）。
 * 任何写死 `lib/client.js` 的取证都会在 alpha 上假 FAIL（"契约可能已漂移"），
 * 而真实契约（`async call(channel, endpoint, payload, signal)`、{ok:true,value} 信封）逐字未变。
 *
 * 覆盖：
 *   A. 条件映射：node 变体优先，缺 node 时用 browser/default
 *   B. 字符串 exports 形态
 *   C. 老内核回落：无 exports 但有 lib/client.js
 *   D. 都没有 → null（不伪装成通过）
 *   E. 真内核（若本机有预研树/在跑内核）：解析出的入口真实存在，且 alpha 客户端里
 *      `async call(channel, endpoint, payload, signal)` 与信封校验文本确实在
 *
 * 用法：pwsh -File tools/run-node.ps1 tests/client-entry.test.mjs
 */

import { createRequire } from 'node:module';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const compat = require(join(PKG_ROOT, 'lib', 'local.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

/* ---------- fixture：造几个假内核包 ---------- */
const sandbox = mkdtempSync(join(tmpdir(), 'dsh-compat-client-entry-'));
const scope = join(sandbox, 'node_modules', '@deepseek-ai');

function fixture(pkg, manifest, files) {
  const root = join(scope, pkg);
  mkdirSync(root, { recursive: true });
  if (manifest) writeFileSync(join(root, 'package.json'), JSON.stringify(manifest, null, 2), 'utf8');
  for (const rel of files || []) {
    const p = join(root, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, `// ${pkg} ${rel}\n`, 'utf8');
  }
  return root;
}

fixture('fake-cond', { name: 'fake-cond', exports: { './client': { node: './lib/client.node.js', browser: './lib/client.browser.js', default: './lib/client.browser.js' } } },
  ['lib/client.node.js', 'lib/client.browser.js']);
fixture('fake-browser-only', { name: 'fake-browser-only', exports: { './client': { browser: './lib/client.browser.js', default: './lib/client.browser.js' } } },
  ['lib/client.browser.js']);
fixture('fake-string', { name: 'fake-string', exports: { './client': './lib/entry.js' } }, ['lib/entry.js']);
fixture('fake-legacy', { name: 'fake-legacy' }, ['lib/client.js']);
fixture('fake-nothing', { name: 'fake-nothing' }, []);

/* ---------- A/B/C/D ---------- */
const a = compat.resolveClientEntry(scope, 'fake-cond');
ok('A 条件映射：node 变体优先', a === 'lib/client.node.js', `got ${a}`);
const b = compat.resolveClientEntry(scope, 'fake-browser-only');
ok('A 条件映射：缺 node 时用 browser/default', b === 'lib/client.browser.js', `got ${b}`);
const s = compat.resolveClientEntry(scope, 'fake-string');
ok('B 字符串 exports 形态', s === 'lib/entry.js', `got ${s}`);
const l = compat.resolveClientEntry(scope, 'fake-legacy');
ok('C 老内核回落 lib/client.js', l === 'lib/client.js', `got ${l}`);
const n = compat.resolveClientEntry(scope, 'fake-nothing');
ok('D 都没有 → null（不伪装成通过）', n === null, `got ${n}`);
ok('D 未知包 → null', compat.resolveClientEntry(scope, 'no-such-pkg') === null);
ok('D 空参数 → null', compat.resolveClientEntry(null, 'fake-cond') === null && compat.resolveClientEntry(scope, '') === null);

/* ---------- E 真内核（有就跑，没有就跳过，不算通过也不算失败） ---------- */
const CANDIDATES = [];
try {
  const info = compat.readKernelInfo();
  if (info && info.found && info.jsRoot) CANDIDATES.push({ label: `在跑内核 ${info.version}`, jsRoot: info.jsRoot });
} catch { /* ignore */ }
const alphaBase = join(PKG_ROOT, '.alpha-cache');
if (existsSync(alphaBase)) {
  for (const v of require('node:fs').readdirSync(alphaBase)) {
    const p = join(alphaBase, v, 'node_modules', '@deepseek-ai');
    if (existsSync(join(p, 'dsh-client-connection'))) CANDIDATES.push({ label: `预研树 ${v}`, jsRoot: p });
  }
}
const altAlpha = join(resolve(PKG_ROOT, '..'), '.alpha-cache');
if (existsSync(altAlpha)) {
  for (const v of require('node:fs').readdirSync(altAlpha)) {
    const p = join(altAlpha, v, 'node_modules', '@deepseek-ai');
    if (existsSync(join(p, 'dsh-client-connection'))) CANDIDATES.push({ label: `预研树(工作区根) ${v}`, jsRoot: p });
  }
}

for (const c of CANDIDATES) {
  const rel = compat.resolveClientEntry(c.jsRoot, 'dsh-client-connection');
  const text = rel ? readFileSync(join(c.jsRoot, 'dsh-client-connection', rel), 'utf8') : '';
  ok(`E ${c.label}：客户端入口可解析且存在（${rel || 'null'}）`,
    !!rel && text.length > 0);
  ok(`E ${c.label}：入口里有官方传输层 async call(channel, endpoint, payload, signal)`,
    text.includes('async call(channel, endpoint, payload, signal)'));
  ok(`E ${c.label}：入口里有 {ok:true,value}/{ok:false,error:{...}} 信封校验`,
    text.includes('invalid server-response result') && text.includes('result.ok === true'));
}
if (CANDIDATES.length === 0) console.log('SKIP E 本机没有可读内核树（预研树/在跑内核都没找到）');

rmSync(sandbox, { recursive: true, force: true });

console.log(`\n===== client-entry.test: ${pass}/${pass + fail} ok, ${fail} failed =====`);
process.exit(fail ? 1 : 0);
