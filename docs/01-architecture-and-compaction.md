# 01 · 架构总览与压缩核心

> 本册解释 ACC 本地分支从“会话事件日志”到“模型可见 surface”再到“一次压缩写入”的完整链路，以及它与 DSH 宿主内置压缩的分工。
> 核心源码：`src/index.ts`、`src/rebuild.ts`、`src/projection.ts`、`src/blocks.ts`、`src/plan.ts`、`src/measure.ts`、`src/runtime.ts`、`src/surface-writes.ts`、`src/hint.ts`、`src/stats.ts`、`src/summary.ts`。
> 导航：[返回文档索引](./README.md) · [配置与分档](./02-configuration-and-tiers.md) · [工具与提示护栏](./05-tools-prompt-and-guards.md)

---

## 1. 定位：与 DSH 内置压缩的分工

DSH 默认提供两个原生机制：
- **`compaction-basic`（压力/自动压缩）**：按窗口压力对连续已答区间做模型摘要替换；
- **`dsh-command-compact`（`/compact` 手动命令）**：用户手动触发原生压缩。

ACC 是它们的**替代接管者**，而不是叠加在它们之上的第三套同时运行的压缩器：

1. **接管前提 `isAccEligible`（`src/index.ts:79-85`）**：某个 agent 会话必须同时满足三个条件，ACC 才会注入工具、系统提示与压缩逻辑：
   - 会话不是子代理（`ownsSession`：`session.header.origin !== 'subagent'`，`src/index.ts:61-63`）；
   - 能找到宿主 `BasicCompactionEngine`（先 `agentPresets.serviceFor(agent, 'compaction')`，回退 `ctx.get('compaction')`，且 `instanceof BasicCompactionEngine`）并且 **`engine.config.auto === false`**（自动压缩已关闭）；
   - **`/compact` 命令未挂载**（`ctx.get('commands')?.find(agent, 'compact') === undefined`）。
2. **设置页的 Preset 接管开关（`src/preset-toggle.ts`）**：把所选 preset 的 `plugins` 中 `@deepseek-ai/dsh-compaction-basic` 的 `config.auto` 设为 `false`、`@deepseek-ai/dsh-command-compact` 的 `disabled` 设为 `true`（保留条目存在以便日后恢复），写入 `cordis.patch.yml` 并热重载。若把 `compaction-basic` **整个条目 `disabled: true`**，虽然 `auto` 不再运行，但 `instanceof BasicCompactionEngine` 找不回来了，`isAccEligible` 会失败，ACC 也不接管。
3. **动态工具可见性 `syncAgentTools`**（`src/index.ts:154-167`）：
   - ACC 管理 **5 个**工具（`context_status`、`compress_context`、`read_archived_tool`、`search_archived_tools`、`read_archived_image`；源码 156 行旧注释写“两个工具”已过时）。
   - 当 `isAccEligible` 为 true 且 `!isDisabled(session)`（fold 未 broken）时，把这些工具注册进该 agent 的局部工具表；否则撤下。`ctx.agents` 启动、`session/event` 中 `agent-preset/selected`、settings 变更、`tool/change` 都会触发同步。

---

## 2. 三层事实存储：日志、投影与内存运行态

理解本架构最重要的是区分三样东西：

| 层 | 内容 | 生命周期与可否恢复 |
|---|---|---|
| **不可变事件日志** | `Session` 的 `snapshotEvents()` 原始事件（user/assistant/tool/system 消息、`plugin:active-compression/compress` 声明记录等） | 持久化到磁盘，ACC **从不修改或删除历史原始事件**；被替换的旧 `tool/result` 仍在日志里（`session.snapshotEvents()` 能读到原文） |
| **宿主 surface + 投影消息** | `session.surface.nodes`（surface 节点序列）与 `session.deriveMessages()`（经 `registerMessageProjection` 应用 ACC 的 rewrite 投影后的模型可见消息列表） | 由日志重放重建；ACC 的折叠写入通过 `session.append` 写入“声明 plugin record + 一批 surface 事件”完成 |
| **易失运行态 `AccRuntime`** | 当轮清单、锚点采样、里程碑游标、强制轮/失败计数/后备状态 | 存于模块级 `WeakMap<Session, AccRuntime>`（`src/runtime.ts:147`），**纯内存、进程重启后不保留**（重启后短号/块视图从 fold 投影重建，失败次数归零） |

### 2.1 Cordis 装配入口（`src/index.ts`）

- 插件名 `name = 'active-compression'`，`inject = ['sessions', 'agents', 'tools', 'tokenMeter', 'sessionProjections', 'systemPrompt']`（必需服务），并通过子注入按需连接 `attachments`（可选图片钳制）、`typert`（Remote 服务）、`llm`（`warmHandoff` 后台请求）、`webServer`（检查点元数据 HTTP 路由）、`configEditor`（`preset-toggle.ts` 可选）。
- 装配顺序要点：
  1. `ctx.sessions.registerMessageProjection(accCompressProjection)`（`src/index.ts:121`）：让 `session.deriveMessages()` 在生成模型消息时执行 ACC 的 rewrite（去掉指定 assistant 的 reasoning/text）。
  2. 可选图像请求钳制（`imageCompression` 初始为 true 时，见 [04 分册](./04-experimental-and-multimodal.md#3-请求图片预算钳制srcimage-clampts)）。
  3. 初始化 `warmHandoff` 管理器（注入 `llm` 与 logger）与 `freshShadow` 观察者。
  4. 注册常驻系统提示 `acc:context-budget`（`ctx.systemPrompt.section`）。
  5. 注册 Typert Remote `AccCompactionRemote`。
  6. 初始化 `toolDeps`（`get config()` 每次调 `readResolved()` 返回热配置）与 ACC 工具定义，挂 `ctx.tools.guard`。
  7. 注册 `llm/stream`（warm 捕获）、`tools/post-execute`（摄取外置）、`agent/pre-step`（预热/提示/强制轮）、`session/event`（锚点采样、warm `turn/end`、fresh shadow、工具同步）、`agent/request-finish`（或 HEAD 的 `request-error`）overflow 监听。
  8. `ctx.inject(['webServer'], ...)` 注册检查点 HTTP 路由。

---

## 3. 块模型与日志折叠状态机（`src/rebuild.ts`）

ACC 用**双轴**描述会话：宿主日志事件的 `seq`（数值，0 起）不变，而模型面向的**短号（`b1`, `b2`, ...）**由 ACC 自己的 `fold` 状态机按 surface 节点位置动态重排。

### 3.1 数据接口

`AccNode`（`src/rebuild.ts:35-57`）是每个非空 surface 位置对应的折叠节点：
- `seq`：当前该节点事件的 seq（替换后变成替换事件的新 seq）；
- `turn` / `step`：所属轮次/步（`tool/result` 取载荷 `turn/step`；replace 继承被替换起点的 `turn/step`；其余取当时 fold 的 `state.turn/step`）；
- `base`：分配的**起始短号数值**（从 1 开始单调递增，**替换也不复用旧短号**，`base = state.next; state.next += node.count`）；
- `count`：占用的连续短号位数（`0` 表示无可压块）；
- `empty`：`content.length === 0` 的空消息标志（`empty` 节点不进 `view.entries` 和 `deriveMessages()`，但留在 `fold.nodes` 里供 `removedSpans` 跨段衔接）；
- `role`：`'system'|'developer'|'user'|'assistant'|'tool'`；
- `stub`：是否为残桩结果（`true` 时 `count` **仍然是 1**）；
- `result`：工具结果的持久恢复信息 `{ turn, step, error: { name, code, reason } | null, meta } | null`（非 tool 为 null）。

`AccFoldState`（`src/rebuild.ts:60-73`）：`{ next, nodes, turn, step, expect, broken }`，由注册名为 `'activeCompression'` 的 projection 维护（`stateVersion: 2`，zod 严格 schema）。

### 3.2 各类事件的 `count` 分配

| 事件类型 | `count` | `empty` | 进入 `view.entries` 后的 `blocks` |
|---|---|---|---|
| `assistant/message` | `content.length === 0 ? 0 : 2` | `content.length === 0` | 非空时合并所有 `reasoning` 为 1 个块（号 `base`）、所有 `text` 为 1 个块（号 **`base+1`**，即使没有 reasoning 也是 `base+1`）；`tool-call`/`image` 不产块 |
| `tool/result` | `1`（残桩也恒为 1） | `false` | 1 个 `tool` 块（号 `base`），`tokens` 记为 `结果消息价 + 配对调用块价`（仅用于展示/计块权重） |
| `user/message`（普通用户输入等） | `source.kind` 在 `NON_BLOCK_USER_SOURCES` 中则为 `0`，否则 `1` | `false` | `count=1` 时有 1 个 `user` 块；`count=0` 时 `blocks=[]` |
| `user/message`（`source.kind` 属于下表 3 种） | **`0`** | `false` | **`[]`**（永不进 `candidates`） |
| `system/message` / `developer/message` | **`0`** | `content.length === 0` | **`[]`**（进 `view.entries` 可计 `entry.tokens`，但不进 `blocks`） |

**`NON_BLOCK_USER_SOURCES` 恰好 3 种**（`src/rebuild.ts:97`）：
- `'acc-summary'`（ACC 压缩摘要）
- `'acc-hint'`（ACC pre-step 注入的提示/状态面板——注意它们也落盘在 surface 上，`count=0` 只是不占短号，不代表不占上下文 token！）
- `'compact-checkpoint'`（宿主原生压缩检查点）

### 3.3 声明—批次完整性：`expect` 与 `broken`

ACC 写入压缩时不是只替换一段，而是产生**一组强耦合的表面变更**：1 个摘要替换/追加、N 个空占位段替换、M 个工具残桩替换，外加 plugin record 里的 `rewrites` 列表。为了防止并发/中断导致“声明写了但结果只改了一半”，ACC 设计了一个严格的紧邻批次检查器：

1. **声明事件**：`pluginRecordOf(event)`（必须是 `ignorable: true` 且 `plugin:` 前缀类型）的 `type === ACC_COMPRESS_RECORD_TYPE`（`'plugin:active-compression/compress'`）。
   - 若 `state.broken` 已为 true：忽略后续声明，保持 broken。
   - 若 `state.expect > 0`（上一批还没写完又来了新声明）或 `accCompressDataSchema.safeParse` 校验失败：立即置 `{ broken: true, expect: 0 }`。
   - 通过则置 **`expect = 1 + data.voidedRanges.length + data.stubbedResults.length`**（注意：**`rewrites` 不计入 `expect`**，因为 rewrite 不产 surface 事件，只由消息投影改内容）。
2. **紧随其后的每个事件**（在检查是否为 surface 事件**之前**）：
   - 定义 `summary` = `user/message` 且 `source.kind === 'acc-summary'`；`voided` = `developer/message` 且 `source.kind === 'acc-void'`；`stub` = `!broken && expect > 0 && event.type === 'tool/result'`。
   - 若 `expect > 0`：当前事件**必须**属于 `summary || voided || stub` 三者之一，才把 `expect` 减 1；**哪怕夹入的是一条非 surface 事件（如元数据 plugin record）也会立刻 `broken: true`**。
   - 若 `expect === 0` 却出现了未声明的 `summary || voided`：`broken: true`。
   - 不属于 surface 事件且未触发上述 broken：只更新 fold 状态，`expect` 不变。
   - `!isSurfaceEvent(event)`（即非带 `surfaceOp` 的 5 类消息事件）：直接返回状态，不生成 `AccNode`。
   - `surfaceOp` 为 `replace` 时按 `[startSeq, endSeq]` 在 `fold.nodes` 中找到对应区间，替换为 **1 个新节点**；`append` 在末尾追加。replace 找不到区间或区间逆序会抛普通 `Error`（在宿主投影执行侧若抛错也会破坏派生）。
3. **`broken` 的后果（`isDisabled`）**：
   - `syncAgentTools` 撤下 5 个 ACC 工具；系统提示 `acc:context-budget` 文本变为 `''`（宿主按 delta 写出停用提示）；`pre-step` 只记一次错误日志（`runtime.reported` 去重）并返回原决策，不再触发 ACC 提示或强制轮；工具 `scopeOf` 抛 `ACC_DEGRADED`。
   - **ACC 不做自动“自愈/回滚”**：原始日志没有被删除，但因为日志里已经存在不满足声明—成员紧邻规则的事件序列，自动撤销会破坏可重放性，所以设计上要求人工检查。

### 3.4 为什么 0.7.1 删小刀后需要 0.7.2 读兼容修复

`accCompressDataSchema` 是 `.strict()` 且 `method` 必须是合法枚举。0.7.1 移除自动小刀时把 `method` 枚举从 `['normal','strong','micro']` 收窄为 `['normal','strong']`，导致含有历史 `method: 'micro'` 压缩声明记录的老会话在 `safeParse` 时失败 → 按上面第 1 步规则直接 `broken: true`，老会话无法继续使用 ACC。0.7.2（`739cea6`）分离了**写入类型** `AccCompressMethod = 'normal'|'strong'` 和**读取类型** `AccStoredCompressMethod = AccCompressMethod | 'micro'`，schema 允许 `micro` 读入，而代码永远只写 `normal` 或 `strong`。
UI 读取到旧 `micro` 行时，挂件和设置页都把它归入“普通”展示（见 [06 分册](./06-client-ui-and-remote.md)）。

---

## 4. 块视图 `AccView`、双区与保护区（`src/blocks.ts`）

`buildView(fold, messages, pricing, params)` 把非空节点 `fold.nodes.filter(n => !n.empty)` 与 `deriveMessages()` 一一对应（长度不一致抛普通 `Error`），生成 `view.entries`。每个 `AccEntry` 带：
- `tokens`：`pricing.message(entry.message)`（**整条消息估价**，包含所有 tool-call 参数、image 占位、text、reasoning，不受 `entry.blocks` 只含 reasoning/text 影响）；
- `summary`：`message.source.kind === 'acc-summary'`；
- `blocks`：该 entry 的 `AccBlock[]`（`{ ref: { seq, part }, number, tokens, age, intent }`）。

### 4.1 四个容易混淆的集合

| 集合 | 精确定义 | 备注 |
|---|---|---|
| `view.blocks` | 所有非空 entry 的 `entry.blocks` 拼起来（**包括冻结区、保护区和残桩**） | `byNumber`（`keep` 号解析）基于它 |
| `view.protectedIndices` | `protectedEntryIndices` 算出的**条目下标集合**（不剔除 `<= zoneEdge` 的冻结区条目） | `protectedBlocks` 是这些条目的 `entry.blocks` 拼接 |
| `view.candidates`（候选块） | 遍历 `view.entries` 下标 `index` 与 `block` 后，同时满足：① `index > view.zoneEdge`（在最后一个摘要之后）；② `!view.protectedIndices.has(index)`；③ `!entry.node.stub`；④ 若 `thinkingMode === 'with-tools'` 且该 assistant 含 `tool-call`，只收 `part !== 'reasoning'` 的块 | `context_status` 清单、`renderManifest`、本地 strong 的 `selectionUniverse`、stale 重验都以它为准 |
| `view.zoneEdge` / `zoneTokens` | `zoneEdge = entries.findLastIndex(e => e.summary)`（最后一个存活摘要的下标，无摘要为 `-1`）；`zoneTokens` = **所有** `entry.summary` 条目的 `entry.tokens` 之和（normal 不清旧摘要时多个摘要累加） | `zoneTokens` 是整条摘要消息估价，不是“摘要后 token” |

**`age`（块年龄）**：从尾部向前扫，先给当前 entry 的块赋当前 `age`，再遇到 `role === 'user' && source.kind === 'user'` 时 `age += 1`。即 `age` 表示“该块之后隔了几个真实用户 turn（当前 turn 为 0）”，清单里显示为 `${age}t`。

### 4.2 保护尾 `protectedEntryIndices` 的精确算法（`src/blocks.ts:258-285`）

保护集由**两段取并集**得到，两个参数项各自独立生效（任一满足即保护）：

**第一段（轮数 + token 预算，`tailTurns` / `tailTokens`）**——从尾部向前遍历，`turns = 0, tokens = 0, turn = NaN`：
- **先加入、先累计、最后判断**：
  1. `indices.add(index)`，`tokens += entry.tokens`；
  2. 若 `entry.node.turn !== turn`，则 `turn = entry.node.turn; turns += 1`（按相邻条目 turn 值变化计轮组）；
  3. 最后判断 `if (turns > params.tailTurns || tokens > params.tailTokens) break`。
- 两个重要后果：
  * 触发超界的那条 entry 是**已经被 `add` 进保护集之后**才 break 的，所以跨阈值条目也受保护；
  * 因为“先加后比”，`tailTurns = 0` 或 `tailTokens = 0` 时**最后一条 entry 仍然被保护**；`tailTurns = N`（N≥1）时，保护的是最后 N 个 turn 组的全部 entry，**外加第 N+1 组 turn 从尾部遇到的第 1 条 entry**。

**第二段（用户消息条数 `tailUserMessages`）**：从尾向前，当 `users < params.tailUserMessages` 时，遇到 `message.role === 'user' && message.source.kind === 'user'`（注意不含 `acc-summary`/`acc-hint`/`acc-void`，只算真实用户消息）就把该 entry 下标加入并 `users += 1`；`tailUserMessages <= 0` 时跳过本段。

两段结果**并集**，且不按 `zoneEdge` 过滤（冻结区条目即使进了 `protectedIndices` 也早已因 `index <= zoneEdge` 不在候选里）。

### 4.3 FIFO 工具配对（`pairToolEntries`，0.9.5 引入）

`pairToolEntries(entries)`（`src/blocks.ts:70-94`）单遍扫描：
- `assistant` 的每个 `tool-call` 块放入 `pendingByCallId.get(block.id)` 队列尾部；
- `tool` 结果按 `message.toolCallId` 取队列并执行 `.shift()`（**FIFO：配给此前最近一个尚未配对的同 id 调用块**）；
- 建立双向表：`resultForCall`（键为具体的 `ToolCallBlock` **对象引用**）与 `callForResultSeq`（键为结果节点的 `node.seq`）。

`planWrites` 完全使用这套映射来决定“调用壳能否整删”和“某个工具结果是不是孤儿”，**不再按 `toolCallId` 字符串建 Map 查表**。这修复了宿主允许跨 turn 复用相同 `callId` 时 Map 覆盖导致“删了 A 的壳、留下 A 的结果成孤儿”的缺陷。

---

## 5. 计量、锚点校准与快照（`src/measure.ts`、`src/runtime.ts`）

### 5.1 本地启发式计价 `pricing` 与真实 provider usage 的区别

本分支 token 估算使用宿主 `@deepseek-ai/dsh-token-meter` 的 `estimateContent` / `estimateMessage` / `estimateToolsTokens`：
- 它是**纯本地字符/结构启发式**（非模型精确分词器，本分支未引入上游 `acc-tokenizer`）。历史源码分析确认其基础换算约为 **4 字符/token** 加块常量，因此中英文混合、SQL、代码、JSON 场景与 provider 实际分词会有偏差。
- `pricing` 带一个模块级 `WeakMap` 按消息对象引用缓存 `estimateMessage(message)`（只有未传自定义 `content` 时走缓存；重写后的消息是新对象引用，会重新估算）。
- **`localTokens(session)`** = `estimateToolsTokens(session.requestHeader())`（当前工具 schema 声明的 token 估价）+ `Σ pricing.message(m)`（`session.deriveMessages()`）。**工具 schema 声明可能占相当可观的固定开销**（例如几十个工具、每个几千字符描述），这是 `tokensBefore/tokensAfter` 与“纯消息字符估算”差异的主要来源之一。

### 5.2 锚点 `anchor` 与 `totalTokens` 校准

- `anchorOf(event, session)`：由带 `usage` 的 `assistant/message` 生成 `{ seq, promptTokens, local, provider, model }`：
  - `promptTokens = usage.inputTokens + (usage.cacheReadTokens ?? 0) + (usage.cacheWriteTokens ?? 0)`（**不含 `outputTokens`**，即 provider 实际看到的输入 prompt 总量）；
  - `local = localTokens(session) - (message.content.length === 0 ? 0 : estimateMessage(message))`（估算不含这条回复本身时的本地 prompt 规模）。
- `src/index.ts:194` 在 `session/event` 收到 `assistant/message` 时直接执行 `runtime.anchor = anchorOf(event, session)`（**若该条 assistant 无 `usage` 字段会把旧 anchor 覆盖为 `null`**）。
- `totalTokens(session, anchor, selection)`（`src/measure.ts:89-98`）：
  - 满足 `anchor !== null && selection !== undefined && anchor.seq < session.seq && anchor.provider === selection.provider && anchor.model === selection.model`（严格同 provider **且**同 model 名、锚点属于当前路由且早于当前日志尾）时：`total = max(0, anchor.promptTokens + (local - anchor.local))`——即**用 provider 实报 prompt 加上锚点之后本地消息增量的估算**；
  - 任一条件不满足（切换了模型/Provider、重启后无锚点、尚无带 usage 的 assistant）→ 回退纯本地 `total = local`。
- `contextWindowOf(session, selection)`：`session.requestContext()` 只在 provider 和 model 都与 `selection` 一致时返回其 `contextWindow`，否则返回 `undefined`（刚切换模型后首请求视窗口为未知，走 `tokenBudget` 的 `fallbackKt` 回退）。`takeSnapshot` 的 `selection` 在 `pre-step` 传 `payload.modelSelection`（本次即将用的模型），在工具执行时 `scopeOf` 传 `currentRoute(session)`（最后一条 assistant 的 provider/model）。

### 5.3 `takeSnapshot` 与 `AccSnapshot`

`takeSnapshot`（`src/runtime.ts:187-213`）依次执行：
1. `fold.broken` → 抛 `ACC_DEGRADED`；
2. 计算 `window = contextWindowOf(...)`、`params = paramsFor(config, window)`、`view = buildView(fold, session.deriveMessages(), pricing, params)`、`total = totalTokens(session, anchor, selection)`；
3. `plan = computeRoundPlan(total, params, { tokens: view.zoneTokens, limitTokens: zoneLimitTokens(window, params) })`；
4. `manifest = renderManifest(view.candidates, pricing, params.manifestRenderBudget)`；
5. `projected = Math.max(0, total - candidateTokens + computeSummaryBudget(candidateTokens, 0, params))`（其中 `candidateTokens = Σ view.candidates.tokens`，这是“假设把全部候选压成摘要”的预览估算，只是面板展示值）。

---

## 6. 档位、里程碑与本轮 `method`（`src/plan.ts`）

详细参数换算见 [02 分册](./02-configuration-and-tiers.md)。核心公式在此：

- `computeTier(total, p)`（严格 `>`）：
  - `total > p.l3` → `'L3'`；
  - `total > p.l2` → `'L2'`；
  - `total > p.l1` → `'L1'`；
  - 否则 `'none'`（等于线值不越线）。
- **保护活跃区上限 `pendingStrong` 与 `computeRoundPlan`**：
  - `limitTokens = zoneLimitTokens(window, p)`：若 `zoneLimitUnit === 'fixed'` 为 `zoneLimitRatio * 1000`；若 `'percent'` 且窗口已知为 `floor(window * zoneLimitRatio / 100)`；窗口未知且 percent 时为 `0`（表示不设限）。
  - `pendingStrong = limitTokens > 0 && zone.tokens > limitTokens`（严格大于；这里的 `zone.tokens` 是**存活摘要本身占用的总 token** `view.zoneTokens`）。含义：即使总上下文还没大到触发强压，但“旧摘要区本身”已经膨胀到超过设定上限，需要强压缩重置摘要区（`zoneLimitRatio` 默认 percent 35%，本机 profile 设为 15%）。
  - `strong = total > p.l3 || (pendingStrong && total > p.l1)`：在 L1 以上若 `pendingStrong` 为真也会提前进入 `method: 'strong'`。
  - `plan = { tier: computeTier(...), method: strong ? 'strong' : 'normal', pendingStrong }`。
  - 注意：若 `tier === 'none'`，`plan.method` 一定是 `'normal'`（因为 `strong` 要求 `total > l1`）。
- **里程碑 `milestoneFor(total, p)`**：
  - `total <= p.l2 || p.milestoneSteps <= 0 || p.l3 <= p.l2` → `0`；
  - `total > p.l3` → `p.milestoneSteps`；
  - 否则把开区间 `(l2, l3)` 分成 **`milestoneSteps + 1` 等份**，返回已跨过的内部子线序号：`min(steps, floor((total - l2) * (steps + 1) / (l3 - l2)))`。例如 `milestoneSteps = 2` 时，内部子线位于 `l2 + 1/3·(l3-l2)` 和 `l2 + 2/3·(l3-l2)`——**刚越过 L2 入口不立刻提醒**。

### `normal` 与 `strong` 的选集（本分支与上游最大的区别之一）

```ts
const method = forced ? 'strong' : snapshot.plan.method
const selectionUniverse = method === 'strong' ? view.candidates : manifest.blocks
const compressed = selectionUniverse.filter(block => !keptNumbers.has(block.number))
```

| 方式 | `selectionUniverse`（`keep` 之前要压的候选集合） | 加上 `planWrites` 额外并入 | 是否受 `manifestRenderBudget` 限制 | `manifest.consumed` / 清单要求 |
|---|---|---|---|---|
| **`normal`** | 当轮固定下来的 `runtime.manifest.blocks`（清单页里的块） | 无（不清旧摘要冻结区） | **是**（只有列入当轮 `manifest.blocks` 的块会被压，未进清单的候选本轮不动） | 必须有未消费清单；且提交前通过 `ACC_MANIFEST_STALE` 重验 |
| **`strong`**（非 forced，`method='strong'`） | **当前快照 `view.candidates` 的全部候选块**（不限于清单页） | `planWrites` 把 `view.entries.slice(0, zoneEdge+1)` 冻结区内所有块的 `blockId` 并入 `targets`，旧摘要 `removed` | **否**（0.9.4 起有意突破清单页大小） | 仍需 `runtime.manifest` 非空且未 `consumed`（forced 下由 `decideNotices` 自动 `freshManifest` 预置；非 forced strong 若清单未生成仍需先 `context_status`）；**不**校验 `manifest.blocks` 的 stale |
| **`forced`**（强制轮） | 同 `strong`（`forced ? 'strong' : ...`） | 同 `strong` | **否** | 强制轮提示已预置清单，工具 guard 只允许 `compress_context` |

> **重要文档/文案不一致提醒（阅读源码注释须知）**：
> `src/tools.ts:30` `STATUS_DESCRIPTION` 英文工具描述和系统提示里仍写着 `"Blocks cut by the manifest budget are exempt this round and re-listed next round."` / “清单外本轮豁免”。
> 这句话**只对 `normal` 成立**；自 0.9.4（`0599c38`）起，**本地 `strong`/forced 不豁免当轮清单未列出的候选块**（因为 `selectionUniverse = view.candidates`）。模型在 strong 模式下若把重要块没放进 `keep` 也可能被折叠，因此 strong 时务必显式 `keep` 必须逐字保留的块。
> 上游作者之所以坚持 strong 只压 `manifest.blocks` 正是为了兑现这句豁免承诺；本分支在 `dd251877` 长会话中实测发现只压一页导致强压只能降 22~24%（几分钟后又涨回去），于是有意在 0.9.4 改为 strong 压全候选（详见 [07 分册](./07-upstream-relation-and-history.md)）。

---

## 7. `context_status` 与 `renderManifest` 清单生成

### 7.1 `renderManifest`（`src/blocks.ts:304-322`）如何挑选清单块

- 把全部 `view.candidates` 按 **`tokens` 从大到小排序，同 token 按 `number` 升序**（`right.tokens - left.tokens || left.number - right.number`）。
- 逐块生成一行：`b${number} | ${tokens} | ${age}t | ${intent}`（`intent` 截到 100 码点；工具块 `intent` 优先取参数 JSON 中非空 `description` → `${toolName}: ${description}`，否则 `${toolName}: ${arguments}`；用户/assistant 文本块取消息文本前 100 字；`clip` 会把空白折叠）。
- **预算截断细节**：单行成本 `cost = pricing.text(line)`；若 `lines.length > 0 && used + cost > budget`（且 `manifestRenderBudget >= 0`）则 `exempt += 1; continue`（**跳过这一行继续尝试后面更小的行，不是 `break`**）。而**第一条候选无论多大都无条件纳入**（`lines.length > 0` 才检查预算）。
- `exempt` 计数**不在 `renderStatus` 文本里显示**；`freshManifest(snapshot)` 把清单 `numbers` 映射回 `snapshot.view.candidates` 中的块对象，得到 **`manifest.blocks`（按 surface 出现顺序排列，而非按 token 大小顺序）**，存入 `runtime.manifest = { blocks, consumed: false }`。

### 7.2 `context_status` 返回内容

- 低于激活线且非 forced（`snapshot.plan.tier === 'none' && !runtime.forced`）：抛 `ACC_CONTEXT_TOO_SMALL`（提示当前未达激活线，无需压缩）。
- 每次成功调用 `context_status` 会刷新 `runtime.manifest = freshManifest(snapshot)`（`consumed: false`）与 `runtime.lastStatusTokens`。
- 返回文本主体为 `renderStatus(statusFields(snapshot), snapshot.params, runtime.forced)`（`statusRow('[context-status]')` + 档位/强压/pendingStrong 指令 + `manifestPreamble` + `manifest.blocks` 逐行 `bN | tokens | age t | intent`）。注意面板里的 `activeTokens` 是 **`Σ view.blocks.tokens`（块 token 之和，不含 hint/调用壳/tool-call 参数文本）**，而 `projected` / `total` 是请求总量口径。
- 在 `src/tools.ts` `runStatus` 中，若启用只读影子还会在其后拼接 `Fresh shadow diagnostic: ...`，若开启 warmHandoff 且有可用草稿还会拼接 `Prepared cached handoff: available (...)`；**`runtime.lastStatusTokens` 只记录主体 `statusText` 的估价，不含这两段附加文本**。

---

## 8. `compressContext` 全流程与校验顺序（`src/runtime.ts:273-506`）

整个 `compressContext` 是**同步函数**（无 `await`），这保证了声明 plugin record 与紧随其后的 `session.append(plan.inputs)` 之间**不会插入其他事件**，严格满足 §3.3 的 `expect` 紧邻规则。但要注意：它们在代码里是**先后两次独立的日志提交调用**（先 `appendPluginRecord` 单独提交 1 条声明事件，再 `session.append` 提交 surface 事件批次），**不是同一个原子事务**；“同步无 `await`”只保证两次调用之间不夹入其它事件，并不意味着第二次调用失败时会自动撤销第一次已提交的声明。

### 8.1 外层前置（`src/tools.ts`）

1. `ctx.tools.guard`（在审批之后执行）：拦截 `compress_context` 并发/嵌套（附 code `ACC_CONCURRENT_COMPRESS`）以及强制轮其它工具（附 code `ACC_FORCED_ROUND`）。注意：guard 返回 `{ reason, info: { code } }` 时，模型看到的工具错误文本是 `Error: <reason>` 这段 `reason` 文本，**不一定原样包含 `ACC_CONCURRENT_COMPRESS` 这个 code 字符串**（`info.code` 是结构化信息）。
2. `runCompress` 再查一次 `concurrentCompressReason`（抛 `AccCompactionError` → `ACC_CONCURRENT_COMPRESS`）。
3. `scopeOf`：无 `exec.agent.session` → 宿主 `ToolContextUnavailableError`；`takeSnapshot` 在 `fold.broken` 抛 `ACC_DEGRADED`。
4. `tier === 'none' && !runtime.forced` → `ACC_CONTEXT_TOO_SMALL`。
5. `usePrepared === true`：`deps.warm?.peek(session, runtime.anchor)` 为 `null` → `ACC_PREPARED_HANDOFF_UNAVAILABLE`；否则摘要正文采用 `prepared.summary`（覆盖 `args.summary`）。

### 8.2 `compressContext` 内部校验与执行顺序（严格按序）

| 步骤 | 检查 / 动作 | 失败错误码 |
|---|---|---|
| 1 | `runtime.manifest === null`（未 `context_status`）→ 报错 | `ACC_NO_MANIFEST` |
| 2 | `runtime.manifest.consumed`（清单已被一次提交消费）→ 报错（**strong/forced 未强制重生成清单时也查**，但 forced 提示每轮会 `freshManifest`） | `ACC_MANIFEST_CONSUMED` |
| 3 | 定 `method = forced ? 'strong' : snapshot.plan.method`。**仅 `method === 'normal'`** 用当前 `view.candidates` 按 `number` 建 map 重验 `manifest.blocks` 每一项：`live` 存在且 `live.ref.seq === block.ref.seq && live.ref.part === block.ref.part`（只要求仍在候选集，不要求仍在 `manifestRenderBudget` 显示页内）；任一不符**整单拒绝，零写入、不消费清单** | **`ACC_MANIFEST_STALE`** |
| 4 | `keep` 校验：`byNumber` 来自 **`view.blocks`（全部活跃块）**；短号正则 `/^b?(\d+)$/`（`"12"` 和 `"b12"` 都接受，`trim` 后匹配）；`block === undefined` 或 `protectedNumbers.has(block.number)` 判 invalid（`keep` 重复项按引用去重）。**注意代码不强制 `keep` 属于 `manifest.blocks`**（保护/激活块外、冻结区的非保护块号也能通过并计入 `keptTokens`，但通常不在 `compressed` 里） | `ACC_INVALID_KEEP` |
| 5 | `keptTokens`（`Σ kept.tokens`）`> params.target`（严格大于） | `ACC_OVER_TARGET` |
| 6 | `modelBody = summary.trim()` 为空 | `ACC_EMPTY_SUMMARY` |
| 7 | 选集 `selectionUniverse = method === 'strong' ? view.candidates : manifest.blocks`，`compressed = selectionUniverse.filter(!keptNumbers.has)`；`compressedTokens = Σ compressed.tokens` | — |
| 8 | `usePrepared`（`preparedHandoff` 存在）：`method !== 'normal'` 或 `compressed` 中存在 `block.ref.seq > preparedHandoff.baseSeq`（草稿生成后新产生的非 keep 块未被覆盖） | `ACC_PREPARED_HANDOFF_UNAVAILABLE` |
| 9 | **摘要预算检查（早于空被压集检查）**：`merged = method === 'strong' ? view.zoneTokens : 0`；`budget = computeSummaryBudget(compressedTokens, merged, params)`；只检查 `modelSummaryTokens = pricing.text(modelBody)`（**不含**后面的宿主账本段！）是否 `> budget` | `ACC_SUMMARY_OVER_BUDGET` |
| 10 | `compressed.length === 0 && merged === 0`（没有新块被压且没有可合并的旧摘要；strong 只要有旧摘要 `merged>0` 就允许“纯重置”） | `ACC_NOTHING_TO_COMPRESS` |
| 11 | 若 `workLedger !== false`：`foldedSeqs` 初值为 `compressed` 各块 `ref.seq`；strong 时额外加入冻结区 `slice(0, zoneEdge+1)` 所有块 `ref.seq` 以及**全日志所有 `tool/result` 的 seq**（从原始事件重新汇总，不转抄旧摘要）。调 `buildWorkLedger` 生成可选 `ledger` | — |
| 12 | 若 `mediaArchive === true`：收集目标条目（非 keep 块命中或 strong 冻结区）里的图像附件引用，写入 `acc_archived_images` 得 `imageLedger`（失败抛错中止） | `ACC_MEDIA_ARCHIVE_FAILED` |
| 13 | 拼中间 `body = [modelBody, ledger ?? '', imageLedger].filter(s => s !== '').join('\n\n')`（顺序：**模型正文 → 工作账本 → 图像索引**） | — |
| 14 | 若 `losslessToolArchive !== false`（传参 `archive`）：`archiveTargetTools` 处理目标 `tool` 条目（文本 UTF-16 长度 `>= 512` 才归档，`ACC_ARCHIVE_MIN_CHARS = 512`）。写入失败抛错中止 | `ACC_ARCHIVE_FAILED` |
| 15 | 调 `planWrites(view, fold, selectionUniverse, compressedIdsSet, method, strong, body, { turn: fold.turn, step: fold.step }, snapshot.total, pricing, toolStubTexts, archiveIdsMap)` 生成写入计划 | 内部普通 `Error`（如 placement 不符）不包成 ACC 码 |
| 16 | 若 `archiveBatch.count > 0`（本次新唯一账本 ID 数 >0）：设置 `data.archivedToolCount`、`archivedRawBytes`，`archivedTombBytes = plan.archiveIndexBytes + survivingStubBytes`（摘要有界归档索引字节 + 仍留在 surface 作残桩的新归档文本字节） | — |
| 17 | 构造 `record`：`{ ...plan.data, decision: { turn: fold.turn, step: fold.step, anchorSeq: runtime.anchor?.seq ?? null }, hints: runtime.hintCount, ...(lastStatusTokens !== null ? { statusTokens: lastStatusTokens } : {}) }`。**无锚点时 `decision.anchorSeq` 显式写 `null`**（统计层据此绝不借用历史旧请求锚点）。 | — |
| 18 | **提交（两次独立日志写入）**：先 `appendPluginRecord(session, ACC_COMPRESS_RECORD_TYPE, record)` 单独提交 1 条非 surface、`ignorable: true` 的声明事件（宿主实现内部走 `session` 记录追加并立即返回 seq），紧接着 **`session.append(plan.inputs)`** 批量提交全部 surface 输入（摘要 + void 占位 + 残桩）。任一抛错包装为 **`ACC_INVARIANT_VIOLATED`**（带 `cause`）；若前者已提交成功而后者抛错，声明事件会留在日志中（见下方说明） | `ACC_INVARIANT_VIOLATED` |

> **提交非单事务、失败不回滚说明**：步骤 11/12/14 的 SQLite 账本写入在步骤 18 会话提交之前，且**不会**随步骤 18 失败回滚（留下的行只是暂时未被引用的 `kept` 行，同会话同内容以后去重复用，不会导致原文丢失）。步骤 18 内部同样是两次独立写入：若 `appendPluginRecord` 已成功而随后的 `session.append(plan.inputs)` 抛错（或部分成员已写入），**已提交的压缩声明 record 不会从日志回滚**，surface 未按完整计划折叠；后续 fold 重放时因声明之后 `expect > 0` 而紧随的成员不齐/夹入其它事件，会按 §3.3 置 **`broken: true`** 自保护停用（与 [05 分册 `ACC_INVARIANT_VIOLATED` 条目](./05-tools-prompt-and-guards.md) 一致；此时 `context_status` 也会因 `takeSnapshot` 检查 `fold.broken` 而抛 `ACC_DEGRADED`）。步骤 18 抛错同样**不会消费清单**（`manifest.consumed = true` 在 `try/catch` 之后的 `src/runtime.ts:471`）。只有发生在步骤 1–17 及 `runCompress` 前置阶段的**业务校验/预提交阶段失败**才保证会话日志与 surface 零写入。反之，只要归档写库失败（步骤 14），本次会话压缩会在提交前**被阻止**（`losslessToolArchive` 开启时不允许“没归档成功就把工具结果删了”）。

### 8.3 `planWrites` 如何决定每个节点的去向（`src/surface-writes.ts`）

#### A. `targets`（真正要被移除/重写的块 id 集合）

- 初始为传入的 `compressed` 的 `blockId`（格式：reasoning → `${seq}#r`，text → `${seq}#t`，user/tool → `${seq}`）。
- `strong` 时额外把 **`view.entries.slice(0, view.zoneEdge + 1)`（下标 `0..zoneEdge` 的所有条目）里 `entry.blocks` 的块**全部加入 `targets`（`zoneEdge === -1` 时为空数组不加）。

#### B. 第一遍：`callersToRemove`（整组移除的调用方）

遍历所有 `assistant` 条目（不额外用 `protectedIndices` 跳整块，靠下面的结果条件自然保护）：
1. `dropReasoning`/`dropText`：其 `reasoning`/`text` 块是否有在 `targets`；`rest = remainingBlocks(...)`（只过滤 reasoning/text，保留所有 `tool-call`、image 等其它块）。
2. 对消息里**每一个 `tool-call` 块**用 `pairing.resultForCall.get(block)` 找它精确配对的结果：
   - `result === undefined`（结果尚未落盘，如同批并发工具还在执行）→ 返回 **false**（0.9.5 保护，不删壳）；
   - `result.node.stub`（旧残桩）→ 标记 `hasStubResult = true`，当且仅当 **结果不在 `protectedSeqs` 且调用方也不在 `protectedSeqs`** 时返回 true；
   - live 结果 → 检查它的所有块 id 是否都在 `targets` 中（全在则 `leaves = true`，若 true 记 `hasLiveTargetedResult = true`）。
3. 只有 **`rest` 全部为 `tool-call`（即没有保留下来的 text/reasoning/image 等块）且 `resultsLeave === true`** 才考虑整组移除（若 `rest` 为空数组（纯 text/reasoning 且全被压的 assistant）也满足 `rest.every` 条件而被整节点删除，避免 rewrite 留空）。
4. **旧残桩组延后**：仅当 `!strong`（normal）且该组是“纯旧残桩”（`hasStubResult && !hasLiveTargetedResult && !dropReasoning && !dropText`）→ 不立即进 `callersToRemove`，而放入 `deferredStubCallerIndices` 等前缀检查。

#### C. 第二遍：逐条分配 `removed` / `stubbed` / `rewrites` 与 `firstPrimaryMutationIndex`

`markPrimaryMutation(index)` 只记录第一次业务变更的下标（`firstPrimaryMutationIndex`，初始 `-1`）：
- **assistant**：
  - 在 `callersToRemove` → `markPrimaryMutation`，caller `seq` 加 `removed`，并用 `resultForCall` 把它配对的所有结果 `node.seq` 也加 `removed`；
  - 否则 `dropped.length > 0` → `markPrimaryMutation`，加入 `rewrites: { seq, dropReasoning, dropText }`（注意：`dropReasoning` 为 true 意味着**该消息所有 reasoning 块**在投影时都会被删掉，而不是只删 target 选中的某一个——因为每个 assistant 的 reasoning 本来就合并为 1 个块，text 同理）；
  - 其它 assistant（`dropped` 为空，例如 strong 冻结区只有 tool-call 的壳且组内有保留结果）不动。
- **tool**：
  - 已 `removed.has(seq)`（随调用方整删了）或 `dropped.length === 0`（未选它压缩，如 normal 的旧残桩、保留结果）→ 跳过；
  - 否则 `markPrimaryMutation`：若 `!pairing.callForResultSeq.has(entry.node.seq)`（无配对调用方的孤儿）→ 加 `removed`；否则加入 `stubbed`（保留消息节点和配对，只把可见文本换成残桩）。**strong 冻结区里调用方被保留的 live 结果也会在这里变成残桩，而不是留空。**
- **其它角色（user / developer / system）**：本段循环开头先定义 **`inFrozen = strong && index <= view.zoneEdge`**（`src/surface-writes.ts:279`；**注意它自带 `strong` 条件，在 `normal` 下恒为 `false`**），并定义 `isHint = entry.message.role !== 'system' && sourceKind === 'acc-hint'`（`acc-hint` `count=0` 故其 `dropped` 恒为空数组）：
  - `dropped.length > 0` → `markPrimaryMutation`；
  - `isHint && dropped.length === 0 && !inFrozen`（在 `normal` 下包含**所有** hint，无论是否在 `zoneEdge` 之前；在 `strong` 下只包含 `zoneEdge` 之后的非冻结 hint）→ 加入 `deferredHintIndices` 延后判定；
  - 其余满足 `dropped.length > 0 || isHint || (inFrozen && entry.blocks.length === 0 && role !== 'system')` → 直接加 `removed`，若 `entry.summary` 记入 `supersedes` 并累加 `supersededTokens += entry.tokens`（在 `strong` 下，`isHint` 且 `inFrozen` 为 true 的冻结区 hint 走这里直接进 `removed`）。
  - 结论：**normal 永不移除旧摘要**（摘要的 `source.kind === 'acc-summary'` 而非 `'acc-hint'`，所以 `isHint` 为 false；其 `count=0` 不在 `targets` 中，且 normal 下 `inFrozen` 为 false，故不会命中任何移除条件，normal 的 `supersedes` 恒空）；**strong 会移除所有旧摘要**（`zoneEdge` 就是最后一个摘要的下标，所有旧摘要都在 `0..zoneEdge` 内，`inFrozen` 为 true，进 `removed` 与 `supersedes`）。`role === 'system'` 永远不会被放入 `removed`。
  - **`acc-hint` 最终清理结论**（结合本节 D 的 `deferredHintIndices` 循环 `src/surface-writes.ts:350-355` 与 `canCleanWithoutBreakingPrefix` 首条 `strong || candidateIndex <= view.zoneEdge`）：**`strong` 清掉全部 `acc-hint`**；**`normal` 也会无条件清掉 `<= zoneEdge` 的冻结区旧 hint**（它们在 normal 下同样进入 `deferredHintIndices`，但因 `candidateIndex <= view.zoneEdge` 使检查直接返回 true 而加入 `removed`），只有位于 `> zoneEdge` 且未通过左前缀检查的 hint 才保留（与 §9.3 一致）。

#### D. `canCleanWithoutBreakingPrefix` 与延后项处理（normal 左前缀保护，0.9.5）

函数返回 true 的条件（任一即可）：
1. `strong` 为 true，或 `candidateIndex <= view.zoneEdge`；
2. `firstPrimaryMutationIndex === -1`（本轮没有任何业务变更）或 `candidateIndex >= firstPrimaryMutationIndex`（候选在首个业务变更处或之后）；
3. 否则（normal 非冻结区、位于首个业务变更之前）：从 `candidateIndex + 1` 扫到 `firstPrimaryMutationIndex - 1`，如果中间每个 entry 都属于“已在 `removed` 中 / `source.kind === 'acc-hint'` / `role === 'tool' && node.stub`”之一（即中间没有保留下来的正常业务消息），返回 true；**一旦夹着任何一个保留的正常业务 entry，返回 false**。

应用顺序：
- 先处理 `deferredStubCallerIndices`（逆序）：通过检查的 caller 连同其配对结果加 `removed`；
- 再处理 `deferredHintIndices`（正序）：通过检查的 hint 加 `removed`。

效果：normal 下若只想压后面的块、不想动前面保留的上下文前缀，夹在保留块前面的**非冻结区（`> zoneEdge`）**旧 hint 和纯残桩壳会**留着不删**（摘要宿主不会跨越保留块前移到它们的位置）；留给下一次 `strong` 一并清理（`<= zoneEdge` 的旧 hint 不受此保护，normal 本次即清，见上节结论）。

#### E. 宿点 `hostSeq`、空占位区间与 `degradedAppend`

- `host = fold.nodes.find(node => removed.has(node.seq))`（`fold.nodes` 顺序 = 当前 surface 顺序），`hostSeq = host?.seq ?? null`；`voided = new Set(removed)` 并去掉 `hostSeq`。
- `removedSpans` 把 `voided` 节点在 `fold.nodes` 上合并成极大连续闭区间 `{ startSeq, endSeq }`：
  - `joinable` 条件：非 `host`、非 `system`、且属于 `voided` **或 `node.empty`**（可顺手把中间/相邻的空节点并入同一替换段，减少碎片）；
  - **只有当一段里至少包含一个 `voided` 节点时才产出 span**（纯相邻 `empty` 节点不会单独产生空占位替换）。
- `hostSeq === null` 时摘要作为**尾部追加**（`surfaceOp: 'append'`），此时 **`degradedAppend = true`**。真实判定条件就是 `removed` 为空（没有任何节点被整节点移除，从而 `hostSeq` 为 `null`）：典型场景是本轮只产生 `rewrites`（只删 assistant reasoning/text）和/或把保留调用壳配对的 `tool/result` 换成残桩（残桩进 `stubbed` 而非 `removed`），不需要整删任何节点。这是合法写入结果，**不是失败**。若 `hostSeq !== null`，摘要用 `replace(hostSeq, hostSeq)` **替换第一个被删节点**（保留在原位置，前置 surface 节点完全不动），`voidedRanges` 各段用空 `developer/message`（`content: []`、`source: { kind: 'acc-void' }`）替换。`role === 'system'` 不会被并入空占位段，因此 system 提示节点永不丢失位置。

#### F. `rewrites` 是怎么落到模型消息上的（重点：没有 `acc-rewrite` 消息）

- `rewrites` **不生成任何 `session.append` surface 事件**，它只是写进 plugin record 的 `data.rewrites` 字段（每条 `{ seq, dropReasoning, dropText }`）。
- 宿主在 `session.deriveMessages()` 时调用 `accCompressProjection`（注册的消息投影）→ `projectAccCompress`：读取当时 surface 上对应 `seq` 的 `assistant` 消息，按 `dropReasoning`/`dropText` 过滤掉所有 `reasoning`/`text` 块（**保留所有 `tool-call` 和 image 块**），返回一个新的 `deepFreeze` 消息（保留原 `role`/`source`/`id`/`toolCallId` 信封，`replayState.blocks` 按掩码对齐），并用 `Map<seq, Message>` 替换派生消息数组中的对应项。
- `inputs` 数组本身的顺序是：**① 摘要 `user/message` → ② 各 `voidedRanges` 的 `developer/message`（空 content，`acc-void`） → ③ 各 `stubbed` 的 `tool/result` 替换**（按 surface 顺序，残桩文本为 `toolStubTexts?.get(seq) ?? STUB_RESULT_TEXT`）。残桩保留原 `turn`/`step`/`error`/`meta`/`toolCallId`/`isError`，只把 `content` 换成单个 text 块。缺省残桩文案：`[Tool result folded into the compression summary. Call the tool again if you need its output.]`；若开启了账本归档且墓碑比原文短，则替换为 `[已归档] #id ...` 墓碑或保留原外置指针文本。

### 8.4 摘要正文、标签与 `Archive IDs` 归档区间索引

#### 完整 `<acc-summary>` 文本拼接（`surface-writes.ts:385-398`）

```text
<acc-summary depth="${depth}" method="${method}" blocks="${compressedBlocks.length}" tokens="${tokens}">
This is an automatically generated checkpoint of earlier history. Continue from the messages after it; do not repeat work it already records.
<fullBody 第一段：modelBody>
<fullBody 第二段（非空时）：workLedger>
<fullBody 第三段（非空时）：imageLedger（## Archived images...）>
<fullBody 第四段（非空时）：archiveIndex（## Folded archive index (host-derived)）>
</acc-summary>
```

- **标签属性含义（非常容易误读，注意区分）**：
  - `depth`：`view.lastSummary` 存在且为 `acc-summary` 时取 `previous.depth + 1`（旧摘要全部替换后 `lastSummary` 来自旧快照 `view`，所以连续强压 `depth` 递增；从未有摘要为 `1`）；
  - `method`：`'normal'` 或 `'strong'`；
  - `blocks`：`compressedBlocks.length`（被移除块数，strong 含冻结区块）；
  - **`tokens` 属性**：`= compressedBlocks` 的 `tokens` 之和（**即本次被折叠块的 token 总量**，**不是**摘要正文的 token 数！）。
- `fullBody` 各非空小节之间用 `\n\n` 连接；标签行、`CHECKPOINT_PREAMBLE`、`fullBody`、结束标签 `</acc-summary>` 之间用 `\n` 连接。
- 摘要消息为 `role: 'user'`、`source = { kind: 'acc-summary', depth, method }`（`forced` 为 true 时额外加 `source.forced = true`）。

#### `Folded archive index`（归档区间索引）生成规则

- 只遍历 **`role === 'tool'` 且被 `removed`（整节点移除）** 的条目（留在 surface 上的残桩自身已显示 `#id`，不重复列）：
  1. 本轮 `archiveIds` Map（含本次新归档、去重复用归档、已外置指针解析出的 `id`）；
  2. 从文本正则补提旧 ID（条目需满足 `node.stub` 或文本以 `[已归档]` 开头或含 `archive #`）：匹配 `\[已归档\]\s+#(\d+)` 与 `archive #(\d+)`，全部 `Set` 去重。
- 格式化为闭区间：`1-7, 9, 15-20`（`formatArchiveIdRanges`，升序去重）。
- 长度上限 `ARCHIVE_INDEX_MAX_CHARS = 6_000`：逐区间项累加，若 `${header}${candidate}` 长度 **`+ 140 > 6000`** 就停止（预留 140 字符给截断说明），末尾追加 `\n[Archive index truncated: <omitted> archived id(s) omitted here; use search_archived_tools to locate them.]` 精确披露遗漏的 ID 个数。
- 为什么它能替代旧残桩：所有归档原文仍在本地 SQLite `blobs` 表（按 `id` 查），`read_archived_tool({ id })` 不依赖 surface 上有没有残桩节点；区间索引给模型一张紧凑的“账本目录页”。

### 8.5 `tokensBefore`、`tokensAfter`、`summaryTokens` 与 `countedAsSuccess`

| 指标 | 精确口径 | 注意事项 |
|---|---|---|
| `tokensBefore` | 传入 `planWrites` 的 `snapshot.total` | 含工具 schema 估价与锚点 provider usage 校准（若有），不一定是本地 `estimateMessage` 简单求和 |
| `summaryTokens`（写入 plugin record `data.summaryTokens`） | `pricing.text(text)`：完整 `<acc-summary>...</acc-summary>` **字符串**作为单个 text 块估算的 token | **含标签 + preamble + 模型正文 + 工作账本 + 图像段 + 归档索引**，不含 user 消息信封开销；`keep` 压缩预算校验只针对 `modelBody`（模型写的正文），不针对这五个部分的总和 |
| `reclaimedTokens`（plan 内部字段） | `Math.round(beforeLiveTokens - afterLiveTokens)`：`beforeLiveTokens = Σ view.entries.tokens`（surface 消息本地价之和）；`afterLiveTokens` 为移除 `removed`、替换 `stubbed` 文本、投影 `rewrites` 后剩余消息逐条 `pricing.message` 之和，再加新摘要整条消息 `pricing.message(summary)` | **纯本地启发式估算的消息级净差**，可能为负（例如短会话只压一点点、摘要信封和账本段反而更长时）；它不计工具 schema 变化（工具 schema 只在同步可见性时变动） |
| `tokensAfter`（写入记录） | `Math.max(0, Math.round(tokensBefore - reclaimedTokens))` | 以 `snapshot.total` 减去本地消息净差得到（保留锚点里那部分未变固定开销），所以不会低于 0，且通常与“压后第一次请求的 provider 实报 prompt”不同（后者受新输入、reasoning、精确分词影响） |
| `data.compressedBlockIds` | 实际被压块（`targets` 命中的 `entry.blocks`，strong 含冻结区）映射为块字符串 id | 是 `plan.compressedBlocks` 的数量与块列表，可能与 `keep` 滤过的 `compressed` 不完全相同（多了 strong 并入的冻结区块） |
| `keepSeqs` | 第 3 参 `selectionUniverse` 中 `blockId` **不在最终 `targets`** 的块的 `ref.seq` 去重集合 | 是 seq 列表，不是短号列表；normal 下基本对应非 keep 的保留清单块，strong 下对应所有非压候选 |

**`countedAsSuccess`（决定本次压缩是否算“有效降压”并解除强制轮）**：
```ts
selectionTokens = Σ selectionUniverse.tokens            // 含 selectionUniverse 里被 keep 的块
grossFoldedTokens = plan.compressedTokens + plan.supersededTokens  // 毛折叠工作量：被压块 token + 被替换旧摘要 token
countedAsSuccess = grossFoldedTokens >= Math.min(params.minCompress, selectionTokens) || afterTier === 'none'
```
- `afterTier = computeTier(plan.data.tokensAfter, params)`；压后已低于 `l1`（`afterTier === 'none'`）时即使只压了一点也算成功。
- 它用的是**毛工作量 `grossFoldedTokens`**，**不是**净消息差 `plan.reclaimedTokens`——因此即使新摘要比较大抵消了净收益，只要折叠掉的旧内容足够多（或压后掉出激活线），`countedAsSuccess` 仍为 true。
- 返回值 JSON 里：`compressed.blocks = plan.compressed.length`（`compressedBlockIds` 长度）、`compressed.tokens = plan.compressedTokens`（注意这里是**块级累加价**，工具块含结果+调用块价，与 `plan.data` 里的净差口径不同）；`projectedTokensAfter = plan.data.tokensAfter`。
- 若 `countedAsSuccess === false` 且**压缩前** `snapshot.plan.tier === 'L2'`，返回 JSON 附带 `warning` 字符串：`compressed <reclaimedTokens 净差> tokens is under minCompress <params.minCompress>...`——这里显示的 token 数又是**净消息差 `reclaimedTokens`**（与成功判定的毛工作量口径不同，属于文案层面的口径混用，读代码时以判定公式为准）。

### 8.6 提交后的运行态更新

**每次成功写入日志（无论 `countedAsSuccess` 是否为 true）**都执行：
- `runtime.manifest.consumed = true`（保留 `manifest.blocks` 数组在内存供查看，但下一次必须重新 `context_status` 或进入 forced 提示刷新才能再压）；
- `runtime.hintCount = 0`、`runtime.lastStatusTokens = null`（记录里写的是清零前的 `hintCount`）。

**仅当 `countedAsSuccess === true`** 才额外执行：
- `compressedThisStep = true`（下一个 pre-step 消费它并清零）、`failures = 0`、`fallback = false`、`overflowed = false`、`forced = false`、`ultimatumShown = false`。

`anchor`、`milestone`、`milestoneTier`、`reported` 永远不在压缩提交里改（注释明确“压缩不重置里程碑，档位变化才清零”）。同时 `warmHandoff` 草稿按规则消费或丢弃（见 [04 分册](./04-experimental-and-multimodal.md#16-context_status-展示与-useprepared-true-提交全链路)）。

---

## 9. 强制轮、提示升级、overflow 与原生兜底状态机

### 9.1 `pre-step` 主循环顺序（`src/index.ts:276-326`，`{ prepend: true }` waterfall）

1. `const decision = await next()` 先执行下游 `pre-step` 中间件拿到本轮决策（`prepend: true` 让 ACC 最先包住下游决策）；若 `decision.kind !== 'enter' || signal.aborted || !isAccEligible` 直接返回原决策。
2. `state.broken` → 记录一次错误日志并原样返回（停用）。
3. **若 `runtime.fallback` 为 true**（已进入原生兜底）：调用 `runNativeFallback`（见下）。若仍然 `fallback` 为 true 则原样返回 `decision`（**本轮不发任何 ACC 提示**）；若原生兜底成功压了上下文使 `fallback` 复位为 false，则重新取快照继续。
4. `snapshot = takeSnapshot(session, state, readResolved(), runtime.anchor, payload.modelSelection)`，然后执行强制轮游标状态机：
   - `cancelForcedBelowActivation`：若 `snapshot.plan.tier === 'none'`，立即 `forced = false, failures = 0, ultimatumShown = false`（降到激活线以下就不强压了）。
   - 若 `runtime.compressedThisStep` 为 true（上一步刚成功有效压缩）→ `compressedThisStep = false, failures = 0, forced = false, ultimatumShown = false`。
   - 否则若 `runtime.forced` 为 true（上一强压步没能有效压缩）→ `failures += 1`；若 **`failures >= ACC_MAX_FORCED_FAILURES`（`3`）** → 置 `forced = false, fallback = true, ultimatumShown = false`，**立即调用 `runNativeFallback`** 并直接 `return decision`（本轮不再发 ACC 提示）。
   - 否则若 `runtime.ultimatumShown` 为 true（上一轮已发过 L3 最后通牒却仍没成功压缩）→ 置 `runtime.forced = true`（**本轮起进入强制轮**；第一次刚切为 forced 的这一步 `failures` 仍为 0）。
5. 调 `decideNotices(snapshot, runtime)` 取得 0/1/2 条提示文本。若为 `[]` 原样返回 `decision`。
6. 把每条文本包成 `{ role: 'user', content: [{ type: 'text', text }], source: { kind: 'acc-hint' } }`，**追加到 `decision.messages` 末尾**（排在宿主 runtime-context 与真实用户输入之后）返回给宿主循环。

### 9.2 `decideNotices` 提示规则（`src/runtime.ts:526-561`）

- `milestoneTier !== tier` 时重置 `milestoneTier = tier; milestone = 0`。
- **`runtime.forced === true`**：`runtime.manifest = freshManifest(snapshot)`（自动固定最新清单，供强制轮直接压缩），返回 **2 条**：
  1. `renderEphemeral`（带 forced 强压指令、不带清单正文，首行 `[compress-hint] tier=... compress=strong ...`）；
  2. `renderStatus`（含 forced 强压指令和**完整清单行**，首行 `[context-status] ...`）。
  两条**都会作为持久 `user/message`（`source.kind = 'acc-hint'`）落到 surface 上**（宿主在 `step` 的 `firstAttempt` 里把 `decision.messages` 中非 `runtime-context` 项全部 `session.append('user/message', ..., { surfaceOp: 'append' })`）。源码里并没有不落盘的 `ephemeral` 消息类型——函数名 `renderEphemeral` 只是“不带清单正文的简短提醒文本”的意思。
- **`total > l3`（L3 最后通牒）**：仅第一次（`!ultimatumShown`）返回 `[renderEphemeral(非forced), renderStatus(非forced)]` **2 条**，置 `ultimatumShown = true` 并预置 `manifest`；后续已在 L3 但还没压缩时返回 `[]`（下一轮 pre-step 的 `ultimatumShown` 分支会把它升级为 `forced`）。本分支末尾把 `milestone = milestoneSteps`。
- **`l2 < total <= l3`（L2 里程碑带内提醒）**：`ultimatumShown = false`；`m = milestoneFor(total, params)`；只有 `m > runtime.milestone`（跨过了新的内部子线）才更新游标并返回 **1 条** `renderMilestone`（含 `milestone=k/steps` 与 `statusPointer`），否则返回 `[]`。
- **L1（`l1 < total <= l2`）**：**从不自动发提示**（返回 `[]`，并重置 `ultimatumShown=false, milestone=0`）。`TIER_INSTRUCTIONS.L1` 只会在模型自己调 `context_status`（L1 时允许）的返回面板里出现，引导模型在边界自愿评估压缩。这与 README 学术概述里“L1 静默自愿”完全一致：静默自愿 = 不唠叨模型，由模型按系统提示自主决定。
- `hintCount` 在 `decideNotices` 里按 `texts.length` 累加（在 pre-step 阶段加；极端情况下若之后 `step` 前 abort 会有计数已加但消息未落盘的小偏差，下次成功压缩清零）。

### 9.3 强压清理提示如何避免提示越积越多

因为 `acc-hint` 落 surface 且 `count = 0`（永不进候选块），如果压缩不清它，连续强压轮每轮两条大提示（含长清单）会在 surface 上越积越多——这正是本机 `dd251877` 长会话出现的“压不下去、提示堆积”问题之一。本分支的处理（[01 分册 §8.3](#83-planwrites-如何决定每个节点的去向srcsurface-writests)）：
- 提交压缩时把所有非冻结 `acc-hint` 纳入清理候选（normal 做前缀阻断检查，strong 全清），加上冻结区内的所有旧 hint；它们从当前 surface 消失，但**原始日志里的提示事件保留不动**（审计可追溯）；
- 压缩成功后下一个 pre-step 会按压缩后的新档位重新 `decideNotices`：若已降到 L1/none 就不再发提示，若仍高就按新状态发新提示，不会带着旧过期清单残留。

### 9.4 Overflow 监听与原生兜底 `runNativeFallback`

- **Overflow 监听差异（HEAD vs 当前工作区/已装包）**：
  - HEAD 已提交代码监听 **`agent/request-error`**（`payload.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE`）。
  - 当前工作区未提交 `src/index.ts`（也是 desktop 已安装 `0.9.5` 运行包内的代码）监听 **`agent/request-finish`**：`({ agent, reason }, next)`，当 `(reason.kind === 'error' || reason.kind === 'aborted') && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE && isAccEligible(ctx, agent)` 时触发。因为 DSH `0.4.0-alpha.1` 把请求失败事件调整到了 `request-finish`（在流结束后、抛 `LlmError` 前派发）。
  - 两者触发后都设置：`runtime.overflowed = true, runtime.forced = false, runtime.fallback = true`，然后 `next()` 让错误继续走宿主错误处理。
- **`runNativeFallback(agent, signal)`**（`src/index.ts:253-274`）：
  - 找到该 agent 的 `BasicCompactionEngine` 并调用 **`engine.compactIfNeeded(agent, 'pressure', signal)`**（不是 `compactNow`，是“按底座压力阈值判断是否需要压”的方法）。
  - 返回值为 `null`（原生认为无需压，或底座自身已经触发了熔断保护）→ **保持 `runtime.fallback = true`**，下轮 pre-step 再试，本轮不发 ACC 提示。
  - 返回值非 `null`（原生确实执行了压缩）→ 置 `fallback = false, failures = 0, overflowed = false, forced = false, ultimatumShown = false`，并重新同步工具。
  - 抛错且非 abort → `ctx.logger.warn` 记警告，保留 `fallback = true` 下轮重试。
- **与 DSH `0.4.0-alpha.1` 底座自身熔断的交互（实测发现）**：
  - 底座 `compaction-basic` 自己有 `maxPressureFailures`（默认 3 次）压力失败熔断：连续压力压缩失败后，后续 `compactIfNeeded` 会直接返回 `null` 不再尝试。
  - 因此在 ACC 切到 `fallback = true` 后，可能连续多轮 `runNativeFallback` 都拿到 `null` 而不再产生新警告（看起来像“ACC 没继续重试”，实际是底座自身已熔断）。本分支集成测试 `tests/integration.spec.ts` 特意显式把 `compaction.maxPressureFailures` 设为 5 才验证了 ACC 跨底座阈值的重试行为；生产默认配置下连续失败 3 次后底座可能保持静默，直到窗口压力/输入变化或显式手动触发压缩。

---

## 10. 统计与计量口径（`src/stats.ts`、`src/summary.ts`）

挂件和设置页显示的统计来自 `collectAccStats`（读取持久化会话与内存活会话日志，提取 `ACC_COMPRESS_RECORD_TYPE` 声明记录并按时间倒序排列），**统计的是“发生了哪些压缩”和“随后发生了什么请求”，不是 ACC 当前内存计数**。

### 10.1 关键常量与样本结构

- `READ_TOOLS = new Set(['read'])`（只认名为 `read` 的工具，不含 `read_file`）；`WRITE_TOOLS = new Set(['write', 'edit'])`（不含 `apply_patch`）。
- `COMPRESS_TOOL = 'compress_context'`，`STATUS_TOOL = 'context_status'`，`PAGE_FAULT_TURNS = 3`。
- `usageSampleOf` 为每条带 `usage` 的 `assistant/message` 建立样本 `{ seq, input, output, cacheRead, cacheWrite, promptTokens: input+cacheRead+cacheWrite, valid: promptTokens > 0, model, provider, calls: [...] }`：
  - **`usage` 数组保留 `valid === false` 的样本**（`promptTokens === 0`），计算 `requestsAfter` 等按数组计数时会数到它们，而加权命中/稳态命中只筛 `valid`；
  - `calls` 只来自 `assistant` 消息自身的 `tool-call` 块以及 `'tool/ptc-dispatch-start'` 归并到 `rootCallId` 对应样本的子调用（普通 `tool/call` 更新路径表并绑定到最近 usage 样本，但不 push 进 `owner.calls`——因为调用已在 assistant 消息里）。

### 10.2 每条压缩行的指标

对第 `index` 条压缩记录 `record`（`next` 为下一条压缩记录，含旧 `micro`，无则 `nextSeq = Infinity`）：

| 字段 | 精确计算 |
|---|---|
| `savedTokens` | `max(0, tokensBefore - tokensAfter)`（记录口径净释放） |
| `requestsAfter` | `intervalUsage.length`，其中 `intervalUsage = usage.filter(s => s.seq > record.seq && s.seq < nextSeq)`（严格在两次压缩之间的有 usage 样本数） |
| `avoidedTokens` | `savedTokens * requestsAfter`（**毛估算避免量**，只外推到下一次 ACC 压缩前；**不是增量账单净节省**） |
| `decisionAnchor`（内部） | 三分支：① `record.data.decision === undefined`（旧记录无此字段）→ 回退用 `record.seq` 前最近一条 `valid` usage；② `decision.anchorSeq === null`（显式空锚点）→ **`undefined`，绝不借用历史旧请求**；③ `decision.anchorSeq` 为数字 → 只找 `seq === anchorSeq && valid && seq < record.seq` 的样本，找不到即为 `undefined` 不回退 |
| `compressAnchor` / `statusAnchor` | `compressAnchor` 仅当 `decisionAnchor.calls` 里含 `compress_context` 时才等于 `decisionAnchor`；`statusAnchor` 只在有 `compressAnchor` 时，从它前一个样本往前找，遇到 `!valid` 或 `seq <= 上一条压缩记录.seq` 就停止，找含 `context_status` 的样本 |
| `extraInput` / `extraOutput` / `extraCacheRead` / `extraCacheWrite` | 取集合 `{ statusAnchor, compressAnchor }` 各自本身 + 各自在 `usage` 中**紧邻的下一条样本**（`firstAfter(usage, seq)`，不要求 valid、**不设 `nextSeq` 上界**）的 `Set` 去重后求和。没有锚点时全为 0 |
| `firstValidAfter`（内部） | `usage.find(s => s.seq > record.seq && s.valid)`（**只看 `seq > record.seq`，没有用 `nextSeq` 截断**——若本次压缩后到下次压缩前没有任何有效 usage 样本，它会跨到更后面的下次压缩之后去找） |
| `firstAfterSeq` / `firstAfterCacheHit` | `firstValidAfter?.seq ?? null`；`firstAfterCacheHit` = `adjacentReuse(beforeFirstAfter, firstValidAfter)`，`adjacentReuse` 要求同 provider/model、两者 valid、前 prompt>0，值为 **`min(1, curr.cacheRead / prev.promptTokens)`** |
| `promptDropTokens` | 必须 `decisionAnchor`、`compressAnchor`、`firstValidAfter` 都存在且 `decisionAnchor` 与 `firstValidAfter` 同 provider/model 时，取 `max(0, decisionAnchor.promptTokens - firstValidAfter.promptTokens)`，否则 `null`（同样 `firstValidAfter` 不受 `nextSeq` 限制） |
| `prefixRetention`（挂件“稳态缓存”） | `steadyRates` 只在 `valid` 样本相邻对中计算，要求同路由且 **`(prev.seq, curr.seq)` 之间不包含任何压缩记录 seq**（压缩边界对被排除！）；对 `(record.seq, nextSeq)` 区间内有值的 rate 求算术平均（无则 null） |
| `intervalWeightedCacheHit` | `(record.seq, nextSeq)` 开区间内 `valid` 样本（**包含压缩后第一个请求**，不排除边界）的 `ΣcacheRead / ΣpromptTokens`（分母 0 则 null） |
| `pageFaults`（重读次数） | 只统计 `record.data.voidedRanges` 闭区间里的 `tool/result`（不含 `stubbedResults`、不含 `rewrites`）对应的工具名为 `'read'` 且参数含路径的文件集合；在 `record.seq < sample.seq < nextSeq` 的**前 3 个 `valid` 样本**（`PAGE_FAULT_TURNS=3`，跳过 invalid 不占轮数）里，若某 `read` 路径在集合中且尚未被这批样本里的 `write`/`edit` 修改过，就计入 `faults` 去重集合 |

### 10.3 汇总与整体缓存统计

- `summarizeAccRows(rows)`（`src/summary.ts:13-57`，Host 和浏览器端共用）：
  - `totalCompressions = rows.length`（含旧 micro）；`strongCompressions` 只数 `method === 'strong'`；`forcedCompressions` 数 `forced === true`；
  - `totalSavedTokens`、`totalAvoidedTokens`、`totalCompressedBlocks`（`compressedCount` 和）、`totalExtra*`、`totalPageFaults` 为累加；
  - `averageSummaryTokens = rows.length === 0 ? 0 : Math.round(totalSummaryTokens / rows.length)`（四舍五入取整）；
  - `averageRequestsAfter = rows.length === 0 ? 0 : totalRequestsAfter / rows.length`（**不取整**的浮点数）。
- **整体缓存 `AccCacheStats`**（`extractSessionCacheStats` 按会话算后 `mergeAccCacheStats` 合并）：
  - `boundaries` 收所有 `pluginRecordOf` 类型为 `ACC_COMPRESS_RECORD_TYPE` 的事件（**不跑 zod schema 校验**）；
  - `requests` = `valid`（`promptTokens > 0`）样本数；`weightedHitRate = ΣcacheRead / ΣpromptTokens`（分母含未缓存输入+缓存读+缓存写，不含 output）；
  - `meanRequestHitRate` = 各 valid 请求 `cacheRead / promptTokens` 的算术平均（合并时按 requests 加权还原）；
  - `adjacentReuseRate` = valid 相邻对 `adjacentReuse` 的均值（**包含压缩边界对**）；`adjacentPairs` 为对数；
  - `accBoundaryRequests` / `accBoundaryUncachedInput`：对每个 boundary 找 `valid` 中第一个 `seq > boundary` 的样本（**无下一个 boundary 上界**），累加请求数和它的 **`input`（未缓存输入 token 数，不是总 promptTokens）**。如果两次压缩之间没有产生任何有效请求，它们会指向同一个后续请求而被重复计数。

> **缓存指标阅读提醒**：`prefixRetention`（稳态缓存）刻意排除了跨压缩边界的那个相邻对，所以它展示的是“正常连续对话轮次之间的缓存命中”，**不是**“压缩后第一个请求的前缀缓存命中率”；要看压缩后首请求命中情况请看单行的 `firstAfterCacheHit` 或 `intervalWeightedCacheHit`。挂件把 `prefixRetention` 标为“稳态缓存”正是为了区分这两个概念。
