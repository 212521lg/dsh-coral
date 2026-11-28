// 把 plugin/ 装进当前 DSH profile：复制到 profile 的 node_modules，并在 patch 里加一行。
// 先看现状再动；重复运行不会加重复的行。
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const dsh = process.env.DSH_HOME ?? path.join(process.env.HOME ?? '/root', '.dsh')
const profile = process.env.DSH_PROFILE ?? 'web'
const profileDir = path.join(dsh, 'profiles', profile)
const pkgDir = path.join(profileDir, 'node_modules', 'dsh-coral')
const patchFile = path.join(profileDir, 'cordis.patch.yml')

if (!fs.existsSync(profileDir)) {
  console.error(`找不到 profile：${profileDir}`)
  process.exit(1)
}

// 1. 复制插件文件（先清掉旧副本，避免残留旧模块）
fs.rmSync(pkgDir, { recursive: true, force: true })
fs.cpSync(path.join(root, 'plugin'), pkgDir, { recursive: true })
console.log(`已复制到 ${pkgDir}`)

// 2. patch 里加一行（已有就不重复加）
const patch = fs.existsSync(patchFile) ? fs.readFileSync(patchFile, 'utf8') : ''
if (/^\s*-?\s*id:\s*coral\s*$/m.test(patch)) {
  console.log('patch 里已有 coral 行，未改动')
} else {
  const row = ['- insert:', '    - id: coral', '      name: dsh-coral', '      config:', '        topK: 3', ''].join('\n')
  fs.writeFileSync(patchFile, patch.replace(/\s*$/, '\n') + row)
  console.log(`已写入 ${patchFile}`)
}
console.log('下一步：重启 DSH（或让插件管理器重载）后生效')
