# dsh-compat — DSH 插件兼容保险层

> 一句话：DSH 内核升级或换版时，让自制插件**能走新接口就走新接口，新接口不在就自动回落老接口**，每条实际路径都留证据。零运行时依赖。

## 简介

DSH 内核升级常伴随接口迁移。`dsh-compat` 把插件会碰到的宿主契约集中成一张表：运行时先探测再选档，新接口可用就走新接口、否则自动回落老接口，并保证每次降级都写进统一报告；升级前后用预检脚本对账。它不修改内核、不动别人的配置，只做运行期适配，是其余自制插件的兼容保险层。

**核心能力**
- **9 个脆弱面统一治理**：`host.rpc-channel`、`host.rpc-envelope`、`host.web-route`、`host.system-prompt`、`host.tools`、`host.session-write`、`client.slots`、`client.shell-css`、`client.transport`（唯一事实源为 `lib/local.cjs` 的 `SURFACES`）。
- **能力探测不靠版本号**：判定只用 `typeof` / `try-catch` / 注册结果，版本号仅进报告与预检。
- **新旧入口同时注册**：客户端优先新接口，浏览器缓存旧 bundle 打老 URL 仍有人应答，避免升级窗口出现「插件在、按钮 405」的半死状态。
- **降级可观测**：每次选档记 `note(plugin, surface, tier, detail)`，周期性写入 `%TEMP%\dsh-compat-report.json`；`bin/preflight.mjs` 在升级前后各跑一次。
- **双层保险**：插件优先用共享服务 `ctx.get('compat')`，拿不到就用自带的 vendored 副本（`lib/compat.cjs`，由工具生成、禁止手改）。

**兼容性**
- 目标内核：DSH Desktop（现役内核 `0.3.0-rc.5`，2026-12-26 门禁复跑；已实测 0.3.0-rc.1（2026-12-13）、0.2.2-rc.3（2026-11-13）、0.2.2-rc.1（2026-11-06）；更早线 0.1.5-rc.2 / 0.1.7-rc.2 / 0.2.0-rc.2 同在矩阵内），向前兼容更早/更晚的接口形态（靠能力探测，不靠版本号）
- 已实测内核：`**0.2.2-rc.3**`（2026-11-13 真机升级：**preflight FAIL 0 / 38 项 / WATCH 5**、8 个插件全部 active 无「未运行」、peer-gate 26 包 0 拒；alpha 预研 25/26，唯一差异判为等价重构；见 §3b）；**0.3.0-rc.1**（2026-12-13 真机升级：8 插件全部 active、通道/web 路由/工具注册全部 first-choice 新接口、零降级记录；`requestRejection` 探针=false 属该内核移除 API，等级 3 死路径、代码自降级）；历史实测 0.2.2-rc.1（2026-11-06）、预研史 0.2.1-alpha.4（2026-10-15）
- 保护对象：`dsh-token-budget`、`dsh-wsl-panel`、`dsh-skill-manager`、`dsh-rpc-fix`
- 报告：`%TEMP%\dsh-compat-report.json`（内核版本 + 能力快照 + 每个插件实际启用的降级档位）

---

## 1. 兼容矩阵（唯一事实源；预检闸门与运行时共用 `lib/local.cjs` 的 `SURFACES`）

| 脆弱面 | 插件 | ① 新接口 | ② 老接口 | ③ 兜底 |
| --- | --- | --- | --- | --- |
| `host.rpc-channel` 宿主 RPC 通道 | token-budget / wsl-panel / skill-manager / rpc-fix | `connection.fetch.register({path:'/api/<name>'})` —— 不依赖插件 ctx 声明 `webServer`，免疫 0.1.5-rc.1 那类「register 读未声明服务」回归。**这是首选档**（wsl-panel 早已如此：报告里 `tier=connection.fetch.register` 即首选成功） | `connection.rpc.handle(channel)` —— **冗余镜像**（给"浏览器还缓存着旧 client bundle"的现场）；内核仍有 `owner.webServer` 依赖时由 dsh-rpc-fix 保活，**失败时有界重试**（400/1200/3000ms，补丁就位后补挂） | 自建 `webServer.register(前缀路由)`（tier-3 路由现接 `webserver/authorize` bail 事件作官方栅栏，policy=anonymous；0.3.0-rc.1 起 `requestRejection` API 已移除、无人裁决=放行，loopback 栅栏仍在其后） |
| `host.rpc-envelope` 结果信封 | 同上 | 统一成 `{ok:true,value}` / `{ok:false,error:{code,message,details}}`（客户端 `parseConnectionResponse` 只认这两种，字符串 error 会被判非法） | — | 裸返回自动包成 `{ok:true,value}` |
| `host.web-route` 设置页 HTTP 桥 | skill-manager | `fetch.register('/api/<name>')` + 官方 RPC 信封 | `connection.rpc.handle('/<name>')` | 原有 `webServer.register({kind:'exact', path:'/api/dsh-skill-manager/call'})`（旧客户端直达） |
| `host.system-prompt` 提示词注入 | token-budget | `systemPrompt.context({name,order,text})` | `systemPrompt.section(...)` | 跳过（记一条 skipped，绝不抛） |
| `host.tools` 工具注册 | token-budget / skill-manager | 运行期动态加载 `@deepseek-ai/dsh-tools` 的 `defineTool`（bare specifier 失败则按内核树绝对路径加载） | — | 本地 `spec→JSON Schema` 兜底实现（含 required/enum/类型校验） |
| `host.session-write` 会话写入 | token-budget | 落盘前 `assertUserMessageShape`（fail-closed 在写入之前） | — | — |
| `client.slots` 槽位注册 | token-budget / wsl-panel / skill-manager | 主槽位名 `sidebar.footer.action` / `shell.overlay` / `settings.section` | 备选名列表（壳改名时的逃生门） | 超时如实上报，**不**误挂到错误位置 |
| `client.shell-css` 壳布局覆盖 | token-budget / wsl-panel | 高特异度 `body div[data-slot='sidebar.footer.action']`（0,1,2 压过壳的 0,1,1） | — | 壳无该约束时规则无害 |
| `client.transport` 客户端→宿主 | 三者 | `connection.rpc.call('/api', <name>, payload)` | `connection.rpc.call(<channel>, 'body', payload)` | 裸 fetch（legacy；桌面壳可能 403 栅栏） |

**关键设计**
1. **新旧入口同时注册**：宿主侧只要新老接口都在，就都挂上。客户端偏好新接口，但浏览器里缓存着旧
   client bundle 时打老 URL 仍有人应答 —— 升级过程中不会出现「插件在、按钮 405」的半死状态。
2. **能力探测不靠版本号**：判定只用 `typeof`/`try-catch`/注册成功与否；版本号仅进报告与预检。
3. **降级必须可观测**：每次选档写一条 `note(plugin, surface, tier, detail)`，宿主半段周期性落
   `%TEMP%\dsh-compat-report.json`；预检闸门用同一张表对账。
4. **双层保险**：插件优先用共享服务 `ctx.get('compat')`；拿不到就用自己包里 vendored 的
   `lib/compat.cjs`。vendored 副本由工具生成、sha256 可校验，**不许手改**。
5. **老接口镜像是冗余，不是降级**（2026-09-29 定案）：等级 1 成功即把 tier 判为官方
   `connection.fetch.register`；等级 2 的老接口只为旧客户端镜像存在，失败时只登记 `attempts`
   并做**有界重试**（默认 400/1200/3000ms，可用 `legacyMirrorRetryDelays` 覆盖）。重试成功会
   补挂 `rpc:` transport 并写一条 `connection.rpc.handle(legacy mirror)` 记录；始终失败写一条
   `unavailable after N attempt(s)`，**绝不抛**。起因：dsh-rpc-fix 的补丁在**模块求值期**才
   装上，而模块加载并发、bundle 顺序不保证模块求值顺序，最早加载的插件会撞窗口（实测
   wsl-panel 每次都中）。回归：`tests/fallback.test.mjs` H1–H4 / I1。

## 2. 目录结构

```
dsh-compat/
  lib/local.cjs            ← 单一事实源：探测 / 降级 shim / 报告（CommonJS，ESM & CJS 插件都能用）
  lib/client-helpers.js    ← 单一事实源：浏览器侧片段（传输降级 / 槽位降级 / CSS 注入）
  lib/client.js            ← 生成物：上面那份片段的 __ModuleLoader__ 注册形态（别手改）
  lib/index.js             ← 宿主插件：探测内核、提供 cordis 服务 compat、周期性落报告
  lib/preflight-core.mjs   ← 预检闸门核心（库形态，可被各插件复用）
  bin/preflight.mjs        ← 预检闸门 CLI（薄壳）
  tools/vendor-local.mjs   ← 把单一事实源铺到各插件（--check / --vendor / --deploy）
  tools/verify.mjs         ← 四道验证闸门（副本一致 / 语法 / 真 cordis 冒烟 / combo 编译）
  tools/client-bundle-check.mjs ← 重启前扫 profile 里**所有** dsh-* 的 client 入口（classic-script 编译 + ESM 语法检测）
  tools/fetch-kernel.ps1   ← 抓未发布内核（alpha/next）到 .alpha-cache/<ver>（@deepseek-ai 同列车 + 依赖闭包自动补齐）
  tools/alpha-check.mjs    ← 未发布版本的运行时冒烟（导出 diff / 真 defineTool / 真类 / 函数体分支对拍）
  tools/changelog-check.mjs ← 把升级日志逐条变可复跑判定（CHANGED / UNCHANGED / UNVERIFIED）
  tools/peer-gate.mjs      ← peer 闸门自查：拿一个内核版本号，判 profile 里每个 dsh-* 包会不会被宿主静默跳过（只比 `@deepseek-ai/dsh*` 与 `dsh.engines.dsh`；cordis 4.x / schemastery 3.x 属独立版本线，不参与比较）
  tools/run-node.{mjs,ps1} ← 本机没有 node 时用 DSH Desktop 的 Electron 当 node（stdout 会落文件）
  tests/fallback.test.mjs  ← 降级链功能测试（31 项，不依赖内核）
  tests/client-entry.test.mjs ← 内核客户端入口解析回归（exports["./client"] 条件映射 / 老内核回落 / 真内核核对，16 项）
  tests/inject-effect.test.mjs ← ctx.inject 回调 = effect 的语义契约（真机事故回归测试）
  tests/lib/stub-cordis.mjs ← 真 cordis + 桩服务「带服务 apply」共用件（verify 与测试共用）
  plugins.json             ← 被保护插件清单 + profile 运行时副本位置（`extra` 必须列出该插件除 host/client 外**所有被改的模块**，否则 profile 副本静默滞后：v1.9.0 曾因漏 `dsh-skill-manager/lib/center.js` 让 verify 报「模块未导出 reconcileEngineScope」）
  kernel-baseline.json     ← 契约基线（升级后 diff 用；首跑自动建立）
  .alpha-cache/            ← 预研树缓存（gitignore，可随时重抓）
```

## 3. 日常操作

> 本机 PATH 里**没有 node**；可用运行时是桌包自带的 `resources/runtime/bin/node.cmd`
> （本质是 `ELECTRON_RUN_AS_NODE=1` 的 Electron，Node 24.18.1；同目录 `versions.json` 还带 pnpm 11.7.0）。
> **stdout 其实抓得到**（2026-09-29 更正）：`Start-Process -Wait -PassThru -RedirectStandardOutput/-RedirectStandardError`
> 能完整读到输出与退出码；只有 `& exe …` 直调/管道拿不到（PowerShell 还不会等它）。
> `tools/run-node.ps1` 仍是本仓的便利包装（输出落 `%TEMP%\dsh-compat-console.txt` 再回显，退出码原样透传）。

```powershell
cd <repo-root>

# ① 预检（升级 DSH 前后各跑一次；FAIL=0 才动部署）
pwsh -File tools\run-node.ps1 bin/preflight.mjs
pwsh -File tools\run-node.ps1 bin/preflight.mjs --plugin dsh-skill-manager
pwsh -File tools\run-node.ps1 bin/preflight.mjs --kernel-root <解压的新内核树>   # 预研新版本

# ② 改完 lib/ 后：铺副本 + 部署到 profile 运行时副本（含 dsh-compat 自身）
pwsh -File tools\run-node.ps1 tools/vendor-local.mjs --vendor --deploy
pwsh -File tools\run-node.ps1 tools/vendor-local.mjs --check          # 只校验副本是否漂移（CI 闸门）

# ③ 四道验证 + 降级链功能测试 + 客户端入口解析回归
pwsh -File tools\run-node.ps1 tools/verify.mjs
pwsh -File tools\run-node.ps1 tests/fallback.test.mjs
pwsh -File tools\run-node.ps1 tests/client-entry.test.mjs
pwsh -File tools\run-node.ps1 tests/inject-effect.test.mjs

# ④ 形式化验证（Verus 4 文件 83 verified + 有界穷举 3,878 项；详见 docs/formal-verification.md）
"verus" proofs\envelope.rs
"verus" proofs\fallback.rs
"verus" proofs\state.rs
"verus" proofs\contract.rs
node tests\formal-exhaustive.mjs
```

## 3b. 未发布版本（alpha / next）预研 —— 不用装、不动桌包

```powershell
# ① 抓候选内核（@deepseek-ai 同列车同版本 + 依赖闭包自动补齐；第三方/异版本线从在跑内核 junction，受限会话自动退化为复制）
pwsh -File tools\fetch-kernel.ps1 -Version 0.2.1-alpha.4      # 版本号从 npm dist-tags 的 alpha/next 取
#    查有哪些：Invoke-RestMethod https://registry.npmjs.org/@deepseek-ai/dsh-session → dist-tags

# ② 静态对拍：与 kernel-baseline.json（在跑内核）逐项 diff，出「哪条契约被拿掉了」+ 各插件会走哪一档
pwsh -File tools\run-node.ps1 bin/preflight.mjs --kernel-root .alpha-cache/0.2.1-alpha.4/node_modules/@deepseek-ai

# ③ 运行时冒烟：真 import 那个版本的代码（默认取 .alpha-cache 里最新那棵）
pwsh -File tools\run-node.ps1 tools\alpha-check.mjs
pwsh -File tools\run-node.ps1 tools\alpha-check.mjs --tree .alpha-cache/0.2.1-alpha.4/node_modules/@deepseek-ai
```

预研树落点可用 `-CacheDir` 改（默认 `<repo>\.alpha-cache`）。**受限会话里指向工作区根**很实用：
受限 pwsh 子进程是 Low 完整性级别，只能写带 DSH 低标签的目录，插件仓库子树丢标签后
`.alpha-cache` 会「拒绝访问」（`-CacheDir <workspace>\.alpha-cache` 即可绕开；机制与修复路径见 §6。本机 2026-10-15 就是这么跑的）。

`alpha-check` 覆盖五类证据：**导出名 diff**（我们消费的导出一个不能少）、**真 defineTool**（用两个插件的真实
参数 spec 造工具，spec 漂移会被守卫拦下）、**真类方法**（`HostConnectionService.rpc/fetch/register`、
`WebServer.register`、`SystemPrompt.context/section`）、**结果信封**（`normalizeResult` 产物形状对得上）、
**关键函数体分支对拍**（`assertMessageEventShape` 按消息类型分支分别判：共享前导变了=FAIL（影响我们写的
`user/message`），`system/message` 等我们不写的分支变了=WATCH 并点明降级风险；另有 `isReplaceOp`、
`assertSystemHeadRewrite`、`parseConnectionResponse`、`assertFetchRoute` 四个函数体逐字对拍）。
判定口径：**预研树缺第三方依赖 → WATCH（不是 FAIL）**，真契约问题才 FAIL。

### 0.1.7-alpha.1 结论（2026-09-22 实测，全家族 0.1.7-alpha.1）

| 面 | 结论 |
| --- | --- |
| 静态对拍 | **FAIL 0 / WATCH 5**（40 项）；「契约取证 vs 基线」**逐项一致** —— 9 条脆弱面在 alpha 上全有可用档位 |
| 各插件档位 | 与在跑 rc.2 **完全一致**（RPC 走 `connection.fetch.register`、注入走 `context()`、工具走真 `defineTool`、槽位主名齐全） |
| 导出名 | 只增不减：session 新增 `buildForkSeed`、client-connection 新增 `OperatorPeer`；我们消费的导出一个没少 |
| 真 defineTool | 接受 token-budget / skill-manager 的真实 spec（隐式 property-map + `required`/`enum`） |
| 结果信封 | `parseConnectionResponse` **逐字一致**；`normalizeResult` 三种入参形状均合法 |
| 新事件类型 | `developer/message`（新**消息**类型）、`image/offload`、`workspace/changes` —— 历史索引器只认四种消息类型，`dsh_history_search` 会漏 `developer/message`（不影响加载，可评估补索引） |
| ⚠️ **实质变更：`assertMessageEventShape`** | `system/message` 的 source 由 `kind:"plugin"` 改成 **`kind:"system-prompt"`**；`tool/result` 放宽（不再要求单个 tool-result block）。我们写的 `user/message` 共享前导**逐字一致** → 插件不受影响；但**alpha 写的会话在旧内核 rc.2 上会因该分支整份拒载**（降级方向有风险，升级前想清楚要不要回退） |
| ⚠️ **会话格式 V4**（2026-09-22 补测，上轮闸门漏报） | `SESSION_FORMAT_VERSION` **3 → 4**；npm 上迁移链齐全：`dsh-session-format-v0-to-v1 / v1-to-v2 / v2-to-v3 / **v3-to-v4**`（均 `0.1.7-alpha.1`）。我们 4 个插件都走 `session.append/eventAt/surface`，不直接读写会话文件 → 插件侧无影响；但**升级前要把 V3 会话迁到 V4** |

> 上轮（同一天早些时候）的闸门只断言「契约文本还在」而没断言**值**，因此把 `SESSION_FORMAT_VERSION 3→4` 这个真变更放过去了 —— 已修：契约项改为**值对拍**，并新增 `tools/changelog-check.mjs` 把升级日志逐条变可复跑判定。

### 0.2.0-rc.2 正式版实测（2026-09-29，本机在跑）

| 面 | 结论 |
| --- | --- |
| 内核 | `0.2.0-rc.2`（官方桌面壳），布局 `app.asar#dsh`，`root = <dsh-desktop>\resources\app.asar\dsh` |
| 统一闸门 | `bin/preflight.mjs --kernel-root <…>\app.asar\dsh` → **FAIL 0 / WATCH 5 / 40 项**，契约取证 vs 基线逐项一致 |
| 四道验证 | `tools/verify.mjs` → **30/30**（副本 sha256 / CJS+classic-script 语法 / ESM 导入 / 真 cordis 冒烟 / combo 编译并注册 4 个 id） |
| 各插件档位 | 与 0.1.7-rc.2 **完全一致**（RPC 走 `connection.fetch.register`、注入走 `context()`、工具走真 `defineTool`、槽位主名齐全） |
| 会话格式 | **V4 生效**：`SESSION_FORMAT_VERSION = 4`，迁移链 `v0→v1 / v1→v2 / v2→v3 / **v3→v4**` 四段包齐全；本机新会话已写 `session.v4.jsonl.zstd`（头部 `"version":4`），旧 `session.jsonl.zstd`（`"version":0`）仍在盘上，由加载期迁移链接管 —— alpha 预研里那条「升级前要把 V3 会话迁到 V4」的动作项，正式版靠内核自带迁移链落地 |
| 新事件类型 | `developer/message`（**消息**类型）、`image/offload`、`workspace/changes` —— 与 0.1.7-alpha.1 预研**同一批**，现已随正式版落地；历史索引器只认四种消息类型 → `dsh_history_search` 漏 `developer/message`（不影响加载，见 token-budget 的 `docs/kernel-compat-watch.md`） |
| ⚠️ 不在本仓覆盖范围但必须知道 | 内核 ≥0.2.0 的 **peerDependencies 兼容闸门**：peer 里 `@deepseek-ai/dsh-*` 的范围不覆盖运行版本 → 该 bundle **被整体跳过**（插件静默消失、不报错、插件页标 incompatible）。本轮实测三个被跳过：`dsh-mnemon@0.5.13`、`dsh-free-search@0.4.37`、`dsh-skill-manager@1.8.8`；分别升到 0.5.20 / 0.6.0 / 1.8.9（补 `\|\| ^0.2.0-rc.1`）后全部通过。自查工具在技能 `dsh-static-plugin-bundle/scripts/peer-gate-check.mjs`（本仓不重复实现） |
| 启动时序观察（已促成 rpc-fix v0.3.0） | rpc-fix v0.2.1 把补丁安装在 `ctx.inject(['connection'], cb)` 回调里，而该回调与其它插件同类回调**顺序无保证**：实测 `apply complete` 13:20:18 → `patch ready` 13:20:28（窗口 **9.5s**），`dsh-wsl-panel` 在窗口内首选 `rpc.handle` 被打回（compat 报告留 `attempts=[…webServer…]`）后退到 `connection.fetch.register` |
| v0.3.0 实效（13:34 那次启动） | 运行期补丁装上后：`early patch installed on HostConnectionService.prototype`（模块求值期动态 import 在宿主里**确实能解析**）、`apply sync patch: already installed`、mnemon 七条通道由 `via reflect proxy` 升级为 **`on captured webServer context`**（即 v2 丢作用域的老 bug 已修）。残留：`dsh-wsl-panel` 仍在我们装补丁**之前**调用首选 `rpc.handle`（模块加载是并发的，bundle 顺序不保证模块求值顺序），记录里仍有 `attempts=[…]` → 建议把该插件首选改为 `connection.fetch.register`（token-budget / skill-manager 已是新接口优先，记录干净） |
| ⛔ 同日事故（已回滚） | v0.3.0 一度想从 `dsh-rpc-fix` 的 bundle patch 给 `connection` 行补 `inject: [credentials, webServer]` 来"根治"，结果 **host 启动级失败**（`cannot get property "webRuntime" without inject` @ `cordis-plugin-loader` 的 `interpolate` → `Loader.ctx.on.global`；连带 5 个插件干等 connection/fileUploads/sessionController，Restart 无效）。**结论：loader 层按 id 的 patch 会改变该行的解析上下文，保险层不得 patch 别人的 entry**；竞态只能靠运行期包装 + compat 降级链兜住。详见 rpc-fix README「为什么不去改 loader 层」 |

### 0.2.1-alpha.4 预研结论（2026-10-15，本机在跑 0.2.0-rc.2）

| 面 | 结论 |
| --- | --- |
| 静态对拍 | **FAIL 0 / WATCH 5 / 40 项**（`bin/preflight.mjs --kernel-root <alpha 树>`），「契约取证 vs 基线」**逐项一致** —— 9 条脆弱面在 alpha 上全有可用档位 |
| 运行时冒烟 | **26/26 ok / 0 failed**（`WebServer` 这次是**真 import** 验过的，见下「依赖闭包」） |
| 各插件档位 | 与在跑 rc.2 **完全一致**（RPC 首选 `connection.fetch.register`、注入 `context()`、工具走真 `defineTool`、槽位主名齐全） |
| 导出增减 | session **+**`appendPluginRecord` / `pluginRecordOf`；client-connection **−**`OperatorPeer` **+**`Peer` / `CONNECT_PATH`；host-webserver **+**`bindUrlHost` / `isLoopbackHost` / `isWildcardHost` / `normalizeBindAddress`。**我们消费的导出一个没少**，自有插件对 `OperatorPeer` 0 命中 |
| ⚠️ **客户端面改名（本轮唯一实质结构变更）** | `dsh-client-connection` 的 `exports["./client"]` 从单一 `lib/client.js` 变成**条件映射**：`node` → `lib/client.node.js`，`browser`/`default` → `lib/client.browser.js`。**契约本身逐字未变**：`async call(channel, endpoint, payload, signal)` 在、`{ok:true,value}` / `{ok:false,error:{code,message,details}}` 校验在（报错文本只多了 `connection:` 前缀）。受害的只是**把 `lib/client.js` 写死的取证** —— 修前 preflight 假 FAIL 2 项 + alpha-check 假 WATCH 1 项，修后全绿。回归：`tests/client-entry.test.mjs`（16 项，含真内核核对） |
| 新事件类型 | alpha 相对 rc.2 新增 `job/registered`、`job/settled`、`working-directory/change`；我们只写/读四种消息类型，均不受影响 |
| 本轮回落的工具缺陷（均已修） | ① **preflight 默认路径假阳性**：把 `jsRoot` 用 `resources` 重拼，0.2.0-rc.2 的 `app.asar#dsh` 布局下读不到内核树 → 31 项全红（此前只有显式 `--kernel-root` 才避开）→ 改为直接用 `readKernelInfo()` 的布局感知 `jsRoot`；② `fetch-kernel.ps1` 的第三方 junction 源写死旧桌包路径（已不存在）→ 改为 `kernel-mirror` 优先 + `$env:DSH_KERNEL_NM_ROOT` 覆盖；③ 受限会话缺创建符号链接特权 → junction 失败**自动退化为复制**；④ 只补固定第三方表会「打地鼠」（缺 `safe-buffer` 让 WebServer 那档只能记 WATCH）→ 新增**依赖闭包 BFS 补齐**；⑤ alpha-check 的「预研树缺依赖」判定漏了 `Cannot find module` 方言 → 一并放宽 |

> 基线已按 §4 步骤 1 刷新为**在跑内核 0.2.0-rc.2**（`kernel-baseline.json`，24 项取证全 true）——
> 这样「升级到 alpha」的 diff 才是真正的「这次会变什么」。

### 0.2.2-rc.1 正式版实测（2026-11-06，本机在跑，升级自检）

| 面 | 结论 |
| --- | --- |
| 内核 | `0.2.2-rc.1`（官方桌面壳，布局 `app.asar#dsh`），cordis **4.1.0** / loader **1.1.0**；发布说明 [dsh-v0.2.2-rc.1](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.1)（2026-11-04，0.2.2 线首个 RC，汇总自 v0.2.1-rc.5） |
| 统一闸门 | `bin/preflight.mjs`（实机树自动探测）→ **FAIL 0 / WATCH 5 / 40 项**，契约取证 vs 基线逐项一致 |
| 运行时冒烟 | `alpha-check --tree <kernel-mirror/dsh-0.2.2-rc.1>` → **26/26**；`verify.mjs` → **30/30**；`client-bundle-check` → **10/10**；`peer-gate-check --runtime 0.2.2-rc.1` → **12 包 0 拒**（`^0.2.0-rc.1` 各档经 includePrerelease 覆盖 rc.1，无需改 peer） |
| 各插件档位 | 与 0.2.1 线**完全一致**（RPC 首选 `connection.fetch.register`、注入 `context()`、工具真 `defineTool`、槽位主名齐全）；实机启动（22:46）rpc-fix `early patch installed`（模块求值期）+ 全通道 `first-choice`，compat 报告 `attempts=[]` |
| 发布说明点名的插件迁移项（逐条） | ① **tools.resolve/executable 迁移**：我方只 `tools.register`，resolve/executable 0 命中 → 无需迁移；② **提示词组装接口**：`dsh-system-prompt` 的 diff 只动内部 waterfall 的 tools 归属 + 新增 SECTION_ORDERS（`TOOL_APPLY_PATCH:1350` / `TOOL_SCHEDULE:2500`），`context()/section()` 与 `text(context)` 形状未变，无人 hook `system-prompt/assemble` → 无需迁移；③ **tools.mode / DSH_TOOLS_MODE 迁移**：0 命中；④ **agent/request 不再改路由**：0 命中（我方不选模型）；⑤ **Session Projection 注册改异步（启动时持有）**：token-budget 只读不注册（`observeSession`），`dsh-session-query` lib 逐字未变；⑥ **官方组合包改 `dsh-official-bundles` 导出**：我方 0 命中 app-boot 导入；⑦ **worktree 插件合并需手动移除**：profile bundles 本就无 `dsh-experimental-tool-worktree` |
| 面变更对拍（0.2.1-rc.5 ↔ 0.2.2-rc.1 kernel-mirror） | `dsh-client-connection/lib/index.js` **逐字未变**（rpc-fix 补丁靶面稳定，仍需保活——0.1.5 回归代码还在）；`dsh-tools` / `dsh-system-prompt` / `dsh-agent` / `dsh-session` / `dsh-app-boot` / `dsh-host-webserver` / `cordis` lib 有变，但消费导出 8 包 0 缺、真 `defineTool` 收下两插件真实 spec、四处函数体（isReplaceOp / assertSystemHeadRewrite / parseConnectionResponse / assertFetchRoute）与四类消息分支逐字一致 |
| 新事件类型 | `job/registered`、`job/settled`、`working-directory/change`（preflight WATCH）；仍只读写四种消息类型 → 无影响 |
| ⚠️ 本轮唯一未验证项 | **WSL 侧 node ≥ 24.9**（本版最低 Node 版本要求）：沙箱内 `wsl.exe` ACCESSDENIED；wsl-panel 内核同步已跟到 0.2.2-rc.1（kernel-mirror 22:56 生成），WSL 里 `node --version` 待完全权限会话确认（< 24.9 则 WSL 内 `dsh web` 起不来） |

> 基线已按 §4 步骤 1 刷新为**在跑内核 0.2.2-rc.1**（`kernel-baseline.json`）——下一轮预研的 diff 即「候选版相对 0.2.2-rc.1 变了什么」。

### 0.2.2-rc.3（2026-11-13 已升级；桌包 0.2.2-rc.1 → 0.2.2-rc.3）

| 闸门 | 结果 |
| --- | --- |
| 抓树 | `fetch-kernel.ps1 -Version 0.2.2-rc.3` → 下载 29 个包 / 共 50 项，**bad=0** |
| 统一闸门 | `bin/preflight.mjs --kernel-root .alpha-cache/0.2.2-rc.3/node_modules/@deepseek-ai` → **FAIL 0 / WATCH 5 / 40 项**，契约取证 vs 基线**逐项一致**；新事件类型 `team/mode`（WATCH，我们只读写四种消息类型 → 无影响） |
| 运行时冒烟 | `alpha-check --tree …` → **25/26**。唯一 FAIL 是 `dsh-session:assertSystemHeadRewrite` **函数体差异**：alpha 把节点读取改成 `read(state.nodes[0])?.type !== "system/message"`（安装版为 `events[state.nodes[0] - baseSeq]?.type`），三处判定与抛错文案**逐字相同** ⇒ **等价重构，非契约缺口**（已人工比对两版函数体） |
| 升级日志 | `changelog-check.mjs` → CHANGED 2（**需动作 0**）/ UNCHANGED 3 / UNVERIFIED 3（custom-event 附件不再自动读取、plugin.sources、settings.profile-owned —— 需桌包壳源码或真机用例才能判定） |
| peer 闸门 | `tools/peer-gate.mjs --runtime 0.2.2-rc.3` → **26 包 / 拒绝 0**；负向对照 `--runtime 0.2.0-rc.1` 正确拒 3 个（dsh-dream、dsh-free-search 0.9.47、dsh-mnemon 0.5.45） |

**真机升级结果（2026-11-13 21:05，装完重启后实测）**：版本 `0.2.2-rc.3`；preflight **FAIL 0 / WATCH 5 / 38 项**（基线已刷新为 rc.3，旧 rc.1 基线见 git 历史）；`plugin_manager list_plugins` 234 row 中 8 个插件全部 enabled/active；`free_search_test` bing/exa/tavily 通过；`mnemon_status` healthy（15/15 空间）；`dsh_xsession_search` 走官方 tier 能读 922 个旧会话（≈15015 事件）；notes 读写落在 `<DSH_HOME>\notes` 正常。真机侧顺带暴露并修复一处：dsh-dream 版本漂移（见其仓库 6963929）。

预研结论（保持记录）：**静态面与 peer 面都不设障**，升级的真实风险在运行时行为——rc.2 引入的会话投影异步句柄、工具按步骤启用、错误分类变更，需要在真机上按 §4 复核（重点：dsh-token-budget 的额度面板与翻篇计数、skill-manager 的 tool 注册、free-search 的搜索提供方迁移）。

## 3c. 升级日志逐条判定（changelog-check 的判定表）

判定分三类，**未验证绝不当成已通过**：`CHANGED`（有实测证据 + 影响到谁）/ `UNCHANGED`（实测未变）/ `UNVERIFIED`（证据不足 + 还缺什么）。

| 日志项 | 判定 | 关键证据 / 影响 |
| --- | --- | --- |
| Session 日志升级 V4 + 批量迁移工具 | **CHANGED（需动作）** | 格式世代 3→4、迁移链四段包齐全；**升级前迁会话**（`dsh-session-migrate`） |
| 官方 DeepSeek 适配器 Messages-only | **CHANGED** | alpha `dsh-llm-deepseek`：`chat/completions` 1→0，且 `config.protocol` 直接 throw；**你的 settings.yaml 无 `protocol`、无 llm-deepseek 段 → 不被打** |
| 你实际在用的 pi-ai 层 | UNCHANGED | alpha 仍把 `openai-completions` 映射到实现且为默认 api → 你 6 个 provider 安全 |
| 附件不再自动读取/导出（仅自定义事件） | **UNVERIFIED** | 找不到可判定的取证点（包面文本计数 39→36 不足以判定行为）→ 要函数名/配置项，或一条真机导出用例 |
| Remote 双向流 / Office 二进制 / `readBytes` 统一 | UNCHANGED（对我们不适用） | 我们插件 `attachment/readBytes/openStream` **0 命中**；alpha `dsh-fs-local` 的 `readText` 未变（skill-manager 用的 `fs.readText/listDir/resolve` 都在）；readBytes 统一在 API 层 `dsh-api-workspace-files`（7→8） |
| 插件源（官方 / npmmirror / 自定义） | **UNVERIFIED** | 内核 npm 树 67 个包与本机桌包壳均无 `npmmirror` → 该功能不在包面；需候选版本的**桌包壳源码**才能判定 |
| Agent 预设改由组合包声明 | **CHANGED** | alpha 新包 `dsh-agent-preset-registry`（提供 `agentPresets` 服务），本机无；旧目录机制仍在。你 `.agent-presets` 只有 `minimal-official.bak-20260822`、**活跃目录预设 0** → 无需动作 |
| 设置改由 Profile 插件配置保存 | **CHANGED** | `dsh-settings` 归属信号 0/0/0 → 19/3/2（profile / settings.yaml / pluginConfig）；我们 4 个插件配置本就在 profile 的 `cordis.patch.yml` → 已符合新口径 |

**改兼容逻辑的正确姿势**：只改 `lib/local.cjs` / `lib/client-helpers.js` →
`tools/vendor-local.mjs --vendor --deploy` → `--check` 必须全绿（副本 sha256 与源一致）。

**运行副本必须能自证（2026-11-03 加）**：`--deploy` 现在把 dsh-compat 自己的
`package.json` / `cordis.patch.yml` / `README.md` / `kernel-baseline.json` / `plugins.json` /
`lib/` / `bin/` / `locale/` 一起搬进 profile 副本；`--check` 新增 `check:runtime` 逐文件对拍，
文件滞后会直接 FAIL。此前只搬 `lib/`+`package.json`，两份数据文件从 09-22 起一直停在
0.1.5-rc.2 / 旧清单 —— 表现是「从运行副本跑 preflight 拿旧基线比新内核」：
多报 `事件类型 vs 基线（56 → 62）` + 一条误导性 WARN，契约取证则静默少检。

## 4. 升级 DSH 后的标准动作

0. **升级前可选但推荐**：`tools/fetch-kernel.ps1 -Version <候选版本>` + `bin/preflight.mjs --kernel-root …`
   + `tools/alpha-check.mjs` + `tools/changelog-check.mjs` —— 先在预研树上跑一遍（见 3b/3c），确认没有契约缺口再动正在用的桌包。
1. 升级**前**跑一次 `bin/preflight.mjs`（建立/刷新基线）。

### 4b. 当前挂起项（2026-09-22，用户拍板）

见 3c 的升级日志验收表，0.1.7-alpha.1 有 1 项需动作 + 2 项未验证。**用户决定：先挂着，不现在处理。**

| 项 | 决定 | 何时/怎么收 |
| --- | --- | --- |
| V3 → V4 会话迁移 | **暂不迁** | 真要升级到 V4 内核时再做：先全量备份 `<DSH_HOME>\.dsh\sessions`，再按 `dsh-session-migrate` 技能盘点（只读）→ dry-run → 批量迁移 → 用内核真实读取路径复验 `open+read OK`。**升级前不迁会被内核自己迁，语义可能不同**，别在升级后才想起来 |
| custom-event 附件不再自动读取/导出 | **等升级后回写** | 升级后在真机上用含附件自定义事件的会话做一次导出对比，然后回写本表 |
| 插件源（官方 / npmmirror / 自定义） | **等升级后回写** | 需要候选版本的桌包壳源码（`resources/app/lib`）才能静态判定；升级后在设置页目视确认再回写 |

> `tools/changelog-check.mjs` 每次运行都会把未验证项单列在「未验证项（不要当成已通过）」段落，
> 所以这些挂起项不会因为换会话而丢掉。
2. 升级后、启动 DSH 前再跑一次：看 `契约取证 vs 基线` 的「有→无」缺口与事件类型 diff —— 那就是这次更新
   拿掉/改了什么。
3. 启动 DSH，读 `%TEMP%\dsh-compat-report.json`：每个插件实际走了哪一档；`caps` 是服务就绪后的真实能力快照。
4. 有 FAIL：按矩阵往下一档降级（或补一条 tier）；插件 UI 异常时先看 compat 的 `client.*` 记录。
5. 修复后重跑 ③，再 `git commit`。

## 5. 真机验收记录（2026-09-22 首轮，重启 DSH Desktop 后）

**结论：新档真机生效。** `%TEMP%\dsh-compat-report.json`（重启后落盘）：

| 证据 | 值 |
| --- | --- |
| 能力快照（服务就绪后惰性探测） | `connection/rpcHandle/fetchRegister/webServer/webServerRegister/systemPrompt(+context/section)` **全 true**（0.2.2-rc.3 时代 `requestRejection` 亦为 true；0.3.0-rc.1 起该 API 被内核移除、探针=false，等级 3 死路径、代码自降级） |
| token-budget 宿主通道 | `tier = connection.fetch.register`，`transports = [fetch:/api/dsh-token-budget, rpc:/dsh-token-budget]`（**新旧入口同时注册**；attempts 里明确记着老接口档 `cannot get property "webServer" without inject` 被自动跳过） |
| dsh-rpc-fix | `tier = connection.rpc.handle + 本补丁（老接口保活）`；日志显示它把 token-budget / mnemon 的通道经 reflect 代理注册成功 |
| 运行时日志 | `dsh-token-budget` 记 `tier=connection.fetch.register`；预算注入正常（`source: usage`） |

**真机抓到 3 个问题（均已修，见 0.1.3）**

1. **`dsh-skill-manager` 报 `TypeError: Invalid effect`（我引入的回归）**：`ctx.inject(deps, cb)` 的回调被 cordis 视作 **effect**，回调返回非 disposer（我让 `mountBridge` 返回了 descriptor 对象）即抛错。
   → 修：`mountBridge` 不再返回值；并改用**注入作用域里的** `connection`（原先 `ctx.get('connection')` 在回调触发前读不到 → 兼容层走不到新接口档）。
2. **报告归属错位**：共享实例的 `records()` 返回**所有插件**的记录，`writeReport` 却按 flush 者归并 → skill-manager 的 `host.web-route` 记录被写进 token-budget 名下。
   → 修：按**记录自身**的 `rec.plugin` 归并。
3. **wsl-panel 在报告里不可见**：它只 note 不 flush。
   → 修：挂载成功后写统一报告；回调整体改块体，防同类回归。

**为什么 verify 当时没抓到（已补强）**：原冒烟只 `registry.plugin()` + `fiber.await()`，**一个服务都没提供** → 所有 `ctx.inject` 回调根本不执行。现在：
- `tests/lib/stub-cordis.mjs`：真 cordis + 桩服务，把 apply 真跑（`tools/verify.mjs` 与测试共用同一份）；
- `tests/inject-effect.test.mjs`：`ctx.inject` 回调 = effect 的语义契约（返回 undefined 必须通过且回调真的跑；cordis 源码守卫取证；5 个插件带桩服务 apply 无 `Invalid effect`；静态扫描禁止表达式体回调）。

## 5b. 已知事实（2026-09-22 实测，DSH Desktop 2.0.13 / 内核 0.1.5-rc.2）

- **`ctx.inject(deps, cb)` 的回调是 effect**：返回值必须是 disposer 或 undefined/null，返回对象等会抛
  `TypeError: Invalid effect`（真机实例：skill-manager 的设置页桥）。**且 apply 冒烟必须提供服务**，
  否则 inject 回调不执行、这类错误测不出来。
- 新接口 `connection.fetch.register` 存在且**不依赖** `owner.webServer`；老接口 `connection.rpc.handle`
  内部仍是 `owner.effect(() => owner.webServer.register(route))` —— 老接口在本内核上需要 `dsh-rpc-fix` 保活。
- 客户端 `parseConnectionResponse` 硬要求：`result` 必须是 `{ok:true,value}` 或
  `{ok:false,error:{code,message,details}}`，否则抛 `invalid server-response result`。
  ⇒ 插件 handler 里**任何**字符串 error 都必须升级成对象（token-budget 已修）。
- `dsh-tools` 的 bare specifier 在 profile 插件里**可以**解析（profile 的 `node_modules/@deepseek-ai` 只有
  cosmokit/schemastery，说明解析由 DSH 自己的 loader 负责）；即便如此仍保留「按内核树绝对路径加载」的兜底，
  因为这条解析路径不是我们的契约。
- 壳自带 `body [data-slot="sidebar.footer.action"]{flex-direction:column !important}`（2.0.13 起，专治插件抢布局），
  兼容层的 `COMPAT_FOOTER_LAYOUT_CSS` 用更高特异度压回「换行横排」；两个插件注同一条，任一被禁用布局仍成立。
- 位次：`dsh.profile.bundles` 里 `dsh-compat` 放在 `@deepseek-ai/dsh-web-app` 之后、`dsh-rpc-fix` 之前
  （客户端模块图按 bundles 顺序装配）。
- 热重载：写 profile `package.json`（`patchReload: live`）会加载新 bundle 行；但 **host 端 lib/ 改动不可靠**，
  正式验证要重启 DSH Desktop。

## 6. 本机环境坑：工作区**低完整性标签**丢失 → 受限命令写不进仓库目录（2026-10-15 实证）

**现象**：受限会话（workspace-write）里，pwsh 在工作区根目录能建目录/写文件，但在
`dsh-compat` / `dsh-rpc-fix` / `dsh-token-budget` 里**一律** `Access to the path '…' is denied.`
＋ `[sandbox: file access denied under workspace-write mode]`；宿主侧文件工具（write/edit）却正常。
表现最刺眼的是预研：`fetch-kernel.ps1` 连 `.alpha-cache` 都建不出来。

**机制**（读内核 `dsh-sandbox-windows-acl` / `dsh-pwsh-sandbox` 源码 + 本机探针）：

1. Windows 侧做强制的是**完整性级别（MIC / no-write-up）**，不只是 DACL：受限 pwsh 子进程被
   `SetTokenInformation(TokenIntegrityLevel)` 降到 **Low**（`whoami /groups` → `Mandatory Label\Low Mandatory Level S-1-16-4096`）。
2. DSH 的 workspace-write 授权 = 工作区根上的三件套：`S-1-4-*` 写 SID 的允许项 +
   `Everyone` 的 `DeleteSubdirectoriesAndFiles` 拒绝项 + **可继承的 Low 标签**（SACL）。
   授权物化是**一次性整树传播**，之后按「精确 ACE 已存在」**跳过**（`grantWrite()` 的 exact-ACE skip）。
3. 于是**事后丢失标签的子树不会自愈**：根目录三件套齐全 → 每次 provision 都跳过 → 子目录没有 Low 标签，
   Low 进程写它 = 禁写高 → 拒绝。本机这三个仓库是 2026-09-29 那轮搬迁/整理后丢的标签
   （探针：根目录 `LOW_LABEL=True`、`dsh-compat` `lowLabel: null`；受限进程在**根目录新建**的目录反而能写，
   因为创建时继承了根的标签）。

**诊断**（两条命令就能定性）：

```powershell
whoami /groups | Select-String Mandatory          # 受限子进程必须是 Low
# 根目录能写、仓库目录不能写 → 标签问题；两处都不能写才是 DACL/ACL 问题
```

**修复路径**（内核自带脚本，**必须非受限运行**，它就是 `diagnose-windows-sandbox-acl` 技能的资源）：

```powershell
# 资产在 dsh-sandbox-windows-acl 包内（技能加载失败时可直接从内核镜像取）：
#   <内核树>\@deepseek-ai\dsh-sandbox-windows-acl\assets\diagnose-windows-sandbox-acl\scripts\diagnose-windows-sandbox-acl.ps1
# 本机已复制到 <acl-recovery>\ 并跑过（备份 + 回滚命令都在同目录）
& '<acl-recovery>\diagnose-windows-sandbox-acl.ps1' `
  -Path '<repo-root>\.alpha-cache' -AllowRoot '<workspace>' `
  -Out '<acl-recovery>'
```

它会补 `WRITE_OWNER`（本机实测：`dsh-compat` 与 `.alpha-cache` 原本 `MY_RIGHTS=[]`、`WRITE_OWNER=False`
→ 补 FullControl，验证 `verified`）。**但注意**：脚本修的是「让 DSH 能 provision 的**前置条件**」，
**标签本身不会因此补回** —— 本机 DACL 放开后受限写**仍被 MIC 挡**，因为根目录的 provision 走精确跳过。

**本机裁定（2026-10-15，用户拍板）**：需要写仓库目录时把会话切**完全权限**（UI: 完全权限 / full access）；
只做诊断/预研则用 `-CacheDir <工作区根>` 把预研树放到根目录下（受限进程可写）。
`git` 读取不受影响，`git commit` 需要写 `.git` → 同样受此限制。

## 变更记录

| 版本 | 日期 | 说明 |
|------|------|------|
| 0.1.8（仅工具） | 2026-12-27 | **alpha-check 三处过时预期修复（0.4.0-rc.1 预研发现；只动 `tools/alpha-check.mjs`，不入运行副本、不 bump 插件版本）**。① skill-manager spec 守卫：1.16.0 字面 enum 失配 1.18.0+ 渐进披露重构 → 改为校验源码展开形态 `enum: [...progressive.READ_ACTIONS, ...progressive.DISCLOSURE_ACTIONS]` / `[...progressive.WRITE_ACTIONS]`，枚举值从 `progressive.js` **文本**提取（不 import 插件模块，避免副作用），冒烟改渐进披露双工具（skill_manager 15 项 / skill_manager_write 12 项）；② HostConnectionService 冒烟必需面收敛为 `rpc/fetch/register`，`requestRejection` 降为披露项（0.3.0-rc.1 起内核移除、tier-3 死路径自降级；旧线内核仍在则报「还在」）；③ 关键函数体对拍**两侧**都先试 `alphaName` 再回落本名（rc.5/rc.1 均已用 `assertSystemSectionMetadata`，原实现只对 installed 用旧名 → 假报「抓不到函数体」）。验证：rc.1 树 **28/28 全过**（修前 22/25、3 FAIL 全部由本修复闭环）；0.2.2-rc.3 老树回归跑无崩溃，其 2 FAIL 为 rc.3→rc.5 真实函数体演化（`RRpcId`→`brandString`、节点保护函数 295→2318 字符），非修复引入；配套正面证据探针 `output/dsh-040-alpha-readiness/rc1-probe/probe.mjs` 三项全 OK。 |
| 0.1.8（形式化验证） | 2026-12-23 | **Verus 83 项验证 + 3,878 项有界穷举，修 2 处真缺陷**。① `normalizeResult` 补齐官方信封形状判定：`{ok:false,error:null\|42}` 等非形状 error 统一升级为 `{code:'plugin/error',message,details:{}}`，形状齐全则保留 code/message 并补 `details`（此前会原样透出致客户端 TypeError）；② `registerSlotsSafe` / `compatRegisterSlotsSafe` 候选推进由 `candidates.indexOf(name)+1` 改为按**下标** `index+1`，修掉候选名重复时的无限递归栈溢出；③ 新增 `proofs/*.rs`（4 文件 83 verified）与 `tests/formal-exhaustive.mjs`（11 组 3,878 项，含宿主/客户端双实现对拍与负向对照），`vendor-local.mjs --vendor` 同步 9 个生成副本；④ 报告见 `docs/formal-verification.md`；2026-12-23 审核补强 `writeReport` 合并语义模型（同 owner 覆盖 / 空 incoming 保留）并修订，随后执行 `--deploy`（57/57），运行副本校验 9/9 in sync、`verify` 32/32（Electron 运行时）、运行副本 preflight FAIL 0/WATCH 5/40；需重启 DSH Desktop 生效。 |
| 0.1.8 | 2026-12-08 | **探针适配 0.2.3-alpha 文本漂移 + 受保护清单补登迁移模块**。① `lib/local.cjs` SURFACES 四探针修正：rpc-channel 探针补 `owner.get("webServer")`（alpha 树注册入口变了，两形都探）；tools 探针 `assertSupportedJsonSchema` 接受 `schema` 或 `output.schema` 两形；session-write 的 `assertSystemHeadRewrite` 探针加 `assertSystemSectionMetadata`（alpha 改名，函数体等价）；eventAt 探针加注弃用说明并挂 `alt` 备选包（`dsh-session-data/lib/index.js`）。② `lib/preflight-core.mjs` 的 `probe()` 支持 `entry.alt` 备选包：首选包存在但未命中才试备选，全缺记 missing。③ `tools/alpha-check.mjs` FUNCS 加 alphaName 映射。④ `plugins.json`：dsh-token-budget extra 补登 eventAt→readEvents 迁移涉及的 6 个模块（session-read/history/new-context/handover-digest/history-index/boundary），否则运行副本会静默停在旧代码。⑤ 验证：`--kernel-root` alpha 树 preflight **FAIL 0/WATCH 5/40**、默认桌包 **FAIL 0/WATCH 4/39**，四探针全部命中。 |
| 0.1.7 | 2026-11-13 | **真机升级内核 0.2.2-rc.1 → 0.2.2-rc.3（含灰度高危点处置）**。① 升级方式：官方 updater 清单 `feeds/win-x64/nightly.yml`（必须带 UA；`latest*.yml` 一律 404）实测 `version: 0.2.2-rc.3`、`stagingPercentage: 30`（灰度 30% → 应用内「检查更新」可能不推），安装包 285.7 MB 按清单 sha512 逐字校验后手工安装；② 动手前备份整个应用目录 1,071 MB + DSH_HOME 配置 + profile 五件套；③ 升级后实测：版本 `0.2.2-rc.3`、preflight **FAIL 0 / WATCH 5 / 38 项**、`plugin_manager` 234 row 中 8 个插件全部 active（无「未运行」）、`free_search_test` bing/exa/tavily 通过、`mnemon_status` 15/15 healthy、`dsh_xsession_search` 官方 tier 可读 922 旧会话、notes 读写落在 `<DSH_HOME>\notes`；④ 基线刷新为 rc.3（旧 rc.1 基线见 git 历史）；⑤ 顺带暴露并修复 dsh-dream 版本漂移（其仓 `6963929`）。|
| 0.1.6 | 2026-11-13 | **新增 `tools/peer-gate.mjs`（peer 闸门自查）+ 0.2.2-rc.3 预研入档**。① 工具：拿内核版本号判 profile 里每个 `dsh-*` 包是否会被宿主**静默跳过**（peer 不覆盖 → bundle 整包跳过、插件页标 incompatible），只比较 `@deepseek-ai/dsh*` 与 `dsh.engines.dsh`——首版把 `@deepseek-ai/cordis`（4.x）、`schemastery`（3.x）也拿去比内核版本，造出 20 个假 REJECT，已修正并在文件头记录该坑；支持 `--runtime/--dir/--json`，退出码 0/1/2。正负对照：rc.3 → 26 包 0 拒；0.2.0-rc.1 → 正确拒 3 个。② §3b 新增 rc.3 预研结论：preflight FAIL 0/WATCH 5/40、alpha-check 25/26（唯一 FAIL 经人工比对判定为**等价重构**）、changelog CHANGED 2/需动作 0、peer-gate 0 拒；真风险收敛到运行时行为。③ `plugins.json` 补登 dsh-dream（受保护清单），提交前 verify 32/32。 |
| 0.1.5（仅文档） | 2026-11-06 | **内核 0.2.2-rc.1 升级自检**（无代码变更）：§3b 新增实测结论——preflight FAIL 0/40、alpha-check 26/26、verify 30/30、client-bundle 10/10、peer-gate 12 包 0 拒；发布说明点名的 7 条插件迁移项逐条核对全部「0 命中 / 无需迁移」；`dsh-client-connection/lib` 逐字未变（rpc-fix 靶面稳定）；新事件类型 3 个无影响；唯一未验证 WSL 侧 node≥24.9；基线刷新为 0.2.2-rc.1；头部「目标内核」刷新；补 §3c 标题。 |
| 0.1.5 | 2026-10-15 | **内核 0.2.1-alpha.4 预研适配**：① 新增 `resolveClientEntry()` —— 按 `exports["./client"]` **条件映射**解析内核客户端入口（alpha 把 `lib/client.js` 拆成 `client.node.js`/`client.browser.js`），preflight/alpha-check 不再写死文件名（修前假 FAIL 2 + 假 WATCH 1，修后 FAIL 0 / alpha-check 26/26）；② 修 preflight **默认路径假阳性**（`app.asar#dsh` 布局下用 `resources` 重拼 jsRoot → 31 项全红），改为直接用布局感知的 `jsRoot`；③ `fetch-kernel.ps1`：第三方 junction 源改 `kernel-mirror` 优先、受限会话 junction 失败自动**退化复制**、新增 `-CacheDir`、新增**依赖闭包 BFS 补齐**；④ alpha-check 的缺依赖判定补 `Cannot find module` 方言；⑤ 新增回归 `tests/client-entry.test.mjs`（16 项）；⑥ 文档新增 §6（工作区低完整性标签丢失的机制/诊断/修复）；基线刷新为在跑内核 0.2.0-rc.2（24 项取证全 true）。验证：preflight FAIL 0/40、alpha-check 26/26、verify 30/30、fallback 31/31、inject-effect 9/9、client-entry 16/16、vendor --check 7/7。 |
| 0.1.4 | 2026-09-26 | 插件页简介按行呈现：新增 `locale/en+zh.json`（`meta.title`/`meta.description`），经 exports `./locale/*.json` 供内核 `readPluginMeta` 读取；版本同步 package.json / PLUGIN_VERSION / README。 |

## 许可

本项目采用 **MITNC-1.1（MIT + No Capture License）**，详见 `LICENSE`；属 source-available 自定义许可（非 OSI 认证开源许可），GitHub 显示为 Other，`package.json` 按 npm 规范标 `SEE LICENSE IN LICENSE`。

