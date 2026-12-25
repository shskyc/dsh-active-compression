# 07 · 与上游的关系、分支谱系、版本演进与研究决策依据

> 本册替代原 `docs/upstream-main-and-papers-20261223.md`（该 2026-12-23 时点研究记录已删除）。它不仅记录“本分支与上游作者仓库有什么不一样、为什么不一样”，也完整保留了旧文档中**不在仓库根目录 `agent-context-compaction-landscape.md` 里的额外 6 篇论文**及其核心实验结论，避免删除旧文件后研究依据丢失。
> 说明：文中引用的上游 ref/tag 以本仓库本地已 fetch 的 git 快照为准（本地 `origin/main` 上次记录为 `0bd10ee`，上游 tag `v0.8.1` 指向的 commit（peeled commit）为 `43dd2bc`；本文所列 tag 短哈希均指其 commit，非 annotated tag 对象自身的哈希），不表示作者远端此刻没有更新的提交；所有哈希与拓扑均在本仓库实际执行只读 git 命令核实。
> 导航：[返回文档索引](./README.md) · [根 README](../README.md) · [前 15 篇论文全景对比](../agent-context-compaction-landscape.md)

---

## 1. Git 拓扑与分支谱系（先认清“是不是同一个分支”）

### 1.1 远程与分支

本仓库配置了两个远程：
- **`origin`（作者上游）**：`https://github.com/a1398394385/dsh-active-compression`（fetch 配置了镜像 `gh.jjj.gv.uy`，push 为 GitHub 直连）。
- **`fork`（个人 fork `shskyc`）**：`https://github.com/shskyc/dsh-active-compression`。

当前工作分支是 **`feat/lossless-archive-microcut`**（当前 HEAD **`4fbca0b`**，为本文档集提交；代码基线为 **`8af602c`**，两者 `src/` 与 `package.json` 完全一致）。仓库里还有另外两个互相独立、**不在本分支祖先链上**的 worktree 分支：
- `feat/phase0-audit-fresh-shadow`（`e740fa1`，路径 `D:\gitclone\dsh-active-compression-pr2`）：早期给上游提 PR #3 用的分支，后经修正独立演进；
- `fix/compression-hint-and-stub-residue`（`f22c473`，路径 `D:\gitclone\dsh-active-compression-upstream-audit`）：给上游提交的强压提示与残桩残留修复 PR #4 的源分支。

### 1.2 分叉点：`v0.5.3`（`01a5d56`），此后从未 merge 上游主线

经 `merge-base` 与 `rev-list --left-right --count` 实测：

| 对照 ref | commit | `merge-base(HEAD, ref)` | 本分支独有提交数 | 对方独有提交数 | 对方是本分支祖先？ |
|---|---|---|---|---|---|
| `v0.7.0` | `8ea95cc`（`8ea95cc537c0c96ae2f945bc64e95abdc2fd685d`，2026-12-23） | `01a5d56`（`v0.5.3`） | 29 | 24 | **否** |
| `v0.8.0`（上游 tag） | `37f71c1`（`37f71c13a06d49ecc2fbc37c2667ddc7882d78ae`，2026-12-25） | `01a5d56` | 29 | 34 | **否** |
| `v0.8.1`（上游 tag） | `43dd2bc`（`43dd2bc9513fb5bb0c008ceffdf93d0149ed9015`，2026-12-25） | `01a5d56` | 29 | 36 | **否** |
| `origin/main`（本地 ref） | `0bd10ee` | `01a5d56` | 29 | 38 | **否** |

`git cherry -v v0.8.1 HEAD` 在当前 HEAD `4fbca0b` 实测共 **29** 行、全部标 `+`（在代码基线 `8af602c` 时点为 28 个，新增的 `4fbca0b` 是纯文档提交；没有与上游 patch-id 完全相同的原样 cherry-pick）——**所有吸收上游思路的地方都是独立重写/适配后单独提交的**。

### 1.3 重要读 diff 警示：别把“上游后增未合入”当成“本分支删掉了”

`git diff --stat v0.7.0..HEAD`（两点 diff）显示：
- `src/pricing.ts`（−709）、`src/pricing-store.ts`（−329）、`src/stats-baseline.ts`（−239）、`src/archive.ts`（−571）、`src/client/AccSessionSection.tsx`（−362）等文件是“减少”状态——**它们不是本分支删掉的**，而是上游在 `v0.5.3` 分叉之后才新增、本分支**从未 merge 过**的模块。
- 本分支自己真正删掉的是自己的 `src/micro.ts`（自动小刀）以及自己早期尝试过的侧栏面板等（见 §4 本分支自身 git log 演进）。

### 1.4 版本号同名撞车与 PR 编号辨析（阅读旧文档/提交信息时极易混淆）

1. **本分支的 `0.8.0`（`094fd53`）≠ 上游 tag `v0.8.0`（`37f71c1`）**：
   - 本分支 `0.8.0`（2026-12-23 01:26 发布）做的是：**确定性工作账本 `workLedger`（默认开）、摄取时无损外置 `ingestExternalize`（默认关）、归档分块 FTS 索引与 `search_archived_tools`**。
   - 上游 `v0.8.0`（2026-12-25 21:16 发布）做的是：**四层上下文感知提醒、无损归档保活、`ingress` 入站截流、FIFO 配对等**。
   - 两者没有任何提交继承关系，只是恰好都叫“0.8.0”。本分支随后用 `0.9.x` 继续自己的序列。
2. **三个 PR 的不同结局**：
   - **PR #1**：早期外部提案（含自动小刀、强制写 checkpoint 等），作者公开评审**拒绝/未合入**（后由 `ba30c32` 在主线记录相关立场）。作者反对自动小刀的理由（在线租买成本、破坏前缀稳定）被本分支采纳并促成了 0.7.1 删除小刀。
   - **PR #3**（源分支 `feat/phase0-audit-fresh-shadow`）：Phase 0 审计 PR（决策锚点、显式空锚点修复、整体缓存命中统计、只读精读参数、Fresh 只读影子）。**作者没有直接 merge 按钮合并**，而是挑选了其中“决策锚点记录与显式空锚点修复”（`10a9dd8`）和“整体加权缓存命中率/首轮未缓存输入统计”（`db225ed`）以及配套测试思路，自行整合进主线发布了 **`v0.7.0`**，并明确 `Co-authored-by` 或评论致谢；PR #3 本身在 GitHub 上显示 closed（未 merge 关闭）。本分支主线上的对应实现是本地独立提交 `d37874d` 与 `8cefd09`（不在 GitHub PR #3 分支提交链里）。
   - **PR #4**（源分支 `fix/compression-hint-and-stub-residue`，提交 `f22c473`）：修复上游压缩时**摘要后的旧 `acc-hint` 永不清**和**非冻结区只剩旧残桩的调用组连强压都清不掉**两个缺陷（`surface-writes.ts` 10 行改动）。**作者同样没有直接点 merge**，而是关闭 PR #4 后把它移植到自己刚发布的 `v0.8.0` 之上、加上自己的 normal 前缀保护设计并署名 `Co-authored-by` 发布了 **`v0.8.1`**（`95e0dba` → `43dd2bc`）。

---

## 2. 上游 `v0.7.0` / `v0.8.x` 与本地分支逐项机制对照

### 2.1 上游从 `v0.7.0` 到 `v0.8.1` 做了什么

- **`v0.7.0`（`8ea95cc`）**：在 `v0.6.0`（已含 `model-price-table` 定价、`acc-tokenizer` 精确分词、自动压缩锯齿波反事实基线、`archive.ts` 原生日志归档）基础上，合入 PR #3 启发的决策锚点与缓存指标，并进一步发展出：
  - 按会话逐请求比较压缩前后两条时间线的收益（`03c01b7`），避免跨压缩周期重复计算；
  - UI 展示“稳态 vs 压缩首轮平均未缓存输入/缓存命中对照”（`da5cc1a`）；
  - 标记“会话统计接口变更”（`overview` 返回结构含分桶 `cache` 等，不同于本分支的 `AccCacheStats`）。
- **`v0.8.0`（`37f71c1`）**（12 个提交自 `v0.7.0` 以来）：
  - 识别 PTC 预设并禁止 Remote 接管（`632fbcc`）；
  - 常规回本预测与定价缓存并发预热（`2c954d8`）；
  - FIFO 工具配对、强压缩归档保活、`src/ingress.ts` 入站截流（`be89343`）；
  - 四层上下文感知提醒与纠偏、`referenceWindowCap`、安全守卫（`f785e35`）；
  - 设置分组重排与 L1/L2/L3 单位统一原子切换（`2c8c0ea`）、MC-Clone v4.2 Track S benchmark（`7747044`）。
- **`v0.8.1`（`43dd2bc` / `95e0dba`）**：基于 PR #4 的修复，补齐**强压清过期 `acc-hint`、解锁非保护旧残桩组**，并由作者自己加上了更精细的 **normal 左侧前缀安全清理**（`95e0dba`），带 7 项 `tests/residue-cleanup.spec.ts` 回归测试。

### 2.2 全维度对照表（本分支代码基线 vs 上游 `v0.8.1`）

> 本节“本分支”指代码基线 `8af602c`（与当前 HEAD `4fbca0b` 的代码完全相同）外加工作区既有的 DSH 0.4 兼容改动（overflow 监听差异另见 01 分册 §9.4，与本表各维度不冲突）。

| 维度 | 上游作者 `v0.8.1` | 本分支（当前本地分支） | 差异原因 / 取舍说明 |
|---|---|---|---|
| **强压 `strong` 选集** | **只压当轮 `manifest.blocks` 非 keep 块**（外加 `planWrites` 冻结区）。刻意兑现“因清单渲染预算被挤掉的块本轮豁免（exempt this round）”的工具承诺 | **压当前 `view.candidates` 全部非 keep 候选块**（外加冻结区）；`normal` 仍只压 `manifest.blocks` | 本机真实长会话 `dd251877` 实测只压一页强压只能降 ~24% 且迅速反弹（0.9.4 根因修复）。本分支牺牲了“清单外块豁免”承诺换强压真降压，但**忘了同步删 `STATUS_DESCRIPTION` 里那句 exempt 英文**，读工具描述需注意 |
| **旧清单 `ACC_MANIFEST_STALE` 重验** | normal 和 strong **都校验** `manifest.blocks` 是否仍有效 | **仅 `normal` 校验**；strong 不校验旧 manifest，直接用新鲜 `view.candidates` | 本分支 strong 不依赖旧清单选块，拦截旧清单只会让强压多做无谓重试 |
| **过期 `acc-hint` 与旧残桩组清理** | strong 清全部旧 hint、解锁非保护旧残桩组；normal 做前缀保护清理（作者 `95e0dba` 版） | strong 全清；normal 在 **0.9.4 全清基础上，0.9.5 加了左侧前缀保护**（位于首个业务改动之前且夹保留业务节点的 hint/纯残桩壳延后清理） | 0.9.4 解决提示堆积；0.9.5 移植上游前缀保护避免普通压缩把摘要宿点前移到保留业务块前破坏 KV 缓存 |
| **`tokensAfter` 公式** | 块 token 与摘要/残桩的加减公式（`tokensBefore - compressedTokens - supersededTokens + summaryTokens + stubTokens` 类口径） | **按前后投影消息逐条 `pricing.message` 净差推算**（`tokensBefore - (beforeLive - afterLive)`） | 旧公式漏算非块节点移除、调用壳、rewrite 等导致账实偏差；本机 0.9.4 改为精确本地消息差 |
| **`acc-hint` 生命周期定位** | `NON_BLOCK_USER_SOURCES` 中 `count=0` 落 surface | 相同（`count=0` 落 surface，压缩写入时清理 surface 不删原始日志） | 本分支特别核实并记录了 `renderEphemeral` 名字误导（它也落盘） |
| **归档后端与存储** | `src/archive.ts`：**基于宿主 `session.readEvents` 原生日志**（无外部 SQLite 存储），`losslessToolArchive` **默认 `false`** | `src/tombstone.ts`：**独立 SQLite + zstd blob**（CTM 兼容格式，`context-tomb-stone/ledger.sqlite`），`losslessToolArchive` **默认 `true`** | 本分支采用外部 CTM 账本以跨会话压缩保留原文、跨进程可读，兼容上下文墓碑工具习惯；默认开启 |
| **归档取回工具** | **`recall_archived_tool`**（参数 `seq`、`queries` 数组、`offset`、`limit`；4 种模式：目录列举、BM25+CJK 2-gram 跨归档检索、单归档查询、逐字切片；`<acc-archives>` 摘要目录列出非 read 结果） | **`read_archived_tool`**（`id` + 可选 `query/startLine/maxLines`）+ **`search_archived_tools`**（`query` + `maxResults` 词/trigram FTS RRF） | 两套接口互不兼容；本分支按本地账本 `id` 寻址，支持结构化行/标题来源与 Markdown 标题栈分块；取回工具在关闭新归档后仍常驻 |
| **工具结果摄取前外置** | **`src/ingress.ts`（`ingressOffloadTokens` 默认 4,000 token）**：在 `agent/pre-step` 对**已经落盘到 surface** 的大工具结果做预览替换（HEAD 25行/1400字、TAIL 30行/1600字等），原文依赖原生日志回取，写 `ACC_INGRESS_ARCHIVE_RECORD_TYPE` | **`src/ingest.ts` + `ingest-host.ts`**：在 **`tools/post-execute` 落盘之前**替换（原工具结果不进上下文，原文存本地 SQLite/zstd），默认关，字符阈值 `8192`（JSON）/ `49152`（搜索/文本），净省比例 `0.85` | 架构路径不同。本分支 0.9.5 只吸收了上游的**排除读写编辑类工具集与 0.85 净省比例**，保留自己的 `post-execute` 架构（本机 profile 显式开 `ingestExternalize`） |
| **提醒体系** | **四层上下文感知提醒**：删除 `milestoneSteps`；5% 变化中性读数 `[context: used/budget]`；L2 首次检查 + 前/中/后段 **8/5/3 步**周期检查 + 10% 可压缩量提醒 + 5% 余量/3 步趋势高风险预警（带冷却）；L3 通牒与强制轮；原生兜底冷却恢复 | **保留 `milestoneSteps`（代码默认 10）**：L1 静默自愿（不自动发提示）→ L2 带内 `steps+1` 等分里程碑提醒 → L3 最后通牒 → 强制轮；配合强制写 checkpoint 系统提示 | 大重构未引入（见 §3 未移植理由）；本机 profile 惯用 `milestoneSteps=2` |
| **参考窗口封顶 `referenceWindowCap`** | 有（默认 `0` 不封顶，单位 K token；按参考窗口算百分比阈值，另用真实窗口 80% 夹紧 L3） | **无此字段**；但有基于真实窗口的 **L3 80% 护栏** `min(l3, floor(0.8*W))` | 本分支不需要参考窗口封顶；80% 护栏本来就基于真实窗口 |
| **PTC 预设保护** | 有：检测 PTC 插件/`mode: 'ptc'` → `unsupportedReason: 'ptc'` 拒绝 Remote 接管，UI 标“不支持”；根注册表限制 `run_code` 时让位原生 | **无 preset 级 PTC 拦截**（`preset-toggle.ts` 不查 PTC）；但工具执行层有 `concurrentCompressReason` 拦截嵌套（`parent`/`rootCallId`）`compress_context` | 未照搬 preset 级禁用，靠工具执行层拦截内部嵌套压缩保底 |
| **`plan.commit()` 延迟提交** | 有（把部分运行态计数延迟到日志确认落盘后提交，避免请求中止污染 `failures`） | **无**（`compressContext` 同步写声明与 surface，校验失败不动运行态；`pre-step` 计数在提示落盘前更新） | 未引入该重构 |
| **并发/嵌套守卫与未落盘结果保护** | `concurrentCompressReason`（非强制轮/嵌套/并行拒绝 `compress_context`，`ACC_CONCURRENT_COMPRESS`）；`result===undefined` 不删壳 | **0.9.5 已移植**，与本分支 `AgentToolRegistry` 和错误码体系对齐（同样双处检查） | 保护同批并发工具未返回结果时不错误删调用壳 |
| **FIFO 配对与 `accCallsToDrop` / `thinkingMode` 清理** | `planWrites` 有 FIFO 配对 + `accCallsToDrop`（下次压缩顺带清 ACC 自身工具调用对）；`planWrites` 按 `thinkingMode` 在整组回收时处理推理块 | 0.9.5 已移植 FIFO `pairToolEntries`；**没有 `accCallsToDrop`**；`thinkingMode` 在 `blocks.ts` 候选层作用（`with-tools` 不把带工具 assistant 的 reasoning 列为候选） | 按需最小移植，未引入 `accCallsToDrop` |
| **`manifestRenderBudget` 默认值/下限** | 默认 **`12_000`**，硬下限 `ACC_MANIFEST_RENDER_BUDGET_MIN = 1_024` | 默认 **`8_000`**，schema `min(0)`（**无 1024 下限**） | 本分支 normal 保持默认 8000；strong 不看清单预算 |
| **精确分词、定价与反事实基线** | 有：`pricing.ts`/`pricing-store.ts`（`model-price-table`）、`acc-tokenizer`（模型族精确分词）、`economics.ts`（金额与回本周期）、`stats-baseline.ts`（底座自动压缩“锯齿波”反事实） | **没有这些模块**；token 用本地 `dsh-token-meter` 启发式估算（约 4字符/token），统计无金额定价与锯齿波基线 | 避免原生依赖 `acc-tokenizer` 平台二进制和额外定价配置维护；统计如实标注“毛估算/非增量账单” |
| **UI 布局与额外模块** | 有右侧会话面板分栏 `AccSessionSection.tsx`（`sessionPanelSection` 配置） | **无右侧会话面板**；挂件挂在 **`conversation.composer.dock`（输入框 dock 行）**，隐藏官方圆环；有“压缩数据”弹窗 + 检查点元数据卡 + 打开文件/文件夹按钮 | 本分支早期集成本身 fork 的 `context-dock` 风格挂件（`e7773e2`） |
| **跨 Provider / 换模型识别** | `v0.8.1` 有跨 Provider 复位处理 | **本分支早已等价**：`measure.ts` 同时比对 `provider` 和 `model`，`contextWindowOf` 路由不符返回 `undefined`，warm 也校验同 provider/model | 0.9.5 评估认为无需重复移植 |

---

## 3. 为什么 0.9.5 只从上游 `v0.8.1` 移植 5 项（而未移植的 4 类是什么）

0.9.5 实施前专门做了一次“对照评估 + 隔离复现”（本机仓库外报告 `D:\temp\20261225\上游0.8.1机制对照差异评估.md`），先在本机代码上用隔离测试证明缺口真实存在再决定移植：

**已移植的 5 项**（分两批独立提交）：
1. 并发/嵌套守卫（`concurrentCompressReason` + `ACC_CONCURRENT_COMPRESS`）+ 未落盘结果不删壳（`result === undefined`）——第一批 `103fd3d`。**实测证明**：`0.9.4` 在同批慢工具结果未落盘时删掉调用壳，宿主接受迟到的 `tool/result` 后 `toolPairingBalancedAfter` 变成 **false**（配对断裂），且 `fold.broken` 仍为 false（静默破坏）；对照 0.9.5 修复后配对平衡，独立测试会话在 `0.9.4` 包上甚至直接触发宿主报 `corrupt surface`。
2. 入站外置排除 `read` 等读写/编辑类工具 + `0.85` 净省比例——第一批 `103fd3d`。原因是本机 profile 开了 `ingestExternalize: true`，不排除 `read` 会让模型读大 JSON 配置或长代码文件时只拿到统计摘要。
3. `normal` 旧清单重验（`ACC_MANIFEST_STALE`）——第一批 `103fd3d`。**实测证明**：热调大保护尾后旧清单有 6 个块已进入保护区，0.9.4 normal 仍返回 `ok: true` 把保护块压掉；0.9.5 全有或全无拒绝。
4. `normal` 左侧 KV 前缀保护——第二批 `d7e6d7d`。**实测证明**：保留块前面的旧 hint 若被立即删掉会让摘要宿点从 `seq 9` 前移到 `seq 1`（保留块在 `seq 3`），破坏左侧缓存；0.9.5 将其延后到 strong 清。
5. FIFO 工具配对 `pairToolEntries`——第二批 `d7e6d7d`。**实测证明**：宿主 `session.append` 允许跨 turn 重复 `toolCallId`，旧 Map 覆盖式查表在部分压缩时会删错调用壳、留下孤儿 live 结果。

**明确不移植的 4 类（本册自包含记录，原评估文档在仓库外）**：
1. **跨 Provider 模型切换识别 —— 不需要**：本分支 `measure.ts` 已经同时比对 `provider` 与 `model`，`contextWindowOf` 已处理路由变化窗口失效，重复移植无意义。
2. **`referenceWindowCap` —— 不需要**：它只是上游“用较小参考窗口触发百分比阈值”的新设置项；本分支没有参考窗口封顶，L3 的 80% 真实窗口护栏本来就有，无需为一个用不到的设置项连带改公式。
3. **上游 `ingressOffloadTokens` 整套入站截流 —— 不替换**：上游在 `pre-step` 对已落盘结果做替换（改动刚进入 surface 的节点，晚一步且依赖上游原生归档）；本分支在 `post-execute` 落盘前处理（更干净、不动前缀）且已有分类型阈值和实测数据，只吸收其排除集与净省约束。
4. **上游四层提醒体系重构与 `plan.commit()` 延迟提交 —— 本轮不做（属于大重构而非小改动）**：上游删掉 `milestoneSteps` 换成 5% 中性读数、8/5/3 步检查、10% 可压缩提醒、高风险预警冷却等上千行变化，和本分支 `milestoneSteps` 使用习惯及 `warmHandoff/usePrepared` 耦合差异大。若以后只关心“请求中止不污染 `failures` 计数”，可单独评估 pre-step 计数时机，不需要整体重构提醒体系。

---

## 4. 本分支演进史（从分叉点到 `0.9.5` + 收尾提交）

所有下列提交都**在本分支 `feat/lossless-archive-microcut` 的祖先链上**（分叉起点 `01a5d56` = `v0.5.3`）：

| 版本/阶段 | 关键提交哈希（短） | 日期（+08:00） | 做了什么 / 解决什么问题 |
|---|---|---|---|
| 分叉基础铺垫（0.7.0 前） | `dcddc08`, `e7773e2`, `0e1d47b`, `4160ac8` | 2026-12-19 ~ 22 | 强制写 checkpoint 提示（`dcddc08`）；把独立 context-dock 集成为输入框 dock 挂件（`e7773e2`）；弹窗字号固定 13px/20px 独立于全局字体、触发器仍跟随宿主（`0e1d47b`）；L2 里程碑改为带内 `steps+1` 等分、游标持久化（`4160ac8`） |
| 自建账本与自动小刀（后被推翻） | `d3099f4` | 2026-12-20 | 引入 CTM 兼容 SQLite/zstd 无损工具账本（`src/tombstone.ts`、`read_archived_tool`）**和自动小刀 `src/micro.ts`（带成本守卫的自动 micro）**。当时给守卫硬编码缓存命中价按 0.1× 计算，正是后来被 LazySweep 证伪的假设 |
| Phase 0 审计与研究 | `d37874d` | 2026-12-22 | 引入 `decision` 锚点记录、显式 `anchorSeq:null` 不回退借用旧调用、避免量截断到下次改写、整体缓存汇总指标、稳态 `prefixRetention` 区分；扩展 `read_archived_tool` 支持 `query/startLine/maxLines` 和信任框；加入默认关闭的只读内存 `freshShadow`（含 21 篇论文首次写入旧文档） |
| **0.7.1 删除自动小刀** | **`8cefd09`** | 2026-12-23 00:21 | **彻底删除** `src/micro.ts`、`runMicroCut`、自动触发钩子、`microCut` 配置/UI/提示词/runtime 字段/统计分支/挂件 KPI 样式和测试；同时修 D-01 归因、加设置页每页 10 条分页、补版权归属。决定删小刀依据见 §5.1（LazySweep 账单反例 + Complexity Trap 边界 + 作者 PR#1 评审） |
| **0.7.2 旧记录读兼容** | **`739cea6`**, `d4b9db3` | 2026-12-23 00:31 / 00:34 | 修 0.7.1 把 `method` schema 收窄导致含历史 `micro` 声明的老会话 zod 校验失败 → fold `broken` 事故：引入 `AccCompressMethod`（写入仅 normal/strong）与 `AccStoredCompressMethod`（读取含 micro）分离，`d4b9db3` 标版本 0.7.2 |
| **本地 0.8.0** | **`094fd53`** | 2026-12-23 01:26 | 发布本分支自己的 `0.8.0`（与上游 tag `v0.8.0` 撞名不同物）：工作账本 `workLedger` 默认开、摄取外置 `ingestExternalize` 默认关、`archive-index.ts` 分块双 FTS RRF 与 `search_archived_tools` 工具（当时 5 个工具成形） |
| **0.9.0 中期能力** | **`0e90333`** | 2026-12-23 09:30 | 后台温缓存草稿 `warmHandoff`（`llm/stream` 捕获主请求 → `turn/end` L2 单飞后台生成 → `context_status` 披露可用 → `usePrepared:true` 显式提交）与折叠图像引用 `mediaArchive` / `read_archived_image`（均默认关） |
| **0.9.1 warm 上限修复** | **`b9bcc8c`** | 2026-12-23 11:14 | 发现 warm 固定 `maxTokens=1200` 被隐藏 reasoning（实测 818/853 token）吃掉大半，导致 `stop=length` 草稿作废：改为按 `summaryBudgetMax` 推导（`maxTokens = draftTarget(200..600) + 1500`，顶 2400）并在指令里要求“约 500 tokens 简洁短条目”；新增有界诊断（32条）；把 `scripts/build.mjs` 的 tsc 调用从 `pnpm exec tsc` 改为直接 `process.execPath` 跑本地 `tsc` |
| **0.9.2 摄取阈值分型** | **`c97cd40`** | 2026-12-23 13:53 | **最后一个改 `package.json` 版本号的已提交版本（0.9.2）**：因 P2 探索性 A/B 发现搜索/日志外置反而净亏 token（模型反复 `read_archived_tool` 回取重发上下文），新增 `ingestMinChars=8192`、`ingestTextMinChars=49152` 设置项并热生效；修复 grep `Found N matches`/`Line N:` 解析和日志 `HH:MM:SS` 被误判为 `file:line:body`（具体数字见 §5.4） |
| **工作区未提交的 0.9.3 兼容层** | （未提交） | 2026-12-24 | 工作区 4 个未提交文件把 DSH 依赖升到 `0.4.0-alpha.1`、范围放宽 `<0.5.0-0`、`package.json` version 标 `0.9.3`，并把 `src/index.ts` 的 `agent/request-error` 改为 `agent/request-finish` 适配 DSH 0.4 溢出事件。一直有意保留 unstaged，但打包时带上了这个 hunk（见 §6） |
| **0.9.4 强压与残留修复** | **`0599c38`**, `8ad5503` | 2026-12-25 11:07 / 11:11 | 针对 `dd251877` 第 11 次 forced strong 只降 24.4% 的根因（只压一页 manifest、旧墓碑残桩锁死调用壳、长 `acc-hint` 残留、tokensAfter 漏算非块差）：①strong 改为全候选；②压缩时清 surface 上的 hint；③整组移除只剩非保护残桩的调用组并附摘要 `Folded archive index`；④`tokensAfter` 改按精确前后消息净差。`8ad5503` 对齐测试到 DSH0.4 `ctx.agents.create` 和底座 `maxPressureFailures` 熔断并把候选命名为 `0.9.4` |
| **0.9.5 两批移植** | **`103fd3d`**, **`d7e6d7d`** | 2026-12-25 22:36 / 22:39 | 第一批 3 项（并发/嵌套守卫与未落盘保护、入站排除与 0.85 比例、normal stale 全有或全无重验）；第二批 2 项（normal 左侧前缀保护、FIFO 配对），README 合并记录为 `0.9.5` 候选并打包安装到 desktop。独立测试会话专项 T1–T8 验收 **0 插件逻辑缺陷** |
| **HEAD 文案收尾** | **`8af602c`** | 2026-12-25 23:35 | 纯文本提交（`Text only; no logic or package rebuild`）：`ACC_MANIFEST_STALE` 错误消息补明“全有或全无，调一次 `context_status` 刷新整张清单”，README 补 clean checkout 先跑 `scripts/build.mjs` 说明。**未改 package.json 版本、未重打包**（desktop 运行的 0.9.5 包内报错文案是 `8af602c` 之前的文本） |
| **本文档集提交（当前 HEAD）** | **`4fbca0b`** | 2026-12-26 00:52 | 纯文档提交（`docs(acc): add comprehensive local-branch documentation set`）：新增本目录 `README.md` 与 01–08 共 9 篇分册，删除被替代的旧时点记录 `docs/upstream-main-and-papers-20261223.md`，根 `README.md` 增加 2 行文档链接；**未改 `src/`、测试或 `package.json`**，代码基线仍与 `8af602c` 相同 |

---

## 5. 论文证据与外部项目研究对本分支设计决策的影响（浓缩保留旧文档精华）

### 5.1 21 篇论文完整清单与来源说明（删除旧文档后完整出处）

当年研究使用 `https://export.arxiv.org/api/query` 获取元数据、从 `https://arxiv.org/pdf/<id>` 下载了全部 **21 篇 PDF**（共约 **32.27 MiB**）并用 `pypdf` 提取文本核对。当时的本机只读缓存目录是 `D:\dsh\temp\acc-papers-20261223\`（含 `arxiv-metadata.json`、`pdf\`、`txt\`、`pdf-download-status.json`）——**这些只是本机临时研究缓存，从不随 npm 包或 git 仓库分发，不保证以后仍在原路径**。

> **与根目录 `../agent-context-compaction-landscape.md` 的关系（非常重要）**：
> 仓库根目录的 [`../agent-context-compaction-landscape.md`](../agent-context-compaction-landscape.md)（已保留）是更详细的**15 篇论文横向对比表**（对应下表第 **1–15** 号）。
> 下表第 **16–21 号**（**Complexity Trap、LazySweep、Cache Engineering、Contexture、ARC、DTOC 共 6 篇**）**不在根目录 landscape 文档里**，原本只列在将被删除的 `docs/upstream-main-and-papers-20261223.md` 中！所以把它们连同第 5.2–5.5 节的核心实验结论完整记录在本分册里，删旧文档后零丢失。

| # | arXiv ID | 论文标题（含常用简称） | 是否在根目录 landscape | 对本分支最核心的意义 |
|---:|---|---|:---:|---|
| 1 | `2606.23525` | Self-Compacting Language Model Agents（SelfCompact） | 是 | 模型自主决定何时压缩需要“显式工具 + 轻量判定准则（rubric）”，只给工具不稳定；适配准则优于固定间隔但需硬阈值兜底 → 本分支 CLOSED/SAFE 提示准则 + 分级硬线 |
| 2 | `2601.07190` | Active Context Compression: Autonomous Memory Management in LLM Agents（Focus） | 是 | 显式子任务收敛与知识沉淀可降 token，但需强指令和足够强模型，实验规模有限；证明单靠温和提示模型会“偷懒” → 分级加压到 L3/强制轮 |
| 3 | `2510.00615` | ACON: Optimizing Context Compression for Long-horizon LLM Agents | 是 | 用失败轨迹对比迭代优化压缩指南再蒸馏到小模型 → 摘要指南应靠真实失败案例迭代，不是堆模板 |
| 4 | `2510.24699` | AgentFold: Long-Horizon Web Agents with Proactive Context Management | 是 | 主动式上下文折叠（agent 主动多轮折叠）思路；插件层参考边界意识，不引入额外模型训练 |
| 5 | `2512.22087` | Context as a Tool: Context Management for Long-Horizon SWE-Agents（CAT） | 是 | 把上下文管理本身作为 Agent 可调用工具（与本分支 `compress_context` 工具形态同源思路） |
| 6 | `2509.13313` | ReSum: Unlocking Long-Horizon Search Intelligence via Context Summarization | 是 | 搜索任务周期性 ReSum 总结续跑；属训练/搜索框架方向，提示“总结后任务状态连续”重要 |
| 7 | `2510.11967` | Scaling Long-Horizon LLM Agent via Context-Folding | 是 | 把已闭环子轨迹折叠成摘要的上下文折叠路线 → 本分支 `settled boundary`（闭环边界折叠）启发来源之一 |
| 8 | `2510.06727` | Scaling LLM Multi-turn RL with End-to-end Summarization-based Context Management（SUPO） | 是 | 端到端 RL 训练基于总结的多轮上下文管理；依赖权重训练，插件层不采用 |
| 9 | `2607.05378` | CompactionRL: Reinforcement Learning with Context Compaction for Long-Horizon Agents | 是 | RL 训练 Agent 学会主动触发压缩；插件层不改模型权重，不引入训练依赖 |
| 10 | `2607.23809` | ACM: Agentic Context Management for Long Horizon Tasks | 是 | 将上下文操作封装为 Agent 动作的框架思路 |
| 11 | `2611.31258` | RECAP: Training Long-horizon LLM Agents with Context Compaction | 是 | 结合 RL 与上下文压缩的训练方法；同上不做训练 |
| 12 | `2506.15841` | MEM1: Learning to Synergize Memory and Reasoning for Efficient Long-Horizon Agents | 是 | 记忆与推理协同的紧凑状态 RL 路线；不引入额外训练与记忆模型 |
| 13 | `2503.06692` | InftyThink: Breaking the Length Limits of Long-Context Reasoning in Large Language Models | 是 | 把长链推理分段迭代续写以突破窗口长度；非插件层摘要压缩路线 |
| 14 | `2605.23296` | Parallel Context Compaction for Long-Horizon LLM Agent Serving | 是 | Serving 侧并行压缩多个分支提升吞吐；本分支未采用后台并行多摘要（warm 仅单飞一份草稿） |
| 15 | `2611.25673` | CompAct-Bench: A Benchmark for Working-Context Compaction in Long-Horizon Agent Tasks | 是 | 强调**压缩后能否续跑完成任务**而非 token 缩减率或文本相似度 → 促使本分支重视三段式、checkpoint 与工作账本 |
| 16 | **`2508.21433`** | **The Complexity Trap: Simple Observation Masking Is as Efficient as LLM Summarization for Agent Context Management** | **否（额外保留）** | 简单观察遮蔽有效，**但只证明对旧工具观察有效**，不支持裁剪自然对话/推理链 → 反对把自动小刀作用于一般旧对话 |
| 17 | **`2612.28038`** | **Mark Now, Sweep Later: Scheduling Context Edits under Prefix Caching in LLM Agents（LazySweep）** | **否（额外保留）** | **前缀缓存租金与清扫时机租买模型**：eager masking 账单高 **1.6–2.3 倍** → 直接推翻本分支早期“缓存价硬编码 0.1 + 静态回本步数”的自动小刀 |
| 18 | **`2610.28577`** | **Cache Engineering for Agents** | **否（额外保留）** | 前缀缓存工程实践（稳定前缀布局、命中窗口、TTL/写溢价认知） → 强化前缀字节稳定、左前缀保护与提示开销有界设计 |
| 19 | **`2611.26980`** | **Contexture: Runtime Context Eviction for High-Throughput Agent Serving** | **否（额外保留）** | 高吞吐 serving 场景运行时上下文驱逐调度；面向引擎层调度，插件层只吸收“驱逐时机影响成本”的边界认识 |
| 20 | **`2607.25066`** | **Addressable Recall Compaction for Long Context-Window Control in AI Agents（ARC）** | **否（额外保留）** | 可寻址 ID 存储 + 引用替代观察（NIAH 99.40% 是在“只能外部指针取回”设定下） → 支持可逆归档，但不保证模型会主动召回 |
| 21 | **`2609.26121`** | **DTOC: Dynamic Tool Output Compression for Adaptive Context Management in AI Agents** | **否（额外保留）** | 保留完整工具输出插占位按需恢复；消融证明“只隐藏不给恢复”会掉点且模型差异大 → 支撑无损取回工具 + 摄取外置必须保留精确 query/slice 恢复入口 |

### 5.2 LazySweep（`2612.28038`）：自动小刀被彻底删除的决定性证据

**理论框架——把“标记哪些内容已死”和“何时清扫”分开的在线租买（online rent-buy）问题**：
- 前缀缓存命中 token 的价格通常只有重算的约 **1/10 到 1/50**（甚至更低，因服务商而异），但是**每次改写前缀（哪怕只改一个很小的旧块）都会让它之后的所有后缀失去前缀缓存、必须重算**。
- 若一次清扫净释放 `Δ` token、失效需重算的后缀量为 `R`、写/读价格倍率为 `κ = w/r`，则静态回本所需的后续请求步数为 **`H* = (κ − 1)R / Δ`**。例如 `Δ` 很小（小刀每次只削一小块）而 `R` 很大（后面几十万 token 上下文全部重算）时，`H*` 会大到不切实际；若在 TTL 过期前每次请求本来就已经在付缓存写费，再触发写溢价就更贵。
- **论文实验结果**：
  - 在 **7,215 条会话、7 种价格比** 下评估：LazySweep 调度始终落在事后最优成本的 **6.8% 以内**（固定周期策略最多偏离 **13.5%**）。
  - **5 次预注册 SWE-bench Verified 实测**：激进的即时遮蔽（eager masking）与对照策略的**解题数相差不超过 2 个百分点**（正确率几乎没好到哪去），**但输入账单高出 `1.6–2.3 倍`**。
- **对本分支的直接映射**：
  1. 早期 `src/micro.ts` 自动小刀的成本守卫把缓存读价写死为 `0.1×` 并用静态公式预测回本请求步数，属于 LazySweep 指出的典型**静态前瞻误判**（真实价格倍率、TTL、写溢价、未来剩余轮数都在变）；
  2. 本分支**没有实现完整的 LazySweep 在线调度器**（也没有真实 provider 写/读价倍率、TTL 和累计租金账本接入），只采纳了它最核心的否定结论——**关闭并彻底删除高频自动小刀**，改为模型显式决策的语义摘要压缩；
  3. 同样道理适用于 `acc-hint`：注入提示本身也增加输入前缀，提示内容过期后不应永久滞留成为持续重发成本（所以 0.9.4/0.9.5 在压缩时清理过期 hint，同时 normal 保护已缓存左前缀不被无谓重写）。

### 5.3 The Complexity Trap（`2508.21433`）：机械遮蔽的适用边界

- **结论**：在 SWE-bench Verified、5 种模型配置上，简单遮蔽旧的**环境观察（environment observation，即工具输出）**成本约为原始的一半，解题率与 LLM 摘要**持平或略高**，混合方法还能进一步降本。
- **边界限定**：它验证的是**对旧工具观察按规则遮蔽**，并没有证明机械裁剪**自然对话、用户意图、推理链或决策上下文**是安全的。
- 早期自动小刀切的是“一般旧对话块”（不限于纯工具输出），超出了该证据的支持范围；这也是本分支删除自动小刀、只允许模型显式摘要（`compress_context`）加**针对超大单文本工具输出**的可逆摄取外置（并附字符阈值、0.85 净省比、读写工具排除保护）的原因。

### 5.4 可逆归档与召回现实：ARC、DTOC 与 0.9.2 负结果复盘

- **ARC（`2607.25066`）**：把工具观察放进 append-only、ID 可寻址的外部存储，用显式引用替代旧观察；在 Qwen3-8B/32B 的 NIAH 任务达到 **99.40% exact answer**——但注意这是**“目标信息只能从外部指针取回、别无他处可读”**的特定实验设定。
- **DTOC（`2609.26121`）**：保留完整工具输出、插入紧凑占位符并按需恢复。可逆性消融表明：**只隐藏不提供恢复会掉点**，而不同模型恢复效果差异明显。
- **对本分支的启示**：可逆归档（SQLite+zstd 原文 + `read_archived_tool`/`search_archived_tools`）和图像引用（`read_archived_image`）方向是对的、值得保留；**但“归档成功”绝不等于“模型会正确、经济地召回”**。在编码 Agent 场景里，文件还在本地磁盘上，模型往往直接重新 `read` 文件而不是调归档工具；即便调归档工具，也可能多轮检索把省下的 token 又花出去。
- **本机 0.9.2 的真实负结果复盘（`c97cd40`，小样本探索每组 1 个样本，不宣称统计显著）**：
  - P2 沙箱真实模型 A/B（公开合成 fixture）：
    * **49.7k 字符大 JSON**：外置 ON 比 OFF **净省 `65,036` tokens / `15,394 ms`**——因为 OFF 直接把超长原文塞进上下文导致膨胀触发了 forced strong 强压；
    * **16.7k 字符搜索输出**：外置 ON 反而**净增 `16,163` tokens / `2,050 ms`**；
    * **40.8k 字符长日志**：外置 ON 反而**净增 `12,298` tokens / `14,448 ms`**。
  - 原因分析：ON 侧摘要指针没直接包含精确答案行，模型去调了 **`2 / 2 / 4` 次** `read_archived_tool` 恢复，每多一轮模型往返都要重发一遍上下文；而 OFF 侧通常 **2 次主请求**就直接答完了。额外轮次重发上下文的成本超过了外置瞬间省下的 token！
  - 当时的解析缺陷与修复（促成了 `0.9.2`）：①DSH grep 的 `Found N matches` + 文件名行 + `Line N: body` 格式未被旧 `summarizeSearch` 识别而误退化成 text-evidence；②日志 `HH:MM:SS` 时间戳行被旧 `file:line:body` 正则误判为搜索命中导致摘要漏行。`0.9.2` 加入分类型阈值（JSON 8192、搜索/日志 49152）和正确的 grep/时间戳识别，指针提示优先用聚焦 `query` 或小切片。
  - **0.9.5 的补充**：独立测试在 `read` 大 JSON 上发现 `ingestExternalize` 会干扰精确读文件（它其实需要完整内容），因此加入了排除 `read/write/edit` 名单（见 §3）。

### 5.5 摘要质量、触发与 Serving/RL 路线的取舍边界

- **SelfCompact（`2606.23525`）+ Focus（`2601.07190`）**：说明自主压缩既需要“工具 + rubric 准则”也需要足够强的指令压力，单靠模型自觉它会偷懒不压；但硬压也可能打断未闭环的工作。对应本分支的 `CLOSED/SAFE` 准则 + L1 静默 → L2 里程碑 → L3 通牒 → 强制轮的四级升级曲线。
- **ACON（`2510.00615`）**：压缩指令应该根据失败轨迹持续迭代（例如摘要漏了精确错误信息、漏了“某方案已试过失败”导致后续重复踩坑），而不是无限堆砌固定模板或单纯加大 token 预算。
- **CompAct-Bench（`2611.25673`）**：**评价压缩的核心指标是压缩后能否续跑完成任务**，而不是单次压缩释放多少 token 或摘要和原文的余弦相似度。前沿模型在激进压缩下仍会显著退化，失败既来自信息遗漏，也来自**任务状态扭曲**（例如把“尚未解决/待验证”写成“已得出结论”）。
  - 这是本分支坚持以下设计的最重要理由：①三段式工作态摘要（established findings / workspace state / remaining actions）；②压缩前强制写盘会话 checkpoint（恢复详细细节的外存锚点）；③确定性工作账本（把命令退出码和改过的文件作为不可被模型“记错”的宿主证据附上）；④ `warmHandoff` 草稿只在 `usePrepared:true` 显式提交而不自动覆盖（后台草稿把未完成状态写偏时由模型把关）。
  - 反过来也提醒我们：`tokensAfter` 下降 93% 只说明“空间让出来了”，**不代表长任务成功率也有同样保证**。
- **Serving / RL / SFT 路线（其余 11 篇左右）**：Context-Folding、CompactionRL、RECAP、SUPO、ACM、AgentFold、CAT、ReSum、InftyThink、Parallel Context Compaction、Cache Engineering、Contexture 等大多涉及 RL/SFT 轨迹训练、专用推理引擎 KV 槽位操作、分支并行 serving 调度。**DSH 插件层无法直接改模型权重或操控引擎 KV 槽位**，因此本分支明确不引入训练依赖、不引入本地小摘要模型（如蒸馏摘要器）、也不做后台并行多摘要共识。0.9.0 的 `warmHandoff` 只是有严格边界的 opt-in 例外：单飞复用主请求前缀后台预写草稿、显式提交、自付费用、不承诺缓存命中。

### 5.6 外部开源插件/项目调研的影响（区分“复制代码”与“借鉴思想”）

本分支多轮调研了外部上下文管理项目（记录在 `THIRD_PARTY_NOTICES.md` 的归属清单里）：

1. **`context-tomb-stone`（`Lng-ux`，v0.5.1，MIT）——有代码/格式改写来源**：
   - `src/tombstone.ts` 的 SQLite 账本 schema、zstd blob 存储、墓碑格式 `[已归档] #id ...` 与基本读写兼容独立改写自该项目，因此保留完整 MIT 许可原文与 `Copyright (c) 2026 Lng-ux`。
   - 本分支在它之上加了摘要 `Folded archive index`、自建的 `archive-index.ts`（双 FTS RRF）和摄取外置指针。
2. **早期自动小刀衍生自 `dsh-live-compact-x` / `dsh-live-compact`**：0.7.1 已**连代码带版权块全部移除**（`THIRD_PARTY_NOTICES.md` 只保留一句历史说明），当前发布包不再分发这部分代码。
3. **`dsh-context-compression-improved`（CCI，WilliamShi666 原始 selector + drscrewdriver fork 扩展，MIT）——仅思想参考**：其 fresh 工具输出 reducer 分类法与“只读影子评估（shadow evaluation）”思路启发了 `freshShadow.ts`（默认关闭只统计不改写）。**没有打包 CCI 代码或它的分词器资源**。
4. **`dsh-prime-memory`（drscrewdriver，MIT）——仅正交研究参考**：作为跨会话长期记忆系统研究过，与本插件的单会话内上下文压缩正交，**未包含其代码**。
5. **0.9.0 warm 与多模态研究参考的 5 个项目（仅思想、独立实现）**：`pi-prefix-cache-compaction`、`hermes-warm-compaction`、`pi-kvc`、`pi-context-logbook`、`context-attachment-manager`。它们的“复用前缀在尾部追加指令做后台摘要”、“维护不可变附件引用并在摘要中记引用 ID”等思想启发了 `warmHandoff` 和 `mediaArchive`；代码由本分支针对 DSH `llm/stream` waterfall 和 `ImageAttachmentRef` 接口独立实现，**未复制或打包它们的代码**。
6. **0.8.0 三项外部调研源头**：除论文外，当时还调研了 `context-mode`（工具输出本地索引与按需取回）、`billion-context`（大上下文与归档检索）等项目，只选用了与本架构兼容、不自动改历史前缀的“确定性工作账本 + 摄取外置 + 归档分块检索”三项。

### 5.7 尚未被证据闭环的边界（诚实清单，不做超出证据的承诺）

- **小刀删除后的长期账单与正确率**：完成的是静态彻底删除、单元/集成回归与逻辑复盘，**没有做大规模同任务配对的长期账单 A/B**，不能声称“实测省了 X% 钱”。
- **strong 全候选的长期影响**：`dd251877` 离线回放、本机一次真实强压（prompt `732,567 → 41,624` 降 94.32%）和隔离测试证明了“强压时能把表面压下去”，但长期看模型失去未 keep 的候选细节后是否更容易走弯路，仍需同任务续跑评测（CompAct-Bench 视角）。
- **召回率与磁盘/隐私成本**：归档原文以 zstd 存在本地 SQLite 中（只增不减、无自动 GC、`refcount` 只增不减），包含未脱敏的原始工具输出；模型实际调用 `read_archived_tool`/`search_archived_tools` 的频率和取回收益因任务和模型而异。
- **确定性工作账本的脱敏局限**：`redactLedgerText` 是 6 步正则 best-effort，本机 P3 合成审计已证明它会漏掉 `AKIA` AWS key、PEM 私钥、URL userinfo、中文“密码”键名、带引号 JSON 键名等形态（详见 [03 分册 §4.3](./03-archive-ledger-and-ingest.md)）。**不要把工作账本当保密机制**。
- **warmHandoff 的成本与截断风险**：后台请求消耗真实 provider token；长推理模型可能吃光 `maxTokens` 返回 `max-tokens` 导致草稿作废（独立测试报告中观察到 `reasoningTokens` 接近或超过上限的样本）。其经济性依赖 provider 是否命中前缀缓存。

---

## 6. 当前未提交工作区改动与已安装 `0.9.5` 的关系（开发必读）

为了避免下一位开发者看着 `package.json` 的 `version` 产生困惑，必须清楚下面这套“已提交 vs 未提交 vs 已安装包”的精确对应关系：

| 维度 | HEAD 已提交（当前 `4fbca0b`，`package.json` 等代码配置同 `8af602c`） | 当前工作区未提交（4 个 ` M` 文件） | desktop 已安装运行的 `0.9.5` |
|---|---|---|---|
| 来源 | 分支正常提交链（`d7e6d7d` 后加文案收尾 `8af602c`，再加纯文档提交 `4fbca0b`） | 2026-12-24 遗留的 DSH 0.4 适配改动（一直有意不提交进功能 commit，保持 unstaged） | 用**隔离干净目录**构建：`git archive d7e6d7d` 解包后 + 加上这 4 个未提交适配文件（并把 `package.json` version 设为 `0.9.5`）构建、打包、安装 |
| `package.json` | `version: "0.9.2"`；`engines.dsh: ">=0.3.0-rc.2 <0.4.0"`；peer/devDeps 为 `0.3.0-rc.2` 线 | `version: "0.9.3"`（脏值，不是安装版本！）；`engines.dsh` 及 **17 个 `@deepseek-ai/dsh-*` peerDeps** + **2 个运行 deps**（`dsh-typert-protocol`、`dsh-util-values`）放宽为 `<0.5.0-0`（另有 `@deepseek-ai/cordis` peer 保持 `^4.2.0` 不变，故 peerDependencies 总数为 **18**；`schemastery`、`zod` 未变）；38 个 `dsh-*` devDeps 升到 `0.4.0-alpha.1` | 包内 `version: "0.9.5"`，`engines.dsh: ">=0.3.0-rc.2 <0.5.0-0"` |
| `pnpm-lock.yaml` / `pnpm-workspace.yaml` | 锁定 `0.3.0-rc.2` 依赖树 | 锁定 `0.4.0-alpha.1` 依赖树（diff +885/−807）；`pnpm-workspace.yaml` 增加 **75 个** `minimumReleaseAgeExclude` 条目（放行 alpha 包供应链最小发布年龄） | 运行时用 desktop profile 自己的依赖树（由 pnpm 安装 tarball 时按 profile 解析） |
| `src/index.ts` overflow 监听 | 监听 **`agent/request-error`**（第 235–244 行）：`payload.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE` | 改为监听 **`agent/request-finish`**（第 235–245 行）：`({ agent, reason })`，判断 `(reason.kind === 'error' \|\| reason.kind === 'aborted') && reason.failure.code === CONTEXT_WINDOW_EXCEEDED_CODE` | 包含 `request-finish` 版本（含 `0.9.5` 第一批守卫代码 + 此 hunk；**不包含 `8af602c` 的文案微调**，因为 `8af602c` 是在安装后才提交的纯文字修改） |

**构建顺序提醒**：这 4 个未提交文件不能丢（尤其 `src/index.ts` 的 `request-finish` 兼容——在 DSH `0.4.0-alpha.1` 下如果退回 HEAD 的 `agent/request-error`，真实上下文溢出可能收不到回调；以及测试在 `0.4.0-alpha.1` 依赖下适配了 `ctx.agents.create`）。同时**做功能 commit 时不要 `git add -A` 把它们裹挟提交**，若将来决定正式提交 0.4 升级，应作为独立的 `chore(deps)/fix: DSH 0.4 compatibility` 提交并一并把 `package.json` version 梳理正确。详细构建与打包流程见 [08 分册](./08-build-test-install-and-operations.md)。

---

## 7. 版权与第三方归属（`THIRD_PARTY_NOTICES.md`）

完整法律文本见仓库根目录 [`THIRD_PARTY_NOTICES.md`](../THIRD_PARTY_NOTICES.md)（已列入 `package.json` `files` 随包发布），要点归纳：

1. **派生上游**：本插件 fork 自 `a1398394385/dsh-active-compression`（<https://github.com/a1398394385/dsh-active-compression>），上游作者 **帅麾（`@a1398394385`，提交亦署名 `Mr.XYS`）**，许可 MIT（`Copyright (c) 2026 帅麾`）。保留的上游代码、修复与文档权利归原作者；`THIRD_PARTY_NOTICES.md` 注明本分支早期还吸收了上游评审中关于里程碑守卫、配置热重载、反对自动小刀与定价/基线的设计经验。
2. **CTM 兼容账本部分（MIT）**：`src/tombstone.ts` 的最小无损工具结果归档、SQLite schema、zstd blob 与墓碑格式独立改写自 **`Lng-ux/context-tomb-stone`**（<https://github.com/Lng-ux/context-tomb-stone>，参考版本 `0.5.1`），文件内完整保留了 `Copyright (c) 2026 Lng-ux` 及 MIT 许可证英文全文。
3. **仅思想参考、未包含代码的项目**（`THIRD_PARTY_NOTICES.md` 第 12–16 行单列 `Research attribution (ideas only)`）：CCI（WilliamShi666 / drscrewdriver）、`dsh-prime-memory`（drscrewdriver）、warm/多模态研究的 5 个项目（`pi-prefix-cache-compaction`、`hermes-warm-compaction`、`pi-kvc`、`pi-context-logbook`、`context-attachment-manager`）。
4. **已移除代码的版权清理**：自动小刀模块及其 `dsh-live-compact-x` 衍生代码已在 0.7.1 彻底移除并撤下对应版权块，当前发布版不再分发（历史版权记录保留在 git 历史中）。
5. **插件自身其余代码**：采用项目自身 MIT 许可。根目录 `README.md` 末尾「第三方代码与版权声明」节只列了上游、CCI/prime-memory 和 CTM 三项摘要，**完整名单以 `THIRD_PARTY_NOTICES.md` 为准**。
