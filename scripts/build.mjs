/**
 * 独立构建脚本：生成类型声明、Host ESM 入口与 Client closure-factory 产物。
 */
import { execFileSync } from 'node:child_process'
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { transform } from 'lightningcss'
import { rolldown } from 'rolldown'

const ROOT = resolve(import.meta.dirname, '..')
const LIB_DIR = join(ROOT, 'lib')
const GENERATED_DIR = join(ROOT, 'generated')
const PKG = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'))

mkdirSync(LIB_DIR, { recursive: true })

for (const file of readdirSync(GENERATED_DIR)) {
  copyFileSync(join(GENERATED_DIR, file), join(LIB_DIR, file))
}

execFileSync(process.execPath, [join(ROOT, 'node_modules', 'typescript', 'bin', 'tsc'), '-b', 'tsconfig.json'], {
  cwd: ROOT,
  stdio: 'inherit',
})

const hostExternal = [
  /^node:/,
  ...Object.keys(PKG.dependencies ?? {}),
  ...Object.keys(PKG.peerDependencies ?? {}),
]

const hostBundle = await rolldown({
  input: join(ROOT, 'lib/types/index.js'),
  external: (id) => hostExternal.some((rule) => (rule instanceof RegExp ? rule.test(id) : id === rule || id.startsWith(`${rule}/`))),
})
await hostBundle.write({
  file: join(LIB_DIR, 'index.js'),
  format: 'esm',
})
await hostBundle.close()

const compiledStyles = new Map()
const cssPlugin = {
  name: 'dsh-client-css-modules',
  resolveId(source, importer) {
    if (source === `${PKG.name}/remote`) {
      return join(LIB_DIR, 'typert.remote-client.js')
    }
    if (source.endsWith('.module.css') && importer) {
      return resolve(dirname(importer), source)
    }
    return null
  },
  load(id) {
    if (!id.endsWith('.module.css')) return null
    const raw = readFileSync(id)
    const result = transform({
      filename: id,
      code: raw,
      minify: true,
      cssModules: true,
    })
    const relPath = relative(ROOT, id).replaceAll('\\', '/').replace(/^lib\/types\//, 'src/')
    compiledStyles.set(relPath, result.code.toString('utf8'))
    const exportsMap = Object.fromEntries(
      Object.entries(result.exports ?? {}).map(([k, v]) => [k, v.name]),
    )
    return {
      code: `export default ${JSON.stringify(exportsMap)};`,
      moduleType: 'js',
    }
  },
}

const INLINE_SAFE = /^(?:@deepseek-ai\/dsh-(?:file-reference|fs-patch|session|llm|tools|brand|error|official-bundles|deque|output-retention|typert-protocol|util-crypto|util-text-search|util-time|util-values|util-workspace-path)(?:\/|$)|dsh-active-compression(?:\/|$))/

const clientBundle = await rolldown({
  input: join(ROOT, 'src/client/index.ts'),
  external: (id) => {
    if (INLINE_SAFE.test(id)) return false
    return /^react(?:-dom)?(?:\/|$)/.test(id) || /^zod(?:\/|$)/.test(id) || /^@deepseek-ai\//.test(id)
  },
  plugins: [cssPlugin],
})

const { output } = await clientBundle.generate({
  format: 'cjs',
  sourcemap: true,
})
await clientBundle.close()

const mainChunk = output.find((chunk) => chunk.type === 'chunk' && chunk.isEntry)
if (!mainChunk) throw new Error('Client build did not emit an entry chunk')

const styleEntries = [...compiledStyles.entries()]
  .map(([path, css]) => `${JSON.stringify(path)}:{text:()=>${JSON.stringify(css)}}`)
  .join(',')

// 当前 DSH 的浏览器模块系统只调用 factory、不读 meta().stylesheets，样式必须由模块脚本自行挂载。
const styleText = [...compiledStyles.values()].join('\n')
const styleBootstrap = `(()=>{if(typeof document==="undefined")return;const selector=${JSON.stringify(`style[data-dsh-css="${PKG.name}"]`)};let el=document.querySelector(selector);if(el===null){el=document.createElement("style");el.setAttribute("data-dsh-css",${JSON.stringify(PKG.name)});(document.head??document.documentElement).appendChild(el)}el.textContent=${JSON.stringify(styleText)}})();`

const wrappedClient = [
  styleBootstrap,
  `window.__ModuleLoader__.load({id:${JSON.stringify(PKG.name)},factory:(require)=>{var module={exports:{}};var exports=module.exports;`,
  mainChunk.code,
  `return module.exports;},meta:()=>({stylesheets:{${styleEntries}}})});`,
  mainChunk.map ? `//# sourceMappingURL=client.js.map` : '',
].filter(Boolean).join('\n')

writeFileSync(join(LIB_DIR, 'client.js'), wrappedClient)
if (mainChunk.map) {
  writeFileSync(join(LIB_DIR, 'client.js.map'), mainChunk.map.toString())
}
