// 不启动 DSH，把插件当模块跑一遍：配置、注入、记录、去重、答完之后再记回答。
// 依赖从 dsh 安装目录借用，这里只做冒烟。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)))
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coral-check-'))
const handlers = {}
const warns = []
const ctx = { logger: { info() {}, warn: (m) => warns.push(m) }, on(e, f) { handlers[e] = f } }

const mod = await import(pathToFileURL(path.join(root, 'plugin', 'index.js')).href)
const { apply } = mod
// 不启动 DSH 时没有真的 createUserMessage，用一个同形状的替身，
// 顺带把插件里「依赖解析」和「注入逻辑」两件事分开验。
mod.__setCreateUserMessage(({ content, source }) => ({ role: 'user', content, source }))
apply(ctx, { file: path.join(dir, 's.jsonl'), memory: '', topK: 3, scanRetractions: true, injectContext: true })

const um = (t) => ({ role: 'user', content: [{ type: 'text', text: t }] })
const run = (t) => handlers['agent/pre-step'](
  { agent: {}, messages: [um(t)], step: 1, signal: { aborted: false } },
  async () => ({ kind: 'run', messages: [um(t)] }),
)
const ans = (t) => handlers['session/event']({}, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: t }] } } })
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
let fails = 0
const check = (name, cond) => { console.log(`${cond === true ? '✓' : '✗'} ${name}`); if (cond !== true) fails++ }

check('注册了 pre-step 与 session/event', handlers['agent/pre-step'] !== undefined && handlers['session/event'] !== undefined)
let out = await run('阳台的薄荷两天没浇水')
check('第一次没有历史，不硬塞提示', out.messages.length === 1)
ans('早上浇半杯就够，别浇透')
await sleep(5)
out = await run('薄荷还蔫吗')
check('第二次能想起前面那句', out.messages.length === 2 && out.messages.at(-1).content[0].text.includes('阳台的薄荷两天没浇水'))
const lines = () => fs.readFileSync(path.join(dir, 's.jsonl'), 'utf8').trim().split('\n')
check('原话与回答都落盘', lines().length === 3)
await run('薄荷还蔫吗')
await sleep(5)
ans('那就少浇一点')
check('同一句重复跑不重复记', lines().filter(l => l.includes('薄荷还蔫吗')).length === 1)
check('第 2 步不再重复注入', (await handlers['agent/pre-step']({ agent: {}, messages: [um('x')], step: 2, signal: { aborted: false } }, async () => ({ kind: 'run', messages: [um('x')] }))).messages.length === 1)
check('没有告警', warns.length === 0)

// ---- 压缩开关：默认关时一个字都不多；开了、而且会话长了，才多出「已折叠」那一行 ----
{
  const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'coral-check-'))
  const handlers2 = {}
  const warns2 = []
  const ctx2 = { logger: { info() {}, warn: (m) => warns2.push(m) }, on(e, f) { handlers2[e] = f } }
  // 同一个模块 apply 两次会互相覆盖 handlers，所以用一个带 query 的地址单独加载一份
  const mod2 = await import(pathToFileURL(path.join(root, 'plugin', 'index.js')).href + '?compact=1')
  mod2.__setCreateUserMessage(({ content, source }) => ({ role: 'user', content, source }))
  mod2.apply(ctx2, { file: path.join(dir2, 's.jsonl'), topK: 3, compact: true, compactTurns: 3, compactKeep: 1 })
  const step = (t) => handlers2['agent/pre-step'](
    { agent: {}, messages: [um(t)], step: 1, signal: { aborted: false } },
    async () => ({ kind: 'run', messages: [um(t)] }),
  )
  let last = null
  for (let i = 0; i < 6; i++) {
    last = await step(`第${i}件不同的事，试试看`)
    handlers2['session/event']({}, { type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `第${i}句只记不提取` }] } } })
  }
  const tail = last.messages.at(-1).content[0].text
  // 折叠那一行：摘要放得下是「- 已折叠 N 轮：…〔段号#行〕」，放不下是「（已折叠 N 轮原话，如需可回查）」
  const foldedOk = tail.includes('已折叠') && (tail.includes('#') || tail.includes('如需可回查'))
  check('会话长了、开关打开后注入块带折叠提示', foldedOk, tail.split('\n').at(-1))
  check('压缩后原话仍然只增不改', fs.readFileSync(path.join(dir2, 's.jsonl'), 'utf8').trim().split('\n').length >= 9)
  check('压缩这条路上没有告警', warns2.length === 0)
  fs.rmSync(dir2, { recursive: true, force: true })
}
fs.rmSync(dir, { recursive: true, force: true })
if (fails > 0) { console.error(`${fails} 项没过`); process.exit(1) }
console.log('plugin-check ok')
