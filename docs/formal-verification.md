# 形式化验证报告：dsh-compat 兼容保险层（2026-12-23，0.1.8）

- 对象：`lib/local.cjs`（单一事实源）、`lib/client-helpers.js` / `lib/client.js`（客户端半段与内联副本）、`proofs/*.rs`、`tests/formal-exhaustive.mjs`
- 工具：Verus `0.2026.12.20.7c69201`（toolchain `1.100.1-x86_64-pc-windows-msvc`，单文件验证）；Node `22.23.4` 有界穷举
- 结论：**Verus 4 个文件 86 项验证 0 错**（整数/状态机抽象，无限域归纳定理）；**有界穷举 3,890 项不变量检查全过**（直接调用真实 JS 导出函数，含宿主/客户端双实现对拍）；**验证驱动发现并修复 2 处真实缺陷**（§4），负向对照旧实现 8 项失败、修复后 0 失败。

## 1. 分工：哪部分"证明"、哪部分"检"

| 层次 | 手段 | 覆盖 | 强度 |
|---|---|---|---|
| 信封规范化、降级选档、赢家状态机、槽位推进、报告归属、契约谓词、栅栏 | Verus 归纳证明（`proofs/*.rs`） | 任意整数/布尔/序列输入（无限域） | 定理成立（模型语义） |
| 实际 JS 实现（含 vendored 客户端副本） | 有界穷举（`tests/formal-exhaustive.mjs`） | 11 组系统枚举的组合域，直接调用真实导出函数与路由 handler | 该域内无反例，与实现绑定 |
| 宿主 cordis 装配、真内核 asar 取证、进程崩溃/落盘原子性、浏览器真实槽位时序 | 未证明，**待真机核实** | `tools/verify.mjs` 的 cordis 冒烟需要 Electron asar 感知的 fs 读取 | 见 §5 局限 |

"无限域证明"与"实现绑定"是两件事：Verus 证的是与 JS 逐行同构的整数/状态机模型（每份 proof 注释标明镜像的 JS 函数与分支顺序）；JS 实现由有界穷举对拍。两者合起来才构成可信链。

## 2. Verus 定理清单（86 verified, 0 errors）

### `proofs/envelope.rs`（8）— `normalizeResult` 官方信封
- `normalized_always_valid_envelope`：任意输入的输出恒为合法信封（无前提）
- `shaped_passthrough` / `failure_never_becomes_ok`：合法信封原样通过；`ok:false` 绝不被吞成成功
- `unshaped_error_upgraded` / `undefined_error_message` / `other_error_stringified` / `missing_details_preserved_code`：各类非形状 error 的补齐/升级与 code/message 保留
- `normalize_idempotent`：往返幂等

### `proofs/fallback.rs`（17）— 选档优先级与单调性
- `tier_range` / `http_tier_eq_rpc_tier` / `none_iff_no_capability`：档位值域、`ensureRpcChannel` 与 `ensureHttpBridge` 同优先级、none ⟺ 无任何注册成功
- `fetch_always_primary` / `rpc_before_self_route` / `self_route_last`：三级顺序 `fetch.register → rpc.handle → webServer.register → none`
- `none_has_no_transports` / `dual_mount_when_both_available` / `success_has_transport`：双开冗余与"有档位必有可达路径"
- `no_regression_to_none` / `primary_tier_sticky` / `tier_monotone_in_caps`：能力扩张不退化、主档粘滞、档位单调不增（1 最优）
- `context_tier_range` / `context_primary` / `context_section_fallback` / `no_service_skips` / `both_fail_skips`：`contextSafe` 三级降级与 fail-closed

### `proofs/state.rs`（32）— 有限状态机
A. `clientBridge` 赢家记忆（9）：`order_len_and_range` / `order_no_duplicates`（排列不变量）、`winner_first`（赢家置顶）、`step_first_success_wins` / `step_all_fail_keeps_winner` / `step_winner_bounded` / `run_winner_bounded`（任意有限轮有界）、`notify_count_bounded`（`onTier` 每轮至多一次）、`run_winner_stays_first`
B. `registerSlotsSafe` 按**下标**推进（6）：`next_index_strictly_increases` / `index_advances_exactly` / `exhaustion_stops` / `disposed_absorbing` / `bound_absorbing` / `failures_bounded` —— 即使候选名全部重复也在 `len` 步内终止（修复前 `indexOf(name)` 会无限递归）
C. `writeReport` 归属与覆盖（11）：`owner_from_record_first` / `fallback_to_flusher` / `unknown_bucket` / `no_cross_attribution` / `attribution_length_preserved` / `record_reaches_owner` / `batch_no_cross_attribution` / `incoming_replaces_bucket`（同 owner 非空 incoming 覆盖旧 bucket，last-write-wins）/ `empty_incoming_keeps_bucket`（空 incoming 保留 previous.records）/ `filter_attr_owner_pure` / `merged_bucket_owner_pure`
（Verus 输出 32 verified；上述为 26 个显式 `proof fn`，其余为递归函数终止性/自动验证项。）

### `proofs/contract.rs`（29）— fail-closed 契约谓词
- `assertUserMessageShape` 五条件（6）：`shape_ok_iff_all_five` / `shape_fail_has_error` / `shape_requires_id|role|content|source`
- `specToJsonSchema` / `validateArgs`（9）：`norm_type_idempotent` / `non_object_single_violation` / `required_count_bounded` / `valid_args_no_violations`（无假阳性）/ `missing_required_detected` / `type_mismatch_detected` / `enum_mismatch_detected`（无漏报）+ 2 个下界归纳引理
- `resolveClientEntry` 条件优先级（5）：`condition_order_stable` / `first_existing_returns_existing` / `first_existing_is_first` / `first_existing_none_when_all_missing` / `first_existing_bounded`
- `webserver/authorize` 栅栏（4）：`deny_blocks_dispatch` / `no_deny_preserves` / `deny_status_preserved` / `gate_independent_of_downstream`

## 3. 有界穷举（3,890 项，0 失败）

| 组 | 项数 | 覆盖与对拍方式 |
|---|---|---|
| G1 `normalizeResult` | 75 | 25 种输入 × 合法信封/幂等/保真/升级判定 |
| G2 `ensureRpcChannel` | 512 | 能力 2³ × 首轮注册成功/失败 2³ × 重复调用幂等 × dispose |
| G3 `rpcFetchRoute` | 91 | HTTP 方法 × 请求体 × 6 种 handler 结果 × 坏 JSON，核对官方信封 |
| G4 `ensureHttpBridge` + `selfExactRoute` | 1,056 | 能力 2³ × authorize deny × guard × method × call 结果，验证 deny 时 `dispatch.call` 零调用 |
| G5 `contextSafe` | 36 | 服务/context/section 全组合，核对调用序列 |
| G6 `defineToolSafe` / `specToJsonSchema` / `validateArgs` | 250 | 7 种类型 × required × enum × 参数值，与独立 oracle 对拍 violations 数 |
| G7 `assertUserMessageShape` | 25 | 五字段各合法/非法取值 + 非对象输入 |
| G8 `clientBridge` | 1,280 | 两轮成功掩码 2³×2³ × style × base，核对赢家置顶、`onTier` 次数、与客户端副本双实现等价 |
| G9 `registerSlotsSafe` | 432 | 4 组候选（含重复名）× 3 种 inject 时机 × 3 种 register 结果 × dispose，双实现等价 |
| G10 `writeReport` | 34 | 多插件 records 归属（不串到 flush 者名下）、未触及插件保留、同 owner 后写覆盖、空 incoming 保留旧 records、坏 JSON 重建 |
| G11 `resolveClientEntry` | 99 | 条件映射 7 形 × 文件集 4 形 × 有无 exports，纯内存 fsImpl 穷举 |

**隔离**：G10 把 `os.tmpdir` 重定向到本脚本自建临时目录，绝不触碰真实 `%TEMP%\dsh-compat-report.json`；G11 用内存 fsImpl；定时器全部走可控 fake timers；`tests/formal-exhaustive.mjs` 支持 `COMPAT_FORMAL_LOCAL` 指向旧版 `local.cjs` 做负向对照。

## 4. 验证驱动的 2 处真实修复

| # | 由谁发现 | 缺陷 | 修复 |
|---|---|---|---|
| 1 | G1 `official-envelope` 与 `proofs/envelope.rs` 对拍 | `normalizeResult` 只把 `undefined`/字符串 `error` 升级成对象；`{ok:false, error:null\|42}` 原样透出，客户端 `parseConnectionResponse` 会直接 TypeError（违反"输出恒为官方信封"） | 按 `error:{code:string,message:string,details:object}` 形状统一判定：形状齐全则保留 code/message 并补 `details:{}`；否则升级为 `plugin/error`，保留可读 message（`undefined` → `unknown error`） |
| 2 | G9 `dual-impl-equiv` 与 `proofs/state.rs` 对拍 | `registerSlotsSafe` / `compatRegisterSlotsSafe` 用 `candidates.indexOf(name)+1` 推进；候选名重复（`['a','a','b']`）且 register 失败时永远命中第一个 `'a'`，**无限递归栈溢出**；超时回落同名备选也原地打转 | 改为按**下标**推进：`attempt(name, index)` 失败时取 `candidates[index+1]`，超时回落显式 `attempt(candidates[1], 1)`；两套实现同步修复并经 `tools/vendor-local.mjs --vendor` 同步 9 个生成副本 |

**负向对照**：用 `COMPAT_FORMAL_LOCAL` 指向 `HEAD` 旧版 `lib/local.cjs` 跑同一穷举 → **8 项失败**（G1 4 项 + G9 重复名无限重试 4 项）；修复后 3,878/3,878 全过。

## 5. 局限（如实标注）

1. **证明/穷举对象**是 `lib/local.cjs` 与 `lib/client-helpers.js` 的纯判断、状态机与路由构造，不是 DSH 内核、`session.append` 落盘、cordis 装配、浏览器真实槽位时序，也不是 `preflight-core.mjs` 的文件系统取证。
2. **Verus 模型**用整数/布尔/序列抽象字符串与 JS 对象形状，证明的是分支顺序与不变量（无限域），不等于 JS 逐位语义等价；JS 实现由有界穷举在有限组合域内覆盖。
3. **有界穷举是有界的**：G2 能力 2³、G4 2³×2³、G8 两轮序列、G9 候选 ≤3、G11 模板 ≤7；未覆盖任意规模会话/任意长度并发调用序列。
4. **既有环境限制**：`tools/verify.mjs` 与 `tests/inject-effect.test.mjs` 的 cordis 冒烟在普通 Node 下报 `kernel found for cordis smoke — no DSH Desktop resources`（本机内核在 `resources/app.asar` 内，需 Electron asar 感知 fs 才能读）；换用 `ELECTRON_RUN_AS_NODE=1 "<dsh-desktop>/DeepSeek Harness.exe" tools/verify.mjs` 可跑通（**32/32 ok, 0 failed**，含 5 个插件 cordis 冒烟）。`vendor-local.mjs --deploy` 已于 2026-12-23 执行（57/57 ok），`--check` 9/9、运行副本 in sync；从运行副本跑 `bin/preflight.mjs` 得 **FAIL 0 / WATCH 5 / 40 项**。DSH 进程部署时在运行，**需重启 DSH Desktop 后新代码才生效**。
5. **未形式化**：`preflight-core.mjs` 探针正则与内核基线对账、`readNodeJson` 的流/大小上限、`loadDshTools` 的动态 import、`makeRpcId` 的随机性、`specToJsonSchema` 对嵌套 `items` 的 JSON Schema 语义（当前按 property-map 解释，属既有设计口径）。
6. **tier3 的 `transports`** 是客户端可达路径声明（自建前缀路由同时声明 `rpc:<channel>` 与 `fetch:/api/<name>`），并非真的调用了 `rpc.handle`；实际注册以 `channels` / `routes` 为准，穷举 G2 分别钉住两者。`proofs/fallback.rs` 的 `has_fetch_transport` / `has_rpc_transport` 公式只刻画 `ensureRpcChannel` 的 transports 口径；`ensureHttpBridge` 的 tier3 只声明 `http:<path>`，与 `http_tier` 同优先级但不共用该公式。
7. **`validateArgs` 模型**把 number / integer 合并为同一值类型 token（vtype=2），未区分 `Number.isInteger` 子类型；精确判定由 G6 用真实 JS 与独立 oracle 对拍覆盖。
8. **`writeReport` 模型**的 `merged_bucket` 只对单个 owner 的 bucket 建模（非空 incoming 覆盖 / 空则保留 previous.records）；`plugins` 中其他 owner 的 bucket 保持不动由 G10 `untouched-plugin-preserved` 与 `no-cross-plugin-version` / `no-cross-plugin-caps` 覆盖。

## 6. 复跑

```bash
cd <workspace>/dsh-compat
"verus" proofs/envelope.rs   # expect: 8 verified, 0 errors
"verus" proofs/fallback.rs   # expect: 17 verified, 0 errors
"verus" proofs/state.rs      # expect: 32 verified, 0 errors
"verus" proofs/contract.rs   # expect: 29 verified, 0 errors
node tests/formal-exhaustive.mjs                # expect: 3890/3890 invariant checks ok, 0 failed
node tests/fallback.test.mjs                    # expect: 31/31 ok, 0 failed
node tests/client-entry.test.mjs                # expect: 16/16 ok, 0 failed
node tools/vendor-local.mjs --check             # 源码↔vendored 副本（运行副本需 --deploy 才一致）

# 负向对照（把 HEAD 旧实现喂给穷举，预期 8 failed）
git show HEAD:lib/local.cjs > .formal-negative-local.cjs
COMPAT_FORMAL_LOCAL="$(pwd)/.formal-negative-local.cjs" node tests/formal-exhaustive.mjs
node -e "require('node:fs').unlinkSync('.formal-negative-local.cjs')"
```
