# dsh-active-compression

![dsh-active-compression](assets/banner.png)

[English](README.en.md) | 中文

**让长程智能体自己决定“何时压缩、保留什么、折叠什么”——面向 DSH（DeepSeek Harness）的模型驱动上下文主动压缩插件。**

https://github.com/user-attachments/assets/b121cb75-1f31-44b8-a7a1-663dd220fe6e

## 我们做了什么

> **详尽技术文档集**：当前本地分支的架构与压缩全流程、35 项配置对照、账本/检索/工作账本/摄取、实验与多模态特性、5 个工具与错误码契约、挂件与设置页、与上游逐项差异及构建安装排障手册见 [`docs/README.md`](./docs/README.md)。

在动辄几十到上百轮工具调用的长程任务里，传统脚手架通常只做一件事：等上下文撞到固定上限（比如 80%），再把旧历史一刀切压成一段摘要。

`dsh-active-compression` 把这件事反了过来，把压缩变成模型自己可调用的**主动能力**：

- **前缀保护区（左侧冻结）**：系统提示、工具定义以及此前已确认的前缀保持**逐字节不变**，后续请求持续命中 KV 缓存。
- **自由挑块、逐字保留**：可压缩的历史消息按块编号（`b1, b2, ...`）呈现在清单中，模型可以按语义价值**非连续地自由挑选**需要逐字保留的关键块（例如精确报错、未完修改或关键约束）。
- **尾部保护区（右侧保护）**：最近若干轮对话、近期 Token 与最近的用户真实输入自动豁免，不进入压缩清单，确保当下工作现场不被打断。
- **其余历史折叠为紧凑摘要**：未被选中的冗长探索过程合并为一份结构化摘要，落在最早被移除节点的位置，释放大部分上下文窗口。

## 为什么这么做：来自学术界的构想

在软件工程（SWE）、深度研究（Deep Research）等长程智能体任务中，单次会话的交互文本常跨越数十万至数百万 Token。不压缩或仅靠固定阈值压缩，会同时带来两类问题：

1. **上下文腐烂（Context Rot）与二次方开销**：过时、冗余或走过弯路的中间轨迹会持续污染注意力并拉高推理成本（例如 OpenHands 实测无压缩时第 100 轮平均延迟升至 16 秒）。
2. **固定阈值与语义边界错位**：被动阈值既可能在多步推导或排错中途“腰斩”活跃推理，也会在子任务早已收敛后迟迟不触发，白白为失效历史反复支付 Prefill 算力。

围绕 **“何时压缩、压缩什么、压缩后如何稳定续跑”**，2025–2026 年的学术界与工业界已经演化出四条清晰路线（完整 15 篇论文对比与工程拆解见 [长程智能体上下文压缩论文图谱](agent-context-compaction-landscape.md)）：

| 路线 | 代表研究 | 核心构想 |
|---|---|---|
| **免训练推理时脚手架** | SelfCompact、Focus、ACON、OpenHands Condensation | 不改模型权重，依靠准则门控、显式压缩工具、目标感知摘要与 KV 缓存友好的追加式提示，在推理时完成闭环。 |
| **结构化工作区与 SFT 微调** | AgentFold、CAT / SWE-Compressor、ReSum | 把上下文显式划分为锚点、长期记忆与近期窗口，或通过轨迹重构微调模型掌握多尺度折叠。 |
| **端到端强化学习与外存** | Context-Folding (FoldGRPO)、CompactionRL、SUPO、RECAP、ACM | 用 RL 联合优化执行与摘要、引入分支隔离回滚 KV 缓存，或配合外部存储实现按 ID 无损召回。 |
| **服务层优化与基准评测** | InftyThink、Parallel Context Compaction、CompAct-Bench | 通过分块并行摘要压低尾延迟，并用“断点续跑通过率”而非文本相似度评估摘要真实质量。 |

## 我们的设计思路与具体落地

`dsh-active-compression` 选择先落脚在**路线一（免训练、推理时、模型驱动）**：不改动任何模型权重、不引入外部数据库依赖，让现有 DSH 会话开箱即用，同时把结构化工作区与可观测性吸收进插件设计里。

下面是我们参考的核心论文与对应的产品化落地：

| 设计决策 | 参考来源 | 我们在插件中的做法 |
|---|---|---|
| **由模型在语义边界自主决定时机** | SelfCompact、Focus | 在系统提示中常驻 `CLOSED`（当前子步骤已闭环）与 `SAFE`（保留必要现场）准则，配合 `context_status` 与 `compress_context` 两个工具，将 L1（25%）到 L2（50%）的整个区间交给模型自愿决策。 |
| **追加式提示 + 前缀稳定摘要** | SelfCompact | 压力提示以普通消息追加在当前步之后；普通压缩只用摘要替换最早被移除的节点，摘要之前的所有内容（冻结前缀与更早摘要）保持逐字节一致，最大化 KV 缓存复用。 |
| **块级自由筛选，需要原话的块不丢** | CAT / SWE-Compressor、AgentFold | 将历史拆解为带单调编号 `bN` 的块清单（展示大小、年龄与意图）；模型通过 `keep` 自由挑出仍需逐字保留的非连续块，其余折叠，既避免信息一刀切丢失，也防止保留块失控膨胀。 |
| **固定三段式目标感知摘要** | CAT、OpenHands Condensation | 约束摘要必须覆盖**已确认结论、工作区状态、剩余动作**三部分，确保压缩之后模型能无缝接着干活，而不是失去上下文方向。 |
| **保护近期工作现场** | CAT、CompactionRL | 自动划出尾部保护区（覆盖最近轮数、近期 Token 下限与最近真实用户输入），不让压缩打断正在进行的工具链与对话节奏。 |
| **温和提示不够，必须分级加压与兜底** | Focus | Focus 的实证表明仅靠温和提示模型会“偷懒”不压缩。我们设计了四级升级曲线：**L1 静默自愿 → L2 里程碑提醒 → L3 最后通牒 → 强制压缩轮**，并在极端连续失败或窗口溢出时自动切回 DSH 原生压缩兜底。 |
| **压缩收益与代价必须可观测** | CompAct-Bench、ACM | 提供 **设置 → ACC 压缩** 面板，支持一键接管 / 恢复各 Preset，并基于真实会话日志汇总净释放 Token、避免重送 Token、前缀缓存命中率与折叠后重读（页错误）等指标。 |

### 当前边界与演进方向

为了保持插件轻量、稳定，我们在当前版本（`v0.4.0`）有意把以下方向留在包外，作为后续演进空间：

- **仅覆盖主会话**：子代理会话本身已具备天然的分支隔离能力，不接入 ACC，交由宿主原有机制管理。
- **不做权重微调与外部无损召回**：ACON 式的离线摘要指南优化、ACM 式的外部存储与 `query_memory` 召回，以及 CompAct-Bench 式的 25% / 50% / 75% 断点续跑回归评测，均列为后续探索方向。

## 安装方式

> 适用环境：DSH `>=0.3.0-rc.2 <0.4.0`

### 方式一：从 npm 安装（推荐）

```sh
dsh plugin add dsh-active-compression
```

### 方式二：通过 GitHub 仓库地址安装

```text
https://github.com/a1398394385/dsh-active-compression
```

将插件安装并挂载到你的 DSH Profile 根目录后，打开 **设置 → ACC 压缩**，即可按 Preset 一键切换 **交给 ACC**（或随时 **恢复原生**），并按需调整档位与预算参数。

### 方式三：直接交给 AI 帮你安装

把下面这段提示词直接发给你的 AI 编程助手（如 DSH、Claude Code、Cursor 等），让它自动完成拉取、构建、挂载与校验：

```text
请帮我在当前的 DSH（DeepSeek Harness）环境中安装并启用 dsh-active-compression 插件：

1. 从 GitHub 仓库获取插件：[https://github.com/a1398394385/dsh-active-compression](https://github.com/a1398394385/dsh-active-compression)
2. 检查当前 DSH 版本是否满足 >=0.3.0-rc.2 <0.4.0，按项目配置安装依赖并在需要时执行构建（pnpm install && pnpm run build）。
3. 将 dsh-active-compression 挂载到我的 DSH Profile 根目录，同时保留 @deepseek-ai/dsh-compaction-basic 作为原生兜底引擎。
4. 告诉我如何在「设置 → ACC 压缩」中将目标 Preset 切换为 ACC 接管（或在征得我确认后，直接将目标 Preset 的 compaction-basic 设为 auto: false 并禁用 dsh-command-compact）。
5. 验证插件能够正常加载、无报错，并汇总改动的文件路径。
```

## 参考论文与延伸阅读

完整的 15 篇论文全景对比与分阶段架构分析请参阅：[agent-context-compaction-landscape.md](agent-context-compaction-landscape.md)。本插件核心参考了以下研究：

- **SelfCompact** — *Self-Compacting Language Model Agents* (`arXiv:2606.23525`, NeurIPS 2026)
- **Focus** — *Active Context Compression: Autonomous Memory Management in LLM Agents* (`arXiv:2601.07190`)
- **CAT / SWE-Compressor** — *Context as a Tool: Context Management for Long-Horizon SWE-Agents* (`arXiv:2512.22087`)
- **AgentFold** — *AgentFold: Long-Horizon Web Agents with Proactive Context Management* (`arXiv:2510.24699`)
- **OpenHands Condensation** — All-Hands AI (2025)
- **CompactionRL** — *Reinforcement Learning with Context Compaction for Long-Horizon Agents* (`arXiv:2607.05378`)
- **ACM** — *Agentic Context Management for Long Horizon Tasks* (`arXiv:2607.23809`)
- **CompAct-Bench** — *Evaluating Working Context Compression for Long-Horizon Agents* (`arXiv:2611.25673`)

## 输入框压缩挂件

Web 端内置一个可选的“压缩数据”挂件，位于输入框右侧：

- 展示当前会话的上下文占比、实测优先的累计释放、压缩总次数，以及普通 / 强力与平均摘要指标（强制不单列；存在强制记录时在总次数旁显示感叹号，悬停显示强制次数）。0.7.1 起挂件只保留普通、强力、平均摘要三项指标，不再统计或展示已移除的自动小刀。
- 展示逐次压缩记录：有实测 `promptDropTokens` 时完全不显示估算净释放或估算压缩后值，区间后值按 `tokensBefore − promptDropTokens` 折算，降幅按 `promptDropTokens / tokensBefore` 计算并以负百分比 `−xx.x%` 显示，实测值以小号绿色 `↓` 展示；只有实测缺失时才回退 `≈−` 估算，回退百分比同样带负号。另列出折叠 / 保留块、摘要 tok、重读、缓存保持率。
- 折叠记录带无损归档统计时，在指标下显示“墓碑归档 N 条 · 无损可回取 / 原始 X → 墓碑 Y / 少占 Z”总览条；对应压缩记录显示“墓碑 N”标签。无归档的旧记录不显示该条。
- 后台预热并约每 10 秒刷新共享缓存，打开弹窗直接读取缓存；手动刷新会强制读取最新 `overview()`。
- 展示当前会话专属 Markdown 检查点的大小、精确字节与更新时间。已落盘时只提供“直接打开”“打开文件夹”两个图标按钮，不暴露文件名或路径；未落盘时不显示路径。
- 常驻百分比使用 DSH 次级字号变量；展开弹窗声明独立的 13px 基准字号与行高，不随全局字体放大而溢出。正向绿色随宿主主题切换：亮色 `#4B9D6E`、暗色 `#7ED2A9`（依据 `body[data-ds-dark-theme]`）；支持中英文和窄屏。

设置页“ACC 压缩 → 计量与作用域”的 **覆盖 DSH 官方挂件**（`overrideOfficialDock`，默认开启）位于“思考块模式”上方。开启时用 ACC 挂件替换并隐藏 DSH 内置上下文挂件；关闭时 ACC 挂件不渲染，恢复官方挂件。该配置同样可在 `cordis.patch.yml` 的 `active-compression.config.overrideOfficialDock` 中设置。

挂件源码位于 `src/client/acc-dock.ts`；检查点元数据与系统打开动作由 `src/dock-host.ts` 通过受信任的同源路由提供，Host 只 `stat` 会话专属文件，不读取或返回 Markdown 正文。

## 两层上下文压缩

ACC 0.7 在 normal/strong 摘要之外增加无损工具归档；0.7.1 起已彻底移除自动小刀层：

1. **无损工具归档（`losslessToolArchive`，默认开启）**
   - `compress_context` 折叠工具结果前，把长度 ≥512 字符的原始工具文本用 zstd 写入本地 SQLite 账本；surface 上保留调用并留下 `[已归档] #id tool … sha256:…` 墓碑。
   - 账本 schema、墓碑格式与 `context-tomb-stone` 兼容；默认位于 `%LOCALAPPDATA%\context-tomb-stone\ledger.sqlite`，可用 `ACC_TOMBSTONE_DB` 或 `ACC_TOMBSTONE_HOME` 改位置，外部 `ctm list/show` 可读取。
   - 只读工具 `read_archived_tool(id, query?, startLine?, maxLines?)`：仅能读取当前会话的归档原文。只传 `id` 时逐字节返回整份原文；`query` 依次尝试精确短语、±2行全词、部分词并明确披露匹配强度；`startLine/maxLines` 返回带行号的切片，越界会钳制并说明；恢复正文包裹在不可信数据信任框内并转义伪造分隔符。它不压缩、不重写历史；强制轮仍只允许 `compress_context`。`toFile` 暂未实现（评审建议 P2、默认关）。
   - 归档写入失败时本次压缩在提交前失败（`ACC_ARCHIVE_FAILED`），不会静默丢弃工具原文。
   - 压缩记录持久化 `archivedToolCount / archivedRawBytes / archivedTombBytes`（旧日志可缺省）；挂件据此聚合显示墓碑总览条与逐条墓碑标签。
   - 源码 `src/tombstone.ts`，最小归档实现来自 MIT 许可的 context-tomb-stone。
2. **模型 normal/strong/forced 摘要**
   - 保持原有语义压缩与检查点规则。若同时存在 CTM 独立插件，应先让工具结果墓碑化再做摘要；ACC 自身的归档步骤已内置这一顺序。

无损归档开关位于设置页“压缩预算”顶部，也可在 `cordis.patch.yml` 的 `active-compression.config.losslessToolArchive` 设置。Host 每次工具执行/pre-step 都重新解析 volatile 包装，保存后下一次压缩立即生效，无需重启 DSH；`read_archived_tool` 始终保留用于读取既有账本，即使关闭新归档。

**0.7.1 彻底移除自动小刀。** 删除 `src/micro.ts`、`runMicroCut` 及请求前触发钩子；配置 schema/解析、提示词、投影方法枚举、统计分支、挂件 KPI/历史标签/样式和设置页字段全部不再包含小刀。升级后 `microCut` 不再是可开启的实验选项；已有 profile 若保留旧键，它只是被 schema 忽略的历史配置。依据：上游作者评审明确拒绝自动改写前缀；LazySweep（arXiv:2612.28038）指出缓存读价与写溢价不能靠固定 0.1× 前瞻可靠预测，高频重写可能反增输入账单。**0.7.2 兼容修正：** 历史日志里已经存在的 `method: "micro"` 记录只在读取边界被兼容接受，用于旧会话加载与只读审计；不会重新触发、创建或展示为新的自动小刀功能。

### Phase 0：审计口径、只读取回与 Fresh 影子评估

- **决策—请求关联**：新的压缩记录可保存 `decision {turn, step, anchorSeq}`；统计的 `promptDropTokens` 只比较同决策锚点与首个有效后续请求，历史记录完全没有显式锚点时取记录前最近有效 usage；显式 `anchorSeq:null` 不再回退借用旧 `compress_context` 调用。`extra*` 只计同次压缩决策的 `context_status` / `compress_context` 调用及其后一请求。`requestsAfter` / `avoidedTokens` 截到下一次 ACC 改写为止，仍是毛估算而非增量账单。
- **整体缓存口径**：overview 新增 `cache`（日志可见口径）：总输入、未缓存/缓存读/写/输出、整体加权命中率、请求算术均值、含 ACC 边界的同路由相邻复用率、ACC 边界首请求数与未缓存输入。挂件历史行的“缓存”改为“稳态缓存”，因为它沿用 `prefixRetention`（跳过压缩边界），不代表整体。
- **Fresh 影子评估（`freshShadow`，默认 false，仅配置）**：只观察 `tool/result`，在内存中用 Unicode码点/4代理量评估 4,096/8,192 两档与 `≤3072`、`≤原文37.5%` 两种预算；仅试算终端严格重复行折叠与搜索目录保留，不调用模型、不写 surface、不归档、不改事件；`context_status` 末尾显示只读 `Fresh shadow diagnostic`。重启清零，代理量不是实收 token，不用于自动改写或费用结算。
- 0.7.1 根据后续作者评审与论文证据已从代码、配置、提示词、统计与界面彻底删除小刀，而非仅切换默认值；不调整档位、不启用任何有损 Fresh 替换。跨存储故障注入、真实同任务 A/B 与任务质量盲评仍未完成。

### 0.8.0：确定性工作账本、摄取时外置与归档来源索引

- **确定性工作账本（`workLedger`，默认开启，无额外模型调用）**：`compress_context` 在模型摘要之后附加宿主从折叠事件中提取的有界事实：终端命令及退出码（只认显式报告；unknown 不推断为 0）、首条错误、常见测试/构建/类型检查状态、成功 edit/write/apply_patch 的文件。仅取本次折叠范围；strong 也会从不可变原始事件补齐旧事实。账本独立限额、脱敏为 best-effort，不替代原文、不声称完整记录所有操作；其字符完整计入 `summaryTokens`/`tokensAfter`，但模型摘要仍按原预算校验。
- **摄取时无损结构外置（`ingestExternalize`，实验性，默认关闭）**：只在新的大工具结果进入会话前处理单个 text 块，且原结果严格变短时才替换。先写同一 zstd 无损账本（reason=`acc-ingest`），再给模型小指针：稳定归档编号、原大小/行数、确定性结构摘要（JSON 字段/分布/异常行；搜索位置/first/风险行；文本首尾/风险行+原行号）与 `read_archived_tool` 精确恢复参数。绝不重写旧前缀或已缓存消息；已有 ACC 指针在后续压缩中保持编号、不二次归档。归档/规则异常 fail-open 回退原文；上游已 `Omitted`/`truncated` 的内容不宣称可无损恢复。摘要仍可能含敏感错误值，与原文一样按不可信数据处理，不作为脱敏保证。
- **归档结构索引与来源检索**：`search_archived_tools(query, maxResults?)` 仅在当前会话的保留归档上检索；归档原文按 Markdown 标题栈、代码围栏、逻辑行和超长行范围切成 ≤4,096 字符块，保存工具/来源行区间/heading/kind。独立 SQLite FTS 表使用词干 BM25 + trigram BM25 RRF 融合，短查询或不支持时回退子串扫描；返回匹配块、分数、来源定位及 `read_archived_tool(id,startLine,maxLines)` 参数。它不返回未框选原文、不扩为跨会话搜索；精确全文/切片仍由既有只读工具提供。
- 两个开关均在设置页“压缩预算”顶部并在 Host 热生效。默认仅启用确定性工作账本；摄取外置是有损于当前视图但可无损恢复的 opt-in 实验，不等同自动小刀；未引入自动前缀清扫或 Fresh 实际替换。

### 0.9.5（本地候选）：并发/旧清单/入站保真加固与普通压缩前缀/FIFO 配对保护

在不引入新算法、不改变任何默认配置的前提下，移植作者上游 v0.8.1 中经对照评估适合本机 fork 的 5 项小机制（保留本机已有的 `post-execute` 摄取外置、工作账本、`warmHandoff`、`mediaArchive` 和 0.9.4 强压全候选清理逻辑）：

- **并发/嵌套守卫与未落盘结果保护**（第一批）：`compress_context` 若嵌套调用（`parent`/`rootCallId` 不匹配）或与同一 assistant 步骤的其他工具并行，均被 `tools.guard` 与 `runCompress` 双重拦截并抛 `ACC_CONCURRENT_COMPRESS`（强制轮原有 `ACC_FORCED_ROUND` 保持不变）；`planWrites` 对 `result === undefined`（工具结果尚未落盘，例如同批并发工具仍在执行）不再视为已离开 surface，避免提前删除调用壳导致迟到结果变成孤儿配对。
- **入站外置排除原始读写工具并设净省下限**（第一批）：`INGEST_EXCLUDED_TOOLS` 排除 `read/read_file/view/fs_read/str_replace_editor/write/edit/todo_write/job_kill/job_list` 及原有控制工具，避免 `read` 的大 JSON/长文本在开启 `ingestExternalize` 时被统计摘要替换而需二次取回；外置指针长度须不超过原文的 `INGEST_MAX_RETAIN_RATIO = 0.85`（15% 净省下限）。
- **普通压缩旧清单重验**（第一批）：`normal` 压缩提交前核对 `manifest.blocks` 是否仍在当前 `view.candidates` 中（防止上下文推进或用户热调大尾部保护区后旧清单把新保护区内的块压掉），任一块失效即整单拒绝（全有或全无，零写入、不消费清单）并抛 `ACC_MANIFEST_STALE`，提示调用一次 `context_status` 刷新整张清单后重试；`strong` 从当前 `view.candidates` 选块，不受旧清单误拦。
- **普通压缩左侧 KV 前缀保护**（第二批）：`normal` 下暂缓清理位于本轮首个业务改动之前、且与业务改动之间夹着保留业务节点的旧 `acc-hint` 与纯旧残桩调用壳，避免摘要宿主前移到保留块之前破坏已缓存的左侧前缀；这些延后项可由后续 `strong`（仍保持 0.9.4 的全候选/全提示清理语义）回收。纯残桩壳位于主改动之后或之间只夹其它 hint/残桩时照常清理。
- **FIFO 工具配对**（第二批）：新增 `pairToolEntries` 按 surface 顺序一对一 FIFO 绑定 `tool-call` 块与结果，替代按 `toolCallId` 字符串建 Map 的覆盖式查找，避免宿主允许跨 turn 重复 `toolCallId` 时删错调用壳、留下孤儿 live 结果；调用↔结果配对移除判定统一改用该双向映射。

验证：本机 DSH `0.4.0-alpha.1` 依赖下 `tsc -b` 通过，Vitest 全量 **31 文件 / 244 项全部通过**（第一批新增 8 项，第二批新增 3 项）。本候选包在隔离干净目录基于提交加既有 DSH0.4 `agent/request-finish` 兼容改动构建；已安装到 desktop 并重启运行，随后独立测试会话完成 T1–T8 与长会话离线回放专项验收（0 个插件逻辑缺陷，见 `D:\temp\20261225\ACC-0.9.5更新测试报告.md`）。

> 构建顺序说明（clean checkout）：全新解压、尚无 `lib/` 目录时，请先执行 `node scripts/build.mjs`（或 `pnpm run build`），不要先直接跑裸 `tsc -b`：`scripts/build.mjs` 会先把 `generated/*` 预生成声明拷入 `lib/`，再执行 `tsc -b` 与 Host/Client 打包；若跳过这一步直接跑裸 `tsc -b`，`src/client/index.ts` 通过包名引用的 `dsh-active-compression/remote`（指向 `./lib/typert.remote-client.d.ts`）会因声明尚未就位而报 `TS2307`。预拷 `generated/*` 到 `lib/` 后或直接执行 `build.mjs` 后再跑 `tsc -b` 均通过。

### 0.9.4（本地候选）：长会话强压与提示/残桩累积修复

真实长会话 `session-dd251877…` 曾出现第 11 次压缩（forced strong）记录仅从 732,548 降到 570,332（provider 实报 prompt 从 730,204 降到 551,878，仅 −24.4%，随后几分钟又回升到 644,140）。对原始日志做宿主 `foldSurface` + ACC 投影重放后确认三个叠加原因：单次只压当轮 manifest 一页（333 块，而候选区约有 1,675 块）；自定义无损墓碑在部分保留时留下的调用壳与残桩不再进候选、且旧逻辑永不整组清理；`acc-hint` 不计入候选块，强压提示携带完整清单（单条可达约 29K 字符）却长期留在摘要之后。

- **strong/forced 压全部非 keep 候选**：不再受当轮 `manifestRenderBudget` 页大小限制；`keep` 中块与保护尾仍保留。normal 仍按当轮 manifest 处理。
- **每次压缩清理 `acc-hint`**：normal 与 strong 都在提交压缩批次时把 surface 上的旧 `acc-hint`（含压缩前刚注入的大清单提示）一并移除；下一 pre-step 会按需生成新提示。原始日志事件不被删除，完整历史仍可审计。
- **整组移除无存活结果的工具调用组，摘要保留紧凑账本区间索引**：当一个调用的所有结果都被折叠（或只剩非保护旧残桩）且组内结果均不在保护集合时，调用方与对应结果整组离开 surface，不再留下永久不可选的调用壳和墓碑消息。摘要自动追加有界 `Folded archive index`（连续 ID 写成闭区间 `1-7`，上限约 6,000 字符，超出明确披露未列出 ID 数并指引 `search_archived_tools`），用 `read_archived_tool {"id":N}` 按编号恢复原件。只要组内仍有一个 live 结果保留，调用方和结果仍按原工具配对保留残桩；保护尾残桩不被顺手清理。
- **`tokensAfter` 改为精确投影消息差**：逐条计算被移除节点、提示、重写、残桩与新摘要（含索引/账本/图像索引信封）的净消息 token 差，不再用“块和 − 旧摘要 + 新文本”的漏算公式；`minCompress` 成功门槛仍按毛压缩工作量衡量。

**离线回放验证（只读副本，不改原会话）**：在上述真实会话 #11 后状态（本地消息估算 416,358 token、24 条 hint / 37,113 token、1,076 个残桩、627 条纯 tool-call assistant / 164,554 token）上执行新计划，官方投影与 ACC 折叠状态完整性、工具配对检查全部通过，`tokensAfter` 与实际消息差完全一致：
- 连续两次 normal：第一次选 manifest 的 306 块，消息 token 降至 **62,927**，hint 清零、残桩降至 150；第二次降至 **30,189**（累计 −92.7%）。
- 一次 strong（keep=[]）：选择全部 456 个候选并合并冻结区，消息 token 降至 **26,729**（−93.6%），hint 与残桩均清零（保护尾的正常对话与工具对不受影响）。

历史会话日志中的旧 hint 和旧残桩不会被后台悄悄改写；升级到包含本修复的版本并重启后，该会话在**下一次实际执行 ACC 压缩**时由新逻辑清理。本候选命名为 `0.9.4` 是为了与本机已安装的 `0.9.3`（含 DSH0.4 `agent/request-finish` 溢出事件兼容）区分；候选保留该0.4兼容改动，并在独立 `DSH 0.4.0-alpha.1` 依赖环境完成测试与打包验证。

### 0.9.0：缓存感知后台 handoff 草稿与折叠图像引用恢复

- **后台温缓存 handoff 草稿（`warmHandoff`，实验性，默认关闭）**：通过宿主 `llm/stream` 只读捕获真实主循环请求（不修改、不消费其流）；仅在正常回合结束且快照已进入 L2 压力带、上次捕获路由与用量锚点一致时，最多单飞一次后台请求。该请求复用原请求的 provider/model/reasoning/system/tools/toolHistory/temperature/sessionId 与完整消息前缀，只在末尾追加最终 assistant 回复和一条明确的纯文本 handoff 指令，使用独立取消信号与显式 `acc-warm-handoff` purpose。成功且 `finish=stop`、无工具调用才把候选保存在内存（TTL 10 分钟）；错误/中止/工具调用/非 stop/路由变化/关闭开关均丢弃。后台调用会产生额外输入与输出费用，不保证 provider 实际命中缓存，也不写会话事件或自动压缩。`context_status` 仅显示候选可用性与元数据，不注入正文；模型必须显式调用 `compress_context({usePrepared:true,keep:[...]})` 才提交。runtime 只允许 normal 方法、同路由、未过期且草稿 `baseSeq` 覆盖全部选中块；strong/forced 或覆盖不足直接拒绝，普通显式 `summary` 流程不变。任何成功压缩都会让旧候选失效。
- **折叠图像稳定引用（`mediaArchive`，实验性，默认关闭）**：折叠含图片的消息前，仅把 DSH 不可变 `ImageAttachmentRef` 与尺寸/字节/来源 seq 元数据写入同账本独立 `acc_archived_images` 表，按会话幂等去重，不复制或改写原图字节。摘要末尾附宿主生成的 `Archived images` 索引（最多直接列 12 张，其余披露数量，文件名清洗控制字符）；新增只读 `read_archived_image(id)` 按当前会话返回元数据并重新渲染原图 attachment，工具说明和文本明确图像是不可信历史数据。旧附件引用仍由 DSH attachment store 持久化；不跨会话读取、不转写 OCR、不把原图改成文字摘要。
- 两项均可在设置页“压缩预算”顶部热切换，默认关闭。0.8.0 原有工作账本仍默认开启；没有引入自动清扫、额外默认模型调用、学习式压缩器或第三方代码。真实费用收益、provider 命中率与图像召回后的任务收益仍需实测。

### 0.9.1：warmHandoff 输出上限与提示词修复（候选，不改变默认）

- **问题**：后台 warm 请求的 `maxTokens=1200` 同时包含隐藏推理 token；真实沙箱样本中两次 `stop=length` 请求的 reasoning 分别为 818/853，仅给可见 handoff 留下 382/347 token 就被截断并被安全丢弃。
- **修复**：保持原请求前缀逐对象不变（不改 system/tools/messages/路由），只在尾部指令中明确“简洁、约 500 token 内的短条目 handoff”；`maxTokens` 改为按 `summaryBudgetMax` 推导（草稿目标 200–600 token + 隐藏推理余量 1500，硬顶默认 2400，仍可由 `WarmHandoffDeps.maxTokens` 覆盖）。`collectWarmDraft` 仍严格要求 `finish=stop` 且无工具调用，`stop=length` 仍丢弃；新增仅含原因/token 计数、不含草稿正文的有界 `WarmHandoffManager.diagnostics()`（最多 32 条）。`warmHandoff` 仍默认关闭。

### 0.9.2：ingestExternalize 门槛按类型保守化（不改变默认关闭）

- **P2 实测问题**：沙箱 3 类输出 ON/OFF 对照中，49.7k 字符大 JSON 外置净省 65,036 tokens / 15,394ms（避免原文膨胀触发 forced strong 强压）；但 16.7k 搜索输出净增 16,163 tokens / 2,050ms、40.8k 长日志净增 12,298 tokens / 14,448ms——指针摘要未含精确答案导致模型多次 `read_archived_tool`，额外轮次重发上下文成本超过替换节省。日志时间戳行 `2026-12-23T12:00:01` 被旧解析误判为 `file:line:body` 搜索命中，DSH grep 输出 `Found N matches` + `Line N:` 又不被旧解析识别而退化为 text-evidence。
- **修复**：`src/ingest.ts` 识别宿主 grep 输出格式并拒绝时间戳伪命中；`ingestExternalize` 新增按输出类型的默认门槛——结构化 JSON 用 `ingestMinChars`（默认 8192 字符），搜索大纲/普通文本用 `ingestTextMinChars`（默认 49152 字符），两者均可在设置页调整且全局取较高门槛（volatile、空值回退内置默认）。指针恢复提示补充“优先用聚焦 query 或小 slice，避免整段重读”。安全边界保持不变：只处理新返回的大单个文本结果，摘要+指针严格更短才替换，不改旧前缀；已有指针、上游 truncated/Omitted 不处理，归档失败回退原文，不增加模型调用或自动前缀清扫。
- **测试**：新增 grep 格式识别、时间戳不误判、类型门槛/自定义覆盖/全局下限、指针提示、配置默认值与集成阈值测试；全量 Vitest 与正式构建见提交记录。

## 第三方代码与版权声明

本项目包含基于以下 MIT 许可开源项目独立改写的部分，完整许可证原文见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)：

- **上游 ACC 基线与评审**：[a1398394385/dsh-active-compression](https://github.com/a1398394385/dsh-active-compression)，Copyright (c) 2026 帅麾（GitHub @a1398394385，提交亦署名 Mr.XYS），MIT。本 fork 的 0.7.1 审计、里程碑状态守卫与移除小刀的决策参考其公开评审和主分支。
- **研究归属（不包含代码）**：dsh-context-compression-improved（WilliamShi666 / drscrewdriver，MIT）与 dsh-prime-memory（drscrewdriver，MIT）仅作为比较研究，具体归属见第三方声明。
- **无损工具归档**（`src/tombstone.ts`：最简账本、zstd 原文、墓碑格式与取回兼容）：来自 [Lng-ux/context-tomb-stone](https://github.com/Lng-ux/context-tomb-stone)（Copyright (c) 2026 Lng-ux）。

自动小刀及原 dsh-live-compact-x / dsh-live-compact 衍生代码已在 0.7.1 全部删除，不再随包分发；其历史版权曾记录在仓库历史版本中。ACC 自身其余代码同样采用 MIT 许可；上游版权声明仅适用于相应衍生部分。

## License

MIT
