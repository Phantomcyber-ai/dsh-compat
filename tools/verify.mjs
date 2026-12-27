/**
 * dsh-compat / tools/verify.mjs — 兼容层落地后的四道验证闸门
 *
 *   ① vendored 副本 sha256 与单一事实源一致（等价 vendor --check）
 *   ② 全部改动文件语法可解析（CJS 用 vm.Script、ESM 用真 import）
 *   ③ 宿主半段「真 cordis」冒烟：用内核自带的 @deepseek-ai/cordis 真跑各插件 apply，
 *      不允许抛错（缺服务只会 pending，不算失败）—— 这是 client-modules 那类
 *      「改完源码不生效/loaded without registering」问题的宿主侧对拍
 *   ④ 客户端半段 classic-script 编译：把 dsh-compat + 三个插件 client.js 拼成 combo，
 *      用 vm.Script 真编译（必须 classic script 语义，node --check 会误判成 ESM）
 *
 * 用法：pwsh -File tools/run-node.ps1 tools/verify.mjs
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import vm from 'node:vm';

const require = (await import('node:module')).createRequire(import.meta.url);
const compat = require('../lib/local.cjs');

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const manifest = JSON.parse(readFileSync(join(PKG_ROOT, 'plugins.json'), 'utf8'));
const PROFILE_NM = join(manifest.runtime.profileRoot, 'node_modules');

const results = [];
const check = (name, ok, detail) => {
  results.push({ name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
};

const sha = (text) => createHash('sha256').update(text).digest('hex');

/* ---------------- ① vendored 副本一致性 ---------------- */
const localSha = sha(readFileSync(join(PKG_ROOT, 'lib', 'local.cjs'), 'utf8'));
const clientSha = sha(readFileSync(join(PKG_ROOT, 'lib', 'client-helpers.js'), 'utf8'));
for (const t of manifest.targets) {
  const copy = join(t.root, t.host);
  const text = existsSync(copy) ? readFileSync(copy, 'utf8') : '';
  const m = text.match(/sha256:\s*([0-9a-f]{64})/);
  check(`vendored host copy in sync: ${t.id}`, m !== null && m[1] === localSha, m ? m[1].slice(0, 12) : 'missing');
  if (t.client) {
    const ctext = readFileSync(join(t.root, t.client), 'utf8');
    const cm = ctext.match(/client-helpers\.js sha256=([0-9a-f]{64})/);
    check(`vendored client inline in sync: ${t.id}`, cm !== null && cm[1] === clientSha, cm ? cm[1].slice(0, 12) : 'markers missing');
  }
}

/* ---------------- ② 语法 ---------------- */
const esmFiles = [
  join(PKG_ROOT, 'lib', 'index.js'),
  join(manifest.targets[0].root, 'lib', 'index.js'),
  join(manifest.targets[0].root, 'lib', 'modules', 'token-budget.js'),
  join(manifest.targets[1].root, 'lib', 'index.js'),
  join(manifest.targets[2].root, 'lib', 'index.js'),
  join(manifest.targets[3].root, 'lib', 'index.js'),
];
const cjsFiles = [
  join(PKG_ROOT, 'lib', 'local.cjs'),
  ...manifest.targets.map((t) => join(t.root, t.host)),
];
// 客户端半段全是 classic script（不能当 ESM import，只能 vm.Script 编译）
const classicFiles = [
  join(PKG_ROOT, 'lib', 'client.js'),
  ...manifest.targets.filter((t) => t.client).map((t) => join(t.root, t.client)),
];

for (const file of cjsFiles) {
  try { new vm.Script(readFileSync(file, 'utf8'), { filename: file }); check(`syntax(CJS) ${file.replace(/\\/g, '/').split('/').slice(-2).join('/')}`, true); }
  catch (err) { check(`syntax(CJS) ${file}`, false, err.message); }
}
for (const file of classicFiles) {
  try { new vm.Script(readFileSync(file, 'utf8'), { filename: file }); check(`syntax(classic-script) ${file.replace(/\\/g, '/').split('/').slice(-2).join('/')}`, true); }
  catch (err) { check(`syntax(classic-script) ${file}`, false, err.message); }
}
for (const file of esmFiles) {
  try { await import(pathToFileURL(file).href); check(`import(ESM) ${file.replace(/\\/g, '/').split('/').slice(-2).join('/')}`, true); }
  catch (err) { check(`import(ESM) ${file}`, false, err.message); }
}

/* ---------------- ③ 真 cordis 冒烟（宿主半段） ---------------- */
const kernel = compat.readKernelInfo();
if (!kernel.found) {
  check('kernel found for cordis smoke', false, 'no DSH Desktop resources');
} else {
  const cordisUrl = pathToFileURL(join(kernel.jsRoot, 'cordis', 'lib', 'index.js')).href;
  let Context = null;
  try {
    const mod = await import(cordisUrl);
    Context = mod.Context || (mod.default && mod.default.Context);
    check('kernel cordis importable', !!Context, cordisUrl.split('/').slice(-4).join('/'));
  } catch (err) {
    check('kernel cordis importable', false, compat.messageOf(err));
  }
  if (Context) {
    // ⚠️ 必须**带桩服务**跑 apply：只 create fiber 的话 ctx.inject 回调根本不执行，
    //    像 2026-09-22 skill-manager 的 `Invalid effect`（inject 回调返回对象）就会被漏掉。
    //    共用 tests/lib/stub-cordis.mjs，与 tests/inject-effect.test.mjs 同一份实现。
    const { applyWithStubs, invalidEffectErrors } = await import(pathToFileURL(join(PKG_ROOT, 'tests', 'lib', 'stub-cordis.mjs')).href);
    const plugins = ['dsh-compat', 'dsh-rpc-fix', 'dsh-token-budget', 'dsh-wsl-panel', 'dsh-skill-manager'];
    for (const id of plugins) {
      const entry = join(PROFILE_NM, id, 'lib', 'index.js');
      if (!existsSync(entry)) { check(`cordis smoke ${id}`, false, 'profile copy missing'); continue; }
      const { errors, applied } = await applyWithStubs(Context, entry);
      const invalid = invalidEffectErrors(errors);
      check(`cordis smoke ${id}（带桩服务 apply：注入回调真跑）`, applied && invalid.length === 0,
        invalid.join(' | ') || (errors.length ? `其它错误: ${errors.join(' | ')}` : 'ok'));
    }
  }
}

/* ---------------- ④ combo 编译（client-modules 语义） ---------------- */
try {
  const combo = classicFiles.map((f) => readFileSync(f, 'utf8')).join(';\n');
  new vm.Script(combo, { filename: 'combo.js' });
  check('client combo compiles as classic script', true, `${classicFiles.length} bundles, ${combo.length} bytes`);
  const ids = [...combo.matchAll(/__ModuleLoader__\.load\(\{\s*id:\s*['"]([^'"]+)['"]/g)].map((m) => m[1]);
  check('combo registers every plugin id', new Set(ids).size === classicFiles.length, ids.join(', '));
} catch (err) {
  check('client combo compiles as classic script', false, compat.messageOf(err));
}

const failed = results.filter((r) => !r.ok);
console.log('');
console.log(`===== verify: ${results.length - failed.length}/${results.length} ok, ${failed.length} failed =====`);
for (const f of failed) console.log(`  FAIL ${f.name} — ${f.detail}`);
process.exit(failed.length ? 1 : 0);
