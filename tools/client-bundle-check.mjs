/**
 * dsh-compat / tools/client-bundle-check.mjs — 重启前的客户端 bundle 闸门
 *
 * 为什么要有它：DSH 把 combo URL 里所有 `exports["./client"]` 文件**原样拼接**成一个
 * classic script 执行（见 dsh-client-modules）。任何一个 client bundle 里出现 `import`/`export`
 * 或语法错误 → 整条 combo 失效 → 所有客户端模块都不注册，而内核只报列表里第一个 id 的
 * `loaded without registering`（真凶被藏在后面）。所以升级/换插件后，**重启前**先跑这个。
 *
 * 与 verify.mjs 的分工：verify.mjs 只覆盖 dsh-compat 的 4 个在册插件目标；
 * 本脚本扫描 profile 里**所有** `dsh-*` 包的 client 入口，插件升级后用得上。
 *
 * 用法
 *   pwsh -File tools/run-node.ps1 tools/client-bundle-check.mjs
 *   pwsh -File tools/run-node.ps1 tools/client-bundle-check.mjs --profile-dir <dir>
 *
 * 退出码 = 失败数 > 0 ? 1 : 0。`types` 条件（*.d.ts）不算 runtime 入口，自动跳过。
 */

import { readFileSync, readdirSync, existsSync, statSync } from 'node:fs';
import { join, resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const argv = process.argv.slice(2);
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

const manifest = JSON.parse(readFileSync(join(PKG_ROOT, 'plugins.json'), 'utf8'));
const profileRoot = argValue('--profile-dir') || manifest.runtime?.profileRoot;
const NM = join(profileRoot, 'node_modules');
if (!existsSync(NM)) {
  console.log(`profile node_modules not found: ${NM}`);
  process.exit(2);
}

const ESM_RE = /(^|\n)\s*(import\s+[^(]|import\s*\{|export\s+(default|const|function|class|\{))/;

const entries = [];
for (const name of readdirSync(NM)) {
  if (!name.startsWith('dsh-')) continue;
  const dir = join(NM, name);
  let st;
  try { st = statSync(dir); } catch { continue; }
  if (!st.isDirectory()) continue;
  const pkgPath = join(dir, 'package.json');
  if (!existsSync(pkgPath)) continue;
  let pkg;
  try { pkg = JSON.parse(readFileSync(pkgPath, 'utf8')); } catch { continue; }
  const exp = pkg.exports?.['./client'] ?? pkg.exports?.['./client.js'];
  const files = [];
  if (typeof exp === 'string') files.push(exp);
  else if (exp && typeof exp === 'object') {
    for (const [cond, v] of Object.entries(exp)) {
      if (cond === 'types') continue;                 // .d.ts 不是 runtime 入口
      if (typeof v === 'string' && !v.endsWith('.d.ts')) files.push(v);
    }
  }
  if (!files.length) continue;
  entries.push({ name, version: pkg.version, dir, files });
}

let fail = 0;
for (const e of entries) {
  for (const rel of e.files) {
    const p = join(e.dir, rel.replace(/^\.\//, ''));
    if (!existsSync(p)) { console.log(`MISSING ${e.name}@${e.version} — ${rel}`); fail++; continue; }
    const src = readFileSync(p, 'utf8');
    const esm = ESM_RE.test(src);
    try {
      new vm.Script(src, { filename: p });             // classic-script 语义（node --check 会误判成 ESM）
      if (esm) { console.log(`FAIL  ${e.name}@${e.version} — ${rel}  含 ESM 语法，combo 会 SyntaxError`); fail++; }
      else console.log(`PASS  ${e.name}@${e.version} — ${rel}`);
    } catch (err) {
      console.log(`FAIL  ${e.name}@${e.version} — ${rel}  ${err.message}`);
      fail++;
    }
  }
}

const total = entries.reduce((n, e) => n + e.files.length, 0);
console.log(`\n共 ${entries.length} 个包 / ${total} 个 client 入口，失败 ${fail}`);
process.exit(fail ? 1 : 0);
