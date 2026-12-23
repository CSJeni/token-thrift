import assert from 'node:assert/strict'
import { rmSync, mkdirSync } from 'node:fs'
import { createAdaptive, mergeConfig } from '../lib/adaptive.js'
import { classifyFailure, classifyOutcome, decideMidTurn, newTurnState, recordOutcome, sanitizeTurn } from '../lib/midturn.js'

const homeRoot = '/tmp/tt-mid-home'
rmSync(homeRoot, { recursive: true, force: true })
mkdirSync(homeRoot, { recursive: true })
let home = homeRoot + '/h1'
mkdirSync(home, { recursive: true })
const efforts = [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }]
const llm = { resolveModelInfo: async () => ({ reasoning: { efforts, defaultEffort: 'high' } }) }
const tick = () => new Promise((r) => setTimeout(r, 20))

function mkAgent(id, effort = 'high', onSelect) {
  const session = { id, messages: [], deriveMessages() { return this.messages } }
  const model = { cur: { provider: 'p', model: 'm', reasoningEffort: effort }, current() { return this.cur }, select(sel) { this.cur = sel; if (onSelect) onSelect(sel) } }
  return { session, model, agent: { session, model } }
}

// 1. 失败分类
assert.equal(classifyFailure('AssertionError: expected 1 to be 2'), 'reasoning')
assert.equal(classifyFailure('TypeError: cannot read properties of undefined'), 'reasoning')
assert.equal(classifyFailure('ENOENT: no such file or directory'), 'environment')
assert.equal(classifyFailure('permission denied'), 'environment')
assert.equal(classifyFailure('fetch failed ECONNREFUSED'), 'environment')
assert.equal(classifyOutcome({ isError: true, content: [{ type: 'text', text: '测试失败' }] }).kind, 'reasoning')
assert.equal(classifyOutcome({ isError: false, value: { status: 'failed', stderr: { text: '路径不存在' } } }).ok, false)
assert.equal(classifyOutcome({ isError: false, value: { status: 'completed' } }).ok, true)

// 2. 决策纯逻辑：升/降/hold
{
  const cfg = mergeConfig({ midTurnAdaptive: true, midTurnCooldownMs: 0, midTurnReasoningFailThreshold: 2, midTurnDeescalateOnSmoothStreak: 3 })
  const t = newTurnState(); t.turnId = 1
  recordOutcome(t, { ok: true, kind: 'ok' }); recordOutcome(t, { ok: true, kind: 'ok' }); recordOutcome(t, { ok: true, kind: 'ok' })
  const d1 = decideMidTurn({ turn: t, cfg, currentEffort: 'high', efforts, trigger: 'checkpoint', now: 1000 })
  assert.equal(d1.action, 'down'); assert.equal(d1.effort, 'low')
  const t2 = newTurnState(); t2.turnId = 2
  recordOutcome(t2, { ok: false, kind: 'reasoning' }); recordOutcome(t2, { ok: false, kind: 'reasoning' })
  const d2 = decideMidTurn({ turn: t2, cfg, currentEffort: 'low', efforts, trigger: 'reasoning-failure', now: 1000 })
  assert.equal(d2.action, 'up'); assert.equal(d2.effort, 'high')
  const t3 = newTurnState(); recordOutcome(t3, { ok: false, kind: 'environment' }); recordOutcome(t3, { ok: false, kind: 'environment' })
  const d3 = decideMidTurn({ turn: t3, cfg, currentEffort: 'low', efforts, trigger: 'reasoning-failure', now: 1000 })
  assert.equal(d3.action, 'hold')
  const t4 = newTurnState(); recordOutcome(t4, { ok: true, kind: 'ok' }); recordOutcome(t4, { ok: true, kind: 'ok' }); recordOutcome(t4, { ok: true, kind: 'ok' })
  const d4 = decideMidTurn({ turn: t4, cfg, currentEffort: 'high', efforts, trigger: 'checkpoint', now: 1000, budgetGated: false, manualLocked: true })
  assert.equal(d4.action, 'hold'); assert.match(d4.reason, /手动锁定/)
  const t5 = newTurnState(); recordOutcome(t5, { ok: false, kind: 'reasoning' }); recordOutcome(t5, { ok: false, kind: 'reasoning' })
  const d5 = decideMidTurn({ turn: t5, cfg, currentEffort: 'low', efforts, trigger: 'reasoning-failure', now: 1000, budgetGated: true })
  assert.equal(d5.action, 'hold'); assert.match(d5.reason, /预算门控/)
  const t6 = newTurnState(); recordOutcome(t6, { ok: false, kind: 'reasoning' }); recordOutcome(t6, { ok: false, kind: 'reasoning' })
  const d6 = decideMidTurn({ turn: t6, cfg, currentEffort: 'max', efforts, trigger: 'reasoning-failure', now: 1000 })
  assert.equal(d6.action, 'hold'); assert.match(d6.reason, /最高档位/)
  const t7 = newTurnState(); recordOutcome(t7, { ok: false, kind: 'reasoning' }); recordOutcome(t7, { ok: false, kind: 'reasoning' })
  const d7 = decideMidTurn({ turn: t7, cfg, currentEffort: 'low', efforts, trigger: 'reasoning-failure', now: 1000 })
  t7.lastMoveAt = 1000; t7.reasoningFails = 2
  const d8 = decideMidTurn({ turn: t7, cfg: mergeConfig({ midTurnAdaptive: true, midTurnCooldownMs: 120000, midTurnReasoningFailThreshold: 2 }), currentEffort: 'low', efforts, trigger: 'reasoning-failure', now: 1000 + 60000 })
  assert.equal(d8.action, 'hold'); assert.match(d8.reason, /冷却/)
}

// 3. 集成：同 turn 内 up/down 并实际写入 reasoningEffort
let adaptive
{
  const { agent, model } = mkAgent('mt1', 'high', (sel) => adaptive.onSessionEvent(agent.session, { type: 'model/selection', data: sel }))
  adaptive = createAdaptive({ home, cfg: mergeConfig({ adaptiveReasoning: true, midTurnAdaptive: true, midTurnRejudgeEverySteps: 2, midTurnDeescalateOnSmoothStreak: 2, midTurnCooldownMs: 0, midTurnReasoningFailThreshold: 2 }), getLlm: () => llm, getAgents: () => ({ list: () => [agent] }), logger: { debug() {} }, onChange: () => {} })
  adaptive.onAgentCreated(agent)
  await tick()
  adaptive.onSessionEvent(agent.session, { type: 'turn/start', data: { turn: 1 } })
  const ok = { isError: false, content: [{ type: 'text', text: 'ok' }] }
  adaptive.observeTool({ name: 'bash', agent }, ok, { kind: 'accept' })
  adaptive.observeTool({ name: 'bash', agent }, ok, { kind: 'accept' })
  assert.equal(model.cur.reasoningEffort, 'low', '连续顺利应降档')
  assert.equal(adaptive.midTurnInfo('mt1').last.action, 'down')
  const fail = { isError: true, content: [{ type: 'text', text: 'AssertionError: expected 1 to be 2' }] }
  adaptive.observeTool({ name: 'bash', agent }, fail, { kind: 'accept' })
  adaptive.observeTool({ name: 'bash', agent }, fail, { kind: 'accept' })
  assert.equal(model.cur.reasoningEffort, 'high', '推理性失败应升档')
  assert.equal(adaptive.midTurnInfo('mt1').last.action, 'up')
  // 环境性失败不升档
  const before = model.cur.reasoningEffort
  const envFail = { isError: true, content: [{ type: 'text', text: 'ENOENT: no such file' }] }
  adaptive.observeTool({ name: 'bash', agent }, envFail, { kind: 'accept' })
  adaptive.observeTool({ name: 'bash', agent }, envFail, { kind: 'accept' })
  assert.equal(model.cur.reasoningEffort, before)
  assert.ok(adaptive.midTurnInfo('mt1').log.length >= 2)
}

// 4. 默认关闭：不观察不写 selection
{
  home = homeRoot + '/h2'; mkdirSync(home, { recursive: true })
  let a2
  const { agent, model } = mkAgent('mt2', 'high', (sel) => a2.onSessionEvent(agent.session, { type: 'model/selection', data: sel }))
  a2 = createAdaptive({ home, cfg: mergeConfig({ adaptiveReasoning: true }), getLlm: () => llm, getAgents: () => ({ list: () => [agent] }), logger: { debug() {} }, onChange: () => {} })
  a2.onAgentCreated(agent); await tick()
  a2.observeTool({ name: 'bash', agent }, { isError: true, content: [{ type: 'text', text: 'AssertionError' }] }, { kind: 'accept' })
  a2.observeTool({ name: 'bash', agent }, { isError: true, content: [{ type: 'text', text: 'AssertionError' }] }, { kind: 'accept' })
  assert.equal(model.cur.reasoningEffort, 'high')
  assert.equal(a2.midTurnInfo('mt2').steps, 0)
}

// 5. loop-guard 信号接入 + 预算门控 + 手动锁定
{
  home = homeRoot + '/h3'; mkdirSync(home, { recursive: true })
  let a3
  const { agent, model } = mkAgent('mt3', 'low', (sel) => a3.onSessionEvent(agent.session, { type: 'model/selection', data: sel }))
  a3 = createAdaptive({ home, cfg: mergeConfig({ adaptiveReasoning: true, midTurnAdaptive: true, midTurnCooldownMs: 0, midTurnReasoningFailThreshold: 1 }), getLlm: () => llm, getAgents: () => ({ list: () => [agent] }), logger: { debug() {} }, onChange: () => {} })
  a3.onAgentCreated(agent); await tick()
  a3.onLoopGuardSignal('mt3', agent)
  assert.equal(model.cur.reasoningEffort, 'high', 'loop-guard 触发推理性失败升档')
  assert.equal(a3.midTurnInfo('mt3').last.action, 'up')
}

// 6. sanitizeTurn 容错
assert.equal(sanitizeTurn(null).steps, 0)
assert.equal(sanitizeTurn({ steps: 'x', recent: 'bad' }).recent.length, 0)
assert.equal(mergeConfig({}).midTurnAdaptive, false)
console.log('MIDTURN TESTS PASSED')