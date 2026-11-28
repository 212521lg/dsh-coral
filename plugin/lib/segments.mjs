// L0 原话 → 段：按话题间隔切。切段只影响检索粒度，不改原话。
import { createHash } from 'node:crypto'

const GAP_MS = 1000 * 60 * 30        // 半小时没说话就断开
// 会话/回合边界也断开：开场那句「吃了吗」不该和几小时前的话题焊在一段里。
const MAX_SEG_LINES = 12             // 一段最多 12 行原话，再长就切，检索粒度才不会糊
// 一条用户原话还没等到回答时，它会单独成一段。
// 这样「当轮这句」永远不混进历史段里，检索时也不至于复读自己。
const PENDING_USER = 'user'
const REPLY = 'assistant'
const MAX_SEG_CHARS = 2400           // 单段最多约 2400 字，再长就硬切

// 段 id 跟内容走而不是跟位置走：新原话追加进来时，旧段的 id 不变，
// 用进废退的计数和证据都还能对得上。
export function segId(seg) {
  const first = seg.lines[0]
  const raw = `${first.at}|${first.role}|${first.text}`
  return 's' + createHash('sha1').update(raw).digest('hex').slice(0, 12)
}

export function buildSegments(records) {
  const segs = []
  let cur = null
  const push = () => { if (cur && cur.lines.length) segs.push(cur) }

  for (const r of records) {
    const text = String(r.text || '')
    if (!text) continue
    if (!cur) cur = { start: r.at, end: r.at, lines: [], chars: 0 }
    const gap = r.at - cur.end
    const tooLong = ((cur.chars + text.length) - MAX_SEG_CHARS) > 0   // 差值比较，不用 >
    // 这台运行时的大于号对某些数值返回错结果，改用「差值比较」判断
    const boundary = r.breakHere === true && cur.lines.length > 0
    // 每一轮的开场白单独成段：上一段已经有「提问 + 回答」的完整回合，
    // 这一条又来了新的用户原话，就另起一段。
    // 这样当轮这句永远不会混进翻旧账的段里，检索时也不会复读自己。
    const hasReply = cur.lines.some(l => l.role === REPLY)
    const freshQuestion = r.role === PENDING_USER && hasReply === true
    const tooManyLines = (cur.lines.length - MAX_SEG_LINES) >= 0
    if ((GAP_MS - gap) < 0 || tooLong || boundary || tooManyLines || freshQuestion) {
      push(); cur = { start: r.at, end: r.at, lines: [], chars: 0 }
    }
    cur.lines.push({ role: r.role, text, at: r.at })
    cur.end = r.at
    cur.chars += text.length
  }
  push()

  const byId = new Map()
  return segs.map(s => {
    // 正文按行截断：一行原话就是完整的原话，证据区要能「一行不差」地给出来。
    const seg = { id: segId(s), ...s, text: s.lines.map(l => `${l.role}: ${l.text}`).join('\n') }
    // 极小概率：两条原话的起行完全相同。撞了就把后一段挪一格，绝不共用 id。
    if (byId.has(seg.id)) {
      let n = 2
      while (byId.has(seg.id + '-' + n)) n++
      seg.id = seg.id + '-' + n
    }
    byId.set(seg.id, seg)
    return seg
  })
}
