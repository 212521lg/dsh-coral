// 中文二元组 + 英文/数字词。中文 FTS5 默认切不开，所以索引自己建。
//
// 不用正则：这台运行时的正则引擎有几处会跳过匹配（`{2,}` 会吞掉行首的英文段，
// 多字子串的 indexOf 在某些长句里也找不到）。改成逐字扫描，结果稳定。
const CJK = /[\u4e00-\u9fff]/

const isCjk = (ch) => {
  const c = ch.charCodeAt(0)
  return c >= 0x4e00 && c <= 0x9fff
}
const isWord = (ch) => {
  const c = ch.charCodeAt(0)
  return (c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || ch === '_'
}

export function tokenize(text) {
  const out = []
  const s = String(text || '').toLowerCase()
  let word = ''
  let lastCjk = ''
  for (const ch of s) {
    if (isCjk(ch) === true) {
      if (word.length >= 2) out.push(word)
      word = ''
      if (lastCjk !== '') out.push(lastCjk + ch)
      lastCjk = ch
      continue
    }
    lastCjk = ''
    if (isWord(ch) === true) {
      word += ch
    } else if (word.length > 0) {
      if (word.length >= 2) out.push(word)
      word = ''
    }
  }
  if (word.length >= 2) out.push(word)
  // 整段没有空格分隔的中文单字段也保留一字（「票」这种短字要能查）
  if (out.length === 0) {
    for (const ch of s) if (isCjk(ch) === true) out.push(ch)
  }
  return out
}

export function hasCJK(s) {
  for (const ch of String(s || '')) if (isCjk(ch) === true) return true
  return false
}

export { isCjk }
