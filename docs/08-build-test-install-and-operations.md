# 08 · 构建、测试、打包、安装、回滚与排障手册

> 本册面向在本机（Windows，DSH Desktop `0.4.0-alpha.1` 环境）修改、验证、打包和维护这套本地 ACC 分支的开发者/维护者。
> 所有本机路径均为当前环境的实际路径；在不同机器上执行时请替换对应的 DSH 安装目录、profile 目录与 node/pnpm 路径。
> 导航：[返回文档索引](./README.md) · [与上游及版本兼容背景](./07-upstream-relation-and-history.md#6-当前未提交工作区改动与已安装-095-的关系开发必读)

---

## 1. 环境要求与依赖版本背景

### 1.1 本机运行环境事实

- 本机桌面端：**DeepSeek Harness（DSH Desktop）`0.4.0-alpha.1`**（安装目录如 `D:\dsh\local-build\win-unpacked`）。
- **DSH 随附 Node 与 pnpm（强烈推荐使用，不要用系统旧 pnpm）**：
  - Node：`D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\node\bin\node.exe`
  - pnpm CLI（版本 **`11.28.5`**）：`D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs`
  - 调用方式：`& $node $pnpm <args>`（在 PowerShell 中用 `&` 调用，并设 `$env:CI = '1'`）。
- **为什么不要用系统默认 `pnpm`**：本机 PATH 上的系统 `pnpm` 是较旧的主版本（pnpm 9 时代），它会与 `pnpm-workspace.yaml` / lockfile v9 的新配置项（例如 `minimumReleaseAge` 供应链策略、`overrides` 位置）冲突，报 `ERR_PNPM_NO_OFFLINE_META` 或直接改写错 `lockfile`。给 profile 安装插件时一律走 DSH 内置 pnpm 11。

### 1.2 HEAD 声明依赖 vs 当前工作区依赖（重要差异）

- **HEAD 已提交的 `package.json`（当前 `4fbca0b` 与代码基线 `8af602c` 中的 `package.json` 完全相同）**：`version` 写的是 `0.9.2`，`engines.dsh` 与 17 个 `@deepseek-ai/dsh-*` peerDependencies 范围是 **`>=0.3.0-rc.2 <0.4.0`**，`devDependencies` 中的 38 个 `dsh-*` 包锁在 **`0.3.0-rc.2`**（另有 `@deepseek-ai/cordis` 等 peerDependencies，peer 总数为 18 项）。
- **当前工作区未提交的 `package.json`**：`version` 是 `0.9.3`（历史脏值），`engines.dsh` 放宽为 **`>=0.3.0-rc.2 <0.5.0-0`**，`devDependencies` 升到 **`0.4.0-alpha.1`**，`pnpm-lock.yaml` 和 `pnpm-workspace.yaml`（含 75 个 `minimumReleaseAgeExclude`）同步对应 `0.4.0-alpha.1`。
- **当前主工作区 `node_modules`**：安装的是 **`0.4.0-alpha.1`** 的依赖树，和当前工作区 `src/index.ts`（`agent/request-finish`）以及 `tests/integration.spec.ts`（`ctx.agents.create` 等 DSH 0.4 API）**互相匹配**。所以**在主工作区直接跑 `tsc` 和 vitest 是通的**，而且**不要**为了“还原 package.json”去主工作区跑 `pnpm install`，那会把 `0.4.0-alpha.1` 依赖换成 `0.3.0-rc.2` 并弄坏当前测试环境。

---

## 2. 包结构、`exports`、`files` 与 `dsh` 声明

### 2.1 `package.json` 关键声明（HEAD 与工作区一致的部分）

- `type: "module"`（源码和 Host bundle 是 ESM），顶层 `"main": "lib/index.js"`、`"types": "lib/types/index.d.ts"`。
- **`exports` 子路径映射**（顺序精确）：
  | 子路径 | `types` | `default`（运行时入口） | 说明 |
  |---|---|---|---|
  | `"."` | `./lib/types/index.d.ts` | `./lib/index.js` | Host 插件主入口（rolldown 打包后的 ESM） |
  | `"./client"` | `./lib/types/client/index.d.ts` | `./lib/client.js` | 浏览器端入口（closure factory 包装后的 `lib/client.js`） |
  | `"./typert"` | `./lib/typert.host.d.ts` | `./lib/typert.host.js` | 预生成并直接平铺在 `lib/` 根下的 Typert Host 代码（不由 rolldown 打包） |
  | `"./remote"` | `./lib/typert.remote-client.d.ts` | `./lib/typert.remote-client.js` | 预生成 Remote 客户端声明与代理（`src/client/index.ts` 用包名自引用它） |
  | `"./types"` | `./lib/types/types.d.ts` | **（无 `default` 运行时入口）** | 纯类型导出子路径 |
  | 其余直接映射 | — | `./cordis.patch.yml`、`./icon.svg`、`./locale/*.json`、`./src/*`、`./package.json` | `exports["./src/*"]` 直接对外暴露源码 `.ts` 文件（类型与调试可读源码） |

- **`files` 发布白名单**（共 16 项）：
  `icon.svg`、`locale/*.json`、`lib/index.js`、`lib/client.js`、`cordis.patch.yml`、`lib/types/**/*.d.ts`、`lib/types/**/*.d.ts.map`、`lib/**/*.js.map`、`lib/typert.host.js`、`lib/typert.host.d.ts`、`lib/typert.remote-client.js`、`lib/typert.remote-client.d.ts`、`lib/typert.remote-client.d.ts.map`、`THIRD_PARTY_NOTICES.md`、**`docs/**/*.md`**、`src`（外加 npm 默认携带的 `README.md` 和 `package.json`）。
  - **注意 1**：`docs/**/*.md` 在 `files` 里，所以 `docs/` 下新增的技术文档都会打进 `npm pack` 包内。开发文档如果引用了根目录的 `../agent-context-compaction-landscape.md`，该根目录文件**不在 `files` 里**（它只在 GitHub 仓库里，不在 npm tgz 包内）——链接在 GitHub 页面有效，在解包后的 `node_modules/dsh-active-compression/` 目录里该链接指向的文件不存在（文档里已注明此点）。
  - **注意 2**：`files` 包含 `src` 整个目录（用户可在安装包里直接查 `.ts` 源码），但**不包含 `tests/`、不包含 PDF**（打包后验证时应确认 `tests_in_pkg = 0`、`pdf_in_pkg = 0`）。

- **`dsh` 清单声明**（`package.json:68-82`）：
  ```json
  "dsh": {
    "bundle": { "patch": "./cordis.patch.yml" },
    "client": {
      "platform": "web",
      "inject": [
        "@deepseek-ai/dsh-api-remotes",
        "@deepseek-ai/dsh-client-locale",
        "@deepseek-ai/dsh-client-ui-chat",
        "@deepseek-ai/dsh-client-ui-conversation",
        "@deepseek-ai/dsh-client-ui-settings"
      ]
    }
  }
  ```
  - `dsh.bundle.patch` 指向 `./cordis.patch.yml`（默认往 profile 根 `- insert` 一条 `id: active-compression, name: dsh-active-compression`，**不含任何 config 覆写**，全靠 schema 默认值）。
  - `dsh.client.inject` 列表里**没有**列 `@deepseek-ai/dsh-client-ui-primitives`（尽管 `AccSettingsSection.tsx`/`config-form.ts` 在代码里 import 它的 `/client` 子路径，client rolldown 打包时它因未进 `INLINE_SAFE` 白名单而成为 external `require`，由宿主浏览器模块加载器提供）。

- **`scripts`**：
  ```json
  "build": "node scripts/build.mjs",
  "prepare": "pnpm run build",
  "typecheck": "tsc -b tsconfig.json --noEmit",
  "test": "vitest run --pool=forks --maxWorkers=1"
  ```
  **打包陷阱**：`npm pack`（不加 `--ignore-scripts`）默认会触发 `prepare` 脚本 → 执行 `pnpm run build` → 调用系统 `pnpm`（本机 pnpm9）引发 workspace/lock 报错。因此**打包一律用 `npm pack --ignore-scripts`**（且打包前先手动确认构建已完成）。

---

## 3. 构建流水线 `scripts/build.mjs` 逐步解析与 clean checkout 顺序

### 3.1 为什么不能先跑裸 `tsc -b`（TS2307 根因）

在全新 clone / `git archive` 解包、**没有 `lib/` 目录**时，直接运行 `node node_modules/typescript/bin/tsc -b tsconfig.json` 会报：

```text
src/client/index.ts(14,20): error TS2307: Cannot find module 'dsh-active-compression/remote' or its corresponding type declarations.
```

**因果链**：
1. `src/client/index.ts:14` 写了包名自引用 `import remote from 'dsh-active-compression/remote'`；
2. `tsconfig.client.json` 使用 `moduleResolution: "bundler"`，按 `package.json` 自引用查 `exports["./remote"].types` → **`./lib/typert.remote-client.d.ts`**；
3. 这个 `.d.ts` 不是 `tsc` 编出来的，而是来自**仓库已提交的预生成目录 `generated/`**（由 `@deepseek-ai/dsh-typert-generator` 预先生成并 commit 进 git，文件头带 `do not edit`），必须**先复制到 `lib/` 根目录**才存在；
4. `tsc -b` 只编译 `.ts`，**不会执行复制 `generated/` 的动作** → 找不到 `lib/typert.remote-client.d.ts` 报 `TS2307`。

**正确做法**：clean checkout（或删了 `lib/`）时，**直接先运行 `node scripts/build.mjs`**（它会先复制 `generated/` 再调 `tsc`）。如果只需要类型检查，先把 `generated/*` 拷进 `lib/`，再运行 `node node_modules/typescript/bin/tsc -b tsconfig.json` 即可通过（之后改动源码后增量跑 `tsc -b` 也能过）。

> 补充：跑 Vitest 的 client project 之前同样需要 `lib/typert.remote-client.js` 存在，因为 `vitest.config.ts` 把 `'dsh-active-compression/remote'` alias 到了 `./lib/typert.remote-client.js`。

### 3.2 `build.mjs` 的 5 个执行阶段（`scripts/build.mjs:1-114`）

1. **阶段 1：预拷 `generated/` → `lib/`**（`10-19` 行）：
   - `mkdirSync('lib', { recursive: true })`；
   - 把 `generated/` 下**全部文件平铺复制**到 `lib/` 根目录（`typert.host.js/.d.ts`、`typert.remote-client.js/.d.ts`、`typert.remote-client.d.ts.map`）。**它不重新运行 typert 代码生成器**，所以只要 `remote.ts` 的 `@Remote` 方法签名没变，就不需要重新生成；如果新增了 Remote 方法，必须用项目对应的 typert 生成器更新 `generated/` 里的预生成文件，否则 `lib/` 里拷的还是旧的。
2. **阶段 2：执行 `tsc -b`**（`21-24` 行）：
   - `execFileSync(process.execPath, [join(ROOT, 'node_modules/typescript/bin/tsc'), '-b', 'tsconfig.json'], { cwd: ROOT, stdio: 'inherit' })`
   - 用当前 Node 直接跑本地 `tsc`（不经过 pnpm），把 Host 和 Client 的 TS 编译到 **`lib/types/`**（`rootDir: "src"`，`outDir: "lib/types"`，`declaration: true`，`rewriteRelativeImportExtensions: true` 把源码里的 `./foo.ts` 导入改写成 `./foo.js`）。非零退出立即中断 build。
3. **阶段 3：Host ESM 打包（rolldown）**（`26-40` 行）：
   - 输入：`lib/types/index.js`（tsc 编译产物）；输出：`lib/index.js`（`format: 'esm'`）。
   - `external` 规则：`/^node:/` 以及 `package.json` 的 **`dependencies` + `peerDependencies` 所有包名及其子路径**（`id === rule || id.startsWith(rule + '/')`）全部 external，不内联进 Host bundle。
   - 产物依赖：`dsh-active-compression` 的 Host 运行时依赖（`zod`、`schemastery`、`@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/dsh-util-values` 等）在 profile 的 `node_modules` 中解析。
4. **阶段 4：Client 自定义插件 `cssPlugin` + Client rolldown 打包**（`42-84` 行）：
   - **输入直接是 `src/client/index.ts` 源码**（不是 `lib/types/client/...`）。
   - `cssPlugin`（插件名 `dsh-client-css-modules`）做两件事：
     * `resolveId`：把 `'dsh-active-compression/remote'` 映射到 `lib/typert.remote-client.js` 绝对路径（因此该预生成 Remote 客户端代码**被内联进 client bundle**）；把 `*.module.css` 解析为相对 importer 的绝对路径；
     * `load`（处理 `.module.css`）：用 `lightningcss.transform({ filename, code, minify: true, cssModules: true })` 编译压缩 CSS，**未传自定义 `cssModules.pattern`**，使用 lightningcss 默认命名模式 **`[hash]_[local]`**；返回 `export default { 原类名: "scoped名" }` 的 JS 模块，同时把压缩后的 CSS 文本收集进 `compiledStyles` Map（键为 `src/client/AccSettingsSection.module.css` 形式的路径）。
   - `INLINE_SAFE` 正则（这些包**强制内联**进 client bundle）：
     `/^(?:@deepseek-ai\/dsh-(?:file-reference|fs-patch|session|llm|tools|brand|error|official-bundles|deque|output-retention|typert-protocol|util-crypto|util-text-search|util-time|util-values|util-workspace-path)(?:\/|$)|dsh-active-compression(?:\/|$))/`
     加上未命中 external 的第三方包，内联进 `lib/client.js`。
   - **external（不内联，保留 `require`）**：`react` / `react-dom`（含子路径）、`zod`（含子路径）、以及其余所有 `@deepseek-ai/*` 包（如 `@deepseek-ai/dsh-client-ui-primitives`）。所以测试改动 `dependencies`/`peerDependencies` 的列表时要注意 Host bundle external 列表也会跟着变。
5. **阶段 5：包装成 DSH 浏览器 closure factory 并注入样式自举**（`86-114` 行）：
   - `clientBundle.generate({ format: 'cjs', sourcemap: true })`：rolldown 生成的是 **CJS** 代码，然后由 build 脚本手工拼成宿主模块加载器格式 `window.__ModuleLoader__.load({...})`（**不是** `iife`/`umd`/`esm`，也没有 `output.globals`）。
   - 最终 `lib/client.js` 文本由三部分顺序拼接：
     1. **`styleBootstrap` IIFE**：在模块加载时先执行——若 `document` 存在，在 `document.head` 查找或创建 `<style data-dsh-css="dsh-active-compression">` 并把全部编译压缩后的 CSS 一次性写入 `textContent`（注释解释：当前 DSH 浏览器模块系统只调用 factory、不读 `meta().stylesheets`，所以 CSS 必须由脚本自己挂载；否则设置页/挂件会裸奔无样式）。
     2. `window.__ModuleLoader__.load({id:"dsh-active-compression",factory:(require)=>{var module={exports:{}};var exports=module.exports;` + `mainChunk.code` + `return module.exports;},meta:()=>({stylesheets:{...}})});`
     3. 若存在 sourcemap 文件则末尾带 `//# sourceMappingURL=client.js.map`，同时写出 `lib/client.js.map`。

### 3.3 `tsconfig` 项目引用结构

- `tsconfig.json`：纯 solution 配置，`"files": []`，`references` 顺序为 `tsconfig.host.json` → `tsconfig.client.json`。
- `tsconfig.host.json`：
  - `include: ["src/*.ts"]`（只含 `src/` 根目录的 host `.ts` 文件，**不含 `src/client/` 子目录**，因此 Host `tsc` 不编译 UI 组件）；
  - `target: es2024`, `module: esnext`, `moduleResolution: bundler`, `rootDir: src`, `outDir: lib/types`, `composite: true`, `incremental: true`, `tsBuildInfoFile: lib/tsconfig.host.tsbuildinfo`；
  - `types: ["node"]`（host 有 Node 类型）；严格选项：`strict`、`noUncheckedIndexedAccess`、`exactOptionalPropertyTypes`、`noImplicitOverride`、`noFallthroughCasesInSwitch`、`noUnusedLocals`、`noUnusedParameters`（注意 `tsc` 只检查 `include` 的 `src`，**不检查 `tests/` 目录里的未定义变量**，测试里变量拼写错要靠跑 Vitest 才能抓到）。
- `tsconfig.client.json`：
  - `include: ["src/client", "src/css-modules.d.ts", "src/types.ts", "src/summary.ts", "src/plan.ts", "src/ingest.ts"]`（`ingest.ts` 在列是因为 `config-fields.ts` 要引用它的阈值默认常量）；
  - 多了 `jsx: "react-jsx"`、`lib: ["ES2024", "DOM", "DOM.Iterable", "ESNext.Disposable"]`、`types: []`（无 Node 类型，防浏览器代码误用 Node API），**没有** `references` 指向 `tsconfig.host.json`。
- `tsconfig.host.json` 和 `tsconfig.client.json` 共享 `src/types.ts`、`src/summary.ts`、`src/plan.ts`、`src/ingest.ts` 四个文件，两者的 `rootDir`/`outDir` 都是 `src`/`lib/types`，因此这 4 个共享文件在 `lib/types/` 下的编译输出路径重叠（`tsc -b` 按 host → client 顺序写，后者覆盖同名编译产物，结果一致）。
- **`tsc` 也不检查的源码文件（3 个 `@ts-nocheck`）**：除了 `tsconfig` 不 `include` `tests/` 外，`src/tombstone.ts`、`src/dock-host.ts`、`src/client/acc-dock.ts` 三个文件首行均带有 `// @ts-nocheck`，同样绕过 `tsc` 类型检查（修改这些文件需靠 Vitest、构建与运行验证，不能只跑 `typecheck`）。

---

## 4. 测试体系（Vitest 双 project 与基线数字）

### 4.1 `vitest.config.ts` 结构

- **顶层插件 `standardDecoratorPlugin`**（`enforce: 'pre'`）：扫描 `.ts/.tsx/.mts/.cts` 文件，若含行首 `@Identifier` 装饰器（如 `src/remote.ts` 的 `@Remote`），用 `ts.transpileModule`（`target: ES2024, module: ESNext`）做 TypeScript 转译，保证标准装饰器在 Vitest 的 esbuild 管线之外正确处理。
- 顶层 `test.execArgv`：若 Node 支持 `--webstorage` 则加 `--no-webstorage`（防止 Node 实验性全局 storage 干扰 jsdom/测试隔离）；默认 `environment: 'node'`。
- **两个 project（`extends: true`，都没有 `setupFiles` / `globalSetup`）**：
  1. **`node` project**：`include: ['tests/**/*.spec.ts']`、`exclude: ['tests/**/*.client.spec.*']`、`environment: 'node'`。
  2. **`client` project**：`include: ['tests/**/*.client.spec.tsx', 'tests/**/*.client.spec.ts']`、`environment: 'jsdom'`、`server.deps.inline: [/@deepseek-ai[+/]dsh-/]`，并配了 3 个 `resolve.alias`：
     - `/^(@deepseek-ai\/dsh-(?!client-ui-primitives)[^/]+)\/client$/` → `'$1/src/client/index.ts'`（其它 DSH 客户端子包指向包内 `src/client` 源码）；
     - `/^@deepseek-ai\/dsh-client-ui-primitives(?:\/client)?$/` → `./tests/ui-primitives-stub.tsx`（UI 原语测试桩，避免 jsdom 里跑复杂 UI 原语）；
     - `'dsh-active-compression/remote'` → `./lib/typert.remote-client.js`（再次说明跑 client 测试前要有预拷的 `lib` 文件）。

### 4.2 测试文件规模与分组（当前实测清点）

- **node 测试文件**：`tests/` 下非 `.client` 的 `.spec.ts` 共 **29 个**。
- **client 测试文件**：`.client.spec.tsx` 共 **2 个**（`client.client.spec.tsx`、`compress-tool-card.client.spec.tsx`），`.client.spec.ts` 为 0 个。
- **总计 = 31 个测试文件**；历史已提交基线（`d7e6d7d` / `8af602c`）记录为 **`31 files / 244 tests` 全部通过**；本次于 **2026-12-26** 在当前 HEAD `4fbca0b` + 工作区既有 4 个 DSH 0.4 兼容文件（`0.4.0-alpha.1` 依赖树、隔离临时 `ACC_TOMBSTONE_DB`）下重跑全量 Vitest，实测同样 **`31 files / 244 tests` 全部通过**（0 失败，37.76s）。你修改代码后应以你本次实际执行结果为准。
- 分组明细：
  - 核心规划/分块/运行时/提示/投影/重建/写入/工具描述/强压清理（10）：`plan`, `blocks`, `runtime`, `hint`, `measure`, `projection`, `rebuild`, `surface-writes`, `tool-description`, `strong-cleanup`（均 `.spec.ts`）；
  - 集成/加载/扩展/移植回归（5）：`integration`, `loader-composition`, `extensions`, `port-hardening`, `prefix-and-fifo`；
  - Remote/Preset/统计/Phase 0 审计（4）：`remote.host`, `preset-toggle`, `stats`, `phase0`；
  - 账本/索引/摄取/工作账本/图像/warm（10）：`archive-index`, `ingest`, `ingest.integration`, `work-ledger`, `work-ledger.runtime`, `media-archive`, `image-clamp`, `warm-handoff`, `warm-handoff.runtime`, `warm-handoff.integration`；
  - 客户端（2 个文件、共 **17** 项测试）：`client.client.spec.tsx`（**10** 个 `it`，实测运行 10 tests）、`compress-tool-card.client.spec.tsx`（**7** 个 `it`，实测运行 7 tests）；node 侧上述 29 个文件合计 **227** 项测试，`227 + 17 = 244`，与全量 244 项一致。
- 辅助文件（非 spec，不计入 31）：`support.ts`（会话夹具与 `mountAcc` 真实 Cordis 沙箱）、`mock-adapter.ts`（假模型适配器）、`ui-primitives-stub.tsx`、`client-test-runtime-stub.ts`（被 `client.client.spec.tsx` 显式 import），以及 `tests/fixtures/cordis.yml`。

### 4.3 本地运行测试与写测试注意事项

```powershell
# 推荐在独立沙箱或确保 ACC_TOMBSTONE_DB 指向临时文件（不要碰生产账本）
$env:ACC_TOMBSTONE_DB = 'D:\dsh\temp\acc-local-dev-tests.sqlite'
node node_modules/vitest/vitest.mjs run --pool=forks --maxWorkers=1
# 只跑某一个文件
node node_modules/vitest/vitest.mjs run tests/runtime.spec.ts --pool=forks --maxWorkers=1
```

- **`--pool=forks --maxWorkers=1`** 是项目默认推荐参数（`package.json` 的 `test` 脚本也是这两个）：避免并发测试争用同一个账本或本地状态。
- 测试内 `console.log` 默认被 Vitest 静默吞掉；要打印调试 JSON，用 `fs.writeFileSync` 写临时文件再读取（跑完删除临时 spec 和临时文件）。
- **隔离回放/沙箱临时测试不污染仓库**：如果你要验证临时想法又不想在主仓库建文件，可在 `D:\temp` 下建一个 `<sandbox>/src`（junction 指向仓库 `src`）、`<sandbox>/tests`（复制 `support.ts` 等辅助文件 + 你的测试）并链接 `node_modules`，再独立跑 vitest。如果在主仓库 `tests/` 下建临时 `zz-*.spec.ts`，务必在 `finally` 或脚本结束时 `Remove-Item` 清理干净。

---

## 5. 打包（生成候选 `.tgz`）

在已经完整构建、确认 `lib/` 为最新产物之后：

```powershell
# 假设当前在仓库根目录 D:\gitclone\dsh-active-compression
$out = 'D:\dsh\archive\releases'   # 持久候选目录（也可先放 D:\dsh\temp\<date>）
New-Item -ItemType Directory -Path $out -Force | Out-Null
npm pack --ignore-scripts --pack-destination $out --json
```

### 打包前强烈建议：用隔离干净目录构建，避免把主工作区杂散文件打进去

本机主工作区长期保留了 4 个未提交文件，而且 `lib/` 可能有旧残留。要打一个可追溯、可复现的候选包，最稳妥的标准流程是：

1. 新建干净临时目录（如 `D:\dsh\temp\acc-<ver>-clean-build`），`git archive <目标提交> -o src.tar` 解压出来；
2. **若需要 DSH `0.4.0-alpha.1` 兼容**：把当前工作区经核对只有 `request-finish` 一个 hunk 的 `src/index.ts` 拷入，并把 DSH0.4 版本的 `package.json`/`pnpm-lock.yaml`/`pnpm-workspace.yaml` 拷入，**在隔离 `package.json` 里把 `"version"` 改成目标版本号（如 `0.9.6`）**（不改主工作区的脏 `package.json`）；
3. 在隔离目录用 DSH 内置 pnpm11 安装依赖（离线缺元数据时可在线按锁文件装，加 `--ignore-workspace --config.minimumReleaseAge=0` 等参数处理供应链最小发布时间限制）；
4. **删除隔离目录旧的 `lib/`**（保证没有旧文件残留）后执行 `node scripts/build.mjs`；
5. 设置临时 `ACC_TOMBSTONE_DB` 跑全量 Vitest **确认全绿**；
6. `npm pack --ignore-scripts --pack-destination <out>` 产出 `<pkg>-<version>.tgz`；
7. **解包复核**：`tar -xzf <tgz> -C <verify_dir>` 后检查：
   - `package/package.json` 的 `version` 和 `engines.dsh` 正确；
   - 包内 `lib/index.js` / `lib/client.js` 的 SHA-256 与隔离构建目录 `lib/` 下的文件**完全一致**；
   - `lib/index.js` 包含关键符号（如当前版本应有 `ACC_CONCURRENT_COMPRESS`、`Stale compression manifest`、`Folded archive index`、DSH0.4 包还应有 `agent/request-finish`）；
   - 文件总数合理（0.9.5 为 179 个条目），**无 `tests/` 文件、无 PDF**。

> 版本号命名教训（本分支历史经验）：曾经测试候选在隔离目录把 `package.json` version 临时改成 `0.9.3` 打出一个 tgz，后来才发现 desktop 已经安装并运行了另一个也是 `0.9.3` 的包（含 `request-finish`），两个不同内容的包同名版本号极易混淆，只能废弃临时包改名 `0.9.4`。**打候选包前先核对 `D:\dsh\archive\releases\` 和 desktop profile 已安装的版本号，选一个没用过的新号。**

---

## 6. 安装到 desktop profile（可执行标准流程）

### 6.1 标准安装脚本（备份 + 内置 pnpm11 离线安装）

假设要打装的持久包是 `D:\dsh\archive\releases\dsh-active-compression-0.9.5.tgz`（替换 `$tgz` 为你想装的版本路径）：

```powershell
$ErrorActionPreference = 'Stop'
$profile = 'D:\dsh\home-src\profiles\desktop'
$tgz = 'D:\dsh\archive\releases\dsh-active-compression-0.9.5.tgz'
if (-not (Test-Path -LiteralPath $tgz)) { throw "tgz missing: $tgz" }

# 1. 核对持久 tgz 的 SHA-256（可选：与打包时记录的预期值比对）
$expectedSha = '<打包时算出的tgz_sha256>'
$actualSha = (Get-FileHash -LiteralPath $tgz -Algorithm SHA256).Hash
if ($expectedSha -ne '<打包时算出的tgz_sha256>' -and $actualSha -ne $expectedSha) { throw "tgz sha mismatch: $actualSha" }

# 2. 备份 profile 关键清单与配置
$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "D:\dsh\archive\backups\acc-before-install-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($f in @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml')) {
  Copy-Item -LiteralPath (Join-Path $profile $f) -Destination (Join-Path $backup $f)
}
$cfgShaBefore = (Get-FileHash -LiteralPath (Join-Path $profile 'cordis.patch.yml') -Algorithm SHA256).Hash

# 3. 用 DSH 随附 pnpm11 离线安装本地 tgz 包（必须在 profile 目录执行）
$pnpm = 'D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
$node = 'D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$env:CI = '1'
Push-Location $profile
try {
  & $node $pnpm add -w --offline --ignore-scripts $tgz
  if ($LASTEXITCODE -ne 0) { throw "pnpm add failed: exit $LASTEXITCODE" }
} finally {
  Pop-Location
}
"Installed. Backup at: $backup"
```

### 6.2 安装后必做的验收检查（不要只看 `pnpm` 说 Done 就完事）

```powershell
$acc = "$profile\node_modules\dsh-active-compression"
$item = Get-Item -LiteralPath $acc -Force
# A. 必须不是指向源码仓库的 junction（LinkType 应为 null 或内部 pnpm store 链接，真实路径不在 D:\gitclone 下）
$item.FullName; $item.LinkType; $item.Target

# B. 版本与 Host/Client 哈希核对（应等于候选包验收时的 SHA）
(Get-Content -LiteralPath "$acc\package.json" -Raw | ConvertFrom-Json).version
(Get-FileHash -LiteralPath "$acc\lib\index.js" -Algorithm SHA256).Hash
(Get-FileHash -LiteralPath "$acc\lib\client.js" -Algorithm SHA256).Hash

# C. package.json 和 pnpm-lock.yaml 必须都指向新版本的 tgz（无旧版本 tgz 残留）
(Get-Content -LiteralPath "$profile\package.json" -Raw | ConvertFrom-Json).dependencies.'dsh-active-compression'
Select-String -LiteralPath "$profile\pnpm-lock.yaml" -Pattern 'dsh-active-compression-'

# D. cordis.patch.yml 的 SHA 必须与安装前一致（pnpm 不该改你的 config）
(Get-FileHash -LiteralPath "$profile\cordis.patch.yml" -Algorithm SHA256).Hash -eq $cfgShaBefore

# E. profile 声明的所有 dependencies 在 node_modules 下都存在（统计缺失数应为 0）
$deps = (Get-Content -LiteralPath "$profile\package.json" -Raw | ConvertFrom-Json).dependencies.PSObject.Properties.Name
$missing = @($deps | Where-Object { -not (Test-Path -LiteralPath (Join-Path "$profile\node_modules" $_)) })
"declared=$($deps.Count) missing=$($missing.Count)"
```

**遇到“pnpm 返回 exit 0，但 `node_modules` 里仍是旧 junction / 锁文件仍指旧版本”的历史坑怎么办**：
- 历史上曾发生 profile 的 `node_modules/dsh-active-compression` 原来是指向 `D:\gitclone\dsh-active-compression` 的符号链接/junction，执行 `pnpm add` 后 lock 和 package.json 虽改了，但旧 junction 残留。
- 处理原则：**先确认 `item.LinkType` 非空且 `Target` 指向的是那个目录链接本身**，然后只对 `dsh-active-compression` 这一个目录链接解除链接（用 `cmd /c rmdir "D:\dsh\home-src\profiles\desktop\node_modules\dsh-active-compression"` 删除链接本身——`rmdir` 不带 `/s` 对 junction 只删链接不删目标；**绝不要对它执行 `Remove-Item -Recurse -Force`** 以免穿透误删仓库源码目录！删除前再次 `Get-Item` 确认 `LinkType` 确实是 `Junction` 或 `SymbolicLink`）。解除残留 junction 后重新执行 `pnpm add`（必要时先 `pnpm remove -w dsh-active-compression` 再 `add`），直到第 6.2 节 A–E 全部通过。

### 6.3 重启生效（ACC 的哪些部分必须重启）

- **必须重启 DSH 才会切换新安装包**：运行中的 DSH 进程已经把旧版 `lib/index.js` 和旧版浏览器 `lib/client.js` 加载进了内存/浏览器模块系统。`pnpm add` 换磁盘文件后，**当前运行进程依然执行旧代码**，直到用户重启 DSH。
- 重启后核对：新 `DeepSeek Harness.exe` 进程启动时间晚于安装时间；在本会话或新会话调用一次 `context_status` 能正常返回；查 `D:\dsh\home-src\logs\ds-harness-remote\desktop.log` 重启后时间段无 `active-compression` 相关 ERROR。

---

## 7. 回滚到上一个已知良好版本（例如回滚到 0.9.4）

前提：旧版本的持久 `.tgz` 仍在（本机 `D:\dsh\archive\releases\dsh-active-compression-0.9.4.tgz`，SHA-256 `D3708D7AD5DBCE01A010F0618903942C1EC2B9D0D9372D94C8A140EA7AFECF12`），以及安装前备份目录还在。

```powershell
$profile = 'D:\dsh\home-src\profiles\desktop'
$rollbackTgz = 'D:\dsh\archive\releases\dsh-active-compression-0.9.4.tgz'
(Get-FileHash -LiteralPath $rollbackTgz -Algorithm SHA256).Hash   # 核对 D3708D7A...F12

$stamp = Get-Date -Format 'yyyyMMdd-HHmmss'
$backup = "D:\dsh\archive\backups\acc-before-rollback-$stamp"
New-Item -ItemType Directory -Path $backup -Force | Out-Null
foreach ($f in @('package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', 'cordis.patch.yml')) {
  Copy-Item -LiteralPath (Join-Path $profile $f) -Destination (Join-Path $backup $f)
}

$pnpm = 'D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\pnpm\bin\pnpm.cjs'
$node = 'D:\dsh\local-build\win-unpacked\resources\runtime\primary-runtime\dependencies\node\bin\node.exe'
$env:CI = '1'
Push-Location $profile
try { & $node $pnpm add -w --offline --ignore-scripts $rollbackTgz } finally { Pop-Location }

# 验证版本回到 0.9.4 且 Host SHA 为 56AC9EBA...E86819
(Get-Content -LiteralPath "$profile\node_modules\dsh-active-compression\package.json" -Raw | ConvertFrom-Json).version
(Get-FileHash -LiteralPath "$profile\node_modules\dsh-active-compression\lib\index.js" -Algorithm SHA256).Hash
```

- 然后由用户重启 DSH 生效。
- 也可以直接从备份目录拷回 4 个 profile 文件，但那样不会自动重装 `node_modules` 里的包，**所以标准回滚方式是重新 `pnpm add` 旧 tgz**，备份目录只作兜底保险。
- **回滚不会撤销已经发生过的会话折叠**：升级期间被新逻辑折叠过的会话，回滚到旧版本后仍然是折叠后的 surface（摘要照常作为 user 消息可读）；回滚回 0.9.4 后，0.9.5 新增的并发/未落盘保护就会重新缺失（独立测试已证明 0.9.4 在并发工具未落盘场景可能破坏工具配对甚至触发宿主 `corrupt surface`），所以非必要不建议回退到 0.9.4，应优先在最新代码上修缺陷。

---

## 8. 常见排障大表

### 8.1 开发与构建类

| 现象 / 报错 | 根因 | 处理 |
|---|---|---|
| `TS2307: Cannot find module 'dsh-active-compression/remote'` | clean checkout 无 `lib/` 直接跑了裸 `tsc -b`，`lib/typert.remote-client.d.ts` 还没从 `generated/` 拷过来 | 先运行 `node scripts/build.mjs`；或先手动把 `generated/*` 拷入 `lib/` 再跑 `tsc -b`（见 §3.1） |
| `pnpm run build` 或 `npm pack`（忘加 `--ignore-scripts`）报 pnpm 相关错 | 系统 `pnpm` 是旧版 pnpm9，且 `prepare` 调的是 `pnpm run build` | 直接用 `node scripts/build.mjs` 构建，用 `npm pack --ignore-scripts` 打包；安装 profile 用 DSH 内置 pnpm11（见 §1.1） |
| `pnpm install` 报 `ERR_PNPM_NO_OFFLINE_META`（离线模式） | pnpm11 的供应链最小发布时间策略要求包元数据（如 `@deepseek-ai/dsh-client-ui-session-panel` 的 npmmirror 元数据）在本地缓存里不全 | 改用**在线安装**（加 `--registry=https://registry.npmjs.org` 和 `--config.minimumReleaseAge=0`），或在已经装齐相同依赖树的目录直接跑构建/测试 |
| `tsc` 过了但 vitest 跑某测试报 `ReferenceError: xxx is not defined` | tsconfig 的 `include` 不含 `tests/`，测试 TS 只被 Vitest 转译不做类型检查 | 跑对应测试文件定位，不要以 `tsc` 通过代替测试通过 |
| 改了 `src/remote.ts` 的 `@Remote` 方法签名/数量，浏览器调不到新方法 | `scripts/build.mjs` **不重新运行 typert 生成器**，只拷仓库里预生成提交的 `generated/typert.remote-client.js` | 用项目对应的 `@deepseek-ai/dsh-typert-generator` 工具重新生成并更新 `generated/` 下的预生成文件后提交，再 `node scripts/build.mjs` 构建（注意 Host 的 `./typert` 入口也是直接加载 `lib/typert.host.js`） |
| 改了设置页的样式，部署后不生效或样式丢失 | `build.mjs` 用 `lightningcss` scoped class 并把样式通过 `styleBootstrap` 注入 `<style data-dsh-css="dsh-active-compression">`，且挂件 `acc-dock.ts` 还有另一套内联 `<style data-plugin-css="dsh-context-dock">` | 分别检查 `lib/client.js` 是否包含 `<style` 注入代码和对应 scoped class 哈希；重开弹窗/刷新 Web 视图 |

### 8.2 运行与压缩行为类

| 现象 | 真实机制原因 | 处理与判断标准 |
|---|---|---|
| 模型调用 `compress_context` 报 `Error: compress_context must be called ... alone` | **正常的新保护（0.9.5）**：模型在同一条回复里同时调了 `compress_context` 和其他工具（或两个 `compress_context`），或在嵌套代码里调用 | 这不是死锁。模型下一轮**单独只发一个** `compress_context` 工具调用即可成功；前面那次被拒没有产生任何会话写入，也不消费清单 |
| 模型收到 `Stale compression manifest: ...` 后反复连续试同一份旧清单 | **0.9.5 `normal` 全有或全无重验**：至少一个清单块已离开候选集（例如用户热调大了保护尾，或模型先跑了几个工具让块进了保护尾） | 按错误提示**只调用一次 `context_status`** 刷新整张清单，重新选 `keep` 后重试；不要连续重发同样的失败调用（模型若死循环重复失败清单，`pre-step` 的 L3 通牒/强制轮逻辑最终会介入） |
| 模型说“强压还漏了很多块没压”或工具描述说“清单外豁免”，结果清单外块也被强压压了 | 本分支 **0.9.4 起 `strong`/`forced` 压 `view.candidates` 全候选**（不受清单页限制），而 `STATUS_DESCRIPTION` 英文还残留“清单外豁免”旧句 | 这是本地分支**有意设计差异**（解决长会话只压一页压不下去）。在 `strong` 时提醒模型把真正不能动的候选放进 `keep`（`target` 上限内）；`normal` 才严格只压清单页 |
| 强压/普通压缩后 `projectedTokensAfter`（或 `tokensAfter`）与下一次真实 provider `promptTokens` 差很多 | ① `tokensAfter` 是 `snapshot.total - 本地消息净差`（启发式 4字符/token 估价）推算值，不是 provider 分词器实测；② `snapshot.total` 里含**工具 schema 声明**和历史锚点差，不含下一次模型回复新追加的 reasoning/text/工具结果；③ 中文/代码密度与 4字符/token 偏差大 | 判断压缩是否真实有效，**以压缩记录 `seq` 后紧邻的下一次 provider `usage` 的 `inputTokens + cacheReadTokens + cacheWriteTokens` 实报 prompt 对比压缩前发起压缩那条 assistant 的 prompt** 为准（本机 `dd251877` 验收就是这么验证出 94.32% 实降的），不要只盯 `tokensAfter` |
| `tool/result` 已经显示成 `[Tool result folded into the compression summary...]` 或墓碑，但 `fold.broken` 突然变 true，ACC 工具全消失 | **ACC 写入批次完整性保护（`expect` 不匹配）**：压缩声明 plugin record 期望紧跟 `1 + voidedRanges数 + stubbedResults数` 个成员事件（摘要 / `acc-void` developer 空占位 / 残桩 `tool/result`），中间夹了任何其它事件，或数量对不上、或 schema 校验失败（如历史 `micro` 遇到旧版 0.7.1） | 这是 ACC **主动自保护停用（`isDisabled`）**，停止继续写坏会话。先只读导出该会话日志，按 `plugin:active-compression/compress` 记录后的事件逐个核对声明字段与实际批次成员数；确认原因后由开发者写修复方案（可写迁移修正事件或扩展只读兼容 schema，参考 0.7.2 `739cea6` 的做法）。不要在生产会话上直接删改日志文件 |
| 工具结果没有按预期在压缩时写入本地墓碑账本 | `losslessToolArchive` 关闭；或文本 UTF-16 长度 `< 512`（`ACC_ARCHIVE_MIN_CHARS`）；或文本比墓碑还短不值得替换；或它是已外置指针（只保留原指针不重复归档）；或整条被整组移除进了摘要 `Folded archive index` 而不是留在 surface 残桩上 | 去摘要末尾 `Folded archive index` 找 ID 区间，并用 `read_archived_tool` 按 ID 验证是否已存账本；摘要只有在新唯一归档 ID 数 `count > 0` 时统计 `archivedToolCount` |
| 开启了 `ingestExternalize`，某次大工具输出却没被外置 | 逐项检查跳过条件（[03 分册 §5](./03-archive-ledger-and-ingest.md#5-摄取时无损外置srcingestts--srcingest-hostts)）：①工具在 `INGEST_EXCLUDED_TOOLS`（**含 `read`/`write`/`edit`/`context_status` 等 19 个**）；②结果非单个纯 text 块；③码点数低于阈值（JSON 需 `>=8192`，搜索/文本需 `>=max(8192, ingestTextMinChars)`）；④上游已带 `Omitted N` 或 `truncated: true`；⑤指针超原文 **85%**；⑥归档写库抛错走了 fail-open（去 `desktop.log` 或日志里搜 `ingest externalization skipped` 警告） | 按具体原因对照，属正常边界的不要当 bug；若是正常目标工具因账本异常 fail-open，先修账本路径/权限 |
| 工作账本里看不到某条命令，或出现了多条失败而看不到成功的验证 | `selectCommands` 的 `add(items, limit)` 是按**累计 Map 大小 `chosen.size`** 限制（上限依次 5、3、8）：失败命令最多取 5 条，若失败已 ≥3 条，第二步 `chosen.size < 3` 直接为 false，**成功的 verification 命令一条都不会进列表**；总数上限 8 条，超字符预算还会截断并在末尾写 `Ledger truncated by ACC: omitted X command(s)...` | 这是当前代码真实的选取上限行为（已记录在 [03 分册 §4.4](./03-archive-ledger-and-ingest.md#44-选择条数字符上限与渲染格式含代码精确语义)）。需要确认完整执行历史时，用 `search_archived_tools` 或 `read_archived_tool` 查原始归档，不要把工作账本当成全量命令审计日志 |
| 强压后上下文没降下来，几轮后进入 `fallback` 然后看起来“原生也没再压” | ACC 强压连续未有效（`countedAsSuccess=false`）累计到 `ACC_MAX_FORCED_FAILURES=3` 后切 `fallback=true`，每轮调底座 `engine.compactIfNeeded`；而 DSH `0.4.0-alpha.1` 底座自己有 `maxPressureFailures`（默认 3）熔断，连续失败到顶后 `compactIfNeeded` 直接返回 `null`（ACC 就保持 `fallback` 不再发提示，静默等下轮） | 查会话 `runtime` 日志与底座压缩日志确认底座是否触发了自己的 `maxPressureFailures` 熔断；必要时手动触发一次有效压缩改变上下文或调整底座 `compaction` 阈值/`maxPressureFailures` 配置 |
| 保存了 `imageCompression` 等 4 个图片参数但运行时完全没变 | 图片钳制**只在插件启动时安装一次**，不热生效（尽管 UI 允许保存） | 改完这 4 项后**重启 DSH（或重载插件）**；本机 profile 当前 `imageCompression: false`，开了以后也要重启才生效 |
| 设置页「Preset 全部接管」显示已切换，但模型还是没有 ACC 工具 | 逐项核对 `isAccEligible`：①会话是 subagent（`origin === 'subagent'`）；②`BasicCompactionEngine` 找不到（例如 preset 里把 `compaction-basic` 条目整体 `disabled: true` 或换成了非 Basic 引擎）；③`compaction-basic.auto` 仍是 true；④`/compact` 命令还挂着；⑤该会话 `fold.broken` 为 true（工具被主动撤下） | 在 preset 里保持 `compaction-basic` 启用但 `config.auto: false`（设置页接管开关就是这么做的），确认 `command-compact` 处于 `disabled: true`；若 `fold.broken` 则按上面的 `ACC_DEGRADED` 流程排查 |
| 模型找不到 `recall_archived_tool`（看了上游文档/示例后调用） | 上游工具名叫 `recall_archived_tool`，**本分支工具名叫 `read_archived_tool`** | 使用本分支的 `read_archived_tool({ id, query?, startLine?, maxLines? })` 和 `search_archived_tools({ query, maxResults? })` |
| 用旧 ID 调 `read_archived_tool` 报 `No archived tool result #id exists for this session`，但账本里明明有这条 | 账本记录带 `session_id` 归属，**只允许读取当前会话的归档**；若模型抄的是别的会话的 ID（或者跨会话 `search` 没隔离）就会报这个错 | 让模型从当前会话摘要的 `Folded archive index` 或当前会话里的墓碑指针中取 ID；不要试图绕过会话隔离去读其它会话私有历史 |
| `read_archived_image` 报错或模型端收到图片块后报错 | 记录不存在/非本会话 → `ACC_ARCHIVE_NOT_FOUND`；参数 `<1` → `ACC_INVALID_ARGUMENT`；记录存在但当前模型不支持视觉输入 → 模型适配器/路由错误 | 先确认当前对话模型支持图像输入（如视觉模型），非视觉模型不要用 `read_archived_image` 取图 |
| 设置页历史记录翻页后点「刷新」页码跳回第 1 页（或未跳回）不符合直觉 | 代码里手动刷新/后台连接刷新**不主动 `setPage(1)`**（保留当前页），只有时间范围或模型筛选变化才重置回第 1 页；若新数据导致总页数减少才把页码夹到最后一页 | 属既定设计（见 [06 分册](./06-client-ui-and-remote.md) 分页规则）。若觉得体验不好可在 `AccSettingsSection.tsx` 的刷新 handler 里显式加 `setPage(1)` 并同步更新测试 |

---

## 9. 账本与本地文件运维（只读检查与安全）

### 9.1 默认磁盘文件位置

| 内容 | 默认位置 |
|---|---|
| 无损账本与 FTS/图像引用数据库（SQLite，WAL 模式） | `%LOCALAPPDATA%\context-tomb-stone\ledger.sqlite`（本机如 `C:\Users\81086\AppData\Local\context-tomb-stone\ledger.sqlite`），旁边有 `-wal`、`-shm` 文件。可通过 `ACC_TOMBSTONE_DB`（完整文件路径）或 `CTM_HOME` / `ACC_TOMBSTONE_HOME`（目录）改变 |
| 会话专属 Markdown 检查点（模型按提示写） | `<会话 cwd>\.acc-checkpoints\ACC_CHECKPOINT.<sessionId>.md`（**由模型用文件工具自己写，插件 Host 从不代写正文，只提供元数据 HTTP 查询**） |
| profile 配置与锁文件 | `D:\dsh\home-src\profiles\desktop\{package.json, pnpm-lock.yaml, pnpm-workspace.yaml, cordis.patch.yml}` |
| 插件安装目录 | `D:\dsh\home-src\profiles\desktop\node_modules\dsh-active-compression` |

### 9.2 只读查询账本的正确姿势（不干扰运行中的插件）

不要在插件运行时直接用默认读写模式打开生产 `ledger.sqlite` 执行测试写入，也不要去调 `readArchivedTool` 函数查生产 ID（它会更新 `last_read`）。用 Node 内置 `node:sqlite` 的**只读模式**：

```javascript
// 在终端用 node -e 或 .mjs 执行（只读，不改数据）
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync('C:/Users/81086/AppData/Local/context-tomb-stone/ledger.sqlite', { readOnly: true });
console.log(db.prepare("SELECT reason, COUNT(*) AS n FROM ledger GROUP BY reason").all());
console.log(db.prepare("SELECT COUNT(*) AS n FROM acc_archive_chunks").all());
db.close();
```

校验某个归档原文是否完好无损时：从 `ledger` 查出 `blob_hash` 和 `raw_size`，再从 `blobs` 按 `hash = blob_hash` 取出 `bytes`（BLOB），用 `zlib.zstdDecompressSync` 解压，核对 `解压后长度 === raw_size` 且 `sha256(解压字节) === blob_hash`（注意 SHA-256 是对**解压前原始 UTF-8 字节**算的 hex，不是对压缩后 BLOB 算的）。

### 9.3 存储增长与隐私提醒

- `blobs` 按 SHA-256 去重存原文，`ledger.refcount` 只增不减、本插件没有自动清理旧 blob/旧 ledger 行的机制，`state` 默认 `'kept'`。长会话大量大工具输出归档会让 `ledger.sqlite`（含 WAL）持续变大。
- **不要手工 `DELETE FROM blobs`** 而不检查 `ledger.blob_hash` 引用，否则会让对应墓碑指向空内容。
- 账本里保存的是**未脱敏原始工具输出**（包括读到的文件、环境变量、命令回显里的密钥），安全等级等同于会话日志本身，不应把数据库文件外发或提交到 git。

---

## 10. 发布/安装前最后核对清单（Checklist）

- [ ] 源码改动已跑过 `node scripts/build.mjs`（且是删过旧 `lib/` 后干净构建的）和全量 Vitest（在 `ACC_TOMBSTONE_DB` 指向临时文件的前提下）。
- [ ] 新包版本号没有和 desktop 已安装版本、`D:\dsh\archive\releases\` 里不同内容的旧包重名。
- [ ] 打包使用了 `npm pack --ignore-scripts`，解包核对过 `version`、`lib/index.js`/`lib/client.js` SHA 与构建目录一致、包含预期功能字符串与 `request-finish`（DSH0.4 环境）、无测试/PDF 文件。
- [ ] 持久包已复制到 `D:\dsh\archive\releases\` 且 SHA 与临时打包产物一致。
- [ ] 安装前已备份 profile 4 个文件（含 `cordis.patch.yml`）并记录备份路径与配置 SHA。
- [ ] 安装使用 DSH 内置 pnpm11 `add -w --offline --ignore-scripts`，安装后逐项通过版本/哈希/非 junction/lock/配置不变/依赖齐全 5 项检查。
- [ ] 写安装回执 JSON 留存，并明确告知用户**重启后生效**（不由脚本偷偷杀 DSH 进程）。
- [ ] 更新 `D:\dsh\docs\02-插件与功能\01-ACC压缩挂件与测试记录.md`（本机运维台账）与候选验证记录，保留上一个已知良好的 `.tgz` 作为回滚包。
