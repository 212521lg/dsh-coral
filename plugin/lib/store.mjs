// 只增不改的原话落盘：每一轮一行 JSONL。
// 结构上只认两种行：
//   { role, text, at }                          原话
//   { type: 'supersedes', ... }                 一条改口边（也是只增，不删旧行）
// 坏行跳过但不丢：它们仍留在文件里，下次读还在。
import fs from 'node:fs'
import path from 'node:path'

export class Store {
  constructor(file) {
    this.file = file
    fs.mkdirSync(path.dirname(file), { recursive: true })
    if (!fs.existsSync(file)) fs.writeFileSync(file, '')
  }
  append(rec) {
    const line = JSON.stringify({ ...rec, at: rec.at || Date.now() })
    fs.appendFileSync(this.file, line + '\n')
    return this
  }
  all() {
    const txt = fs.readFileSync(this.file, 'utf8')
    const out = []
    let i = 0
    for (const l of txt.split('\n')) {
      if (!l.trim()) continue
      try {
        const rec = JSON.parse(l)
        if (rec && typeof rec === 'object') out.push({ ...rec, seq: i++ })
      } catch { /* 坏行跳过 */ }
    }
    return out
  }
  /** 原话行（有 text 的），给分段用。 */
  records() {
    return this.all().filter(r => typeof r.text === 'string' && (r.role === 'user' || r.role === 'assistant'))
  }
  /** 改口边。 */
  edges() {
    return this.all().filter(r => r.type === 'supersedes')
  }
}
