// 满周实验：拿真的记忆库跑一遍珊瑚，看它挑出来的，像不像我该想起的。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Coral } from '../src/coral.mjs'

// 记忆库默认 $CORAL_DIR/memory.json（CORAL_DIR 缺省为 ~/.coral）。
const CORAL_DIR = process.env.CORAL_DIR || path.join(os.homedir(), '.coral')
const MEM = path.join(CORAL_DIR, 'memory.json')
const OUT = new URL('./coral-run.jsonl', import.meta.url).pathname
if (fs.existsSync(OUT)) fs.rmSync(OUT)

const c = new Coral({ file: OUT, memory: MEM })

const qs = [
  '薄荷的叶子蔫了，该浇多少水',
  '示例标记语一',
  '那把伞现在记成什么颜色',
  '图书馆借的书快到期了，怎么办',
  '珊瑚这周做到哪一步了',
  '旧车票夹在哪本书里',
  '冰箱除霜要多久',
]

const report = []
for (const q of qs) {
  const hits = c.preload(q)
  report.push({ q, hits })
}

for (const { q, hits } of report) {
  console.log('\n问：' + q)
  if (!hits.length) { console.log('  （没想起来）'); continue }
  for (const h of hits) console.log(`  [${h.when}] ${h.line.slice(0, 70)}  · ${h.score}`)
}

const segCount = c.segments.length
const imported = c.imported ? c.imported.length : 0
console.log(`\n段 ${segCount} 个，其中导入 ${imported} 条；原话文件 ${fs.statSync(OUT).size} 字节`)
