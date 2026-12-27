/**
 * dsh-compat / tests/lib/stub-cordis.mjs — 用真 cordis + 桩服务「把 apply 真跑一遍」
 *
 * 教训（2026-09-22 真机）：verify.mjs 原来的 cordis 冒烟只做 `registry.plugin()` + `fiber.await()`，
 * **一个服务都没提供** → 插件里所有 `ctx.inject([...], cb)` 的回调根本不会执行 →
 * skill-manager 的 `Invalid effect`（inject 回调返回对象）在冒烟里完全看不见，直到真机才发现。
 *
 * 所以：apply 冒烟必须**提供服务**，让注入回调真的跑起来。
 * 桩服务只保证「取得到对象」；插件内部用 typeof 判断可选方法，因此不会误触发真逻辑。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** 我们 4 个插件 + 兼容层声明/会用到的服务名（多给无害，缺了会让对应回调不跑） */
export const STUB_SERVICES = [
  'connection', 'webServer', 'systemPrompt', 'tools', 'agents', 'tokenMeter', 'compaction',
  'sessions', 'subprocess', 'fs', 'timer', 'credentials', 'slots', 'loader',
];

/** 取内核自带的 cordis（真语义，不是我们自己仿的） */
export async function loadKernelCordis(kernel) {
  const mod = await import(pathToFileURL(join(kernel.jsRoot, 'cordis', 'lib', 'index.js')).href);
  const Context = mod.Context || (mod.default && mod.default.Context);
  if (!Context) throw new Error('cordis: Context 未导出');
  return Context;
}

/**
 * 带桩服务 apply 一个插件模块。
 * @returns {{errors:string[], applied:boolean}}
 */
export async function applyWithStubs(Context, pluginPath, serviceNames = STUB_SERVICES) {
  if (!existsSync(pluginPath)) return { errors: [`源码不存在: ${pluginPath}`], applied: false };
  const root = new Context();
  for (const name of serviceNames) {
    try {
      root.provide(name, {
        __stub: name,
        register: () => () => {},
        effect: () => () => {},
        get: () => undefined,
        list: () => [],
        getSnapshot: () => ({}),
        subscribe: () => () => {},
      });
    } catch (e) { /* 已提供 */ }
  }
  const errors = [];
  let applied = false;
  try {
    const mod = await import(pathToFileURL(pluginPath).href);
    const plugin = mod.default ?? mod;
    const fiber = root.registry.plugin(plugin, {});
    applied = !!fiber;
    if (fiber && typeof fiber.await === 'function') {
      try { await fiber.await(); } catch (e) { errors.push(String((e && e.message) || e)); }
    }
  } catch (e) {
    errors.push(String((e && e.message) || e));
  }
  return { errors, applied };
}

/** 只挑 effect 语义类的错误（apply 冒烟的判定口径） */
export function invalidEffectErrors(errors) {
  return errors.filter((e) => /Invalid effect/i.test(e));
}
