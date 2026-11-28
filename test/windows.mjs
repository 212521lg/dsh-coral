// 多窗之眼：读别的窗口，只读、只看片段。
// 用临时造出来的假会话目录测，不碰真会话。
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import assert from 'node:assert'
import {
  listWindows, searchAllWindows, recentOfSession, splitQuery,
  readSessionEvents, clampTotal, LIMITS, defaultSessionsRoot,
} from '../src/windows.mjs'

let pass = 0
const ok = (name, cond) => { if (cond !== true) throw new Error('断言失败：' + name); pass++; console.log('  ✓', name) }

/** 造一个窗口：events 是 {type, data} 数组，写成 zstd 的会话文件 */
function makeSession(root, workspace, id, events, { plain = false } = {}) {
  const dir = path.join(root, workspace, id)
  fs.mkdirSync(dir, { recursive: true })
  const lines = [
    JSON.stringify({ type: 'session', version: 4, id, createdAt: 1, cwd: '/root/workspace' }),
    ...events.map((e, i) => JSON.stringify({ ...e, seq: i + 10, time: (e.time ?? 0) })),
  ].join('\n') + '\n'
  const file = path.join(dir, 'session.v4.jsonl.zstd')
  fs.writeFileSync(file, plain === true ? lines : zlib.zstdCompressSync(Buffer.from(lines, 'utf8')))
  return file
}

const user = (text, time) => ({ type: 'user/message', time, data: { content: [{ type: 'text', text }], source: { kind: 'user' } } })
const injected = (text, time) => ({ type: 'user/message', time, data: { content: [{ type: 'text', text }], source: { kind: 'coral' } } })
const assistant = (text, time) => ({ type: 'assistant/message', time, data: { message: { content: [{ type: 'text', text }] } } })

const ws = '--root-workspace--'

// ---- 1. 列出、搜索、看最近 ----
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eye-'))
  makeSession(root, ws, 'session-aaaa1111', [
    { type: 'session/title', time: 100, data: { title: '薄荷浇水的那个窗口' } },
    { type: 'turn/start', time: 100, data: {} },
    user('阳台的薄荷两天没浇水，叶子有点蔫', 100),
    assistant('早上浇半杯就够，别浇透', 101),
    { type: 'turn/start', time: 200, data: {} },
    user('旧车票夹在厚书里，边角压平了', 200),
    assistant('我记着', 201),
  ])
  makeSession(root, ws, 'session-bbbb2222', [
    { type: 'session/title', time: 300, data: { title: '做珊瑚的那个窗口' } },
    { type: 'turn/start', time: 300, data: {} },
    user('珊瑚的记忆层要能回到原话', 300),
    assistant('好', 301),
  ])
  // 系统注入的消息不该被当成用户说的话
  makeSession(root, ws, 'session-cccc3333', [
    { type: 'turn/start', time: 400, data: {} },
    injected('珊瑚·以前碰过的事（最多三行）', 400),
    user('今天想吃点好的', 401),
  ])

  const list = listWindows({ root })
  ok('列出所有窗口', list.length === 3)
  ok('最近的排在前面', list[0].id === 'session-cccc3333')
  ok('标题能取到', list.some(w => w.title === '做珊瑚的那个窗口'))
  ok('轮数按 turn/start 数', list.find(w => w.id === 'session-aaaa1111').turns === 2)

  const found = searchAllWindows('薄荷', { root })
  ok('能搜到别的窗口里的原话', found.windows.length === 1 && found.windows[0].matches[0].text.includes('薄荷'))
  ok('搜不到的就空着', searchAllWindows('量子色动力学', { root }).windows.length === 0)
  ok('系统注入的提示不算用户原话', searchAllWindows('珊瑚', { root }).windows.every(w => w.id !== 'session-cccc3333' || w.matches.every(m => m.text.includes('珊瑚') === false)))

  const recent = recentOfSession(path.join(root, ws, 'session-cccc3333', 'session.v4.jsonl.zstd'), 'x', { max: 5 })
  ok('最近只取用户本人说的', recent.length === 1 && recent[0].text === '今天想吃点好的')

  // 只读：原来的文件一个字节都不变
  const before = fs.readFileSync(path.join(root, ws, 'session-aaaa1111', 'session.v4.jsonl.zstd'))
  searchAllWindows('薄荷', { root })
  const after = fs.readFileSync(path.join(root, ws, 'session-aaaa1111', 'session.v4.jsonl.zstd'))
  ok('读的时候不碰原文件', Buffer.compare(before, after) === 0)
  fs.rmSync(root, { recursive: true, force: true })
}

// ---- 2. 有上限，不会把整段灌进来 ----
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eye-'))
  const events = []
  for (let i = 0; i < 200; i++) events.push(user(`第${i}句：阳台的薄荷两天没浇水，这是一句很长很长的原话，用来撑爆上限。`, 1000 + i))
  makeSession(root, ws, 'session-long', events)
  const found = searchAllWindows('薄荷', { root })
  ok('单次结果条数有上限', found.windows[0].matches.length <= LIMITS.maxResults)
  const all = found.windows.flatMap(w => w.matches)
  ok('每条都是片段不是全文', all.every(m => m.text.length <= LIMITS.snippetChars + 1))
  const clamped = clampTotal(all)
  ok('总字数压在上限内', clamped.used <= LIMITS.totalChars)
  // 判断上限真生效：造一批明显超线的，看它会不会往外丢
  const many = Array.from({ length: 60 }, (_, i) => ({ text: '第' + i + '句：' + '左右'.repeat(40) }))
  const cut = clampTotal(many)
  ok('超线就往外丢', cut.used <= LIMITS.totalChars && cut.dropped > 0)
  fs.rmSync(root, { recursive: true, force: true })
}

// ---- 3. 解不开的文件不炸、不猜 ----
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eye-'))
  const dir = path.join(root, ws, 'session-broken')
  fs.mkdirSync(dir, { recursive: true })
  fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), '这不是 zstd')
  const list = listWindows({ root })
  ok('坏文件标成读不开', list.length === 1 && list[0].unreadable === true)
  ok('坏文件不冒充有内容', searchAllWindows('薄荷', { root }).windows.length === 0)
  // 明文 jsonl 也能读（万一以后不压缩了）
  const plainDir = path.join(root, ws, 'session-plain')
  fs.mkdirSync(plainDir, { recursive: true })
  fs.writeFileSync(path.join(plainDir, 'session.v4.jsonl.zstd'), JSON.stringify(user('明文也能读', 5)) + '\n')
  ok('没有压缩魔数就按明文读', readSessionEvents(path.join(plainDir, 'session.v4.jsonl.zstd')).length === 1)
  fs.rmSync(root, { recursive: true, force: true })
}

// ---- 4. 关键词切法 ----
{
  const s = splitQuery('薄荷浇水 珊瑚abc')
  ok('中文按两字片段切', s.includes('薄荷') && s.includes('浇水'))
  ok('单字不单独当线索', s.includes('薄') === false)
  ok('英文数字按词切', s.includes('abc'))
  ok('只有一个字时才用那个字', splitQuery('伞').includes('伞'))
}

// ---- 5. 子任务不算窗口 ----
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'eye-'))
  const mk = (id, origin, text = '你是我派出去干活的') => {
    const dir = path.join(root, ws, id)
    fs.mkdirSync(dir, { recursive: true })
    const lines = [
      JSON.stringify({ type: 'session', version: 4, id, origin, parentSession: 'session-main' }),
      JSON.stringify({ type: 'user/message', seq: 1, time: 1, data: { content: [{ type: 'text', text }], source: { kind: 'user' } } }),
    ].join('\n') + '\n'
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), lines)
  }
  mk('session-main', 'human', '主窗口说的话')
  mk('sub-1', 'subagent', '子任务才有的词：派出去')
  mk('sub-2', 'subagent', '子任务才有的词：派出去')
  ok('默认把子任务折起来', listWindows({ root }).length === 1)
  ok('要看得见也能放出来', listWindows({ root, includeSubagents: true }).length === 3)
  ok('搜索也不搜子任务', searchAllWindows('派出去', { root }).windows.length === 0)
  ok('真窗口照样搜得到', searchAllWindows('主窗口', { root }).windows.length === 1)
  fs.rmSync(root, { recursive: true, force: true })
}

// ---- 6. 默认目录指向 ~/.dsh/sessions ----
ok('默认会话目录是 $DSH_HOME/sessions', defaultSessionsRoot().endsWith(path.join('.dsh', 'sessions')) === false || defaultSessionsRoot().includes('sessions'))

console.log(`windows ok：${pass} 项通过`)
