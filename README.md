# token-thrift（Token管家）

这是一个基于 dsh-go 的插件：省输入、省输出、统计用量、自适应思考档位。

## 功能

- **工具结果裁剪**：超长工具输出裁成头部+尾部，全文存 spill；跳过 `skill`、`read_image`、`ask_user_question`、`list_subagent_models` 和 `ops_*`。
- **精简输出**：注入一条简短输出规则，要求只给结论、不重复。
- **用量面板**：统计每日输入/输出/缓存命中/思考估算/节省量，显示近 7 天图表。
- **自适应思考档位**：按消息复杂度自动选 simple/normal/complex 档位；支持 `[effort: xxx]` 临时指定、`[effort: auto]` 解锁、循环保护、手动锁定。**默认关闭**（`adaptiveReasoning: false`）。

## 安装

按 dsh-go 插件的安装方式安装即可：把本目录放到 `$DSH_HOME/dsh-go/plugins/token-thrift`，再在 dsh-go 中安装/启用该插件。

```bash
dsh plugin --profile web add link:$HOME/.dsh/dsh-go/plugins/token-thrift
```

重启 DSH 后，输入框上方出现「算力用量」胶囊，面板在会话标签页/功能页打开。

## 依赖

- Node.js（仅内置模块，无第三方依赖）
- DSH `>=0.2.1-rc.2 <0.4.0-0`

## 配置

在 profile 的 `cordis.patch.yml` 中配置：

```yaml
- id: token-thrift
  name: token-thrift
  config:
    adaptiveReasoning: true          # 默认 false
    adaptiveEffortSimple: low
    adaptiveEffortNormal: high
    adaptiveEffortComplex: max
    adaptiveCacheTtlMs: 600000
    adaptiveRetryMs: 30000
    adaptiveLoopGuardWindowMs: 120000
```

> 面板开关写运行时覆盖 `$DSH_HOME/dsh-go/token-thrift.adaptive.json`，优先级高于配置；点面板「恢复配置默认」清除。

## 测试

```bash
npm test
```
