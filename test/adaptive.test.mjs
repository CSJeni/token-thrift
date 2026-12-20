import assert from 'node:assert/strict'
import { rmSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAdaptive, mergeConfig, classify, explainClassify, parseEffortMarker, clampEffort } from '../lib/adaptive.js'
import { textWeight, splitWeights } from '../lib/usage.js'

const homeRoot = '/tmp/tt-test-home'
rmSync(homeRoot, { recursive: true, force: true })
mkdirSync(homeRoot, { recursive: true })
let home = homeRoot + '/h0'
mkdirSync(home, { recursive: true })

const efforts = [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }]
let resolveImpl = async () => ({ reasoning: { efforts, defaultEffort: 'high' } })

const session = {
  id: 's1',
  messages: [],
  deriveMessages() { return this.messages },
}
let adaptive
const model = {
  cur: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  current() { return this.cur },
  select(sel) {
    this.cur = sel
    adaptive.onSessionEvent(session, { type: 'model/selection', data: sel })
  },
}
const agent = { session, model }
const llm = { resolveModelInfo: (p, m) => resolveImpl(p, m) }
const agents = { list: () => [agent] }

adaptive = createAdaptive({
  home,
  cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm,
  getAgents: () => agents,
  logger: { debug() {} },
  onChange: () => {},
})

const tick = () => new Promise((r) => setTimeout(r, 20))

// 1. classify
assert.equal(classify('把 README 里的错别字改一下，改文案'), 'simple')
assert.equal(classify('重启一下引擎，跑测试'), 'simple')
assert.equal(classify('实现一个缓存模块，写个插件接口'), 'normal')
assert.equal(classify('重构状态机，排查并发死锁的根因'), 'complex')

// 2. code block [effort] 不误判
assert.equal(parseEffortMarker('看这段代码\n\x60\x60\x60\n[effort: max]\n\x60\x60\x60\n然后呢'), null)
assert.equal(parseEffortMarker('[effort: low] 帮我改文案'), 'low')
assert.equal(parseEffortMarker('前言\n[effort: max]\n'), 'max')

// 3. clamp
assert.deepEqual(clampEffort('max', [{ id: 'off' }, { id: 'low' }, { id: 'high' }]), { effort: 'high', clamped: true })
assert.deepEqual(clampEffort('low', efforts), { effort: 'low', clamped: false })

// 4. cache warm + 简单降档
adaptive.onAgentCreated(agent)
await tick()
adaptive.onClaimed(agent, { source: { kind: 'user' }, content: [{ type: 'text', text: '改一下文案' }] })
assert.equal(model.cur.reasoningEffort, 'low')
assert.match(adaptive.latest('s1').reason, /简单/)

// 5. 复杂升档 + clamp（模型只有 off/low/high）
resolveImpl = async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }], defaultEffort: 'high' } })
const s2 = { id: 's2', messages: [], deriveMessages() { return this.messages } }
let adaptive2
const model2 = { cur: { provider: 'p', model: 'm2', reasoningEffort: 'low' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive2.onSessionEvent(s2, { type: 'model/selection', data: sel }) } }
const agent2 = { session: s2, model: model2 }
adaptive2 = createAdaptive({
  home: (home = homeRoot + '/h2'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm, getAgents: () => ({ list: () => [agent2] }), logger: { debug() {} }, onChange: () => {},
})
adaptive2.onAgentCreated(agent2)
await tick()
adaptive2.onClaimed(agent2, { source: { kind: 'user' }, content: [{ type: 'text', text: '重构状态机并排查并发死锁根因' }] })
assert.equal(model2.cur.reasoningEffort, 'high')
assert.equal(adaptive2.latest('s2').clamped, true)

// 6. 手动让路（模型选择器）
const manualModel = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive.onSessionEvent(session, { type: 'model/selection', data: sel }) } }
const manualAgent = { session, model: manualModel }
adaptive.onSessionEvent(session, { type: 'model/selection', data: { provider: 'p', model: 'm', reasoningEffort: 'high' } })
adaptive.onClaimed(manualAgent, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
assert.equal(manualModel.cur.reasoningEffort, 'high')
assert.match(adaptive.latest('s1').reason, /手动/)

// 7. 手动 [effort: max] 写入并锁定
adaptive.onClaimed(manualAgent, { source: { kind: 'user' }, content: [{ type: 'text', text: '[effort: max] 改文案' }] })
assert.equal(manualModel.cur.reasoningEffort, 'max')

// 8. 关闭开关恢复（无手动锁时恢复模型默认）
const s3 = { id: 's3', messages: [], deriveMessages() { return this.messages } }
let adaptive3
const model3 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive3.onSessionEvent(s3, { type: 'model/selection', data: sel }) } }
const agent3 = { session: s3, model: model3 }
adaptive3 = createAdaptive({
  home: (home = homeRoot + '/h3'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm, getAgents: () => ({ list: () => [agent3] }), logger: { debug() {} }, onChange: () => {},
})
adaptive3.onAgentCreated(agent3)
await tick()
adaptive3.onClaimed(agent3, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
assert.equal(model3.cur.reasoningEffort, 'low')
adaptive3.setEnabled(false)
assert.equal(model3.cur.reasoningEffort, undefined)
assert.equal(adaptive3.enabled(), false)

// 9. 缓存 miss 保持原档位
let release
const pending = new Promise((r) => { release = r })
const llmSlow = { resolveModelInfo: () => pending }
const s4 = { id: 's4', messages: [], deriveMessages() { return this.messages } }
let adaptive4
const model4 = { cur: { provider: 'p', model: 'slow', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive4.onSessionEvent(s4, { type: 'model/selection', data: sel }) } }
const agent4 = { session: s4, model: model4 }
adaptive4 = createAdaptive({
  home: (home = homeRoot + '/h4'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llmSlow, getAgents: () => ({ list: () => [agent4] }), logger: { debug() {} }, onChange: () => {},
})
adaptive4.onAgentCreated(agent4)
adaptive4.onClaimed(agent4, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
assert.equal(model4.cur.reasoningEffort, 'high')
assert.equal(adaptive4.latest('s4').fallback, true)
release({ reasoning: { efforts, defaultEffort: 'high' } })
await tick()
adaptive4.onClaimed(agent4, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
assert.equal(model4.cur.reasoningEffort, 'low')

// 10. loop-guard 切断时不抢档位
const s5 = { id: 's5', messages: [], deriveMessages() { return this.messages } }
let adaptive5
const model5 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'low' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive5.onSessionEvent(s5, { type: 'model/selection', data: sel }) } }
const agent5 = { session: s5, model: model5 }
adaptive5 = createAdaptive({
  home: (home = homeRoot + '/h5'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm, getAgents: () => ({ list: () => [agent5] }), logger: { debug() {} }, onChange: () => {},
})
adaptive5.onAgentCreated(agent5)
await tick()
adaptive5.onClaimed(agent5, { source: { kind: 'loop-guard' }, content: [{ type: 'text', text: '继续原任务' }] })
adaptive5.onClaimed(agent5, { source: { kind: 'user' }, content: [{ type: 'text', text: '重构状态机排查死锁' }] })
assert.equal(model5.cur.reasoningEffort, 'low')
assert.match(adaptive5.latest('s5').reason, /loop-guard/)

// 11. off→on 提示只注入一次
const s6 = { id: 's6', messages: [{ role: 'assistant', content: [{ type: 'text', text: '好的' }] }, { role: 'tool', content: [] }], deriveMessages() { return this.messages } }
let adaptive6
const model6 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'off' }, current() { return this.cur }, select(sel) { this.cur = sel; adaptive6.onSessionEvent(s6, { type: 'model/selection', data: sel }) } }
const agent6 = { session: s6, model: model6 }
adaptive6 = createAdaptive({
  home: (home = homeRoot + '/h6'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm, getAgents: () => ({ list: () => [agent6] }), logger: { debug() {} }, onChange: () => {},
})
adaptive6.onAgentCreated(agent6)
await tick()
adaptive6.onClaimed(agent6, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
assert.equal(model6.cur.reasoningEffort, 'low')
const d1 = adaptive6.decoratePreStep({ agent: agent6 }, { kind: 'enter', messages: [] })
assert.equal(d1.messages.length, 1)
assert.equal(d1.messages[0].role, 'user')
assert.match(d1.messages[0].content[0].text, /保持思考模式/)
const d2 = adaptive6.decoratePreStep({ agent: agent6 }, { kind: 'enter', messages: [] })
assert.equal(d2.messages.length, 0)

// 12. mergeConfig 单字段覆盖不丢默认
const merged = mergeConfig({ adaptiveReasoning: true })
assert.equal(merged.adaptiveReasoning, true)
assert.equal(merged.adaptiveEffortSimple, 'low')
assert.equal(merged.adaptiveEffortNormal, 'high')
assert.equal(merged.adaptiveEffortComplex, 'max')
assert.equal(merged.adaptiveCacheTtlMs, 600000)

// 13. 思考 token 加权估算
assert.ok(textWeight('中文') > textWeight('abcd'))
assert.ok(textWeight('const x = 1;') > textWeight('const x = 1'))
const w = splitWeights([{ type: 'reasoning', text: '思考内容' }, { type: 'text', text: 'answer' }])
assert.ok(w.rw > 0 && w.tw > 0)

// 14. 防抖：档位相同不重复写
let writes = 0
const s7 = { id: 's7', messages: [], deriveMessages() { return this.messages } }
let adaptive7
const model7 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'low' }, current() { return this.cur }, select(sel) { writes++; this.cur = sel; adaptive7.onSessionEvent(s7, { type: 'model/selection', data: sel }) } }
const agent7 = { session: s7, model: model7 }
adaptive7 = createAdaptive({
  home: (home = homeRoot + '/h7'), cfg: mergeConfig({ adaptiveReasoning: true }),
  getLlm: () => llm, getAgents: () => ({ list: () => [agent7] }), logger: { debug() {} }, onChange: () => {},
})
adaptive7.onAgentCreated(agent7)
await tick()
adaptive7.onClaimed(agent7, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
adaptive7.onClaimed(agent7, { source: { kind: 'user' }, content: [{ type: 'text', text: '再改一下文案' }] })
assert.equal(writes, 0)


// 15. [effort: max] 只本轮临时生效，不锁定后续
{
  resolveImpl = async () => ({ reasoning: { efforts, defaultEffort: 'high' } })
  const h = (home = homeRoot + '/h8')
  const s8 = { id: 's8', messages: [], deriveMessages() { return this.messages } }
  let a8
  const m8 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a8.onSessionEvent(s8, { type: 'model/selection', data: sel }) } }
  const g8 = { session: s8, model: m8 }
  a8 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g8] }), logger: { debug() {} }, onChange: () => {},
  })
  a8.onAgentCreated(g8)
  await tick()
  a8.onClaimed(g8, { source: { kind: 'user' }, content: [{ type: 'text', text: '[effort: max] 改文案' }] })
  assert.equal(m8.cur.reasoningEffort, 'max')
  assert.equal(a8.latest('s8').temporary, true)
  assert.equal(a8._state().sessions.s8.manual, null)
  a8.onClaimed(g8, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m8.cur.reasoningEffort, 'low')
}

// 16. 模型选择器手动改档才锁定；[effort: auto] 解锁
{
  const h = (home = homeRoot + '/h9')
  const s9 = { id: 's9', messages: [], deriveMessages() { return this.messages } }
  let a9
  const m9 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a9.onSessionEvent(s9, { type: 'model/selection', data: sel }) } }
  const g9 = { session: s9, model: m9 }
  a9 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g9] }), logger: { debug() {} }, onChange: () => {},
  })
  a9.onAgentCreated(g9)
  await tick()
  a9.onClaimed(g9, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m9.cur.reasoningEffort, 'low')
  m9.select({ provider: 'p', model: 'm', reasoningEffort: 'max' })
  assert.equal(a9._state().sessions.s9.manual.reasoningEffort, 'max')
  a9.onClaimed(g9, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m9.cur.reasoningEffort, 'max')
  assert.equal(a9.latest('s9').manual, true)
  a9.onClaimed(g9, { source: { kind: 'user' }, content: [{ type: 'text', text: '[effort: auto] 改文案' }] })
  assert.equal(a9._state().sessions.s9.manual, null)
  assert.equal(m9.cur.reasoningEffort, 'low')
}

// 17. 配置来源与清除运行时覆盖
{
  const h = (home = homeRoot + '/h10')
  const s10 = { id: 's10', messages: [], deriveMessages() { return this.messages } }
  let a10
  const m10 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a10.onSessionEvent(s10, { type: 'model/selection', data: sel }) } }
  const g10 = { session: s10, model: m10 }
  a10 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g10] }), logger: { debug() {} }, onChange: () => {},
  })
  a10.onAgentCreated(g10)
  await tick()
  assert.equal(a10.currentInfo().source, 'profile')
  a10.onClaimed(g10, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m10.cur.reasoningEffort, 'low')
  a10.setEnabled(false)
  assert.equal(a10.currentInfo().source, 'runtime')
  assert.equal(a10.currentInfo().enabled, false)
  assert.equal(m10.cur.reasoningEffort, undefined)
  const r = a10.clearOverride()
  assert.equal(r.source, 'profile')
  assert.equal(r.enabled, true)
  assert.equal(a10.currentInfo().source, 'profile')
  a10.onClaimed(g10, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m10.cur.reasoningEffort, 'low')
}

// 18. 仅代码默认时来源为 default
{
  const h = (home = homeRoot + '/h11')
  const a11 = createAdaptive({
    home: h, cfg: mergeConfig(undefined),
    getLlm: () => llm, getAgents: () => ({ list: () => [] }), logger: { debug() {} }, onChange: () => {},
  })
  assert.equal(a11.currentInfo().source, 'default')
  assert.equal(a11.enabled(), false)
}


// 19. 模型动态解锁开启：锁保留但不生效，切模型照常自适应
{
  resolveImpl = async () => ({ reasoning: { efforts, defaultEffort: 'high' } })
  const h = (home = homeRoot + '/h12')
  const s12 = { id: 's12', messages: [], deriveMessages() { return this.messages } }
  let a12
  const m12 = { cur: { provider: 'p', model: 'mA', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a12.onSessionEvent(s12, { type: 'model/selection', data: sel }) } }
  const g12 = { session: s12, model: m12 }
  a12 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true, adaptiveAutoUnlockOnModelSwitch: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g12] }), logger: { debug() {} }, onChange: () => {},
  })
  a12.onAgentCreated(g12)
  await tick()
  assert.equal(a12.currentInfo().autoUnlock, true)
  a12.onClaimed(g12, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m12.cur.reasoningEffort, 'low')
  // 同模型选择器改档：记下锁，但动态解锁开启时不强制生效
  m12.select({ provider: 'p', model: 'mA', reasoningEffort: 'max' })
  assert.equal(a12._state().sessions.s12.manual.reasoningEffort, 'max')
  assert.equal(m12.cur.reasoningEffort, 'max')
  a12.onClaimed(g12, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m12.cur.reasoningEffort, 'low')
  // 切模型：锁迁移到新模型但仍不生效，自适应接上
  m12.select({ provider: 'p', model: 'mB', reasoningEffort: 'high' })
  assert.equal(a12._state().sessions.s12.manual.model, 'mB')
  await tick()
  a12.onClaimed(g12, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m12.cur.reasoningEffort, 'low')
}

// 20. 模型动态解锁关闭：恢复所有会话锁定
{
  resolveImpl = async () => ({ reasoning: { efforts, defaultEffort: 'high' } })
  const h = (home = homeRoot + '/h13')
  const s13 = { id: 's13', messages: [], deriveMessages() { return this.messages } }
  let a13
  const m13 = { cur: { provider: 'p', model: 'mA', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a13.onSessionEvent(s13, { type: 'model/selection', data: sel }) } }
  const g13 = { session: s13, model: m13 }
  a13 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true, adaptiveAutoUnlockOnModelSwitch: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g13] }), logger: { debug() {} }, onChange: () => {},
  })
  a13.onAgentCreated(g13)
  await tick()
  // 动态解锁开启时手动改档，记录锁但不强制
  m13.select({ provider: 'p', model: 'mA', reasoningEffort: 'max' })
  a13.onClaimed(g13, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m13.cur.reasoningEffort, 'low')
  // 关闭动态解锁 → 所有会话锁定恢复生效
  a13.setAutoUnlock(false)
  assert.equal(a13.currentInfo().autoUnlock, false)
  a13.onClaimed(g13, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m13.cur.reasoningEffort, 'max')
  assert.equal(a13.latest('s13').manual, true)
  // 切模型时保留锁并迁移
  m13.select({ provider: 'p', model: 'mB', reasoningEffort: 'max' })
  a13.onClaimed(g13, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m13.cur.reasoningEffort, 'max')
}

// 21. 默认值：动态解锁默认关闭
{
  const h = (home = homeRoot + '/h14')
  const a14 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [] }), logger: { debug() {} }, onChange: () => {},
  })
  assert.equal(a14.currentInfo().autoUnlock, false)
  a14.setAutoUnlock(true)
  assert.equal(a14.currentInfo().autoUnlock, true)
  a14.setAutoUnlock(false)
  assert.equal(a14.currentInfo().autoUnlock, false)
}


// 22. 损坏的状态文件容错
{
  const h = homeRoot + '/h15'
  mkdirSync(join(h, 'dsh-go'), { recursive: true })
  writeFileSync(join(h, 'dsh-go', 'token-thrift.adaptive.json'), '{not json')
  let a15
  assert.doesNotThrow(() => {
    a15 = createAdaptive({
      home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
      getLlm: () => llm, getAgents: () => ({ list: () => [] }), logger: { debug() {} }, onChange: () => {},
    })
  })
  assert.equal(a15.enabled(), true)
}

// 23. 会话记录上限清理
{
  const h = homeRoot + '/h16'
  const a16 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [] }), logger: { debug() {} }, onChange: () => {},
  })
  for (let i = 0; i < 130; i++) {
    a16.onSessionEvent({ id: 'sess-' + i }, { type: 'user/message', data: { source: { kind: 'user' } } })
  }
  assert.ok(Object.keys(a16._state().sessions).length <= 100)
  assert.ok(Object.keys(a16._state().sessions).length > 0)
}

// 24. 模型切换后旧缓存失效并重新解析
{
  const h = homeRoot + '/h17'
  const calls = []
  const llmCount = { resolveModelInfo: async (p, m) => { calls.push(m); return { reasoning: { efforts, defaultEffort: 'high' } } } }
  const s17 = { id: 's17', messages: [], deriveMessages() { return this.messages } }
  let a17
  const m17 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'high' }, current() { return this.cur }, select(sel) { this.cur = sel; a17.onSessionEvent(s17, { type: 'model/selection', data: sel }) } }
  const g17 = { session: s17, model: m17 }
  a17 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llmCount, getAgents: () => ({ list: () => [g17] }), logger: { debug() {} }, onChange: () => {},
  })
  a17.onAgentCreated(g17)
  await tick()
  a17.onClaimed(g17, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m17.cur.reasoningEffort, 'low')
  m17.select({ provider: 'p', model: 'mB', reasoningEffort: 'high' })
  await tick()
  m17.select({ provider: 'p', model: 'm', reasoningEffort: 'high' })
  await tick()
  assert.equal(calls.filter((x) => x === 'm').length, 2)
  a17.onClaimed(g17, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m17.cur.reasoningEffort, 'low')
}

// 25. pendingHint 窗口放宽，超时丢弃有记录
{
  const h = homeRoot + '/h18'
  const msgs = [{ role: 'assistant', content: [{ type: 'text', text: '好的' }] }, { role: 'tool', content: [] }]
  const s18 = { id: 's18', messages: msgs, deriveMessages() { return this.messages } }
  let a18
  const m18 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'off' }, current() { return this.cur }, select(sel) { this.cur = sel; a18.onSessionEvent(s18, { type: 'model/selection', data: sel }) } }
  const g18 = { session: s18, model: m18 }
  a18 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g18] }), logger: { debug() {} }, onChange: () => {},
  })
  a18.onAgentCreated(g18)
  await tick()
  a18.onClaimed(g18, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  assert.equal(m18.cur.reasoningEffort, 'low')
  const st = a18._state().sessions.s18
  assert.ok(st.pendingHint)
  st.pendingHint.at = Date.now() - 120000
  const d = a18.decoratePreStep({ agent: g18 }, { kind: 'enter', messages: [] })
  assert.equal(d.messages.length, 1)
  m18.cur = { provider: 'p', model: 'm', reasoningEffort: 'off' }
  a18.onClaimed(g18, { source: { kind: 'user' }, content: [{ type: 'text', text: '改文案' }] })
  a18._state().sessions.s18.pendingHint.at = Date.now() - 20 * 60000
  const d2 = a18.decoratePreStep({ agent: g18 }, { kind: 'enter', messages: [] })
  assert.equal(d2.messages.length, 0)
  assert.match(a18.latest('s18').reason, /超时/)
}

// 26. ~~~ 围栏与大小写标记
assert.equal(parseEffortMarker('~~~\n[effort: max]\n~~~\n然后呢'), null)
assert.equal(parseEffortMarker('~~~js\n[effort: max]\n~~~'), null)
assert.equal(parseEffortMarker('[effort: max]\n~~~\nx\n~~~'), 'max')
assert.equal(parseEffortMarker('[EFFORT: Low] 改文案'), 'low')
assert.equal(parseEffortMarker('\x60\x60[effort: max]\x60\x60'), null)

// 27. tool-call 参数不计入正文权重
{
  const r0 = splitWeights([{ type: 'reasoning', text: '思' }, { type: 'text', text: '回' }])
  const r1 = splitWeights([{ type: 'reasoning', text: '思' }, { type: 'text', text: '回' }, { type: 'tool-call', arguments: '{"a":"' + 'x'.repeat(2000) + '"}' }])
  assert.equal(r0.tw, r1.tw)
  assert.equal(r1.rw, r0.rw)
}

// 28. loop-guard 窗口过后恢复自适应
{
  const h = homeRoot + '/h19'
  const s19 = { id: 's19', messages: [], deriveMessages() { return this.messages } }
  let a19
  const m19 = { cur: { provider: 'p', model: 'm', reasoningEffort: 'low' }, current() { return this.cur }, select(sel) { this.cur = sel; a19.onSessionEvent(s19, { type: 'model/selection', data: sel }) } }
  const g19 = { session: s19, model: m19 }
  a19 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: true }),
    getLlm: () => llm, getAgents: () => ({ list: () => [g19] }), logger: { debug() {} }, onChange: () => {},
  })
  a19.onAgentCreated(g19)
  await tick()
  a19.onClaimed(g19, { source: { kind: 'loop-guard' }, content: [{ type: 'text', text: '继续' }] })
  a19.onClaimed(g19, { source: { kind: 'user' }, content: [{ type: 'text', text: '重构状态机排查死锁' }] })
  assert.equal(m19.cur.reasoningEffort, 'low')
  a19._state().sessions.s19.loopGuardAt = Date.now() - 10 * 60000
  a19.onClaimed(g19, { source: { kind: 'user' }, content: [{ type: 'text', text: '重构状态机排查死锁' }] })
  assert.equal(m19.cur.reasoningEffort, 'max')
}

// 29. restoreAll 在 agents 未就绪时记录日志不崩
{
  const logs = []
  const h = homeRoot + '/h20'
  const a20 = createAdaptive({
    home: h, cfg: mergeConfig({ adaptiveReasoning: false }),
    getLlm: () => llm, getAgents: () => { throw new Error('agents not ready') },
    logger: { debug: (s) => logs.push(String(s)) }, onChange: () => {},
  })
  assert.doesNotThrow(() => a20.restoreAll())
  assert.ok(logs.some((l) => l.includes('restoreAll deferred')))
}


// 30. 分类启发式细化：改短/润色/精简判 simple，边界风险/修复思路判 complex
assert.equal(classify('帮我把这句话改短：“这个插件目前的配置已经验证完成，可以正常使用。”'), 'simple')
assert.equal(classify('读一下 token-thrift 的 package.json，用 3 条概括它的配置和依赖。'), 'normal')
assert.equal(classify('分析 token-thrift 自适应推理可能的 3 个边界风险，并给出修复思路。'), 'complex')
assert.equal(classify('把这句话润色一下，让它更自然'), 'simple')
assert.equal(classify('帮我精简这段文字'), 'simple')
assert.equal(classify('翻译短句：今天天气不错'), 'simple')
assert.equal(classify('只改一处：把变量名改成 value'), 'simple')
assert.equal(classify('分析一下这个函数的复杂度'), 'normal')
assert.equal(classify('分析一下这段日志的格式'), 'simple')
assert.equal(classify('```js\n// 分析边界风险，给出修复思路\nconsole.log(1)\n```\n这个片段有问题吗'), 'normal')
assert.equal(classify('读取 package.json 并概括字段'), 'simple')
assert.equal(classify('列出当前目录'), 'simple')
assert.equal(classify('看下有没有安全审计报告'), 'complex')
const r1 = explainClassify('帮我把这句话改短：“xxx”')
assert.equal(r1.level, 'simple')
assert.ok(r1.reasons.some((x) => /改短/.test(x)), 'reasons should mention 改短')
assert.ok(r1.stripped.includes('quote'))
const r2 = explainClassify('不要帮我排查原因，也不要去分析架构，只把报错文件名原样列出来')
assert.equal(r2.level, 'simple')
assert.ok(r2.stripped.includes('negation'))
const r3 = explainClassify('重构状态机，排查并发死锁的根因')
assert.equal(r3.level, 'complex')
assert.ok(r3.reasons.some((x) => /重构/.test(x)))
assert.deepEqual(r3.stripped, [])
const r4 = explainClassify('```js\nconsole.log(1)\n```')
assert.equal(r4.level, 'normal')
assert.ok(r4.stripped.includes('code'))


// 31. 否定词与限定说明不升 complex
assert.notEqual(classify('帮我分析一下这段日志的格式，只说明每行开头的时间戳和级别怎么排列，不要排查问题。'), 'complex')
assert.equal(classify('帮我分析一下这段日志的格式，只说明每行开头的时间戳和级别怎么排列，不要排查问题。'), 'normal')
assert.notEqual(classify('不要排查，给出修复思路'), 'complex')
assert.notEqual(classify('无需分析架构，只说明这个目录里有什么文件'), 'complex')
assert.notEqual(classify('只说明一下这个函数的参数'), 'complex')
assert.notEqual(classify('不要改代码，只列出问题'), 'complex')
assert.equal(classify('分析一下架构风险'), 'complex')
assert.equal(classify('安全审计这套接口'), 'complex')
assert.equal(classify('```js\n// 重构状态机排查死锁\nconsole.log(1)\n```\n翻译一下这段注释'), 'normal')
assert.equal(classify('```js\nconst a = 1\n```\n把这段说明翻译成英文'), 'normal')


// 32. 否定长宾语与引号内被引用文本
assert.equal(classify('不要帮我排查原因，也不要去分析架构，只把下面这段报错里的文件名原样列出来：Error: failed to open /tmp/a.js'), 'simple')
assert.equal(classify('把 README 标题“重构状态机与排查并发死锁”改成“并发问题排查”，只改这一处文案，不要动代码。'), 'simple')
assert.equal(classify('把“重构状态机排查并发死锁”翻译成英文'), 'simple')
assert.equal(classify('“分析架构风险”这句话怎么翻译'), 'simple')
assert.equal(classify('不要动代码，只列出问题'), 'simple')
assert.equal(classify('分析一下架构风险'), 'complex')
assert.equal(classify('重构状态机，排查并发死锁的根因'), 'complex')
assert.equal(classify('```js\n// 重构状态机排查死锁\nconsole.log(1)\n```\n翻译一下这段注释'), 'normal')

console.log('ALL ADAPTIVE TESTS PASSED (32 scenarios)')
