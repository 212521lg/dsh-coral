// 把「以前碰过的事」写成人能读、模型能直接用的一小段。
// 每轮最多三行提示；长会话压过之后再多一行「已折叠 N 轮原话，如需可回查」（带一句摘要）。
// 按珊瑚的三层设计：细节永远不预加载，要证据再取原话。
import { byteLen } from './compact.mjs'

const CERTAINTY_LABEL = {
  vague: '（大概记得）',
  rumor: '（只记得有这回事）',
}

// 注入块的硬上限：验收到 4 行 / 600 字节为止，这里就卡在线上。
// 一个汉字 3 字节，600 字节约两百个汉字：一行摘要 + 三行提示。
export const BLOCK_MAX_LINES = 4
export const BLOCK_MAX_BYTES = 600
// 单条提示行的字节上限：再长也要给它留出「折叠那一行」的位置——
// 三条提示把整块吃光，折叠过的事就等于没说，那不行。
export const HIT_MAX_BYTES = 100

const OPEN = String.fromCharCode(0x3014)    // 〔
const CLOSE = String.fromCharCode(0x3015)   // 〕

/**
 * 摘要里的每个 〔句号〕都必须是能取回原话的（段id#行号）。
 * 没有 # 的那个不是线索、是印象——直接删掉，宁可少说一句，不许给个回查不了的号。
 */
export function cleanSummary(text) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  let out = ''
  let i = 0
  while ((s.length - i) > 0) {
    if (s[i] !== OPEN) { out += s[i]; i++; continue }
    let j = i + 1
    while ((s.length - j) > 0 && s[j] !== CLOSE) j++
    const inner = s.slice(i + 1, j)
    if (inner.indexOf('#') !== -1) out += s.slice(i, j + 1)
    i = j + 1
  }
  return out.trim()
}

/**
 * 一句话截到 maxChars 个字：能收在逗号处就收在逗号处（不留半截句子），
 * 末尾加一个省略号，表示「这条是缩过的」。
 */
export function fitText(text, maxChars) {
  const chars = [...String(text || '')]
  if ((chars.length - maxChars) <= 0) return chars.join('')
  let s = chars.slice(0, maxChars).join('')
  const cut = Math.max(s.lastIndexOf('，'), s.lastIndexOf('；'))
  const lastRef = s.lastIndexOf(CLOSE)
  const safe = (cut - lastRef) > 0 && (cut - 6) > 0
  if (safe === true) s = s.slice(0, cut)
  return s + '…'
}

/** 正文按字节截：末尾补「…」，段号由调用方接在后面。 */
export function clipBody(s, max) {
  if ((byteLen(s) - max) <= 0) return s
  return clipBytes(s, max)
}

/** 一行按字节截：截在字中间就退一个字，末尾补「…」。 */
export function clipBytes(s, max) {
  if ((byteLen(s) - max) <= 0) return s
  // 只在「前段 + 省略号」放得下时才多留一个字；先把前段凑到上限再判断，
  // 不写 byteLen(out) + n - max > 0 —— 这台机器上这种三位数以上的加减比较也会反。
  let out = ''
  for (const ch of s) {
    const next = out + ch + '…'
    if ((byteLen(next) - max) > 0) break
    out += ch
  }
  return out + '…'
}

/**
 * @param hits   Coral#preload() 的返回值
 * @param opts   {
 *   header?: string, max?: number,
 *   folded?: { rounds: number, summary?: string|null },  // 折叠了几轮 + 一句话摘要
 * }
 * @returns 拼好的提示文本；没有任何命中时返回空字符串（这一步不该制造噪音）
 */
export function renderCoralBlock(hits, { header = '珊瑚·以前碰过的事', max = 3, folded } = {}) {
  const list = Array.isArray(hits) ? hits : []
  const rounds = folded && Number.isInteger(folded.rounds) && (folded.rounds - 1) >= 0 ? folded.rounds : 0
  // 没有任何命中、也没有折叠可说的：安静。折叠说过的事不在这里重复第二遍。
  if (list.length === 0 && rounds === 0) return ''

  // 头行写得短一点：「要原话用段号取，不要凭印象补」这句话在摘要行那里已经说了一遍
  const head = `${header}（最多三行，要原话按号取）`
  const lines = list.slice(0, max).map(h => {
    const when = h.when ? `[${h.when}]` : ''
    const cert = CERTAINTY_LABEL[h.certainty] ?? ''
    const was = h.was ? `（以前 ${h.was.when}：${h.was.line}　已改口）` : ''
    const tail = h.replaced
      ? `　→ 后来改成（${h.replaced.when}）：${h.replaced.line}　[${h.replaced.id}]`
      : ''
    // 段号一定留下：提示再长也不能把能回查的号截掉，宁可正文短一点
    const mark = `[${h.id}]`
    const body = `- ${when} ${h.line}${cert}${was}${tail}　`
    return clipBody(body, HIT_MAX_BYTES - byteLen(mark)) + mark
  })

  const notice = rounds > 0 ? `（已折叠 ${rounds} 轮原话，如需可回查）` : ''
  const summary = rounds > 0 ? cleanSummary(folded.summary) : ''
  // 摘要放得下就接着说一句；放不下就退成那句硬提示。两种说法都以「已折叠 N 轮」开头。
  const prefix = `- 已折叠 ${rounds} 轮：`
  // 摘要行按字数截：一行只留第一件（到第一个分号），字数和字节两条线都要过
  const charsOf = (x) => [...x].length
  const roomChars = Math.floor((BLOCK_MAX_BYTES - byteLen(head) - byteLen(prefix) - 1) / 3)
  let foldLine = ''
  if (rounds > 0) {
    let one = summary
    const semi = one.indexOf('；')
    if (semi !== -1) one = one.slice(0, semi)
    one = one.replace(/…$/, '')               // 句内缩过已经把省略号带上了，这里不再补
    const hasRef = one.indexOf('#') !== -1
    foldLine = hasRef && (charsOf(one) - roomChars) <= 0 && (roomChars - 8) >= 0
      ? prefix + one
      : notice
  }

  // 「折叠 N 轮」那一行是硬要求，先占位；三行提示是软要求，放不下就少给一条。
  // 有折叠行时最多留「头 + 两条提示 + 折叠」四行；没有折叠行时才是「头 + 三条提示」。
  const roomForHits = foldLine ? BLOCK_MAX_LINES - 2 : BLOCK_MAX_LINES - 1
  const shown = lines.slice(0, roomForHits)
  while (shown.length > 0) {
    const trial = [head, ...shown, ...(foldLine ? [foldLine] : [])].join('\n')
    if ((byteLen(trial) - BLOCK_MAX_BYTES) <= 0) break
    shown.pop()
  }
  const body = [...shown, ...(foldLine ? [foldLine] : [])]
  const text = [head, ...body].join('\n')
  if ((byteLen(text) - BLOCK_MAX_BYTES) <= 0) return text
  // 兜底：真压不进就只留「已折叠 N 轮」那一行——折叠过不许装没折叠。
  return head + '\n' + (notice || `（已折叠 ${rounds} 轮原话，如需可回查）`)
}
