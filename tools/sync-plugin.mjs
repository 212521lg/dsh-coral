// 把 src/*.mjs 同步进 plugin/lib/，并在 plugin/lib/index.mjs 里做对外门面。
// 插件目录要能独立运行，不能靠相对路径去工作区找代码。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const src = path.join(root, 'src')
const lib = path.join(root, 'plugin', 'lib')
fs.mkdirSync(lib, { recursive: true })

let n = 0
for (const f of fs.readdirSync(src)) {
  if (f.endsWith('.mjs') === false) continue
  fs.copyFileSync(path.join(src, f), path.join(lib, f))
  n++
}

// 对外门面：叫 facade.mjs。
// 千万别叫 index.mjs —— 那是珊瑚的倒排索引模块，覆盖它就等于把检索拆了。
fs.writeFileSync(path.join(lib, 'facade.mjs'), [
  "// 自动生成：tools/sync-plugin.mjs。不要手改。",
  "export { Coral } from './coral.mjs'",
  "export { renderCoralBlock, BLOCK_MAX_LINES, BLOCK_MAX_BYTES } from './render.mjs'",
  "export { tokenize } from './tokenize.mjs'",
  '',
].join('\n'))

console.log(`同步 ${n} 个模块到 plugin/lib/`)
