import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert'
import { Coral } from '../src/coral.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'coral-'))
const file = path.join(dir, 'stream.jsonl')
const c = new Coral({ file })

const day = 86400000
const now = Date.now()
c.remember('user', '阳台的薄荷两天没浇水，叶子有点蔫', now - 20 * day)
c.remember('assistant', '早上浇半杯就够，别浇透', now - 20 * day)
c.remember('user', '图书馆借的那本讲桥的书快到期了，还剩两章', now - 10 * day)
c.remember('assistant', '先续借两周，别赶着还', now - 10 * day)
c.remember('user', '示例标记语一', now - 1 * day)
c.remember('assistant', '示例标记语二', now - 1 * day)

const r1 = c.preload('薄荷的叶子还蔫吗')
assert(r1.length > 0, '应能想起薄荷那段')
assert(r1[0].line.includes('薄荷'), '第一条应是薄荷')

const r2 = c.preload('示例标记语二')
assert(r2.length > 0, '应能想起标记语那段')
assert(r2.some(x => x.line.includes('示例标记语一') || x.line.includes('示例标记语二')), '应命中标记语')

const ev = c.evidence(r1[0].id)
assert(ev.includes('薄荷'), '证据要保留原话')

// 常用会加分：同一段被想起两次后应更靠前
c.preload('薄荷的叶子还蔫吗')
const r3 = c.preload('薄荷')
assert(r3[0].line.includes('薄荷'))

const lines = fs.readFileSync(file, 'utf8').trim().split('\n')
assert.equal(lines.length, 6, '原话应只增不改')

console.log('smoke ok：6 条原话，检索命中，证据可回查')
console.log(JSON.stringify(r1, null, 1))
fs.rmSync(dir, { recursive: true, force: true })
