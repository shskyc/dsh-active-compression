# dsh-active-compression

![dsh-active-compression](assets/banner.png)

[English](README.en.md) | 中文

**让长程智能体自己决定“何时压缩、保留什么、折叠什么”——面向 DSH（DeepSeek Harness）的模型驱动上下文主动压缩插件。**

https://github.com/user-attachments/assets/b121cb75-1f31-44b8-a7a1-663dd220fe6e

## 我们做了什么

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

- 展示当前会话的上下文占比、实测优先的累计释放、压缩总次数，以及小刀 / 普通 / 强力与平均摘要指标（强制不单列；存在强制记录时在总次数旁显示感叹号，悬停显示强制次数）。
- 展示逐次压缩记录：有实测 `promptDropTokens` 时完全不显示估算净释放或估算压缩后值，区间后值按 `tokensBefore − promptDropTokens` 折算，降幅按 `promptDropTokens / tokensBefore` 计算并以负百分比 `−xx.x%` 显示，实测值以小号绿色 `↓` 展示；只有实测缺失时才回退 `≈−` 估算，回退百分比同样带负号。另列出折叠 / 保留块、摘要 tok、重读、缓存保持率。
- 折叠记录带无损归档统计时，在指标下显示“墓碑归档 N 条 · 无损可回取 / 原始 X → 墓碑 Y / 少占 Z”总览条；对应压缩记录显示“墓碑 N”标签。无归档的旧记录不显示该条。
- 后台预热并约每 10 秒刷新共享缓存，打开弹窗直接读取缓存；手动刷新会强制读取最新 `overview()`。
- 展示当前会话专属 Markdown 检查点的大小、精确字节与更新时间。已落盘时只提供“直接打开”“打开文件夹”两个图标按钮，不暴露文件名或路径；未落盘时不显示路径。
- 采用 DSH 次级默认字号与宿主字体；正向绿色随宿主主题切换：亮色 `#4B9D6E`、暗色 `#7ED2A9`（依据 `body[data-ds-dark-theme]`）；支持中英文和窄屏。

设置页“ACC 压缩 → 计量与作用域”的 **覆盖 DSH 官方挂件**（`overrideOfficialDock`，默认开启）位于“思考块模式”上方。开启时用 ACC 挂件替换并隐藏 DSH 内置上下文挂件；关闭时 ACC 挂件不渲染，恢复官方挂件。该配置同样可在 `cordis.patch.yml` 的 `active-compression.config.overrideOfficialDock` 中设置。

挂件源码位于 `src/client/acc-dock.ts`；检查点元数据与系统打开动作由 `src/dock-host.ts` 通过受信任的同源路由提供，Host 只 `stat` 会话专属文件，不读取或返回 Markdown 正文。

## 三层上下文压缩

ACC 0.7 在 normal/strong 摘要之外增加两个互补层次：

1. **无损工具归档（`losslessToolArchive`，默认开启）**
   - `compress_context` 折叠工具结果前，把长度 ≥512 字符的原始工具文本用 zstd 写入本地 SQLite 账本；surface 上保留调用并留下 `[已归档] #id tool … sha256:…` 墓碑。
   - 账本 schema、墓碑格式与 `context-tomb-stone` 兼容；默认位于 `%LOCALAPPDATA%\context-tomb-stone\ledger.sqlite`，可用 `ACC_TOMBSTONE_DB` 或 `ACC_TOMBSTONE_HOME` 改位置，外部 `ctm list/show` 可读取。
   - 只读工具 `read_archived_tool(id, query?, startLine?, maxLines?)`：仅能读取当前会话的归档原文。只传 `id` 时逐字节返回整份原文；`query` 依次尝试精确短语、±2行全词、部分词并明确披露匹配强度；`startLine/maxLines` 返回带行号的切片，越界会钳制并说明；恢复正文包裹在不可信数据信任框内并转义伪造分隔符。它不压缩、不重写历史；强制轮仍只允许 `compress_context`。`toFile` 暂未实现（评审建议 P2、默认关）。
   - 归档写入失败时本次压缩在提交前失败（`ACC_ARCHIVE_FAILED`），不会静默丢弃工具原文。
   - 压缩记录持久化 `archivedToolCount / archivedRawBytes / archivedTombBytes`（旧日志可缺省）；挂件据此聚合显示墓碑总览条与逐条墓碑标签。
   - 源码 `src/tombstone.ts`，最小归档实现来自 MIT 许可的 context-tomb-stone。
2. **自动小刀（`microCut`，默认开启）**
   - 在上下文超过 `max(24k, l1×45%)`（1M 窗口 l1=30% 时约 135k）且未到 L3 时，由 Host 自动把靠后的 8k–32k 旧对话段替换为一张本地确定性提取卡；不调用模型。
   - 卡片刻意有损：优先保留用户约束、决定、报错、路径、命令、数字事实与待办，并受 3200 字符预算限制。
   - 成本守卫吸收 `dsh-live-compact-x`：至少 8k 净收益；缓存重写回本 ≤8 个模型请求（命中价按 0.1× 计）；两次小刀之间至少新增 30k 对话 token；只切受保护尾部之前、最后一个摘要之后的连续旧块。
   - 小刀记录为 `method: "micro"`，不增加普通/强力/强制计数，也不代替模型在 normal/strong/forced `compress_context` 前写会话检查点。它使用 `acc/compress` 同一写入组与投影，后续 normal/strong 可继续整理。
   - 源码 `src/micro.ts` 与 `src/runtime.ts::runMicroCut`。
3. **模型 normal/strong/forced 摘要**
   - 保持原有语义压缩与检查点规则。若同时存在 CTM 独立插件，应先让工具结果墓碑化再做摘要；ACC 自身的归档步骤已内置这一顺序。

两个开关位于设置页“压缩预算”顶部，也可在 `cordis.patch.yml` 的 `active-compression.config.losslessToolArchive` / `microCut` 设置。Host 每次工具执行/pre-step 都重新解析 volatile 包装，保存后下一次压缩或小刀判定立即生效，无需重启 DSH；`read_archived_tool` 始终保留用于读取既有账本，即使关闭新归档。`context_status` 末尾会附带 `Micro-cut diagnostic`，说明最近一次自动小刀是 below-threshold、blocked、no-candidate、rejected:growth/payback/net-gain 还是 triggered。原 `dsh-live-compact-x` 的中刀（卡片合并）与整套预设接管未并入；大刀由 ACC strong 保留。

### Phase 0：审计口径、只读取回与 Fresh 影子评估

- **决策—请求关联**：新的压缩记录可保存 `decision {turn, step, anchorSeq}`；统计的 `promptDropTokens` 只比较同决策锚点与首个有效后续请求，历史记录缺显式锚点时取记录前最近有效 usage。自动 micro 不再借用旧的 `compress_context` 调用；`extra*` 只计本次手动压缩的 `context_status` / `compress_context` 锚点及其后一请求，自动 micro 不计调用成本。`requestsAfter` / `avoidedTokens` 截到下一次 ACC 改写为止，仍是毛估算而非增量账单。
- **整体缓存口径**：overview 新增 `cache`（日志可见口径）：总输入、未缓存/缓存读/写/输出、整体加权命中率、请求算术均值、含 ACC 边界的同路由相邻复用率、ACC 边界首请求数与未缓存输入。挂件历史行的“缓存”改为“稳态缓存”，因为它沿用 `prefixRetention`（跳过压缩边界），不代表整体。
- **Fresh 影子评估（`freshShadow`，默认 false，仅配置）**：只观察 `tool/result`，在内存中用 Unicode码点/4代理量评估 4,096/8,192 两档与 `≤3072`、`≤原文37.5%` 两种预算；仅试算终端严格重复行折叠与搜索目录保留，不调用模型、不写 surface、不归档、不改事件；`context_status` 末尾显示只读 `Fresh shadow diagnostic`。重启清零，代理量不是实收 token，不用于自动改写或费用结算。
- 本阶段不默认关闭 micro、不调整档位、不启用任何有损 Fresh 替换；跨存储故障注入、真实同任务 A/B 与任务质量盲评仍未完成。

## 第三方代码与版权声明

本项目包含基于以下 MIT 许可开源项目独立改写的部分，完整许可证原文见 [THIRD_PARTY_NOTICES.md](./THIRD_PARTY_NOTICES.md)：

- **自动小刀策略**（`src/micro.ts`：刀长、净收益、缓存回本、增长门槛、局部提取卡思路）：来自 [Raysnows/dsh-live-compact-x](https://github.com/Raysnows/dsh-live-compact-x)（Copyright (c) 2026 Raysnows）；该项目衍生自 [Tranquillitatis-Lab/dsh-live-compact](https://github.com/Tranquillitatis-Lab/dsh-live-compact)（原作者 MerkyorLynn，Copyright (c) 2026 MerkyorLynn）。
- **无损工具归档**（`src/tombstone.ts`：最简账本、zstd 原文、墓碑格式与取回兼容）：来自 [Lng-ux/context-tomb-stone](https://github.com/Lng-ux/context-tomb-stone)（Copyright (c) 2026 Lng-ux）。

ACC 自身其余代码同样采用 MIT 许可；上游版权声明仅适用于相应衍生部分。

## License

MIT
