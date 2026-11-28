// 把 memory.json 里既有的观察导进 L1，当冷启动。
//
// 关键取舍：memory.json 里是一条条「我记住的事」，没有对话原话。
// 所以不伪造 user:/assistant: 气泡——那样原话层就假了。
// 导入的记录单独一类：seg.lines[i].kind === 'import'，
// 对齐到同一时间的原话段上时只做后置说明（post），检索时一起参与打分，
// 证据区也标清楚「这条是导入的记忆，不是原话」。
import fs from 'node:fs'
import { createHash } from 'node:crypto'

const TIME_KEY_HINTS = ['date', 'when', 'day', 'time', '日期', '时间']

// 段与原话的边界偏移之外，导入记录按时间就近挂到段上：
// 先找覆盖它的段；没有就找它之后最早的段；还没有就挂到最后一段。
const MAX_DRIFT_MS = 1000 * 60 * 60 * 24 * 3

// 取从 i 开始的最多 max 位数字，返回整段数字字符串（先不转数）。
// 注意：这台运行时上循环里的累乘/加法也会出错（20*10+2 得 20），
// 所以这里只负责收集数字字符，转换交给 Number()。
function digitsAt(str, i, max) {
  let j = i
  while (j < str.length && j - i < max) {
    const c = str.charCodeAt(j)
    if (c - 48 < 0 || c - 58 > 0) break
    j++
  }
  return j > i ? { s: str.slice(i, j), end: j } : null
}
export function parseWhen(s) {
  if (typeof s === 'number') return s
  const str = String(s || '')
  for (let i = 0; i + 8 <= str.length; i++) {
    const y = digitsAt(str, i, 4)
    if (!y || y.s.length !== 4) continue
    const year = Number(y.s)
    if (year < 1990 || year > 2100) continue
    const sep1 = str[y.end]
    if (sep1 !== '-' && sep1 !== '/' && sep1 !== '年') continue
    const mo = digitsAt(str, y.end + 1, 2)
    if (!mo) continue
    const month = Number(mo.s)
    if (month < 1 || month > 12) continue
    const sep2 = str[mo.end]
    if (sep2 !== '-' && sep2 !== '/' && sep2 !== '月') continue
    const d = digitsAt(str, mo.end + 1, 2)
    if (!d) continue
    const day = Number(d.s)
    if (day < 1 || day > 31) continue
    const t = Date.UTC(year, month - 1, day, 12, 0, 0)
    return Number.isFinite(t) ? t : null
  }
  return null
}

/**
 * memory.json（JSONL）→ 导入记录数组。
 * @returns {{ records: Array<{text:string, at?:number, kind:string, source:string}> }}
 */

export function loadMemory(file) {
  if (!file || !fs.existsSync(file)) return { records: [] }
  const records = []
  const txt = fs.readFileSync(file, 'utf8')
  for (const raw of txt.split('\n')) {
    if (!raw.trim()) continue
    let row
    try { row = JSON.parse(raw) } catch { continue }
    if (row?.type === 'entity' && Array.isArray(row.observations)) {
      const whenKey = Object.keys(row).find(k => TIME_KEY_HINTS.includes(k))
      // 实体自身的日期通常是标量；每条观察也可能是带 date 的对象
      const name = row.name ?? '（无名实体）'
      for (const obs of row.observations) {
        if (typeof obs === 'string') {
          // 条目自带的日期优先：手记、日志都是「2026-09-01 · 事件」这种写法
          const at = parseWhen(obs) ?? parseWhen(whenKey ? row[whenKey] : null)
          records.push({ text: `【${name}】${obs}`, at, kind: 'import', source: file })
        } else if (obs && typeof obs === 'object' && typeof obs.text === 'string') {
          const key = Object.keys(obs).find(k => TIME_KEY_HINTS.includes(k)) || whenKey
          records.push({ text: `【${name}】${obs.text}`, at: parseWhen(key ? obs[key] ?? row[key] : null), kind: 'import', source: file })
        }
      }
    } else if (row?.type === 'relation') {
      records.push({
        text: `【关系】${row.from} —${row.relationType ?? '关联'}→ ${row.to}`,
        at: null, kind: 'import', source: file,
      })
    }
  }
  return { records }
}

/**
 * 把导入记录对齐到会话段上。
 * 有时间的：就近挂到段上（段 id 不变）；没时间的：并成一段「导入的记忆」，排在最后。
 * @returns 新的段数组（复制，不改原数组）
 */
export function alignTo(segments, imports) {
  const segs = segments.map(s => ({ ...s, post: undefined }))
  const timed = imports.filter(r => typeof r.at === 'number')
  const untimed = imports.filter(r => typeof r.at !== 'number')

  const posts = new Map()
  for (const r of timed) {
    let best = null
    let bestGap = Infinity
    for (const s of segs) {
      // 差值正负判断先后，不用 < / >（这台运行时的大小比较不可靠）
      const before = (s.start - r.at) >= 0
      const after = (r.at - s.end) >= 0
      const gap = before ? s.start - r.at : after ? r.at - s.end : 0
      if (best === null || (bestGap - gap) >= 0) { bestGap = gap; best = s }
    }
    if (!best || (MAX_DRIFT_MS - bestGap) < 0) continue
    if (!posts.has(best.id)) posts.set(best.id, [])
    posts.get(best.id).push(r.text)
  }

  // 一段自身还有别的对话时，导入的记录只当后置说明；
  // 如果这段整段都是导入的（冷启动时没有对话），就把它并进段正文，
  // 否则 text 里只有「import: …」一行，查询里的对话二元组一个都碰不上。
  const out = segs.map(s => {
    if (!posts.has(s.id)) return s
    const extra = posts.get(s.id)
    const conversation = s.lines.some(l => l.kind !== 'import' && l.role !== 'import')
    if (conversation === true) return { ...s, post: extra.join('\n') }
    return { ...s, text: s.text + '\n' + extra.join('\n'), post: extra.join('\n') }
  })
  // 冷启动（还没有任何对话）时上面一个段都挂不上去：此时带日期的记录也要按实体分组，
  // 否则整库导入会只剩下没日期的那几条——带日期那一百条就这么丢过一次。
  const adoptTimed = (segs.length === 0)
  const allDir = adoptTimed ? imports : untimed
  const groups = new Map()
  for (const r of allDir) {
    const m = r.text.match(/^【([^】]+)】/)
    const key = m ? m[1] : '杂项'
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(r)
  }
  const timedAll = imports.filter(r => typeof r.at === 'number')
  const times = timedAll.map(r => r.at)
  const fallback = times.length ? Math.min(...times) : Date.now()
  for (const [key, rows] of groups) {
    // 组内第一条能解析出的日期当这段时间
    const at = rows.map(r => r.at).find(x => typeof x === 'number') ?? fallback
    out.push({
      id: 'imported:' + createHash('sha1').update(key).digest('hex').slice(0, 10),
      start: Math.min(...rows.map(r => (typeof r.at === 'number' ? r.at : fallback))),
      end: at,
      chars: rows.reduce((n, r) => n + r.text.length, 0),
      lines: rows.map(r => ({ role: 'import', kind: 'import', text: r.text, at: r.at ?? fallback })),
      text: rows.map(r => `import: ${r.text}`).join('\n'),
      // 纯导入段没有对话，正文就是那一串观察，别名放在一起让正文里也查得到
      post: rows.map(r => r.text).join('\n'),
    })
  }
  return out
}
