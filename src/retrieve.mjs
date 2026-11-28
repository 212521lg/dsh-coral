// 按线索现算：中文二元组 BM25 + 时间衰减 + 用进废退。
// 三个权重（情绪 / 确定度 / 改口）在 signals.mjs 里，这里只负责把它们乘上去。
import { tokenize } from './tokenize.mjs'
import { decayOf } from './decay.mjs'
import {
  certaintyOf, certaintyFactor, isRetraction, cueStats, charCueHit,
  clueBigrams, clueChars, FUNCTION_CHARS,
} from './signals.mjs'

const K1 = 1.2, B = 0.75
// 证据贴合度：命中的线索词至少一个，或者单字线索至少两个。
// 中文按二元组切，换个说法就错开一半（「车票」→「票」），所以二元组和单字都要看；
// 一句不着边的话两个都碰不上。
// 改口链最多往回追几条，防止病态数据把一轮拖慢。
const MAX_SUPERSEDE_DEPTH = 8

function idf(N, df) { return Math.log(1 + (N - df + 0.5) / (df + 0.5)) }

/** 旧段 id → 最新段 id 的跳表（superseded 是 Map<旧, 最新>）。 */
function supersededFromEdge(byId, superseded) {
  const m = new Map()
  if (superseded instanceof Map !== true) return m
  for (const [from, to] of superseded) if (to !== from) m.set(from, to)
  return m
}

/**
 * @param post - 可选的后置说明，挂在段上（导入的历史记录、外部笔记用）。
 *               段自己的情绪 / 确定度照算，后置说明只当补充证据。
 */
export function retrieve(query, { segments, index, usage = new Map(), now = Date.now(), topK = 3, superseded, skipSegments } = {}) {
  // superseded 是「旧段 → 最新段」的跳表。不传就自己扫一遍改写口边，
  // 免得调用方漏传时，一行原话都捞不回来（曾经因为这个整个检索返回空）。
  if (superseded instanceof Map !== true) {
    const built = buildSuperseded(findRetractions(segments, { now }), segments)
    superseded = built
  }
  const qTokens = tokenize(query)
  const q = [...new Set(qTokens)]
  if (q.length === 0) return []
  const scores = new Map()

  // 二元组是主索引；中文单字再走一遍，权重低一些，
  // 这样换个说法（「车票」→「票」）也能把同一话题捞回来。
  const charPostings = index.charPostings instanceof Map ? index.charPostings : new Map()
  for (const t of q) {
    const posting = index.postings.get(t)
    if (!posting) continue
    const w = idf(index.count, posting.size)
    for (const sid of posting) {
      const len = index.lens.get(sid) || 1
      const tf = index.tfs.get(sid)?.get(t) || 1
      const bm = (tf * (K1 + 1)) / (tf + K1 * (1 - B + B * (len / index.avgLen)))
      scores.set(sid, (scores.get(sid) || 0) + w * bm)
    }
  }
  // 单字召回：凡查询里出现过的字，只要在这段里也出现过，就先把它拉进候选。
  // 不加 idf 权重也不加 0.5 的系数——这一步只负责「别漏」，排不排得上后面由证据门槛和打分决定。
  // 少了这一步，「收拾东西」问不出「旧车票夹在书里」（两个字一个都没撞上）就再也捞不回来。
  for (const ch of new Set(String(query || ''))) {
    if (/^[\u4e00-\u9fff]$/.test(ch) !== true) continue
    const posting = charPostings.get(ch)
    if (posting === undefined) continue
    for (const sid of posting) if (!scores.has(sid)) scores.set(sid, 0)
  }
  // 查询里的二元组只要「任一半」在这段出现过，也把这段拉进候选（换说法时常见）。
  // 条件放宽的一轮召回后，仍按后面的证据门槛筛，不因为宽就乱给。
  for (const t of q) {
    if (t.length !== 2) continue
    for (const half of [t.slice(0, 1), t.slice(1)]) {
      const posting = charPostings.get(half)
      if (posting === undefined) continue
      for (const sid of posting) if (!scores.has(sid)) scores.set(sid, 0)
    }
  }

  // 被改口的旧段：分值记到「最新说法」那段头上，免得过期的说法先冒出来
  const redirect = supersededFromEdge(index.byId, superseded)
  // 反过来记：新说法 → 它作废了谁。新说法本身未必撞上关键词
  //（「算了，那把伞其实是灰色的」跟「那把伞是什么颜色」只撞上几个字），
  // 但只要它作废的那一句被命中了，它就该被一起带上来。
  const supersedesWho = new Map()
  for (const [from, to] of redirect) {
    if (!supersedesWho.has(to)) supersedesWho.set(to, new Set())
    supersedesWho.get(to).add(from)
  }

  function passes(seg) {
    const toks = tokensOf(seg)
    const { cues, hit } = cueStats(q, toks)
    const charHit = charCueHit(query, seg.text)
    const charTotal = clueChars(query).size
    const charRatio = charTotal > 0 ? charHit / charTotal : 0
    return { ok: (hit - 1) >= 0 || (charRatio - 0.5) >= 0, cues, hit, charHit }
  }

  // 第二遍：把「命中过旧段、而旧段被某句改掉」的新段补进候选。
  // 补进来的段不要求它自己撞上关键词——它就是那句「改口」，本来就未必像旧话。
  //
  // 这里不能只看 scores 里那一刻的内容：打分的循环还会把旧段的分值重定向到新段，
  // 所以旧段一被计分，新段就得同时在候选表里（否则被重定向过去的分会落空）。
  // 先把「哪些新段要补」单独算出来，再按这张表判。
  const broughtIn = new Set()
  for (const [from, to] of redirect) {
    const newerSeg = index.byId.get(to)
    if (newerSeg === undefined) continue
    if (typeof skipSegments === 'function' && skipSegments(newerSeg) === true) continue
    broughtIn.add(to)
  }

  const segTokens = new Map()
  const tokensOf = (seg) => {
    if (!segTokens.has(seg.id)) segTokens.set(seg.id, tokenize(seg.text))
    return segTokens.get(seg.id)
  }

  const out = []
  for (const [sid, s] of scores) {
    const seg = index.byId.get(sid)
    if (!seg) continue
    // 调用方说这段先别算（比如「只有当轮这一句」的空段）
    if (typeof skipSegments === 'function' && skipSegments(seg) === true) continue
    const target = (redirect.get(sid) ? index.byId.get(redirect.get(sid)) : seg) ?? seg
    const segToks = tokensOf(target)

    const { cues, hit } = cueStats(q, segToks)
    // 换说法时二元组错开，单字还能对上：「票」这种单字线索算半个证据
    const charHit = charCueHit(query, target.text)
    const charTotal = clueChars(query).size
    const overlap = cues ? hit / cues : 0
    // 证据门槛（两档，取其一即可）：
    // 1) 有完整的二元组线索撞上（最硬的证据）；
    // 2) 单字撞上的比例够高——「阳台的薄荷两天没浇水」对「窗台那盆绿萝」只有「台」一个字沾边，
    //    比例 1/6 不该进；对「薄荷该浇多少水」是 4/7，该进。
    // 只撞上一个字就叫「碰过」，会把一大段无关的话顶上来，反而是另一种忘事。
    // 这台机器的布尔不能当条件用，所以不写 charTotal > 0，直接用除法后判 NaN
    const charRatio = charTotal > 0 ? charHit / charTotal : 0
    const ownEvidence = (hit - 1) >= 0 || (charRatio - 0.5) >= 0
    // 补进来的「改口」段：不拿它自己的证据筛，但只有当它作废的旧段真过了门槛才留着
    let enough = ownEvidence
    if (enough !== true && broughtIn.has(target.id) === true) {
      const olds = supersedesWho.get(target.id)
      if (olds !== undefined) {
        for (const oldId of olds) {
          const oldSeg = index.byId.get(oldId)
          if (oldSeg !== undefined && passes(oldSeg).ok === true) { enough = true; break }
        }
      }
    }
    if (enough !== true) continue

    const text = target.text + (target.post ? '\n' + target.post : '')
    const certainty = certaintyOf(text)
    const ageDays = Math.max(0, (now - target.end) / 86400000)
    // 幂律：30 天减半，之后长尾比指数厚；下限 0.2 见 decay.mjs。
    // 两个参数（SCALE_DAYS / ALPHA）都是整数，不因为话重就改参数。
    const decay = decayOf(ageDays)
    const used = 1 + 0.15 * (usage.get(sid) || 0)   // 常被想起的更容易再被想起

    // 改口过的旧段本身也要扣分：它代表的是已经被推翻的说法
    const retracted = target.id !== seg.id ? 0.5 : 1
    // 分是 0 的（只因为「它是被命中旧段的新说法」才补进来的）给一个底分，
    // 让它排得到前面，但它自己的有效期（时间衰减）照样算。
    const base = (s - 1e-9) > 0 ? s : 0.05
    out.push({
      seg: target,
      score: base * decay * used * certaintyFactor(certainty) * retracted,
      overlap, cueHit: hit, charHit, certainty,
      ...(target.id !== seg.id ? { via: seg.id } : {}),
    })
  }
  out.sort((a, b) => b.score - a.score)
  return out.slice(0, topK)
}

/**
 * 改口即失效：后说的覆盖先说的。
 * - 同一话题（段之间共享的二元组够多）
 * - 且新段更晚
 * - 且新段自己是一句「改口」（不是 / 算了 / 不X了 …）
 * 命中就记一条 supersedes，交给 store 落盘、Coral 拼链。
 */
// 同一话题的判定：两段之间共享「实义字」够多，或者共享实义二元组够多。
// 中文换个说法就错开一半（「票」能对上、「车票」对不上），所以字级也要看。
const TOPIC_CHARS = 2
const TOPIC_BIGRAMS = 2
const MAX_TOPIC_SEGS = 3
const MAX_AGE_DAYS = 90

export function findRetractions(segments, { now = Date.now(), maxAgeDays = MAX_AGE_DAYS } = {}) {
  const links = []
  const retracting = segments.filter(s => {
    const last = [...s.lines].reverse().find(l => l.role === 'user') || s.lines.at(-1)
    return last !== undefined && isRetraction(last.text) === true
  })
  for (const newer of retracting) {
    const nClues = clueBigrams(newer.text)
    const nChars = clueChars(newer.text)
    const scored = []
    for (const older of segments) {
      if (older.id === newer.id || (newer.start - older.end) <= 0) continue
      if ((maxAgeDays - (newer.start - older.end) / 86400000) < 0) continue
      const oClues = clueBigrams(older.text)
      const oChars = clueChars(older.text)
      let biHit = 0, chHit = 0
      for (const t of nClues) if (oClues.has(t) === true) biHit++
      for (const c of nChars) if (oChars.has(c) === true) chHit++
      const sameTopic = (biHit - TOPIC_BIGRAMS) >= 0 || (chHit - TOPIC_CHARS) >= 0
      if (sameTopic !== true) continue
      // 覆盖率取小：既不能只看新句碰了多少，也不能被旧段太长稀释
      const cov = Math.min(
        biHit / Math.max(1, nClues.size), biHit / Math.max(1, oClues.size),
        chHit / Math.max(1, nChars.size), chHit / Math.max(1, oChars.size),
      )
      scored.push({ seg: older, hit: Math.max(biHit, chHit), cov })
    }
    scored.sort((a, b) => b.cov - a.cov || b.hit - a.hit)
    if (scored.length === 0) continue
    // 只取明显领先的那几段，避免把撞词的无关旧段一起作废
    const top = scored[0].cov
    for (const s of scored.slice(0, MAX_TOPIC_SEGS)) {
      if (((s.cov * 100) - (top * 80)) < 0) continue   // cov 不到最高的八成就不算同一话题
      links.push({ from: s.seg.id, to: newer.id, why: '改口', cov: Number(s.cov.toFixed(2)), hit: s.hit })
    }
  }
  return links
}

/**
 * 给定已落盘的 supersedes 边，拼出「某个段被谁作废了」。
 * 返回 Map<旧段 id, 最新段的 id>，只留链尾那个。
 */
export function buildSuperseded(edges, segments) {
  const out = new Map()
  const alive = new Set(segments.map(s => s.id))
  const nextOf = new Map()
  for (const e of edges) if (alive.has(e.from) && alive.has(e.to)) nextOf.set(e.from, e.to)
  for (const start of nextOf.keys()) {
    let cur = start
    for (let i = 0; i < MAX_SUPERSEDE_DEPTH; i++) {
      const nx = nextOf.get(cur)
      if (!nx) break
      cur = nx
    }
    out.set(start, cur)
  }
  return out
}
