# Token管家 · token-thrift

> 给 dsh-go 用的省算力插件。不抢戏，但在该省的地方帮你省下来。

用 dsh-go 聊得多了，token 就慢慢变成了一个需要认真对待的东西：工具输出越来越长，回复越来越啰嗦，思考档位却一直卡在最高。这个插件做的，就是把这些日常里最容易浪费的地方顺手收拾一下。

装好之后，输入框上面会多一个「今日用量」小胶囊，点开是面板；没有弹窗，没有额外操作，平时照常聊天就行。

## 它会做什么

**把过长的工具输出收一收**：读一个大文件、跑一段很长命令之后，结果里只留开头和结尾，中间注明省略了多少字，并给出全文位置。想细看的时候随时能翻出来，不想看的时候也不用每轮都把它们塞回上下文。`ops_*` 系列工具、`skill`、`read_image` 这类结果保持原样，不裁。

**让回复短一点**：在系统提示里加一条很轻的规则——只给结论、不复述问题、独立调用并行。不会改变模型能力，只是少说点废话。

**把用量看清楚**：面板里有今日的输入输出、缓存命中、思考占比估算、近 7 天的曲线，还有节省了多少。数据是从本地会话日志里读的，增量刷新，不额外请求任何网络。

**思考档位跟着任务走**：简单的事降一档，复杂的事升回来。默认关着，想用的时候在面板点一下「开启自适应思考」就行。

## 安装

在 dsh-go 里装：

```bash
dsh plugin --profile web add https://github.com/CSJeni/token-thrift.git
```

装完重启一次引擎。再打开会话，输入框上方出现「今日用量」胶囊，面板「Token管家」在会话标签页和功能页都能找到。

## 面板里有什么

面板顶上是几个关键数字：今日输出、今日输入、缓存命中、思考（估算）和正文输出。往下是近 7 天的输入/输出柱状图，再下面是今日/7 天的请求数、会话数、节省量和积分。

最下面一块是自适应思考的状态：现在开没开、配置从哪来、当前档位、上一轮为什么这么选、有没有被 clamp 或回退、模型动态解锁的状态，以及跳过了多少次 ops 裁剪。

底下四个按钮：开启/关闭自适应思考、开启/关闭模型动态解锁、压缩对话、刷新。点完状态会立即更新，不用再手动刷新。

## 自适应思考怎么用

打开开关之后，插件会按消息内容判断这次大概是简单、普通还是复杂，然后从模型支持的档位里挑一个合适的。你在模型选择器里手动改过模型或档位的话，会记为这个会话的手动锁定，插件就退到一边不再插手。

想临时指定一轮，在消息开头或单独一行写 `[effort: low]`、`[effort: max]` 这类标记就行，只对当轮有效。写 `[effort: auto]` 可以解除手动锁定，回到自动。标记不区分大小写，代码块和行内代码里的不会被当成标记。

如果开了「模型动态解锁」，之前的手动锁定会暂时失效，切模型后照常自适应；关掉后锁会重新生效。

有两个小细节值得一提：`loop-guard` 刚触发的那一小段时间（默认两分钟），插件不会抢着改档，也不会往上升；而从 `off` 切到思考档位、且上一条 assistant 消息缺思考块时，会补一句「继续原任务，保持思考模式。」，避免历史里缺了思考块导致请求出错。这句提示在 10 分钟内有效，过期丢了也会在「最近决策」里留个记录。

## 配置

一般不用碰文件。在 dsh-go 的插件-设置里改就行，保存后立即生效。

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `adaptiveReasoning` | `false` | 自适应思考总开关 |
| `adaptiveEffortSimple` | `low` | 简单任务的档位 |
| `adaptiveEffortNormal` | `high` | 普通任务的档位 |
| `adaptiveEffortComplex` | `max` | 复杂任务的档位 |
| `adaptiveCacheTtlMs` | `600000` | 模型能力缓存多久过期 |
| `adaptiveRetryMs` | `30000` | 查模型能力失败后多久重试 |
| `adaptiveLoopGuardWindowMs` | `120000` | loop-guard 触发后多久内不抢档 |
| `adaptiveAutoUnlockOnModelSwitch` | `false` | 模型动态解锁开关（面板也能切） |
| `midTurnAdaptive` | `false` | mid-turn 轮次内动态调档总开关（默认关闭，可回滚） |
| `midTurnRejudgeEverySteps` | `5` | 每 N 步工具执行触发一次 mid-turn 评估 |
| `midTurnEscalateOnReasoningFailure` | `true` | 推理性失败连续达阈值时升一档 |
| `midTurnDeescalateOnSmoothStreak` | `3` | 连续顺利 N 步后降一档 |
| `midTurnMaxEscalationsPerTurn` | `2` | 单 turn 最大升档次数 |
| `midTurnCooldownMs` | `120000` | mid-turn 调档冷却，对接循环守护窗口 |
| `midTurnReasoningFailThreshold` | `2` | 推理性失败连续次数阈值 |
| `workbuddyBudgetGate` | `false` | WorkBuddy 预算门控：接近阈值时禁止升档 |
| `workbuddyCreditSoftLimit` | `0` | WorkBuddy 当日积分软阈值（0=不限） |
| `deferCompactToPurge` | `true` | 压缩对话交给 dsh-purge-community 主导 |
| `opsStructuredTrim` | `false` | ops 结构感知裁剪保留项（默认关闭，不做） |

在 profile 配置里只写要改的键就可以，没写的会用默认值补上。

面板里的开关会记成运行时覆盖，存在 `$DSH_HOME/dsh-go/token-thrift.adaptive.json` 里，优先级比配置文件高。点「关闭自适应思考」会顺手清掉这条覆盖，回到配置文件或代码默认的值。

## mid-turn 轮次内动态调档（0.5.0 新增，默认关闭）

打开 `midTurnAdaptive` 或面板「开启 mid-turn 调档」后，插件在 `tools/post-execute` 以只读观察者记录当前 turn 的执行进展：步数、最近 8 步成功/失败、推理性失败（逻辑/类型/断言/测试失败）与环境性失败（路径/权限/网络等）分类、连续成功步数，以及 ops_* 输出规模。

检查点：每 `midTurnRejudgeEverySteps`（默认 5）步评估一次；推理性失败连续达到 `midTurnReasoningFailThreshold`（默认 2）次时触发；不确定时默认 hold。

决策：卡住且属推理性失败 → 升一档；连续顺利且当前档位偏高 → 降一档；环境性失败不升档；每次最多移动一档；沿用模型能力查询与 clamp，不写入模型不支持的档位。

保护：单 turn 最多升档 `midTurnMaxEscalationsPerTurn`（默认 2）次；冷却 `midTurnCooldownMs`（默认 120000，可对接循环守护窗口）；手动锁定会话不自动干预；每次决策写入会话状态与「最近决策」，面板可见。

联动：
- 循环守护：loop-guard 事件作为推理性失败信号接入状态机，窗口可配置；
- WorkBuddy：读取当日积分，`workbuddyBudgetGate` 开启且达到 `workbuddyCreditSoftLimit` 时禁止升档；
- dsh-purge-community：压缩/上下文清理由 purge 主导；检测到 purge 激活时面板「压缩对话」不再重复触发，Token管家只负责裁剪、统计、调档与展示；
- dsh-ops：默认继续跳过裁剪 ops_*，只用其错误状态、输出规模、是否退化作为只读信号；`opsStructuredTrim` 为后续可选，默认关闭。

## 几个私心

工具输出只留头尾，是为了不让读过的长内容反复变成下一轮的输入；
回复规则写得很短，是怕它自己变成一种负担；
用量统计只读本地日志，不碰网络，也不上传任何东西；
自适应默认关闭，是因为每个人对思考档位的偏好不一样，这事得自己说了算。

## 验证一下

- 输入框上方能看到「今日用量」胶囊，点开面板有数据；
- 让它读一个大文件，结果里出现 `[... 省略 N 字符；...]`，并且能看到全文的位置；
- 在面板点「开启自适应思考」，发一句简单的话（比如「列出当前目录」），「最近决策」显示 simple → `low`；再发一句复杂的，显示 complex → `max`；
- 关闭自适应思考，之前被改动的档位恢复原样。

跑自动化测试：

```bash
cd ~/.dsh/dsh-go/plugins/token-thrift
npm test
```

会看到 `ALL ADAPTIVE TESTS PASSED (32 scenarios)`、`MIDTURN TESTS PASSED` 和 `INTEGRATION OK`。

## 一点说明

- 用量和思考 token 都是基于本地日志的估算，数字用来参考趋势，不是账单；
- 插件只依赖 Node 内置模块，不需要额外安装东西；
- 适配 DSH `>=0.2.1-rc.2 <0.4.0-0`，当前版本 `0.5.0`；
- 运行时状态文件坏了不会影响聊天，插件会自动重建；会话记录也会自动清理，不会越攒越多。

欢迎 issue 和 PR，觉得好用的话点个 star 更好。