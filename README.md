# Token管家 · token-thrift

给 dsh-go 用的省算力插件：少塞一些重复内容，少说一些废话，把用量看清楚。

## 功能

- **工具结果裁剪**：过长的工具输出只保留开头和结尾，中间标注省略字数并附全文位置；`ops_*`、`skill`、`read_image` 等结果保持原样。
- **简短输出规则**：在系统提示里加入一条轻量规则，回复更简洁。
- **用量统计**：面板展示今日输入输出、缓存命中、思考占比估算、近 7 天趋势与节省量，数据来自本地日志。
- **自适应思考档位**：按任务简单/普通/复杂自动选择思考档位，默认关闭。
- **轮内调档**：在同一轮任务中根据工具执行进展动态升降档，默认关闭。
- **切模型自动解锁**：开启后切换模型可恢复自动调档。

## 安装

```bash
dsh plugin --profile web add https://github.com/CSJeni/token-thrift.git
```

安装后重启引擎。输入框上方会出现「今日用量」胶囊，面板「Token管家」可在会话标签页和功能页打开。

## 使用

- 在面板点击「自适应思考」「轮内调档」「切模型自动解锁」开关即可启用或关闭。
- 面板下方有「压缩对话」（未安装 dsh-purge-community 时显示）和「刷新」按钮。
- 安装 dsh-purge-community 后，对话压缩由其接管，Token管家只保留裁剪、统计与调档。
- 想临时指定一轮档位，可在消息开头或单独一行写 `[effort: low]`、`[effort: max]`，写 `[effort: auto]` 解除手动锁定。
- 手动在模型选择器改过档位后，该会话会进入手动锁定，插件不再自动干预。

## 配置

一般无需手动修改，可在 dsh-go 的插件设置中调整。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `adaptiveReasoning` | `false` | 自适应思考总开关 |
| `adaptiveEffortSimple` | `low` | 简单任务档位 |
| `adaptiveEffortNormal` | `high` | 普通任务档位 |
| `adaptiveEffortComplex` | `max` | 复杂任务档位 |
| `adaptiveCacheTtlMs` | `600000` | 模型能力缓存有效期 |
| `adaptiveRetryMs` | `30000` | 模型能力查询重试间隔 |
| `adaptiveLoopGuardWindowMs` | `120000` | 循环保护窗口 |
| `adaptiveAutoUnlockOnModelSwitch` | `false` | 切模型自动解锁 |
| `midTurnAdaptive` | `false` | 轮内调档总开关 |
| `midTurnRejudgeEverySteps` | `5` | 每 N 步评估一次 |
| `midTurnEscalateOnReasoningFailure` | `true` | 推理性失败达阈值时升档 |
| `midTurnDeescalateOnSmoothStreak` | `3` | 连续顺利 N 步后降档 |
| `midTurnMaxEscalationsPerTurn` | `2` | 单轮最多升档次数 |
| `midTurnCooldownMs` | `120000` | 调档冷却时间 |
| `midTurnReasoningFailThreshold` | `3` | 推理性失败次数阈值 |
| `workbuddyBudgetGate` | `false` | WorkBuddy 预算门控 |
| `workbuddyCreditSoftLimit` | `0` | 当日积分软阈值（0 为不限） |
| `deferCompactToPurge` | `true` | 压缩交给 dsh-purge-community |
| `opsStructuredTrim` | `false` | ops 结构感知裁剪（保留项） |

面板开关状态保存在 `$DSH_HOME/dsh-go/token-thrift.adaptive.json`，优先级高于配置文件。

## 说明

- 用量与思考 token 为本地日志估算值，仅供参考；
- 插件只依赖 Node 内置模块；
- 适配 DSH `>=0.2.1-rc.2 <0.4.0-0`，当前版本 `0.6.1`。

欢迎 issue 和 PR。
