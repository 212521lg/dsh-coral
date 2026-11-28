// 倒排索引：token → 段 id。它可随时重建，不存记忆本身。
// 顺手记下每段的「出现次数 / 唯一 token 数」，BM25 的词频才用得上。
import { tokenize } from './tokenize.mjs'

const CJK = /[\u4e00-\u9fff]/

/** 单字倒排（中文用）：换说法时「票」「伞」这些字还能碰上。 */
function buildCharPostings(segments) {
  const postings = new Map()
  for (const seg of segments) {
    const seen = new Set()
    for (const ch of seg.text) {
      if (CJK.test(ch) !== true || seen.has(ch) === true) continue
      seen.add(ch)
      if (!postings.has(ch)) postings.set(ch, new Set())
      postings.get(ch).add(seg.id)
    }
  }
  return postings
}

export function buildIndex(segments) {
  const postings = new Map()
  const lens = new Map()
  const tfs = new Map()
  let total = 0
  for (const seg of segments) {
    const toks = tokenize(seg.text)
    const tf = new Map()
    for (const t of toks) tf.set(t, (tf.get(t) || 0) + 1)
    lens.set(seg.id, toks.length)
    tfs.set(seg.id, tf)
    total += toks.length
    for (const t of tf.keys()) {
      if (!postings.has(t)) postings.set(t, new Set())
      postings.get(t).add(seg.id)
    }
  }
  const n = segments.length
  return {
    postings, lens, tfs,
    charPostings: buildCharPostings(segments),
    avgLen: n ? total / n : 1,
    count: n,
    // id 不一定是 0..n-1（按内容哈希），所以段 id → 段 要单独一张表
    byId: new Map(segments.map(s => [s.id, s])),
  }
}
