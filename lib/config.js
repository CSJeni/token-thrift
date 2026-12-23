// 配置 schema：dsh-go App 原生设置页读取插件模块导出的 Config（需 schemastery 且支持 toJSON）。
// 插件以 link: 方式装在 profile 外，不一定能直接解析宿主的 @deepseek-ai/schemastery，
// 这里依次从环境变量、宿主进程参数、常见安装路径同步兜底查找。
import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

function loadSchemastery() {
  try {
    const mod = createRequire(import.meta.url)('@deepseek-ai/schemastery')
    if (mod?.object) return mod
    if (mod?.default?.object) return mod.default
  } catch {}
  const dirs = []
  if (process.env.DSH_HOST_NODE_MODULES) dirs.push(process.env.DSH_HOST_NODE_MODULES)
  for (const arg of process.argv) {
    if (!arg || arg.startsWith('-')) continue
    try {
      const href = arg.startsWith('file:') ? arg : pathToFileURL(arg).href
      const req = createRequire(href)
      const pkg = req.resolve('@deepseek-ai/schemastery/package.json')
      dirs.push(join(pkg, '..', '..', '..'))
    } catch {}
  }
  dirs.push('/opt/dsh/node_modules', '/usr/local/lib/node_modules', '/usr/lib/node_modules')
  for (const dir of dirs) {
    const base = join(dir, '@deepseek-ai', 'schemastery')
    if (!existsSync(join(base, 'package.json'))) continue
    try {
      const mod = createRequire(import.meta.url)(join(base, 'lib', 'index.cjs'))
      if (mod?.object) return mod
      if (mod?.default?.object) return mod.default
    } catch {}
  }
  return null
}

const Schema = loadSchemastery()
const EFFORTS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function makeConfig() {
  const effort = (def, desc) => Schema.union(EFFORTS.map((v) => Schema.const(v))).default(def).description(desc)
  return Schema.object({
    adaptiveReasoning: Schema.boolean().default(false).description('自适应思考档位总开关（默认关闭）'),
    adaptiveEffortSimple: effort('low', '简单任务的思考档位'),
    adaptiveEffortNormal: effort('high', '普通任务的思考档位'),
    adaptiveEffortComplex: effort('max', '复杂任务的思考档位'),
    adaptiveCacheTtlMs: Schema.number().default(600000).description('模型能力缓存有效期（毫秒）'),
    adaptiveRetryMs: Schema.number().default(30000).description('查询失败重试间隔（毫秒）'),
    adaptiveLoopGuardWindowMs: Schema.number().default(120000).description('循环保护窗口（毫秒）'),
    adaptiveAutoUnlockOnModelSwitch: Schema.boolean().default(false).description('模型动态解锁：开启时解除所有会话手动锁定，关闭时恢复'),
    midTurnAdaptive: Schema.boolean().default(false).description('mid-turn 轮次内动态思考档位总开关（默认关闭）'),
    midTurnRejudgeEverySteps: Schema.number().default(5).description('每 N 步工具执行触发一次 mid-turn 评估'),
    midTurnEscalateOnReasoningFailure: Schema.boolean().default(true).description('推理性失败连续达到阈值时升一档'),
    midTurnDeescalateOnSmoothStreak: Schema.number().default(3).description('连续顺利 N 步后降一档'),
    midTurnMaxEscalationsPerTurn: Schema.number().default(2).description('单 turn 最大升档次数'),
    midTurnCooldownMs: Schema.number().default(120000).description('mid-turn 调档冷却（毫秒），对接循环守护窗口'),
    midTurnReasoningFailThreshold: Schema.number().default(2).description('推理性失败连续次数阈值'),
    workbuddyBudgetGate: Schema.boolean().default(false).description('WorkBuddy 预算门控：接近阈值时禁止升档'),
    workbuddyCreditSoftLimit: Schema.number().default(0).description('WorkBuddy 当日积分软阈值（0=不限）'),
    deferCompactToPurge: Schema.boolean().default(true).description('压缩对话交给 dsh-purge-community 主导，避免重复压缩'),
    opsStructuredTrim: Schema.boolean().default(false).description('ops 结构感知裁剪（保留项，默认关闭）'),
  }).description('Token管家设置：改完保存即写入配置并生效。')
}

export const Config = Schema ? makeConfig() : undefined
