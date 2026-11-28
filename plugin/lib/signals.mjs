import { tokenize } from './tokenize.mjs'

// 虚词：不单独当线索字，也不让以它开头的二元组当线索词
export const FUNCTION_CHARS = '的了呢吗吧啊呀哦嗯是在和与及就都也还很太又才'

// 刻意没有「情绪权重」：按词给疼、难过、委屈加重，等于让受过的事永远赖着不走，
// 那是枷锁。记忆的轻重只由时间和被想起的次数决定。

// 只在整句就是这个固定标记语时才用，不做额外处理
const MARK_PHRASES = ['示例标记语一', '示例标记语二', '标记语？', '标记语。']

// 出现这些词或句式就等于在改口：同一话题上新的说法优先，旧的不再顶上。
// 用整词列表 + 按字比对，不用多字正则：多字交替在长句中途匹配容易漏。
const RETRACT_WORDS = [
  '不是', '不再', '别', '取消', '算了', '忘记', '忘了', '撤回', '更正',
  '改了', '变了', '不对了', '取消了', '作废', '不算了', '不吃了', '不去了',
]
// 「不 + 一个字 + 了」：不去了 / 不吃了 / 不听了 / 不喝了……
// 这是句式不是词表，所有字列不全，所以另外按位置判断。

// 三档确定度。只给三个值，不做没必要的精细。
const CERTAINTY = {
  sure:  { factor: 1.0 },   // 记得清
  vague: { factor: 0.6 },   // 大概记得
  rumor: { factor: 0.35 },  // 只记得有这回事
}
const VAGUE_WORDS = ['也许', '可能', '好像', '大概', '记不清', '不确定', '似乎', '应该是吧', '不记得']
const RUMOR_WORDS = ['听说', '据说', '别人说', '传闻']


/** 确定度：三档，只给 0.35 / 0.6 / 1.0 三个值。 */
export function certaintyFactor(certainty) {
  return CERTAINTY[certainty]?.factor ?? 1
}

export function certaintyOf(text) {
  const s = String(text || '')
  if (has(s, VAGUE_WORDS)) return 'vague'
  if (has(s, RUMOR_WORDS)) return 'rumor'
  return 'sure'
}

/** 字符级子串查找：不依赖运行时的多字匹配，长句里也照常找到。 */
function findSub(s, w) {
  const n = w.length, m = s.length
  if (!n || (m - n) < 0) return -1            // 差值比较，不用 n > m
  for (let i = 0; ; i++) {
    if ((i + n) - m > 0) break                // 差值比较，不用 i + n <= m
    let j = 0
    while ((n - j) > 0 && s.charCodeAt(i + j) === w.charCodeAt(j)) j++
    if (j === n) return i
  }
  return -1
}

// 注意：这台机器的大小比较在有些数值上会给出错结果（600000 > 1800000 也算真），
// 所以「谁更大」一律写成 (a - b) >= 0 / < 0 这种整数差的形式，
// 布尔也不拿去做大小比较。
const contains = (s, w) => findSub(s, w) !== -1
const has = (s, words) => words.some(w => contains(s, w))

export function isRetraction(text) {
  const s = String(text || '').trim()
  if (isMarkPhrase(s) === true) return false    // 固定标记语不是改口
  if (has(s, RETRACT_WORDS) === true) return true
  // 句式「不……了」。不用「不 X 了」三字窗口那套字下标比较
  // （在这台机器上实测不可靠），改成整句包含判断：
  // 句首那一段里出现「不」，且整句以「了」收尾。
  const HEAD = '不', TAIL = '了'
  for (const clause of s.split(/[，。,.!？?；;、\s]+/)) {
    const c = clause.trim()
    if (c.length === 0) continue
    const head = c.slice(0, Math.max(1, Math.floor(c.length / 2)))
    if (contains(head, HEAD) === true && c.endsWith(TAIL) === true) return true
  }
  return false
}

export function isMarkPhrase(text) {
  const s = String(text || '').trim()
  return MARK_PHRASES.includes(s)
}


/**
 * 单字级证据：查询里的实义字有几个真在这段出现过。
 * 中文换个说法时二元组基本全错开（「车票」→「票」），最后能对上的就是字。
 */
export function charCueHit(queryText, segText) {
  const segChars = clueChars(segText)
  let n = 0
  for (const ch of clueChars(queryText)) {
    if (segChars.has(ch) === true) n++
  }
  return n
}

/** 查询 token 里真在这段出现过的个数（去重后）。 */
export function tokenHits(queryTokens, segTokens) {
  const q = new Set(queryTokens)
  if (!q.size) return 0
  const s = new Set(segTokens)
  let hit = 0
  for (const t of q) if (s.has(t) === true) hit++
  return hit
}

// 查询里换一种说法就错位的虚词二元组：就是 / 是他 / 不是 / 是的 这种跨词拼接。
// 算贴合度时只算「线索词」：真在这段里出现过的，加上整段都没出现、但第一个字真出现的。
// 虚词：不单独当线索字，也不让以它开头的二元组当线索词

/** 一个中文二元组 t 是不是线索词：它在整段里出现过，或者它的头字在整段里出现过。 */
export function isCueText(t, segSet) {
  if (segSet.has(t) === true) return true
  return FUNCTION_CHARS.includes(t[0]) !== true && segSet.has(t[0]) === true
}

function isCue(tokens, segSet, t) {
  if (segSet.has(t) === true) return true
  return FUNCTION_CHARS.includes(t[0]) !== true && segSet.has(t[0]) === true
}

/** 一条文本里跟查询贴得上的线索词个数（检索引擎和改口判定共用）。 */
export function textCueHit(queryTokens, text) {
  const segSet = new Set(tokenize(text))
  let n = 0
  for (const t of new Set(queryTokens)) if (isCueText(t, segSet) === true) n++
  return n
}

/** 线索词总数 / 段里能看出线索的个数。 */
export function cueStats(queryTokens, segTokens) {
  const q = new Set(queryTokens)
  const s = new Set(segTokens)
  let cues = 0, hit = 0
  for (const t of q) {
    if (isCue(q, s, t) !== true) continue
    cues++
    if (s.has(t) === true) hit++
  }
  return { cues, hit }
}

// 小句切分：逗号句号换行这些不参与二元组拼接，免得「算那」这种跨标点词当线索
const BREAK = /[\s，。！？、；：,.!?;:“”"'（）()【】\[\]]/

/** 小句里切出来的实义二元组（逐字扫描，不依赖正则的 matchAll）。 */
export function clueBigrams(text) {
  const out = new Set()
  for (const clause of String(text || '').split(BREAK)) {
    let prev = ''
    for (const ch of clause) {
      const cjk = ch.charCodeAt(0) >= 0x4e00 && ch.charCodeAt(0) <= 0x9fff
      if (cjk !== true) { prev = ''; continue }
      if (prev !== '') {
        const bi = prev + ch
        if (FUNCTION_CHARS.includes(bi[0]) !== true) out.add(bi)
      }
      prev = ch
    }
  }
  return out
}

/** 实义单字（去掉虚词和标点）。 */
export function clueChars(text) {
  const out = new Set()
  for (const ch of String(text || '')) {
    if (/^[\u4e00-\u9fff]$/.test(ch) === true && FUNCTION_CHARS.includes(ch) !== true) out.add(ch)
  }
  return out
}

/**
 * 改口和检索共用的「同一话题」判定：
 * 段之间共享的实义二元组件数。
 */
export function sharedBigrams(textA, textB) {
  const a = clueBigrams(textA)
  const b = clueBigrams(textB)
  let n = 0
  for (const t of a) if (b.has(t) === true) n++
  return n
}

/** 段之间共享的实义单字个数（换说法时靠它）。 */
export function sharedChars(textA, textB) {
  const a = clueChars(textA)
  const b = clueChars(textB)
  let n = 0
  for (const c of a) if (b.has(c) === true) n++
  return n
}

/** 证据贴合度：命中数 / 线索词数。 */
export function tokenOverlap(queryTokens, segTokens) {
  const { cues, hit } = cueStats(queryTokens, segTokens)
  return cues ? hit / cues : 0
}
