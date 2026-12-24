// mid-turn 动态思考档位：只读观察工具结果 → 分类失败 → 检查点评估 up/down/hold。
// 纯逻辑与状态机，不直接触碰模型选择；由 adaptive.js 负责写 selection 与 clamp。

export const MIDTURN_DEFAULTS = {
  midTurnAdaptive: false,
  midTurnRejudgeEverySteps: 5,
  midTurnEscalateOnReasoningFailure: true,
  midTurnDeescalateOnSmoothStreak: 3,
  midTurnMaxEscalationsPerTurn: 2,
  midTurnCooldownMs: 120000,
  midTurnReasoningFailThreshold: 3,
  workbuddyBudgetGate: false,
  workbuddyCreditSoftLimit: 0,
  deferCompactToPurge: true,
}

const ENV_FAIL_RE = /(?:ENOENT|EACCES|EPERM|ENOTFOUND|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EAI_AGAIN|EADDRINUSE|EPIPE|network|fetch failed|socket|permission denied|access denied|no such file|failed to open|cannot open|not found|timed out|timeout|rate limit|too many requests|\b429\b|\b502\b|\b503\b|\b504\b|路径|权限|网络|找不到|不存在|拒绝访问|超时|无法打开|连接失败)/i
const REASONING_FAIL_RE = /(?:AssertionError|TypeError|ReferenceError|SyntaxError|RangeError|test[s]? failed|failing tests?|assert(?:ion)?|expected .{0,40}(?:to|but)|逻辑|类型错误|断言|测试失败|单测失败|编译错误|syntax error|unexpected token|cannot read propert)/i
const RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 }

export function gatherText(result, decision) {
  const parts = []
  const push = (v) => { if (typeof v === 'string' && v) parts.push(v) }
  try {
    const content = decision?.kind === 'block' ? decision.feedback : (decision?.content ?? result?.content)
    if (Array.isArray(content)) for (const b of content) if (b && b.type === 'text') push(b.text)
    if (result?.isError && result?.error) {
      push(result.error.message)
      if (result.error.info) { push(result.error.info.name); push(result.error.info.code); push(result.error.info.reason) }
    }
    const value = result?.value
    if (value && typeof value === 'object') {
      push(value.stderr && typeof value.stderr === 'object' ? value.stderr.text : value.stderr)
      push(value.stdout && typeof value.stdout === 'object' ? value.stdout.text : value.stdout)
      push(value.error && typeof value.error === 'object' ? value.error.message : value.error)
      if (typeof value.status === 'string') push(value.status)
    }
    if (typeof result?.meta === 'string') push(result.meta)
  } catch {}
  return parts.join('\n').slice(0, 8000)
}

export function classifyFailure(text) {
  const s = String(text ?? '')
  if (!s) return 'unknown'
  if (ENV_FAIL_RE.test(s)) return 'environment'
  if (REASONING_FAIL_RE.test(s)) return 'reasoning'
  return 'unknown'
}

export function classifyOutcome(result, decision) {
  const blocked = decision?.kind === 'block'
  const isError = result?.isError === true || blocked
  const value = result?.value
  let failed = isError
  if (!failed && value && typeof value === 'object') {
    if (value.status === 'failed') failed = true
    else if (typeof value.exitCode === 'number' && value.exitCode !== 0) failed = true
  }
  if (!failed) return { ok: true, kind: 'ok' }
  const kind = classifyFailure(gatherText(result, decision))
  return { ok: false, kind }
}

export function newTurnState() {
  return {
    turnId: null,
    steps: 0,
    consecutiveOk: 0,
    reasoningFails: 0,
    recent: [],
    escalations: 0,
    deescalations: 0,
    lastMoveAt: 0,
    lastEvalStep: 0,
    lastLoopGuardAt: 0,
    lastDecision: null,
    log: [],
  }
}

export function sanitizeTurn(raw) {
  const base = newTurnState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const num = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d)
  base.turnId = raw.turnId ?? null
  base.steps = Math.max(0, num(raw.steps, 0))
  base.consecutiveOk = Math.max(0, num(raw.consecutiveOk, 0))
  base.reasoningFails = Math.max(0, num(raw.reasoningFails, 0))
  base.escalations = Math.max(0, num(raw.escalations, 0))
  base.deescalations = Math.max(0, num(raw.deescalations, 0))
  base.lastMoveAt = num(raw.lastMoveAt, 0)
  base.lastEvalStep = num(raw.lastEvalStep, 0)
  base.lastLoopGuardAt = num(raw.lastLoopGuardAt, 0)
  base.recent = Array.isArray(raw.recent) ? raw.recent.slice(-8) : []
  base.lastDecision = raw.lastDecision && typeof raw.lastDecision === 'object' ? raw.lastDecision : null
  base.log = Array.isArray(raw.log) ? raw.log.slice(-30) : []
  return base
}

export function recordOutcome(turn, outcome) {
  const t = turn
  t.steps += 1
  t.recent.push({ ok: outcome.ok, kind: outcome.kind })
  if (t.recent.length > 8) t.recent.splice(0, t.recent.length - 8)
  if (outcome.ok) {
    t.consecutiveOk += 1
    t.reasoningFails = 0
  } else if (outcome.kind === 'reasoning') {
    t.consecutiveOk = 0
    t.reasoningFails += 1
  } else {
    // 环境性/未知失败：不触发升档，也不算顺利
    t.consecutiveOk = 0
    t.reasoningFails = 0
  }
  return t
}

export function shouldEvaluate(turn, cfg, trigger) {
  if (trigger === 'loop-guard' || trigger === 'reasoning-failure') return true
  const rawEvery = Number(cfg.midTurnRejudgeEverySteps)
  const every = Number.isFinite(rawEvery) && rawEvery > 0 ? Math.max(1, Math.floor(rawEvery)) : 5
  return turn.steps > 0 && turn.steps - turn.lastEvalStep >= every
}

/**
 * 评估当前 turn 的档位决策。返回 { action, effort, from, to, reason, trigger }。
 * efforts 为模型支持的档位数组；currentEffort 为当前档位。
 */
export function decideMidTurn({ turn, cfg, currentEffort, efforts, trigger, now, budgetGated, manualLocked }) {
  const rankOf = (e) => RANK[e] ?? 4
  const ids = Array.isArray(efforts) ? efforts.map((e) => String(e && typeof e === 'object' ? e.id : e)) : []
  const sorted = [...ids].sort((a, b) => rankOf(a) - rankOf(b))
  const from = currentEffort ?? null
  const fromRank = rankOf(from)
  const hold = (reason) => ({ action: 'hold', effort: from, from, to: from, reason, trigger })
  if (manualLocked) return hold('手动锁定会话，不自动干预')
  if (!from || sorted.length === 0) return hold('当前档位或模型档位未知')
  const rawCooldown = Number(cfg.midTurnCooldownMs)
  const cooldown = Number.isFinite(rawCooldown) ? Math.max(0, rawCooldown) : 120000
  if (turn.lastMoveAt && now - turn.lastMoveAt < cooldown) {
    return hold('冷却中，保持当前档位')
  }
  const failThreshold = Math.max(1, Number(cfg.midTurnReasoningFailThreshold) || 3)
  if (trigger === 'loop-guard' && turn.reasoningFails < failThreshold) {
    return hold('loop-guard 信号未达阈值')
  }
  const maxEsc = Math.max(0, Number(cfg.midTurnMaxEscalationsPerTurn) || 2)
  const smoothStreak = Math.max(1, Number(cfg.midTurnDeescalateOnSmoothStreak) || 3)
  const wantUp = cfg.midTurnEscalateOnReasoningFailure !== false && turn.reasoningFails >= failThreshold
  const wantDown = !wantUp && turn.consecutiveOk >= smoothStreak
  let target = null
  let action = 'hold'
  let reason = '不确定，保持当前档位'
  if (wantUp) {
    if (budgetGated) return hold('预算门控：禁止升档')
    if (turn.escalations >= maxEsc) return hold('本轮升档次数已达上限')
    const higher = sorted.find((e) => rankOf(e) > fromRank)
    if (!higher) return hold('已到模型最高档位')
    target = higher
    action = 'up'
    reason = '推理性失败连续 ' + turn.reasoningFails + ' 次 → 升一档'
  } else if (wantDown) {
    // 降档不落到 off，保持思考开启
    const thinking = sorted.filter((e) => e !== 'off')
    const lower = [...thinking].reverse().find((e) => rankOf(e) < fromRank)
    if (!lower) return hold('已到最低思考档位')
    target = lower
    action = 'down'
    reason = '连续顺利 ' + turn.consecutiveOk + ' 步 → 降一档'
  } else {
    return hold(turn.reasoningFails > 0 ? '存在失败但未达升档条件' : '进展平稳，保持当前档位')
  }
  return { action, effort: target, from, to: target, reason, trigger }
}

export function pushDecision(turn, decision, meta) {
  const entry = {
    at: meta.now,
    turn: meta.turnId ?? null,
    step: meta.step ?? turn.steps,
    action: decision.action,
    from: decision.from,
    to: decision.to,
    effort: decision.effort,
    reason: decision.reason,
    trigger: decision.trigger,
  }
  turn.lastDecision = entry
  turn.log.push(entry)
  if (turn.log.length > 30) turn.log.splice(0, turn.log.length - 30)
  return entry
}
