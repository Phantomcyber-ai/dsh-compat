/**
 * dsh-compat / tools/alpha-check.mjs — 未发布内核（alpha / next）的运行时冒烟
 *
 * 与 bin/preflight.mjs（静态对拍）配套：这里**真 import alpha 的代码**，验证
 *   ① 导出名 diff：alpha 相对本机在跑的内核，少了哪些导出（我们消费的导出一个不能少）
 *   ② alpha 真 `defineTool`：用两个插件的**真实参数 spec** 造工具，必须不抛错
 *      （skill-manager 1.18.0 起为渐进披露双工具：enum 不再是字面量，守卫校验源码里的
 *       progressive 常量展开形态，枚举值从 progressive.js 文本提取）
 *   ③ alpha 真类：`HostConnectionService` 的 `rpc`/`fetch`/`register` 都还在（决定我们走哪一档；
 *      `requestRejection` 0.3.0-rc.1 起内核移除 → 改为披露项，不再作为 FAIL 预期）、
 *      `WebServer.prototype.register`、`SystemPrompt.prototype.context/section`
 *   ④ 结果信封：用 compat.normalizeResult 真跑三种入参，形状必须匹配 alpha 客户端的校验要求
 *
 * 用法：
 *   pwsh -File tools/run-node.ps1 tools/alpha-check.mjs                       # 默认用 .alpha-cache 里最新那棵
 *   pwsh -File tools/run-node.ps1 tools/alpha-check.mjs --tree .alpha-cache/0.1.7-alpha.1/node_modules/@deepseek-ai
 *
 * 退出码 = FAIL 数 > 0 ? 1 : 0。import 失败（预研树缺第三方依赖）只记 WATCH，不伪装成通过。
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const compat = require(join(PKG_ROOT, 'lib', 'local.cjs'));

const argv = process.argv.slice(2);
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

/* ---------------- 定位 alpha 树 ---------------- */
function latestAlphaTree() {
  const base = join(PKG_ROOT, '.alpha-cache');
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).filter((v) => existsSync(join(base, v, 'node_modules', '@deepseek-ai')));
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const last = versions[versions.length - 1];
  return last ? join(base, last, 'node_modules', '@deepseek-ai') : null;
}
const tree = argValue('--tree') ? resolve(argValue('--tree')) : latestAlphaTree();
const installedInfo = compat.readKernelInfo();
const installed = installedInfo.found ? installedInfo.jsRoot : null;

if (!tree || !existsSync(tree)) {
  console.log('未找到预研内核树。先抓一份：pwsh -File tools/fetch-kernel.ps1 -Version 0.1.7-alpha.1');
  process.exit(2);
}

const results = [];
const check = (kind, name, ok, detail) => {
  results.push({ kind, name, ok: !!ok, detail: detail || '' });
  console.log(`${ok ? (kind === 'WATCH' ? 'WATCH' : 'PASS ') : 'FAIL '} ${name}${detail ? ' — ' + detail : ''}`);
};

const versionOf = (root, pkg) => {
  try { return JSON.parse(readFileSync(join(root, pkg, 'package.json'), 'utf8')).version; } catch (e) { return '?'; }
};

console.log(`alpha 树 : ${tree}`);
console.log(`在跑内核 : ${installed || 'n/a'}（${installed ? installedInfo.version : '?'}）`);
console.log(`版本     : ${['dsh-session', 'dsh-tools', 'dsh-client-connection'].map((p) => p + '@' + versionOf(tree, p)).join('  ')}`);
console.log('');

/* ---------------- ① 导出名 diff ---------------- */
/**
 * 客户端入口解析：走 compat.resolveClientEntry（`exports["./client"]` 条件映射感知）。
 * 0.2.1-alpha.4 起 dsh-client-connection 拆成 client.node.js / client.browser.js，
 * 写死 lib/client.js 会得到「alpha 树缺文件」的假 WATCH。
 */
const clientEntry = (root, pkg) => (root ? compat.resolveClientEntry(root, pkg) : null) || 'lib/client.js';

const PACKAGES = [
  { pkg: 'dsh-session', file: 'lib/index.js', consumed: ['eventAt', 'append', 'surface', 'requestContext'] },
  { pkg: 'dsh-tools', file: 'lib/index.js', consumed: ['defineTool'] },
  { pkg: 'dsh-system-prompt', file: 'lib/index.js', consumed: [] },
  { pkg: 'dsh-client-connection', file: 'lib/index.js', consumed: ['HostConnectionService'] },
  { pkg: 'dsh-host-webserver', file: 'lib/index.js', consumed: ['WebServer'] },
  { pkg: 'dsh-client-ui-sidebar', file: 'lib/client.js', client: true, consumed: [] },
  { pkg: 'dsh-client-ui-layout', file: 'lib/client.js', client: true, consumed: [] },
  { pkg: 'dsh-client-ui-settings-general', file: 'lib/client.js', client: true, consumed: [] },
];

function exportNames(file) {
  if (!existsSync(file)) return null;
  const text = readFileSync(file, 'utf8');
  const names = new Set();
  for (const m of text.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const cleaned = part.trim();
      if (!cleaned) continue;
      const asMatch = cleaned.match(/\bas\s+([A-Za-z0-9_$]+)$/);
      names.add(asMatch ? asMatch[1] : cleaned.split(/\s+/)[0]);
    }
  }
  for (const m of text.matchAll(/export\s+(?:async\s+)?(?:const|let|var|function|class)\s+([A-Za-z0-9_$]+)/g)) names.add(m[1]);
  if (/export\s+default/.test(text)) names.add('default');
  return names;
}

for (const entry of PACKAGES) {
  const alphaRel = entry.client ? clientEntry(tree, entry.pkg) : entry.file;
  const baseRel = entry.client ? clientEntry(installed, entry.pkg) : entry.file;
  const alphaFile = join(tree, entry.pkg, alphaRel);
  const baseFile = installed ? join(installed, entry.pkg, baseRel) : null;
  if (!existsSync(alphaFile)) { check('FAIL', `[导出 diff] ${entry.pkg}/${alphaRel} 在 alpha 树里存在`, false, '文件缺失'); continue; }
  const alphaNames = exportNames(alphaFile);
  if (!baseFile || !existsSync(baseFile)) {
    check('WATCH', `[导出 diff] ${entry.pkg} 与本机对比`, true, `本机无此文件，只统计 alpha 导出 ${alphaNames.size} 个`);
    continue;
  }
  const baseNames = exportNames(baseFile);
  const removed = [...baseNames].filter((n) => !alphaNames.has(n));
  const added = [...alphaNames].filter((n) => !baseNames.has(n));
  const consumedRemoved = removed.filter((n) => entry.consumed.includes(n));
  check(consumedRemoved.length ? 'FAIL' : removed.length ? 'WATCH' : 'PASS',
    `[导出 diff] ${entry.pkg}（${baseNames.size} → ${alphaNames.size}）`,
    consumedRemoved.length === 0,
    (consumedRemoved.length ? `**我们消费的导出被移除**: ${consumedRemoved.join(', ')}` : '我们消费的导出都在') +
    (removed.length ? `｜移除: ${removed.join(', ')}` : '') + (added.length ? `｜新增: ${added.join(', ')}` : ''));
}

/* ---------------- ② alpha 真 defineTool 冒烟 ---------------- */
/** 预研树缺第三方依赖（不是契约问题）→ WATCH 而不是 FAIL；别的异常才算 FAIL */
const isDepMissing = (err) => /Cannot find package|Cannot find module|ERR_MODULE_NOT_FOUND/.test(compat.messageOf(err));
/** 从插件源码里取真实 spec（并校验它没漂移），避免冒烟用一份假的 spec 骗过自己 */
function specFromSource(file, anchor, expect) {
  const text = readFileSync(file, 'utf8');
  for (const needle of expect) {
    if (!text.includes(needle)) return { ok: false, reason: `spec 漂移：源码里找不到 ${JSON.stringify(needle)}` };
  }
  return { ok: true, anchor };
}

const TB_HISTORY = '<workspace>/dsh-token-budget/lib/modules/history.js';
const SKM_INDEX = '<home>/DSH/dsh-skill-manager/lib/index.js';
const SKM_PROGRESSIVE = '<home>/DSH/dsh-skill-manager/lib/progressive.js';

let alphaDefineTool = null;
try {
  const mod = await import(pathToFileURL(join(tree, 'dsh-tools', 'lib', 'index.js')).href);
  alphaDefineTool = typeof mod.defineTool === 'function' ? mod.defineTool : null;
  check('FAIL', 'alpha dsh-tools 可 import 且导出 defineTool', !!alphaDefineTool, alphaDefineTool ? 'ok' : 'defineTool 不是函数');
} catch (err) {
  check(isDepMissing(err) ? 'WATCH' : 'FAIL', 'alpha dsh-tools 可 import', isDepMissing(err),
    `预研树缺依赖（${compat.messageOf(err)}）→ 该档由静态对拍覆盖`);
}

if (alphaDefineTool) {
  const guard = specFromSource(TB_HISTORY, 'dsh_history_search', ['query: { type: \'string\', required: true', 'enum: [\'relevant\', \'exact\']']);
  check('WATCH', 'token-budget 工具 spec 未漂移（冒烟输入可信）', guard.ok, guard.ok ? 'ok' : guard.reason);
  if (guard.ok) {
    try {
      const tool = alphaDefineTool({
        name: 'dsh_history_search',
        description: 'alpha smoke',
        parameters: {
          query: { type: 'string', required: true, description: 'q' },
          mode: { type: 'string', enum: ['relevant', 'exact'], description: 'm' },
          scope: { type: 'string', enum: ['surface', 'all'] },
          limit: { type: 'number' },
          chars: { type: 'number' },
          type: { type: 'string' },
        },
        output: { schema: { type: 'object', additionalProperties: true }, render: () => [{ type: 'text', text: 'x' }] },
        async execute() { return {}; },
      });
      check('FAIL', 'alpha defineTool 接受 token-budget 的真实 spec（隐式 property-map + required/enum）',
        tool && tool.name === 'dsh_history_search' && tool.parameters.type === 'object', JSON.stringify(tool && { name: tool.name, required: tool.parameters && tool.parameters.required }));
    } catch (err) {
      check('FAIL', 'alpha defineTool 接受 token-budget 的真实 spec', false, compat.messageOf(err));
    }
  }

  /* skill-manager 1.18.0 起渐进披露双工具：enum 是 progressive 常量动态展开，字面量守卫必然失配
     （2026-12-27 修）。守卫校验源码里的展开形态；枚举值从 progressive.js **文本**提取，
     不 import 插件模块（避免模块级副作用与依赖解析）。 */
  const guard2 = specFromSource(SKM_INDEX, 'skill_manager', [
    'enum: [...progressive.READ_ACTIONS, ...progressive.DISCLOSURE_ACTIONS]',
  ]);
  const guard3 = specFromSource(SKM_INDEX, 'skill_manager_write', [
    'enum: [...progressive.WRITE_ACTIONS]',
  ]);
  const progText = existsSync(SKM_PROGRESSIVE) ? readFileSync(SKM_PROGRESSIVE, 'utf8') : null;
  const extractEnum = (constName) => {
    if (!progText) return null;
    const m = new RegExp(`export const ${constName} = Object\\.freeze\\(\\[([^\\]]*)\\]`).exec(progText);
    return m ? [...m[1].matchAll(/"([^"]+)"|'([^']+)'/g)].map((x) => x[1] ?? x[2]) : null;
  };
  const toolRead = (progText && /export const TOOL_READ = "([^"]+)"/.exec(progText)?.[1]) || 'skill_manager';
  const toolWrite = (progText && /export const TOOL_WRITE = "([^"]+)"/.exec(progText)?.[1]) || 'skill_manager_write';
  const readEnum = extractEnum('READ_ACTIONS');
  const disclosureEnum = extractEnum('DISCLOSURE_ACTIONS');
  const writeEnum = extractEnum('WRITE_ACTIONS');
  const enumsOk = guard2.ok && guard3.ok && !!readEnum?.length && !!disclosureEnum?.length && !!writeEnum?.length;
  check('WATCH', 'skill-manager 工具 spec 未漂移（渐进披露双工具，enum 走 progressive 常量）', enumsOk,
    enumsOk
      ? `ok（${toolRead} enum=${readEnum.length + disclosureEnum.length} 项 / ${toolWrite} enum=${writeEnum.length} 项）`
      : (guard2.reason || guard3.reason || 'progressive.js 常量提取失败 → 人工核对工具面'));
  if (enumsOk) {
    const smokeSkmTool = async (name, enumValues) => {
      try {
        const tool = alphaDefineTool({
          name,
          description: 'alpha smoke',
          parameters: {
            action: { type: 'string', enum: enumValues, description: 'a' },
            name: { type: 'string' },
            query: { type: 'string' },
            limit: { type: 'number' },
          },
          output: { schema: { type: 'object', additionalProperties: true }, render: () => [] },
          async execute() { return {}; },
        });
        check('FAIL', `alpha defineTool 接受 skill-manager 的真实 spec（${name}）`, !!tool && tool.name === name);
      } catch (err) {
        check('FAIL', `alpha defineTool 接受 skill-manager 的真实 spec（${name}）`, false, compat.messageOf(err));
      }
    };
    await smokeSkmTool(toolRead, [...readEnum, ...disclosureEnum]);
    await smokeSkmTool(toolWrite, [...writeEnum]);
  }
}

/* ---------------- ③ alpha 真类：降级链依赖的方法是否还在 ---------------- */
const hasMember = (proto, m) => {
  if (!proto) return false;
  return Object.getOwnPropertyDescriptor(proto, m) !== undefined
    || Object.getOwnPropertyDescriptor(Object.getPrototypeOf(proto) || {}, m) !== undefined;
};
async function smokeClass(pkg, className, methods, note) {
  try {
    const mod = await import(pathToFileURL(join(tree, pkg, 'lib', 'index.js')).href);
    const klass = mod[className];
    if (typeof klass !== 'function') { check('FAIL', `alpha ${pkg} 导出 ${className}`, false, '不是构造函数'); return null; }
    const proto = klass.prototype;
    const missing = methods.filter((m) => !hasMember(proto, m));
    check(missing.length ? 'FAIL' : 'PASS', `alpha ${pkg}: ${className} 仍提供 ${methods.join(' / ')}`, missing.length === 0,
      missing.length ? `缺失: ${missing.join(', ')}` : (note || 'ok'));
    return proto;
  } catch (err) {
    check(isDepMissing(err) ? 'WATCH' : 'FAIL', `alpha ${pkg}: ${className} 可 import`, isDepMissing(err),
      `预研树缺依赖（${compat.messageOf(err)}）→ 该档由静态对拍覆盖`);
    return null;
  }
}

const connProto = await smokeClass('dsh-client-connection', 'HostConnectionService', ['rpc', 'fetch', 'register'],
  '新档 fetch.register 与老档 rpc.handle 都在 → 我们仍会走「新接口优先」');
if (connProto) {
  // requestRejection：0.3.0-rc.1 起内核移除，compat tier-3 死路径自动降级 → 只披露不设 FAIL 预期（2026-12-27 修）
  check('WATCH', 'alpha dsh-client-connection: HostConnectionService.requestRejection（披露项）', true,
    hasMember(connProto, 'requestRejection')
      ? '还在（旧线内核）'
      : '已移除（0.3.0-rc.1 起既有状态，tier-3 死路径自降级，非本轮回归）');
}
await smokeClass('dsh-host-webserver', 'WebServer', ['register'], '兜底档 webServer.register 在');
await smokeClass('dsh-system-prompt', 'SystemPrompt', ['context', 'section'], 'systemPrompt 注入两档都在');

/* ---------------- ④ 结果信封：我们的规范化产物必须匹配 alpha 客户端的校验 ---------------- */
{
  const clientFile = join(tree, 'dsh-client-connection', clientEntry(tree, 'dsh-client-connection'));
  const text = existsSync(clientFile) ? readFileSync(clientFile, 'utf8') : '';
  const requiresOkValue = text.includes('invalid server-response result') && text.includes('result.ok === true');
  check(requiresOkValue ? 'PASS' : 'WATCH', 'alpha 客户端仍要求 {ok:true,value} / {ok:false,error:{…}} 信封', true,
    requiresOkValue ? '契约未变，compat.normalizeResult 的形状匹配' : '校验文本变了 → 人工复核 normalizeResult');

  const raw = compat.normalizeResult({ hello: 'world' });
  const strErr = compat.normalizeResult({ ok: false, error: '文本错误' });
  const kept = compat.normalizeResult({ ok: true, value: 42 });
  const okShapes = raw.ok === true && raw.value.hello === 'world'
    && strErr.ok === false && typeof strErr.error === 'object' && strErr.error.message === '文本错误'
    && kept.ok === true && kept.value === 42;
  check(okShapes ? 'PASS' : 'FAIL', 'compat.normalizeResult 产出 alpha 能吃下的信封', okShapes,
    JSON.stringify({ raw, strErr, kept }).slice(0, 160));
}

/* ---------------- ⑤ 关键函数体逐字对拍（安装版 vs alpha）---------------- */
/** 从源码里按名字抓一个函数体（大括号配对），找不到返回 null */
function extractFunctionBody(text, name) {
  const patterns = [`function ${name}(`, `async function ${name}(`, `function ${name} (`];
  let start = -1;
  for (const p of patterns) { start = text.indexOf(p); if (start !== -1) break; }
  if (start === -1) {
    // 箭头/方法简写形态：`name(args) {`
    const alt = new RegExp(`\\b${name}\\s*\\([^)]*\\)\\s*\\{`);
    const m = alt.exec(text);
    if (!m) return null;
    start = m.index + m[0].length - 1;
  } else {
    start = text.indexOf('{', start);
  }
  if (start === -1) return null;
  let depth = 0;
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === '{') depth += 1;
    else if (ch === '}') { depth -= 1; if (depth === 0) return text.slice(start, i + 1); }
  }
  return null;
}
const normalize = (s) => s.replace(/\s+/g, ' ').trim();

const FUNCS = [
  { pkg: 'dsh-session', file: 'lib/index.js', name: 'isReplaceOp', why: 'surfaceOp 键集判定（0.1.5 改名事故）' },
  { pkg: 'dsh-session', file: 'lib/index.js', name: 'assertSystemHeadRewrite', alphaName: 'assertSystemSectionMetadata', why: 'surface 节点 0（系统提示词）保护（0.2.3-alpha 改名，两侧均接受新/旧名）' },
  { pkg: 'dsh-client-connection', file: 'lib/client.js', client: true, name: 'parseConnectionResponse', why: 'RPC 结果信封校验（我们所有 handler 的返回形状）' },
  { pkg: 'dsh-client-connection', file: 'lib/index.js', name: 'assertFetchRoute', why: '新接口 exact 路径校验（/api/<单段>）' },
];

for (const fn of FUNCS) {
  const alphaPath = join(tree, fn.pkg, fn.client ? clientEntry(tree, fn.pkg) : fn.file);
  const basePath = installed ? join(installed, fn.pkg, fn.client ? clientEntry(installed, fn.pkg) : fn.file) : null;
  const alphaText = existsSync(alphaPath) ? readFileSync(alphaPath, 'utf8') : null;
  const baseText = basePath && existsSync(basePath) ? readFileSync(basePath, 'utf8') : null;
  if (alphaText === null) { check('WATCH', `[函数体] ${fn.pkg}:${fn.name}`, false, 'alpha 树缺文件'); continue; }
  if (baseText === null) { check('WATCH', `[函数体] ${fn.pkg}:${fn.name}`, true, '本机无此文件，跳过对拍'); continue; }
  /* 两侧都先试改名映射（alphaName）再回落本名 —— 0.4.0-rc.1 与 rc.5 都已用新名，
     只对 installed 用旧名会假报「抓不到函数体」（2026-12-27 修） */
  const a = extractFunctionBody(alphaText, fn.alphaName || fn.name) ?? extractFunctionBody(alphaText, fn.name);
  const b = extractFunctionBody(baseText, fn.alphaName || fn.name) ?? extractFunctionBody(baseText, fn.name);
  if (a === null || b === null) { check('WATCH', `[函数体] ${fn.pkg}:${fn.name}`, false, `抓不到函数体（alpha=${a === null ? 'missing' : 'ok'}, installed=${b === null ? 'missing' : 'ok'}）→ 可能改名了`); continue; }
  const same = normalize(a) === normalize(b);
  const detail = same
    ? `${fn.why} —— 逐字一致`
    : `${fn.why} —— **有差异**（安装版 ${normalize(b).length} 字符 / alpha ${normalize(a).length} 字符），差异首段: ${(() => {
      const an = normalize(a); const bn = normalize(b);
      for (let i = 0; i < Math.max(an.length, bn.length); i += 1) if (an[i] !== bn[i]) return `…${bn.slice(Math.max(0, i - 40), i + 60)} ⇢ …${an.slice(Math.max(0, i - 40), i + 60)}`;
      return '(前缀相同)';
    })()}`;
  check(same ? 'PASS' : 'FAIL', `[函数体] ${fn.pkg}:${fn.name}`, same, detail);
}

/* ---------------- ⑥ assertMessageEventShape 分支级对拍 ----------------
 * 这是 0.1.5 事故的同型函数（写入不校验、恢复才校验；不合规 = 整份会话拒载）。
 * 整体逐字对比太粗（内核放宽 tool/result 校验是良性变更），要按**消息类型分支**分别判定：
 *   - 共享前导（id/role/content/source）改动 → 影响我们写的 user/message → FAIL
 *   - system/message 分支改动 → 我们只读不写 → WATCH，但要点明「alpha 写的会话在旧内核上读不了」的降级风险
 *   - assistant/message、tool/result 分支改动 → 我们不写 → WATCH
 */
{
  const read = (root) => {
    const f = join(root, 'dsh-session', 'lib', 'index.js');
    return existsSync(f) ? readFileSync(f, 'utf8') : null;
  };
  const alphaText = read(tree);
  const baseText = installed ? read(installed) : null;
  const alphaBody = alphaText ? extractFunctionBody(alphaText, 'assertMessageEventShape') : null;
  const baseBody = baseText ? extractFunctionBody(baseText, 'assertMessageEventShape') : null;
  if (!alphaBody || !baseBody) {
    check('WATCH', '[分支对拍] assertMessageEventShape', false, '抓不到函数体（可能改名）→ 人工复核');
  } else {
    const MARKERS = [
      { id: 'prelude(共享：id/role/content/source)', start: null, end: 'if (type === "system/message")', write: true },
      { id: 'system/message', start: 'if (type === "system/message")', end: 'if (type === "assistant/message")', write: false },
      { id: 'assistant/message', start: 'if (type === "assistant/message")', end: 'if (type !== "tool/result")', write: false },
      { id: 'tool/result', start: 'if (type !== "tool/result")', end: null, write: false },
    ];
    for (const m of MARKERS) {
      const slice = (body) => {
        const from = m.start === null ? 0 : body.indexOf(m.start);
        const to = m.end === null ? body.length : body.indexOf(m.end, from === -1 ? 0 : from);
        if (from === -1) return null;
        const end = to === -1 ? body.length : to;
        return normalize(body.slice(from, end));
      };
      const a = slice(alphaBody);
      const b = slice(baseBody);
      if (a === null || b === null) { check('WATCH', `[分支对拍] ${m.id}`, true, '分支锚点缺失（结构变了）→ 人工复核'); continue; }
      const same = a === b;
      if (same) { check('PASS', `[分支对拍] ${m.id}`, true, '逐字一致'); continue; }
      const excerpt = (() => {
        for (let i = 0; i < Math.max(a.length, b.length); i += 1) if (a[i] !== b[i]) return `安装版 …${b.slice(Math.max(0, i - 30), i + 70)}｜alpha …${a.slice(Math.max(0, i - 30), i + 70)}`;
        return '(仅长度不同)';
      })();
      if (m.write) {
        check('FAIL', `[分支对拍] ${m.id}`, false, `**我们写这条消息**，校验规则变了：${excerpt}`);
      } else {
        const risk = m.id === 'system/message'
          ? '（我们只读不写；但 alpha 写的 system/message 用 kind="system-prompt"，在旧内核 rc.2 上会因要求 kind="plugin" 而**整份会话拒载** → 降级方向有风险）'
          : '（我们不写这条消息 → 无直接影响）';
        check('WATCH', `[分支对拍] ${m.id}`, true, `规则变了：${excerpt} ${risk}`);
      }
    }
  }
}

const failed = results.filter((r) => !r.ok);
console.log('');
console.log(`===== alpha-check: ${results.length - failed.length}/${results.length} ok, ${failed.length} failed =====`);
for (const f of failed) console.log(`  FAIL ${f.name} — ${f.detail}`);
process.exit(failed.length ? 1 : 0);
