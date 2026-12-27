#!/usr/bin/env node
/**
 * peer-gate.mjs — 内核 peer 闸门自查。
 *
 * 背景：内核 ≥0.2.0 起，bundle 的 peerDependencies 若不覆盖运行版本，宿主的
 * peer 闸门会把整个 bundle **静默跳过**（插件消失、不报错、插件页标 incompatible）。
 * 官方 `pnpm install` 不会替我们回答「这个 profile 能不能升到 X」，所以单列一道闸门。
 *
 * 只比较**内核版本号同源**的 peer（`@deepseek-ai/dsh*`）以及 `dsh.engines.dsh`；
 * `@deepseek-ai/cordis`（4.x）与 `@deepseek-ai/schemastery`（3.x）是独立版本线，
 * 与内核版本无关，比较它们只会造出假 REJECT（本工具首版踩过这个坑）。
 *
 * 用法：
 *   node tools/peer-gate.mjs --runtime 0.2.2-rc.3
 *   node tools/peer-gate.mjs --runtime 0.2.2-rc.3 --dir <profile>/node_modules
 *   node tools/peer-gate.mjs --runtime 0.2.2-rc.3 --json
 *
 * 退出码：0 = 全部通过；1 = 至少一个包被拒；2 = 用法/环境错误。
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const arg = (name, fallback = null) => {
  const i = argv.indexOf(`--${name}`);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : fallback;
};

if (argv.includes('--help') || argv.includes('-h')) {
  console.log(readFileSync(new URL(import.meta.url)).toString().split('\n').slice(1, 22).map((l) => l.replace(/^\s*\/?\*+ ?/, '')).join('\n'));
  process.exit(0);
}

const runtime = arg('runtime');
if (!runtime) {
  console.error('peer-gate: 缺少 --runtime <内核版本>（如 0.2.2-rc.3）');
  process.exit(2);
}

const defaultDir = process.env.DSH_PROFILE_DIR
  ? join(process.env.DSH_PROFILE_DIR, 'node_modules')
  : '<DSH_HOME>/.dsh/profiles/desktop/node_modules';
const dir = arg('dir', defaultDir);
if (!existsSync(dir)) {
  console.error(`peer-gate: 找不到 node_modules 目录：${dir}`);
  process.exit(2);
}
const asJson = argv.includes('--json');

/* ---------------- semver 子集：够覆盖 peer 区间写法 ---------------- */
const parse = (v) => {
  const [core, pre] = String(v).trim().split('-');
  const [ma, mi, pa] = core.split('.').map(Number);
  if ([ma, mi, pa].some((n) => Number.isNaN(n))) throw new Error(`无法解析版本：${v}`);
  return { ma, mi, pa, pre: pre || null };
};
const cmpPre = (a, b) => {
  if (!a && !b) return 0;
  if (!a) return 1;
  if (!b) return -1;
  const A = a.split('.'), B = b.split('.');
  for (let i = 0; i < Math.max(A.length, B.length); i += 1) {
    const x = A[i], y = B[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const nx = /^\d+$/.test(x), ny = /^\d+$/.test(y);
    if (nx && ny) { if (+x !== +y) return +x - +y; }
    else if (nx !== ny) return nx ? -1 : 1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
};
const cmp = (a, b) => {
  const A = parse(a), B = parse(b);
  if (A.ma !== B.ma) return A.ma - B.ma;
  if (A.mi !== B.mi) return A.mi - B.mi;
  if (A.pa !== B.pa) return A.pa - B.pa;
  return cmpPre(A.pre, B.pre);
};
const satOne = (v, raw) => {
  const r = raw.trim();
  if (r === '' || r === '*' || r === 'x') return true;
  if (r.startsWith('^') || r.startsWith('~')) {
    const op = r[0], base = r.slice(1);
    if (cmp(v, base) < 0) return false;
    const B = parse(base), V = parse(v);
    if (op === '^') {
      if (B.ma !== 0) return V.ma === B.ma;
      if (B.mi !== 0) return V.ma === 0 && V.mi === B.mi;
      return V.ma === 0 && V.mi === 0 && V.pa === B.pa;
    }
    return V.ma === B.ma && V.mi === B.mi;
  }
  for (const part of r.split(/\s+/).filter(Boolean)) {
    if (part.startsWith('>=')) { if (cmp(v, part.slice(2)) < 0) return false; }
    else if (part.startsWith('<=')) { if (cmp(v, part.slice(2)) > 0) return false; }
    else if (part.startsWith('<')) { if (cmp(v, part.slice(1)) >= 0) return false; }
    else if (part.startsWith('>')) { if (cmp(v, part.slice(1)) <= 0) return false; }
    else if (/^[0-9]/.test(part)) { if (cmp(v, part) !== 0) return false; }
    else return false; // 无法识别的写法 → 不假装通过
  }
  return true;
};
const sat = (v, range) => String(range).split('||').some((r) => satOne(v, r));

/* ---------------- 逐包判定 ---------------- */
const isKernelPeer = (name) => name.startsWith('@deepseek-ai/dsh');
const packages = readdirSync(dir)
  .filter((n) => n.startsWith('dsh-'))
  .map((n) => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, n, 'package.json'), 'utf8'));
      return { name: pkg.name || n, version: pkg.version, peers: pkg.peerDependencies || {}, engines: pkg.dsh?.engines?.dsh || null };
    } catch {
      return null;
    }
  })
  .filter(Boolean);

const rejects = [];
for (const pkg of packages) {
  const failures = [];
  for (const [name, range] of Object.entries(pkg.peers)) {
    if (!isKernelPeer(name)) continue;
    if (!sat(runtime, range)) failures.push({ type: 'peer', name, range });
  }
  if (pkg.engines && !sat(runtime, pkg.engines)) failures.push({ type: 'engines', name: 'dsh.engines.dsh', range: pkg.engines });
  if (failures.length) rejects.push({ package: `${pkg.name}@${pkg.version}`, failures });
}

if (asJson) {
  console.log(JSON.stringify({ runtime, dir, checked: packages.length, rejects }, null, 2));
} else {
  for (const r of rejects) {
    console.log(`REJECT ${r.package}`);
    for (const f of r.failures) console.log(`       ${f.type === 'engines' ? 'engines.dsh' : f.name} = ${f.range}`);
  }
  const ok = packages.length - rejects.length;
  console.log(`\n===== peer-gate ${runtime}: ${packages.length} 包 / 通过 ${ok} / 拒绝 ${rejects.length} =====`);
  if (rejects.length) console.log('被拒的包会被宿主静默跳过（插件页标 incompatible）—— 先改 peer 区间再升内核。');
}
process.exit(rejects.length ? 1 : 0);
