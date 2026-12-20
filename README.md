# token-thrift（Token管家）

基于 dsh-go 的省算力插件：裁剪长输出、精简回复、统计用量、自适应思考档位。

## 功能

- **工具结果裁剪**：超长工具输出只保留头部+尾部，全文存 spill 可查；跳过 `skill`、`read_image`、`ask_user_question`、`list_subagent_models`、`ops_*`。
- **精简输出**：注入简短输出规则，只给结论、不重复。
- **用量面板**：统计每日输入/输出/缓存命中/思考估算/节省量，展示近 7 天图表；可一键压缩对话、刷新。
- **自适应思考档位**：按消息复杂度自动选 simple / normal / complex 档位，支持 `[effort: xxx]` 临时指定、`[effort: auto]` 解锁、循环保护与手动锁定。**默认关闭**。

## 安装

让 dsh-go 安装：

```bash
dsh plugin --profile web add https://github.com/CSJeni/token-thrift.git
```

## 配置

在 profile 的 `cordis.patch.yml` 中配置，未写的项使用默认值：

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| `adaptiveReasoning` | `false` | 自适应思考总开关 |
| `adaptiveEffortSimple` | `low` | 简单任务档位 |
| `adaptiveEffortNormal` | `high` | 普通任务档位 |
| `adaptiveEffortComplex` | `max` | 复杂任务档位 |
| `adaptiveCacheTtlMs` | `600000` | 模型能力缓存有效期（毫秒） |
| `adaptiveRetryMs` | `30000` | 查询失败重试间隔（毫秒） |
| `adaptiveLoopGuardWindowMs` | `120000` | 循环保护窗口（毫秒） |

```yaml
- id: token-thrift
  name: token-thrift
  config:
    adaptiveReasoning: true
```

> 面板里的开关会写运行时覆盖（`$DSH_HOME/dsh-go/token-thrift.adaptive.json`），优先级高于配置文件；点面板「恢复配置默认」可清除。

## 依赖

- Node.js（仅内置模块，无第三方依赖）
- DSH `>=0.2.1-rc.2 <0.4.0-0`

## 测试

```bash
npm test
```
