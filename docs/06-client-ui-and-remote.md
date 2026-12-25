# 06 · 客户端挂件、工具卡、设置页与 Remote 接口

> 适用范围：当前本地分支（`feat/lossless-archive-microcut`，当前 HEAD `4fbca0b`；代码基线与 `8af602c` 一致，外加工作区既有 DSH 0.4 兼容改动）。
> 本册依据 `src/client/`、`src/remote.ts`、`src/dock-host.ts`、`src/preset-toggle.ts`、`src/types.ts` 与 `scripts/build.mjs` 逐行核对。
> 导航：[返回文档索引](./README.md) · [配置字段完整语义](./02-configuration-and-tiers.md) · [构建细节](./08-build-test-install-and-operations.md)

---

## 1. 客户端包与入口（`src/client/index.ts`）

### 1.1 包导出与浏览器模块形态

`package.json` 声明：

- `dsh.bundle.patch` = `"./cordis.patch.yml"`：把 Host 插件 `id: active-compression` 挂载到 profile 根目录。
- `dsh.client` = `{ platform: "web", inject: ["@deepseek-ai/dsh-api-remotes", "@deepseek-ai/dsh-client-locale", "@deepseek-ai/dsh-client-ui-chat", "@deepseek-ai/dsh-client-ui-conversation", "@deepseek-ai/dsh-client-ui-settings"] }`。
  - 注意：`package.json` 的 `inject` 列表里**没有**列出 `@deepseek-ai/dsh-client-ui-primitives`，但设置页组件实际 import 了它的 `/client` 组件——这是源码与 manifest 声明的真实差异（线上组件若由其他已加载插件提供依赖，宿主模块系统才能解析）。
- 浏览器入口 `src/client/index.ts` 导出的 Cordis 插件 `inject = ['remote', 'slots', 'locale']`（`src/client/index.ts:33`）；`apply` 内部再 `ctx.inject(['remote.activeCompression', 'slots', 'locale'], ...)`（第 56 行）并可选 `child.inject(['configForms'], ...)`（第 71 行）。
- 产物由 `scripts/build.mjs` 构建成 **`window.__ModuleLoader__.load({ id: 'dsh-active-compression', factory: (require) => {...}, meta: () => ({ stylesheets }) })`** 形式的 CJS closure factory（详见 [08 分册构建流水线](./08-build-test-install-and-operations.md)）。当前 DSH 浏览器模块系统只调用 `factory`、不读取 `meta().stylesheets`，因此 `build.mjs` 会在 `factory` 之前插入一段 IIFE，把 CSS 注入 `<style data-dsh-css="dsh-active-compression">`（`scripts/build.mjs:95-109`）。

### 1.2 入口注册的组件、字典与事件

| 注册对象 | Slot / 标识 | 说明 |
|---|---|---|
| 语言包 | `ctx.locale.register('activeCompression', { en, zh })`（`src/client/index.ts:57`） | `src/client/locales.ts` 导出 `en` 与 `zh`，各 **172** 个 key（TS 类型保证 `zh` 对 `en` 100% 覆盖） |
| 设置分区 | `'settings.section'`，`id: 'active-compression'`，`order: 25` | 中文标题为 **`主动上下文压缩`**，英文 **`Active context compression`**（`src/client/locales.ts` 的 `nav`） |
| 挂件 | `applyAccDock(...)` → slot `'conversation.composer.dock'` | `id: 'active-compression#dock'`，`order: 100`（`src/client/acc-dock.ts:1026-1035`） |
| 工具卡 | `'tool.call.toolview'`，`key: 'compress_context'` | 组件 `CompressToolCard`（`src/client/index.ts:131-142`） |
| 工具卡 | `'tool.call.toolview'`，`key: 'context_status'` | 组件 `StatusToolCard`（同上） |

补充说明：

1. **导航名称差异**：根 `README.md` 多处写“设置 → ACC 压缩”，但当前代码中的实际设置左侧导航与页面标题是 **`主动上下文压缩`** / **`Active context compression`**。
2. **挂件字典独立**：`src/client/acc-dock.ts` 自己维护一套命名空间 **`contextDock`**（**78** 个 `"ctx.*"` key，zh/en 各一份），通过 `ctx.locale.register('contextDock', { zh, en })` 注册（第 895 行）；与 `locales.ts` 的 `activeCompression` 字典互不相同。`tr(t, key, vars)`（第 288–293 行）在宿主 `t(key)` 未命中时回退到内置中文再做 `{var}` 插值。
3. **`locale/*.json` 不是 UI 文案**：仓库 `locale/` 下的 8 个语言文件（`de/en/es/fr/ja/pt/ru/zh`）只有 `meta.title` 与 `meta.description`（用于插件市场元数据），不参与设置页或挂件渲染。
4. **Host 连接重置重载**：客户端监听 `connection/reset` 触发重新拉取 `overview`（`src/client/index.ts:122`）。

---

## 2. Composer Dock 挂件（`src/client/acc-dock.ts`）

### 2.1 挂载位置、命名残留与 `overrideOfficialDock`

- **真实挂载位置**：`conversation.composer.dock`（输入框 composer 下方的 dock 容器 `[data-composer-dock]`），`id: "active-compression#dock"`，`order: 100`，locale `contextDock`（`src/client/acc-dock.ts:1026-1035`）。
  - **不是右侧会话面板**：全仓 `src/` 没有注册 `conversation.session.panel.section` 或其他右侧面板 slot。上游 `v0.5.4+` 采用的 `conversation.session.panel.section` 右侧分栏在本分支没有采用。根 `README.md:108` 中“输入框右侧”的文字描述不够精确，应以 composer 下方 dock 行为准。
  - 设置项 `fieldOverrideOfficialDockHint` 的中文文案写的是“输入框下方显示压缩数据挂件”，与代码一致。
- **命名残留**：`/context-dock/api` 路由前缀、`dock-host.ts` 里的 `name = "dsh-context-dock"`、`<style data-plugin-css="dsh-context-dock">` 与字典名 `contextDock` 都是早期把独立 `context-dock` 移植进 ACC 时留下的命名；本分支**不依赖**第三方 `context-dock` 插件。另注意 `src/client/acc-dock.ts:1` 与 `src/dock-host.ts:1` 首行都带有 `// @ts-nocheck`（源码注释说明运行时行为由浏览器/host 夹具覆盖），加上 `src/tombstone.ts:1` 全仓共 **3 个** `@ts-nocheck` 文件，它们不受 `tsc` 类型检查约束，改动后必须跑 Vitest 与构建/浏览器运行验证。

`overrideOfficialDock`（schema 默认 `true`，`src/config.ts:106`）的两层作用：

1. **是否渲染 ACC 挂件**（`AccDockSlot`，`src/client/acc-dock.ts:884-893`）：客户端通过 `configStore.getSnapshot().fields.overrideOfficialDock?.text !== 'false'` 判断开关（`src/client/index.ts:65-68`，随配置快照订阅热切换）。设为 `'false'` 时组件返回 `null`，ACC 挂件完全不渲染。
2. **是否隐藏 DSH 内置上下文圆环**（`hideNativeMeter`，`src/client/acc-dock.ts:418-454, 638-643`）：当 ACC 挂件已挂载、且能通过 `contextPressure` 投影读到有效上下文读数（`projectedTokens ?? pressureTokens` 与 `contextWindow > 0`）时，用 `MutationObserver` 在 `[data-composer-dock]` 的直接子元素中查找匹配官方圆环结构（`button[aria-haspopup="dialog"] svg[viewBox="0 0 14 14"] circle[cx="7"][cy="7"][r="5.5"]`）的 `<span>`，加 `data-ctx-dock-native` 属性并设 `display:none!important`。组件卸载或失去上下文读数时断开 observer 并恢复原 inline display。
   - 这是 **DOM 层精确隐藏官方圆环按钮**，**不是**卸载官方插件；带有 `data-context-dock-root`、`data-spine-context-root` 等标识的其他挂件不会被隐藏。
   - 若上下文读数为 `null`：ACC 触发器仍渲染（只显示圆环不显示百分比），官方圆环也不会被隐藏。

### 2.2 常驻触发器与弹窗结构

- **常驻触发器**（`.ctx-trigger`，第 704–720 行）：14×14 SVG 圆环（`viewBox="0 0 14 14"`，`cx=7, cy=7, r=5.5`，`strokeDasharray` 按整数百分比旋转 -90°）+ 整数百分比（`percent !== null` 时显示）；`aria-haspopup="dialog"`、`aria-expanded` 实时反映弹窗开关。
- **展开弹窗**（`.ctx-panel`，`role="dialog"`，`data-acc-panel`）：
  - 通过 `createPortal` 挂到 `document.body`；宽度 `min(372px, calc(100vw - 24px))`，`max-height: calc(100dvh - 24px)`，`z-index: 1100`，默认定位在触发器上方（上方空间 `< 12px` 时改放下方，左右保留 `12px` 视口边距）。
  - **字号独立性**：`.ctx-panel` 定义自己的 `--ctx-panel-font-size: 13px` 和 `--ctx-panel-line-height: 20px`（`acc-dock.ts` 内联 CSS 第 24 行，提交 `0e1d47b`），弹窗内绝大多数子元素继承 `13px/20px`（少数单位/徽章固定 `11px/12px`），因此**全局 DSH 字体放大不会撑乱弹窗布局**；而常驻触发器 `.ctx-trigger` 仍使用 `--dsh-content-font-size-secondary` 跟随宿主次级字体。

弹窗从上到下依次渲染（第 787–862 行）：

| 顺序 | 区块 | 展示规则 |
|---|---|---|
| 1 | 头部 `.ctx-head` | 标题 `压缩数据`（`ctx.title`）、连接状态胶囊（`读取中` 蓝 / `已连接` 绿 / `未连接` 灰）、副标题（有读数时 `上下文 {percent}% · ~{used} / {window}`，无读数时 `上下文读数不可用`）、刷新图标按钮 |
| 2 | 上下文占比条 `.ctx-meter` | 仅 `context !== null` 时显示；刻度线在固定 **40% / 60% / 80%**（纯视觉刻度，不读取配置的 L1/L2/L3） |
| 3 | 错误横幅 `.ctx-banner` | `state.error` → `刷新失败：{message}`（`role="alert"`）；`openError` → `无法打开检查点：{message}` |
| 4 | 主体区（五选一） | 见下方主体分支表 |
| 5 | Markdown 检查点卡片 | **在所有主体分支（含 loading / error / empty）下都会渲染**（详见 2.5） |
| 6 | 底部 `.ctx-foot` | 仅显示 `更新于 {HH:mm:ss}` 或刷新时 `正在刷新…` |

主体区五种状态：

1. **加载中且无旧数据**（`state.loading && data === null`）：`EmptyState kind="loading"`（`正在读取压缩记录`）。
2. **读取失败且无旧数据**：`EmptyState kind="error"`（`数据暂时不可用`）+ 「重试」按钮；若已有旧数据而刷新失败，保留旧数据仅弹顶部错误横幅。
3. **ACC 服务不可用**（`acc.available !== true`）：`EmptyState kind="unavailable"`（`压缩服务未连接`），提示确认插件已安装并接管当前预设。
4. **无压缩记录**（`summary.count === 0`）：`EmptyState kind="empty"`（`尚无压缩记录`）。此状态下不渲染 Hero/KPI/墓碑条/历史列表，但下方 Markdown 检查点卡片仍显示。
5. **正常数据态**（`summary.count > 0`）：渲染 Hero、3 列 KPI、墓碑总览条（若有归档）、历史列表。

---

### 2.3 正常数据态的 Hero、KPI、墓碑条与历史记录

#### Hero 卡片（`.ctx-hero`）

- **左侧指标名称与数值口径**（`acc-dock.ts:693-694, 738-745`）：
  - 汇总所有当前会话记录行的 `releasedTokens`：`promptDropTokens` 为有限数时取 `max(0, promptDropTokens)`（实测值），否则回退取 `max(0, savedTokens)`（估算值）——**逐行实测优先混合求和**。
  - 标签根据实测数据覆盖情况三选一：
    * 没有任何一行有有效 `promptDropTokens` → `累计估算净释放`；
    * 所有行都有有效 `promptDropTokens` → `累计实测下降`；
    * 部分行有实测 → `累计释放（实测优先）`。
  - 数值显示为 `−{fmtTokens(releasedTokens)} tok`。
- **右侧计数**：大号总压缩次数 `summary.count` + `压缩次数`；当 `forced > 0` 时旁边显示红色 `!` 圆形徽章，悬停提示 `其中强制压缩 {count} 次`。

#### KPI 卡片（`.ctx-kpis`）——只有 3 列

网格 `grid-template-columns: repeat(3, minmax(0, 1fr))`（`acc-dock.ts:56`），**没有第 4 列“强制”卡片**（字典里虽有 `ctx.kpiForced` 但未在 JSX 渲染）：

1. **普通**：`summary.normal`
2. **强力**：`summary.strong`（CSS 类 `.is-strong` 存在但颜色仍为主文字色）
3. **平均摘要**：`{fmtTokens(summary.averageSummaryTokens)} tok`

> 旧 `micro` 记录的去向：`0.7.2` 起持久层允许读取历史 `method: 'micro'` 记录，但 `src/client/` 与 `src/` 业务逻辑中已**没有**任何 `micro` 分支（0 个小刀 UI）。在挂件 `summarizeRows`（第 365–387 行）与设置页中，非 `'strong'` 的记录都归入 **`普通`**。

#### 墓碑归档总览条（`.ctx-tomb`）

仅当 `summary.archivedTools > 0` 时显示：`墓碑归档 {count} 条 · 无损可回取`、`原始 {raw} → 墓碑 {tomb}`（B/KiB/MiB/GiB 格式化）；若 `archivedRawBytes > archivedTombBytes` 再显示绿色 `少占 {size}`。注意这里的字节数来自 ACC 压缩记录中的 `archivedRawBytes` / `archivedTombBytes` 统计字段，不是磁盘上的 SQLite 文件体积。

#### 历史压缩记录列表（`.ctx-history`）

- 数据源：`overview().rows` 按 `row.sessionId === 当前 sessionId` 过滤（`acc-dock.ts:919-921`）。
- **无分页控件**：把过滤出的行全部渲染到 `.ctx-history` 容器内（`max-height: 412px` 内部纵向滚动）。分页只在[设置页历史记录分页](#44-统计卡片与历史压缩记录分页)有。
- 单条卡片（`HistoryEntry`，第 504–541 行）：

| 部分 | 内容 |
|---|---|
| 左侧竖条 | 统一蓝色 `#5aaee8`（`strong` 也设为同色） |
| 顶部标签 | `强力`（中性近白色标签）或 `普通`（浅蓝标签）；`forced` 加 `强制`（珊瑚红标签）；`archivedToolCount > 0` 加 `墓碑 {count}`（灰色标签）；`degradedAppend` 加 `降级`（紫色标签，与设置页的 `尾部` 文案不同） |
| 顶部右侧时间 | `MM-DD HH:mm` |
| 主行左侧区间 | `<b>{tokensBefore}</b> → <b>{after}</b>`：若有实测 `promptDropTokens`，`after = max(0, tokensBefore - max(0, promptDropTokens))` 并附绿色 `↓{fmtTokens(drop)}`；无实测则显示记录中的 `tokensAfter` |
| 主行右侧节省 | 有实测：只显示 `−{pct}%`（1 位小数）；无实测：显示 `≈−{fmtTokens(savedTokens)} −{pct}%`（`≈` 表示估算）。`pct = clamp(drop / tokensBefore * 100, 0, 100)` |
| 底部 meta 行 | `折叠 {n} 块`、`保留 {n} 块`、`摘要 {n} tok`；`pageFaults > 0` 时加 `重读 {n}`；`prefixRetention != null` 时最右显示 `稳态缓存 {percent}`（保留 1 位小数，`>= 0.9` 时变绿色 `.is-good`） |

### 2.4 数据来源、缓存与轮询

- **Remote 获取**：通过 `ctx.inject(['remote.activeCompression'], ...)` 拿到代理（取不到时回退 `ctx.remote?.activeCompression`）。拉取 `overview()` 后检查 Typert 返回包 `result.ok === true`。
- **模块级共享缓存**：`accCache = { rows: 全量 rows, at: Date.now() }` 缓存在浏览器模块内存中（仅缓存 `rows`）；弹窗首次打开时 `readAcc(false)` 若命中缓存直接复用，同时 `fetchCheckpoint` 单独拉检查点元数据。
- **后台轮询**（`acc-dock.ts:963-1002`）：
  - 正常间隔为 **`ACC_BACKGROUND_MS = 10_000`（10 秒）**（注意字典里有个未渲染的 `ctx.footNote` 写着“自动刷新 15s”，与实际 10s 不符，不要采信）。
  - 拉取失败或未连接时退避到 **2 秒**重试。
  - 浏览器标签页 `document.visibilityState === 'hidden'` 时跳过网络请求；回到 `visible` 时立即拉一次。
- **弹窗打开与手动刷新**：每次打开弹窗都会强制重拉 checkpoint 元数据（`refreshCheckpointOnly()`，刻意避免使用压缩前缓存的检查点状态）；手动点刷新按钮调用 `load(true)` 强制请求 `overview`，有旧数据时不清空面板内容、只让刷新图标转圈，并用递增 `requestId` 丢弃过期响应。

### 2.5 Markdown 检查点卡片与 HTTP 路由

挂件底部的 Markdown 检查点卡片只针对**当前会话唯一一个固定文件** `<cwd>/.acc-checkpoints/ACC_CHECKPOINT.<sessionId>.md`：

- **谁写这个文件**：由模型按系统提示 `CHECKPOINT` 规则自己调用文件写入工具维护（`src/prompt.ts` 要求“每次压缩前创建/更新并确认写成功”，`dcddc08` 引入）。Host 插件**不会代写 checkpoint 正文**，只查询文件元数据并提供系统默认程序打开能力。
- **状态徽章与卡片**（`checkpointModel`，`acc-dock.ts:397-410, 814-857`）：

| 状态（条件） | 徽章文案 | 显示内容 | 按钮 |
|---|---|---|---|
| 初始加载中 | `读取中`（灰） | `正在读取检查点信息…` | 无 |
| `exists === true && sizeBytes > 0` | `已落盘`（绿） | 格式化大小、`{n} 字节`（千分位）、`{相对时间}更新`（`刚刚` / 分钟前 / 小时前 / 天前，超 30 天显示 `MM-DD HH:mm`） | `直接打开`、`打开文件夹` 两个图标按钮 |
| `exists === true && sizeBytes === 0` | `空文件`（琥珀） | `0 B`、`0 字节` 等 | 同上两个按钮可用 |
| `!exists && reason === 'missing'` | `未落盘`（灰） | 提示 `压缩前应先写入本会话专属检查点` | 无 |
| 其他失败（如 `session-not-found`、`cwd-unavailable`、请求失败） | `读取失败`（红） | 提示无法读取元数据 | 无 |

- UI **不展示完整路径或文件名**（`checkpointFileLabel` 只存在于测试导出中）。点击两个打开按钮时弹出的是打开是否成功的横幅，不在挂件内预览 Markdown 正文（预览正文可打开设置页之外的聊天摘要卡片）。

`src/dock-host.ts`（首行 `// @ts-nocheck`）经 `ctx.inject(['webServer'], child => registerAccDockRoutes(child))` 挂载（仅在有 `webServer` 服务时），前缀 **`/context-dock/api`**：

| 方法 | 路径与参数 | 返回与限制 |
|---|---|---|
| `GET` | `/context-dock/api/checkpoint?sessionId=...` | 校验 sessionId 格式（`/^session-[A-Za-z0-9-]+$/`）与是否为当前 live session；`stat` 检查点文件返回 `{ exists, sizeBytes, mtimeMs, path: ".acc-checkpoints/ACC_CHECKPOINT.<sessionId>.md", reason? }`；`reason` 取值：`session-not-found` / `cwd-unavailable` / `missing` / `not-file` / `stat-failed`（另 `invalid-session`）。**不读取文件正文**。 |
| `POST` | `/context-dock/api/open-checkpoint?sessionId=...&target=file\|folder` | `target` 非精确 `'folder'` 一律按 `'file'`；服务端从 live session 的 cwd（优先 `workingDirectory.get(session)`，回退 `session.header.cwd ?? session.cwd`）拼路径，调用系统默认程序打开：win32 `explorer.exe`（folder 用 `/select,<path>`）、darwin `open`（folder 用 `-R`）、其它平台 `xdg-open`。文件不存在返回 **409**，打开失败返回 **500**。 |

**HTTP 安全边界**（`src/dock-host.ts:20, 31-97`）：

- 与官方 `/api` 网关一致的三项信任检查（`isTrustedRequest`）：① `Host` 必须是 loopback（`localhost`、`[::1]`、`127.x.x.x`）或在 `trustedHosts` 内或等于非通配 `bindHost`；② `sec-fetch-site` 不能为 `'cross-site'`；③ 若有 `Origin` 头必须与 `Host` 同 authority。不满足返回 **403 `{ code: 'forbidden', message: 'untrusted host' }`**。
- 非法 sessionId 格式返回 **400 `bad_session`**；未知路径/方法返回 **404 `not_found`**；所有响应带 `cache-control: no-store`。
- 本分支**没有** checkpoint 列表、跨会话筛选、读取正文或编辑 checkpoint 的 Remote/HTTP 接口。

---

## 3. 聊天里的工具卡片

两个工具卡注册在 slot `'tool.call.toolview'`（`src/client/index.ts:131-142`），并使用 `activeCompression` 字典。

### 3.1 `CompressToolCard`（`src/client/CompressToolCard.tsx`，key = `compress_context`）

| 工具阶段/结果 | 渲染形态 |
|---|---|
| 运行中（`phase !== 'result'`） | 居中的 `PhaseLine`（两侧细线 + `TextShimmer` 微光文字），文案 **`上下文压缩`** |
| `block.isError` | 红色 `<p role="alert">`：**`✗ 压缩失败：{结果文本}`** |
| 成功且结果 JSON 含 `ok: true` 与 `compressed` | 普通方式： **`上下文压缩完成 · 已压缩 {count} 活跃块 · 释放 {tokens} 上下文`**；`method === 'strong'`： **`上下文强力压缩完成 · 已压缩 {count} 活跃块 · 释放 {tokens} 上下文`**（`tokens` 用 `formatCompactTokens`：`≥1M` 为 `x.xxM`，`≥10k` 为 `x.xK`，其余千分位整数）。若 JSON 解析失败或结构不符则回退文案 `上下文压缩` |
| 展开内容 | 从工具调用参数 `block.call?.argsRaw` 中解析 `summary` 字符串：**非空**才渲染可点击展开/收起（chevron 旋转）的 Markdown 摘要区（`<MarkdownText variant="compact">`）；若模型用 `usePrepared: true` 提交且未写 `summary` 字段，则只显示不可展开的阶段行 |

### 3.2 `StatusToolCard`（`src/client/StatusToolCard.tsx`，key = `context_status`）

- 使用标准 `DisclosureRow`：放大镜图标 + 固定标题 **`查询上下文`**；运行时显示 running 态，到 `result` 阶段可点击展开，展开后用 `<pre>` 原样显示完整的状态面板文本。
- 折叠时右侧摘要：
  - 用正则匹配结果首行 `[context-status] tier=... active=<activeTokens> ... activeBlocks=<n>`：有 `activeBlocks` 显示 **`活跃块 {blocks} · 占用上下文 {tokens}`**；旧记录没有 `activeBlocks` 字段时只显示 **`占用上下文 {tokens}`**。
  - 正则未匹配时回退显示 `查询上下文`。
  - `isError` 为 true 时显示结果文本的第一行并用错误色标注。

---

## 4. 设置页（`src/client/AccSettingsSection.tsx` 等）

### 4.1 三条配置/状态通道（重要区分）

设置页上的信息来自**三条互不相同的通道**，修改它们的保存机制也不一样：

| 通道 | 载体 | 保存/生效方式 |
|---|---|---|
| 1. Preset 接管状态与压缩统计 | Typert Remote `activeCompression` 的 `overview()` / `setPresetsAccEnabled()` | 写入 profile 的 `cordis.patch.yml` 中各 Preset 的插件配置，Loader 实时重载（见 [4.3](#43-preset-接管开关的状态口径与生效条件)） |
| 2. ACC 参数表单 | 浏览器服务 **`ctx.configForms`**（`src/client/config-form.ts`） | **手动点「保存」原子提交全部脏字段**（不是自动保存）；清空某字段或点「恢复继承值」发 `{ kind: 'clear' }` 清除该字段覆盖，回落到 schema/代码默认值；写入本插件在 `cordis.patch.yml` 中的 `config` |
| 3. `overrideOfficialDock` 客户端表现 | `configStore` 快照订阅 | 随参数表单保存后，客户端挂件订阅自动响应是否渲染；Host 侧不受影响 |

`ctx.configForms` 查找的候选 namespace 依次为 `ACC_ENTRY_KEYS = ['active-compression', 'dsh-active-compression']`（`src/client/config-form.ts:32`），取 `forms.describe().view.namespaces` 中第一个存在的。若 `configForms` 未挂载或两个 namespace 都不在服务列表中，参数表单显示 `formUnavailable`（不可用状态），但 Preset 开关和统计历史仍能正常显示与操作。

字段输入校验（`src/client/config-form.ts:79-112`）：`choice` 只接受选项表内的值（空串映射为 clear，未知值判 `invalid` 显示 `不是该字段接受的值`，不静默改写）；`boolean` 用 `'true'`/`'false'` 字符串转换；`number` 使用 `settingsNumberField`。保存按钮只在存在有效且非空的草稿改动时可用，界面有 `保存`/`保存中…`/`放弃` 按钮。

### 4.2 `config-fields.ts`：5 组 25 行 + 8 个隐藏单位字段

`src/client/config-fields.ts` 把表单字段分为 **5 组、共 25 个可见渲染行**，外加 **`ACC_UNIT_FIELDS` 8 个单位 choice 字段**（不单独成行，只作为数字输入框右侧 `%`/`K` 按钮的编辑目标）。`ACC_CONFIG_FIELDS` 合计 **33** 个字段，与 `Config` 接口的 **35** 个键相差 **2 个未在 UI 暴露的键**：

- **`freshShadow`**（boolean，默认 `false`）：只能写在 `cordis.patch.yml`（见 [04 分册](./04-experimental-and-multimodal.md)）。
- **`summaryDivisor`**（number，默认 `3`）：只能写在 `cordis.patch.yml`（用于控制摘要预算相对于可压 token 的分母，见 [02 分册](./02-configuration-and-tiers.md)）。表单 `SettingsFormModel` 只绑定 `ACC_CONFIG_FIELDS` 中的字段，所以表单不会读取、显示或覆盖 profile 里已有的 `summaryDivisor` 值（保存表单其它字段时也不会把它抹掉）。

#### 各组 25 行字段与控件形态

控件渲染规则（`AccSettingsSection.tsx:128-212`）：
- `boolean` / `choice` → `SegmentedControl` 分段按钮；当前值不在 choices 内时高亮回退到第一个选项（仅显示层，不改存储值）。
- `number` → `<input type="text" inputMode="numeric">`，placeholder 显示 `defaults[unit ?? 'percent']`；带 `unitField` 时右侧显示 `%`/`K` 切换按钮（`unitState.text === 'fixed'` 显示 `K` 否则 `%`），否则按 `FIELD_UNITS` 显示静态单位文字（`tokens` / `字符` / `轮` / `条` / `px` / `KB`）。
- 除 `summaryDivisor` 外，所有数字字段在 `src/config.ts` 的 schema 中**都不设 `.default()`**（刻意留空显示 placeholder），保存清空时发 `clear` 交给 Host 端 `resolveConfig` 使用内置默认（`ACC_DEFAULT_PERCENT_PARAMS` / `ACC_IMAGE_DEFAULTS` / `INGEST_*`）补齐。代码运行时单位默认值全部是 `'percent'`（含 `zoneLimitUnit`；注意 `src/plan.ts` 常量 `ACC_DEFAULT_PARAMS.zoneLimitUnit` 为 `'fixed'`，但 schema `.default('percent')` 与 `resolveConfig` 兜底都是 `'percent'`）。

| 分组 | 渲染行（field） | 控件/单位 | schema 默认（留空时） | placeholder（percent / fixed） |
|---|---|---|---|---|
| **① 计量与作用域** `units` | `overrideOfficialDock` | 分段按钮（显示 ACC 挂件 / 恢复官方） | `true` | — |
| 同上 | `thinkingMode` | 分段选择：`independent`（独立折叠）/ `with-tools`（跟随工具） | `'independent'` | — |
| 同上 | `l1` | 数字 + `l1Unit`（% / K） | 无（代码默认 percent 25） | 25 / 200 |
| 同上 | `l2` | 数字 + `l2Unit` | 无（默认 percent 50） | 50 / 400 |
| 同上 | `l3`（旁有 `L3Tip` 说明气泡） | 数字 + `l3Unit` | 无（默认 percent 80，受真实窗口 80% 护栏夹紧） | 80 / 600 |
| **② 压缩预算** `budget` | `losslessToolArchive` | 开/关 | `true` | — |
| 同上 | `workLedger` | 开/关 | `true` | — |
| 同上 | `ingestExternalize` | 开/关 | `false` | — |
| 同上 | `ingestMinChars` | 数字，静态单位 `字符` | 无（代码默认 8192） | 8192 / 8192 |
| 同上 | `ingestTextMinChars` | 数字，静态单位 `字符` | 无（代码默认 49152） | 49152 / 49152 |
| 同上 | `warmHandoff` | 开/关 | `false` | — |
| 同上 | `mediaArchive` | 开/关 | `false` | — |
| 同上 | `target` | 数字 + `targetUnit` | 无（默认 percent 10） | 10 / 100 |
| 同上 | `minCompress` | 数字 + `minCompressUnit` | 无（默认 percent 15） | 15 / 150 |
| 同上 | `summaryBudgetMax` | 数字 + `summaryBudgetMaxUnit` | 无（默认 percent 1） | 1 / 8 |
| 同上 | `manifestRenderBudget` | 数字，静态单位 `tokens`（**无单位切换**） | 无（代码默认 8000） | 8000 / 8000 |
| **③ 尾部保护区** `tail` | `tailTurns` | 数字，静态单位 `轮` | 无（默认 4） | 4 / 4 |
| 同上 | `tailTokens` | 数字 + `tailTokensUnit` | 无（默认 percent 1；`resolveConfig` 仅 `??` 补默认值、**不做下限夹取**，下限 `0` 仅由 schema `min(0)` 约束） | 1 / 10 |
| 同上 | `tailUserMessages` | 数字，静态单位 `条` | 无（默认 20） | 20 / 20 |
| **④ 强制与守卫** `guard` | `milestoneSteps` | 数字，静态单位 `条`（**上游 v0.8.1 已删此键，本分支保留**） | 无（代码默认 10，profile 常显式设为 2） | 10 / 10 |
| 同上 | `zoneLimitRatio` | 数字 + `zoneLimitUnit`（UI 按钮显示 `%`/`K`；`fixed` 时按 K tokens 换算） | 无（默认 percent 35） | 35 / 35 |
| **⑤ 图片发送压缩** `image` | `imageCompression` | 开/关（**仅启动时安装一次，热改不更新已安装钳制包装，需重载插件生效**） | `true`（profile 常显式设为 `false`） | — |
| 同上 | `imageMaxDimension` | 数字，静态单位 `px`（同上，需重载生效） | 无（默认 1568） | 1568 |
| 同上 | `imageTargetKB` | 数字，静态单位 `KB`（同上） | 无（默认 200） | 200 |
| 同上 | `imageMaxKB` | 数字，静态单位 `KB`（同上） | 无（默认 350） | 350 |

「压缩预算」标题旁的 `UnitTip` 气泡解释 percent / K 的含义与窗口未知时的回退（`unitTipTitle` 等 key）；`l3` 标签旁的 `L3Tip` 气泡解释 L3 不超过真实窗口 80% 的护栏。设置页样式（`AccSettingsSection.module.css`）本身使用固定 px 字号（标题 17px、卡片标题 15px、标签 13.5px、提示 11.5px、tooltip `11.5px/16px`），不随全局字体变量伸缩。

### 4.3 Preset 接管开关的状态口径与生效条件

Preset 控制卡（`AccSettingsSection.tsx:346-398`）显示：

- 顶部状态 Tag：`全部 Preset 已切换为主动压缩`（全就绪绿）或 `存在仍启用内置压缩的 Preset`（混合黄）；批量按钮「全部接管」/「全部恢复」（`nextEnableAcc = !snapshot.allPresetsAccReady`）。
- 每个可编辑 Preset 一行：`auto: 关`/`auto: 开` Tag、`/compact 已隐藏`/`/compact 已开启` Tag、单条按钮「交给主动压缩」/「恢复原生」。
- 按钮禁用条件 `!canToggle`：`!writable || presets.length === 0 || loading || toggling`（所以手动刷新统计期间 Preset 按钮也会短暂禁用）。

**两个容易混淆的状态口径差异**：

1. `readPresetCompactionStatuses`（`src/preset-toggle.ts:29-47, 80-89`）判定 `autoCompactionDisabled` 时只扫描 `plugins` 里 `disabled !== true` 的 `compaction-basic` 项：如果某 preset 里根本没挂 `compaction-basic`（或被 `disabled: true` 禁用），`autoCompactionDisabled` 也是 `true`（“已关闭自动压缩”），因此 UI 的 `accReady` 显示为 true。
2. 而运行时 `isAccEligible`（`src/index.ts:79-85`）**额外要求 `compactionEngineFor` 能找到 `BasicCompactionEngine` 实例**且 `engine.config.auto === false`、`/compact` 不可见——如果用户手动把 `compaction-basic` 删了或整条 `disabled: true`，会出现“设置页显示已接管，但运行时 ACC 不激活”的现象。正常通过设置页「交给主动压缩」按钮开启时走的是 `auto: false`（保留引擎挂载）+ `dsh-command-compact disabled: true`，两者一致。

**本分支没有上游 `v0.8.1` 的 PTC 接管保护**：`preset-toggle.ts` 不检测 `@deepseek-ai/dsh-tool-registry-ptc` 或 `mode: 'ptc'`，`AccPresetStatus` 也没有 `unsupportedReason` 字段（上游对 PTC preset 会标 `unsupportedReason: 'ptc'` 并禁止 Remote 接管）。如果在 PTC 预设上手动关闭内置压缩，ACC 接管资格仍只由上述三个运行时条件决定。

切换 Preset 回原生不会回滚已折叠进 surface 的 `<acc-summary>` 摘要、残桩或已写入 SQLite 的归档数据（代码无反向还原逻辑）；只是把 ACC 工具从该 agent 撤下、停止注入 ACC 提示与压缩前检查，后续压缩交给原生引擎。

### 4.4 统计卡片与「历史压缩记录」分页

#### 时间筛选与上方 6 个指标

- 时间范围选择框 `<select>` 位于「压缩统计」卡片头部，选项 `RANGE_OPTIONS = ['all', '24h', '7d', '30d', '90d']`（默认 `'all'`）。
- **它同时过滤上方 6 个统计格与下方历史列表**：前端用过滤后的 `rangeRows` 调 `summarizeAccRows(rangeRows)`（`src/summary.ts`）重算指标，而不是直接显示 Host 返回的全局 `snapshot.summary`。6 个指标为：
  1. `累计压缩次数`：`totalCompressions`
  2. `累计净释放 tokens`：`totalSavedTokens`（注意这里仍是日志 `savedTokens` 求和，不是 `promptDropTokens` 实测值）
  3. `截至下次改写的估算避免量`：`totalAvoidedTokens`
  4. `平均摘要 tokens`：`averageSummaryTokens`
  5. `同决策调用输入（非增量账单）`：`totalExtraInput + totalExtraCacheRead + totalExtraCacheWrite`（标签已注明含缓存读写、非账单差额）
  6. `后续请求均值`：`averageRequestsAfter.toFixed(1)`

#### 模型筛选

模型 `<select>`（`按模型筛选`）位于「历史压缩记录」卡片头部，仅当 `models.length > 0` 时渲染。候选模型从当前时间范围内的 `rangeRows` 去重并按字典序排序；首项为 `全部模型`（值 `''`）。

#### 分页精确规则（`AccSettingsSection.tsx:83-85, 253-280, 467-528`）

- 常量名 **`HISTORY_PAGE_SIZE = 10`**（每页固定 10 条，不可在 UI 更改每页条数）。
- 过滤链：`rows` → 按 `range` 过滤成 `rangeRows` → 按 `selectedModel` 过滤成 `filteredRows`。
- 页码计算：`totalPages = Math.max(1, Math.ceil(filteredRows.length / 10))`；渲染时取 `safePage = Math.min(page, totalPages)`，切片 `filteredRows.slice((safePage - 1) * 10, safePage * 10)`。
- 页码重置与夹取：
  * 切换时间范围 `onChange`：`setRange(next); setSelectedModel(''); setPage(1)`——**切换时间范围会同时清空模型筛选并回到第 1 页**；另有 `useEffect` 监听 `[range, selectedModel]` 变化时 `setPage(1)` 兜底。
  * 切换模型 `onChange`：`setSelectedModel(...); setPage(1)`。
  * `totalPages` 变化（如手动刷新后记录变少）：`useEffect` 把 `page` 夹到 `Math.min(current, totalPages)`（页数变多不会自动改当前页）。
  * 手动点顶部「刷新」或收到 `connection/reset`：调用 `load()` **不重置页码**（保持当前页，仅受 `totalPages` 变小夹取保护）。
- 分页栏显隐与文案：
  * **只要 `filteredRows.length > 0` 就显示分页栏**——因此只有 1–10 条（不足一页）时同样显示分页栏，只是「上一页」「下一页」都禁用、显示 `第 1 / 1 页`；**只有 `filteredRows.length === 0` 时**隐藏分页栏并显示 `尚无主动压缩记录。`（该文案不区分“从未压缩过”与“筛选后无匹配”）。
  * 左侧范围文案：`显示第 {from}–{to} 条，共 {total} 条`（en `Showing {from}–{to} of {total}`）。
  * 右侧：`上一页` 按钮（`safePage <= 1` 禁用）、`第 {page} / {pages} 页`（CSS `min-width: 68px` 居中）、`下一页` 按钮（`safePage >= totalPages` 禁用）。没有页码数字列表或跳页输入框。
- 历史列表单行字段（与挂件历史卡字段不同，注意区分）：
  - 第 1 行：本地化时间 `toLocaleString()`、会话标题（未命名显示 `未命名会话`）、右侧绿色 `−{formatCompactTokens(savedTokens)}`（**这里用的是 `savedTokens`**）。
  - 第 2 行 Tag：方式标签（`strong` → `tone="warning"` 文案 `强重置`/`strong`；其他 → `tone="neutral"` 文案 `普通`/`normal`；旧 `micro` 也显示为 `普通`）、`forced` 加 `强制`、`degradedAppend` 加 **`尾部`**（`tagDegraded` zh 文案是“尾部”而非“降级”）+ `{compressedCount} / {keptCount} · {tokensBefore} → {tokensAfter}` + 右侧 `估算避免 {tokens}`。
  - 第 3 行 6 个指标：`摘要`、`状态`、`提示`、`请求`、`稳态缓存`（四舍五入为整数百分比）、`页错误`（null 显示 `–`）。
  - 第 4 行 4 个指标：`调用输入`、`额外输出`、`额外缓存读`、`额外缓存写`。
  - 行内不直接显示 `row.model`（模型只用于筛选下拉）或 `decisionTurn`/`depth`。
- 设置页**没有**模拟压缩或清理历史记录按钮；按钮只有「刷新」、表单「保存/放弃/恢复继承值」、Preset 开关与分页翻页。

---

## 5. Typert Remote 服务（`src/remote.ts`）

`AccCompactionRemote` 继承 `TypertRemoteService`，`static inject = ['sessions', 'typert']`，命名空间 **`activeCompression`**，在 Host `apply` 中经 `ctx.inject(['typert'], child => child.plugin(AccCompactionRemote))` 挂载。

**只有两个 `@Remote` 方法**（与预生成的 `generated/typert.remote-client.d.ts` 一致；没有 `saveConfig`/`applySettings`/`stats`/`checkpoint` 方法——设置保存走 `configForms`，统计包含在 `overview` 内）：

### 5.1 `overview(signal?: AbortSignal)`

- Host 实现先 `signal.throwIfAborted()`，然后：
  - `readPresetCompactionStatuses(this.ctx)` 得 `{ writable, presets }`；
  - `await collectAccStats(this.ctx, signal)` 得 `{ summary, rows, cache }`。
- 返回 `AccOverviewSnapshot`（`src/types.ts:164-177`）：
  - `writable: boolean`：是否存在 `configEditor`；
  - `presets: AccPresetStatus[]`：`{ entryId, presetId, name?, autoCompactionDisabled, manualCompactHidden, accReady }`；
  - `allPresetsAccReady: boolean`：`presets.length > 0 && presets.every(p => p.accReady)`（**没有可编辑 Preset 时返回 `false`**）；
  - `summary: AccStatsSummary`：全量行汇总（字段含 `totalCompressions`, `strongCompressions`, `forcedCompressions`, `totalSavedTokens`, `totalAvoidedTokens`, `totalCompressedBlocks`, `averageSummaryTokens`, `totalExtraInput`, `totalExtraOutput`, `totalExtraCacheRead`, `totalExtraCacheWrite`, `totalPageFaults`, `averageRequestsAfter`）；
  - `rows: AccCompressionStatRow[]`：各会话重放 `acc/compress` 记录后算出的明细行（`id = ${sessionId}:${seq}`，含 `sessionId, sessionTitle?, agentPreset?, model, timestamp, seq, method: 'normal'|'strong'|'micro', forced, degradedAppend, depth, compressedCount, keptCount, tokensBefore, tokensAfter, savedTokens, avoidedTokens, requestsAfter, decisionAnchorSeq, decisionTurn, decisionStep, firstAfterSeq, firstAfterCacheHit, intervalWeightedCacheHit, promptDropTokens, prefixRetention, pageFaults, statusTokens, hints, extraCacheRead, extraCacheWrite, extraInput, extraOutput, summaryTokens, archivedToolCount?, archivedRawBytes?, archivedTombBytes?, supersedesCount`）；
  - `cache: AccCacheStats`：跨会话合并的整体缓存统计 `{ requests, promptTokens, inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens, weightedHitRate, meanRequestHitRate, adjacentReuseRate, adjacentPairs, accBoundaryRequests, accBoundaryUncachedInput }`（口径见 [01 分册统计部分](./01-architecture-and-compaction.md)）。

### 5.2 `setPresetsAccEnabled(enabled: boolean, entryId: string, signal?: AbortSignal)`

- `entryId === ''`（空串）调用 `setAllPresetsAccEnabled(ctx, enabled)` 批量切换全部可编辑 Preset；非空调用 `setPresetAccEnabled(ctx, entryId, enabled)` 只切换指定 Loader 条目。
- 内部通过 `ctx.get('configEditor')` 调 `editor.edit(entry, ...)` 写入 profile 的 `cordis.patch.yml` 并触发 Loader 重载；计算出的目标配置与当前 `isDeepStrictEqual` 相等时跳过写入。
- 失败时抛 `RemoteError('activeCompression/toggle-failed', message, { message })`（`src/types.ts:179-187` 声明 details 为 `{ message: string }`）；常见失败包括：部署无 `configEditor`、profile 无可编辑 `@deepseek-ai/dsh-agent-preset` 条目、指定的 `entryId` 不存在、文件写入或重载失败。
- 成功后返回最新的 `overview(signal)` 完整快照（前端无需再单独拉一次）。
