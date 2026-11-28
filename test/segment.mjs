// 分段：间隔、行数上限、段 id 稳定性
import assert from 'node:assert'
import { buildSegments } from '../src/segments.mjs'

const off = 1795447815000
const ok = (name, cond) => { if (cond !== true) throw new Error('断言失败：' + name); console.log('  ✓', name) }
const row = (i, k = 0) => ({ role: i % 2 ? 'assistant' : 'user', text: `第${k}轮第${i}句`, at: off + k * 3600000 + i * 1000 })

const oneTurn = buildSegments([row(0), row(1)])
ok('一轮问答自成一段', oneTurn.length === 1)
const twoTurns = buildSegments([row(0), row(1), row(2), row(3)])
ok('下一轮提问另起一段（不复读当轮这句）', twoTurns.length === 2)

// 每轮只有一条（没有回答）：同一小时里连着的几句算一段，跨小时断开
const hours = buildSegments([0, 1, 2].flatMap(k => [0, 2, 4].map(i => row(i, k))))
ok('跨小时自动断开', hours.length === 3)

// 20 轮完整问答 = 40 行；每轮自成一段，不会无限长下去
const many = buildSegments([...Array(20).keys()].flatMap(i => [row(2 * i), row(2 * i + 1)]))
ok('长会话按回合切开', many.length === 20 && many.every(s => s.lines.length === 2))

const a = buildSegments([row(0), row(1)])
const id = a[0].id
const b = buildSegments([row(0), row(1), row(20)])
ok('追加新原话后旧段 id 不变', b[0].id === id)
ok('证据就是原话本身', b[0].text.startsWith('user: 第0轮第0句'))
console.log('segment ok')
