// 省算力：工具结果裁剪（省输入）+ 精简输出指令 + 精确用量统计 + 自适应思考档位。
import { join } from 'node:path'
import { homedir } from 'node:os'
import { createUsageReader } from './usage.js'
import { createAdaptive, mergeConfig } from './adaptive.js'

export const name = 'token-thrift'
export { Config } from './config.js'

function homeDir() { return process.env.DSH_HOME || join(homedir(), '.dsh') }

// 预算（字符数）。约 3~4 字符 = 1 token。
const MAX = 5000
const SKIP = new Set(['skill', 'read_image', 'ask_user_question', 'list_subagent_models'])
const OPS_ALIASES = new Set(['ops_bash', 'ops_status', 'ops_discover_tool', 'ops_tool_info', 'ops_glob', 'ops_grep', 'ops_read_files', 'ops_edit_file', 'ops_write_file', 'ops_inspect_local_file', 'ops_stat', 'ops_remove', 'ops_result', 'ops_load_sdk', 'ops_batch'])

function isOpsTool(tool) {
  return typeof tool === 'string' && (tool.startsWith('ops_') || OPS_ALIASES.has(tool))
}

function budgetFor(tool) {
  if (tool === 'read') return { max: MAX, head: 3600, tail: 700 }
  if (tool === 'bash' || tool === 'job_output') return { max: 3200, head: 500, tail: 1900 }
  if (tool === 'grep' || tool === 'glob' || tool === 'search' || tool === 'web_search') return { max: 3000, head: 1700, tail: 400 }
  return { max: 3000, head: 1400, tail: 600 }
}

function clipBlocks(content, budget, note) {
  let total = 0
  for (const b of content) if (b.type === 'text') total += [...b.text].length
  if (total <= budget.max) return null
  let remaining = budget.max
  const out = []
  let omitted = 0
  for (const b of content) {
    if (b.type !== 'text') { out.push(b); continue }
    const chars = [...b.text]
    if (remaining <= 0) { omitted += chars.length; continue }
    if (chars.length <= remaining) { out.push(b); remaining -= chars.length; continue }
    const head = Math.min(budget.head, Math.floor(remaining * 0.75))
    const tail = Math.max(0, Math.min(budget.tail, remaining - head))
    const keep = head + tail
    if (chars.length <= keep) { out.push(b); remaining -= chars.length; continue }
    const cut = chars.length - keep
    omitted += cut
    const marker = '\n[... 省略 ' + cut + ' 字符；' + note + ' ...]\n'
    out.push({ ...b, text: chars.slice(0, head).join('') + marker + (tail > 0 ? chars.slice(chars.length - tail).join('') : '') })
    remaining = 0
  }
  return { content: out, omitted, total }
}

function fmt(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

export function apply(ctx, config) {
  const HOME = homeDir()
  const cfg = mergeConfig(config)
  const usage = createUsageReader(HOME)
  usage.refresh()
  const timer = setInterval(() => usage.refresh(), 60_000)
  timer.unref?.()
  ctx.effect?.(() => () => clearInterval(timer))

  const notify = () => { try { usage.refresh() } catch {} }
  const adaptive = createAdaptive({
    home: HOME,
    cfg,
    getLlm: () => { try { return ctx.get('llm') } catch { return undefined } },
    getAgents: () => { try { return ctx.get('agents') } catch { return undefined } },
    logger: ctx.logger,
    onChange: notify,
  })
  try { if (!adaptive.enabled()) adaptive.restoreAll() } catch {}

  // ── 自适应思考档位：同步事件里写 selection，本轮生效 ──
  ctx.on('agent/created', (payload) => {
    try { adaptive.onAgentCreated(payload?.agent) } catch {}
  })
  ctx.on('agent/inbox/claimed', (payload) => {
    try { adaptive.onClaimed(payload?.agent, payload?.message) } catch {}
  })
  ctx.on('session/event', (session, event) => {
    try { adaptive.onSessionEvent(session, event) } catch {}
  })
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    try { return adaptive.decoratePreStep(payload, decision) } catch { return decision }
  })

  // ── 省输入：超长工具结果裁成 head + 尾部，全文落盘 ──
  ctx.on('tools/post-execute', async (exec, result, next) => {
    const decision = await next()
    if (!decision || decision.kind !== 'accept' || Object.hasOwn(decision, 'value')) return decision
    const tool = exec?.name ?? ''
    if (isOpsTool(tool)) {
      try { usage.addSkippedOps() } catch {}
      return decision
    }
    if (SKIP.has(tool)) return decision
    const content = decision.content ?? result?.content
    if (!Array.isArray(content) || content.length === 0) return decision
    if (content.some((b) => b.type === 'text' && (b.text.includes('[... 省略 ') || b.text.includes('已保存到')))) return decision
    const budget = budgetFor(tool)
    let path = ''
    try {
      const full = content.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
      const total = [...full].length
      if (total > budget.max) {
        const store = ctx.get('spillStore')
        const sid = exec?.agent?.session?.id
        if (store && sid) {
          const ref = await store.saveText({
            owner: { sessionId: sid },
            source: { kind: 'tool', toolName: tool, callId: String(exec.callId ?? 'call'), label: 'result' },
            suggestedName: tool + '.txt',
            content: full,
          })
          if (ref?.locator) path = String(ref.locator)
        }
      }
    } catch {}
    const note = path ? ('完整内容：' + path) : '可用工具重新获取'
    const clipped = clipBlocks(content, budget, note)
    if (!clipped) return decision
    try { usage.addTrim(clipped.omitted) } catch {}
    return { ...decision, content: clipped.content }
  })

  // ── 省输出：短规则常驻系统提示 ──
  try {
    ctx.inject(['systemPrompt'], (sctx) => {
      sctx.systemPrompt.section({
        name: 'token-thrift-brief',
        order: 10300,
        interpolate: false,
        text: '输出规则：只给结论和必要步骤；不解释原理、不复述用户的问题；能一句说完就一句；不重复已知内容；独立工具调用尽量并行，减少往返。',
      })
    })
  } catch {}
}
