/**
 * dsh-compat / tests/fallback.test.mjs — 降级链功能测试（不依赖内核，跑的就是将要发布的那份代码）
 *
 * 覆盖：
 *   A. ensureRpcChannel 选档：新接口可用→fetch；只有老接口→rpc；都挂→自建 webServer 前缀路由；全无→none
 *   B. fetch 路由的线上信封：handler 结果被规范化成 {ok:true,value}/{ok:false,error:{...}}，
 *      且回给客户端的是官方 {type:'server-response',rpcId,result}
 *   C. 新旧入口同时注册（老 client bundle 仍可用）
 *   D. defineToolSafe：官方 defineTool 缺失时用本地兜底，且参数校验按 spec 生效
 *   E. contextSafe：context 抛错→section；两者都无→skipped（不抛）
 *   F. clientBridge 选档：/api 失败→回落 channel；两者都失败→裸 fetch
 *   G. registerSlotsSafe：主槽位未声明→超时回落备选槽位
 *
 * 用法：pwsh -File tools/run-node.ps1 tests/fallback.test.mjs
 */

import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const compat = require(join(resolve(HERE, '..'), 'lib', 'local.cjs'));

let pass = 0;
let fail = 0;
function ok(name, cond, detail) {
  if (cond) { pass += 1; console.log(`PASS ${name}`); }
  else { fail += 1; console.log(`FAIL ${name}${detail ? ' — ' + detail : ''}`); }
}

/* ---------- 假 ctx / connection ---------- */

function fakeCtx(services) {
  const map = services || {};
  return {
    _provided: {},
    get(name) { return map[name]; },
    inject(names, cb) { const scope = {}; for (const n of names) scope[n] = map[n]; if (names.every((n) => map[n])) cb(scope); },
    provide(name, value) { this._provided[name] = value; },
  };
}

function fetchCapable() {
  const routes = new Map();
  return {
    routes,
    fetch: { register(route) { if (routes.has(route.path)) throw new Error('duplicate fetch route ' + route.path); routes.set(route.path, route); return () => routes.delete(route.path); } },
  };
}

function rpcCapable(opts) {
  const channels = new Map();
  const o = opts || {};
  return {
    channels,
    rpc: {
      handle(channel, handler) {
        if (o.throwOnRpc) throw new Error('cannot get property "webServer" without inject');
        channels.set(channel, handler);
        return () => channels.delete(channel);
      },
    },
    requestRejection() { return undefined; },
  };
}

function webCapable() {
  const routes = new Map();
  return {
    routes,
    register(route) { if (routes.has(route.path)) throw new Error('duplicate route ' + route.path); routes.set(route.path, route); return () => routes.delete(route.path); },
  };
}

/* ---------- A. 选档 ---------- */

const handlerEcho = async (endpoint, payload) => ({ ok: true, value: { endpoint, payload } });

{
  const connection = Object.assign(fetchCapable(), rpcCapable());
  const d = compat.ensureRpcChannel(fakeCtx({}), connection, { plugin: 't-a', name: 't-a', handler: handlerEcho });
  ok('A1 新旧都可用 → 主档 fetch.register', d.tier === 'connection.fetch.register', d.tier);
  ok('A2 同时注册新老入口（老 client bundle 也能用）', d.transports.includes('fetch:/api/t-a') && d.transports.includes('rpc:/t-a'), JSON.stringify(d.transports));
}
{
  const connection = rpcCapable();
  const d = compat.ensureRpcChannel(fakeCtx({}), connection, { plugin: 't-b', name: 't-b', handler: handlerEcho });
  ok('A3 只有 rpc.handle → 回落 connection.rpc.handle', d.tier === 'connection.rpc.handle', d.tier);
}
{
  const web = webCapable();
  const connection = rpcCapable({ throwOnRpc: true });
  const d = compat.ensureRpcChannel(fakeCtx({ webServer: web }), connection, { plugin: 't-c', name: 't-c', handler: handlerEcho });
  ok('A4 官方注册全挂 → 自建 webServer 前缀路由', d.tier.includes('webServer.register'), d.tier + ' attempts=' + JSON.stringify(d.attempts));
  ok('A5 自建路由真的挂上了', web.routes.has('/t-c'), JSON.stringify([...web.routes.keys()]));
}
{
  const d = compat.ensureRpcChannel(fakeCtx({}), {}, { plugin: 't-d', name: 't-d', handler: handlerEcho });
  ok('A6 什么都没有 → none（如实上报，不假装成功）', d.tier === 'none' && d.dispose === null, d.tier);
}

/* ---------- B. 线上信封 ---------- */

{
  const connection = Object.assign(fetchCapable(), rpcCapable());
  compat.ensureRpcChannel(fakeCtx({}), connection, { plugin: 't-e', name: 't-e', handler: handlerEcho });
  const route = connection.routes.get('/api/t-e');
  ok('B1 fetch 路由挂在 /api/<name>', !!route);
  const request = new Request('http://x/api/t-e', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'client-request', rpcId: 'r1', method: 't-e', payload: { method: 'body', args: { a: 1 } } }),
  });
  const res = await route.fetch(request);
  const body = await res.json();
  ok('B2 回官方信封 {type:server-response,rpcId,result}', body.type === 'server-response' && body.rpcId === 'r1', JSON.stringify(body));
  ok('B3 handler 拿到老的 (endpoint,payload) 契约', body.result.value.endpoint === 'body', JSON.stringify(body.result));
  const bad = await route.fetch(new Request('http://x/api/t-e', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpcId: 'r2', method: 'other' }) }));
  const badBody = await bad.json();
  ok('B4 method 不匹配 → gateway/bad-request（对象 error）', badBody.result.ok === false && typeof badBody.result.error === 'object', JSON.stringify(badBody.result));
}
{
  // 插件返回裸对象 / 字符串 error 都要被规范化成官方形状，否则客户端 parseConnectionResponse 抛 TypeError
  const connection = fetchCapable();
  compat.ensureRpcChannel(fakeCtx({}), connection, { plugin: 't-f', name: 't-f', handler: async () => ({ hello: 'world' }) });
  const res = await connection.routes.get('/api/t-f').fetch(new Request('http://x/api/t-f', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpcId: 'r3', method: 't-f' }) }));
  const body = await res.json();
  ok('B5 裸返回 → 包成 {ok:true,value}', body.result.ok === true && body.result.value.hello === 'world', JSON.stringify(body.result));

  const connection2 = fetchCapable();
  compat.ensureRpcChannel(fakeCtx({}), connection2, { plugin: 't-g', name: 't-g', handler: async () => ({ ok: false, error: '文本错误' }) });
  const res2 = await connection2.routes.get('/api/t-g').fetch(new Request('http://x/api/t-g', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ rpcId: 'r4', method: 't-g' }) }));
  const body2 = await res2.json();
  ok('B6 字符串 error → 升级成 {code,message,details}', body2.result.ok === false && typeof body2.result.error === 'object' && body2.result.error.message === '文本错误', JSON.stringify(body2.result));
}

/* ---------- D. defineToolSafe ---------- */

{
  const spec = { query: { type: 'string', required: true, description: 'q' }, mode: { type: 'string', enum: ['a', 'b'] }, limit: { type: 'number' } };
  const options = { name: 'demo_tool', description: 'demo', parameters: spec, output: { schema: { type: 'object', additionalProperties: true }, render: () => [] }, async execute(args) { return { echo: args.query }; } };
  const tool = compat.defineToolSafe('t-h', null, options);
  ok('D1 官方 defineTool 缺失 → 本地兜底出 registry-ready 工具', tool.name === 'demo_tool' && typeof tool.execute === 'function' && tool.parameters.type === 'object');
  ok('D2 required 从 spec 提升到 JSON Schema', JSON.stringify(tool.parameters.required) === '["query"]', JSON.stringify(tool.parameters));
  ok('D3 合法参数可执行', (await tool.execute({ query: 'x' }, {})).echo === 'x');
  let threw = null;
  try { await tool.execute({ mode: 'c' }, {}); } catch (err) { threw = err; }
  ok('D4 缺必填/越界 enum → 抛 ToolArgsError 风格错误', !!threw && /invalid arguments/.test(threw.message), threw && threw.message);
}
{
  let called = 0;
  const fakeDefine = (o) => { called += 1; return { name: o.name, parameters: {}, output: o.output, execute: o.execute }; };
  compat.defineToolSafe('t-i', fakeDefine, { name: 'x', description: '', parameters: {}, output: { schema: {}, render: () => [] }, execute: async () => 1 });
  ok('D5 官方 defineTool 可用时优先用它', called === 1);
}

/* ---------- E. contextSafe ---------- */

{
  let got = null;
  const sp = { context(spec) { got = spec; }, section() { throw new Error('no section'); } };
  ok('E1 context 可用 → context()', compat.contextSafe('t-j', sp, { name: 'n', order: 1, text: () => '' }) === 'context' && got.name === 'n');
}
{
  const sp = { context() { throw new Error('order must be a finite number'); }, section() { /* ok */ } };
  const tier = compat.contextSafe('t-k', sp, { name: 'n', order: 1, text: () => '' });
  ok('E2 context 抛错 → 回落 section()', tier === 'section', tier);
}
{
  ok('E3 都没有 → skipped 不抛', compat.contextSafe('t-l', {}, { name: 'n', order: 1 }) === 'skipped');
  ok('E4 服务缺失也不抛', compat.contextSafe('t-m', null, { name: 'n', order: 1 }) === 'skipped');
}

/* ---------- F. clientBridge ---------- */

{
  const calls = [];
  const connection = {
    rpc: {
      async call(channel, endpoint, payload) {
        calls.push(channel + '/' + endpoint);
        if (channel === '/api') throw new Error('transport failure HTTP 404');
        return { ok: true, value: { flat: true } };
      },
    },
  };
  const bridge = compat.clientBridge(connection, { plugin: 't-n', name: 't-n', channel: '/t-n', style: 'rpc' });
  const res = await bridge('status', {});
  ok('F1 /api 失败 → 自动回落老通道', res.value.flat === true && calls.join(',') === '/api/t-n,/t-n/body', calls.join(','));
  const res2 = await bridge('status', {});
  ok('F2 记住赢家：第二次直接走老通道', calls.length === 3 && calls[2] === '/t-n/body', calls.join(','));
}
{
  const connection = { rpc: { async call() { return { ok: true, value: { ok: true, inner: 7 } }; } } };
  const bridge = compat.clientBridge(connection, { plugin: 't-o', name: 't-o', channel: '/t-o', style: 'json' });
  const res = await bridge('list', {});
  ok('F3 style=json：官方信封摊平回插件原生 JSON', res && res.inner === 7, JSON.stringify(res));
}

/* ---------- G. registerSlotsSafe ---------- */

{
  const declared = {};
  const registered = [];
  const slots = {
    inject(name, cb) { if (declared[name]) cb(); /* 否则永不回调，模拟壳改名 */ },
    register(options, component) { registered.push(options.name); return () => {}; },
  };
  declared.later = true;
  compat.registerSlotsSafe(slots, {
    plugin: 't-p',
    candidates: ['gone.slot', 'later'],
    timeoutMs: 40,
    options: (name) => ({ name }),
    component: () => (() => null),
  });
  await new Promise((r) => setTimeout(r, 120));
  ok('G1 主槽位不存在 → 超时后回落备选槽位', registered.length === 1 && registered[0] === 'later', JSON.stringify(registered));
}
{
  const registered = [];
  const slots = { inject(name, cb) { cb(); }, register(options) { registered.push(options.name); return () => {}; } };
  compat.registerSlotsSafe(slots, { plugin: 't-q', candidates: ['primary'], options: (n) => ({ name: n }), component: () => (() => null) });
  ok('G2 主槽位存在 → 直接用主槽位', registered.length === 1 && registered[0] === 'primary', JSON.stringify(registered));
}

/* ---------- H. 老接口镜像的有界重试（2026-09-29：撞 rpc-fix 装补丁的窗口） ---------- */

{
  const routes = new Map();
  const channels = new Map();
  let patched = false; // 模拟 dsh-rpc-fix 尚未装上 / 已装上
  const connection = {
    fetch: { register(route) { routes.set(route.path, route); return () => routes.delete(route.path); } },
    rpc: {
      handle(channel, handler) {
        if (!patched) throw new Error('cannot get property "webServer" without inject');
        channels.set(channel, handler);
        return () => channels.delete(channel);
      },
    },
  };
  const desc = compat.ensureRpcChannel(fakeCtx({}), connection, {
    plugin: 't-h', name: 't-h', channel: '/t-h', handler: handlerEcho,
    legacyMirrorRetryDelays: [5, 20],
  });
  ok('H1 镜像首次失败不影响 tier（仍为官方新接口）', desc.tier === 'connection.fetch.register', desc.tier);
  ok('H2 首次失败时镜像未挂上、attempts 如实记录', !desc.transports.includes('rpc:/t-h') && desc.attempts.length === 1, JSON.stringify({ t: desc.transports, a: desc.attempts }));
  patched = true; // 补丁就位
  await new Promise((r) => setTimeout(r, 80));
  ok('H3 补丁就位后镜像经重试补挂到 transports', desc.transports.includes('rpc:/t-h'), JSON.stringify(desc.transports));
  ok('H4 补丁就位后通道真的注册进了 rpc', channels.has('/t-h'));
}
{
  const connection = Object.assign(fetchCapable(), rpcCapable({ throwOnRpc: true }));
  const desc = compat.ensureRpcChannel(fakeCtx({}), connection, {
    plugin: 't-i', name: 't-i', channel: '/t-i', handler: handlerEcho,
    legacyMirrorRetryDelays: [5],
  });
  await new Promise((r) => setTimeout(r, 40));
  ok('I1 镜像始终失败：不抛、tier 不变、仅留 attempts', desc.tier === 'connection.fetch.register' && desc.attempts.length === 1, JSON.stringify(desc.attempts));
}

/* ---------- 结论 ---------- */
console.log('');
console.log(`===== fallback.test: ${pass}/${pass + fail} ok, ${fail} failed =====`);
process.exit(fail ? 1 : 0);
