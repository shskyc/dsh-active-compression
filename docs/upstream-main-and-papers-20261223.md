# 作者 main 变更与上下文压缩论文研究记录（2026-12-23）

> 适用版本：本地 fork `0.7.1` 的历史决策、`0.8.0` 的三项落地及 `0.9.0` 的中期研究能力。
> 上游：`a1398394385/dsh-active-compression`，本次核对 `origin/main` = `fafe2e04f54436d476afbd736036f11b33bcc852`（v0.6.0 线）。
> 论文：作者文档 `agent-context-compaction-landscape.md` 末尾列出的 21 篇 arXiv 论文；官方 arXiv API 元数据与 PDF 均成功获取（21/21），PDF/提取文本保存在本地临时研究目录，不随 npm 包分发。

## 1. 作者自共同基线以来做了什么

本地 fork 从 `01a5d56` 分出。上游随后在 `fafe2e0` 前完成的主要变更：

1. **配置热生效**：按需解包 volatile 配置，设置保存即时生效。
2. **里程碑状态守卫**：`milestoneTier` 保证同档位内已消耗额度不重置、跨档位才清零；作者明确保留“刚进 L2 即首次提醒”的左偏早泄压设计，不采用把首条提醒推迟到内部等分点。
3. **右侧会话面板**：在 `conversation.session.panel.section` 展示压缩数据，不替换底部上下文环，避免与其它插件冲突。
4. **成本与定价**：接入 `acc-tokenizer` 的模型族估算与 `model-price-table`，引入底座自动压缩锯齿波反事实基线，区分毛/净节省与金额；修正长会话重复累计高估。
5. **无损归档的另一种实现**：默认关闭，使用原生 `session.readEvents`，不引入独立 SQLite/zstd 账本；`recall_archived_tool` 支持目录、BM25 多词检索、`seq` 定位、offset/limit 分页；仅非 read 工具写入 `<acc-archives>`，避免 read 结果占满摘要。
6. **未采纳 PR #1 的三项**：自动小刀、强制写盘检查点、L2 里程碑入口延后。作者认为 micro 违反在线租买原则且破坏前缀架构；检查点与三段式摘要冗余并增加固定 token/往返税。

本 fork 保留自身底部挂件、CTM 兼容账本、查询/切片取回和检查点能力；不强行合并作者另一套 UI/归档实现。0.7.1 吸收的是与证据一致、且不破坏本地功能的修复与默认值。

## 2. 论文获取结果

通过 `https://export.arxiv.org/api/query` 获取 21 篇摘要/版本/日期，并从 `https://arxiv.org/pdf/<id>` 下载全部 PDF（共约32.27 MiB），用 pypdf 提取文本用于核对。以下为文末清单与获取状态：

| # | arXiv | 标题 | 获取 |
|---:|---|---|---|
| 1 | 2606.23525 | Self-Compacting Language Model Agents | 摘要+PDF+文本 |
| 2 | 2601.07190 | Active Context Compression: Autonomous Memory Management in LLM Agents（Focus） | 摘要+PDF+文本 |
| 3 | 2510.00615 | ACON: Optimizing Context Compression for Long-horizon LLM Agents | 摘要+PDF+文本 |
| 4 | 2510.24699 | AgentFold: Long-Horizon Web Agents with Proactive Context Management | 摘要+PDF+文本 |
| 5 | 2512.22087 | Context as a Tool: Context Management for Long-Horizon SWE-Agents | 摘要+PDF+文本 |
| 6 | 2509.13313 | ReSum: Unlocking Long-Horizon Search Intelligence via Context Summarization | 摘要+PDF+文本 |
| 7 | 2510.11967 | Scaling Long-Horizon LLM Agent via Context-Folding | 摘要+PDF+文本 |
| 8 | 2510.06727 | Scaling LLM Multi-turn RL with End-to-end Summarization-based Context Management（SUPO） | 摘要+PDF+文本 |
| 9 | 2607.05378 | CompactionRL: Reinforcement Learning with Context Compaction for Long-Horizon Agents | 摘要+PDF+文本 |
| 10 | 2607.23809 | ACM: Agentic Context Management for Long Horizon Tasks | 摘要+PDF+文本 |
| 11 | 2611.31258 | RECAP: Training Long-horizon LLM Agents with Context Compaction | 摘要+PDF+文本 |
| 12 | 2506.15841 | MEM1: Learning to Synergize Memory and Reasoning for Efficient Long-Horizon Agents | 摘要+PDF+文本 |
| 13 | 2503.06692 | InftyThink: Breaking the Length Limits of Long-Context Reasoning in Large Language Models | 摘要+PDF+文本 |
| 14 | 2605.23296 | Parallel Context Compaction for Long-Horizon LLM Agent Serving | 摘要+PDF+文本 |
| 15 | 2611.25673 | CompAct-Bench: A Benchmark for Working-Context Compaction in Long-Horizon Agent Tasks | 摘要+PDF+文本 |
| 16 | 2508.21433 | The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management | 摘要+PDF+文本 |
| 17 | 2612.28038 | Mark Now, Sweep Later: Scheduling Context Edits under Prefix Caching in LLM Agents（LazySweep） | 摘要+PDF+文本 |
| 18 | 2610.28577 | Cache Engineering for Agents | 摘要+PDF+文本 |
| 19 | 2611.26980 | Contexture: Runtime Context Eviction for High-Throughput Agent Serving | 摘要+PDF+文本 |
| 20 | 2607.25066 | Addressable Recall Compaction for Long Context-Window Control in AI Agents（ARC） | 摘要+PDF+文本 |
| 21 | 2609.26121 | DTOC: Dynamic Tool Output Compression for Adaptive Context Management in AI Agents | 摘要+PDF+文本 |

本地只读材料：`D:\dsh\temp\acc-papers-20261223\arxiv-metadata.json`、`pdf\`、`txt\`、`pdf-download-status.json`。这些是研究缓存，不属于仓库交付物。

## 3. 对实现最有影响的论文证据

### 3.1 LazySweep（2612.28038）：何时清理比清理多少更重要

- 前缀缓存使未变化前缀的 token 价格约为重算的 1/10–1/50；但每次改写旧结果都会使后缀重算，清理本身有价格。
- 将“标记哪些内容已死”和“何时真正清扫”分开，是带变动价格的在线租买问题。若一次改写净释放 Δ、重算后缀 R、写/读价倍率 κ=w/r，静态回本步数为 `H*=(κ−1)R/Δ`。
- 论文在 7,215 条会话、7种价格比上比较；LazySweep 始终在事后最优的6.8%以内，固定周期策略最多偏离13.5%；5次预注册 SWE-bench Verified 实测中，eager masking 与其它策略解题数相差不超过2点，但 eager masking 的输入账单高1.6–2.3倍。
- 结论：不能把缓存价硬编码成0.1并预测未来步数；应使用真实路由价差、累计租金与可观测缓存数据。此结论与作者拒绝自动小刀的论证一致。

### 3.2 The Complexity Trap（2508.21433）：机械遮蔽只适合旧工具观察

- 在 SWE-bench Verified、5种模型配置上，简单遮蔽旧环境观察的成本约为原始一半，解题率与 LLM 摘要持平或略高；混合方法进一步降低成本。
- 作者据此强调：即便观察遮蔽有效，也不应机械裁剪自然对话/推理链。ACC 的自动小刀切的是一般旧对话，而非纯工具观察，因此证据不支持把它作为默认能力。

### 3.3 可逆原文：ARC（2607.25066）与 DTOC（2609.26121）

- ARC 把工具观察保存在 append-only、ID 可寻址存储中，用显式引用替代旧观察；在 Qwen3-8B/32B 的 NIAH 达99.40% exact answer，但这是“信息只能从历史指针取回”的设定。
- DTOC 保留完整工具输出、插入紧凑占位符并按需恢复；可逆性消融表明只隐藏不恢复会掉点，但不同模型效果不一。
- 结论：可逆归档有研究价值，但是否被调用高度依赖任务与模型。编码 Agent 能重读本地文件时，不能假定模型会频繁使用召回；应按实际取回率评估其租金。本 fork 保留显式墓碑与查询/切片能力，但不应把“归档成功”当成“模型会使用”。

### 3.4 自压缩触发与摘要质量：SelfCompact、Focus、ACON、CompAct-Bench

- SelfCompact（2606.23525）：模型自判何时压缩需要“工具 + 轻量 rubric”；只给工具不稳定。适配触发准则比单纯固定间隔更好，但仍保留硬阈值兜底。
- Focus（2601.07190）：显式子任务收敛与知识沉淀可减少 token，但需要强指令和足够强模型，且实验规模有限。
- ACON（2510.00615）：用失败轨迹对比迭代压缩指南，再蒸馏到小模型；说明摘要指南应靠失败证据迭代，而不是只堆固定模板。
- CompAct-Bench（2611.25673）：压缩评估必须看压缩后能否续跑完成任务；前沿模型在激进压缩下仍显著退化，失败既有信息遗漏也有任务状态扭曲（未解决被写成结论）。
- 结论：token 缩减/缓存率不是唯一指标；继续保留检查点/三段式状态移交作为可选防线，不把摘要 token 降低当作正确率保证。

### 3.5 Serving/RL/SFT 路线

Context-Folding、CompactionRL、RECAP、SUPO、AgentFold、CAT、ReSum、InftyThink、Parallel Compaction、Cache Engineering、Contexture 等主要涉及 RL/SFT、专用推理引擎 KV 操作或 serving 调度。DSH 插件层无法直接控制 KV 槽位或训练权重，本 fork 不据此新增模型调用或训练依赖；只吸收可观测成本、批处理/前缀稳定性与续跑评测思想。

## 4. 0.7.1 实际调整

1. **彻底删除自动小刀**：不再保留可开启的实验开关。删除 `src/micro.ts` 与 `runMicroCut`、请求前自动触发、`microCut` 配置字段/解析/设置 UI、runtime 状态与诊断、投影方法枚举中的 `micro`、统计分支、提示词中的自动小刀条款、挂件 KPI/历史标签/样式与相关测试。版本 `0.7.1` 的源码、构建产物与 npm 包不再包含该能力；已有 profile 的旧 `microCut:false` 只是被 schema 忽略的历史键，不参与任何执行。
2. **审计归因修复**：吸收独立测试发现的 D-01；`decision` 存在但 `anchorSeq:null` 时不再回退借用旧 `compress_context`，仅完全无 `decision` 的历史记录才回退。新增回归测试。
3. **保留本 fork 的显式用户选择**：本地 profile 的 `30/50/70`、`milestoneSteps=2` 等分延后提醒、检查点流程、墓碑默认及底部挂件均不因作者偏好被静默覆盖；只对自动小刀采纳作者明确反对意见并将其完整移除，其余差异作为本地 fork 选择记录。
4. **Fresh 仍仅影子默认关闭**：研究回放显示仅少量搜索候选过预算，证据不足以实际改写 surface；不因论文的乐观结果跳过验证。
5. **不新增模型调用/依赖**：没有引入 RL/SFT、小型摘要器、并行摘要器或额外 tokenizer；保持本 fork 独立打包。
6. **版权归属**：`THIRD_PARTY_NOTICES.md` 增加上游作者帅麾/@a1398394385及 CCI/prime-memory 研究归属。
7. **设置页历史分页**：历史压缩记录每页 10 条，显示当前范围与第 x / y 页；筛选或切换时间范围回到第 1 页，记录减少时夹到有效末页，首/末页按钮禁用。
8. **挂件排版独立**：展开弹窗使用自身 13px 基准字号，常驻百分比仍绑定 DSH 次级字号变量，避免全局字体放大挤坏面板。

## 5. 0.8.0 三项高价值落地

结合外部 GitHub 插件调研（`Context-mode`、`billion-context`、`Maskpoint`、`Context Loom`、`pi-prefix-cache-compaction`、`hermes-warm-compaction` 等），只采用与本地 ACC 兼容且不需自动改前缀的三项：

1. **确定性工作账本**（`src/work-ledger.ts`，`workLedger` 默认开）：从被折叠工具调用/结果确定性提取成功/失败、显式退出码或 unknown、首错误、验证命令与成功文件编辑；有界、best-effort 脱敏，附在模型摘要之后但不是模型所写，计入 `summaryTokens`。strong 从不可变原始事件补齐事实。
2. **摄取时无损外置**（`src/ingest.ts`、`ingest-host.ts`，`ingestExternalize` 默认关）：仅新返回的大单个文本结果，归档原文后以确定性结构摘要+稳定归档指针替换当前视图；不改旧前缀，已有指针绝不二次归档或改写；失败回退原文。
3. **归档索引与来源检索**：同账本内独立 chunks/word FTS/trigram FTS/RRF 增量索引，支持旧归档补建、当前会话隔离、Markdown 标题与行范围来源；新增只读 `search_archived_tools`，精确读取仍走 `read_archived_tool`。

0.8.0 当时仍未采用：额外学习式压缩器/query-aware模型、自动前缀遮蔽调度、后台并行摘要、warm-cache 主动预热。后续 0.9.0 对其中两项做了有边界的实现（见下）；自动遮蔽与学习式压缩仍未采用。

### 5.1 0.9.0 中期研究落地

- **DSH 真实接口证据**：`dsh-llm` 的 `llm/stream` waterfall 可只读观察深冻结的主循环请求，`ctx.llm.stream(options)` 可发起带独立 purpose/signal 的手写请求；主循环通过 preparedCall.stream 仍经过该 waterfall。`dsh-attachment` 的 ImageAttachmentRef 是不可变可序列化引用，工具 output.render 可返回 `ContentBlock[]`（含 image），因此可实现原图重看而不复制字节。DSH 已自带图片持久化与 offload，ACC 不重复实现像素存储/OCR。
- **后台 warm handoff**（`src/warm-handoff.ts`，默认关）：捕获真实主请求→L2 turn/end 单飞后台草稿→内存候选→`context_status` 仅披露可用性→`compress_context usePrepared:true` 显式提交；精确前缀复用、路由/TTL/方法/覆盖边界校验与失败丢弃均有单元及真实 agent-loop 集成测试。费用提示：后台调用同样消耗输入/输出 token；当前没有 provider 前缀命中/金额保证，也没有跨重启草稿。
- **多模态稳定引用**（`src/media-archive.ts` + `read_archived_image`，默认关）：折叠前保存不可变附件引用，摘要附宿主索引，按需返回原图。无自定义图片副本、无跨会话、无后台视觉模型调用；模型是否有效重新查看图片需真实任务评估。
- **未落地**：后台并行摘要/notes 双写与异步预提交未实现（warm draft 已覆盖“提前生成、显式提交”，但不做后台笔记共识）；自动 Epoch 遮蔽仍因前缀成本/安全边界不默认启用；学习式压缩器与托管第三方代理不采用。

## 6. 仍需验证

- 小刀移除后真实长期费用、强制 strong 频率与任务正确率的影响，需要同任务配对 A/B；本轮只完成静态删除与自动化回归，不声称已经观测到账单或质量收益。
- 缓存租买在线调度若要在本地实现，需要真实 provider 写/读价倍率、TTL、路由粘性与累计租金账本；当前只采纳“不要默认静态预测”的结论，不伪称已实现 LazySweep。
- ARC/DTOC 类召回的实际调用率、取回后任务收益及磁盘/隐私成本，需要在真实负载测量。
- 本 fork 与作者 v0.6.0 的精确 tokenizer、定价、锯齿波基线和原生归档仍为两套实现；没有把未验证的合并称为已完成。

## 7. 0.9.2：ingestExternalize 负结果复盘与类型门槛

- P2 沙箱真实模型 A/B（公开合成 fixture，每组 1 次探索性样本）：49.7k 字符大 JSON 外置（ON）比直接进入上下文（OFF）净省 65,036 tokens / 15,394ms，因为 OFF 原文膨胀触发 forced strong 压缩；16.7k 搜索输出 ON 净增 16,163 tokens / 2,050ms；40.8k 长日志 ON 净增 12,298 tokens / 14,448ms。ON 侧 `read_archived_tool` 调用 2/2/4 次并把上下文带入额外模型轮次，OFF 侧为 2 次主请求直接回答。
- 解析缺陷：DSH grep 的 `Found N matches` + 文件标题 + `Line N: body` 格式未被旧 `summarizeSearch` 识别而退化为 text-evidence；日志时间戳 `HH:MM:SS` 行被旧 `file:line:body` 正则误判为搜索命中，摘要丢失关键行。
- 0.9.2 修复：搜索解析支持 grep 格式并排除时间戳伪命中；新增 `ingestMinChars`（默认 8192 字符，JSON/结构化及全局下限）与 `ingestTextMinChars`（默认 49152 字符，搜索大纲/普通文本），设置页可调；恢复指针提示优先聚焦 query/小 slice；安全边界、默认关闭与无额外模型调用不变。结论为小样本探索性，不宣称统计显著或净省钱。
