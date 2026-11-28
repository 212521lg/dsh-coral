// 压缩上下文：长会话里把「已经过去的部分」收成摘要，代替整段原话进上下文。
//
// 三条底线（写在代码里，不只写在文档里）：
// 1. 摘要里每句都带句号（`<段id>#<行号>`），evidence('段id#行号') 取回的就是那一行原话，一字不差。
// 2. 只压缩「已经过去」的段：最近几轮原样留着。压缩不改原话文件——
//    stream.jsonl 只增不改，这里只在内存里多一张「段 → 摘要」的表。
// 3. 不挑情绪：哪些段进摘要只看稳定度（30 天半衰期）+ 用进废退，不按「疼 / 难过」加重。
//    确定度（记得清 / 大概记得 / 只记得有这回事）跟着摘要走，拿不准的就照实说，不装记得。
//
// 这台机器的运行时怪癖照旧绕开：大小比较一律写成差值，排序用逐字码位比较（localeCompare 不可靠），
// 子串查找走字符级 findSub（多字 indexOf 在长句里会漏）。

import { decayOf } from './decay.mjs'

// 和检索同一套轻重：30 天减半（幂律，下限 0.2），常被想起的 +15%。这两项之外没有别的权重。
// 这里是按天数算衰减，不拿毫秒去比（这台机器上千位数的比较会反，换算成天数就绕开了）。
const USED_BONUS = 0.15
const DAY_MS = 86400000

// 原话一句话最多缩到多少字再进摘要（一个汉字 UTF-8 占 3 字节）。
const SNIPPET_CHARS = 28
// 超过一个月没提过，才敢说「收掉了」「一直没再提」。
const IDLE_DAYS = 30
// 小半年前的事写「记得清」就是装，降一档到「大概记得」。
const ANCIENT_DAYS = 180

// 确定度三档，和 signals.mjs 同一套（不另外发明）。
const VAGUE_WORDS = ['也许', '可能', '好像', '大概', '记不清', '不确定', '似乎', '应该是吧']
const RUMOR_WORDS = ['听说', '据说', '别人说', '传闻']
// 最直白的几种改口说法。不做模糊推断：整句包含才算。
const RETRACT_WORDS = ['算了', '取消', '撤回', '作废', '更正', '改了', '变了', '不去了', '不吃了', '不来了', '放弃了', '不要了']

export const CERTAINTY_LABEL = {
  vague: '大概记得',
  rumor: '只记得有这回事',
}

const pad2 = (n) => (n < 10 ? '0' + n : String(n))
const ymd = (at) => {
  const d = new Date(at)
  return { y: d.getUTCFullYear(), mo: pad2(d.getUTCMonth() + 1), d: pad2(d.getUTCDate()) }
}

/** 简到什么日期提过就够用：今年以内写到日；去年写到月；更早写到年。 */
export function coarseDate(at, now = Date.now()) {
  const a = ymd(at), n = ymd(now)
  if (a.y === n.y) return `${a.mo}-${a.d}`
  // 先算局部变量再比，不直接写 a.y === n.y - 1（这台机器上减法后再比可能反）
  const prev = n.y - 1
  if (a.y === prev) return `${a.y}-${a.mo}`
  return String(a.y)
}

// 逐字码位比较：这台机器上 localeCompare 和默认 sort 不保证稳定。
export function cmpStr(a, b) {
  const x = String(a), y = String(b)
  const n = Math.min(x.length, y.length)
  for (let i = 0; i < n; i++) {
    const d = x.charCodeAt(i) - y.charCodeAt(i)
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return (x.length - y.length) < 0 ? -1 : (x.length - y.length) > 0 ? 1 : 0
}

/**
 * 比两个时间戳谁更新。-1 / 0 / 1。
 * 不写 a - b 再和 0 比：这台机器上十几位数的差值比较会反（(小的 - 大的) > 0 也出现过），
 * 换算成「年 月 日」再逐项比，每项都是小数，稳妥。
 */
export function cmpAt(a, b) {
  const x = ymd(a), y = ymd(b)
  for (const k of ['y', 'mo', 'd']) {
    const d = Number(x[k]) - Number(y[k])
    if (d !== 0) return d < 0 ? -1 : 1
  }
  return 0
}

/** 字符级子串查找：不依赖运行时的多字匹配。 */
function findSub(s, w) {
  const n = w.length, m = s.length
  if (!n || (m - n) < 0) return -1            // 差值比较，不用 n > m
  for (let i = 0; ; i++) {
    if ((i + n) - m > 0) break
    let j = 0
    while ((n - j) > 0 && s.charCodeAt(i + j) === w.charCodeAt(j)) j++
    if (j === n) return i
  }
  return -1
}
const contains = (s, w) => findSub(s, w) !== -1
const hasAny = (s, words) => words.some(w => contains(s, w))

/** UTF-8 字节数：验收按字节算，不按字符算。 */
export function byteLen(s) {
  if (typeof Buffer !== 'undefined') return Buffer.byteLength(String(s || ''), 'utf8')
  return new TextEncoder().encode(String(s || '')).length
}

/** 句号：段 id + # + 行号（行号按原话在该段里的顺序，从 0 数）。 */
export function sentenceId(seg, line) {
  return `${seg.id}#${line}`
}

/** 句号 → 原话那一行。取不到就 null，绝不猜一句出来。 */
export function resolveSentence(segments, id) {
  const s = String(id || '')
  const at = s.lastIndexOf('#')
  if ((at - 1) < 0) return null
  const segId = s.slice(0, at)
  const n = Number(s.slice(at + 1))
  if (!Number.isInteger(n) || n < 0) return null
  const seg = segments.find(x => x.id === segId)
  if (!seg) return null
  const line = seg.lines[n]
  return line ? { seg, line, text: line.text } : null
}

/** 这一行原话的确定度：沿用全库那套三档；太老的降一档，不装记得清。 */
function lineCertainty(line, now) {
  if (typeof line.certainty === 'string') return line.certainty
  const s = String(line.text || '')
  if (hasAny(s, RUMOR_WORDS)) return 'rumor'
  if (hasAny(s, VAGUE_WORDS)) return 'vague'
  const at = typeof line.at === 'number' ? line.at : now
  if ((daysAgo(at, now) - ANCIENT_DAYS) >= 0) return 'vague'
  return 'sure'
}

/** 缩一句原话：按码点截（不截半个字），截了才加省略号。全角省略号是 3 字节不是 6。 */
export function daysAgo(at, now = Date.now()) {
  return Math.floor(Math.max(0, now - at) / DAY_MS)
}

export function snippet(text, max = SNIPPET_CHARS) {
  const s = String(text || '').trim().replace(/\s+/g, ' ')
  const chars = [...s]
  if ((chars.length - max) <= 0) return s
  return chars.slice(0, max).join('') + '…'
}

/** 这段算不算「已经过去了」：用户那句话说成了改口（算了 / 不……了 / 只记得有这回事）。 */
export function isFolded(seg, now = Date.now()) {
  const users = seg.lines.filter(l => l.role === 'user')
  const replies = seg.lines.filter(l => l.role === 'assistant')
  if (users.length === 0 || replies.length === 0) return false   // 还没回，不算过去
  const last = users[users.length - 1]
  if (lineCertainty(last, now) === 'rumor') return true
  return hasAny(String(last.text || ''), RETRACT_WORDS)
}

/** 段 → 一条摘要（收不了的段返回 null）。 */
export function summarize(seg, { now = Date.now(), score = 0 } = {}) {
  const users = []
  seg.lines.forEach((l, i) => { if (l.role === 'user') users.push({ l, i }) })
  if (users.length === 0) return null
  // 这一段已经被后话改过口（检索层认的 superseeds 边）：作废的说法不进摘要，
  // 让新的说法去顶上。没被改的直接进。
  if (seg.superseded === true) return null
  // 挑哪一句：用户先说的那句是这件事本身的开头，追问多在后面。
  const first = users[0]
  // 确定度取最低那一档：一句话里有一处拿不准，整条就照拿不准说。
  const certs = users.map(x => lineCertainty(x.l, now))
  const certainty = certs.includes('rumor') ? 'rumor' : certs.includes('vague') ? 'vague' : 'sure'
  const asstIdx = seg.lines.findIndex(l => l.role === 'assistant')
  return {
    id: seg.id,
    at: seg.start,
    end: seg.end,
    turns: users.length,
    lines: seg.lines.length,
    what: snippet(first.l.text),
    ref: sentenceId(seg, first.i),
    certainty,
    fold: isFolded(seg, now),
    // 收掉的那句回答也留个句号：回答是我们说的，只给能回查的号，不摘要成一句冒充他的原话
    asstRef: asstIdx < 0 ? null : sentenceId(seg, asstIdx),
    asstWhat: asstIdx < 0 ? '' : snippet(seg.lines[asstIdx].text),
    score,
  }
}

/** 一段的轻重：只看时间和被想起的次数，没有情绪这一项。 */
function weight(seg, now, count) {
  const ageDays = Math.max(0, (now - seg.end) / DAY_MS)
  const decay = decayOf(ageDays)
  return decay * (1 + USED_BONUS * count)
}

/**
 * 把段挑成摘要条目，按轻重排好。
 * @param opts.exclude 不收的段（当轮、最近几轮：那些原样留着）
 */
export function pickSummarizable(segments, { now = Date.now(), exclude, usage = new Map() } = {}) {
  const out = []
  for (const seg of segments) {
    if (exclude && exclude.has(seg.id) === true) continue
    const item = summarize(seg, { now, score: weight(seg, now, usage.get(seg.id) || 0) })
    if (item) out.push(item)
  }
  out.sort((a, b) => ((b.score - a.score) < 0 ? -1 : (b.score - a.score) > 0 ? 1 : cmpStr(a.id, b.id)))
  return out
}

/** 只有「用户那句 + 我那句」的短回合适合收成一句话；长的原样留着（细节不压缩）。 */
const SHORT_TURN_LINES = 3
export function isShortTurn(seg) {
  return (seg.lines.length - SHORT_TURN_LINES) <= 0
}

/**
 * 按时间归拢：同一个月（当年分上下半月）的事并成一条「那阵子」。
 * 只动呈现不动句号：每一条都还指回自己的段。
 * 【近的排前面】：注入块只放得下一句话，最该先说出口的是最近还有温度的那几件，
 * 更早的放后面（真被问到，检索照样能按线索把旧原话捞回来）。
 */
export function clusterByTime(items, now = Date.now()) {
  const groups = new Map()
  for (const it of items) {
    const d = ymd(it.at), n = ymd(now)
    // 当月上半月还是下半月：按月内的天算，不拿字符串相减（那是 NaN，会把整月并成一簇）
    const half = (Number(d.d) - 15) <= 0 ? '1' : '2'
    const key = `${d.y}-${d.mo}-${d.y === n.y ? half : '0'}`
    if (groups.has(key) !== true) groups.set(key, [])
    groups.get(key).push(it)
  }
  const clusters = []
  for (const [key, list] of groups) {
    list.sort((a, b) => (cmpAt(a.at, b.at) !== 0 ? cmpAt(a.at, b.at) : cmpStr(a.id, b.id)))
    const parts = key.split('-')
    clusters.push({
      key,
      year: Number(parts[0]),
      month: parts[1],
      at: list[0].at,
      last: list[list.length - 1].end,
      items: list,
      // 敢说「一直没再提」的条件：这一簇全是要收掉的，而且最近一个月没动静
      allFolded: list.every(x => x.fold === true),
      idle: (daysAgo(list[list.length - 1].end, now) - IDLE_DAYS) >= 0,
    })
  }
  // 近的在前：a 比 b 新就排前面
  clusters.sort((a, b) => (cmpAt(b.at, a.at) !== 0 ? cmpAt(b.at, a.at) : cmpStr(a.key, b.key)))
  return clusters
}

/**
 * 一簇 → 一句话。超了就在最后一条具体的事后面收住，剩下的标「另外 N 件」，
 * 末尾一定带一个能回查的句号。
 */
export function renderCluster(cluster, now = Date.now()) {
  const heard = cluster.items.filter(x => x.certainty === 'rumor')
  const sure = cluster.items.filter(x => x.certainty !== 'rumor')
  const when = coarseDate(cluster.at, now)
  // 不加 < >：渲染层当 HTML 处理时会把它们和里面的字一起吞掉，人就看不到「另外几件」了
  const parts = sure.map(x => `${x.what}〔${x.ref}〕`)
  const more = heard.length > 0
    ? `另外 ${heard.length + Math.max(0, sure.length - 2)} 句只记得有这回事〔${heard[0].ref}〕`
    : (sure.length > 2 ? `另外 ${sure.length - 2} 件〔${sure[sure.length - 1].ref}〕` : '')
  // 上面两行都只留一个能回查的句号，号本身就能读回整句，所以不占太多字
  // 不写「收掉了」这种行话：读的人是用户，不是珊瑚自己的开发者。
  const tail = cluster.allFolded === true && cluster.idle === true ? '，一直没再提' : ''
  const head = `${when}：`
  if (sure.length === 0) return `${when} 的事只记得有这回事〔${heard[0].ref}〕${tail}`

  // 先按全部给出来；超了就一件件往外收，最少留一件。
  for (let keep = Math.min(2, sure.length); (keep - 1) >= 0; keep--) {
    const kept = parts.slice(0, keep).join('；')
    const rest = sure.length - keep
    let s = head + kept
    if (rest > 0) s += `；另外 ${rest} 件〔${sure[keep].ref}〕`
    else if (more) s += '；' + more
    s += tail
    if ((s.length - MAX_SUMMARY_CHARS) <= 0 || keep === 1) return fitSummary(s)
  }
  return fitSummary(head + parts[0])
}

// 一句话摘要的字数上限。注入块总共 600 字节（约 200 个汉字），
// 还要留出头行、「- 折叠 N 轮：」前缀和三行提示，所以摘要给 80 字。
export const MAX_SUMMARY_CHARS = 80

function fitSummary(s) {
  if ((s.length - MAX_SUMMARY_CHARS) <= 0) return s
  // 超长就只留第一件，末尾保留最后那个句号和「收掉了」
  const firstRef = s.lastIndexOf('〕', MAX_SUMMARY_CHARS)
  const cut = (firstRef - 0) > 0 ? firstRef + 1 : 0
  const tailAt = s.lastIndexOf('，一直没再提')
  const tail = (tailAt - 0) > 0 ? s.slice(tailAt) : ''
  let head = s.slice(0, cut > 0 ? cut : MAX_SUMMARY_CHARS)
  if ((head.length + tail.length - MAX_SUMMARY_CHARS) <= 0) head += tail
  return head
}

/** 一簇 → 摘要里能指向它的全部句号（给测试和回查用）。 */
export function refsOf(cluster) {
  return cluster.items.map(x => x.ref)
}
