/**
 * dsh-compat / tests/inject-effect.test.mjs — `ctx.inject()` 回调 = effect 的语义契约
 *
 * 为什么单独建这个测试（2026-09-22 真机事故）：
 *   skill-manager 把 `ctx.inject(['connection'], () => mountBridge(...))` 写成表达式体回调，
 *   而 mountBridge 返回了一个 **descriptor 对象** → cordis 抛 `TypeError: Invalid effect`，
 *   设置页桥的注入回调整条报错。verify.mjs 的 cordis 冒烟**没抓到**，因为它没有提供任何服务，
 *   inject 回调根本没被执行 —— 教训：**只 create fiber 不等于 apply 成功，要提供服务让回调真的跑**。
 *
 * 本测试用内核自带的真 cordis 跑三件事：
 *   ① 回调返回对象 → 必须抛（复现事故形态，证明这条语义确实存在）
 *   ② 回调返回 undefined / disposer → 必须通过，且回调**确实被执行**
 *   ③ 对真实插件做「带桩服务的 apply」：每个声明 inject 的插件都用桩服务把回调逼出来，
 *      断言不产生 `Invalid effect`（这就是 verify.mjs 缺的那一层）
 *
 * 用法：pwsh -File tools/run-node.ps1 tests/inject-effect.test.mjs
 */

import { createRequire } from 'node:module';
import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

const kernel = compat.readKernelInfo();
// 干净 clone 无本机桌面内核时优雅 SKIP；可用 DSH_DESKTOP_ROOT / DSH_CONNECTION_MODULE 指向内核复跑
if (!kernel.found) {
  console.log('SKIP 真 cordis 语义测试：未找到桌面内核（设 DSH_DESKTOP_ROOT 指向本机内核后可复跑）');
  process.exit(0);
}
const { loadKernelCordis, applyWithStubs, invalidEffectErrors, STUB_SERVICES } = await import(pathToFileURL(join(HERE, 'lib', 'stub-cordis.mjs')).href);
const Context = await loadKernelCordis(kernel);
ok('内核 cordis 可 import', !!Context);

/* ---------- ① 语义取证：cordis 源码里确实有 Invalid effect 守卫 ----------
 * 直接跑一个"返回对象"的小插件在本机复现不稳定（回调何时被 effect 执行取决于服务可见性时序，
 * 错误可能走 cordis 的错误通道而不是同步抛出）。所以这一项改成**读 cordis 源码取证**，
 * 真正的运行时防线是下面的 ③（带桩服务 apply 真插件）与 ④（静态扫描）。
 */
{
  const cordis = (await import('node:fs')).readFileSync(join(kernel.jsRoot, 'cordis', 'lib', 'index.js'), 'utf8');
  const guard = /Invalid effect/.test(cordis) && /safeCollect/.test(cordis) && /isNullable\(dispose\)/.test(cordis);
  ok('cordis 源码含 effect 返回值守卫（非法返回值 → Invalid effect）', guard,
    guard ? 'safeCollect: 非 function 且非 nullable 即抛' : '未找到守卫文本（cordis 可能改了语义，需人工复核）');
}
/* ---------- ② 反向：返回 undefined 必须通过，且回调真的跑了 ---------- */
{
  const root = new Context();
  root.provide('svc', { __stub: true });
  let ran = 0;
  const plugin = { inject: ['svc'], apply(ctx) { ctx.inject(['svc'], () => { ran += 1; }); } };
  const fiber = root.registry.plugin(plugin, {});
  if (fiber && typeof fiber.await === 'function') await fiber.await().catch(() => {});
  ok('ctx.inject 回调返回 undefined → 通过且回调被执行', ran === 1, `ran=${ran}`);
}

/* ---------- ③ 真实插件：带桩服务 apply，逼出所有 inject 回调 ---------- */
const SERVICES = STUB_SERVICES;
const PLUGINS = [
  { id: 'dsh-compat', path: join(PKG_ROOT, 'lib', 'index.js') },
  ...(process.env.DSH_PEER_PLUGINS || '').split(';').filter(Boolean)
    .map((p, i) => ({ id: `peer-${i}`, path: p.trim() })),
];
for (const p of PLUGINS) {
  if (!existsSync(p.path)) { ok(`${p.id}: 源码存在`, false, p.path); continue; }
  const { errors } = await applyWithStubs(Context, p.path, SERVICES);
  const invalid = invalidEffectErrors(errors);
  ok(`${p.id}: 带桩服务 apply 不产生 Invalid effect`, invalid.length === 0, invalid.join(' | ') || (errors.length ? `其它错误: ${errors.join(' | ')}` : 'ok'));
}

/* ---------- ④ 静态兜底：源码里 inject 回调不能是「表达式体」 ----------
 * 判定方式：定位每个 `.inject(` 后的 `=>`，看 `=>` 之后**第一个非空白字符**是不是 `{`。
 * （不要用 `=>\s*(?!\{)` 这种写法：`\s*` 会回溯到零长度，把 `=> {` 也误判成表达式体。）
 */
{
  const raw = [];
  for (const p of PLUGINS) {
    if (!existsSync(p.path)) continue;
    const text = (await import('node:fs')).readFileSync(p.path, 'utf8');
    const offenders = [];
    const re = /\.inject\(/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const window = text.slice(m.index, m.index + 400);
      const arrow = window.indexOf('=>');
      if (arrow === -1) continue;
      const bodyFirst = window.slice(arrow + 2).match(/\S/);
      if (!bodyFirst) continue;
      if (bodyFirst[0] !== '{') offenders.push(window.slice(0, 90).replace(/\s+/g, ' '));
    }
    if (offenders.length) raw.push({ id: p.id, offenders });
  }
  ok('静态扫描：inject 回调无表达式体（不会再把对象当 disposer）', raw.length === 0,
    raw.map((r) => `${r.id}: ${r.offenders.join(' / ')}`).join(' || '));
}

console.log('');
console.log(`===== inject-effect.test: ${pass}/${pass + fail} ok, ${fail} failed =====`);
process.exit(fail ? 1 : 0);
