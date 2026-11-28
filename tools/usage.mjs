// 本地记账：从 DSH 会话记录里数 token，不联网、不读凭据。
// 用法：node tools/usage.mjs [--days 1] [--all]
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'
import os from 'node:os'

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh')
const SES = path.join(HOME, 'sessions')

function num(s) { const n = Number(s); return Number.isFinite(n) ? n : 0 }

function scan() {
  const out = []
  if (!fs.existsSync(SES)) return out
  for (const dir of fs.readdirSync(SES)) {
    const base = path.join(SES, dir)
    if (!fs.statSync(base).isDirectory()) continue
    for (const sub of fs.readdirSync(base)) {
      const f = path.join(base, sub, 'session.v4.jsonl.zstd')
      if (!fs.existsSync(f)) continue
      let txt
      try { txt = zlib.zstdDecompressSync(fs.readFileSync(f)).toString('utf8') } catch { continue }
      for (const line of txt.split('\n')) {
        if (!line.trim()) continue
        let o
        try { o = JSON.parse(line) } catch { continue }
        const d = o.data || {}
        const u = d.usage || d.tokenUsage || d.tokens
        if (!u) continue
        out.push({
          at: num(o.time || d.time || d.at),
          session: sub,
          // DSH 的 usage：inputTokens 是「未命中缓存」的部分，cacheReadTokens 才是命中的，
          // totalTokens = input + cacheRead + output。别把 input 当总数用。
          input: num(u.inputTokens ?? u.input ?? u.promptTokens),
          cache: num(u.cacheReadTokens ?? u.cachedInputTokens ?? u.cachedTokens ?? 0),
          output: num(u.outputTokens ?? u.output ?? u.completionTokens),
        })
      }
    }
  }
  return out
}

const args = process.argv.slice(2)
const daysArg = args.indexOf('--days')
const days = daysArg >= 0 ? num(args[daysArg + 1]) : (args.includes('--all') ? Infinity : 1)
const since = days === Infinity ? 0 : Date.now() - days * 86400000
const rows = scan().filter(r => (r.at - since) >= 0)

const sum = (k) => rows.reduce((n, r) => n + r[k], 0)
const bySession = new Map()
for (const r of rows) {
  const s = bySession.get(r.session) || { input: 0, cache: 0, output: 0 }
  s.input += r.input; s.cache += r.cache; s.output += r.output
  bySession.set(r.session, s)
}

// DeepSeek 价格：缓存命中 0.02 元/百万，缓存未命中 1 元/百万，输出 4 元/百万
// 谷时价：缓存命中 0.02 / 未命中 1 / 输出 4（元/百万）；高峰 ×2
const PRICE = { cache: 0.02, input: 1, output: 4 }
const costOf = (r) => {
  const f = isPeak(r.at) ? 2 : 1
  return ((r.cache * PRICE.cache + r.input * PRICE.input + r.output * PRICE.output) / 1e6) * f
}
const cost = rows.reduce((n, r) => n + costOf(r), 0)

console.log(`统计范围：最近 ${days === Infinity ? '全部' : days + ' 天'} · 会话 ${bySession.size} 个 · 事件 ${rows.length} 条`)
console.log(`输入：缓存命中 ${sum('cache').toLocaleString()}，未命中 ${sum('input').toLocaleString()}`)
console.log(`输出 ${sum('output').toLocaleString()} tokens`)
console.log(`估算花费 ¥${cost.toFixed(4)}`)

const top = [...bySession.entries()].sort((a, b) =>
  (b[1].input + b[1].output) - (a[1].input + a[1].output)).slice(0, 5)
if (top.length) {
  console.log('\n最费的几个会话：')
  for (const [id, v] of top) {
    const c = (v.cache * PRICE.cache + v.input * PRICE.input + v.output * PRICE.output) / 1e6
    console.log(`  ${id.slice(0, 22)}…  ¥${c.toFixed(4)}  (命中 ${v.cache.toLocaleString()} / 未命中 ${v.input.toLocaleString()} / 出 ${v.output.toLocaleString()})`)
  }
}


// ---- 峰谷自动判定：工作日 09:00–12:00 / 14:00–18:00 为高峰（北京时），其余半价 ----
function isPeak(at) {
  const d = new Date(at + 8 * 3600 * 1000)
  const day = d.getUTCDay()
  if (day === 0 || day === 6) return false
  const m = d.getUTCHours() * 60 + d.getUTCMinutes()
  return (m >= 540 && m < 720) || (m >= 840 && m < 1080)
}

// ---- 落盘：$CORAL_DIR/usage.json，给别的窗口和界面读 ----
if (args.includes('--save')) {
  const out = {
    updatedAt: new Date().toISOString(),
    days: days === Infinity ? null : days,
    events: rows.length,
    sessions: bySession.size,
    cacheHit: sum('cache'),
    cacheMiss: sum('input'),
    output: sum('output'),
    costCny: Number(cost.toFixed(6)),
  }
  const dir = process.env.CORAL_DIR || path.join(os.homedir(), '.coral')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(dir + '/usage.json', JSON.stringify(out, null, 1))
  console.log('已写入 ' + dir + '/usage.json')
}
