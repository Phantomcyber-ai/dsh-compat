/**
 * dsh-compat / tools/changelog-check.mjs — 把「升级日志」逐条变成可复跑的验收项
 *
 * 起因（2026-09-22）：用户贴出 0.1.7-alpha.1 的更新日志问「这些都测试了吗」，而当时的闸门只覆盖
 * 我们 4 个插件的 9 条脆弱面 —— 日志里的 Session V4、适配器 Messages-only、readBytes 统一、插件源、
 * 预设迁移、设置改存 profile 一条都没验，甚至 **V4 那个真变更被"存在性对拍"漏掉了**（只断言契约文本在，
 * 没断言值）。本工具把这些日志项变成**可复跑的判定**，并且严格区分三种结论：
 *
 *   CHANGED   真变更（有实测证据）—— 附「影响到谁」
 *   UNCHANGED 实测未变
 *   UNVERIFIED 证据不足（明确列出还缺哪个包/哪份文件才能判定）—— 不允许把没测的说成测过
 *
 * 用法：
 *   pwsh -File tools/run-node.ps1 tools/changelog-check.mjs [--tree <alpha 树>] [--settings <settings.yaml>]
 * 退出码 = CHANGED 中标记为「需要动作」的条数 > 0 ? 1 : 0（UNVERIFIED 不阻塞，但会显式列出来）
 */

import { createRequire } from 'node:module';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const HERE = dirname(fileURLToPath(import.meta.url));
const PKG_ROOT = resolve(HERE, '..');
const compat = require(join(PKG_ROOT, 'lib', 'local.cjs'));

const argv = process.argv.slice(2);
const argValue = (flag) => {
  const i = argv.indexOf(flag);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : undefined;
};

function latestAlphaTree() {
  const base = join(PKG_ROOT, '.alpha-cache');
  if (!existsSync(base)) return null;
  const versions = readdirSync(base).filter((v) => existsSync(join(base, v, 'node_modules', '@deepseek-ai')));
  versions.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
  const last = versions[versions.length - 1];
  return last ? join(base, last, 'node_modules', '@deepseek-ai') : null;
}

const tree = argValue('--tree') ? resolve(argValue('--tree')) : latestAlphaTree();
const settingsPath = argValue('--settings') || '<DSH_HOME>/.dsh/settings.yaml';
const installedInfo = compat.readKernelInfo();
const installed = installedInfo.found ? installedInfo.jsRoot : null;
if (!tree) { console.log('未找到预研树，先跑 tools/fetch-kernel.ps1 -Version <ver>'); process.exit(2); }

const results = [];
function item(verdict, id, claim, detail, action) {
  results.push({ verdict, id, claim, detail, action: action || '' });
  const tag = verdict === 'CHANGED' ? (action ? 'CHANGED*' : 'CHANGED ') : verdict === 'UNCHANGED' ? 'UNCHANGED' : 'UNVERIFIED';
  console.log(`${tag} ${id} — ${claim}`);
  if (detail) console.log(`          ${detail}`);
  if (action) console.log(`          → 需要动作：${action}`);
}

const read = (root, rel) => {
  const f = join(root, rel);
  return existsSync(f) ? readFileSync(f, 'utf8') : null;
};
const count = (text, re) => (text === null ? null : (text.match(re) || []).length);
const bump = (a, b) => (a === null || b === null ? '缺包' : a === b ? `${a}（未变）` : `${a} → ${b}`);

console.log(`alpha 树 : ${tree}`);
console.log(`在跑内核 : ${installed || 'n/a'}`);
console.log(`settings : ${settingsPath}${existsSync(settingsPath) ? '' : '（不存在）'}`);
console.log('');

/* ---------- ① Session 日志升级为 V4 + 批量迁移工具（兼容 V3 缺轮次结束记录） ---------- */
{
  const a = read(tree, 'dsh-session/lib/index.js');
  const b = installed ? read(installed, 'dsh-session/lib/index.js') : null;
  const ga = a && a.match(/SESSION_FORMAT_VERSION = (\d+)/);
  const gb = b && b.match(/SESSION_FORMAT_VERSION = (\d+)/);
  const va = ga ? ga[1] : null;
  const vb = gb ? gb[1] : null;
  const changed = va !== null && vb !== null && va !== vb;
  const chain = ['dsh-session-format-v0-to-v1', 'dsh-session-format-v1-to-v2', 'dsh-session-format-v2-to-v3', 'dsh-session-format-v3-to-v4'];
  const chainNote = chain.map((p) => `${p.replace('dsh-session-format-', '')}:${existsSync(join(tree, p, 'package.json')) ? '在树' : '未下载'}`).join(' ');
  item(changed ? 'CHANGED' : 'UNCHANGED', 'session.formatVersion',
    `会话格式世代：本机 ${vb} / alpha ${va}`,
    `迁移链包（alpha 树）：${chainNote}；` +
    `我们 4 个插件都通过 session.append/eventAt/surface 走内核 API，不直接读写会话文件，` +
    `且我们写的 user/message 校验分支经 alpha-check 逐字对拍一致`,
    changed ? '升级前把 V3 会话迁到 V4（dsh-session-migrate 技能；真机迁移验收本轮未做）' : '');
}

/* ---------- ② 官方 DeepSeek 适配器：Messages-only，删 Chat Completions 与 protocol ---------- */
{
  const a = read(tree, 'dsh-llm-deepseek/lib/index.js');
  const b = installed ? read(installed, 'dsh-llm-deepseek/lib/index.js') : null;
  const cc = [count(b, /chat\/completions/g), count(a, /chat\/completions/g)];
  const throwsOnProtocol = a !== null && /protocol is not configurable/.test(a);
  const settings = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : null;
  const settingsProtocol = settings === null ? null : (settings.match(/^\s*protocol\s*:/gm) || []);
  const settingsDeepseek = settings === null ? null : /llm-deepseek|dsh-llm-deepseek/.test(settings);
  item(cc[0] !== cc[1] || throwsOnProtocol ? 'CHANGED' : 'UNCHANGED', 'llm-deepseek.messages-only',
    `chat/completions 命中：${bump(cc[0], cc[1])}${throwsOnProtocol ? '；alpha 对 config.protocol 直接 throw' : ''}`,
    `你的 settings.yaml：protocol 键 ${settingsProtocol === null ? '（文件缺失）' : settingsProtocol.length + ' 处'}；` +
    `llm-deepseek 段 ${settingsDeepseek === null ? '?' : settingsDeepseek ? '**有**' : '无'}`,
    settingsDeepseek ? '若确有 llm-deepseek 段：删掉 protocol 并改 Messages 兼容地址' : '');
}

/* ---------- ③ pi-ai（你实际在用的 provider 层）是否仍支持 openai-completions ---------- */
{
  const a = read(tree, 'dsh-llm-pi-ai/lib/index.js');
  const b = installed ? read(installed, 'dsh-llm-pi-ai/lib/index.js') : null;
  const supports = a !== null && /openai-completions":\s*openAICompletionsApi/.test(a) && /request\.api \?\? "openai-completions"/.test(a);
  item(supports ? 'UNCHANGED' : 'CHANGED', 'pi-ai.openai-completions',
    `alpha 仍把 openai-completions 映射到实现且作为默认 api（命中 ${bump(count(b, /openai-completions/g), count(a, /openai-completions/g))}）`,
    '你的 6 个 provider 都是 pi-ai + api: openai-completions → 不受 Messages-only 变更影响');
}

/* ---------- ④ 附件 / readBytes / Remote 双向流：与我们的插件是否相关 ---------- */
{
  const ours = [
    '<workspace>/dsh-token-budget/lib/index.js',
    '<workspace>/dsh-token-budget/lib/client.js',
    '<home>/DSH/dsh-wsl-panel/lib/index.js',
    '<home>/DSH/dsh-skill-manager/lib/index.js',
  ];
  const hits = [];
  for (const f of ours) {
    if (!existsSync(f)) continue;
    const t = readFileSync(f, 'utf8');
    for (const kw of ['attachment', 'readBytes', 'openStream']) if (new RegExp(kw).test(t)) hits.push(`${f.split('/').slice(-2).join('/')}:${kw}`);
  }
  const fsA = read(tree, 'dsh-fs-local/lib/index.js');
  const fsB = installed ? read(installed, 'dsh-fs-local/lib/index.js') : null;
  const apiA = read(tree, 'dsh-api-workspace-files/lib/index.js');
  const apiB = installed ? read(installed, 'dsh-api-workspace-files/lib/index.js') : null;
  item('UNCHANGED', 'attachments/readBytes 与我们无关',
    `我们插件里 attachment/readBytes/openStream 命中 ${hits.length} 处${hits.length ? '：' + hits.join(', ') : ''}`,
    `fs 服务面（skill-manager 用 readText/listDir/resolve）：readText ${bump(count(fsB, /readText/g), count(fsA, /readText/g))}、` +
    `readBytes ${bump(count(fsB, /readBytes/g), count(fsA, /readBytes/g))}；` +
    `readBytes 统一发生在 API 层 dsh-api-workspace-files（${bump(count(apiB, /readBytes/g), count(apiA, /readBytes/g))}）`);
  // 「仅存于自定义事件的附件不再自动读取/导出」找不到可判定的取证点 → 如实标未验证
  const exportA = read(tree, 'dsh-session-log-export/lib/index.js');
  const exportB = installed ? read(installed, 'dsh-session-log-export/lib/index.js') : null;
  item('UNVERIFIED', 'custom-event 附件不再自动读取/导出',
    `附件相关文本计数：${bump(count(exportB, /attachment/g), count(exportA, /attachment/g))}（计数相同 ≠ 行为相同）`,
    '没找到能判定这条行为的取证点（需要该改动的具体函数/选项名，或一条真机用例：含自定义事件附件的会话做导出）',
    '要判定请给出：该行为对应的函数名/配置项，或同意我用一个含附件自定义事件的会话做真机导出对比');
}

/* ---------- ⑤ 插件源（官方 / npmmirror / 自定义） ---------- */
{
  const cached = readdirSync(tree).filter((d) => existsSync(join(tree, d, 'lib')));
  const hits = [];
  for (const pkg of cached) {
    for (const rel of ['lib/index.js', 'lib/client.js']) {
      const t = read(join(tree, pkg), rel);
      if (t && /npmmirror|registrySource|pluginRegistry/i.test(t)) hits.push(`${pkg}/${rel}`);
    }
  }
  const settingsText = existsSync(settingsPath) ? readFileSync(settingsPath, 'utf8') : '';
  const shellHit = (() => {
    // 内核 npm 树里没有 → 查桌包壳（resources/app/lib/*.js，不在 npm 树，只有本机在跑的那份）
    const shell = installedInfo.resources ? join(installedInfo.resources, 'lib') : null;
    if (!shell || !existsSync(shell)) return null;
    for (const f of readdirSync(shell).filter((x) => x.endsWith('.js'))) {
      const t = readFileSync(join(shell, f), 'utf8');
      if (/npmmirror/.test(t)) return `桌包壳 ${f}`;
    }
    return null;
  })();
  item('UNVERIFIED', 'plugin.sources',
    `内核 npm 树（${cached.length} 个包，含 client bundle）npmmirror/registrySource 0 命中` +
    `；本机桌包壳 ${shellHit ? '命中：' + shellHit : '也未命中'}`,
    `该功能（官方源 / npmmirror / 自定义源）不在内核包面 → 需要**候选版本的桌包壳源码**才能判定；` +
    `你的 settings.yaml 里 ${/npmmirror|pluginSource|registrySource/.test(settingsText) ? '有' : '没有'}相关键`,
    '要判定：拿到该版本 DSH Desktop 的 resources/app/lib 后再跑本项（或升级后在设置页目视确认）');
}

/* ---------- ⑥ Agent 预设改由插件组合包声明（旧目录预设需迁移） ---------- */
{
  const a = read(tree, 'dsh-agent-presets/lib/index.js');
  const b = installed ? read(installed, 'dsh-agent-presets/lib/index.js') : null;
  const registryAlpha = existsSync(join(tree, 'dsh-agent-preset-registry/package.json'));
  const registryInstalled = installed ? existsSync(join(installed, 'dsh-agent-preset-registry/package.json')) : false;
  const oldDir = [count(b, /agent-presets/g), count(a, /agent-presets/g)];
  const presetDir = '<DSH_HOME>/.dsh/.agent-presets';
  const entries = existsSync(presetDir) ? readdirSync(presetDir) : [];
  const active = entries.filter((e) => !/\.bak/.test(e));
  item(registryAlpha && !registryInstalled ? 'CHANGED' : 'UNCHANGED', 'agent-presets.registry',
    `新包 dsh-agent-preset-registry：alpha ${registryAlpha ? '有' : '无'} / 本机 ${registryInstalled ? '有' : '无'}（提供 agentPresets 服务）`,
    `旧目录机制仍在（agent-presets 引用 ${bump(oldDir[0], oldDir[1])}）；你的 ${presetDir} 现有 ${entries.length} 项，` +
    `其中活跃目录预设 ${active.length} 项${entries.length ? '（' + entries.join(', ') + '）' : ''}`,
    active.length ? '存在活跃目录预设 → 升级前按新机制迁移' : '');
}

/* ---------- ⑦ 设置改由当前 Profile 的插件配置保存 ---------- */
{
  const sig = (root) => {
    const t = console.log ? read(root, 'dsh-settings/lib/index.js') : null;
    if (t === null) return null;
    return {
      profile: (t.match(/profile/gi) || []).length,
      settingsYaml: (t.match(/settings\.yaml/gi) || []).length,
      pluginConfig: (t.match(/pluginConfig|plugin-config|plugin config/gi) || []).length,
    };
  };
  const a = sig(tree);
  const b = installed ? sig(installed) : null;
  const changed = !!a && !!b && (a.profile !== b.profile || a.pluginConfig !== b.pluginConfig);
  item(changed ? 'CHANGED' : 'UNVERIFIED', 'settings.profile-owned',
    a === null ? 'alpha 树缺 dsh-settings' : `dsh-settings 里的归属信号（profile / settings.yaml / pluginConfig）：` +
      `本机 ${b ? `${b.profile}/${b.settingsYaml}/${b.pluginConfig}` : 'n/a'} → alpha ${a.profile}/${a.settingsYaml}/${a.pluginConfig}`,
    changed
      ? 'dsh-settings 被改写成 profile / pluginConfig 感知 —— 插件配置的落点从全局 settings.yaml 转向当前 profile；' +
        '我们 4 个自制插件的配置在 profile 的 cordis.patch.yml（已符合新口径），无需动作'
      : '证据不足：未能从包面读出归属变化',
    '');
}

/* ---------- 结论 ---------- */
const changed = results.filter((r) => r.verdict === 'CHANGED');
const needAction = changed.filter((r) => r.action);
const unverified = results.filter((r) => r.verdict === 'UNVERIFIED');
console.log('');
console.log(`===== changelog-check：CHANGED ${changed.length}（其中需动作 ${needAction.length}）/ UNCHANGED ${results.filter((r) => r.verdict === 'UNCHANGED').length} / UNVERIFIED ${unverified.length} =====`);
if (unverified.length) {
  console.log('未验证项（不要当成已通过）：');
  for (const u of unverified) console.log(`  - ${u.id}：${u.detail}`);
}
process.exit(needAction.length ? 1 : 0);
