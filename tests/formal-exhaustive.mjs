/**
 * dsh-compat / tests/formal-exhaustive.mjs — 兼容保险层有界穷举验证（直接跑真实 JS 导出）
 *
 * 与 proofs/*.rs 的 Verus 整数/状态机模型对拍，覆盖 11 组不变量：
 *   G1  normalizeResult 官方信封合法性与幂等
 *   G2  ensureRpcChannel 选档 / 双开冗余 / 幂等缓存 / dispose
 *   G3  rpcFetchRoute 线上信封与错误路径
 *   G4  ensureHttpBridge + selfExactRoute 栅栏与降级
 *   G5  contextSafe 三级降级
 *   G6  defineToolSafe / specToJsonSchema / validateArgs 与独立 oracle
 *   G7  assertUserMessageShape fail-closed 五条件
 *   G8  clientBridge 三级降级 / 赢家记忆 / 双实现对拍
 *   G9  registerSlotsSafe 绑定状态机 / 重复名 / dispose / 双实现对拍
 *   G10 writeReport 按 rec.plugin 归并（不串到 flush 者名下）
 *   G11 resolveClientEntry 条件映射优先级（内存 fsImpl）
 *
 * 隔离：G10 重定向 os.tmpdir 到本脚本自建临时目录；G11 用纯内存 fsImpl；
 *      定时器全部走可控 fake timers，不触碰真实 %TEMP% 与用户目录。
 *
 * 用法：node tests/formal-exhaustive.mjs
 */

import { createRequire } from 'node:module';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
// 负向对照可用 COMPAT_FORMAL_LOCAL 指向旧版 local.cjs，验证断言确实能抓回缺陷
const compat = require(process.env.COMPAT_FORMAL_LOCAL || join(PKG_ROOT, 'lib', 'local.cjs'));

let checks = 0;
const failures = [];
const groups = [];
function ok(group, name, cond, detail) {
  checks += 1;
  if (!cond && failures.length < 200) failures.push(`${group} ${name}${detail ? ' — ' + detail : ''}`);
  return !!cond;
}
function groupEnd(name, before) {
  groups.push(`${name}: ${checks - before}`);
}

/* ---------- 可控 fake timers ---------- */
const realSetTimeout = globalThis.setTimeout;
const realClearTimeout = globalThis.clearTimeout;
let timers = [];
let nextTimerId = 1;
function installTimers() {
  timers = [];
  globalThis.setTimeout = (fn, ms) => {
    const id = nextTimerId++;
    timers.push({ id, fn, ms });
    return id;
  };
  globalThis.clearTimeout = (id) => { timers = timers.filter((t) => t.id !== id); };
}
function restoreTimers() {
  globalThis.setTimeout = realSetTimeout;
  globalThis.clearTimeout = realClearTimeout;
  timers = [];
}
function fireTimers() {
  let guard = 0;
  while (timers.length && guard++ < 50) {
    const batch = timers;
    timers = [];
    for (const t of batch) t.fn();
  }
}

/* ---------- 客户端 classic-script 副本加载（对拍双实现） ---------- */
function loadClientExports() {
  let exported = null;
  const sandbox = {
    window: { __ModuleLoader__: { load(def) { exported = def.factory(() => { throw new Error('no require'); }); } } },
    console: { info() {} },
    fetch: (...args) => globalThis.fetch(...args),
    setTimeout: (...args) => globalThis.setTimeout(...args),
    clearTimeout: (id) => globalThis.clearTimeout(id),
  };
  vm.runInNewContext(readFileSync(join(PKG_ROOT, 'lib', 'client.js'), 'utf8'), sandbox, { filename: 'lib/client.js' });
  return exported;
}
const clientExports = loadClientExports();

/* ---------- 通用夹具 ---------- */
function fakeCtx(services) {
  const map = services || {};
  return {
    get(name) { return map[name]; },
    inject(names, cb) { const scope = {}; for (const n of names) scope[n] = map[n]; if (names.every((n) => map[n])) cb(scope); },
  };
}
function makeConnection(caps) {
  const routes = new Map();
  const channels = new Map();
  const conn = {};
  if (caps.fetch) {
    conn.fetch = {
      register(route) {
        if (caps.fetchFail) throw new Error('fetch.register failed');
        if (routes.has(route.path)) throw new Error('duplicate fetch route ' + route.path);
        routes.set(route.path, route);
        return () => routes.delete(route.path);
      },
    };
  }
  if (caps.rpc) {
    conn.rpc = {
      handle(channel, handler) {
        if (caps.rpcFail) throw new Error('cannot get property "webServer" without inject');
        channels.set(channel, handler);
        return () => channels.delete(channel);
      },
    };
  }
  return { conn, routes, channels };
}
function makeWeb(caps) {
  const routes = new Map();
  const web = caps.web ? {
    register(route) {
      if (caps.webFail) throw new Error('webServer.register failed');
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  } : null;
  return { web, routes };
}
const echoHandler = async (endpoint, payload) => ({ endpoint, payload });

/* ================= G1 normalizeResult ================= */
{
  const before = checks;
  const inputs = [
    undefined, null, 0, 1, '', 'err', true, false, [], [1], {},
    { hello: 'world' },
    { ok: true }, { ok: true, value: null }, { ok: true, value: 0 }, { ok: true, value: false },
    { ok: true, value: { a: 1 } },
    { ok: false }, { ok: false, error: '文本错误' }, { ok: false, error: '' },
    { ok: false, error: { code: 'c', message: 'm', details: {} } },
    { ok: false, error: null }, { ok: false, error: 42 },
    { ok: 'yes' }, { ok: null },
  ];
  const validEnvelope = (v) => {
    if (!v || typeof v !== 'object' || typeof v.ok !== 'boolean') return false;
    if (v.ok === true) return true;
    return !!v.error && typeof v.error === 'object' && typeof v.error.code === 'string'
      && typeof v.error.message === 'string' && !!v.error.details && typeof v.error.details === 'object';
  };
  for (const x of inputs) {
    const a = compat.normalizeResult(x);
    ok('G1', 'official-envelope', validEnvelope(a), JSON.stringify(a));
    const b = compat.normalizeResult(a);
    ok('G1', 'idempotent', JSON.stringify(a) === JSON.stringify(b), JSON.stringify([a, b]));
    const shaped = !!(x && typeof x === 'object' && typeof x.ok === 'boolean' && x.ok === false
      && x.error && typeof x.error === 'object' && typeof x.error.code === 'string' && x.error.code
      && typeof x.error.message === 'string' && x.error.details && typeof x.error.details === 'object');
    const validPassThrough = (x && typeof x === 'object' && typeof x.ok === 'boolean' && x.ok === true) || shaped;
    const needsErrorUpgrade = !!(x && typeof x === 'object' && typeof x.ok === 'boolean' && x.ok === false && !shaped);
    if (validPassThrough) {
      ok('G1', 'preserves-valid', a === x, 'valid input must pass through');
    } else if (!needsErrorUpgrade) {
      ok('G1', 'wraps-raw', a.ok === true && a.value === (x === undefined ? null : x), JSON.stringify(a));
    } else {
      ok('G1', 'upgrades-error', a.ok === false && !!a.error && typeof a.error === 'object' && typeof a.error.code === 'string'
        && typeof a.error.message === 'string' && !!a.error.details && typeof a.error.details === 'object', JSON.stringify(a));
    }
  }
  groupEnd('G1 normalizeResult', before);
}

/* ================= G2 ensureRpcChannel ================= */
{
  const before = checks;
  installTimers();
  let caseNo = 0;
  for (const fetch of [false, true]) for (const rpc of [false, true]) for (const web of [false, true])
    for (const fetchFail of [false, true]) for (const rpcFail of [false, true]) for (const webFail of [false, true]) {
      caseNo += 1;
      const caps = { fetch, rpc, web, fetchFail, rpcFail, webFail };
      const { conn, routes, channels } = makeConnection(caps);
      const { web: webSvc, routes: webRoutes } = makeWeb(caps);
      const plugin = `ex-g2-${caseNo}`;
      const opts = { plugin, name: plugin, handler: echoHandler, legacyMirrorRetryDelays: [10, 20] };
      const d = compat.ensureRpcChannel(fakeCtx({ webServer: webSvc }), conn, opts);
      const fetchOk = fetch && !fetchFail;
      const rpcOk = rpc && !rpcFail;
      const webOk = !!(web && !webFail);
      const expectTier = fetchOk ? 'connection.fetch.register'
        : rpcOk ? 'connection.rpc.handle'
          : webOk ? 'webServer.register(自有前缀路由)' : 'none';
      ok('G2', 'tier', d.tier === expectTier, `${JSON.stringify(caps)} → ${d.tier} (expect ${expectTier})`);
      ok('G2', 'none-iff-empty', (d.tier === 'none') === (d.transports.length === 0 && d.dispose === null), d.tier);
      ok('G2', 'fetch-transport', d.transports.includes('fetch:/api/' + plugin) === (fetchOk || (!fetchOk && !rpcOk && webOk)), JSON.stringify(d.transports));
      // tier3 的 transports 是「客户端可达路径声明」，实际 rpc.handle 注册以 channels 为准
      ok('G2', 'rpc-transport', d.transports.includes('rpc:/' + plugin) === (rpcOk || (!fetchOk && !rpcOk && webOk)), JSON.stringify(d.transports));
      ok('G2', 'fetch-route', routes.has('/api/' + plugin) === fetchOk);
      ok('G2', 'rpc-channel', channels.has('/' + plugin) === rpcOk);
      ok('G2', 'web-route', webRoutes.has('/' + plugin) === (webOk && !fetchOk && !rpcOk));
      const again = compat.ensureRpcChannel(fakeCtx({ webServer: webSvc }), conn, opts);
      ok('G2', 'mount-idempotent', again === d, 'same key must return same descriptor');
      if (typeof d.dispose === 'function') d.dispose();
    }
  restoreTimers();
  groupEnd('G2 ensureRpcChannel', before);
}

/* ================= G3 rpcFetchRoute ================= */
{
  const before = checks;
  const methods = ['POST', 'GET', 'DELETE'];
  const bodies = [null, {}, { rpcId: 'r1', method: 'other' }, { rpcId: 'r1', method: 'ex-g3' }, { rpcId: 'r1', method: 'ex-g3', payload: { x: 1 } }];
  const handlers = [
    ['raw', async () => ({ plain: 1 })],
    ['ok', async () => ({ ok: true, value: 7 })],
    ['err-str', async () => ({ ok: false, error: 'bad' })],
    ['err-obj', async () => ({ ok: false, error: { code: 'X', message: 'm', details: {} } })],
    ['undefined', async () => undefined],
    ['throw', async () => { throw new Error('boom'); }],
  ];
  installTimers();
  const { conn, routes } = makeConnection({ fetch: true });
  compat.ensureRpcChannel(fakeCtx({}), conn, { plugin: 'ex-g3', name: 'ex-g3', handler: handlers[0][1] });
  const route = routes.get('/api/ex-g3');
  let n = 0;
  for (const method of methods) for (const body of bodies) for (const [, handler] of handlers) {
    n += 1;
    const { conn: custom, routes: customRoutes } = makeConnection({ fetch: true });
    compat.ensureRpcChannel(fakeCtx({}), custom, { plugin: `ex-g3b-${n}`, name: `ex-g3b-${n}`, handler });
    const r = customRoutes.get('/api/ex-g3b-' + n);
    const bodyText = body === null ? 'null' : JSON.stringify(body);
    const req = new Request('http://x/api/ex-g3b-' + n, {
      method, headers: { 'content-type': 'application/json' }, ...(method === 'POST' ? { body: bodyText } : {}),
    });
    const res = await r.fetch(req);
    if (method !== 'POST') {
      ok('G3', 'non-post-404', res.status === 404);
    } else if (body === null || !body || body.method !== `ex-g3b-${n}`) {
      const j = await res.json();
      ok('G3', 'bad-request-envelope', j.type === 'server-response' && j.result.ok === false && j.result.error.code === 'gateway/bad-request', JSON.stringify(j));
    } else if (handlers.find((h) => h[1] === handler)[0] === 'throw') {
      ok('G3', 'handler-throw-500', res.status === 500);
    } else {
      const j = await res.json();
      const valid = j.type === 'server-response' && j.rpcId === 'r1'
        && typeof j.result.ok === 'boolean'
        && (j.result.ok === true || (typeof j.result.error === 'object' && typeof j.result.error.code === 'string'));
      ok('G3', 'official-envelope', valid, JSON.stringify(j));
    }
  }
  // 坏 JSON 直接 400
  const badJson = await route.fetch(new Request('http://x/api/ex-g3', { method: 'POST', body: '{not json' }));
  ok('G3', 'bad-json-400', badJson.status === 400);
  restoreTimers();
  groupEnd('G3 rpcFetchRoute', before);
}

/* ================= G4 ensureHttpBridge + selfExactRoute ================= */
{
  const before = checks;
  let caseNo = 0;
  for (const fetch of [false, true]) for (const rpc of [false, true]) for (const web of [false, true])
    for (const deny of [false, true]) for (const guard of [false, true]) for (const method of ['POST', 'GET'])
      for (const callMode of ['ok', 'undef', 'throw']) {
        caseNo += 1;
        const caps = { fetch, rpc, web };
        const { conn, routes, channels } = makeConnection(caps);
        const { web: webSvc, routes: webRoutes } = makeWeb(caps);
        const plugin = `ex-g4-${caseNo}`;
        const path = '/api/' + plugin + '/call';
        let calls = 0;
        const dispatch = {
          guard: guard ? async () => ({ status: 403, body: { ok: false, error: 'guarded' } }) : undefined,
          call: async (m, a) => { calls += 1; if (callMode === 'throw') throw new Error('call-boom'); if (callMode === 'undef') return undefined; return { m, a }; },
          respond(res, status, value) { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); },
        };
        const ctx = fakeCtx({ webServer: webSvc });
        if (deny) ctx.emit = () => ({ kind: 'deny', status: 401 });
        const d = compat.ensureHttpBridge(ctx, conn, { plugin, name: plugin, path, dispatch });
        const fetchOk = fetch, rpcOk = rpc, webOk = web;
        const expectTier = fetchOk ? 'connection.fetch.register' : rpcOk ? 'connection.rpc.handle' : webOk ? 'webServer.register(exact)' : 'none';
        ok('G4', 'tier', d.tier === expectTier, `${JSON.stringify(caps)} → ${d.tier}`);
        ok('G4', 'none-iff-empty', (d.tier === 'none') === (d.transports.length === 0 && d.dispose === null));
        ok('G4', 'fetch-route', routes.has('/api/' + plugin) === fetchOk);
        ok('G4', 'rpc-channel', channels.has('/' + plugin) === rpcOk);
        ok('G4', 'exact-route', webRoutes.has(path) === webOk);
        if (webOk) {
          const r = webRoutes.get(path);
          const req = {
            method, url: path, headers: {},
            on(evt, fn) {
              if (evt === 'data') queueMicrotask(() => fn(Buffer.from(JSON.stringify({ method: 'm', args: { a: 1 } }))));
              else if (evt === 'end') setTimeout(fn, 0);
            },
          };
          const chunks = [];
          let status = 0;
          const res = { writeHead(s) { status = s; }, end(s) { chunks.push(s); } };
          await r.handler(req, res);
          const body = JSON.parse(chunks.join(''));
          if (deny) {
            ok('G4', 'deny-blocks-dispatch', calls === 0 && status === 401, `status=${status} calls=${calls}`);
          } else if (guard) {
            ok('G4', 'guard-blocks-dispatch', calls === 0 && status === 403, `status=${status} calls=${calls}`);
          } else if (method !== 'POST') {
            ok('G4', 'method-405', calls === 0 && status === 405, `status=${status}`);
          } else if (callMode === 'throw') {
            ok('G4', 'call-error-envelope', calls === 1 && status === 200 && body.ok === false && typeof body.error === 'string', JSON.stringify(body));
          } else if (callMode === 'undef') {
            ok('G4', 'undef-to-ok', calls === 1 && status === 200 && body.ok === true, JSON.stringify(body));
          } else {
            ok('G4', 'call-ok', calls === 1 && status === 200 && body.m === 'm' && body.a.a === 1, JSON.stringify(body));
          }
        }
        if (typeof d.dispose === 'function') d.dispose();
      }
  groupEnd('G4 ensureHttpBridge', before);
}

/* ================= G5 contextSafe ================= */
{
  const before = checks;
  for (const hasSp of [false, true]) for (const cMode of ['absent', 'ok', 'throw']) for (const sMode of ['absent', 'ok', 'throw']) {
    const calls = [];
    const sp = hasSp ? {
      context: cMode === 'absent' ? undefined : (spec) => { calls.push('context'); if (cMode === 'throw') throw new Error('order must be a finite number'); },
      section: sMode === 'absent' ? undefined : (spec) => { calls.push('section'); if (sMode === 'throw') throw new Error('section failed'); },
    } : null;
    const tier = compat.contextSafe('ex-g5', sp, { name: 'n', order: 1, text: () => '' });
    const expect = !hasSp ? 'skipped'
      : cMode === 'ok' ? 'context' : (sMode === 'ok' ? 'section' : 'skipped');
    ok('G5', 'tier', tier === expect, `${hasSp}/${cMode}/${sMode} → ${tier}`);
    const expectCalls = !hasSp ? []
      : [...(cMode !== 'absent' ? ['context'] : []), ...(sMode !== 'absent' && cMode !== 'ok' ? ['section'] : [])];
    ok('G5', 'call-sequence', JSON.stringify(calls) === JSON.stringify(expectCalls), JSON.stringify(calls));
  }
  groupEnd('G5 contextSafe', before);
}

/* ================= G6 defineToolSafe / specToJsonSchema / validateArgs ================= */
{
  const before = checks;
  const types = ['string', 'number', 'integer', 'boolean', 'array', 'object', 'unknown'];
  const known = (t) => types.slice(0, 6).includes(t);
  const sample = {
    string: ['ok', 1], number: [1.5, '1.5'], integer: [2, 2.5], boolean: [true, 1],
    array: [[], {}], object: [{}, null], unknown: ['anything', false],
  };
  // specToJsonSchema: required / type / enum 保序
  for (const t of types) for (const required of [false, true]) for (const hasEnum of [false, true]) {
    const spec = { f: { type: t, required, description: 'd', ...(hasEnum ? { enum: ['a', 1] } : {}) } };
    const schema = compat.specToJsonSchema(spec);
    ok('G6', 'schema-type', schema.properties.f.type === (known(t) ? t : 'string'), t);
    ok('G6', 'schema-required', JSON.stringify(schema.required || []) === (required ? '["f"]' : '[]'));
    ok('G6', 'schema-enum', JSON.stringify(schema.properties.f.enum || null) === (hasEnum ? '["a",1]' : 'null'));
    ok('G6', 'schema-desc', schema.properties.f.description === 'd');
  }
  // validateArgs 与独立 oracle 对拍
  for (const t of types) for (const hasEnum of [false, true]) for (const v of [undefined, 'ok', 1, 1.5, 2, true, [], {}, null]) {
    const schema = compat.specToJsonSchema({ f: { type: t, required: true, ...(hasEnum ? { enum: ['ok', 1] } : {}) } });
    const args = v === undefined ? {} : { f: v };
    const got = compat.validateArgs(schema, args, '');
    let oracle = 0;
    if (v === undefined) oracle += 1;
    else {
      const expectType = known(t) ? t : 'string';
      const bad = expectType === 'string' ? typeof v !== 'string'
        : expectType === 'number' ? typeof v !== 'number'
          : expectType === 'integer' ? !Number.isInteger(v)
            : expectType === 'boolean' ? typeof v !== 'boolean'
              : expectType === 'array' ? !Array.isArray(v)
                : (v === null || typeof v !== 'object');
      if (bad) oracle += 1;
      if (hasEnum && !['ok', 1].includes(v)) oracle += 1;
    }
    ok('G6', 'validateArgs-count', got.length === oracle, `${t}/${hasEnum}/${JSON.stringify(v)} → ${JSON.stringify(got)}`);
  }
  // 非对象输入
  for (const bad of [null, 1, 'x', [], true]) {
    ok('G6', 'validateArgs-non-object', compat.validateArgs({ type: 'object', properties: {} }, bad, '').length === 1);
  }
  // defineToolSafe 优先官方 / 抛错回落
  for (const official of [null, 'ok', 'throw']) {
    let officialCalls = 0;
    const dt = official === null ? null : (o) => { officialCalls += 1; if (official === 'throw') throw new Error('dt boom'); return { name: o.name, from: 'official' }; };
    const tool = compat.defineToolSafe('ex-g6', dt, {
      name: 't', description: 'd', parameters: { q: { type: 'string', required: true } },
      output: { schema: { type: 'object' }, render: () => [] }, execute: async (a) => a,
    });
    ok('G6', 'official-priority', officialCalls === (official === null ? 0 : 1) && (official === 'ok' ? tool.from === 'official' : tool.from === undefined), String(official));
    if (official !== 'ok') {
      ok('G6', 'fallback-shape', tool.name === 't' && tool.parameters.type === 'object' && typeof tool.execute === 'function');
      let rejected = false;
      try { await tool.execute({}, {}); } catch { rejected = true; }
      ok('G6', 'fallback-required-enforced', rejected);
    }
  }
  groupEnd('G6 defineToolSafe', before);
}

/* ================= G7 assertUserMessageShape ================= */
{
  const before = checks;
  const variants = {
    id: ['m1', '', 1, undefined, null],
    role: ['user', 'assistant', undefined],
    content: [[], ['hi'], {}, undefined, null],
    source: [{ kind: 'user' }, { kind: '' }, { kind: 1 }, {}, null, undefined],
  };
  const base = () => ({ id: 'm1', role: 'user', content: [], source: { kind: 'user' } });
  const keys = Object.keys(variants);
  let n = 0;
  for (const d of [null, undefined, 1, 'x', []]) {
    n += 1;
    const r = compat.assertUserMessageShape(d);
    ok('G7', 'non-object', r.ok === false && typeof r.error === 'string' && r.error.length > 0);
  }
  for (const k of keys) for (const val of variants[k]) {
    n += 1;
    const data = base();
    data[k] = val;
    const expect = k === 'id' ? (typeof val === 'string' && val.length > 0)
      : k === 'role' ? val === 'user'
        : k === 'content' ? Array.isArray(val)
          : (!!val && typeof val === 'object' && typeof val.kind === 'string' && val.kind.length > 0);
    const r = compat.assertUserMessageShape(data);
    ok('G7', 'five-condition', r.ok === expect && (expect || (typeof r.error === 'string' && r.error.length > 0)), `${k}=${JSON.stringify(val)} → ${JSON.stringify(r)}`);
  }
  ok('G7', 'valid-base', compat.assertUserMessageShape(base()).ok === true);
  groupEnd('G7 assertUserMessageShape', before);
}

/* ================= G8 clientBridge + 双实现对拍 ================= */
{
  const before = checks;
  for (const style of ['rpc', 'json']) for (const base of ['', 'http://x']) {
    // 成功掩码 2^3，赢家记忆序列（首轮 + 二轮）
    for (let mask = 0; mask < 8; mask++) for (let mask2 = 0; mask2 < 8; mask2++) {
      const calls = [];
      let currentMask = mask;
      const connection = {
        rpc: {
          async call(channel, endpoint, payload) {
            const tier = channel === '/api' ? 0 : 1;
            calls.push('rpc:' + channel + '/' + endpoint);
            if ((currentMask & (1 << tier)) === 0) throw new Error('rpc tier ' + tier + ' failed');
            return { ok: true, value: { tier, ch: channel, ep: endpoint, payload } };
          },
        },
      };
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (url, init) => {
        calls.push('fetch:' + url);
        if ((currentMask & 4) === 0) throw new Error('fetch failed');
        return { status: 200, text: async () => JSON.stringify({ type: 'server-response', rpcId: 'r', result: { ok: true, value: { tier: 2, url } } }) };
      };
      try {
        const tiers = [];
        const bridge = compat.clientBridge(connection, { plugin: 'ex-g8', name: 'ex-g8', channel: '/ex-g8', path: '/ex-g8/body', style, base, onTier: (t) => tiers.push(t) });
        const clientBridge = clientExports.bridge(connection, { plugin: 'ex-g8', name: 'ex-g8', channel: '/ex-g8', path: '/ex-g8/body', style, base, onTier: () => {} });
        const seq = [];
        let r1 = null, e1 = null, r2 = null, e2 = null;
        try { r1 = await bridge('m', {}); } catch (e) { e1 = e; }
        const tiersAfterFirst = tiers.length;
        seq.push(calls.slice());
        currentMask = mask2;
        calls.length = 0;
        try { r2 = await bridge('m', {}); } catch (e) { e2 = e; }
        seq.push(calls.slice());
        // 独立重放客户端副本
        currentMask = mask;
        calls.length = 0;
        let cr1 = null, ce1 = null, cr2 = null, ce2 = null;
        try { cr1 = await clientBridge('m', {}); } catch (e) { ce1 = e; }
        const cseq1 = calls.slice();
        currentMask = mask2;
        calls.length = 0;
        try { cr2 = await clientBridge('m', {}); } catch (e) { ce2 = e; }
        const cseq2 = calls.slice();
        const ok1 = e1 === null, ok2 = e2 === null;
        const totalAttempts = seq[0].length + seq[1].length;
        ok('G8', 'attempt-bound', totalAttempts <= 6, String(totalAttempts));
        ok('G8', 'all-fail-throws', (mask === 0) === !ok1, `mask=${mask}`);
        if (ok1) {
          ok('G8', 'winner-first', seq[1].length > 0 && seq[1][0] === seq[0][seq[0].length - 1], JSON.stringify(seq));
        } else {
          ok('G8', 'no-winner-on-fail', tiersAfterFirst === 0);
        }
        ok('G8', 'onTier-once-per-change', tiers.length <= 2, JSON.stringify(tiers));
        ok('G8', 'dual-impl-equiv', ok1 === (ce1 === null) && ok2 === (ce2 === null)
          && JSON.stringify(r1) === JSON.stringify(cr1) && JSON.stringify(r2) === JSON.stringify(cr2)
          && JSON.stringify(seq[0]) === JSON.stringify(cseq1) && JSON.stringify(seq[1]) === JSON.stringify(cseq2),
        `mask=${mask}/${mask2} ${JSON.stringify([seq, [cseq1, cseq2]])}`);
      } finally {
        globalThis.fetch = origFetch;
      }
    }
  }
  groupEnd('G8 clientBridge', before);
}

/* ================= G9 registerSlotsSafe + 双实现对拍 ================= */
{
  const before = checks;
  const candidateSets = [['a'], ['a', 'b'], ['a', 'a', 'b'], ['a', 'b', 'c']];
  let n = 0;
  for (const candidates of candidateSets) for (const injectMode of ['immediate', 'never', 'delayed']) for (const regMode of ['ok', 'fail-first', 'fail-all']) for (const dispose of [false, true]) {
    n += 1;
    installTimers();
    const registrations = [];
    const slotNames = new Set(['a', 'b', 'c', 'later']);
    const slots = {
      inject(name, cb) {
        if (injectMode === 'immediate' && slotNames.has(name)) cb();
        else if (injectMode === 'delayed' && name === candidates[0]) timers.push({ id: nextTimerId++, fn: cb, ms: 1 });
      },
      register(options) {
        registrations.push(options.name);
        if (regMode === 'fail-all') throw new Error('register failed: ' + options.name);
        if (regMode === 'fail-first' && registrations.length === 1) throw new Error('register failed: ' + options.name);
        return () => {};
      },
    };
    let bound = [];
    let boundAtReg = -1;
    let crashed = null;
    let disposer = null;
    let regAtDispose = 0;
    try {
      disposer = compat.registerSlotsSafe(slots, { plugin: 'ex-g9', candidates, timeoutMs: 20, onBound: (name) => { bound.push(name); boundAtReg = registrations.length; } });
      fireTimers();
      regAtDispose = registrations.length;
      if (dispose) { disposer(); fireTimers(); }
    } catch (err) { crashed = err; }
    const dual = (() => {
      // 双实现等价性：同夹具跑客户端副本，仅比对注册序列与崩溃形态
      const r2 = [];
      const s2 = {
        inject: slots.inject,
        register(options) {
          r2.push(options.name);
          if (regMode === 'fail-all') throw new Error('register failed: ' + options.name);
          if (regMode === 'fail-first' && r2.length === 1) throw new Error('register failed: ' + options.name);
          return () => {};
        },
      };
      let crashed2 = false;
      try {
        const d2 = clientExports.registerSlotsSafe(s2, { plugin: 'ex-g9', candidates, timeoutMs: 20 });
        fireTimers();
        if (dispose) { d2(); fireTimers(); }
      } catch { crashed2 = true; }
      return { r2, crashed2 };
    })();
    restoreTimers();
    ok('G9', 'no-crash', crashed === null, crashed && crashed.message);
    ok('G9', 'at-most-one-bound', bound.length <= 1, JSON.stringify(bound));
    ok('G9', 'dispose-stops-register', !dispose || registrations.length === regAtDispose, JSON.stringify([regAtDispose, registrations]));
    if (!crashed) {
      ok('G9', 'bound-name-in-candidates', bound.length === 0 || candidates.includes(bound[0]), JSON.stringify(bound));
      ok('G9', 'no-register-after-bound', bound.length === 0 || registrations.length === boundAtReg, JSON.stringify([boundAtReg, registrations]));
    }
    ok('G9', 'dual-impl-equiv', (crashed !== null) === dual.crashed2 && JSON.stringify(registrations) === JSON.stringify(dual.r2),
      `n=${n} ${JSON.stringify([registrations, dual.r2])}`);
  }
  groupEnd('G9 registerSlotsSafe', before);
}

/* ================= G10 writeReport 按 rec.plugin 归并 ================= */
{
  const before = checks;
  const sandboxDir = mkdtempSync(join(tmpdir(), 'dsh-compat-formal-'));
  const realTmpdir = require('node:os').tmpdir;
  require('node:os').tmpdir = () => sandboxDir;
  try {
    const target = join(sandboxDir, 'dsh-compat-report.json');
    const cases = [
      { init: null, entry: { plugin: 'A', pluginVersion: '1.0', capabilities: { a: true }, records: [{ plugin: 'B', surface: 's', tier: 't' }] } },
      { init: null, entry: { plugin: 'A', pluginVersion: '1.0', capabilities: { a: true }, records: [{ plugin: 'A', surface: 's', tier: 't' }, { plugin: 'B', surface: 's2', tier: 't2' }] } },
      { init: null, entry: { plugin: 'A', records: [{ surface: 's', tier: 't' }] } },
      { init: null, entry: { records: [{ plugin: 'B', surface: 's', tier: 't' }] } },
      { init: { broken: true }, entry: { plugin: 'A', records: [{ plugin: 'B', surface: 's', tier: 't' }] } },
      { init: { plugins: { C: { pluginVersion: '9.0', capabilities: { c: true }, records: [{ plugin: 'C', surface: 'old', tier: 'x' }] } } }, entry: { plugin: 'A', records: [{ plugin: 'B', surface: 's', tier: 't' }] } },
      // 同 owner 后写覆盖（last-write-wins）
      { init: { plugins: { A: { pluginVersion: '0.9', capabilities: { x: true }, records: [{ plugin: 'A', surface: 'old', tier: 'x' }] } } }, entry: { plugin: 'A', records: [{ plugin: 'A', surface: 'new', tier: 'y' }] }, expectReplace: 'A' },
      // 空 incoming 保留旧 records
      { init: { plugins: { A: { pluginVersion: '0.9', capabilities: { x: true }, records: [{ plugin: 'A', surface: 'old', tier: 'x' }] } } }, entry: { plugin: 'A', records: [] }, expectPreserve: 'A' },
      // flush 者 B 携带 A 的记录 → 覆盖 A 的 bucket，不挂到 B
      { init: { plugins: { A: { pluginVersion: '0.9', capabilities: { x: true }, records: [{ plugin: 'A', surface: 'old', tier: 'x' }] } } }, entry: { plugin: 'B', pluginVersion: '1.0', capabilities: { b: true }, records: [{ plugin: 'A', surface: 'new', tier: 'y' }] }, expectReplace: 'A' },
    ];
    for (let i = 0; i < cases.length; i++) {
      const c = cases[i];
      require('node:fs').writeFileSync(target, c.init ? JSON.stringify(c.init) : '', 'utf8');
      const p = compat.writeReport(c.entry);
      ok('G10', 'path', p === target, String(p));
      const doc = JSON.parse(readFileSync(target, 'utf8'));
      const incoming = c.entry.records || [];
      const byPlugin = new Map();
      for (const rec of incoming) {
        const owner = (rec && rec.plugin) ? String(rec.plugin) : (c.entry.plugin ? String(c.entry.plugin) : 'unknown-plugin');
        if (!byPlugin.has(owner)) byPlugin.set(owner, []);
        byPlugin.get(owner).push(rec);
      }
      if (c.entry.plugin && !byPlugin.has(String(c.entry.plugin))) byPlugin.set(String(c.entry.plugin), []);
      for (const [owner, recs] of byPlugin) {
        const got = doc.plugins[owner];
        ok('G10', 'owner-record-assignment', !!got && JSON.stringify(got.records) === JSON.stringify(recs.length ? recs : ((c.init && c.init.plugins && c.init.plugins[owner] && c.init.plugins[owner].records) || [])), `${i}/${owner}`);
        const self = owner === String(c.entry.plugin);
        if (!self && c.init && c.init.plugins && c.init.plugins[owner]) {
          ok('G10', 'no-cross-plugin-version', got.pluginVersion === c.init.plugins[owner].pluginVersion, owner);
          ok('G10', 'no-cross-plugin-caps', JSON.stringify(got.capabilities) === JSON.stringify(c.init.plugins[owner].capabilities), owner);
        }
      }
      if (c.init && c.init.plugins && c.init.plugins.C) {
        ok('G10', 'untouched-plugin-preserved', doc.plugins.C.pluginVersion === '9.0' && doc.plugins.C.records.length === 1);
      }
      if (incoming.some((r) => r.plugin === 'B') && c.entry.plugin === 'A') {
        ok('G10', 'no-attribution-to-flusher', !doc.plugins.A.records.some((r) => r.plugin === 'B'), `${i}`);
      }
      if (c.expectReplace && doc.plugins[c.expectReplace]) {
        const expectRecs = incoming.filter((r) => ((r.plugin ? String(r.plugin) : String(c.entry.plugin || 'unknown-plugin')) === c.expectReplace));
        ok('G10', 'last-write-wins', JSON.stringify(doc.plugins[c.expectReplace].records) === JSON.stringify(expectRecs), `${i}/${c.expectReplace}`);
      }
      if (c.expectPreserve && doc.plugins[c.expectPreserve]) {
        ok('G10', 'empty-incoming-keeps-previous', JSON.stringify(doc.plugins[c.expectPreserve].records) === JSON.stringify(c.init.plugins[c.expectPreserve].records), `${i}/${c.expectPreserve}`);
      }
    }
    ok('G10', 'compat-version-stamped', compat.COMPAT_VERSION === '0.1.0');
  } finally {
    require('node:os').tmpdir = realTmpdir;
    rmSync(sandboxDir, { recursive: true, force: true });
  }
  groupEnd('G10 writeReport', before);
}

/* ================= G11 resolveClientEntry（纯内存 fsImpl） ================= */
{
  const before = checks;
  const COND = ['node', 'default', 'browser', 'import', 'require'];
  const condVariants = [
    { node: './lib/n.js', default: './lib/d.js' },
    { default: './lib/d.js', browser: './lib/b.js' },
    { browser: './lib/b.js', import: './lib/i.js', require: './lib/r.js' },
    { import: './lib/i.js', require: './lib/r.js' },
    { require: './lib/r.js' },
    { node: { default: './lib/nd.js' }, default: './lib/d.js' },
    { node: { default: { import: './lib/ndi.js' } }, default: './lib/d.js' },
  ];
  const fileSets = [
    ['lib/n.js', 'lib/d.js', 'lib/b.js', 'lib/i.js', 'lib/r.js', 'lib/nd.js', 'lib/ndi.js', 'lib/client.js'],
    ['lib/d.js', 'lib/b.js', 'lib/client.js'],
    ['lib/client.js'],
    [],
  ];
  let n = 0;
  for (const variant of condVariants) for (const files of fileSets) for (const withExports of [true, false]) {
    n += 1;
    const name = (v) => typeof v === 'string' ? v.replace(/^\.\//, '') : null;
    const expectedCandidates = [];
    const expand = (v, depth) => {
      if (depth > 2) return;
      if (typeof v === 'string') { if (v) expectedCandidates.push(v.replace(/^\.\//, '')); return; }
      if (v && typeof v === 'object') for (const k of COND) expand(v[k], depth + 1);
    };
    if (withExports) expand(variant, 0);
    expectedCandidates.push('lib/client.js', 'lib/client.browser.js', 'lib/client.node.js');
    const expect = expectedCandidates.find((rel) => files.includes(rel)) || null;
    const relOf = (p) => String(p).replace(/^.*[\\/]pkg[\\/]/, '').replace(/\\/g, '/');
    const fsImpl = {
      readFileSync: (p) => {
        if (!p.endsWith('package.json')) throw new Error('not found');
        return JSON.stringify({ exports: withExports ? { './client': variant } : {} });
      },
      existsSync: (p) => files.includes(relOf(p)),
    };
    const got = compat.resolveClientEntry('/fake/@deepseek-ai', 'pkg', fsImpl);
    ok('G11', 'priority-and-existence', got === expect, `n=${n} got=${got} expect=${expect}`);
    if (got !== null) ok('G11', 'returned-file-exists', files.includes(got), got);
  }
  ok('G11', 'empty-args', compat.resolveClientEntry(null, 'pkg') === null && compat.resolveClientEntry('/x', '') === null);
  groupEnd('G11 resolveClientEntry', before);
}

/* ================= 结论 ================= */
console.log('');
for (const g of groups) console.log(`  ${g}`);
console.log('');
console.log(`===== formal-exhaustive: ${checks - failures.length}/${checks} invariant checks ok, ${failures.length} failed =====`);
for (const f of failures) console.log(`  FAIL ${f}`);
process.exit(failures.length ? 1 : 0);
