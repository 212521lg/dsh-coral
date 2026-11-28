// 行为测试：改口 / 确定度 / 不记情绪 / 段 id 稳定 / 导入对齐 / 提示渲染
// 注意：这台机器的运行时里布尔参与大小比较会反着来，测试里同样只写 === true / !== true。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { Coral } from '../src/coral.mjs'
import { renderCoralBlock } from '../src/render.mjs'
import { isRetraction, certaintyOf } from '../src/signals.mjs'
import { retrieve } from '../src/retrieve.mjs'

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'coral-'))
const day = 86400000
let pass = 0
const ok = (name, cond) => { if (cond !== true) throw new Error('断言失败：' + name); pass++; console.log('  ✓', name) }
const isTrue = (v) => v === true
const isFalse = (v) => v === false

// ---- 1. 段 id 跟内容走：新原话追加进来，旧段 id 不变 ----
{
  const dir = tmp(); const now = Date.now()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '阳台的薄荷两天没浇水', now - 3 * day)
  const id1 = c.segments[0].id
  const ev1 = c.evidence(id1)
  c.remember('user', '今天天气不错', now - 1 * day)
  ok('追加新原话后旧段 id 不变', c.segments[0].id === id1)
  ok('证据按 id 取回原话，一字不差', c.evidence(id1) === ev1 && ev1.includes('阳台'))
  ok('原话文件只增不改', fs.readFileSync(c.store.file, 'utf8').trim().split('\n').length === 2)
}

// ---- 2. 不记情绪：同样的话，说得再急也不因此变重 ----
{
  const dir = tmp(); const now = Date.now()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '薄荷的叶子没蔫', now - 5 * day)
  c.remember('user', '今天有点着急，也有点难过', now - 5 * day)
  const hits = retrieve('叶子', { segments: c.segments, index: c.index, now })
  ok('检索结果里没有情绪分', hits.every(h => !('affect' in h)))
  const unrelated = retrieve('量子色动力学', { segments: c.segments, index: c.index, now })
  ok('问不着边的话，情绪词再多也捞不出来', unrelated.length === 0)
}

// ---- 3. 确定度三档 ----
ok('「好像」算大概记得', certaintyOf('好像是那样') === 'vague')
ok('「听说」算只记得有这回事', certaintyOf('听说他要走了') === 'rumor')
ok('普通话算记得清', certaintyOf('今天浇了水') === 'sure')

// ---- 4. 改口句式 ----
ok('「算了」是改口', isRetraction('算了吧'))
ok('「不X了」是改口', isRetraction('我不听这个故事了'))
ok('标记语不是改口', isRetraction('示例标记语一') === false)
ok('普通陈述不是改口', isRetraction('今天去了图书馆') === false)

// ---- 5. 改口即失效：新说法顶掉旧说法，并且旧话能追到 ----
{
  const dir = tmp(); const now = Date.now()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '那把伞是蓝色的，上次忘在图书馆了', now - 40 * day)
  c.remember('assistant', '记下了，图书馆前台问一声', now - 40 * day)
  c.remember('user', '算了，那把伞其实是灰色的，不是蓝色', now - 30 * day)
  // remember() 已经顺手扫过了，这里应该没有新增
  ok('记录时已自动扫出改口边', c.store.edges().length === 1)
  ok('再扫不会重复记边', c.scanRetractions() === 0)
  ok('改口边只增不改地落盘', c.store.edges().length === 1)
  const r = c.preload('那把伞是什么颜色的')
  ok('提示里第一条是后来的说法', r.length > 0 && r[0].line.includes('算了'))
  ok('提示里带着被改掉的旧话', r.length > 0 && r[0].was !== undefined && r[0].was.line.includes('蓝色'))
  const block = renderCoralBlock(r)
  ok('渲染出来是一小段、不超过四行', block.split('\n').length <= 4)
  ok('渲染里带段号，能回查原话', block.includes('[' + r[0].id + ']'))
  ok('旧说法的原话还能取到', c.evidence(r[0].was.id).includes('蓝色'))
}

// ---- 6. 导入 memory.json：按实体分段，不当成原话 ----
{
  const dir = tmp()
  const mem = path.join(dir, 'memory.json')
  fs.writeFileSync(mem, [
    JSON.stringify({ type: 'entity', name: '用户', entityType: '人物', observations: ['阳台有薄荷', '旧车票夹在书里'] }),
    JSON.stringify({ type: 'entity', name: '环境', entityType: '系统配置', observations: ['本地 shell'] }),
    JSON.stringify({ type: 'relation', from: '用户', to: '环境', relationType: '使用' }),
  ].join('\n'))
  const c = new Coral({ file: path.join(dir, 's.jsonl'), memory: mem })
  ok('导入记录不进原话文件', fs.readFileSync(c.store.file, 'utf8') === '')
  const r = c.preload('薄荷要浇水吗')
  ok('导入的记忆能被检索到', r.length > 0 && r[0].line.includes('薄荷'))
  ok('导入记忆不冒充原话段', c.segments.every(s => s.lines.every(l => l.kind === 'import')))
}

// ---- 7. 没有任何命中时安静 ----
{
  const dir = tmp()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '阳台的薄荷两天没浇水')
  ok('问不着边的话不硬凑', renderCoralBlock(c.preload('量子色动力学')) === '')
  ok('空查询不报错', c.preload('') !== null)
}

console.log(`behavior ok：${pass} 项通过`)

// ---- 8. 挑句：同段里最早提这件事的那句优先，不被后说的同分句子吞掉 ----
{
  const dir = tmp(); const now = Date.now()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '阳台的薄荷两天没浇水，叶子有点蔫', now - 2000)
  c.remember('assistant', '早上浇半杯就够，别浇透', now - 1000)
  c.remember('user', '薄荷的叶子更蔫了，摸起来发软', now - 500)
  ok('同段换说法追问，仍挑最早提这件事的那句', c.preload('薄荷浇水够不够')[0].line.includes('两天没浇水'))
  ok('问法更具体时换成更贴的那句', c.preload('叶子摸起来发软')[0].line.includes('叶子更蔫了'))
}

// ---- 9. 改口不用手动扫：记完就生效 ----
{
  const dir = tmp(); const now = Date.now()
  const c = new Coral({ file: path.join(dir, 's.jsonl') })
  c.remember('user', '那把伞是蓝色的，放在门后', now - 30 * 86400000)
  c.remember('user', '算了，那把伞其实是灰色的，不是蓝色', now - 25 * 86400000)
  ok('不调用 scanRetractions 也有改口边', c.store.edges().length === 1)
  const r = c.preload('那把伞放哪了')
  ok('最先给的是改口后的说法', r[0].line.includes('算了'))
  ok('旧说法跟着一起给', r[0].was !== undefined && r[0].was.line.includes('蓝色'))
}

console.log('behavior ok：追加用例通过')
