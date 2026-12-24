// 自适应思考档位：同步启发式 + 模型能力预缓存 + 手动锁定 + off→on 提示。
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { MIDTURN_DEFAULTS, classifyOutcome, decideMidTurn, newTurnState, pushDecision, recordOutcome, sanitizeTurn, shouldEvaluate } from './midturn.js'

export const DEFAULTS = {
  adaptiveReasoning: false,
  adaptiveEffortSimple: 'low',
  adaptiveEffortNormal: 'high',
  adaptiveEffortComplex: 'max',
  adaptiveCacheTtlMs: 600000,
  adaptiveRetryMs: 30000,
  adaptiveLoopGuardWindowMs: 120000,
  adaptiveAutoUnlockOnModelSwitch: false,
  ...MIDTURN_DEFAULTS,
}

export function mergeConfig(config) {
  const out = { ...DEFAULTS }
  let fromProfile = false
  if (config && typeof config === 'object') {
    for (const k of Object.keys(DEFAULTS)) {
      if (config[k] !== undefined && config[k] !== null) {
        out[k] = config[k]
        if (k === 'adaptiveReasoning' || config[k] !== DEFAULTS[k]) fromProfile = true
      }
    }
  }
  Object.defineProperty(out, 'configSource', { value: fromProfile ? 'profile' : 'default', enumerable: false })
  return out
}

const RANK = { off: 0, minimal: 1, low: 2, medium: 3, high: 4, xhigh: 5, max: 6 }
const EFFORTS = new Set(Object.keys(RANK))

const COMPLEX_SIGNALS = [
  ['架构', /架构|architecture/i],
  ['重构', /重构|refactor/i],
  ['根因', /根因|root cause/i],
  ['并发', /并发|race condition/i],
  ['死锁', /死锁/],
  ['状态机', /状态机|state machine/i],
  ['安全审计', /安全审计|security audit/i],
  ['设计规划', /设计规划|设计方案|系统设计|design doc/i],
  ['排错', /排错|排查|troubleshoot/i],
  ['调试', /调试|debug/i],
  ['性能瓶颈', /性能瓶颈|性能优化/],
  ['风险分析', /边界风险|风险(评估|分析|点)|分析[^。\n]{0,30}风险|risk analysis/i],
  ['时序', /时序/],
  ['迁移', /迁移|migration/i],
]
const LIGHT_SIGNALS = [
  ['改短', /改短/],
  ['润色', /润色/],
  ['精简', /精简/],
  ['格式化', /格式化|format/i],
  ['翻译短句', /翻译短句|翻译/],
  ['列出', /列出|原样列|列出来/],
  ['提取文件名', /提取[^。\n]{0,8}(文件名|名字|路径)/],
  ['只改一处', /只改这一处|只改一处|只改文案|只改/],
  ['改标题', /改标题/],
  ['改文案', /改文案|文案/],
  ['改一句话', /改一句话/],
  ['压缩', /压缩成|压缩到/],
  ['安装卸载', /安装|卸载|重启|启动|停止/],
  ['跑测试', /跑测试|运行测试|测试一下|run tests?/i],
  ['改规则', /改为|改成|替换为|第\s*\d+\s*条|(?:规则|提示词|开关)[^，。\n]{0,10}(?:改|调整)/],
  ['压缩对话', /压缩对话|不要新开|别新开/],
  ['记住', /记住|记一下/],
]
const QUOTE_TASK_RE = /改文案|改标题|翻译|提取|列出|原样列|改成|改为|改名为|重命名|改短|改写|润色|精简/
const QUOTED_RE = /“[^”]*”|「[^」]*」|『[^』]*』|"[^"\n]*"|'[^'\n]*'/g
const NEGATION_RE = /(?:也不要|也不需要|不要|无需|不用|不必|不需要|禁止|勿|别)(?:去|再|帮我|帮忙|替我|把它|把)?(?:排查|排错|分析|重构|调试|优化|修改|改动|改|动|修复|迁移|审计|设计)[^，。；：、\n]{0,10}/
const DEV_RE = /实现|添加|新增|开发|修复|写一个|插件|接口|函数|代码|组件|脚本|功能|模块|配置|逻辑/
const CLAUSE_SPLIT_RE = /[，。；：、,;:\n]+/

function signalOf(list, text) {
  for (const [name, re] of list) if (re.test(text)) return name
  return null
}

export function stripCode(text) {
  const lines = String(text ?? '').split(/\r?\n/)
  const out = []
  let fence = null
  for (const line of lines) {
    const m = line.match(/^\s*(`{3,}|~{3,})/)
    if (fence) {
      if (m && m[1][0] === fence[0] && m[1].length >= fence.length) fence = null
      out.push(' ')
      continue
    }
    if (m) { fence = m[1]; out.push(' '); continue }
    out.push(line)
  }
  return out.join('\n').replace(/`{1,}[^`\n]*`{1,}/g, ' ')
}

export function parseEffortMarker(text) {
  const clean = stripCode(text)
  const ok = (v) => EFFORTS.has(v) || v === 'auto' || v === 'adaptive'
  const head = clean.match(/^\s*\[effort:\s*([a-zA-Z]+)\s*\]/i)
  if (head && ok(head[1].toLowerCase())) return head[1].toLowerCase() === 'adaptive' ? 'auto' : head[1].toLowerCase()
  for (const line of clean.split(/\r?\n/)) {
    const m = line.match(/^\s*\[effort:\s*([a-zA-Z]+)\s*\]\s*$/i)
    if (m && ok(m[1].toLowerCase())) return m[1].toLowerCase() === 'adaptive' ? 'auto' : m[1].toLowerCase()
  }
  return null
}

// 分层规则：预处理（去代码 → 引号 → 否定）→ 主任务信号判定。返回 { level, reasons, stripped }
export function explainClassify(text) {
  const original = String(text ?? '')
  const stripped = []
  const reasons = []
  let work = stripCode(original.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ' ')).trim()
  if (work !== original.trim()) stripped.push('code')
  if (QUOTE_TASK_RE.test(work)) {
    const next = work.replace(QUOTED_RE, ' ')
    if (next !== work) { work = next; stripped.push('quote') }
  }
  const clauses = work.split(CLAUSE_SPLIT_RE).map((x) => x.trim()).filter(Boolean)
  const kept = []
  for (const c of clauses) {
    if (NEGATION_RE.test(c)) { stripped.push('negation'); continue }
    kept.push(c)
  }
  const remaining = kept.join(' ').trim()
  const complex = signalOf(COMPLEX_SIGNALS, remaining)
  const light = signalOf(LIGHT_SIGNALS, remaining)
  if (complex) {
    reasons.push('主指令含复杂信号：' + complex)
    return { level: 'complex', reasons, stripped }
  }
  if (stripped.includes('code')) {
    reasons.push('含代码块，保持普通')
    return { level: 'normal', reasons, stripped }
  }
  if (light) {
    if (DEV_RE.test(remaining)) {
      reasons.push('轻动作含开发词，保持普通')
      return { level: 'normal', reasons, stripped }
    }
    reasons.push('主任务是轻动作：' + light)
    return { level: 'simple', reasons, stripped }
  }
  if (!remaining) {
    reasons.push('强信号已被否定/引用剥离，保持普通')
    return { level: 'normal', reasons, stripped }
  }
  if (remaining.length <= 30 && !DEV_RE.test(remaining)) {
    reasons.push('短消息且无复杂信号')
    return { level: 'simple', reasons, stripped }
  }
  reasons.push('未命中复杂信号，保持普通')
  return { level: 'normal', reasons, stripped }
}

export function classify(text) {
  return explainClassify(text).level
}


export function clampEffort(target, efforts) {
  if (!Array.isArray(efforts) || efforts.length === 0) return null
  const ids = efforts.map((e) => String(e && typeof e === 'object' ? e.id : e))
  if (ids.includes(target)) return { effort: target, clamped: false }
  const want = RANK[target] ?? 4
  let best = null
  let bestRank = -1
  for (const id of ids) {
    const r = RANK[id] ?? 4
    if (r <= want && r > bestRank) { best = id; bestRank = r }
  }
  if (best === null) {
    let lo = null
    let loRank = Infinity
    for (const id of ids) {
      const r = RANK[id] ?? 4
      if (r < loRank) { lo = id; loRank = r }
    }
    best = lo
  }
  return best === null ? null : { effort: best, clamped: true }
}

function messageText(msg) {
  if (!msg || !Array.isArray(msg.content)) return ''
  return msg.content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('\n')
}

function userNotice(text, summary) {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind: 'token-thrift', form: 'notice', summary },
  }
}

export function createAdaptive({ home, cfg, getLlm, getAgents, getBudgetGate, logger, onChange }) {
  const file = join(home, 'dsh-go', 'token-thrift.adaptive.json')
  let state = { v: 1, runtimeOverride: null, autoUnlockOverride: null, midTurnOverride: null, sessions: {} }
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'))
    if (j && j.v === 1 && j.sessions && typeof j.sessions === 'object' && !Array.isArray(j.sessions)) {
      const sessions = {}
      for (const [sid, raw] of Object.entries(j.sessions)) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue
        sessions[sid] = {
          sawUser: raw.sawUser === true,
          lastSeen: raw.lastSeen && typeof raw.lastSeen === 'object' ? raw.lastSeen : null,
          manual: raw.manual && typeof raw.manual === 'object' ? raw.manual : null,
          adapted: raw.adapted && typeof raw.adapted === 'object' ? raw.adapted : null,
          pendingHint: raw.pendingHint && typeof raw.pendingHint === 'object' ? raw.pendingHint : null,
          loopGuardAt: Number.isFinite(raw.loopGuardAt) ? raw.loopGuardAt : 0,
          lastDecision: raw.lastDecision && typeof raw.lastDecision === 'object' ? raw.lastDecision : null,
          manualAt: Number.isFinite(raw.manualAt) ? raw.manualAt : 0,
          activeAt: Number.isFinite(raw.activeAt) ? raw.activeAt : 0,
          midTurn: sanitizeTurn(raw.midTurn),
        }
      }
      state = {
        v: 1,
        runtimeOverride: j.runtimeOverride === true || j.runtimeOverride === false ? j.runtimeOverride : null,
        autoUnlockOverride: j.autoUnlockOverride === true || j.autoUnlockOverride === false ? j.autoUnlockOverride : null,
        midTurnOverride: j.midTurnOverride === true || j.midTurnOverride === false ? j.midTurnOverride : null,
        sessions,
      }
    }
  } catch (error) {
    try { logger?.debug?.('token-thrift adaptive: state unreadable, starting fresh: ' + String(error && error.message ? error.message : error)) } catch {}
  }
  let selfWriting = false
  const cache = new Map()
  const latestBySession = {}
  const MAX_SESSIONS = 100
  const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
  const HINT_TTL_MS = 10 * 60 * 1000
  const touch = (s) => { if (s) s.activeAt = Date.now() }
  const pruneSessions = () => {
    try {
      const now = Date.now()
      const entries = Object.entries(state.sessions).filter(([, v]) => v && typeof v === 'object')
      const fresh = entries.filter(([, v]) => !v.activeAt || now - v.activeAt <= SESSION_TTL_MS)
      const keep = fresh.sort((a, b) => (b[1].activeAt ?? 0) - (a[1].activeAt ?? 0)).slice(0, MAX_SESSIONS)
      if (keep.length !== entries.length) state.sessions = Object.fromEntries(keep)
    } catch {}
  }
  const save = () => {
    try { pruneSessions(); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(state)) } catch {}
  }
  const enabled = () => (state.runtimeOverride === null ? cfg.adaptiveReasoning === true : state.runtimeOverride === true)
  const autoUnlockEnabled = () => (state.autoUnlockOverride === null ? cfg.adaptiveAutoUnlockOnModelSwitch === true : state.autoUnlockOverride === true)
  // 自适应思考关闭时联动停用 mid-turn，但保留 midTurnOverride 以便重新开启时恢复原状态
  const midTurnEnabled = () => enabled() && (state.midTurnOverride === null ? cfg.midTurnAdaptive === true : state.midTurnOverride === true)
  const source = () => (state.runtimeOverride !== null ? 'runtime' : cfg.configSource === 'profile' ? 'profile' : 'default')
  const session = (sid) => {
    if (!sid) return null
    return state.sessions[sid] ?? (state.sessions[sid] = { sawUser: false, lastSeen: null, manual: null, adapted: null, pendingHint: null, loopGuardAt: 0, lastDecision: null, activeAt: Date.now(), midTurn: newTurnState() })
  }
  const cacheKey = (sid, provider, model) => sid + '|' + provider + '/' + model
  const getEntry = (sid, provider, model) => cache.get(cacheKey(sid, provider, model))

  function warm(sid, selection) {
    if (!sid || !selection || !selection.provider || !selection.model) return
    const key = cacheKey(sid, selection.provider, selection.model)
    const now = Date.now()
    if (cache.size > 2000) { for (const [k, v] of cache) if (!v || !v.inflight) cache.delete(k) }
    const old = cache.get(key)
    if (old && old.inflight) return
    if (old && !old.error && old.at && now - old.at < cfg.adaptiveCacheTtlMs) return
    if (old && old.error && now < old.retryAt) return
    const llm = getLlm()
    if (!llm || typeof llm.resolveModelInfo !== 'function') return
    const entry = { at: old?.at ?? 0, error: null, retryAt: 0, inflight: true, efforts: old?.efforts ?? null, defaultEffort: old?.defaultEffort ?? null }
    cache.set(key, entry)
    Promise.resolve()
      .then(() => llm.resolveModelInfo(selection.provider, selection.model))
      .then((info) => {
        const r = info && info.reasoning
        const efforts = r && Array.isArray(r.efforts)
          ? r.efforts.map((e) => ({ id: String(e && typeof e === 'object' ? e.id : e), name: e && typeof e === 'object' && e.name ? String(e.name) : String(e && typeof e === 'object' ? e.id : e) }))
          : []
        entry.efforts = efforts
        entry.defaultEffort = r && r.defaultEffort ? String(r.defaultEffort) : null
        entry.at = Date.now()
        entry.error = null
        entry.inflight = false
        entry.retryAt = 0
        cache.set(key, entry)
      })
      .catch((error) => {
        entry.inflight = false
        entry.error = String(error && error.message ? error.message : error)
        entry.retryAt = Date.now() + cfg.adaptiveRetryMs
        entry.at = Date.now()
        cache.set(key, entry)
        try { logger?.debug?.('token-thrift adaptive: resolveModelInfo failed: ' + entry.error) } catch {}
      })
  }

  function record(sid, info) {
    const s = session(sid)
    if (!s) return
    const d = { ...info, at: Date.now() }
    s.lastDecision = d
    touch(s)
    latestBySession[sid] = d
    save()
    try { onChange?.() } catch {}
  }

  function writeSelection(agent, selection) {
    if (!agent || typeof agent.model?.select !== 'function' || typeof agent.model?.current !== 'function') return false
    const cur = agent.model.current?.()
    if (cur && cur.provider === selection.provider && cur.model === selection.model
      && (cur.reasoningEffort ?? undefined) === (selection.reasoningEffort ?? undefined)) {
      return false
    }
    selfWriting = true
    try {
      agent.model.select(selection)
    } finally {
      selfWriting = false
    }
    try {
      const sid = agent.session?.id
      const s = sid ? state.sessions[sid] : null
      if (s) s.lastSeen = {
        provider: selection.provider,
        model: selection.model,
        ...(selection.reasoningEffort ? { reasoningEffort: selection.reasoningEffort } : {}),
      }
    } catch {}
    return true
  }

  function restoreSession(agent) {
    try {
      if (!agent || typeof agent.model?.select !== 'function' || typeof agent.model?.current !== 'function') return false
      const sid = agent.session?.id
      const s = sid ? state.sessions[sid] : null
      if (!s || !s.adapted) return false
      const target = s.manual
        ? { provider: s.manual.provider, model: s.manual.model, ...(s.manual.reasoningEffort ? { reasoningEffort: s.manual.reasoningEffort } : {}) }
        : { provider: s.adapted.provider, model: s.adapted.model }
      writeSelection(agent, target)
      s.adapted = null
      save()
      return true
    } catch { return false }
  }

  function restoreAll() {
    let agents = []
    let error = null
    try { agents = getAgents()?.list?.() ?? [] } catch (e) { error = e }
    if (error || agents.length === 0) {
      try { logger?.debug?.('token-thrift adaptive: restoreAll deferred, agents not ready' + (error ? ': ' + String(error && error.message ? error.message : error) : '')) } catch {}
    }
    let restored = 0
    for (const a of agents) { try { if (restoreSession(a)) restored++ } catch {} }
    return restored
  }

  function onAgentCreated(agent) {
    try {
      if (!agent) return
      const sid = agent.session?.id
      if (!sid) return
      const s = session(sid)
      const cur = agent.model?.current?.()
      if (cur && s.lastSeen === null) {
        s.lastSeen = {
          provider: cur.provider,
          model: cur.model,
          ...(cur.reasoningEffort ? { reasoningEffort: cur.reasoningEffort } : {}),
        }
      }
      if (!enabled()) { restoreSession(agent); return }
      if (cur) {
        if (s.lastSeen && (s.lastSeen.provider !== cur.provider || s.lastSeen.model !== cur.model)) {
          cache.delete(cacheKey(sid, cur.provider, cur.model))
        }
        touch(s)
        warm(sid, cur)
      }
    } catch {}
  }

  function onSessionEvent(sess, event) {
    try {
      const sid = sess?.id
      if (!sid) return
      if (event.type === 'turn/start') {
        const s = session(sid)
        if (s) {
          s.midTurn = newTurnState()
          s.midTurn.turnId = event.data?.turn ?? null
          s.midTurn.lastDecision = null
          save()
        }
      } else if (event.type === 'turn/end') {
        const s = state.sessions[sid]
        if (s && s.midTurn) {
          // 保留本轮日志供审计，但标记 turn 结束
          s.midTurn.turnId = null
          save()
        }
      } else if (event.type === 'user/message') {
        const kind = event.data?.source?.kind
        if (kind === 'user') {
          const s = session(sid)
          if (s && !s.sawUser) { s.sawUser = true; save() }
        } else if (kind === 'loop-guard') {
          const s = session(sid)
          if (s) { s.loopGuardAt = Date.now(); save(); try { onLoopGuardSignal(sid, agentForSession(sid)) } catch {} }
        }
      } else if (event.type === 'model/selection') {
        if (selfWriting) return
        const s = state.sessions[sid]
        if (!s) return
        const data = event.data ?? {}
        const sel = {
          provider: data.provider,
          model: data.model,
          ...(data.reasoningEffort ? { reasoningEffort: data.reasoningEffort } : {}),
        }
        const prev = s.lastSeen
        const same = prev !== null && prev.provider === sel.provider && prev.model === sel.model
          && (prev.reasoningEffort ?? undefined) === (sel.reasoningEffort ?? undefined)
        s.lastSeen = sel
        if (same) { save(); return }
        const modelSwitched = prev !== null && (prev.provider !== sel.provider || prev.model !== sel.model)
        if (modelSwitched) {
          // 模型动态解锁开启时锁不生效，但保留记录以便关闭后恢复
          if (s.manual) {
            s.manual = {
              provider: sel.provider,
              model: sel.model,
              ...(s.manual.reasoningEffort ? { reasoningEffort: s.manual.reasoningEffort } : {}),
            }
            s.manualAt = Date.now()
          }
          s.adapted = null
          s.pendingHint = null
          s.lastDecision = null
          touch(s)
          save()
          cache.delete(cacheKey(sid, prev.provider, prev.model))
          cache.delete(cacheKey(sid, sel.provider, sel.model))
          warm(sid, sel)
          try { onChange?.() } catch {}
          return
        }
        if (!s.sawUser) {
          if (prev !== null && prev.provider === sel.provider && prev.model === sel.model
            && (prev.reasoningEffort ?? undefined) !== (sel.reasoningEffort ?? undefined)) {
            s.manual = sel
            s.manualAt = Date.now()
            s.adapted = null
            s.pendingHint = null
          }
          save()
          return
        }
        s.manual = sel
        s.manualAt = Date.now()
        s.adapted = null
        s.pendingHint = null
        save()
      }
    } catch {}
  }

  function onClaimed(agent, message) {
    try {
      if (!enabled()) return
      if (!agent) return
      const sid = agent.session?.id
      if (!sid) return
      const s = session(sid)
      if (!s) return
      const sourceKind = message?.source?.kind
      if (sourceKind === 'loop-guard') {
        s.loopGuardAt = Date.now()
        touch(s)
        save()
        try { onLoopGuardSignal(sid, agent) } catch {}
        return
      }
      if (sourceKind !== 'user') return
      touch(s)
      if (!s.sawUser) { s.sawUser = true }
      const now = Date.now()
      if (s.loopGuardAt && now - s.loopGuardAt < cfg.adaptiveLoopGuardWindowMs) {
        record(sid, { effort: null, reason: 'loop-guard 刚触发，保持原档位', clamped: false, fallback: true })
        return
      }
      const sel = agent.model?.current?.()
      if (!sel || !sel.provider || !sel.model) return
      const rawText = messageText(message)
      const marker = parseEffortMarker(rawText)
      const cacheReady = () => {
        const c = getEntry(sid, sel.provider, sel.model)
        if (c && c.efforts && c.efforts.length) return c
        warm(sid, sel)
        return null
      }
      if (marker === 'auto') {
        s.manual = null
        s.manualAt = 0
        save()
      } else if (marker) {
        const c = cacheReady()
        if (!c) {
          record(sid, { effort: sel.reasoningEffort ?? null, reason: '[effort: ' + marker + '] 缓存未就绪，保持原档位', clamped: false, fallback: true, temporary: true })
          return
        }
        const cl = clampEffort(marker, c.efforts)
        if (!cl) {
          record(sid, { effort: sel.reasoningEffort ?? null, reason: '模型未声明可用档位，保持原档位', clamped: false, fallback: true, temporary: true })
          return
        }
        let wrote = false
        try {
          wrote = writeSelection(agent, { provider: sel.provider, model: sel.model, reasoningEffort: cl.effort })
        } catch (error) {
          record(sid, { effort: sel.reasoningEffort ?? null, reason: '写入失败，保持原档位：' + String(error && error.message ? error.message : error), clamped: false, fallback: true, temporary: true })
          return
        }
        if (wrote) s.adapted = { provider: sel.provider, model: sel.model, reasoningEffort: cl.effort }
        save()
        record(sid, { effort: cl.effort, reason: '本轮 [effort: ' + marker + '] → ' + cl.effort + (cl.clamped ? '（clamp）' : ''), clamped: cl.clamped, fallback: false, temporary: true })
        return
      }
      if (s.manual && !autoUnlockEnabled()) {
        const m = s.manual
        if (sel.provider !== m.provider || sel.model !== m.model || (sel.reasoningEffort ?? undefined) !== (m.reasoningEffort ?? undefined)) {
          try { writeSelection(agent, { provider: m.provider, model: m.model, ...(m.reasoningEffort ? { reasoningEffort: m.reasoningEffort } : {}) }) } catch {}
        }
        record(sid, { effort: m.reasoningEffort ?? null, reason: '手动锁定，让路', clamped: false, fallback: true, manual: true })
        return
      }
      const cls = classify(rawText)
      const targetMap = { simple: cfg.adaptiveEffortSimple, normal: cfg.adaptiveEffortNormal, complex: cfg.adaptiveEffortComplex }
      const target = String(targetMap[cls] ?? 'high').toLowerCase()
      const c = cacheReady()
      if (!c) {
        record(sid, { effort: null, reason: '模型档位缓存未就绪，保持原档位（' + cls + '）', clamped: false, fallback: true })
        return
      }
      const cl = clampEffort(target, c.efforts)
      if (!cl) {
        record(sid, { effort: null, reason: '模型未声明可用档位，保持原档位', clamped: false, fallback: true })
        return
      }
      const currentEffort = sel.reasoningEffort ?? c.defaultEffort ?? null
      if (currentEffort === cl.effort) {
        record(sid, { effort: cl.effort, reason: '档位未变（' + cls + '）', clamped: cl.clamped, fallback: false })
        return
      }
      const prevEffort = currentEffort
      let wrote = false
      try {
        wrote = writeSelection(agent, { provider: sel.provider, model: sel.model, reasoningEffort: cl.effort })
      } catch (error) {
        record(sid, { effort: currentEffort, reason: '写入失败，保持原档位：' + String(error && error.message ? error.message : error), clamped: false, fallback: true })
        return
      }
      if (wrote) {
        s.adapted = { provider: sel.provider, model: sel.model, reasoningEffort: cl.effort }
        if (prevEffort === 'off' && cl.effort !== 'off' && needsThinkingHint(agent.session)) {
          if (!s.pendingHint) s.pendingHint = { at: now, text: '继续原任务，保持思考模式。' }
        }
      }
      save()
      record(sid, {
        effort: cl.effort,
        reason: (cls === 'simple' ? '简单/机械' : cls === 'complex' ? '复杂任务' : '普通开发') + ' → ' + cl.effort + (cl.clamped ? '（clamp）' : ''),
        clamped: cl.clamped,
        fallback: false,
      })
      try { onChange?.() } catch {}
    } catch {}
  }

  function needsThinkingHint(sess) {
    try {
      const msgs = sess.deriveMessages?.() ?? []
      if (!Array.isArray(msgs) || msgs.length === 0) return false
      const last = msgs[msgs.length - 1]
      if (!last || last.role !== 'tool') return false
      for (let i = msgs.length - 2; i >= 0; i--) {
        const m = msgs[i]
        if (m && m.role === 'assistant') {
          const blocks = Array.isArray(m.content) ? m.content : []
          return !blocks.some((b) => b && b.type === 'reasoning' && typeof b.text === 'string' && b.text.length > 0)
        }
      }
      return false
    } catch { return false }
  }

  function decoratePreStep(payload, decision) {
    try {
      if (!enabled()) return decision
      if (!decision || decision.kind !== 'enter' || !Array.isArray(decision.messages)) return decision
      const sid = payload?.agent?.session?.id
      const s = sid ? state.sessions[sid] : null
      if (!s || !s.pendingHint) return decision
      const now = Date.now()
      const hint = s.pendingHint
      s.pendingHint = null
      if (now - hint.at > HINT_TTL_MS) {
        touch(s)
        save()
        record(sid, { effort: null, reason: 'off→on 提示超时被丢弃，本轮未注入', clamped: false, fallback: true })
        return decision
      }
      s.lastHintAt = now
      save()
      const notice = userNotice(hint.text, '已切换为思考模式')
      const idx = decision.messages.findIndex((m) => m && m.source && m.source.kind === 'runtime-context')
      const messages = idx === -1
        ? [...decision.messages, notice]
        : [...decision.messages.slice(0, idx), notice, ...decision.messages.slice(idx)]
      return { ...decision, messages }
    } catch { return decision }
  }

  function agentForSession(sid) {
    try { const list = getAgents()?.list?.() ?? []; return list.find((a) => a && a.session?.id === sid) ?? null } catch { return null }
  }

  function budgetGatedNow() {
    try {
      if (cfg.workbuddyBudgetGate !== true) return false
      const limit = Number(cfg.workbuddyCreditSoftLimit) || 0
      if (limit <= 0) return false
      const res = typeof getBudgetGate === 'function' ? getBudgetGate() : null
      const credit = typeof res === 'number' ? res : Number(res?.credit) || 0
      return credit >= limit
    } catch { return false }
  }

  function applyMidTurnDecision(agent, sid, s, trigger, now) {
    const t = s.midTurn
    const sel = agent?.model?.current?.()
    if (!sel || !sel.provider || !sel.model) {
      pushDecision(t, { action: 'hold', effort: null, from: null, to: null, reason: '无模型选择，保持原档位', trigger }, { now, turnId: t.turnId, step: t.steps })
      save(); return
    }
    const entry = getEntry(sid, sel.provider, sel.model)
    if (!entry || !Array.isArray(entry.efforts) || entry.efforts.length === 0) {
      warm(sid, sel)
      pushDecision(t, { action: 'hold', effort: sel.reasoningEffort ?? null, from: sel.reasoningEffort ?? null, to: sel.reasoningEffort ?? null, reason: '模型档位缓存未就绪，保持原档位', trigger }, { now, turnId: t.turnId, step: t.steps })
      save(); return
    }
    const manualLocked = !!(s.manual && !autoUnlockEnabled())
    const decision = decideMidTurn({
      turn: t, cfg, currentEffort: sel.reasoningEffort ?? entry.defaultEffort ?? null,
      efforts: entry.efforts, trigger, now, budgetGated: budgetGatedNow(), manualLocked,
    })
    let clamped = false
    let wrote = false
    if (decision.action !== 'hold' && decision.effort) {
      const cl = clampEffort(decision.effort, entry.efforts)
      if (!cl) {
        decision.action = 'hold'
        decision.reason = '模型未声明可用档位，保持原档位'
      } else if (cl.effort === (sel.reasoningEffort ?? entry.defaultEffort ?? null)) {
        decision.action = 'hold'
        decision.reason = decision.reason + '（clamp 后档位未变）'
      } else {
        clamped = cl.clamped
        decision.effort = cl.effort
        decision.to = cl.effort
        try {
          wrote = writeSelection(agent, { provider: sel.provider, model: sel.model, reasoningEffort: cl.effort })
        } catch (error) {
          decision.action = 'hold'
          decision.reason = '写入失败，保持原档位：' + String(error && error.message ? error.message : error)
        }
      }
    }
    if (wrote) {
      if (decision.action === 'up') { t.escalations += 1; t.reasoningFails = 0 }
      if (decision.action === 'down') { t.deescalations += 1; t.consecutiveOk = 0 }
      t.lastMoveAt = now
      s.adapted = { provider: sel.provider, model: sel.model, reasoningEffort: decision.effort }
    }
    t.lastEvalStep = t.steps
    const e = pushDecision(t, decision, { now, turnId: t.turnId, step: t.steps })
    save()
    try {
      record(sid, {
        effort: e.effort ?? null,
        reason: '轮内[' + trigger + '] ' + e.action + '：' + e.reason,
        action: e.action, from: e.from, to: e.to,
        clamped,
        fallback: decision.action === 'hold' && !wrote,
        midTurn: true,
      })
    } catch {}
    return e
  }

  function onLoopGuardSignal(sid, agent) {
    try {
      if (!midTurnEnabled()) return
      const a = agent ?? agentForSession(sid)
      if (!a) return
      const s = session(sid)
      if (!s) return
      if (!s.midTurn || typeof s.midTurn !== 'object') s.midTurn = newTurnState()
      const t = s.midTurn
      const now = Date.now()
      t.lastLoopGuardAt = now
      recordOutcome(t, { ok: false, kind: 'reasoning' })
      t.recent[t.recent.length - 1] = { ok: false, kind: 'reasoning', loopGuard: true }
      applyMidTurnDecision(a, sid, s, 'loop-guard', now)
    } catch {}
  }

  function observeTool(exec, result, decision) {
    try {
      if (!midTurnEnabled()) return
      const agent = exec?.agent
      const sid = agent?.session?.id ?? agent?.session?.header?.id
      if (!sid || !agent) return
      const s = session(sid)
      if (!s) return
      if (!s.midTurn || typeof s.midTurn !== 'object') s.midTurn = newTurnState()
      const t = s.midTurn
      const now = Date.now()
      const outcome = classifyOutcome(result, decision)
      recordOutcome(t, outcome)
      try {
        const v = result?.value
        const out = v && typeof v === 'object' ? (v.stdout?.text ?? v.stdout ?? '') : ''
        const err = v && typeof v === 'object' ? (v.stderr?.text ?? v.stderr ?? '') : ''
        t.lastOutputSize = (typeof out === 'string' ? out.length : 0) + (typeof err === 'string' ? err.length : 0)
      } catch {}
      touch(s)
      let trigger = null
      if (outcome.kind === 'reasoning' && shouldEvaluate(t, cfg, 'reasoning-failure')) trigger = 'reasoning-failure'
      else if (shouldEvaluate(t, cfg, 'checkpoint')) trigger = 'checkpoint'
      if (!trigger) { save(); return }
      applyMidTurnDecision(agent, sid, s, trigger, now)
    } catch {}
  }

  function midTurnInfo(sid) {
    const s = sid ? state.sessions[sid] : null
    const t = s?.midTurn
    if (!t) return { enabled: midTurnEnabled(), steps: 0, last: null, log: [] }
    return {
      enabled: midTurnEnabled(),
      steps: t.steps,
      consecutiveOk: t.consecutiveOk,
      reasoningFails: t.reasoningFails,
      escalations: t.escalations,
      last: t.lastDecision ?? null,
      log: Array.isArray(t.log) ? t.log.slice(-5) : [],
    }
  }

  function setMidTurn(on) {
    state.midTurnOverride = on === true
    save()
    try { onChange?.() } catch {}
    return midTurnEnabled()
  }

  function setEnabled(on) {
    state.runtimeOverride = on === true
    if (!on) restoreAll()
    save()
    try { onChange?.() } catch {}
  }

  function clearOverride() {
    const was = enabled()
    state.runtimeOverride = null
    const now = enabled()
    if (was && !now) restoreAll()
    save()
    try { onChange?.() } catch {}
    return { enabled: now, source: source() }
  }

  function setAutoUnlock(on) {
    state.autoUnlockOverride = on === true
    for (const s of Object.values(state.sessions)) {
      s.lastDecision = null
      s.pendingHint = null
    }
    latestBySessionClear()
    save()
    try { onChange?.() } catch {}
    return autoUnlockEnabled()
  }

  function latestBySessionClear() {
    for (const k of Object.keys(latestBySession)) delete latestBySession[k]
  }

  function latest(sid) {
    if (sid && latestBySession[sid]) return latestBySession[sid]
    if (sid && state.sessions[sid]?.lastDecision) return state.sessions[sid].lastDecision
    const keys = Object.keys(latestBySession)
    return keys.length ? latestBySession[keys[keys.length - 1]] : null
  }

  function currentInfo() {
    return {
      enabled: enabled(),
      source: source(),
      autoUnlock: autoUnlockEnabled(),
      midTurn: midTurnEnabled(),
      sessions: Object.keys(state.sessions).length,
    }
  }

  return {
    enabled,
    setEnabled,
    clearOverride,
    setAutoUnlock,
    warm,
    onAgentCreated,
    onSessionEvent,
    onClaimed,
    decoratePreStep,
    observeTool,
    onLoopGuardSignal,
    midTurnInfo,
    setMidTurn,
    restoreAll,
    latest,
    currentInfo,
    _state: () => state,
    _cache: cache,
    _writeSelection: writeSelection,
  }
}

