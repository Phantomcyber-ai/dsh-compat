#!/usr/bin/env node
/**
 * dsh-compat / bin/preflight.mjs — 统一预检闸门（CLI 薄壳）
 *
 * 真正的判定逻辑在 lib/preflight-core.mjs（同一份也能被各插件自己的
 * tests/kernel-compat-preflight.mjs 当库复用，避免两套对拍逻辑）。
 *
 * 用法
 *   ELECTRON_RUN_AS_NODE=1 "<DSH Desktop.exe>" bin/preflight.mjs [--kernel-root <路径>] [--plugin <id>] [--json]
 *   pwsh -File tools/run-node.ps1 bin/preflight.mjs          # 本机没 node 时的跑法（见 tools/run-node.ps1）
 *
 * 退出码 = FAIL 数 > 0 ? 1 : 0。
 */

import { runPreflight } from '../lib/preflight-core.mjs';

const argv = process.argv.slice(2);
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

const result = runPreflight({
  kernelRoot: argValue('--kernel-root'),
  plugin: argValue('--plugin'),
  recordBaseline: !argv.includes('--no-baseline'),
});

if (argv.includes('--json')) {
  console.log(JSON.stringify({
    kernel: result.kernel,
    tiers: result.tiers,
    plugins: result.plugins,
    results: result.results,
    fails: result.fails,
  }, null, 2));
} else {
  console.log(result.lines.join('\n'));
}

process.exit(result.fails ? 1 : 0);
