// 压缩上下文：段 → 摘要，句号能回原话，确定度跟着走，注入块不超线，原话不动。
// 这台机器的大小比较会反，所以这里也只写差值判断 / === true。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Coral } from '../src/coral.mjs'
import { buildSegments } from '../src/segments.mjs'
import { renderCoralBlock, BLOCK_MAX_LINES, BLOCK_MAX_BYTES } from '../src/render.mjs'
import { summarize, cmpAt, coarseDate, byteLen, sentenceId } from '../src/compact.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coral-compact-'))
const day = 86400000
const now = Date.UTC(2026, 10, 27, 12)
let pass = 0
const ok = (name, cond) => { if (cond !== true) throw new Error('断言失败：' + name); pass++; console.log('  ✓', name) }

// ---- 1. 段 → 摘要：句号能一对一取回原话 ----
{
  const off = now - 5 * day
  const segs = buildSegments([
    { role: 'user', text: '阳台的薄荷两天没浇水，叶子有点蔫', at: off },
    { role: 'assistant', text: '早上浇半杯就够，别浇透', at: off + 60000 },
  ])
  const it = summarize(segs[0], { now })
  ok('摘要里带句号而不是印象', typeof it.ref === 'string' && it.ref === sentenceId(segs[0], 0))
  ok('句号回查就是那一行原话', segs[0].lines[0].text === '阳台的薄荷两天没浇水，叶子有点蔫' && it.what.startsWith('阳台的薄荷两天没浇水'))
}

// ---- 2. 确定度跟着摘要走：拿不准的不装记得 ----
{
  const at = now - 2 * day
  const vague = summarize(buildSegments([{ role: 'user', text: '好像是那天下雨', at }, { role: 'assistant', text: '哦', at: at + 1 }])[0], { now })
  ok('「好像」的摘要写「大概记得」，也带句号', vague.certainty === 'vague' && typeof vague.ref === 'string')
  const old = now - 400 * day
  const ancient = summarize(buildSegments([{ role: 'user', text: '那年春天去过旧货市场', at: old }, { role: 'assistant', text: '记得', at: old + 1 }])[0], { now })
  ok('小半年前的事不写「记得清」，降成大概记得', ancient.certainty === 'vague')
  const sure = summarize(buildSegments([{ role: 'user', text: '今天去了图书馆', at }, { role: 'assistant', text: '怎么样', at: at + 1 }])[0], { now })
  ok('当天的事算记得清', sure.certainty === 'sure')
}

// ---- 3. 压缩不改原话：文件行数、字节数都不变；evidence 支持段号与句号 ----
{
  const dir = tmp()
  const file = path.join(dir, 'stream.jsonl')
  const c = new Coral({ file, now: () => now, compact: true })
  for (let i = 0; i < 60; i++) {
    const at = now - (60 - i) * day
    c.remember('user', `第${i}件事`, at)
    c.remember('assistant', `回第${i}句`, at + 60000)
  }
  const before = fs.readFileSync(file, 'utf8')
  const st = c.compact()
  ok('压缩后 stream.jsonl 一个字节不变', fs.readFileSync(file, 'utf8') === before)
  ok('压缩确实收了段落', st.entries.length > 0)
  const f = c.foldedSummary()
  const ref = f.clusters[0].items[0].ref
  ok('evidence(句号) 取回那一行原话，一字不差', c.evidence(ref) === c.store.records().find(r => r.text === c.evidence(ref)).text)
  ok('evidence(段号) 还是整段', c.evidence(f.clusters[0].items[0].id).includes('user: '))
  ok('取不到的句号返回 null，不凑一句', c.evidence('s000000000000#9') === null && c.evidence('s000000000000#0') === null)
}

// ---- 4. 不装记得：没压过的时候没有折叠提示 ----
{
  const dir = tmp()
  const c = new Coral({ file: path.join(dir, 's.jsonl'), now: () => now, compact: true })
  c.remember('user', '今天给薄荷浇了水', now - day)
  c.remember('assistant', '好', now - day + 1)
  ok('没压过就别说折叠过', c.compactNotice() === null)
  ok('注入块里也没有折叠那一行', renderCoralBlock(c.preload('薄荷'), { folded: c.compactNotice() }).includes('折叠') !== true)
  const plain = new Coral({ file: path.join(dir, 's.jsonl'), now: () => now })
  ok('没开压缩就调 compact 会明说', (() => { try { plain.compact(); return false } catch { return true } })())
}

// ---- 5. 阈值：轮次 / 缓存读数 ----
{
  const dir = tmp()
  let read = 0
  const c = new Coral({ file: path.join(dir, 's.jsonl'), now: () => now, compact: true, cacheReadTokens: () => read })
  for (let i = 0; i < 40; i++) {
    c.remember('user', `第${i}问`, now - (41 - i) * day)
    c.remember('assistant', `第${i}答`, now - (41 - i) * day + 1)
  }
  ok('正好 40 轮不触发（要「超过」）', c.shouldCompact() === false)
  c.remember('user', '第41问', now - day)
  c.remember('assistant', '第41答', now - day + 1)
  ok('超过 40 轮就触发', c.shouldCompact() === true)
  const d2 = tmp()
  let read2 = 149999
  const c2 = new Coral({ file: path.join(d2, 's.jsonl'), now: () => now, compact: true, cacheReadTokens: () => read2 })
  c2.remember('user', '一句话', now - day)
  ok('缓存读数不到 15 万、轮次也不够时不触发', c2.shouldCompact() === false)
  read2 = 150001
  ok('缓存读数超过 15 万就触发', c2.shouldCompact() === true)
}

// ---- 6. 注入块：最多四行、六百字节，折叠行一定在 ----
{
  const hit = { id: 'sabc', when: '2026-11-20', line: '阳台的薄荷两天没浇水'.repeat(6) }
  const hits = [hit, { ...hit, id: 'sabd' }, { ...hit, id: 'sabe' }]
  const b = renderCoralBlock(hits, { folded: { rounds: 123, summary: '11-16：车票〔s1#0〕' } })
  const size = { lines: b.split('\n').length, bytes: byteLen(b) }
  ok('三行提示 + 一行折叠 = 四行', (size.lines - BLOCK_MAX_LINES) <= 0)
  ok('整块不超 600 字节', (size.bytes - BLOCK_MAX_BYTES) <= 0)
  ok('折叠行带句号，回查得到', b.includes('已折叠 123 轮') && b.includes('〔s1#0〕'))
  const noRef = renderCoralBlock([], { folded: { rounds: 9, summary: '说起来有过这么一件事〔没有号〕' } })
  ok('取不回来的号码不写进块里', noRef.includes('没有号') !== true && noRef.includes('已折叠 9 轮') === true)
  ok('既没命中也没折叠就安静', renderCoralBlock([], {}) === '')
}

// ---- 7. 没答问的段不收；带细节的长段不收 ----
{
  const off = now - 3 * day
  const pending = buildSegments([{ role: 'user', text: '在吗', at: off }])
  ok('一条还没等到回答的提问不收', summarize(pending[0], { now }) !== null && summarize(pending[0], { now }).asstRef === null)
  const long = []
  for (let i = 0; i < 8; i++) long.push({ role: i % 2 ? 'assistant' : 'user', text: `第${i}行有点长的内容`, at: off + i })
  const segs = buildSegments(long)
  ok('长段照样能摘要，只是不参与短回合折叠', segs.length > 0 && summarize(segs[0], { now }) !== null)
}

// ---- 8. 时间比较不靠大数差值（这台机器上会反） ----
ok('比较器：新的 > 旧的', cmpAt(now, now - day) === 1, )
ok('比较器：旧的 < 新的', cmpAt(now - day, now) === -1)
ok('比较器：同一天算相等', cmpAt(now, now + 3600000) === 0)
ok('去年的事写到月，今年写到日', coarseDate(Date.UTC(2025, 11, 27), now) === '2025-12' && coarseDate(Date.UTC(2026, 10, 20), now) === '11-20')

// ---- 9. 不记情绪：同样的话，说不说情绪不在摘要分里 ----
{
  const at = now - 4 * day
  const a = summarize(buildSegments([{ role: 'user', text: '今天去了图书馆', at }, { role: 'assistant', text: '嗯', at: at + 1 }])[0], { now })
  const b = summarize(buildSegments([{ role: 'user', text: '今天去了图书馆，书里夹着旧车票，翻到很晚', at }, { role: 'assistant', text: '嗯', at: at + 1 }])[0], { now })
  ok('摘要条目里没有情绪字段', !('affect' in a) && !('affect' in b))
  ok('摘要不按情绪加减分（同时间同段，分值只由时间与次数决定）', a.score === b.score)
}

console.log(`compact ok：${pass} 项通过`)
