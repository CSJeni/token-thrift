// 省算力：工具结果裁剪（省输入）+ 精简输出指令 + 精确用量统计 + 自适应思考档位。
import { join } from 'node:path'
import { readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { createUsageReader } from './usage.js'
import { createAdaptive, mergeConfig } from './adaptive.js'

export const name = 'token-thrift'
export { Config } from './config.js'

function homeDir() { return process.env.DSH_HOME || join(homedir(), '.dsh') }

// 预算（字符数）。约 3~4 字符 = 1 token。
const MAX = 4000
const SKIP = new Set(['skill', 'read_image', 'ask_user_question', 'list_subagent_models'])
const OPS_ALIASES = new Set(['ops_bash', 'ops_status', 'ops_discover_tool', 'ops_tool_info', 'ops_glob', 'ops_grep', 'ops_read_files', 'ops_edit_file', 'ops_write_file', 'ops_inspect_local_file', 'ops_stat', 'ops_remove', 'ops_result', 'ops_load_sdk', 'ops_batch'])

function isOpsTool(tool) {
  return typeof tool === 'string' && (tool.startsWith('ops_') || OPS_ALIASES.has(tool))
}

function budgetFor(tool) {
  if (tool === 'read') return { max: MAX, head: 3600, tail: 700 }
  if (tool === 'bash' || tool === 'job_output') return { max: 2600, head: 500, tail: 1500 }
  if (tool === 'grep' || tool === 'glob' || tool === 'search' || tool === 'web_search') return { max: 2400, head: 1400, tail: 400 }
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

function workbuddyCredit(home) {
  try {
    const j = JSON.parse(readFileSync(join(home, '.workbuddy-usage.json'), 'utf8'))
    const d = new Date()
    const p = (n) => String(n).padStart(2, '0')
    const key = d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate())
    return Number(j?.days?.[key]?.credit) || 0
  } catch { return 0 }
}

function fmt(n) {
  if (!Number.isFinite(n) || n <= 0) return '0'
  if (n >= 1_000_000) return (n / 1_000_000).toFixed(2) + 'M'
  if (n >= 1000) return (n / 1000).toFixed(1) + 'k'
  return String(Math.round(n))
}

const EFFORT_NAMES = { off: 'off（关闭）', minimal: 'minimal（最低）', low: 'low（低）', medium: 'medium（中）', high: 'high（高）', xhigh: 'xhigh（极高）', max: 'max（最高）' }
function effortName(e) { return e ? (EFFORT_NAMES[e] ?? String(e)) : '—' }
const HOLD_REASONS = [
  [/已到最低思考档位/, '最低'],
  [/已到模型最高档位/, '最高'],
  [/冷却中，保持当前档位/, '冷却中'],
  [/手动锁定会话，不自动干预/, '手动锁定'],
  [/预算门控：禁止升档/, '预算门控'],
  [/本轮升档次数已达上限/, '升档上限'],
  [/存在失败但未达升档条件/, '未达阈值'],
  [/进展平稳，保持当前档位/, '平稳'],
  [/不确定，保持当前档位/, '不确定'],
  [/loop-guard 信号未达阈值/, '保护阈值'],
  [/当前档位或模型档位未知/, '档位未知'],
  [/无模型选择，保持原档位/, '无模型'],
  [/模型档位缓存未就绪，保持原档位/, '缓存未就绪'],
  [/模型未声明可用档位，保持原档位/, '档位不可用'],
]
function polishReason(reason) {
  const r = String(reason ?? '')
  for (const [re, text] of HOLD_REASONS) if (re.test(r)) return text
  return r.replace(/（clamp 后档位未变）/g, '（档位修正后未变）').replace(/（clamp）/g, '（档位修正）').replace(/\bclamp\b/g, '档位修正')
}
function midTurnText(d) {
  if (!d) return '—'
  const from = d.from ?? '—'
  const to = d.to ?? d.effort ?? '—'
  const reason = String(d.reason ?? '')
  if (d.action === 'down') {
    const m = reason.match(/连续顺利 (\d+) 步/)
    return '降档 ' + from + '→' + to + '（' + (m ? '顺利 ' + m[1] + ' 步' : polishReason(reason)) + '）'
  }
  if (d.action === 'up') {
    const m = reason.match(/推理性失败连续 (\d+) 次/)
    return '升档 ' + from + '→' + to + '（' + (m ? '失败 ' + m[1] + ' 次' : polishReason(reason)) + '）'
  }
  return '保持 ' + (d.effort ?? from) + '（' + polishReason(reason) + '）'
}

export function apply(ctx, config) {
  const HOME = homeDir()
  const cfg = mergeConfig(config)
  const usage = createUsageReader(HOME)
  usage.refresh()
  const timer = setInterval(() => usage.refresh(), 60_000)
  timer.unref?.()
  ctx.effect?.(() => () => clearInterval(timer))

  const panelPushers = new Set()
  const notify = () => {
    try { usage.refresh() } catch {}
    for (const fn of panelPushers) { setTimeout(() => { try { fn() } catch {} }, 0) }
  }
  const adaptive = createAdaptive({
    home: HOME,
    cfg,
    getLlm: () => { try { return ctx.get('llm') } catch { return undefined } },
    getAgents: () => { try { return ctx.get('agents') } catch { return undefined } },
    getBudgetGate: () => workbuddyCredit(HOME),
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
    try { adaptive.observeTool(exec, result, decision) } catch {}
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
        const sid = exec?.agent?.session?.id ?? exec?.agent?.session?.header?.id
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

  // ── 原生界面 ──
  ctx.inject(['dshGo'], (gctx) => {
    const stripText = () => {
      const s = usage.stats()
      const out = s.t.out
      return out > 0
        ? '今日 出' + fmt(out) + ' 入' + fmt(s.t.in)
        : '今日暂无用量'
    }

    gctx.dshGo.strip('today', (scope, emit) => {
      const push = () => {
        try {
          const s = usage.stats()
          emit({ text: stripText(), icon: 'chart', tone: s.t.out > 500000 ? 'warn' : undefined })
        } catch { emit({ text: '—' }) }
      }
      push()
      const stop = usage.subscribe(push)
      const t = setInterval(push, 60_000)
      return () => { stop(); clearInterval(t) }
    })

    gctx.dshGo.panel('usage', {
      view: (scope) => {
        const info = adaptive.currentInfo()
        return {
        type: 'stack',
        title: 'Token管家 · 0.6.0',
        children: [
          {
            type: 'row',
            children: [
              { type: 'metric', label: '今日输出', value: { $: 'data.out' }, tone: 'info', caption: '生成 Token' },
              { type: 'metric', label: '今日输入', value: { $: 'data.in' }, caption: '未命中缓存' },
              { type: 'metric', label: '缓存命中', value: { $: 'data.hit' } },
            ],
          },
          {
            type: 'row',
            children: [
              { type: 'metric', label: '思考（估算）', value: { $: 'data.think' }, caption: { $: 'data.thinkCaption' } },
              { type: 'metric', label: '正文输出', value: { $: 'data.body' }, caption: '估算拆分' },
            ],
          },
          {
            type: 'chart',
            kind: 'bar',
            categories: { $: 'data.dayLabels' },
            series: [
              { name: '输出', values: { $: 'data.outSeries' } },
              { name: '输入', values: { $: 'data.inSeries' } },
            ],
            unit: 'tok',
            caption: '近 7 天',
          },
          {
            type: 'keyValue',
            items: [
              ['今日请求', { $: 'data.calls' }],
              ['今日会话', { $: 'data.sessions' }],
              ['今日节省', { $: 'data.saved' }],
              ['7 天输入', { $: 'data.weekIn' }],
              ['7 天输出', { $: 'data.weekOut' }],
              ['7 天节省', { $: 'data.weekSaved' }],
              ['今日积分', { $: 'data.credit' }],
            ],
          },
          {
            type: 'keyValue',
            items: [
              ['自适应思考', { $: 'data.adaptiveState' }],
              ['配置来源', { $: 'data.adaptiveSource' }],
              ['当前档位', { $: 'data.adaptiveEffort' }],
              ['最近调档', { $: 'data.adaptiveReason' }],
              ['档位修正/回退', { $: 'data.adaptiveFlags' }],
              ['切模型自动解锁', { $: 'data.autoUnlockState' }],
              ['轮内步数', { $: 'data.midTurnSteps' }],
              ['轮内最近决策', { $: 'data.midTurnLast' }],
              ['跳过 ops 裁剪', { $: 'data.skippedOps' }],
            ],
          },
          ...(info.source === 'runtime'
            ? [{ type: 'callout', tone: 'warn', text: '当前使用面板设置（优先于配置文件）' }]
            : []),
          { type: 'callout', tone: 'info', text: { $: 'data.tipText' } },
          {
            type: 'list',
            items: { $: 'data.switchRows' },
          },
          {
            type: 'actions',
            items: { $: 'data.quickActions' },
          },
        ],
        }
      },
      data: (scope, emit) => {
        const push = () => {
          try {
            const s = usage.stats()
            const hit = s.t.in + s.t.cacheRead + s.t.cacheWrite > 0
              ? Math.round(s.hit * 100) + '%'
              : '0%'
            const outTokens = s.t.out
            const think = s.t.think ?? 0
            const thinkPct = outTokens > 0 ? Math.round(think / outTokens * 100) + '%' : '0%'
            const info = adaptive.currentInfo()
            const mt = adaptive.midTurnInfo(scope?.sessionId)
            const mtLast = mt.last ? midTurnText(mt.last) : '—'
            const last = adaptive.latest(scope?.sessionId)
            const flags = []
            if (last?.clamped) flags.push('档位修正')
            if (last?.fallback) flags.push('回退')
            if (last?.manual) flags.push('手动')
            if (last?.temporary) flags.push('本轮临时')
            emit({
              adaptiveState: info.enabled ? '开启' : '关闭',
              adaptiveSource: info.source === 'runtime' ? '面板设置' : info.source === 'profile' ? '配置文件' : '代码默认',
              out: fmt(outTokens),
              in: fmt(s.t.in),
              hit,
              think: fmt(think),
              thinkPct,
              thinkCaption: '占比 ' + thinkPct,
              body: fmt(s.t.body ?? (outTokens - think)),
              calls: String(s.t.calls),
              sessions: String(s.sessionsToday),
              saved: fmt(s.t.saved + Math.round((s.trim?.chars ?? 0) / 4)),
              weekIn: fmt(s.week.in),
              weekOut: fmt(s.week.out),
              weekSaved: fmt(s.week.saved),
              credit: s.credit > 0 ? s.credit.toFixed(1) : '0',
              dayLabels: s.days.map((d) => d.day.slice(5)),
              outSeries: s.days.map((d) => d.out),
              inSeries: s.days.map((d) => d.in),
              adaptiveEffort: last?.effort ? effortName(last.effort) : '—',
              adaptiveReason: last
                ? (last.midTurn
                    ? (mt.last && last.at === mt.last.at ? '同轮内最近' : (last.action ? midTurnText(last) : polishReason(last.reason)))
                    : polishReason(last.reason))
                : (info.enabled ? '等待下一轮' : '未开启'),
              adaptiveFlags: flags.length ? flags.join('·') : '—',
              skippedOps: String(s.trim?.skippedOps ?? 0) + ' 次',
              toggleLabel: info.enabled ? '关闭自适应思考' : '开启自适应思考',
              autoUnlockState: info.autoUnlock ? '开启' : '关闭',
              autoUnlockLabel: info.autoUnlock ? '关闭切模型自动解锁' : '开启切模型自动解锁',
              midTurnState: info.midTurn ? '开启' : '关闭',
              midTurnSteps: String(mt.steps ?? 0),
              midTurnLast: mtLast,
              midTurnLabel: info.midTurn ? '关闭轮内调档' : '开启轮内调档',
              switchRows: [
                { title: '自适应思考', subtitle: info.enabled ? '按任务自动选档' : '已关闭，档位不自动调整', trailing: info.enabled ? '开启' : '关闭', tone: info.enabled ? 'good' : 'muted', icon: 'sparkle', action: 'toggleAdaptive' },
                { title: '轮内调档', subtitle: !info.enabled ? '需先开启自适应思考' : (info.midTurn ? '每 5 步评估一次' : '已关闭'), trailing: info.midTurn ? '开启' : '关闭', tone: info.midTurn ? 'good' : 'muted', icon: 'bolt', action: 'toggleMidTurn' },
                { title: '切模型自动解锁', subtitle: info.autoUnlock ? '切模型恢复自动调档' : '已关闭', trailing: info.autoUnlock ? '开启' : '关闭', tone: info.autoUnlock ? 'good' : 'muted', icon: 'select-text', action: 'toggleAutoUnlock' },
              ],
              quickActions: (() => {
                const purgeActive = typeof globalThis.__dshPurgePrepareAssemble === 'function'
                const items = []
                if (!(cfg.deferCompactToPurge !== false && purgeActive)) items.push({ label: '压缩对话', action: 'compact', icon: 'archive', style: 'plain' })
                items.push({ label: '刷新', action: 'refresh', icon: 'refresh', style: 'plain' })
                return items
              })(),
              tipText: '压缩由 dsh-purge-community 接管；本插件仅做裁剪、统计与调档。Token 数为估算值。',
            })
          } catch {
            emit({
              out: '—', in: '—', hit: '—', think: '—', thinkPct: '—', thinkCaption: '—', body: '—', calls: '—', sessions: '—', saved: '—',
              weekIn: '—', weekOut: '—', weekSaved: '—', credit: '—', dayLabels: [], outSeries: [], inSeries: [],
              adaptiveEffort: '—', adaptiveReason: '—', adaptiveFlags: '—', skippedOps: '—', toggleLabel: '切换自适应思考',
              adaptiveState: '—', adaptiveSource: '—',
              autoUnlockState: '—', autoUnlockLabel: '切模型自动解锁',
              midTurnState: '—', midTurnSteps: '—', midTurnLast: '—', midTurnLabel: '轮内调档',
              switchRows: [], quickActions: [{ label: '刷新', action: 'refresh', icon: 'refresh', style: 'plain' }], tipText: '思考 Token 为估算值。',
            })
          }
        }
        push()
        panelPushers.add(push)
        const stop = usage.subscribe(push)
        const t = setInterval(() => { usage.refresh(); push() }, 60_000)
        return () => { stop(); clearInterval(t); panelPushers.delete(push) }
      },
      actions: {
        compact: () => {
          // 压缩/上下文清理由 dsh-purge-community 主导；检测到其激活时不再重复触发
          const purgeActive = typeof globalThis.__dshPurgePrepareAssemble === 'function'
          if (cfg.deferCompactToPurge !== false && purgeActive) {
            return { toast: '压缩由 dsh-purge-community 主导；Token管家只做裁剪、统计与调档' }
          }
          return { command: 'compact', toast: '正在压缩对话' }
        },
        refresh: () => { usage.refresh(); notify(); return { refresh: true, toast: '已刷新' } },
        toggleAdaptive: () => {
          if (!adaptive.enabled()) {
            adaptive.setEnabled(true)
            return { refresh: true, toast: '自适应思考已开启' }
          }
          const r = adaptive.clearOverride()
          const src = r.source === 'profile' ? '配置文件' : '代码默认'
          if (r.enabled) {
            adaptive.setEnabled(false)
            return { refresh: true, toast: '自适应思考已关闭（' + src + ' 原为开启，已写入运行时覆盖）' }
          }
          return { refresh: true, toast: '自适应思考已关闭，恢复配置默认：' + src }
        },
        toggleAutoUnlock: () => {
          const next = !adaptive.currentInfo().autoUnlock
          adaptive.setAutoUnlock(next)
          return { refresh: true, toast: next ? '切模型自动解锁已开启' : '切模型自动解锁已关闭' }
        },
        toggleMidTurn: () => {
          const info = adaptive.currentInfo()
          if (!info.enabled) return { refresh: true, toast: '请先开启自适应思考' }
          const next = !info.midTurn
          adaptive.setMidTurn(next)
          return { refresh: true, toast: next ? '轮内调档已开启' : '轮内调档已关闭' }
        },
      },
    })
  })
}

