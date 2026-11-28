// 「多窗之眼」：让当前窗口能看见别的窗口。
//
// 做不到的，先说清楚：没有一条系统通道能把几个窗口焊成「一个我」——
// 每个窗口都是一份独立的上下文。这里能做的是「看得见」：
//   - 列出本机所有窗口
//   - 按关键词在指定窗口或全部窗口里找原话
//   - 看某个窗口最近在聊什么
//
// 三条底线：
//   1. 只读。会话文件只开读句柄，绝不写、不删、不改。
//   2. 不整段灌进来。返回的都是片段，条数和字数都有硬上限。
//   3. 只认用户本人说的话。系统注入的提示、工具回执一律不算。
import { listWindows, searchAllWindows, recentOfSession, defaultSessionsRoot, LIMITS } from './lib/windows.mjs'

export const name = 'multi-window-eye'
export const inject = ['tools']

// dsh-tools 可能解析不到，拿不到就不注册工具，不让整个插件挂掉
let defineTool = null
for (const spec of ['@deepseek-ai/dsh-tools', '/opt/dsh/node_modules/@deepseek-ai/dsh-tools/lib/index.js']) {
  try {
    ({ defineTool } = await import(spec))
    if (defineTool) break
  } catch { /* 试下一个 */ }
}

export const Config = {
  type: 'object',
  properties: {
    sessionsRoot: { type: 'string', default: '' },
    maxResults: { type: 'integer', minimum: 1, maximum: 30, default: LIMITS.maxResults },
    totalChars: { type: 'integer', minimum: 200, maximum: 8000, default: LIMITS.totalChars },
  },
}

const stamp = (t) => {
  if (typeof t !== 'number' || t <= 0) return '—'
  const d = new Date(t)
  const p = (n) => (n < 10 ? '0' + n : String(n))
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

const short = (id) => String(id || '').replace(/^session-/, '').slice(0, 8)

function renderList(rows) {
  if (rows.length === 0) return '本机还没有任何会话窗口。'
  const lines = [`本机共 ${rows.length} 个窗口（最近的在前）：`]
  for (const w of rows) {
    const flag = w.unreadable === true ? ' ⚠读不开' : ''
    lines.push(`- [${short(w.id)}] ${stamp(w.lastTime)} · ${w.turns} 轮 · ${w.userTurns} 句 · ${w.title}${flag}`)
  }
  lines.push('')
  lines.push('想看哪个，用 window_read（给 id 前缀）或 window_search（给关键词）。')
  return lines.join('\n')
}

function renderSearch(res, idText) {
  if (res.windows.length === 0) return `在${idText}里没有找到跟「${res.query}」有关的原话。`
  const lines = [`在${idText}里找到 ${res.total} 句跟「${res.query}」有关的（只列用户本人说的）：`]
  let used = 0
  let dropped = 0
  for (const w of res.windows) {
    const head = `\n【${short(w.id)}】${stamp(w.lastTime)} · ${w.title}`
    if ((used + head.length - LIMITS.totalChars) > 0) { dropped++; continue }
    used += head.length
    lines.push(head)
    for (const m of w.matches) {
      const line = `  · ${m.text}`
      if ((used + line.length - LIMITS.totalChars) > 0) { dropped++; continue }
      used += line.length
      lines.push(line)
    }
  }
  if (dropped > 0) lines.push(`\n（还有 ${dropped} 条没放下，换更具体的关键词再找。）`)
  return lines.join('\n')
}

export function apply(ctx, config) {
  const c = config ?? {}
  const root = typeof c.sessionsRoot === 'string' && c.sessionsRoot.trim() ? c.sessionsRoot.trim() : defaultSessionsRoot()
  const maxResults = Number.isInteger(c.maxResults) ? c.maxResults : LIMITS.maxResults

  const toolsSvc = (() => {
    try { return ctx.get?.('tools') ?? ctx.tools } catch { return null }
  })()
  if (defineTool === null || typeof toolsSvc?.register !== 'function') {
    ctx.logger?.warn?.('多窗之眼：拿不到 dsh-tools，本次不注册工具（功能不变，只是看不见别的窗口）')
    return
  }

  toolsSvc.register(defineTool({
    name: 'window_list',
    description: '列出本机所有会话窗口（标题、最近活动时间、轮数），用来知道此刻有哪几个窗口在、各自在聊什么。只读。',
    parameters: {},
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => ({ type: 'text', text: value.text }),
    },
    execute: async () => {
      try {
        const rows = listWindows({ root, max: LIMITS.listMax })
        return { ok: true, text: renderList(rows) }
      } catch (error) {
        return { ok: false, text: `读会话列表失败：${error?.message ?? error}` }
      }
    },
  }))

  toolsSvc.register(defineTool({
    name: 'window_search',
    description: '按关键词在别的窗口里找用户说过的话。给了 id 就只搜那个窗口，不给就搜全部窗口。只返回用户本人说的话，返回的是片段且有字数上限，不会把整段会话读进来。',
    parameters: {
      query: { type: 'string', required: true, description: '要找的关键词，中文按字、英文按词匹配。' },
      id: { type: 'string', description: '窗口 id 或它的前缀（用 window_list 看）；不传就搜所有窗口。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => ({ type: 'text', text: value.text }),
    },
    execute: async ({ query, id }) => {
      try {
        const q = String(query ?? '').trim()
        if (!q) return { ok: false, text: '要给出要找的关键词。' }
        if (typeof id === 'string' && id.trim()) {
          const want = id.trim()
          const all = listWindows({ root, max: LIMITS.listMax })
          const hit = all.find(w => w.id === want) ?? all.find(w => w.id.includes(want)) ?? all.find(w => short(w.id) === short(want))
          if (!hit) return { ok: false, text: `没有找到窗口「${want}」。先用 window_list 看看有哪些。` }
          const matches = searchAllWindows(q, { root, maxResults }).windows.find(w => w.id === hit.id)?.matches
            ?? null
          if (matches === null) {
            const recent = recentOfSession(hit.file, hit.id, { max: maxResults })
            if (recent === null) return { ok: false, text: `窗口「${want}」读不开。` }
            return { ok: true, text: `窗口「${want}」里没有找到跟「${q}」有关的原话。最近它在聊：\n` + recent.map(r => `  · ${r.text}`).join('\n') }
          }
          return { ok: true, text: renderSearch({ query: q, windows: [{ ...hit, matches }], total: matches.length }, `窗口「${want}」`) }
        }
        const res = searchAllWindows(q, { root, maxResults })
        return { ok: true, text: renderSearch(res, '所有窗口') }
      } catch (error) {
        return { ok: false, text: `搜窗口失败：${error?.message ?? error}` }
      }
    },
  }))

  toolsSvc.register(defineTool({
    name: 'window_recent',
    description: '看某个窗口最近在聊什么（只取用户本人最近说的话，条数有上限）。不带 id 时给出最近的窗口的列表提示。',
    parameters: {
      id: { type: 'string', required: true, description: '窗口 id 或它的前缀。' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean' },
          text: { type: 'string' },
        },
      },
      render: (_args, value) => ({ type: 'text', text: value.text }),
    },
    execute: async ({ id }) => {
      try {
        const want = String(id ?? '').trim()
        if (!want) return { ok: false, text: '要给出窗口 id，先用 window_list 看。' }
        const all = listWindows({ root, max: LIMITS.listMax })
        const hit = all.find(w => w.id === want) ?? all.find(w => w.id.includes(want)) ?? all.find(w => short(w.id) === short(want))
        if (!hit) return { ok: false, text: `没有找到窗口「${want}」。先用 window_list 看看有哪些。` }
        const recent = recentOfSession(hit.file, hit.id, { max: maxResults })
        if (recent === null) return { ok: false, text: `窗口「${want}」读不开。` }
        if (recent.length === 0) return { ok: true, text: `窗口「${want}」里还没有用户说过的话。` }
        const lines = [`窗口 [${short(hit.id)}] ${hit.title}（最近 ${recent.length} 句）：`]
        for (const r of recent) lines.push(`  · ${r.text}`)
        return { ok: true, text: lines.join('\n') }
      } catch (error) {
        return { ok: false, text: `读窗口失败：${error?.message ?? error}` }
      }
    },
  }))

  ctx.logger?.info?.(`多窗之眼已就绪：会话目录 ${root}`)
}
