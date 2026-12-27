/**
 * dsh-compat / lib/preflight-core.mjs — 统一预检闸门的核心（无副作用，可被任何插件复用）
 *
 * 单一事实源：契约清单来自 lib/local.cjs 的 SURFACES；本文件只做「读内核源码 → 判定档位 → 出结论」。
 * 打印与退出码由调用方负责，因此既可以被 bin/preflight.mjs 当 CLI 用，
 * 也可以被各插件自己的 tests/kernel-compat-preflight.mjs 当库用（见 dsh-token-budget）。
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const compat = require('./local.cjs');

const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');

/** 我们的索引器只认四种消息类型 —— 内核新增类型时只关心这四种 */
const OURS = ['user/message', 'assistant/message', 'tool/result', 'system/message'];

/**
 * 跑一次预检。
 * @param {object} [options]
 * @param {string} [options.kernelRoot] - 内核资源根（默认自动探测；预研新版本时指过去）
 * @param {string} [options.plugin] - 只看某个插件的档位（不影响整体 FAIL 统计）
 * @param {boolean} [options.recordBaseline] - 是否在缺基线时写入 kernel-baseline.json（默认 true）
 * @returns {{lines:string[], results:Array, fails:number, tiers:object, plugins:object, kernel:object}}
 */
export function runPreflight(options) {
  const o = options || {};
  const lines = [];
  const say = (line) => lines.push(line);

  const info = compat.readKernelInfo();
  let resources = info.found ? info.resources : null;
  // 布局感知的 jsRoot 直接用 readKernelInfo 的结果：0.2.0-rc.2 起内核树在
  // resources/app.asar/dsh/node_modules/@deepseek-ai，用 resources 重拼会得到
  // app.asar/node_modules（不存在）→ 整棵树读不到、31 项全红假阳性。
  let jsRoot = info.found && info.jsRoot ? info.jsRoot : null;
  if (o.kernelRoot) {
    const candidate = resolve(o.kernelRoot);
    if (existsSync(join(candidate, 'package.json'))) resources = candidate;
    else if (existsSync(join(candidate, 'app', 'package.json'))) resources = join(candidate, 'app');
    else if (existsSync(join(candidate, 'node_modules', '@deepseek-ai'))) resources = candidate;
    else if (candidate.replace(/\\/g, '/').endsWith('/@deepseek-ai')) resources = resolve(candidate, '..', '..');
    else resources = candidate;
    jsRoot = join(resources, 'node_modules', '@deepseek-ai');
  } else if (!jsRoot && resources) {
    jsRoot = join(resources, 'node_modules', '@deepseek-ai');
  }

  const results = [];
  const check = (kind, name, ok, detail) => {
    results.push({ kind, name, ok: !!ok, detail: detail || '' });
    say(`${ok ? (kind === 'WATCH' ? 'WATCH' : 'PASS ') : 'FAIL '} ${name}${detail ? ' — ' + detail : ''}`);
  };

  // entry.client = 该包的客户端入口：先过 resolveClientEntry（exports["./client"] 条件映射感知），
  // 解析不到才回落 entry.file —— 别把 lib/client.js 写死（0.2.1-alpha.4 起条件映射）。
  const readKernelFile = (entry) => {
    if (!resources) return null;
    let rel = entry.file;
    if (entry.client && entry.pkg) rel = compat.resolveClientEntry(jsRoot, entry.pkg) || entry.file;
    const p = entry.pkg ? join(jsRoot, entry.pkg, rel) : join(resources, rel);
    if (!existsSync(p)) return null;
    try { return { text: readFileSync(p, 'utf8'), file: rel }; } catch (e) { return null; }
  };
  const probe = (entry) => {
    const candidates = [entry, ...(entry.alt || [])];
    let missing = true;
    for (const cand of candidates) {
      const got = readKernelFile(cand);
      if (got === null) continue;
      missing = false;
      let re;
      try { re = new RegExp(cand.probe); } catch (e) { return { found: false, file: cand.file }; }
      if (re.test(got.text)) return { found: true, file: got.file };
      // 首选包存在但未命中 → 试备选（内核拆包：契约搬到了别的包里）。
    }
    return { found: false, file: entry.file, missing };
  };

  say(`kernel: ${info.found ? info.version + ' (' + info.layout + ')' : '未找到'}`);
  say(`root  : ${resources || 'n/a'}`);
  say('');

  const kernelVersionText = (() => {
    if (jsRoot) {
      try {
        const p = join(jsRoot, 'dsh-session', 'package.json');
        if (existsSync(p)) return JSON.parse(readFileSync(p, 'utf8')).version;
      } catch (e) { /* ignore */ }
    }
    return info.found ? info.version : null;
  })();

  // 预研树（--kernel-root 指向解压出来的内核包集合）没有 resources/package.json，
  // 判定改为「有 @deepseek-ai 包目录就算可读」，不能按桌包资源根判 FAIL。
  const hasPackageJson = !!resources && existsSync(join(resources, 'package.json'));
  const preResearch = !hasPackageJson && !!jsRoot && existsSync(jsRoot);
  check('FAIL', preResearch ? '预研内核树可读（@deepseek-ai 包目录）' : '内核资源可读',
    preResearch ? existsSync(jsRoot) : hasPackageJson,
    (preResearch ? `${jsRoot}（预研树：只含 @deepseek-ai 包，壳侧取证跳过）` : resources) || 'not found');

  const probeState = new Map();
  for (const surface of compat.SURFACES) {
    const hits = surface.kernel.map((entry) => ({ entry, r: probe(entry) }));
    probeState.set(surface.id, hits);
    for (const h of hits) {
      const where = h.entry.pkg ? `${h.entry.pkg}/${h.r.file || h.entry.file}` : `桌包壳 ${h.entry.file}`;
      if (h.entry.soft && !h.r.found) {
        // soft：只在桌包壳里存在的取证。预研树（只含 @deepseek-ai 包）没有壳源码 → 不算缺口。
        check('WATCH', `[${surface.id}] ${h.entry.why} (${where} :: /${h.entry.probe}/)`, true, '不在此内核树（预研树通常只含 @deepseek-ai 包）→ 跳过');
        continue;
      }
      check('FAIL', `[${surface.id}] ${h.entry.why} (${where} :: /${h.entry.probe}/)`, h.r.found, h.r.found ? '' : '未命中 → 该契约可能已漂移');
    }
  }

  const has = (surfaceId, probeText) => {
    const hits = probeState.get(surfaceId) || [];
    return hits.some((h) => h.entry.probe === probeText && h.r.found);
  };

  const tiers = {};

  {
    const newTier = has('host.rpc-channel', 'get fetch\\(\\)') && has('host.rpc-channel', 'const API_PATH = "/api"');
    const legacy = has('host.rpc-channel', 'handle: \\(channel, handler\\)');
    const needsFix = has('host.rpc-channel', 'owner\\.webServer\\.register\\(route\\)');
    tiers['host.rpc-channel'] = newTier ? 'connection.fetch.register' : legacy ? (needsFix ? 'connection.rpc.handle (需 dsh-rpc-fix)' : 'connection.rpc.handle') : 'none';
    check(newTier || legacy ? 'WATCH' : 'FAIL', '宿主 RPC 通道有可用档位', newTier || legacy, `选定档位 = ${tiers['host.rpc-channel']}（新旧入口同时注册，旧 client bundle 也可达）`);
  }
  {
    const strict = has('host.rpc-envelope', 'invalid server-response result');
    tiers['host.rpc-envelope'] = strict ? '{ok:true,value} / {ok:false,error:{…}}（compat 自动规范化）' : '未识别（需人工复核）';
    check(strict ? 'PASS' : 'WATCH', '结果信封契约可识别', true, tiers['host.rpc-envelope']);
  }
  {
    const ws = has('host.web-route', 'register\\(route\\)');
    const fr = has('host.rpc-channel', 'get fetch\\(\\)');
    tiers['host.web-route'] = ws ? 'webServer.register(exact) + fetch.register（同时注册）' : fr ? 'connection.fetch.register' : 'none';
    check(ws || fr ? 'PASS' : 'FAIL', '设置页 HTTP 桥有可用档位', ws || fr, `选定档位 = ${tiers['host.web-route']}`);
  }
  {
    const contextApi = has('host.system-prompt', 'context\\(context\\)');
    const sectionApi = has('host.system-prompt', 'section\\(section\\)');
    const orderCheck = has('host.system-prompt', 'order must be a finite number');
    tiers['host.system-prompt'] = contextApi ? 'context()' : sectionApi ? 'section()（回落）' : 'skipped';
    check(contextApi ? 'PASS' : sectionApi ? 'WATCH' : 'FAIL', 'systemPrompt 注入有可用档位', contextApi || sectionApi,
      `选定档位 = ${tiers['host.system-prompt']}${orderCheck ? '' : '（order 校验文本已变 → 复核 spec 形状）'}`);
  }
  {
    const dt = has('host.tools', 'function defineTool');
    tiers['host.tools'] = dt ? '@deepseek-ai/dsh-tools defineTool（运行期动态加载）' : '本地 spec→JSON Schema 兜底';
    check('PASS', '工具注册有可用档位', true, `选定档位 = ${tiers['host.tools']}`);
  }
  {
    const shape = has('host.session-write', 'assertMessageEventShape');
    const startSeq = has('host.session-write', 'Object\\.hasOwn\\(op, "startSeq"\\)');
    tiers['host.session-write'] = '写入前自校验（fail-closed 在落盘之前）';
    check(shape ? 'PASS' : 'WATCH', '恢复期消息形状校验仍在', shape, shape ? '' : '内核可能改了校验位置 → 写入前自校验照旧执行');
    check(startSeq ? 'FAIL' : 'WATCH', 'surfaceOp 键集含 startSeq', startSeq, startSeq ? '' : '键集变了（0.1.5 事故同型）→ 先修再部署');
  }
  {
    const names = ['"sidebar\\.footer\\.action"', '"shell\\.overlay"', '"settings\\.section"'];
    const missing = names.filter((n) => !has('client.slots', n));
    tiers['client.slots'] = missing.length ? '主名缺失，走备选名/如实上报' : '主名齐全';
    check(missing.length ? 'WATCH' : 'PASS', '客户端槽位名齐全', missing.length === 0, missing.length ? '缺失: ' + missing.join(', ') : '');
  }
  {
    const clamp = has('client.shell-css', 'body \\[data-slot="sidebar\\.footer\\.action"\\]');
    tiers['client.shell-css'] = clamp ? '高特异度覆盖生效（壳在抢布局）' : '壳无该约束，覆盖规则无害';
    check('WATCH', '壳侧 footer 布局约束', true, tiers['client.shell-css']);
  }
  {
    const rpc = has('client.transport', 'async call\\(channel, endpoint, payload, signal\\)');
    tiers['client.transport'] = rpc ? 'connection.rpc.call (/api → channel → 裸 fetch)' : '裸 fetch only';
    check('PASS', '客户端官方传输层可见', rpc, tiers['client.transport']);
  }

  /* 基线对账：升级前后各跑一次，diff 就是「这次更新破坏了什么」 */
  const BASELINE = join(PKG_ROOT, 'kernel-baseline.json');
  const probeSnapshot = {};
  for (const [surfaceId, hits] of probeState) {
    for (const h of hits) {
      if (h.entry.soft) continue; // soft（桌包壳）不入基线：预研树里本就没有
      probeSnapshot[`${surfaceId}::${h.entry.pkg || 'shell'}::${h.entry.probe}`] = h.r.found;
    }
  }
  let eventTypes = [];
  if (jsRoot) {
    const knownPath = join(jsRoot, 'dsh-session', 'lib', 'types', 'known-event-types.js');
    if (existsSync(knownPath)) {
      const m = readFileSync(knownPath, 'utf8').match(/KNOWN_SESSION_EVENT_TYPES\s*=\s*new Set\(\[([\s\S]*?)\]\)/);
      eventTypes = m ? [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]) : [];
    }
  }
  let baseline = null;
  if (existsSync(BASELINE)) {
    try { baseline = JSON.parse(readFileSync(BASELINE, 'utf8')); } catch (e) { baseline = null; }
  }
  const recordBaseline = o.recordBaseline !== false;
  if (!baseline || !baseline.probes) {
    if (recordBaseline) {
      try {
        writeFileSync(BASELINE, JSON.stringify({
          recordedAt: new Date().toISOString(),
          kernel: { version: kernelVersionText, layout: info.layout, resources },
          eventTypes,
          probes: probeSnapshot,
          surfaces: compat.SURFACES.map((s) => s.id),
        }, null, 2) + '\n', 'utf8');
        check('WATCH', '内核契约基线已建立', true, `${BASELINE}（下次升级用它对账）`);
      } catch (e) {
        check('WATCH', '内核契约基线无法写入', false, compat.messageOf(e));
      }
    }
  } else {
    const regressions = [];
    const gains = [];
    for (const [key, now] of Object.entries(probeSnapshot)) {
      const was = baseline.probes[key];
      if (was === true && now === false) regressions.push(key);
      if (was === false && now === true) gains.push(key);
    }
    const addedTypes = eventTypes.filter((t) => !(baseline.eventTypes || []).includes(t));
    const removedTypes = (baseline.eventTypes || []).filter((t) => !eventTypes.includes(t));
    // 只有「我们写/读的四种类型本身出问题」才算 FAIL；内核新增无关类型只是 WATCH。
    const oursRemoved = removedTypes.filter((t) => OURS.includes(t));
    // 新增的 *消息* 类型要单独提示：我们的历史索引器只认四种，检索会漏（不影响加载）
    const newMessageTypes = addedTypes.filter((t) => /\/message$/.test(t));
    check(oursRemoved.length ? 'FAIL' : 'PASS', `事件类型 vs 基线（${(baseline.eventTypes || []).length} → ${eventTypes.length}）`, oursRemoved.length === 0,
      oursRemoved.length ? `**我们依赖的消息类型被移除**: ${oursRemoved.join(', ')}` : '我们依赖的四种消息类型都在');
    if (addedTypes.length) {
      check('WATCH', '内核新增事件类型', true,
        addedTypes.join(', ') + (newMessageTypes.length ? `｜⚠️ 其中 ${newMessageTypes.join(', ')} 是**消息类型**，我们的历史索引器只认四种 → dsh_history_search 会漏这些事件（不影响插件加载，可评估是否补索引）` : ''));
    }
    if (removedTypes.length) check('WATCH', '事件类型被移除', true, removedTypes.join(', '));
    check(regressions.length ? 'WATCH' : 'PASS', '契约取证 vs 基线（有→无 = 该契约缺口）', true, regressions.length ? '缺口/改名: ' + regressions.join(' | ') : '逐项一致');
    if (gains.length) say(`INFO  相对基线新增取证 ${gains.length} 项（内核补上了更强的契约）`);
    say(`基线: ${baseline.kernel?.version || '?'} @ ${baseline.recordedAt}`);
  }

  const pluginVerdict = {};
  for (const surface of compat.SURFACES) {
    for (const p of surface.plugins) {
      if (o.plugin && p !== o.plugin) continue;
      pluginVerdict[p] = pluginVerdict[p] || [];
      pluginVerdict[p].push({ surface: surface.id, label: surface.label, tier: tiers[surface.id] || 'n/a' });
    }
  }

  const fails = results.filter((r) => !r.ok);

  say('');
  say('===== 各插件在当前内核上的降级档位 =====');
  for (const [plugin, rows] of Object.entries(pluginVerdict)) {
    say(`- ${plugin}`);
    for (const r of rows) say(`    ${r.surface.padEnd(22)} → ${r.tier}`);
  }
  say('');
  say(`===== 结论：FAIL ${fails.length} / WATCH ${results.filter((r) => r.kind === 'WATCH').length} / 共 ${results.length} 项 =====`);
  if (fails.length) say('FAIL = 该契约在当前内核上真断了，先修再部署（或用下一档降级）。');

  return {
    lines,
    results,
    fails: fails.length,
    tiers,
    plugins: pluginVerdict,
    kernel: { found: info.found, version: kernelVersionText, layout: info.layout, resources },
  };
}

export { PKG_ROOT, compat };
