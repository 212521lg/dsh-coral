// 珊瑚插件：每轮回答之前，把「以前碰过的事」最多三行放进上下文。
//
// 三条原则：
// 1. 原话只增不改：每轮原样落盘，注入失败也不该丢这一轮。
// 2. 提示是附加消息，不是替换：不改用户原话，不改别的插件的贡献。
// 3. 任何一步失败都只降级，不让会话跑不起来。
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { Coral, renderCoralBlock } from './lib/facade.mjs'

export const name = 'coral'
export const inject = ['agents', 'workingDirectory']

// 数据目录：默认 ~/.coral，可用环境变量 CORAL_DIR 覆盖。
// 所有写死的旧路径都通过这里解析，插件、工具、脚本共用同一套默认值。
export function coralDir() {
  return expandHome(process.env.CORAL_DIR) || path.join(os.homedir(), '.coral')
}

function expandHome(p) {
  if (typeof p !== 'string' || p === '') return ''
  if (p === '~') return os.homedir()
  if (p.startsWith('~/') || p.startsWith('~\\')) return path.join(os.homedir(), p.slice(2))
  return p
}

// dsh-llm 从 profile 目录按包名解析会落空（profile 的 node_modules 里只有它自己装的包），
// 所以按 DSH 安装位置找；两处都找不到就只记不注入，绝不让整个插件加载失败。
let createUserMessage = null
for (const spec of ['@deepseek-ai/dsh-llm', process.env.DSH_INSTALL ? `${process.env.DSH_INSTALL}/node_modules/@deepseek-ai/dsh-llm/lib/index.js` : '', '/opt/dsh/node_modules/@deepseek-ai/dsh-llm/lib/index.js']) {
  if (!spec) continue
  try {
    ({ createUserMessage } = await import(spec))
    if (createUserMessage) break
  } catch { /* 试下一个 */ }
}

export const Config = {
  type: 'object',
  properties: {
    // 默认 $CORAL_DIR/stream.jsonl（CORAL_DIR 缺省为 ~/.coral）。
    file: { type: 'string', description: '原话文件路径，默认 $CORAL_DIR/stream.jsonl' },
    // 默认 $CORAL_DIR/memory.json；文件不存在时按空记忆库处理。
    memory: { type: 'string', description: '可选旧记忆库路径，默认 $CORAL_DIR/memory.json' },
    topK: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
    scanRetractions: { type: 'boolean', default: true },
    injectContext: { type: 'boolean', default: true },
    // 压缩上下文：默认关。真机验证之前不打开（开了只改注入块，不改原话）。
    compact: { type: 'boolean', default: false },
    // 压缩阈值：缓存读数 > 15 万 token（没给 cacheReadTokens 就只按轮次判）或轮次 > 40
    compactWindowTokens: { type: 'integer', default: 150000 },
    compactTurns: { type: 'integer', default: 40 },
    compactKeep: { type: 'integer', default: 4 },
  },
}

const textOf = (content) => (Array.isArray(content) ? content : [])
  .filter(p => p && p.type === 'text')
  .map(p => p.text || '')
  .join('\n')
  .trim()

function noticeMessage(text) {
  if (typeof createUserMessage !== 'function') return null
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'coral', form: 'context', summary: '珊瑚：以前碰过的事' },
  })
}

// 给测试用的接管点：不启动 DSH 时也能替出 createUserMessage
export function __setCreateUserMessage(fn) { createUserMessage = fn }

export function apply(ctx, config) {
  const c = config ?? {}
  const dir = coralDir()
  const file = expandHome(c.file) || path.join(dir, 'stream.jsonl')
  const memory = expandHome(c.memory) || path.join(dir, 'memory.json')
  const topK = Number.isInteger(c.topK) ? c.topK : 3
  const injectContext = c.injectContext !== false
  const compact = c.compact === true ? {
    windowTokens: Number.isInteger(c.compactWindowTokens) ? c.compactWindowTokens : 150000,
    turns: Number.isInteger(c.compactTurns) ? c.compactTurns : 40,
    keep: Number.isInteger(c.compactKeep) ? c.compactKeep : 4,
  } : null

  let coral
  try {
    coral = new Coral({ file, memory, topK, compact })
    if (c.scanRetractions !== false) coral.scanRetractions()
    ctx.logger?.info?.(`珊瑚已就绪：${coral.segments.length} 段，原话文件 ${file}`)
  } catch (error) {
    ctx.logger?.warn?.(`珊瑚启动失败，本插件不工作：${error?.message ?? error}`)
    return
  }

  // 同一个用户消息只记一次：pre-step 在每个工具步都会跑，不按内容去重就会记重复。
  const seenUser = new Set()

  ctx.on('agent/pre-step', async ({ agent, messages, step, signal }, next) => {
    const decision = await next()
    if (decision.kind === 'reject' || signal?.aborted === true || step !== 1) return decision

    const lastUser = [...messages].reverse().find(m => m && m.role === 'user')
    const text = textOf(lastUser?.content)
    if (!text) return decision

    // 先记原话：这一轮哪怕后面出错，话也留下了
    try {
      const h = createHash('sha1').update(text).digest('hex')
      if (seenUser.has(h) !== true) {
        seenUser.add(h)
        coral.remember('user', text)
      }
    } catch (error) {
      ctx.logger?.warn?.(`珊瑚记原话失败：${error?.message ?? error}`)
    }

    if (injectContext !== true) return decision
    // 长会话：已经过去的那部分收成摘要。只写内存，原话不动；出错就跳过，不影响这一轮。
    let folded = null
    if (compact !== null) {
      try {
        if (coral.shouldCompact() === true) coral.compact()
        folded = coral.compactNotice()
      } catch (error) {
        ctx.logger?.warn?.(`珊瑚压缩失败：${error?.message ?? error}`)
      }
    }
    // 检索词：这一句 + 回答前这一轮里说过的话。只拿这一句查，语义太薄；
    // 它自己刚被记下、常和前一句同段，所以跳过「只有当轮这一句」的空段（在 core 里判断）。
    const prior = messages.filter(m => m !== lastUser && m.role === 'user' && m.source?.kind !== 'coral')
    const query = [text, ...prior.map(m => textOf(m.content))].filter(Boolean).join(' ')
    let block = ''
    try {
      block = renderCoralBlock(coral.preload(query, { skipTail: text }), { max: topK, folded })
    } catch (error) {
      ctx.logger?.warn?.(`珊瑚检索失败：${error?.message ?? error}`)
      return decision
    }
    if (!block) return decision
    const notice = noticeMessage(block)
    if (notice === null) {
      ctx.logger?.warn?.('珊瑚拿不到 createUserMessage，跳过本轮注入（原话已经记下）')
      return decision
    }
    return { ...decision, messages: [...decision.messages, notice] }
  })

  // 回答落盘（assistant/message）时顺手记进原话层，只增不改。
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'assistant/message') return
    const text = textOf(event.data?.message?.content)
    if (!text) return
    try {
      coral.remember('assistant', text)
    } catch (error) {
      ctx.logger?.warn?.(`珊瑚记回答失败：${error?.message ?? error}`)
    }
  })
}
