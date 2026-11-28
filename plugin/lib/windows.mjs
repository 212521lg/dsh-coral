// 读别的窗口：只认「读」，不认「改」。
//
// 会话记录在本机 ~/.dsh/sessions/<工作区>/<会话id>/session.v4.jsonl.zstd，
// 一行一个事件，zstd 压缩。这里只做三件事：
//   1. 列出所有窗口（标题、最近活动、轮数）
//   2. 按关键词在指定窗口或全部窗口里找原话
//   3. 看某个窗口最近在聊什么
//
// 硬规矩：
// - 只开只读句柄，绝不写、不删、不改任何会话文件。
// - 永远不把整段会话读进上下文：返回的都是片段，且有硬上限（条数、每条字数）。
// - 解不开的文件跳过并报告，不猜内容。
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

// 一次最多返回几条、每条最多多少字、总共最多多少字——防止一张嘴把上下文灌满
export const LIMITS = {
  maxResults: 12,
  snippetChars: 160,
  totalChars: 2400,
  listMax: 40,
}

const isZstd = (buf) => buf.length >= 4 && buf[0] === 0x28 && buf[1] === 0xb5 && buf[2] === 0x2f && buf[3] === 0xfd

/** 解一个会话文件成事件数组。解不开就返回 null，不抛。 */
export function readSessionEvents(file) {
  let raw, buf
  try {
    raw = fs.readFileSync(file)          // 只读
  } catch {
    return null
  }
  buf = raw
  let text
  try {
    text = isZstd(buf) === true ? zlib.zstdDecompressSync(buf).toString('utf8') : buf.toString('utf8')
  } catch {
    return null
  }
  const events = []
  let bad = 0
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try {
      const o = JSON.parse(line)
      if (o && typeof o === 'object') events.push(o)
      else bad++
    } catch { bad++ }
  }
  // 一行都读不出来就说明不是会话文件：宁可说读不开，也别让人以为那个窗口是空的
  if (events.length === 0) return null
  return events
}

/** 从一条 user/message 事件里取纯文本。 */
function textOfMessage(data) {
  const blocks = Array.isArray(data?.content) ? data.content : []
  const parts = []
  for (const b of blocks) {
    if (b && b.type === 'text' && typeof b.text === 'string') parts.push(b.text)
  }
  return parts.join('\n').trim()
}

/** 这条用户消息是不是「系统塞进去的」，不是本人说的：珊瑚提示、工具回执之类。 */
function isInjected(data) {
  const kind = data?.source?.kind
  if (typeof kind !== 'string') return false
  // 只有 source.kind === 'user' 才是人打的字
  return kind !== 'user'
}

/**
 * 一个会话文件 → 摘要（不解全量，只看事件里的小字段）。
 * @returns { id, title, lastTime, turns, userTurns, path } | null
 */
export function summarizeSession(file, id) {
  const events = readSessionEvents(file)
  if (events === null) return null
  let title = null
  let lastTime = 0
  let turns = 0
  let userTurns = 0
  const meta = events.find(e => e.type === 'session')
  for (const e of events) {
    const t = typeof e.time === 'number' ? e.time : 0
    if (t > lastTime) lastTime = t
    if (e.type === 'session/title' && title === null) {
      const v = e.data?.title
      if (typeof v === 'string' && v.trim()) title = v.trim()
    }
    if (e.type === 'turn/start') turns++
    if (e.type === 'user/message' && isInjected(e.data) !== true) userTurns++
  }
  return {
    id,
    title: title ?? '（还没有标题）',
    lastTime,
    turns,
    userTurns,
    origin: typeof meta?.origin === 'string' ? meta.origin : 'human',
    cwd: typeof meta?.cwd === 'string' ? meta.cwd : '',
    file,
  }
}

/** 会话目录：默认 $DSH_HOME/sessions，下面按工作区分文件夹。 */
export function defaultSessionsRoot() {
  const home = process.env.DSH_HOME ?? path.join(process.env.HOME ?? '/root', '.dsh')
  return path.join(home, 'sessions')
}

/** 找出所有会话文件（只找 session.v4.jsonl.zstd，别的格式先不认）。 */
export function findSessionFiles(root = defaultSessionsRoot()) {
  const out = []
  let wsDirs
  try {
    wsDirs = fs.readdirSync(root, { withFileTypes: true })
  } catch {
    return out
  }
  for (const ws of wsDirs) {
    if (ws.isDirectory() !== true) continue
    const wsPath = path.join(root, ws.name)
    let dirs
    try {
      dirs = fs.readdirSync(wsPath, { withFileTypes: true })
    } catch {
      continue
    }
    for (const d of dirs) {
      if (d.isDirectory() !== true) continue
      const file = path.join(wsPath, d.name, 'session.v4.jsonl.zstd')
      if (fs.existsSync(file) === true) out.push({ id: d.name, workspace: ws.name, file })
    }
  }
  return out
}

/** 列出所有窗口，最近的排前面。 */
export function listWindows({ root = defaultSessionsRoot(), max = LIMITS.listMax, includeSubagents = false } = {}) {
  const rows = []
  for (const s of findSessionFiles(root)) {
    const sum = summarizeSession(s.file, s.id)
    if (sum === null) {
      rows.push({ id: s.id, workspace: s.workspace, unreadable: true, title: '（读不开）', lastTime: 0, turns: 0, userTurns: 0 })
      continue
    }
    rows.push({ ...sum, workspace: s.workspace })
  }
  // 子任务（origin: subagent）和别人的子窗口不进「窗口」列表：
  // 它们是某个窗口派出去干活的，不是你在界面上会看见的那些。默认按 id 去重后只剩真窗口。
  const keep = includeSubagents === true ? rows : rows.filter(r => r.origin !== 'subagent')
  keep.sort((a, b) => ((b.lastTime - a.lastTime) < 0 ? -1 : (b.lastTime - a.lastTime) > 0 ? 1 : 0))
  return keep.slice(0, max)
}

const CN = /[\u4e00-\u9fff]/
const isCjk = (ch) => ch.charCodeAt(0) >= 0x4e00 && ch.charCodeAt(0) <= 0x9fff

/**
 * 关键词切成「线索」。
 *
 * 单字不能当线索用：「桌子」里的「子」会跟「量子」的「子」撞上，
 * 一撞就把不相干的窗口全捞出来。所以分两档：
 * - 中文连续段切成长度 2 的片段（「量子色动力学」→ 量子 / 子色 / 色动 / 动力 / 力学），
 *   单字不再单独算；只剩一个字时才用那一个字。
 * - 英文数字按词。
 * 不用正则的 matchAll——这台机器上的正则会跳过匹配，这里逐字扫。
 */
export function splitQuery(q) {
  const out = new Set()
  let word = ''
  let cjkRun = ''
  const flushCjk = () => {
    const run = cjkRun
    cjkRun = ''
    if (run.length === 0) return
    if (run.length === 1) { out.add(run); return }
    for (let i = 0; i + 1 < run.length; i++) out.add(run.slice(i, i + 2))
  }
  for (const ch of String(q || '').toLowerCase()) {
    if (isCjk(ch) === true) {
      if (word.length > 0) { out.add(word); word = '' }
      cjkRun += ch
      continue
    }
    flushCjk()
    const c = ch.charCodeAt(0)
    if ((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39)) { word += ch; continue }
    if (word.length > 0) { out.add(word); word = '' }
  }
  flushCjk()
  if (word.length > 0) out.add(word)
  return [...out]
}

/** 一句话里命中了几个线索（去重后）。 */
function hitCount(text, clues) {
  const s = String(text || '').toLowerCase()
  let n = 0
  for (const c of clues) if (s.includes(c) === true) n++
  return n
}

/** 截一段，够看清意思就行。 */
function snippet(text, max = LIMITS.snippetChars) {
  const s = String(text || '').trim().replace(/\s+/g, ' ')
  const chars = [...s]
  if ((chars.length - max) <= 0) return s
  return chars.slice(0, max).join('') + '…'
}

/**
 * 在一个窗口里找跟关键词有关的原话。
 * 只返回用户本人说的话（不返回系统注入、不返回工具结果）。
 */
export function searchInSession(file, id, query, { max = LIMITS.maxResults } = {}) {
  const events = readSessionEvents(file)
  if (events === null) return null
  const clues = splitQuery(query)
  if (clues.length === 0) return []
  const found = []
  let title = null
  for (const e of events) {
    if (e.type === 'session/title' && title === null) title = String(e.data?.title ?? '')
    if (e.type !== 'user/message') continue
    if (isInjected(e.data) === true) continue
    const text = textOfMessage(e.data)
    if (!text) continue
    const n = hitCount(text, clues)
    if (n <= 0) continue
    found.push({
      sessionId: id,
      title: title ?? '',
      seq: typeof e.seq === 'number' ? e.seq : null,
      time: typeof e.time === 'number' ? e.time : null,
      hits: n,
      // 命中越多越靠前；同样多就取晚的
      text: snippet(text),
    })
  }
  found.sort((a, b) => (b.hits - a.hits) / 1 - 0)
  return found.slice(0, max)
}

/**
 * 在全部窗口里找。先按关键词收候选，再按命中数排。
 * @returns { query, windows: [{id,title,lastTime,matches:[...]}], total, truncated }
 */
export function searchAllWindows(query, { root = defaultSessionsRoot(), maxResults = LIMITS.maxResults, listMax = LIMITS.listMax, includeSubagents = false } = {}) {
  const hits = []
  for (const w of listWindows({ root, max: listMax, includeSubagents })) {
    if (w.unreadable === true) continue
    const matches = searchInSession(w.file, w.id, query, { max: maxResults })
    if (matches === null || matches.length === 0) continue
    hits.push({ id: w.id, title: w.title, lastTime: w.lastTime, matches })
  }
  // 命中数高的窗口排前面
  hits.sort((a, b) => (b.matches[0].hits - a.matches[0].hits) / 1)
  return { query, windows: hits, total: hits.reduce((n, h) => n + h.matches.length, 0) }
}

/** 看某个窗口最近在聊什么：只要用户本人说的话，最近的在后面。 */
export function recentOfSession(file, id, { max = LIMITS.maxResults } = {}) {
  const events = readSessionEvents(file)
  if (events === null) return null
  const users = []
  for (const e of events) {
    if (e.type !== 'user/message') continue
    if (isInjected(e.data) === true) continue
    const text = textOfMessage(e.data)
    if (text) users.push({ seq: e.seq, time: e.time, text: snippet(text) })
  }
  return users.slice(-max)
}

/** 把结果压到总字数上限里，防止一次吐太多。 */
export function clampTotal(items, total = LIMITS.totalChars, pick = (x) => x.text) {
  const out = []
  let used = 0
  for (const it of items) {
    const len = [...String(pick(it))].length
    if ((used + len - total) > 0) break
    used += len
    out.push(it)
  }
  return { items: out, used, dropped: items.length - out.length }
}
