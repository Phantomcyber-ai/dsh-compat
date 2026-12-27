/**
 * dsh-compat — 客户端半段（由 tools/vendor-local.mjs 从 lib/client-helpers.js 生成）
 *
 * 注册 id = dsh-compat，其他插件可 `require('dsh-compat/client')` 拿到同一份helper；
 * 拿不到时各自用 lib/client.js 里 vendored 的内联副本（双层保险）。
 * generated sha256: 5147fe01c376ee91a18895f2470084fe7e4af6c2613e95f184009f5201d84bb7
 */
window.__ModuleLoader__.load({
  id: 'dsh-compat',
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
/**
 * dsh-compat / lib/client-helpers.js — 客户端兼容片段（单一事实源）
 *
 * 这是**片段**，不是模块：`tools/vendor-local.mjs` 会把它原样内联进
 *   ① dsh-compat 自己的 lib/client.js（包在 __ModuleLoader__.load 注册里）
 *   ② 每个插件的 lib/client.js（插在 `dsh-compat:client-helpers` 标记之间）
 * 所以：**不要**在这里写 `import` / `export` / 顶层 await —— 浏览器按 classic script 执行。
 * 每个 combo 模块都有自己的函数作用域，同名函数在多份内联副本之间不冲突。
 *
 * 提供的降级链见 README「兼容矩阵」；一句话：新传输 (/api) → 老传输 (<channel>/body) → 裸 fetch，
 * 槽位主名 → 备选名 → 超时如实上报。
 */

function compatMakeRpcId() {
  try {
    if (typeof crypto !== 'undefined' && crypto && typeof crypto.randomUUID === 'function') return crypto.randomUUID();
  } catch (e) { /* 退化 */ }
  return String(Date.now()) + '-' + String(Math.random()).slice(2);
}

function compatNote(plugin, surface, tier, detail) {
  try {
    if (typeof console !== 'undefined' && console.info) {
      console.info('[dsh-compat] ' + plugin + ' ' + surface + ' → ' + tier + (detail ? ' (' + detail + ')' : ''));
    }
  } catch (e) { /* 诊断不许抛 */ }
}

/**
 * 客户端 → 宿主调用，三级降级；记住赢家，后续直接命中（失败再退回全链）。
 *
 * @param {object} connection - 客户端 connection 服务（可为 null）
 * @param {object} opts - { plugin, name, channel, path, style:'rpc'|'json', base, onTier }
 * @returns {Function} async call(method, args)
 */
function compatClientBridge(connection, opts) {
  var o = opts || {};
  var plugin = o.plugin || 'unknown-plugin';
  var name = String(o.name || '').replace(/^\//, '');
  var channel = o.channel || '/' + name;
  var path = o.path || (channel + '/body');
  var style = o.style || 'rpc';
  var base = o.base || '';
  var onTier = typeof o.onTier === 'function' ? o.onTier : function () {};
  var winner = null;

  function unwrap(res) {
    if (style !== 'json') return res;
    if (res && typeof res === 'object' && res.ok === true && Object.prototype.hasOwnProperty.call(res, 'value')) return res.value;
    return res;
  }

  function rpcCall(target, method, args) {
    if (!connection || !connection.rpc || typeof connection.rpc.call !== 'function') {
      return Promise.reject(new Error('connection.rpc.call unavailable'));
    }
    return Promise.resolve(connection.rpc.call(target, method, args));
  }

  var TIERS = [
    {
      id: 'connection.rpc.call(/api, ' + name + ')',
      run: function (method, args) {
        return rpcCall('/api', name, { method: method, args: args || {} }).then(unwrap);
      },
    },
    {
      id: 'connection.rpc.call(' + channel + ', body)',
      run: function (method, args) {
        return rpcCall(channel, 'body', { method: method, args: args || {} }).then(unwrap);
      },
    },
    {
      id: 'raw fetch ' + path,
      run: async function (method, args) {
        if (typeof fetch !== 'function') throw new Error('fetch unavailable');
        var urls = base ? [base + path] : [path];
        var lastError = null;
        for (var i = 0; i < urls.length; i++) {
          try {
            var response = await fetch(urls[i], {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ method: method, args: args || {} }),
            });
            var text = await response.text();
            if (!text) { lastError = new Error('empty response (HTTP ' + response.status + ')'); continue; }
            var parsed = JSON.parse(text);
            // 老前缀路由回的是官方信封 {type:'server-response',rpcId,result}，
            // 与 rpc.call 的返回口径对齐：只取 result。
            return parsed && parsed.result !== undefined ? parsed.result : parsed;
          } catch (err) { lastError = err; }
        }
        throw lastError || new Error('bridge unreachable');
      },
    },
  ];

  function order() {
    if (!winner) return TIERS;
    var hit = null;
    var rest = [];
    for (var i = 0; i < TIERS.length; i++) {
      if (TIERS[i].id === winner) hit = TIERS[i]; else rest.push(TIERS[i]);
    }
    return hit ? [hit].concat(rest) : TIERS;
  }

  return async function call(method, args) {
    var chain = order();
    var lastError = null;
    for (var i = 0; i < chain.length; i++) {
      try {
        var value = await chain[i].run(method, args);
        if (winner !== chain[i].id) {
          winner = chain[i].id;
          compatNote(plugin, 'client.transport', winner, 'method=' + String(method));
          onTier(winner);
        }
        return value;
      } catch (err) { lastError = err; }
    }
    throw lastError || new Error('dsh-compat: no usable client transport');
  };
}

/**
 * 槽位注册降级链：主名字 → 备选名字 → 超时如实上报（不误挂到错误位置）。
 *
 * @param {object} slots - ctx.slots
 * @param {object} plan - { plugin, candidates:['a','b'], timeoutMs, options, component, onBound }
 * @returns {Function} dispose
 */
function compatRegisterSlotsSafe(slots, plan) {
  var p = plan || {};
  var plugin = p.plugin || 'unknown-plugin';
  var candidates = (p.candidates || []).filter(Boolean);
  var timeoutMs = p.timeoutMs === undefined ? 5000 : p.timeoutMs;
  var onBound = typeof p.onBound === 'function' ? p.onBound : function () {};
  if (!slots || typeof slots.inject !== 'function' || typeof slots.register !== 'function') {
    compatNote(plugin, 'client.slots', 'skipped', 'slots service unavailable');
    return function () {};
  }
  var bound = null;
  var timer = null;
  var disposed = false;

  // 按**下标**推进候选，不能用 candidates.indexOf(name)：候选名重复时 indexOf 永远命中第一个，
  // 失败会无限递归（栈溢出），且超时回落到同名备选也会原地打转。
  function attempt(name, index) {
    if (disposed || bound) return;
    try {
      slots.inject(name, function () {
        if (disposed || bound) return;
        try {
          var result = slots.register(
            p.options ? p.options(name) : { name: name },
            p.component ? p.component(name) : function () { return null; }
          );
          bound = name;
          if (timer) { clearTimeout(timer); timer = null; }
          compatNote(plugin, 'client.slots', name, candidates.length > 1 ? 'candidates=' + candidates.join(',') : 'primary');
          onBound(name, result);
        } catch (err) {
          compatNote(plugin, 'client.slots', name, 'register failed: ' + String((err && err.message) || err));
          var next = candidates[index + 1];
          if (next !== undefined) attempt(next, index + 1);
        }
      });
    } catch (err) {
      compatNote(plugin, 'client.slots', name, 'inject failed: ' + String((err && err.message) || err));
    }
  }

  attempt(candidates[0], 0);
  if (timeoutMs > 0) {
    timer = setTimeout(function () {
      if (bound) return;
      var next = candidates[1];
      if (next !== undefined) {
        compatNote(plugin, 'client.slots', candidates[0], 'not declared within ' + timeoutMs + 'ms, trying fallback');
        attempt(next, 1);
      } else {
        compatNote(plugin, 'client.slots', 'none', 'slot ' + JSON.stringify(candidates[0]) + ' never declared (' + timeoutMs + 'ms)');
      }
    }, timeoutMs);
  }

  return function () { disposed = true; if (timer) clearTimeout(timer); };
}

/** 幂等注入插件 CSS。 */
function compatInjectCssOnce(id, css, plugin) {
  try {
    if (typeof document === 'undefined') return false;
    if (document.querySelector('style[data-plugin-css=' + JSON.stringify(id) + ']') !== null) return false;
    var tag = document.createElement('style');
    tag.dataset.plugin = plugin || id;
    tag.dataset.pluginCss = id;
    tag.textContent = css;
    document.head.appendChild(tag);
    return true;
  } catch (e) { return false; }
}

/**
 * 侧栏 footer 布局覆盖：2.0.13 起壳自带 `body [data-slot="sidebar.footer.action"]`
 * 竖排约束（专治插件抢布局）。这条用更高特异度 (0,1,2) 压回「换行横排」；
 * 壳没有该约束时它无害。两个插件都注同一条，任一被禁用布局仍成立。
 */
var COMPAT_FOOTER_LAYOUT_CSS = "body div[data-slot='sidebar.footer.action']{flex-direction:row !important;flex-wrap:wrap !important}";

    var apply = function () {};
    var inject = [];
    exports.apply = apply;
    exports.inject = inject;
    exports.bridge = compatClientBridge;
    exports.registerSlotsSafe = compatRegisterSlotsSafe;
    exports.injectCssOnce = compatInjectCssOnce;
    exports.makeRpcId = compatMakeRpcId;
    exports.note = compatNote;
    exports.FOOTER_LAYOUT_CSS = COMPAT_FOOTER_LAYOUT_CSS;
    return module.exports;
  },
});
