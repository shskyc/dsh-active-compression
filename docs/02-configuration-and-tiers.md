# 02 · 完整配置项、单位换算与分档规则

> 本册逐项列出本地分支 `src/config.ts` 中的**全部 35 个配置字段**：类型、schema 默认值、`resolveConfig` 解析后的有效值、单位换算规则、热重载是否真正生效，以及设置页 UI 是否暴露。
> 配置源码：`src/config.ts`、`src/plan.ts`；UI 表单源码：`src/client/config-fields.ts`、`src/client/config-form.ts`。
> 导航：[返回文档索引](./README.md) · [架构与压缩](./01-architecture-and-compaction.md) · [设置页 UI](./06-client-ui-and-remote.md)

---

## 1. 配置的存放、Schema 与 `.volatile()` 热重载机制

### 1.1 写在哪里

- ACC 插件 id 为 `active-compression`，包名为 `dsh-active-compression`。
- 通过 bundle 默认挂载时，`cordis.patch.yml` 内写为：
  ```yaml
  - id: active-compression
    name: dsh-active-compression
    config:
      l1: 30
      l1Unit: percent
  ```
- 设置的持久化通道有两种：
  1. 直接手写/修改 profile 的 `cordis.patch.yml` 中该条目的 `config` 字典；
  2. 在 DSH 设置页「主动上下文压缩」里编辑字段并点「保存」（走宿主浏览器端 `configForms` → `SettingsFormModel.save()` **一次性原子提交全部脏字段**，写入同一个条目在 `cordis.patch.yml` 中的 `config`；不会覆盖表单里没绑定的其它键）。详见 [06 分册](./06-client-ui-and-remote.md)。

### 1.2 Schema 设计特点（两条重要原则）

1. **35 个字段全部 `.volatile()`**：宿主 `@deepseek-ai/dsh-settings` 会把 volatile 字段在 Loader 层包装成带 `.get()` 方法的引用包装器（改动时无需卸载重装整个插件实例即可读到新值）。
2. **多数数字字段故意不设 `.default()`**（`src/config.ts:116` 注释明确说明）：为了让设置页输入框留空时把 placeholder 显示为内置默认值，并在保存空值时发出 `{ kind: 'clear' }` **清除用户覆盖、恢复继承默认**。有 schema `.default()` 的数字字段只有 `summaryDivisor`（默认 `3`）；布尔字段和单位枚举字段有 schema `.default()`。
   - **`resolveConfig` 自身不做 `Math.round`、不做最小值 `min` 夹取**（代码是 `config.x ?? 默认常量`）：字段上的 `step(1)`、`min(0)` 等约束由 **schemastery schema 在 Loader 校验层**把关；若直接裸调 `resolveConfig`（如测试代码绕过 schema），传入 `0` 会原样保留 `0`。`resolveConfig` 返回的对象和其内层 `lines` 都执行了 `Object.freeze`。

### 1.3 `plainConfig` 与 `liveConfigReader`

- `plainConfig(value)`（`src/config.ts:195-203`）：递归解包——如果值有函数型 `.get` 属性，先取 `wrapper.get()` 并继续递归；数组逐项解包；普通对象逐 `Object.entries` 重建；原始值原样返回。**每次调用都重新读一遍 `.get()`，不缓存**。
- `liveConfigReader(config)`（`src/config.ts:206-208`）：返回闭包 `() => resolveConfig(plainConfig(config))`。
- `src/index.ts:108` 在 `apply` 时建立 `readResolved = liveConfigReader(config)`，并在 `toolDeps` 上用 `get config() { return readResolved() }` 让每次工具执行都取到最新配置。

### 1.4 热重载生效范围：标了 volatile ≠ 全部实时生效（重点）

| 配置类别 | 字段 | 热重载是否立即生效 | 读取位置与证据 |
|---|---|---|---|
| 档位/预算/清单/保护尾/里程碑/区间上限/思考模式 | `l1,l2,l3,l1Unit,l2Unit,l3Unit,target,targetUnit,minCompress,minCompressUnit,summaryBudgetMax,summaryBudgetMaxUnit,manifestRenderBudget,summaryDivisor,tailTurns,tailTokens,tailTokensUnit,tailUserMessages,milestoneSteps,zoneLimitRatio,zoneLimitUnit,thinkingMode` | **立即生效** | `agent/pre-step` 每次 `readResolved()`（`src/index.ts:296`）；工具 `deps.config` getter（`src/index.ts:131`）→ `takeSnapshot` 每次 `paramsFor`。注意热调保护区后，未消费的 normal 旧清单可能触发 `ACC_MANIFEST_STALE` |
| 压缩时归档、工作账本、图像引用索引 | `losslessToolArchive`, `workLedger`, `mediaArchive` | **立即生效** | `runCompress` 每次通过 `deps.config.*` 读取（`src/tools.ts:174-176`） |
| 摄取外置开关与阈值 | `ingestExternalize`, `ingestMinChars`, `ingestTextMinChars` | **立即生效** | `tools/post-execute` 每次调用 `readResolved()`（`src/index.ts:209,223-224`） |
| 后台 warm 草稿开关 | `warmHandoff` | **立即生效** | `llm/stream` 和 `session/event` 每次调 `warm.setEnabled(readResolved().warmHandoff)`（关闭时立即 abort 在途后台请求并清草稿） |
| Fresh 影子开关 | `freshShadow` | **立即生效** | `session/event` 每次把 `current.freshShadow` 传给 `observeFreshShadow`（见 [04 分册](./04-experimental-and-multimodal.md#41-定位与内存边界) 的计数延续细节） |
| 替换官方圆环开关 | `overrideOfficialDock` | **立即生效（客户端订阅）** | Host `resolveConfig` 不消费它；浏览器端 `src/client/index.ts:64-68` 订阅 `configStore` 变更动态决定挂件是否渲染 |
| **图片请求钳制 4 参数** | **`imageCompression`, `imageMaxDimension`, `imageTargetKB`, `imageMaxKB`** | **不立即生效（需重载插件/重启）** | 只在 `apply` 启动时读一次 `resolved` 决定是否 `installImageRequestClamp(child, imageClampPolicyOf(resolved))`（`src/index.ts:110-114`），`wrapped` 闭包捕获固定 `policy` 快照（`src/image-clamp.ts:59-68`） |

> 额外注意：`cordis.patch.yml` 顶层插件条目的 **`disabled: true/false`** 不是插件 `Config` 内的字段——那是 Cordis Loader 的条目启停键，由 Loader 整体加载/卸载插件实例（等于卸载重载），不属于 volatile 字段。

---

## 2. 全部 35 个 `Config` 字段对照总表

下表列出 `src/config.ts` `Config` schema 中的**全部 35 个键**（不存在的键不会出现在 `resolveConfig` 的输出里；多余未知键被 schema 忽略，见 §7 的 `microCut` 说明）。

列说明：
- **schema default**：代码 `.default(...)` 里的值；“无”表示没有 `.default()`（UI 输入框可留空清除覆盖）。
- **`resolveConfig` 有效默认**：未在 `config` 中给出该字段时，解析后得到的确切值。
- **单位 / `resolve` 说明**：原始配置层的数值，除非标注“已换算”，解析层只是照搬或填默认值（真正换算为 token 在 `paramsFor` 中做，见 §3）。

### 2.1 作用域、开关与思考模式（8 个字段）

| # | 字段 | schema 类型与约束 | schema default | `resolve` 有效值 | 热生效 | UI 暴露 | 说明 |
|---|---|---|---|---|---|---|---|
| 1 | `overrideOfficialDock` | boolean | `true` | `true` | 是（客户端） | 是（units 组） | 在 composer dock 渲染 ACC 挂件并隐藏官方上下文圆环 |
| 2 | `losslessToolArchive` | boolean | `true` | `true` | 是 | 是（budget 组） | 压缩时把目标大工具结果原文写入本地 SQLite/zstd 账本，残桩/索引可回取 |
| 3 | `workLedger` | boolean | `true` | `true` | 是 | 是（budget 组） | 在模型摘要后自动附加确定性工作账本 |
| 4 | `ingestExternalize` | boolean | `false` | `false` | 是 | 是（budget 组） | 工具执行完尚未落盘时对超大单文本结果先归档再换成结构化摘要指针 |
| 5 | `warmHandoff` | boolean | `false` | `false` | 是 | 是（budget 组） | 后台同路由预生成摘要草稿（额外模型费用，需显式提交） |
| 6 | `mediaArchive` | boolean | `false` | `false` | 是 | 是（budget 组） | 折叠含图消息时记录不可变图片引用供 `read_archived_image` 恢复 |
| 7 | `freshShadow` | boolean | `false` | `false` | 是 | **否** | 只读内存 Fresh 影子统计（仅 `context_status` 显示诊断） |
| 8 | `thinkingMode` | `'independent' \| 'with-tools'` | `'independent'` | `'independent'` | 是 | 是（units 组） | 控制带工具的 assistant reasoning 块是否独立成候选 |

`thinkingMode` 两个取值的精确行为：
- `'independent'`（默认）：assistant 消息的所有 `reasoning` 合并为一个独立候选块（短号 `base`）、所有 `text` 为另一独立候选块（短号 `base+1`），可以单独压掉 reasoning 保留 text 正文。
- `'with-tools'`：在 `buildView` 的 `candidates` 过滤中，若 `entry.message.role === 'assistant'` 且消息含 `tool-call` 块，则从 `entry.blocks` 里**排除 `part === 'reasoning'` 的候选**（`src/blocks.ts:198`）——即带工具调用的 assistant 推理块不单独列作候选；注意它仍保留在 `entry.blocks` 里（在 `view.blocks` 中，`keep` 短号解析仍能指向它），当该 assistant 的其它块被整组移除或命中 `dropReasoning` 时才会随之移除。

### 2.2 摄取阈值（2 个字段）

| # | 字段 | schema 类型与约束 | schema default | `resolve` 有效值 | 单位 | 热生效 | UI 暴露 |
|---|---|---|---|---|---|---|---|
| 9 | `ingestMinChars` | number，`step(1).min(1)` | 无 | **`8_192`**（`INGEST_DEFAULT_MIN_CHARS`） | **字符**（码点数参与阈值比较） | 是 | 是（budget 组，固定 `字符` 单位） |
| 10 | `ingestTextMinChars` | number，`step(1).min(1)` | 无 | **`49_152`**（`INGEST_TEXT_DEFAULT_MIN_CHARS`） | **字符** | 是 | 是（budget 组，固定 `字符` 单位） |

### 2.3 档位线与压缩预算（13 个字段）

| # | 字段 | schema 类型与约束 | schema default | `resolve` 有效值 | 默认单位 | `tokenBudget` 回退值（窗口未知时） |
|---|---|---|---|---|---|---|
| 11 | `l1` | number，`step(1).min(0)` | 无 | `25` | `percent` | `200`（K） |
| 12 | `l1Unit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 13 | `l2` | number，`step(1).min(0)` | 无 | `50` | `percent` | `400`（K） |
| 14 | `l2Unit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 15 | `l3` | number，`step(1).min(0)` | 无 | `80` | `percent` | `600`（K），另受真实窗口 80% 上限 |
| 16 | `l3Unit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 17 | `target` | number，`step(1).min(0)` | 无 | `10` | `percent` | `100`（K） |
| 18 | `targetUnit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 19 | `minCompress` | number，`step(1).min(0)` | 无 | `15` | `percent` | `150`（K） |
| 20 | `minCompressUnit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 21 | `summaryBudgetMax` | number，`step(1).min(1)` | 无 | `1` | `percent` | `8`（K） |
| 22 | `summaryBudgetMaxUnit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | — |
| 23 | `manifestRenderBudget` | number，`step(1).min(0)` | 无 | **`8_000`** | **绝对 token**（**无单位字段**，不是 K、不乘 1000） | 不参与窗口换算 |

补充：
- `*Unit` 枚举键分布：上表有 **6 个**（`l1Unit`、`l2Unit`、`l3Unit`、`targetUnit`、`minCompressUnit`、`summaryBudgetMaxUnit`），下面保护尾和区间上限节还有 **2 个**（`tailTokensUnit`、`zoneLimitUnit`），合计 **8 个** `*Unit` 枚举键（全部 schema 默认 `'percent'`）。
- `manifestRenderBudget` schema `min(0)` **没有下限 1024**（上游 v0.8.1 有 `1_024` 硬下限和 `12_000` 默认值；本分支是默认 `8_000`、下限 `0`）。`tokenBudget` 对它完全不调用（`paramsFor` 直接透传 `manifestRenderBudget: config.manifestRenderBudget`）。

### 2.4 保护尾与里程碑/区间上限（8 个字段）

| # | 字段 | schema 类型与约束 | schema default | `resolve` 有效值 | 默认单位 | 说明 |
|---|---|---|---|---|---|---|
| 24 | `summaryDivisor` | number，`step(1).min(1)` | **`3`**（唯一有 `.default` 的数字字段） | `3` | 无（整数除数） | **UI 未暴露**；计算摘要预算时除以它的值 |
| 25 | `tailTurns` | number，`step(1).min(0)` | 无 | `4` | 轮（turn 组数） | 保护尾轮数 |
| 26 | `tailTokens` | number，`step(1).min(0)` | 无 | `1` | `percent` | 保护尾 token 预算；resolve 不额外夹下限 |
| 27 | `tailTokensUnit` | `'fixed' \| 'percent'` | `'percent'` | `'percent'` | — | `fixed` 按千 token 换算 |
| 28 | `tailUserMessages` | number，`step(1).min(0)` | 无 | `20` | 条 | 保护最近 N 条真实用户输入 |
| 29 | `milestoneSteps` | number，`step(1).min(0)` | 无 | `10`（本机 profile 显式设为 `2`） | 条（里程碑档数） | 上游 v0.8.1 删了它，本分支保留 |
| 30 | `zoneLimitRatio` | **`z.number().min(0)`（无 `.step(1)`，允许小数）** | 无 | `35` | `percent` | 存活摘要区 token 上限占比/大小 |
| 31 | `zoneLimitUnit` | `'fixed' \| 'percent'` | `'percent'`（注意代码常量 `ACC_DEFAULT_PARAMS.zoneLimitUnit` 是 `'fixed'`，但 schema 与 `resolveConfig` 实际默认都是 `'percent'`） | `'percent'` | — | UI 里同样显示 `%`/`K` 切换 |

### 2.5 图片请求预算钳制（4 个字段）

| # | 字段 | schema 类型与约束 | schema default | `resolve` 有效值 | 单位 | 热生效 | UI 暴露 |
|---|---|---|---|---|---|---|---|
| 32 | `imageCompression` | boolean | `true`（`ACC_IMAGE_DEFAULTS.enabled`） | `true` | — | **否** | 是（image 组） |
| 33 | `imageMaxDimension` | number，`step(1).min(1)` | 无 | `1_568` | 像素 `px` | **否** | 是（image 组） |
| 34 | `imageTargetKB` | number，`step(1).min(1)` | 无 | `200` | `KB`（×1024 字节） | **否** | 是（image 组） |
| 35 | `imageMaxKB` | number，`step(1).min(1)` | 无 | `350` | `KB`（×1024 字节） | **否** | 是（image 组） |

### 2.6 未在设置页表单中暴露的字段（精确核对）

`Config` 共 **35** 个键，UI 表单（`config-fields.ts` 的 `ACC_CONFIG_FIELDS`）有 **33** 个键（25 个渲染行 + 8 个隐藏的单位切换目标）。未在表单中暴露的**恰好 2 个**：
1. **`freshShadow`**（boolean，默认 false）：只能写 `cordis.patch.yml`。
2. **`summaryDivisor`**（number，默认 3）：只能写 `cordis.patch.yml`。表单不读写它，因此 UI 保存其它脏字段时不会覆盖已有的 `summaryDivisor`。

其余常被以为“没暴露”的字段**都已暴露**：`workLedger`、`ingestExternalize`、`ingestMinChars`、`ingestTextMinChars`、`warmHandoff`、`mediaArchive`、`milestoneSteps` 都在设置页表单里。

---

## 3. 单位换算与 `paramsFor` 公式（`src/config.ts:265-282`、`src/plan.ts`）

### 3.1 基础换算函数 `tokenBudget(value, unit, contextWindow, fallbackKt)`

（`src/plan.ts:203-212`；`fallbackKt` 是“以千 token 为单位的回退值”）

- **`unit === 'fixed'`**：返回 **`value * 1_000`**。
  - **重点**：`fixed` 在本代码里意为“**千 token（K tokens）**”，UI 按钮显示为 **`K`**，选项 label 是 `K tokens`。所以若填 `l1 = 200, l1Unit = 'fixed'`，表示 **200,000 token**，而不是 200 token！
- **`unit === 'percent'`**：
  - 若 `contextWindow` 不可用（`undefined`、`!Number.isFinite(contextWindow)` 或 `<= 0`）→ 返回 **`fallbackKt * 1_000`**（上表最后一列的回退值）；
  - 窗口有效 → 返回 **`Math.round((value / 100) * contextWindow)`**（四舍五入到整数 token）。

### 3.2 档位线 `l1 / l2 / l3` 的计算与护栏

`paramsFor`（`src/config.ts:266-271`）精确顺序：

```ts
l3 = Math.min(
  tokenBudget(config.l3, config.l3Unit, contextWindow, 600),
  contextWindow === undefined ? Infinity : Math.floor(contextWindow * 0.8),
)
l2 = Math.min(tokenBudget(config.l2, config.l2Unit, contextWindow, 400), l3)
l1 = Math.min(tokenBudget(config.l1, config.l1Unit, contextWindow, 200), l2)
```

规则解读：
1. **L3 硬顶 `floor(0.8 * contextWindow)`**：无论 `l3` 配成 percent 还是 fixed，都**不允许超过当前模型真实上下文窗口的 80%**（只有 `contextWindow === undefined` 时才是 `Infinity`——注意这里源码直接判断 `contextWindow === undefined` 而没走 `Number.isFinite`，正常 `contextWindow` 来自 `requestContext().contextWindow` 是有限数或 undefined）。
2. **顺序强制夹紧 `l1 <= l2 <= l3`**：不是把三个数排序，而是依次用 `Math.min` 夹：`l2` 最大不超过 `l3`，`l1` 最大不超过夹紧后的 `l2`（允许相等；若配 `l1=70, l2=50, l3=60`，实际得到 `l3=60, l2=50, l1=50`）。
3. **百分比基于哪个窗口 `contextWindow`**：`contextWindowOf(session, selection)`（只在模型路由与当前请求上下文匹配时取 `session.requestContext().contextWindow`，否则为 `undefined`）。它**不按输出预留量扣减窗口**（`src/config.ts:93` 只有一句孤立注释 `/** Space reserved for output. */`，无对应字段），`contextWindow` 即模型标称/路由声明的上下文窗口。

### 3.3 其余预算参数换算

- `target = tokenBudget(config.target, config.targetUnit, contextWindow, 100)`：控制 `keep` 保留块的总 token 上限（`keptTokens > target` 抛 `ACC_OVER_TARGET`）。
- `minCompress = tokenBudget(config.minCompress, config.minCompressUnit, contextWindow, 150)`：衡量“毛折叠工作量”的最低门槛（配合 `min(minCompress, selectionTokens)`）。
- `summaryBudgetMax = tokenBudget(config.summaryBudgetMax, config.summaryBudgetMaxUnit, contextWindow, 8)`：摘要字数预算上限（token）。
- `tailTokens = tokenBudget(config.tailTokens, config.tailTokensUnit, contextWindow, 10)`：保护尾 token 预算。
- `manifestRenderBudget`、`summaryDivisor`、`tailTurns`、`tailUserMessages`、`milestoneSteps`、`zoneLimitRatio`、`zoneLimitUnit`、`thinkingMode` **直接透传**（返回的运行时 `AccRuntimeParams` 对象因 `{ ...config, ... }` 展开，身上还带有 `lines`、各 `*Unit` 等额外键，但使用方只读 `AccParams` 字段）。

### 3.4 `zoneLimitTokens(contextWindow, p)`（存活摘要区上限，单位规则与 `tokenBudget` 不同！）

`src/plan.ts:176-179`：
- `p.zoneLimitUnit === 'fixed'` → **`p.zoneLimitRatio * 1_000`**（K token）；
- `p.zoneLimitUnit === 'percent'`：
  - `contextWindow === undefined` → 返回 **`0`**（**不是**回退到 `35K`，而是 **0 表示不设限**，因为 `computeRoundPlan` 里 `pendingStrong` 要求 `limitTokens > 0`）；
  - 否则 `Math.floor(contextWindow * (p.zoneLimitRatio / 100))`（用 **`Math.floor`** 向下取整，与 `tokenBudget` 的 `Math.round` 不同）。

**`zoneLimitRatio` 的用途（`zoneTokens`）**：比较对象是 `view.zoneTokens`（所有存活 `acc-summary` 摘要整条消息 token 之和），而不是活跃区 token。当摘要区自身膨胀到超过这个上限且总量已越 `l1`（`total > l1`），`pendingStrong` 为 true，`plan.method` 就会提前变成 `'strong'`（把旧摘要合并重置成新摘要），不等总量涨到 `l3`。把 `zoneLimitRatio` 设 `0` 且 `percent` 时 `limitTokens` 也须 `> 0` 才触发（即 `zoneLimitRatio = 0` 得到 `limitTokens = 0` → `pendingStrong` 恒 false，相当于关闭 `pendingStrong` 触发）。

### 3.5 摘要预算 `computeSummaryBudget`

公式（`src/plan.ts:159-168`）：

```ts
budget = Math.min(Math.floor((compressedTokens + mergedOldSummaryTokens) / p.summaryDivisor), p.summaryBudgetMax)
```

- `compressedTokens`：本次 `selectionUniverse` 中非 `keep` 的 `compressed` 块的 token 和（**不含** strong 额外并入的冻结区块——注意这里算预算用的是 `selectionUniverse` 过滤后的 `compressedTokens`，而 `planWrites` 的 `compressedBlocks` 含冻结区，两者口径略有差异，以 `runtime.ts:353,369` 为准）。
- `mergedOldSummaryTokens`（`merged`）：`method === 'strong'` 时为 `view.zoneTokens`（旧存活摘要消息 token 和），`normal` 时为 `0`。
- `p.summaryDivisor` 默认 `3`（代码默认 1/3 被压内容，上限 `summaryBudgetMax` 默认 1% 窗口或 8K 回退；本机 profile 同样为 `1%`）。`compressedTokens=0`（纯重置强压）且 `mergedOldSummaryTokens > 0` 时预算 = `min(floor(merged/3), summaryBudgetMax)`。
- **只约束模型正文 `modelBody`**：`pricing.text(modelBody) > budget` 才抛 `ACC_SUMMARY_OVER_BUDGET`；宿主附加的工作账本、图像索引、归档区间索引不占该预算，但最终都计入 `summaryTokens` 和消息 token。

---

## 4. 常量基准对照表（`src/plan.ts:48-92`）

代码内三组默认常量的用途如下：

| 常量组 | 数值 | 用途 |
|---|---|---|
| `ACC_DEFAULT_PARAMS` | `l1:200, l2:400, l3:600, target:100, minCompress:150, summaryBudgetMax:8, manifestRenderBudget:8000, summaryDivisor:3, tailTurns:4, tailTokens:10, tailUserMessages:20, milestoneSteps:10, zoneLimitRatio:35, zoneLimitUnit:'fixed'` | “K token 量纲”的参考基准；其中数值字段被 `tokenBudget` 用作窗口未知时的 `fallbackKt`（200/400/600/100/150/8/10 K）或 `summaryDivisor`（3）、`tailTurns`（4）、`tailUserMessages`（20）、`milestoneSteps`（10）、`zoneLimitRatio`（35）默认，`manifestRenderBudget=8000` 是默认绝对 token。**`ACC_DEFAULT_PARAMS.zoneLimitUnit` 为 `'fixed'` 仅作常量记录，`resolveConfig` 实际用 `defaults = ACC_DEFAULT_PERCENT_PARAMS`** |
| `ACC_DEFAULT_PERCENT_PARAMS` | `l1:25, l2:50, l3:80, target:10, minCompress:15, summaryBudgetMax:1, manifestRenderBudget:8000, summaryDivisor:3, tailTurns:4, tailTokens:1, tailUserMessages:20, milestoneSteps:10, zoneLimitRatio:35, zoneLimitUnit:'percent'` | `resolveConfig` 真正使用的 `defaults`（`src/config.ts:218` 指定 `const defaults = ACC_DEFAULT_PERCENT_PARAMS`） |
| `ACC_IMAGE_DEFAULTS` | `enabled: true, maxDimension: 1_568, targetKB: 200, maxKB: 350` | 图片钳制默认 |

`resolveConfig` 中 `lines` 的存放（`src/config.ts:157,218-222`）：`l1/l2/l3` 的原始数值放在 `config.lines.l1/l2/l3` 内层对象里（冻结），而 `paramsFor` 用 `tokenBudget(config.lines.l3, config.l3Unit, ...)` 读取——所以自定义配置传给 `resolveConfig` 时，**`l1` 在顶层输入、在 `ResolvedConfig` 输出中位于 `.lines.l1`**（`ResolvedConfig` 顶层不再直接放 `l1`）。

---

## 5. 本机 desktop profile 实际配置对照（2026-12-25 读取快照）

以下是从 `D:\dsh\home-src\profiles\desktop\cordis.patch.yml` 只读提取的 `- id: active-compression` 条目当前原文键值（条目级 `disabled: false` 表示启用插件）：

| 字段（按 profile 原文顺序） | 当前 profile 值 | 本分支代码 `resolveConfig` 默认值 | 实际生效说明 |
|---|---|---|---|
| **`microCut`** | `false` | **无此字段** | **遗留无效键**：自动小刀在 0.7.1 已彻底删除，schema 会忽略未知键，`resolveConfig` 输出里没有 `microCut`（纯历史残留文本，不影响运行） |
| `overrideOfficialDock` | `true` | `true` | 一致（显示 ACC 挂件隐藏官方圆环） |
| `losslessToolArchive` | `true` | `true` | 一致（压缩时工具结果无损归档开启） |
| `l1` / `l1Unit` | `30` / `percent` | `25` / `percent` | **高于默认**（30% 窗口才开始显示自愿压缩面板提示，L1 仍不自动唠叨） |
| `l2` / `l2Unit` | `50` / `percent` | `50` / `percent` | 一致（50% 进入里程碑提醒区间） |
| `l3` / `l3Unit` | `70` / `percent` | `80` / `percent` | **低于默认**（70% 发 L3 通牒、下一步转强压，低于 80% 硬顶） |
| `target` / `targetUnit` | `8` / `percent` | `10` / `percent` | **低于默认**（`keep` 保留块总量上限 8%） |
| `minCompress` / `minCompressUnit` | `10` / `percent` | `15` / `percent` | **低于默认**（毛工作量门槛较低，更容易判为有效压缩） |
| `summaryBudgetMax` / `summaryBudgetMaxUnit` | `1` / `percent` | `1` / `percent` | 一致 |
| `manifestRenderBudget` | `8000` | `8000` | 一致（普通压缩清单页预算约 8K token） |
| `summaryDivisor` | `3` | `3` | 一致（未暴露于 UI，手写在这里） |
| `tailTurns` | `4` | `4` | 一致 |
| `tailTokens` / `tailTokensUnit` | `1` / `percent` | `1` / `percent` | 一致 |
| `tailUserMessages` | `20` | `20` | 一致 |
| **`milestoneSteps`** | **`2`** | `10` | **显式覆盖默认**：L2（50%~70%）带内只分 `2+1=3` 等份（在约 56.7%、63.3% 两处各提醒一次，不是代码默认 10 档提醒） |
| `zoneLimitRatio` / `zoneLimitUnit` | `15` / `percent` | `35` / `percent` | **显式覆盖默认**：存活旧摘要区超过 15% 窗口即算 `pendingStrong`（比代码默认 35% 更早触发摘要区强压重置） |
| `imageCompression` | **`false`** | `true` | **显式关闭图片请求预算钳制**（与代码默认相反；因此图片 3 尺寸参数虽写了也不生效） |
| `imageMaxDimension` | `4096` | `1568` | 因 `imageCompression: false` 未安装 wrapper 而**当前未生效** |
| `imageTargetKB` | `10000` | `200` | 同上，当前未生效（若以后开 `imageCompression: true` 并重启，会按 4096px / 10000KB 等生效） |
| `imageMaxKB` | `20000` | `350` | 同上 |
| `ingestExternalize` | **`true`** | `false` | **用户显式开启**摄取外置（因此 0.9.5 排除 `read/write/edit` 工具对保护本机文件读取非常关键） |
| `warmHandoff` | **`true`** | `false` | **用户显式开启**后台温缓存草稿（会产生额外后台模型调用费用，需 `usePrepared:true` 提交） |
| `mediaArchive` | **`true`** | `false` | **用户显式开启**折叠图像引用归档 |
| 未写的 `workLedger` | （未写） | `true` | 走代码默认开启 |
| 未写的 `freshShadow` | （未写） | `false` | 走代码默认关闭 |
| 未写的 `thinkingMode` | （未写） | `'independent'` | 走代码默认独立折叠推理块 |
| 未写的 `ingestMinChars` / `ingestTextMinChars` | （未写） | `8192` / `49152` | 走代码默认阈值 |

设置页「Preset 内置压缩与 `/compact` 控制」的状态对应：当前 profile 中 preset `standard`（以及其它 preset 视配置）已把 `compaction-basic.auto` 设为 `false`、`dsh-command-compact` 设为 `disabled: true`（满足 `isAccEligible` 的接管前提）。注意若 preset 的 Loader 条目里 `compaction-basic` 整个被 `disabled` 或 `isAccEligible` 因故返回 false，ACC 会自动让位撤下自己的工具（见 [01 分册 §1](./01-architecture-and-compaction.md#1-定位与-dsh-内置压缩的分工)）。
