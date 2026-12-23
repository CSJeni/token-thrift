import assert from 'node:assert/strict'
import { rmSync, mkdirSync } from 'node:fs'

process.env.DSH_HOME = '/tmp/tt-int-home'
rmSync(process.env.DSH_HOME, { recursive: true, force: true })
mkdirSync(process.env.DSH_HOME, { recursive: true })
const { apply } = await import('../lib/index.js')

const handlers = {}
const services = {}
const strips = []
const panels = []
let promptSection = null
const ctx = {
  on(name, fn) { handlers[name] = fn; return () => {} },
  effect(fn) { try { fn() } catch {} return () => {} },
  get(name) { return services[name] },
  logger: { debug() {}, warn() {} },
  inject(deps, cb) {
    const sub = { dshGo: {
      strip(id, fn) { strips.push({ id, fn }) },
      panel(id, def) { panels.push({ id, def }) },
    }, systemPrompt: { section(s) { promptSection = s } } }
    cb(sub)
  },
}
const llm = { resolveModelInfo: async () => ({ reasoning: { efforts: [{ id: 'off' }, { id: 'low' }, { id: 'high' }, { id: 'max' }], defaultEffort: 'high' } }) }
const session = { id: 'sess-1', messages: [], deriveMessages() { return this.messages } }
let adaptiveRef = null
const model = {
  cur: { provider: 'p', model: 'm', reasoningEffort: 'high' },
  current() { return this.cur },
  select(sel) { this.cur = sel },
}
const agent = { session, model }
services.llm = llm
services.agents = { list: () => [agent] }
apply(ctx, { adaptiveReasoning: true })
assert.ok(handlers['agent/inbox/claimed'])
assert.ok(handlers['agent/pre-step'])
assert.ok(handlers['session/event'])
assert.ok(handlers['tools/post-execute'])
assert.ok(promptSection && promptSection.name === 'token-thrift-brief')

// simulate created + claimed simple message
handlers['agent/created']({ agent })
await new Promise(r => setTimeout(r, 20))
handlers['agent/inbox/claimed']({ agent, message: { source: { kind: 'user' }, content: [{ type: 'text', text: '改一下文案' }] } })
assert.equal(model.cur.reasoningEffort, 'low')

// panel renders
const p = panels[0]
const view = p.def.view({ sessionId: 'sess-1' }, { locale: 'zh-CN' })
assert.equal(view.type, 'stack')
// 开关改为紧凑列表行，按钮区只保留压缩/刷新两个小按钮
const listBlock = view.children.find((c) => c.type === 'list')
assert.ok(listBlock && listBlock.items && listBlock.items.$, '开关区应为 list 组件并绑定 data.switchRows')
const actionBlocks = view.children.filter((c) => c.type === 'actions')
assert.equal(actionBlocks.length, 1, '按钮区只应有一排 actions')
assert.ok(actionBlocks[0].items && actionBlocks[0].items.$, '按钮项应绑定 data.quickActions')
assert.equal(view.children.filter((c) => c.type === 'actions').length, 1, '不应出现多排大按钮堆叠')
assert.ok(view.title.includes('0.6.0'))
let data = null
const cancel = p.def.data({ sessionId: 'sess-1' }, (d) => { data = d })
assert.ok(data)
assert.ok('think' in data && 'adaptiveEffort' in data && 'skippedOps' in data)
cancel()

// ops skip
const decision = await handlers['tools/post-execute'](
  { name: 'ops_bash', callId: 'c1', agent: { session } },
  { content: [{ type: 'text', text: 'x'.repeat(20000) }] },
  async () => ({ kind: 'accept' }),
)
assert.equal(decision.kind, 'accept')
assert.equal(decision.content, undefined)
// normal tool clipped
const d2 = await handlers['tools/post-execute'](
  { name: 'bash', callId: 'c2', agent: { session } },
  { content: [{ type: 'text', text: 'y'.repeat(20000) }] },
  async () => ({ kind: 'accept' }),
)
assert.ok(d2.content[0].text.includes('省略'))
assert.ok('adaptiveSource' in data && 'adaptiveState' in data)
assert.ok('midTurnState' in data && 'midTurnLast' in data && 'midTurnSteps' in data)
assert.equal(typeof data.autoUnlockState, 'string')
assert.equal(typeof data.autoUnlockLabel, 'string')
assert.equal(p.def.actions.clearOverride, undefined)
assert.ok(typeof p.def.actions.toggleAdaptive === 'function')
assert.ok(typeof p.def.actions.toggleAutoUnlock === 'function')
assert.equal(p.def.actions.toggleAutoUnlock().refresh, true)

// ops alias skip + utf-8/emoji clip integrity
const d3 = await handlers['tools/post-execute'](
  { name: 'ops_read_files', callId: 'c3', agent: { session } },
  { content: [{ type: 'text', text: 'z'.repeat(20000) }] },
  async () => ({ kind: 'accept' }),
)
assert.equal(d3.content, undefined)
const emoji = '😀'.repeat(9000)
const d4 = await handlers['tools/post-execute'](
  { name: 'bash', callId: 'c4', agent: { session } },
  { content: [{ type: 'text', text: emoji }] },
  async () => ({ kind: 'accept' }),
)
assert.ok(d4.content[0].text.includes('省略'))
assert.ok(!d4.content[0].text.includes('\uFFFD'))
// plain text preserved when under budget
const d5 = await handlers['tools/post-execute'](
  { name: 'bash', callId: 'c5', agent: { session } },
  { content: [{ type: 'text', text: 'short output' }] },
  async () => ({ kind: 'accept' }),
)
assert.equal(d5.content, undefined)
// compact action returns valid command effect
assert.equal(p.def.actions.compact().command, 'compact')
// panel data emits expected keys
let data2 = null
const cancel2 = p.def.data({ sessionId: 'sess-1' }, (d) => { data2 = d })
assert.ok(Array.isArray(data2.dayLabels) && Array.isArray(data2.outSeries) && Array.isArray(data2.inSeries))
cancel2()
// mid-turn 默认关闭：面板开关可切
assert.ok(typeof p.def.actions.toggleMidTurn === 'function')
// 刷新动作：toast + refresh 标记 + 重新拉取
assert.equal(typeof p.def.actions.refresh, 'function')
const rr = p.def.actions.refresh()
assert.equal(rr.refresh, true); assert.equal(rr.toast, '已刷新')
assert.equal(data2.midTurnState, '关闭')
// 开关行与快捷按钮
const titles = data2.switchRows.map((r) => r.title)
assert.deepEqual(titles, ['自适应思考', '轮内调档', '切模型自动解锁'])
assert.deepEqual(data2.quickActions.map((a) => a.action), ['compact', 'refresh'])
assert.equal(data2.quickActions.length, 2)
// purge 激活时压缩按钮隐藏
globalThis.__dshPurgePrepareAssemble = () => {}
let data3 = null; const c3 = p.def.data({ sessionId: 'sess-1' }, (d) => { data3 = d }); c3()
assert.deepEqual(data3.quickActions.map((a) => a.action), ['refresh'])
assert.ok(data3.tipText.includes('dsh-purge-community'))
delete globalThis.__dshPurgePrepareAssemble
// 联动：先开 mid-turn，再关自适应思考，mid-turn 随之停用且不能单独开；重开自适应后恢复
const rd = () => { let d; const c = p.def.data({ sessionId: 'sess-1' }, (x) => { d = x }); c(); return d }
assert.ok(p.def.actions.toggleMidTurn().toast.includes('已开启'))
assert.equal(rd().midTurnState, '开启')
p.def.actions.toggleAdaptive()
let dOff = rd()
assert.equal(dOff.adaptiveState, '关闭')
assert.equal(dOff.midTurnState, '关闭', '自适应思考关闭时 mid-turn 联动关闭')
assert.equal(dOff.switchRows.find((r) => r.title === '轮内调档').subtitle, '需先开启自适应思考')
assert.ok(p.def.actions.toggleMidTurn().toast.includes('先开启自适应思考'))
assert.equal(rd().midTurnState, '关闭', '自适应关闭时 mid-turn 不能单独开启')
p.def.actions.toggleAdaptive()
assert.equal(rd().adaptiveState, '开启')
assert.equal(rd().midTurnState, '开启', '重新开启自适应后恢复 mid-turn 原状态')
assert.ok(p.def.actions.toggleMidTurn().toast.includes('已关闭'))
console.log('INTEGRATION OK')

