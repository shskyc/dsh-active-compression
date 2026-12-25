# ACC 本地分支技术文档（`feat/lossless-archive-microcut`）

> 本目录是面向**当前本地分支源码**编写的完整、自洽的技术文档集。它替代已删除的旧时点记录 `upstream-main-and-papers-20261223.md`，也纠正了根目录 `README.md` 中部分早于后续改动而略微滞后的描述（例如 `STATUS_DESCRIPTION` 的清单豁免句与 strong 全候选实现的差异、`L1` 不自动注入提示、4 个未提交 DSH 0.4 兼容文件的状态等）。
> 所有配置默认值、表名、公式、错误码和流程都以本分支源码为准，关键段落标注了源码文件路径和行号位置。

---

## 1. 当前分支定位与代码基线

- **仓库**：`D:\gitclone\dsh-active-compression`（fork 自上游 `https://github.com/a1398394385/dsh-active-compression`）。
- **分支**：`feat/lossless-archive-microcut`；本文档集的代码基线提交为 **`8af602c`**（`docs(acc): clarify all-or-nothing stale manifest refresh and clean build order`），本文档集自身以 **`4fbca0b`**（`docs(acc): add comprehensive local-branch documentation set`，2026-12-26）提交。**当前分支 HEAD 为 `4fbca0b`**，它相对 `8af602c` 仅新增/调整文档，`src/` 与 `package.json` 完全未变，故文档中的代码行号与实现细节仍以该代码基线为准。
- **谱系**：本分支自上游 **`v0.5.3`（`01a5d56`）** 分叉，**从未 merge** 上游 `v0.7.0`、`v0.8.0`、`v0.8.1` 提交；吸收上游特性（如 PR #3 启发的缓存/锚点统计、PR #4 启发的提示/残桩治理、v0.8.1 五项小机制）均为本地独立实现或适配移植，并在若干核心点上与上游有意分化：
  - **删除**了自动小刀（`microCut`），只保留模型主动 `normal` / `strong`（含 `forced`）压缩，外加对历史 `micro` 记录的只读 schema 兼容；
  - **`strong` 压当前全部非 `keep` 候选块**（上游 `strong` 只压当轮 `manifest.blocks` 单页）；
  - 本地账本为 **CTM 兼容的 SQLite + zstd 外部账本**（默认开）+ `read_archived_tool` / `search_archived_tools`（上游为 `session.readEvents` 日志 + `recall_archived_tool`，默认关）；
  - 保留 `milestoneSteps` 里程碑带内提醒与强制写 Markdown checkpoint 流程（上游 v0.8.1 改为四层提醒、删了 `milestoneSteps`）；
  - 自有可选特性：`workLedger`（默认开）、`ingestExternalize`（默认关）、`warmHandoff`（默认关）、`mediaArchive`（默认关）、`imageCompression`（代码默认开，本机 profile 设为 false）和只读 `freshShadow`（默认关且不在 UI）。
- **工作区与已安装包状态（读代码时须知）**：
  - 工作区有 **4 个有意保留未提交的 DSH 0.4 兼容文件**：`package.json`（脏 `version: "0.9.3"`、依赖范围 `<0.5.0-0`、devDeps `0.4.0-alpha.1`）、`pnpm-lock.yaml`、`pnpm-workspace.yaml`、`src/index.ts`（把溢出监听由 `agent/request-error` 改为 `agent/request-finish`）。
  - **desktop 当前实际安装并运行的是 `0.9.5`**（由 `d7e6d7d` 的代码 + 上述 `src/index.ts` 的 `request-finish` 兼容 hunk + 包版本标为 `0.9.5` 构建打包），它已包含 `0.9.5` 全部逻辑，但**不含** `8af602c` 里那两处纯文案修改（`ACC_MANIFEST_STALE` 提示语补充和 README 构建说明）。
  - 详见 [07 分册 §6](./07-upstream-relation-and-history.md#6-当前未提交工作区改动与已安装-095-的关系开发必读)。

---

## 2. 分册索引

| 分册 | 内容概要 | 什么时候读 |
|---|---|---|
| [**01 · 架构总览与压缩核心**](./01-architecture-and-compaction.md) | 与原生压缩接管分工；日志 / surface 投影 / 易失运行态三层存储；`rebuild` 短号与 `expect` 批次完整性 / `broken`；候选、冻结区与保护尾精确算法；FIFO 配对；锚点校准与 `totalTokens`；`normal` 与 `strong` 选集；`compressContext` 17 步校验顺序；`planWrites` 整组/残桩/rewrite/前缀保护/宿主摘要索引；`countedAsSuccess`；强制轮/overflow/原生 fallback 状态机；统计与缓存指标精确口径 | 想理解“一次压缩到底怎么算、怎么改 surface、为什么触发或不触发”时首先读 |
| [**02 · 完整配置项、单位换算与分档规则**](./02-configuration-and-tiers.md) | 全部 **35 个 `Config` 字段**完整对照表（schema 约束/默认值、`resolveConfig` 有效值、单位、热生效、UI 暴露）；`fixed` = K token ×1000、percent `Math.round` 与 fallback、L3 80% 硬顶、`zoneLimitTokens`、摘要预算公式；`liveConfigReader`/`plainConfig`；**UI 未暴露的 2 个字段**（`freshShadow`、`summaryDivisor`）；本机 desktop profile 当前实配值逐项对照 | 想改参数、排查某个参数为什么没生效或热调后为什么报错时读 |
| [**03 · 无损账本、取回、检索、工作账本与摄取外置**](./03-archive-ledger-and-ingest.md) | 账本路径解析优先级、Pragmas 与全部 SQLite 表 DDL（含 `ledger_fts` 无 UPDATE 触发器细节）、zstd 与 `sha256` 去重、墓碑模板、`last_read` 副作用；`read_archived_tool` 4 级匹配与信任框；`archive-index` 分块（Markdown 标题栈/代码围栏/行号）、word+trigram BM25 RRF K=60 与内存子串回退；`work-ledger` 提取/脱敏正则与边界/选取上限语义；`ingest` 三类 reducer、`8192`/`49152` 阈值、`0.85` 严格比较、probe 顺序、**19 个排除工具**、`post-execute` fail-open 与后续压缩保留指针 | 查归档怎么存、怎么搜、为什么某次大输出没被外置、工作账本数字准不准时读 |
| [**04 · 可选实验特性、多模态与只读 Fresh 影子**](./04-experimental-and-multimodal.md) | `warmHandoff`（捕获、L2/L3 `turn/end` 单飞触发、请求构造与 `maxTokens` 公式、TTL 10 分钟、接受条件、`usePrepared:true` 校验与消费/丢弃矩阵、额外费用风险）；`mediaArchive`（`acc_archived_images` DDL、摘要索引、`read_archived_image`）；`imageCompression` 请求图片目标预算钳制（只收紧不放宽、不热生效）；`freshShadow` 只读影子（2 个 reducer、阈值与诊断输出） | 想开启/排查 warm 草稿、原图重看、图片变体大小或 Fresh 影子时读 |
| [**05 · 模型工具契约、提示词注入与安全护栏**](./05-tools-prompt-and-guards.md) | 5 个工具精确参数/默认值/返回 JSON/错误码；`AgentToolRegistry` 按 Agent 挂载与 `isAccEligible`；常驻系统提示 `acc:context-budget`（order 8900、落盘去重、不被 ACC 折叠）全文 6 部分精解；pre-step 提示注入与 `hint.ts` 固定文案（L1 不自动发提示、`renderEphemeral` 也持久落盘）；guard 与 `runCompress` 并发/强制护栏（模型只看到 reason 文本）；接管/释放/卸载边界；**19 个 `ACC_ERROR_CODES` 全表**与非 ACC 错误形态 | 写测试、排查模型调工具报错、理解提示词和护栏约束时读 |
| [**06 · 客户端挂件、工具卡、设置页与 Remote**](./06-client-ui-and-remote.md) | 浏览器入口与 inject；`conversation.composer.dock` 挂件外观与 DOM 隐藏官方圆环机制、Hero/KPI（3 列，无小刀）、墓碑条、历史项字段、10 秒后台轮询与刷新缓存策略、Markdown 检查点状态卡；`/context-dock/api` 两个路由（只查元数据不读正文、loopback/Origin 信任检查）；`CompressToolCard` / `StatusToolCard`；设置页三种配置通道、5 组 25 行 + 8 单位字段对照表、Preset 卡；历史记录分页（10 条/页、筛选、重置/夹取规则）；Remote `overview` 与 `setPresetsAccEnabled` | 改 UI、挂件、设置页或 Remote 接口时读 |
| [**07 · 与上游的关系、分支谱系、版本演进与研究决策依据**](./07-upstream-relation-and-history.md) | Git 分叉拓扑与 `v0.5.3` merge-base、两点 diff 阅读陷阱；版本同名（本地 `0.8.0` vs 上游 `v0.8.0`）与 PR #1/#3/#4 关系；本地与上游 `v0.8.1` 全维度机制对照；0.9.5 移植 5 项与不移植 4 类的原因；从分叉到 `0.9.5` + `8af602c` + `4fbca0b`（纯文档提交）逐版本提交哈希演进；**21 篇论文全表（含不在根目录 landscape 中的额外 6 篇）**与 LazySweep / Complexity Trap / ARC / DTOC / 0.9.2 负结果等决策依据；未提交 4 文件与已装 `0.9.5` 对应关系；完整第三方版权归属 | 想知道“为什么和作者的不一样、某个版本号对应哪个提交、论文依据是什么、版权归属谁”时读 |
| [**08 · 构建、测试、打包、安装、回滚与排障手册**](./08-build-test-install-and-operations.md) | DSH 内置 Node/pnpm11 路径；`exports`/`files`/`dsh` 声明；`scripts/build.mjs` 5 阶段流水线（预拷 `generated`、rolldown、lightningcss、closure factory + styleBootstrap）与 clean checkout 先跑 `build.mjs` 的原因；tsconfig 结构与 Vitest 双 project（31 文件 244 项基线）；隔离干净目录打包流程；desktop 安装脚本与安装后 5 项验收；回滚步骤；**常见开发与运行排障大表**；账本只读运维与安全 | 要改代码、跑测试、打新包、安装、回滚或遇到异常现象时查 |

---

## 3. 常用任务速查导航

- **我只是想调阈值 / 开关某个功能**
  → 先看 [02 分册 §1.4 热生效表](./02-configuration-and-tiers.md#14-热重载生效范围标了-volatile--全部实时生效重点)（确认改完要不要重启）和 [02 分册 §5 当前 profile 实配](./02-configuration-and-tiers.md#5-本机-desktop-profile-实际配置对照2026-12-25-读取快照)。
- **模型报 `ACC_...` 错误，或工具执行被拒了**
  → 查 [05 分册 §6 19 个错误码表](./05-tools-prompt-and-guards.md#6-完整错误码参考19-个-acc_error_codes)；若错误文本里没有 `ACC_` 字符串（只有英文 reason），查 [08 分册 §8 排障表](./08-build-test-install-and-operations.md#8-常见排障大表)。
- **长会话强压之后还是很大，或表面残留很多提示/残桩**
  → 看 [01 分册 §6 选集差异](./01-architecture-and-compaction.md#normal-与-strong-的选集本分支与上游最大的区别之一) 和 [01 分册 §9 提示/强压生命周期](./01-architecture-and-compaction.md#9-强制轮提示升级overflow-与原生兜底状态机)。
- **归档原文去哪了，怎么用工具找回**
  → 看 [03 分册 §2–§3](./03-archive-ledger-and-ingest.md#2-精确精读-read_archived_toolsrcarchive-readts)（`read_archived_tool` 和 `search_archived_tools` 用法）和 [01 分册 §8.4 Folded archive index](./01-architecture-and-compaction.md#folded-archive-index归档区间索引生成规则)。
- **我要编译、测试、打候选包、安装或回滚**
  → 直接按 [08 分册](./08-build-test-install-and-operations.md) 的步骤执行，注意 `git add` 不要裹挟 4 个遗留未提交文件（如只是文档改动，显式 `git add -- docs README.md`）。

---

## 4. 与仓库内其它文档的关系

- **[`../README.md`](../README.md)（仓库根 README）**：面向插件市场/用户介绍设计理念、安装方式与版本亮点。里面部分历史小节（如早期 0.7.1 配置描述、`0.9.5` 安装状态描述）反映了写作当时的状态；凡根 README 与本 `docs/` 目录在**实现细节**上有出入时，以当前 `src/` 源码和本目录文档（均标注了具体源码行号）为准。本目录文档也已通过根 README 中的链接互相衔接。
- **[`../agent-context-compaction-landscape.md`](../agent-context-compaction-landscape.md)（根目录研究综述）**：上游/研究参考保留的 **15 篇 arXiv 论文**横向对比综述（针对上下文压缩学术全景，不是本分支实现手册）。另外 **6 篇**重要补充论文（LazySweep、Complexity Trap、Cache Engineering、Contexture、ARC、DTOC）不在该文件中，已完整收录在 [07 分册 §5](./07-upstream-relation-and-history.md#5-论文证据与外部项目研究对本分支设计决策的影响浓缩保留旧文档精华) 中。该根目录文件不在 `package.json` 的 `files` 白名单里（只随 git 仓库分发，不进 npm 包）。
- **[`../THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)（第三方版权与许可声明）**：法律归属唯一权威文件（在 `files` 白名单中，随包发布）；[07 分册 §7](./07-upstream-relation-and-history.md#7-版权与第三方归属third_party_noticesmd) 做了导读摘要。

---

## 5. 文档维护约定（改代码后同步检查）

当你修改了以下模块，请同步检查对应分册是否需要更新，保持文档与代码同寿命：

- 增删 `Config` 字段、改默认或改 `.volatile()` → 更新 `02`（35 字段表）、`06`（设置页字段数/未暴露清单）与 `README.md`（如根 README 提到）；
- 改 `createAccTools` 工具数量/参数或 `ACC_ERROR_CODES` → 更新 `05` 与 `03`/`04` 对应工具节；
- 改 `surface-writes.ts` / `runtime.ts` 选集、`targets`、`canCleanWithoutBreakingPrefix`、`tokensAfter`/`countedAsSuccess` → 更新 `01` 和 `05`（如果改了提示文案同步）；
- 改 `build.mjs`、`package.json` 的 `exports`/`files`/`dsh` → 更新 `08` 与 `02`/`06` 中受影响部分；
- 文档内的相对链接均以 `docs/` 为基准（分册互链写 `./xx.md`，指根目录写 `../README.md`），修改/重命名分册文件时请同步更新 `docs/README.md` 和根 `README.md` 中的链接。
