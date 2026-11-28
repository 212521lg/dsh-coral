// 珊瑚：对外的一层。每轮记原话，回答前按线索先捞三行提示。
import { Store } from './store.mjs'
import { buildSegments } from './segments.mjs'
import { buildIndex } from './index.mjs'
import { retrieve, findRetractions, buildSuperseded } from './retrieve.mjs'
import { alignTo, loadMemory } from './import.mjs'
import { tokenize } from './tokenize.mjs'
import { clueChars } from './signals.mjs'
import {
  pickSummarizable, summarize, isShortTurn, clusterByTime, renderCluster, resolveSentence, byteLen,
} from './compact.mjs'
import { BLOCK_MAX_LINES, BLOCK_MAX_BYTES } from './render.mjs'

// 一行跟查询贴得有多紧：命中的线索字 / 这一行的线索字。0~1 之间。
// 用「字」而不是二元组：「薄荷还蔫」跟「阳台的薄荷有点蔫」只共享 薄荷 两字，
// 跟「薄荷叶子发软」也只共享 薄荷 两字——按二元组它们永远打平，
// 最早的句子就会被同分段里后说的压掉。
function lineAffinity(text, qChars) {
  if (qChars.size === 0) return 0
  const mine = clueChars(text)
  let hit = 0
  for (const c of qChars) if (mine.has(c) === true) hit++
  return hit / qChars.size
}

// 在一段里挑跟查询最贴的那一行：贴得紧的赢；打平就保留**先说的**那句——
// 最早提到的通常才是这件事本身的开头，后面那些多是追问。
// 这台运行时的大小比较不可靠，凡「谁更大」一律用差值判断。
function bestLine(seg, query) {
  const qChars = clueChars(query)
  const q = new Set(tokenize(query))
  let best = null
  let bestScore = -1        // -1 当地板，任何一行都至少能上地板
  for (const l of seg.lines) {
    const toks = new Set(tokenize(l.text))
    let n = 0
    for (const t of q) if (toks.has(t) === true) n++
    // 先比线索字占比，再比二元组命中数，最后按「先说的优先」
    const score = lineAffinity(l.text, qChars) * 1000 + n
    const atLeastBest = best === null || (bestScore - score) < 0
    if (atLeastBest === true) { bestScore = score; best = l }
  }
  return (best?.text ?? seg.text).replace(/\s+/g, ' ').slice(0, 160)
}

export class Coral {
  /**
   * @param file  原话文件（JSONL，只增不改）
   * @param memory 可选的旧记忆库（memory.json），导入成冷启动段
   * @param compact 压缩上下文（长会话才开）：见「压缩上下文」一节
   * @param cacheReadTokens 可选函数：这一轮读了多少缓存 token。给了就按它判阈值，
   *                        不给就退回按轮次判——不知道就不要编，绝不拿别的数冒充。
   */
  constructor({ file, memory, topK = 3, now = () => Date.now(), compact, cacheReadTokens } = {}) {
    if (!file) throw new Error('Coral 需要一个原话文件路径：new Coral({ file })')
    this.store = new Store(file)
    this.topK = topK
    this.now = now
    this.usage = new Map()
    this.imported = memory ? loadMemory(memory).records : []
    this.cacheReadTokens = typeof cacheReadTokens === 'function' ? cacheReadTokens : null
    // 压缩上下文：默认关（test/plugin-check 之外谁也没要求打开）。
    // 打开后阈值：缓存读数 > 15 万 token，或轮次 > 40；最近 keep 轮原样留着。
    const cfg = compact === true ? {} : (compact && typeof compact === 'object' ? compact : null)
    this.compactCfg = cfg ? {
      windowTokens: Number.isInteger(cfg.windowTokens) ? cfg.windowTokens : 150000,
      turns: Number.isInteger(cfg.turns) ? cfg.turns : 40,
      keep: Number.isInteger(cfg.keep) ? cfg.keep : 4,
      // 折叠摘要最多收几条（省内存也省时间；更早的事照样能按线索检索到）
      maxEntries: Number.isInteger(cfg.maxEntries) ? cfg.maxEntries : 400,
    } : null
    this.compactState = null
    this.refresh()
  }

  refresh() {
    const records = this.store.records()
    const posts = this.posts()           // id → 后置说明
    let segs = buildSegments(records)
    if (this.imported) segs = alignTo(segs, this.imported)
    this.segments = segs.map(s => {
      const p = posts.get(s.id)
      return p ? { ...s, post: p.join('\n') } : s
    })
    this.index = buildIndex(this.segments)
    this.edges = this.store.edges()
    this.superseded = buildSuperseded(this.edges, this.segments)
    // 给压缩用：被后话改过口的段不进摘要（作废的说法不该被收成「记得的事」）
    if (this.superseded.size > 0) {
      const dead = this.superseded
      this.segments = this.segments.map(s => (dead.has(s.id) === true ? { ...s, superseded: true } : s))
    }
    return this
  }

  /**
   * 记一轮：role=user|assistant。
   * 记完顺手扫一遍改口——新的一句可能正是在推翻前面的说法，
   * 不能指望调用方记得手动扫。
   */
  remember(role, text, at) {
    this.store.append({ role, text, at })
    this.refresh()
    this.scanRetractions()
    return this
  }

  /**
   * 回答之前先问一句：这话题以前碰过什么。
   * 返回最多 topK 行；被改口的旧段不单独出现，改口的新段换成「以前是 X，后来改成 Y」。
   */
  /**
   * @param query 要拿去检索的句子
   * @param skipTail 当轮刚记下的那句话：只在「段里最后一行就是它、而且这一段没别的内容」
   *                 时才跳过整段；它和前面的话同在一段时，照常检索那一段（前面的话更要紧）。
   */
  preload(query, { skipTail } = {}) {
    // 先多取几条：过滤掉被改口的旧段之后，剩下的还要够 topK。
    const tail = String(skipTail || '').trim()
    const hits = retrieve(query, {
      segments: this.segments, index: this.index, usage: this.usage, topK: this.topK * 3 + 3, now: this.now(),
      superseded: this.superseded,
      skipSegments: (seg) => tail !== '' && this.isOnlyTail(seg, tail) === true,
    })
    const seen = new Set()
    const out = []
    for (const h of hits) {
      const seg = h.seg
      if (this.superseded.has(seg.id)) continue
      if (seen.has(seg.id)) continue
      seen.add(seg.id)
      this.usage.set(seg.id, (this.usage.get(seg.id) || 0) + 1)
      const before = this.supersededBy(seg.id, query)   // 这段是不是改了口的那一方
      out.push({
        id: seg.id,
        when: new Date(seg.end).toISOString().slice(0, 10),
        // 导入的旧记忆给整段里最贴的一行（别整段拼起来）；
        // 回答过的段优先挑用户那句——提醒的是「以前碰过的事」，不是我说过的话。
        line: this.pickLine(seg, query),
        score: Number(h.score.toFixed(3)),
        ...(h.certainty !== 'sure' ? { certainty: h.certainty } : {}),
        ...(before ? { was: before } : {}),
        ...this.resolveSuperseded(seg.id),
      })
    }
    // 分值高的在前，但如果两条是同一件事的先后说法（后一条作废了前一条的内容、或者反过来），
    // 就让更贴的那条先露头。这里只做一次简单的重排，判据用现成的挑句结果。
    return this.orderHits(out, query).slice(0, this.topK)
  }

  /**
   * 这段之后，同一话题被谁改过口。
   * 返回 { id, when, line }：指到最新那一段，能顺着 id 取回原话。
   */
  supersedesOf(segId) {
    const latest = this.superseded.get(segId)
    if (!latest) return undefined
    const seg = this.segments.find(s => s.id === latest)
    if (!seg) return undefined
    return { id: seg.id, when: new Date(seg.end).toISOString().slice(0, 10), line: bestLine(seg, '') }
  }

  /**
   * 这一段是不是不该拿来提醒自己：
   * 段里最后一句就是当轮这句话，且这句话是这一段唯一的用户原话。
   * （前一轮说过的话同在一段时仍然算历史，那一段照样要能检索出来。）
   */
  isOnlyTail(seg, tail) {
    // 只跳过真正的「空段」：这一整段就只有当轮这一句、还没有回答。
    // 和前面的话同段时照常检索——那些话正是要提醒的。
    return seg.lines.length === 1
      && seg.lines[0].role === 'user'
      && seg.lines[0].text.trim() === tail
  }

  /**
   * 这段自己是不是某段旧话的改口：是就把旧话里跟这次问法最贴的那一句带出来。
   * @param hint 这次的问题 / 线索，用来在旧段里挑句子
   */
  supersededBy(segId, hint = '') {
    for (const [from, to] of this.superseded) {
      if (to !== segId) continue
      const old = this.segments.find(s => s.id === from)
      if (old) {
        const line = hint ? bestLine(old, hint) : bestLine(old, '')
        return { id: old.id, when: new Date(old.end).toISOString().slice(0, 10), line }
      }
    }
    return undefined
  }

  /** 这段被谁改了：给 id / 日期 / 那句原话。没有就返回空对象。 */
  resolveSuperseded(segId) {
    const r = this.supersedesOf(segId)
    return r ? { replaced: r } : {}
  }

  /**
   * 要证据时给原话，一行不差。
   * - evidence(段id)       → 整段原话（几行拼起来）
   * - evidence('段id#n')   → 那一段的第 n 行原话（摘要里的句号就是这种）
   * 取不到就 null，绝不拿别的话凑。
   */
  evidence(segId) {
    const id = String(segId ?? '')
    if (id.indexOf('#') !== -1) {
      const hit = resolveSentence(this.segments, id)
      return hit ? hit.text : null
    }
    const seg = this.segments.find(s => s.id === segId)
    return seg ? seg.text : null
  }

  /** 段里跟查询最贴的那一行。有用户原话时只在用户原话里挑，避免拿我自己的话冒充「你说过」。 */
  pickLine(seg, query) {
    const mine = seg.lines.filter(l => l.role === 'user' || l.role === 'import')
    const pool = mine.length > 0 ? mine : seg.lines
    return bestLine({ ...seg, lines: pool }, query)
  }

  /**
   * 同一件事的几条命中，先露头的是跟这次问法最贴的那条。
   * 只比「这一行跟查询共享多少线索字」，不改它们各自的分，也不丢任何一条。
   */
  orderHits(hits, query) {
    const qChars = clueChars(query)
    if (qChars.size === 0) return hits
    const affinity = (h) => {
      const mine = clueChars(h.line)
      let n = 0
      for (const ch of qChars) if (mine.has(ch) === true) n++
      return n / qChars.size
    }
    // 不用 Array.sort：这台机器上它有时候不按比较器排。
    // 手动挑：每轮找还没放进去、贴合度最高（打平看分值）的那一条。
    const rest = [...hits]
    const out = []
    while (rest.length > 0) {
      let bestAt = 0
      for (let i = 1; i < rest.length; i++) {
        const a = rest[i], b = rest[bestAt]
        const da = affinity(a) - affinity(b)
        if ((da - 1e-9) > 0) { bestAt = i; continue }
        if ((da + 1e-9) < 0) continue
        if ((a.score - b.score) > 0) bestAt = i
      }
      out.push(rest[bestAt])
      rest.splice(bestAt, 1)
    }
    return out
  }

  /** 要某一段里跟查询最贴的那一行（不截断）。 */
  line(segId, query) {
    const seg = this.segments.find(s => s.id === segId)
    if (!seg) return null
    return this.pickLine(seg, query)
  }

  /** 重新扫一遍改口，把新发现的边落盘（只增不改）。返回新增条数。 */
  scanRetractions() {
    const have = new Set(this.edges.map(e => e.from + '>' + e.to))
    let added = 0
    for (const link of findRetractions(this.segments, { now: this.now() })) {
      const key = link.from + '>' + link.to
      if (have.has(key)) continue
      this.store.append({ type: 'supersedes', ...link, at: this.now() })
      added++
    }
    if (added) this.refresh()
    return added
  }

  /** 后置说明：段 id → 若干条说明（导入的历史、外部笔记）。 */
  posts() {
    const m = new Map()
    for (const r of this.store.all()) {
      if (r.type !== 'post' || typeof r.text !== 'string') continue
      if (!m.has(r.segId)) m.set(r.segId, [])
      m.get(r.segId).push(r.text)
    }
    return m
  }

  /** 给某段挂一条后置说明（只增不改）。 */
  annotate(segId, text, at) {
    if (!this.segments.some(s => s.id === segId)) return false
    this.store.append({ type: 'post', segId, text, at })
    this.refresh()
    return true
  }
  // -------------------------------------------------------------------------
  // 压缩上下文
  //
  // 会话长了就别每轮把整段旧对话重读一遍：把「已经过去的部分」收成摘要。
  // 摘要不是自由发挥——每条都带句号（段id#行号），evidence(句号) 取回的就是那一行原话。
  // 原话一个字不删：这里只多一张内存里的表，stream.jsonl 不动。
  // -------------------------------------------------------------------------

  /** 折叠了几轮：只数「提问 + 回答」的完整回合，没等到回答的段不算过去。 */
  foldedTurns(segments = this.segments) {
    let n = 0
    for (const s of segments) {
      const q = s.lines.some(l => l.role === 'user')
      const a = s.lines.some(l => l.role === 'assistant')
      if (q === true && a === true) n++
    }
    return n
  }

  /** 会话说了几轮：一条提问算一轮。 */
  turns() {
    let n = 0
    for (const s of this.segments) n += s.lines.filter(l => l.role === 'user').length
    return n
  }

  /**
   * 该不该开始压缩。两个门槛任一满足就开：
   * - 缓存读数 > 15 万 token（得有 cacheReadTokens 才判；没有就不拿别的数冒充）
   * - 轮次 > 40
   */
  shouldCompact() {
    if (this.compactCfg === null) return false
    if ((this.turns() - this.compactCfg.turns) > 0) return true
    if (this.cacheReadTokens === null) return false
    const read = Number(this.cacheReadTokens())
    if (Number.isFinite(read) !== true) return false
    return (read - this.compactCfg.windowTokens) > 0
  }

  /**
   * 压缩一次（只读原话，只写内存）。收什么、不收什么：
   * - 最近 keep 轮（默认 4）原样留着——还没过去，不能提前收；
   * - 只收「一问一答」的短回合，带细节的长段不收；
   * - 被后话改过口的段不收：作废的说法不该被收成「记得的事」；
   * - 超过 maxEntries 的更早的段不进表（照样能按线索检索到，只是不折叠）。
   * 同一段不会被收两次。
   * @returns { at, turns, rounds, entries }
   */
  compact() {
    if (this.compactCfg === null) throw new Error('压缩上下文没开：new Coral({ compact: true })')
    const cfg = this.compactCfg
    const now = this.now()

    // 最近 keep 个完整回合原样留着：从后往前走，数够就停
    const exclude = new Set()
    let kept = 0
    for (let i = this.segments.length - 1; (i - 0) >= 0; i--) {
      const s = this.segments[i]
      exclude.add(s.id)
      if (this.foldedTurns([s]) > 0) kept++
      if ((kept - cfg.keep) >= 0) break
    }

    const prev = new Set(this.compactState ? this.compactState.entries.map(e => e.id) : [])
    const byId = new Map(this.segments.map(s => [s.id, s]))
    const fresh = pickSummarizable(this.segments, { now, exclude, usage: this.usage })
      .filter(it => it.turns === 1)
      .filter(it => isShortTurn(byId.get(it.id)) === true)
      .filter(it => prev.has(it.id) !== true)
    const merged = [
      ...(this.compactState ? this.compactState.entries : []),
      ...fresh.map(it => ({ id: it.id, ref: it.ref, at: it.at, certainty: it.certainty, fold: it.fold })),
    ].slice(0, cfg.maxEntries)

    // 折叠了几轮：按还在的段数「记得清 / 大概记得」的完整回合；「只记得有这回事」的不算真记得
    const alive = merged.map(e => byId.get(e.id)).filter(s => s !== undefined)
    const rounds = this.foldedTurns(alive.filter(s => this._certaintyOf(s, now) !== 'rumor'))
    // 摘要截断处不写省略号：省略号是「某一句被截过」的意思，用在这里会让人以为哪句原话被截了
    this.compactState = { at: now, turns: this.turns(), rounds, entries: merged }
    return this.compactState
  }

  /** 段里最拿不准的那一档确定度。 */
  _certaintyOf(seg, now) {
    const it = summarize(seg, { now })
    return it ? it.certainty : 'sure'
  }

  /**
   * 当前摘要：近的在前、早的在后，每个 〔句号〕 都能 evidence() 取回原话。
   * 注入块整块总共 600 字节，装不下的部分照样能按线索检索到（检索读的是全量原话，不是摘要）。
   * @returns { rounds, summary, entries, clusters } | null（没开压缩或还没压过）
   */
  foldedSummary() {
    if (this.compactState === null) return null
    const now = this.now()
    const byId = new Map(this.segments.map(s => [s.id, s]))
    const items = this.compactState.entries
      .map(e => byId.get(e.id))
      .filter(s => s !== undefined)
      .map(s => summarize(s, { now }))
      .filter(x => x !== null)
    const clusters = clusterByTime(items, now)
    const lines = clusters.map(c => renderCluster(c, now))            // 近的在前
    return {
      rounds: this.compactState.rounds,
      // 摘要正文不在这里截：注入时按整块的字节预算现截（见 render.mjs），
      // 这里截一刀会让每个调用方各自看到的「摘要」不一样。
      summary: lines.join('；'),
      entries: this.compactState.entries,
      clusters,
    }
  }

  /** 注入块里那条折叠提示要用的东西：{ rounds, summary }。没压过就 null。 */
  compactNotice() {
    if (this.compactState === null) return null
    const f = this.foldedSummary()
    if (f === null || f.rounds < 1) return null
    return { rounds: f.rounds, summary: f.summary }
  }

  /** 按字节算注入块的大小（验收用，也方便调用方自查）。 */
  blockSize(block) {
    const lines = String(block || '').split('\n')
    return { lines: lines.length, bytes: byteLen(String(block || '')) }
  }
}

export { BLOCK_MAX_LINES, BLOCK_MAX_BYTES }

