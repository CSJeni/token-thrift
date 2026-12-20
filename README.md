# token-thrift（Token管家）

基于 dsh-go 的省算力插件：裁剪超长工具输出、精简回复、统计用量、按任务复杂度自适应调整思考档位。

## 功能

- **工具结果裁剪（省输入）**：超长工具输出只保留头部+尾部，中间标记省略字符数；全文存入 spill，可在提示路径里查看。跳过 `skill`、`read_image`、`ask_user_question`、`list_subagent_models` 和 `ops_*`。
- **精简输出**：向系统提示注入简短规则，要求只给结论、不重复、独立工具调用并行。
- **用量面板**：统计每日输入/输出/缓存命中/思考估算/节省量，展示近 7 天柱状图；支持开启/关闭自适应思考、模型动态解锁、压缩对话、刷新，状态变化后面板即时刷新。
- **自适应思考档位**：按消息复杂度分为 simple / normal / complex，自动选择对应档位；支持 `[effort: xxx]` 本轮临时指定、`[effort: auto]` 解锁、模型能力 clamp、循环保护、手动锁定、模型动态解锁。**默认关闭**（`adaptiveReasoning: false`），关闭时不影响原有思考档位。

## 安装

让 dsh-go 安装：

```bash
dsh plugin --profile web add https://github.com/CSJeni/token-thrift.git
```

重启 DSH 后，输入框上方出现「算力用量」胶囊，面板可在会话标签页或功能页打开。

## 配置

在 dsh-go 里配置即可，不需要手动改文件：

1. 打开 dsh-go，进入已安装插件，找到「Token管家」。
2. 点插件详情里的「设置」，App 会显示原生设置页（开关、档位选项、数字输入）。
3. 按需修改配置项，看到「已生效」即完成；若显示「未保存」则点底部「保存」。

### 配置项

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `adaptiveReasoning` | `false` | 自适应思考总开关 |
| `adaptiveEffortSimple` | `low` | 简单任务档位 |
| `adaptiveEffortNormal` | `high` | 普通任务档位 |
| `adaptiveEffortComplex` | `max` | 复杂任务档位 |
| `adaptiveCacheTtlMs` | `600000` | 模型能力缓存有效期（毫秒） |
| `adaptiveRetryMs` | `30000` | 查询失败重试间隔（毫秒） |
| `adaptiveLoopGuardWindowMs` | `120000` | 循环保护窗口（毫秒） |
| `adaptiveAutoUnlockOnModelSwitch` | `false` | 模型动态解锁：开启时解除所有会话手动锁定，关闭时恢复（默认关闭；面板可开关） |

> 面板里的开关会写入运行时覆盖（`$DSH_HOME/dsh-go/token-thrift.adaptive.json`），优先级高于配置文件；关闭自适应思考即清除运行时覆盖，恢复为配置文件或代码默认。

## 验证是否生效

### 1. 插件已加载
- 输入框上方出现「算力用量」胶囊。
- 打开面板能看到今日输入/输出、7 天图表和自适应状态。

### 2. 用量统计
- 面板数字随时间变化；点「刷新」后数据立即更新。
- 运行几次对话后，「今日请求」「今日输出」应增加。

### 3. 工具结果裁剪
- 让工具输出一段很长的内容（如读取大文件、执行输出很长的命令）。
- 结果中应出现 `[... 省略 N 字符；...]`，并给出完整内容路径或「可用工具重新获取」。
- 已裁剪的结果不会再次裁剪。

### 4. 自适应思考
- 在面板点「开启自适应思考」，状态变为「开启」，配置来源显示为「面板运行时覆盖」。
- 发一条简单消息（如「列出当前目录」），最近决策应显示 simple → `low`。
- 发一条复杂消息（如「分析这个模块的并发问题和根因」），最近决策应显示 complex → `max`。
- 消息开头写 `[effort: medium]` 可临时指定本轮档位；`[effort: auto]` 恢复自动。
- 关闭自适应思考后，被改动的档位应恢复原样，并清除运行时覆盖。

### 5. 自动化测试

```bash
cd ~/.dsh/dsh-go/plugins/token-thrift
npm test
```

- `test/adaptive.test.mjs`：21 个场景（启发式分档、代码块 `[effort]` 不误判、clamp、手动锁定、`[effort]` 本轮临时、`[effort: auto]` 解锁、关闭恢复、缓存 miss、loop-guard 让路、off→on 注入一次、配置来源、清除运行时覆盖、思考 token 加权、防抖、模型动态解锁开启/关闭与默认值）。
- `test/integration.test.mjs`：mock ctx 走 `apply()`，验证 hook 注册、面板视图/数据、`ops_*` 跳过裁剪、普通工具裁剪。

预期输出：`ALL ADAPTIVE TESTS PASSED (21 scenarios)` 和 `INTEGRATION OK`。

## 依赖

- Node.js（仅内置模块，无第三方依赖）
- DSH `>=0.2.1-rc.2 <0.4.0-0`

## 目录结构

```
token-thrift/
├── package.json        # 包信息、dshGo 界面声明、engines
├── cordis.patch.yml    # 插件默认配置
├── lib/
│   ├── index.js        # 入口：工具裁剪、精简输出、面板、状态同步
│   ├── adaptive.js     # 自适应思考档位、动态解锁、配置合并
│   ├── config.js       # 原生设置页配置 schema
│   └── usage.js        # 用量统计与缓存
└── test/
    ├── adaptive.test.mjs
    ├── integration.test.mjs
    └── README.md
```