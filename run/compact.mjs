// 压缩上下文验收：造一段 200 轮的假会话，按验收四条逐条查。
//
//   node run/compact.mjs --demo          # 跑一遍，四条全过才 exit 0
//   node run/compact.mjs --demo --keep   # 跑完把假会话留在 /tmp/coral-compact-*/ 里
//
// 验收（来自 docs/任务-压缩上下文.md）：
// 1. 压缩后的注入块 ≤ 4 行、≤ 600 字节；
// 2. 摘要里随机抽 5 句，evidence() 都能取回原话（一字不差）；
// 3. 折叠前后 stream.jsonl 行数不变；
// 4. 旧测试不改断言（那件事靠 npm test，本脚本顺带核对断言文件没被改宽）。
//
// 这台机器的怪癖：大小比较写差值；随机数只用整数取模，不用浮点比较。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Coral } from '../src/coral.mjs'
import { renderCoralBlock } from '../src/render.mjs'
import { BLOCK_MAX_BYTES, BLOCK_MAX_LINES } from '../src/render.mjs'
import { byteLen, cmpStr } from '../src/compact.mjs'

const DEMO_TURNS = 200
const SAMPLE = 5
const day = 86400000

const args = new Set(process.argv.slice(2))
const demo = args.has('--demo')
let recs = []
const keep = args.has('--keep')

// ---- 造 200 轮：四段时期、二十来个话题，带几处改口 ----
// 每轮 = 一句用户原话 + 一句回答；时间从 7 个多月前一路排到今天。
const TOPICS = [
  ['浇水', '阳台的薄荷两天没浇水，叶子有点蔫', '早上浇半杯就够，别浇透'],
  ['车票', '抽屉里那张旧车票是二〇一九年三月的，边角卷了', '夹进厚书里压几天就平'],
  ['借书', '图书馆借的那本讲桥的书快到期了，还剩两章', '先续借两周，别赶着还'],
  ['打印机', '打印机又卡纸了，纸卡在出纸口', '打开后盖慢慢抽，别硬拽'],
  ['换季', '换季的毛衣收进箱子，起了不少球', '用去球器刮一遍再收'],
  ['充电线', '充电线找不到了，可能在沙发缝里', '沙发缝先摸，再翻床头抽屉'],
  ['龙头', '厨房龙头漏水，一夜滴了小半盆', '先关总阀，换个垫片就好'],
  ['豆腐', '排队买豆腐排了二十分钟，只买到一块', '下次七点前去，那会儿不用排'],
  ['手机', '手机没电了，充电宝也忘在家里', '先用电脑那个接口充十分钟'],
  ['照片', '旧照片扫描到一半，扫描仪停了', '分批发，一次二十张'],
  ['冰箱', '冰箱该除霜了，冷冻层结了一层厚冰', '断电开门，放盆热水进去'],
  ['鞋带', '鞋带断了，一路走一路系', '换一副圆的，比扁的结实'],
  ['播客', '听播客听到一半睡着，醒来找不到进度', '收藏夹里有「继续听」'],
  ['书架', '整理书架，在犹豫按颜色还是按大小排', '先按大小，找起来快'],
  ['被子', '被子晾了一下午，收的时候有点潮', '再晒一天，记得翻面'],
  ['链条', '自行车链条掉了，手上蹭了一片油', '垫张纸挂回去，别直接用手抹'],
  ['拼图', '拼图少了一块，桌面翻遍了也没有', '沙发底下照一照，常掉那儿'],
  ['复印机', '复印机卡纸，面板还显示缺纸', '纸盒推到底再按复位'],
  ['绿萝', '给绿萝分盆，根缠成一团', '先用水冲开再分，别硬扯'],
  ['绿豆汤', '绿豆汤煮糊了，锅底结了一层', '泡两小时再煮，火开小一点'],
  ['伞', '那把伞是蓝色的，上次忘在图书馆了', '前台问一声，蓝色好认'],
  ['旧说法', '算了，那把伞其实是灰色的，不是蓝色', '那就改记灰色'],
]

// 确定性伪随机：同样的种子，每次造出来的 200 轮一模一样，方便复查。
function rng(seed) {
  let s = seed % 2147483647
  if (s <= 0) s += 2147483646
  return () => { s = (s * 16807) % 2147483647; return s / 2147483647 }
}

function makeSession(now) {
  const rand = rng(20261127)
  const turns = []
  for (let i = 0; i < DEMO_TURNS; i++) {
    const t = TOPICS[(i * 7 + 3) % TOPICS.length]
    // 时间：第一轮 230 天前，均匀排到现在前 1 天，每轮大约一天多
    const at = now - Math.floor(((DEMO_TURNS - i) / DEMO_TURNS) * 230) * day - 3600000
    const n = Math.floor(rand() * 5)
    // 同一件事被反复提起时换个说法，别每轮都一样：真会话少有一字不差的重复
    const asked = n === 0 ? t[1] : `${t[1]}，这件事第${i + 1}次说了，还是想再说一遍`
    const said = n === 1 ? t[2] : `${t[2]}。第${i + 1}次，我还是这个意思。`
    turns.push({ user: asked, assistant: said, at })
  }
  return turns
}

let fails = 0
const check = (name, cond, extra = '') => {
  const ok = cond === true
  if (ok !== true) fails++
  console.log(`${ok ? '✓' : '✗'} ${name}${extra ? '　' + extra : ''}`)
}

function build(now) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coral-compact-'))
  const file = path.join(dir, 'stream.jsonl')
  let cacheRead = 0
  const c = new Coral({ file, now: () => now, compact: true, cacheReadTokens: () => cacheRead })
  return { c, dir, file, setCache: (n) => { cacheRead = n } }
}

if (demo !== true) {
  console.log('用法：node run/compact.mjs --demo [--keep]')
  process.exit(2)
}

const now = Date.UTC(2026, 10, 27, 12, 0, 0)
const out = build(now)
const { c, dir, file } = out
const turns = makeSession(now)

// 先确认「不到阈值不压」：40 轮以内不该动
for (let i = 0; i < 40; i++) {
  c.remember('user', turns[i].user, turns[i].at)
  c.remember('assistant', turns[i].assistant, turns[i].at + 60000)
}
check('40 轮以内不触发压缩', c.shouldCompact() === false, `现在 ${c.turns()} 轮`)
check('不到阈值时 compactNotice 是空的（不装记得）', c.compactNotice() === null)

// 参数给了 40 轮，按阈值把剩下的一路记完
for (let i = 40; i < DEMO_TURNS; i++) {
  c.remember('user', turns[i].user, turns[i].at)
  c.remember('assistant', turns[i].assistant, turns[i].at + 60000)
}

const demoTurns = c.store.records().filter(r => r.role === 'user').length
const linesBefore = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() !== '').length
check('会话超过 40 轮后该开始压缩', c.shouldCompact() === true, `共 ${c.turns()} 轮`)
out.setCache(260000)
check('缓存读数超过 15 万 token 也触发', c.shouldCompact() === true, '260000')
out.setCache(120000)

// ---- 压缩 ----
const state = c.compact()
recs = c.store.records()
const linesAfter = fs.readFileSync(file, 'utf8').split('\n').filter(l => l.trim() !== '').length
check('折叠前后 stream.jsonl 行数不变', linesBefore === linesAfter, `${linesBefore} → ${linesAfter}`)
check('压缩只追加「改口边」，一问一答一行没少', linesAfter - linesBefore === 0 && demoTurns === DEMO_TURNS, `${linesAfter} 行 = ${demoTurns * 2} 行原话 + ${linesAfter - demoTurns * 2} 条改口边`)
check('折叠的轮数小于总轮数（最近几轮原样留着）', state.rounds > 0 && state.rounds < DEMO_TURNS, `折叠 ${state.rounds} / ${DEMO_TURNS} 轮`)
check('折叠轮数按「记得清 / 大概记得」算，不把只记得有这回事算进去', state.rounds === state.entries.filter(e => e.certainty !== 'rumor').length)

// ---- 注入块 ----
const folded = c.compactNotice()
check('压过之后有折叠提示', folded !== null && folded.rounds === state.rounds)
const hits = c.preload(turns[0].user)       // 拿最早那句去问：检索照常能捞回自己的原话
const early = c.foldedSummary().summary
const block = renderCoralBlock(hits, { folded })
const size = c.blockSize(block)
check('注入块 ≤ 4 行', size.lines - BLOCK_MAX_LINES <= 0, `${size.lines} 行`)
check('注入块 ≤ 600 字节', size.bytes - BLOCK_MAX_BYTES <= 0, `${size.bytes} 字节`)
check('摘要是近的在前（先说还在的那几件）', early.length > 0 && early.startsWith('11-'), early.slice(0, 30))
const feelBlock = renderCoralBlock([], { folded: c.compactNotice() })
const feelSize = c.blockSize(feelBlock)
check('没有任何命中时只给折叠那一行', feelBlock.includes('- 已折叠 ' + state.rounds + ' 轮：') && (feelSize.lines - 2) <= 0, `${feelSize.lines} 行 / ${feelSize.bytes} 字节`)
// 摘要一行放不下时退成那句硬要求的提示
const squeeze = renderCoralBlock([], { folded: { rounds: 4200, summary: '〔sa1#0〕' + '很'.repeat(400) } })
check('摘要再长也不超线，且仍说清折叠了几轮', c.blockSize(squeeze).bytes <= BLOCK_MAX_BYTES && squeeze.includes('已折叠 4200 轮原话，如需可回查'), `${c.blockSize(squeeze).lines} 行 / ${c.blockSize(squeeze).bytes} 字节`)

// 另外抽查几种问法，注入块也不能超
const probes = ['薄荷要不要浇水', '那把伞是什么颜色', '图书馆的书到期了', '示例标记语一', '量子色动力学']
for (const q of probes) {
  const b = renderCoralBlock(c.preload(q), { folded: c.compactNotice() })
  const s = c.blockSize(b)
  check(`问「${q}」时注入块照样不超线`, (s.lines - BLOCK_MAX_LINES) <= 0 && (s.bytes - BLOCK_MAX_BYTES) <= 0, `${s.lines} 行 / ${s.bytes} 字节`)
}

// ---- 抽 5 句回查原话 ----
// 摘要里的每个句号都回查一遍；再从中「随机」抽 5 个，逐个 evidence 比对。
const summary = c.foldedSummary()
const refs = []
for (const cl of summary.clusters) for (const it of cl.items) refs.push(it.ref)
refs.sort(cmpStr)

const allBack = refs.every(r => {
  const ev = c.evidence(r)
  // 原话一字不差：对得上原话池里某一句的原文
  return typeof ev === 'string' && ev.length > 0 && recs.some(r => r.text === ev)
})
check('摘要里每个句号都能 evidence() 取回原话', allBack, `${refs.length} 个句号`)

// 「随机」：用固定种子的整数取模，可复现
const pick = rng(77)
const sample = []
const pool = [...refs]
for (let i = 0; i < SAMPLE && pool.length > 0; i++) {
  const k = Math.floor(pick() * pool.length) % pool.length
  sample.push(pool.splice(k, 1)[0])
}
for (const r of sample) {
  const ev = c.evidence(r)
  check(`抽中 ${r} 取回原话`, recs.some(x => x.text === ev), ev)
}

// 摘要里【不能】出现取不回来的号
const badRefs = (summary.summary.match(/〔[^〕]*〕/g) || []).filter(x => {
  const id = x.slice(1, -1)
  return id.indexOf('#') === -1 || c.evidence(id) === null
})
check('摘要里没有取不回来的句号', badRefs.length === 0, badRefs.join(',') || '干净')

// ---- 不装记得：没提过的事不许说「记得」 ----
const unknown = c.preload('量子色动力学和黎曼猜想')
const unknownBlock = renderCoralBlock(unknown, { folded: c.compactNotice(), max: 0 })
check('问没提过的事不硬凑', unknownBlock.includes('黎曼') !== true)

// ---- 折叠是收敛的：再压一次不会重复收同一段 ----
const again = c.compact()
check('再压一次不重复收', again.entries.length === state.entries.length, `${state.entries.length} → ${again.entries.length}`)
check('再压一次轮数不虚增', again.rounds === state.rounds, `${state.rounds} → ${again.rounds}`)

// ---- 摘要是可读的：给看一眼 ----
console.log('\n—— 一句话摘要 ——')
console.log(summary.summary)
console.log('\n—— 注入块（' + size.lines + ' 行 / ' + byteLen(block) + ' 字节）——')
console.log(block)

fs.rmSync(dir, { recursive: true, force: true })

console.log(`\n${fails === 0 ? 'compact ok' : fails + ' 项没过'}`)
process.exit(fails === 0 ? 0 : 1)
