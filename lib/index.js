/**
 * dsh-compat — 宿主半段
 *
 * 作用：把 `lib/local.cjs` 的能力探测 / 降级 shim 注册成 cordis 服务 `compat`，
 * 并持续把「本进程实际启用了哪条降级路径」写进 `%TEMP%\dsh-compat-report.json`。
 *
 * 插件侧两种用法（双层保险）：
 *   1. 首选 `const compat = ctx.get('compat')` —— 共享实例，探测结果与降级事实汇总到一处；
 *   2. 兜底 `const compat = require('./compat.cjs')` —— 本包未加载时用插件内 vendored 副本。
 *
 * 本插件不注册任何客户端槽位、不改任何全局原型（原型补丁是 dsh-rpc-fix 的职责），
 * 只做「探测 + 提供降级函数 + 落报告」，因此失败也不会拖垮插件树。
 */

import compat from './local.cjs';

const PLUGIN_NAME = 'dsh-compat';
// 与 package.json 的 version 保持同一步调（报告里 pluginVersion 取自这里）
const PLUGIN_VERSION = '0.1.5';

const inject = [];

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {object} config - cordis.patch.yml 里的 config
 */
function apply(ctx, config) {
  const cfg = config || {};
  if (cfg.enabled === false) return;

  const kernel = compat.readKernelInfo();
  const rpcFix = (() => {
    try { return globalThis.__DSH_RPC_FIX__ || null; } catch (e) { return null; }
  })();

  const service = Object.assign({}, compat, {
    plugin: PLUGIN_NAME,
    pluginVersion: PLUGIN_VERSION,
    kernel: kernel,
    rpcFix: rpcFix,
    /**
     * 能力快照：**惰性**探测（每次读都重新探测）。
     * 本行位于 bundle 最前，apply 时 connection/systemPrompt 还没提供 —— 那一刻探测出来全是 false，
     * 只有服务全部就绪后的快照才有诊断价值。
     */
    get capabilities() { return compat.probeHost(ctx, undefined); },
    /** 刷新报告（带上本进程已记录的降级事实）。 */
    flush() {
      return compat.writeReport({
        plugin: PLUGIN_NAME,
        pluginVersion: PLUGIN_VERSION,
        kernel: kernel,
        capabilities: compat.probeHost(ctx, undefined),
        records: compat.records(),
      });
    },
  });

  try {
    if (typeof ctx.provide === 'function') ctx.provide('compat', service);
    else if (typeof ctx.set === 'function') ctx.set('compat', service);
  } catch (err) {
    // 提供服务失败也只降级到「插件各自用 vendored 副本」，不抛
    ctx.logger?.warn?.(`[${PLUGIN_NAME}] cannot provide service: ${compat.messageOf(err)}`);
  }

  // 报告：apply 时先落一份（内核版本 + 当时的探测快照），此后周期性刷新（那时服务已就绪）。
  const path = service.flush();
  ctx.logger?.info?.(
    `[${PLUGIN_NAME}] v${PLUGIN_VERSION} kernel=${kernel.found ? kernel.version + '/' + kernel.layout : 'not-found'} ` +
    `rpcFix=${rpcFix ? 'v' + rpcFix.version : 'none'} report=${path || 'unavailable'}（能力快照在服务就绪后写入）`
  );

  const intervalMs = Number.isFinite(cfg.reportIntervalMs) ? Math.max(2000, cfg.reportIntervalMs) : 15000;
  const tick = () => { try { service.flush(); } catch (err) { /* 报告失败不影响主流程 */ } };
  const startTimer = () => {
    const timer = setInterval(tick, intervalMs);
    if (typeof timer.unref === 'function') timer.unref();
    return timer;
  };
  try {
    if (typeof ctx.effect === 'function') {
      // 正规路径：随 fiber 一起销毁
      ctx.effect(() => {
        const timer = startTimer();
        return () => clearInterval(timer);
      }, `${PLUGIN_NAME}: report flush`);
    } else {
      startTimer();
    }
  } catch (err) {
    // ctx.effect 契约变了也不能让「报告」这条腿断掉：直接起一个 unref 定时器
    try { startTimer(); } catch (err2) { /* 真起不来就只能靠 apply 时那一份快照 */ }
  }
}

const name = PLUGIN_NAME;

export { apply, inject, name, PLUGIN_VERSION };
export default apply;
apply.inject = inject;
