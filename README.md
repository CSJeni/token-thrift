# token-thrift（Token管家）

DSH / dsh-go 的本地插件「Token管家」：减少不必要的 token 消耗，统计每日用量，并按任务复杂度自适应调整思考档位。

## 功能

### 1. 工具结果裁剪（省输入）
- 监听 `tools/post-execute`，对超长工具输出裁成「头部 + 尾部」，中间用 `[... 省略 N 字符 ...]` 标记。
- 超过预算时把全文保存到 spill 存储，裁剪结果里给出完整内容路径；无 spill 时提示可重新获取。
- 已裁剪过的结果不会二次裁剪。
- 按工具区分预算（字符数，约 3~4 字符 ≈ 1 token）：

  | 工具 | 上限 | 头部 | 尾部 |
  | --- | --- | --- | --- |
  | `read` | 5000 | 3600 | 700 |
  | `bash` / `job_output` | 3200 | 500 | 1900 |
  | `grep` / `glob` / `search` / `web_search` | 3000 | 1700 | 400 |
  | 其他 | 3000 | 1400 | 600 |

- 跳过裁剪：`skill`、`read_image`、`ask_user_question`、`list_subagent_models`，以及所有 `ops_*` 工具（仅计数「跳过 ops 裁剪」）。

### 2. 精简输出
- 向系统提示注入一段短规则（section `token-thrift-brief`，order 10300），要求只给结论和必要步骤、能一句说完就一句、独立工具调用并行。

### 3. 用量统计面板
- 扫描 DSH 会话日志（zstd JSONL），按事件时间聚合每日输入、输出、缓存读写、请求数、会话数、节省量。
- 会话日志没有 `reasoningTokens` 时，按思考块与正文块的加权字符比例估算思考 token。
- 增量缓存（按文件 mtime/size），每 60 秒刷新一次。
- 面板内容：今日输出/输入/缓存命中/思考估算/正文输出、近 7 天柱状图、今日请求/会话/节省/积分、自适应状态等。
- 面板按钮：开启/关闭自适应、恢复配置默认、解除手动锁定、压缩对话、刷新。

### 4. 自适应思考档位
- 按用户消息启发式分为 simple / normal / complex，映射到 `adaptiveEffortSimple` / `adaptiveEffortNormal` / `adaptiveEffortComplex`，并在本轮生效。
- 支持 `[effort: xxx]` 在消息开头临时指定本轮档位，`[effort: auto]` 解锁回自动。
- 档位按模型可用能力 clamp；查询失败按 `adaptiveRetryMs` 重试，能力结果按 `adaptiveCacheTtlMs` 缓存。
- 循环保护：`adaptiveLoopGuardWindowMs` 窗口内避免反复调整。
- 支持手动锁定；关闭开关时恢复所有被改动的档位。
- **自适应开关默认关闭**：`adaptiveReasoning` 默认 `false`，不开启时不影响思考档位。

## 安装

1. 将本目录放到 `$DSH_HOME/dsh-go/plugins/token-thrift`（通常为 `~/.dsh/dsh-go/plugins/token-thrift`）。
2. 在 profile 中安装：

   ```bash
   dsh plugin --profile web add link:$HOME/.dsh/dsh-go/plugins/token-thrift
   ```

   或手动在 `~/.dsh/profiles/web/package.json` 的依赖中加入：

   ```json
   "token-thrift": "link:/root/.dsh/dsh-go/plugins/token-thrift"
   ```

3. 重启 DSH。输入框上方会出现「算力用量」胶囊，面板可在会话标签页或功能页打开。

## 依赖

- Node.js（使用内置 `node:fs`、`node:path`、`node:os`、`node:zlib`、`node:crypto`，无第三方 npm 依赖）。
- DSH `>=0.2.1-rc.2 <0.4.0-0`（见 `package.json` 的 `engines`）。
- 面板与原生界面依赖 dsh-go 的 `dshGo` 服务；缺失时仅不显示界面，裁剪与自适应逻辑仍工作。
- 测试脚本默认使用 `/opt/node/bin/node`，其他环境可用 `node` 替代。

## 配置项

在插件自带 `cordis.patch.yml` 或 profile 的 `cordis.patch.yml` 中配置。`mergeConfig` 只接受 `DEFAULTS` 中存在的键，未写的键使用默认值：

| 键 | 默认值 | 说明 |
| --- | --- | --- |
| `adaptiveReasoning` | `false` | 自适应思考档位总开关（默认关闭） |
| `adaptiveEffortSimple` | `low` | 简单任务档位 |
| `adaptiveEffortNormal` | `high` | 普通任务档位 |
| `adaptiveEffortComplex` | `max` | 复杂任务档位 |
| `adaptiveCacheTtlMs` | `600000` | 模型能力缓存有效期（毫秒） |
| `adaptiveRetryMs` | `30000` | 查询失败后的重试间隔（毫秒） |
| `adaptiveLoopGuardWindowMs` | `120000` | 循环保护窗口（毫秒） |

示例（profile 的 `cordis.patch.yml`）：

```yaml
- id: token-thrift
  name: token-thrift
  config:
    adaptiveReasoning: true
    adaptiveEffortSimple: low
    adaptiveEffortNormal: high
    adaptiveEffortComplex: max
```

> 面板中的自适应开关写入运行时覆盖 `$DSH_HOME/dsh-go/token-thrift.adaptive.json` 的 `runtimeOverride`，优先级高于配置文件；改完配置文件后需点面板「恢复配置默认」清除运行时覆盖。

## 运行时文件

- `$DSH_HOME/dsh-go/token-thrift.adaptive.json`：自适应运行时状态（开关覆盖、各会话最近决策、锁定）。
- `$DSH_HOME/dsh-go/token-thrift.usage-cache.json`：用量统计增量缓存。
- 以上均为个人运行时状态，已在 `.gitignore` 中排除，不随仓库分发。

## 目录结构

```
token-thrift/
├── package.json        # 包信息、dshGo 界面声明、engines
├── cordis.patch.yml    # 插件默认配置
├── lib/
│   ├── index.js        # 入口：工具裁剪、精简输出、面板
│   ├── adaptive.js     # 自适应思考档位与配置合并
│   └── usage.js        # 用量统计与缓存
└── test/
    ├── adaptive.test.mjs     # 自适应 18 个场景
    └── integration.test.mjs  # 集成测试（mock ctx）
```

## 测试

```bash
cd ~/.dsh/dsh-go/plugins/token-thrift
/opt/node/bin/node test/adaptive.test.mjs
/opt/node/bin/node test/integration.test.mjs
# 或
npm test
```

- `test/adaptive.test.mjs`：启发式分档、代码块 `[effort]` 不误判、clamp、手动锁定、`[effort]` 本轮临时、`[effort: auto]` 解锁、关闭恢复、缓存 miss、循环保护、off→on 注入一次、配置来源、清除运行时覆盖、思考 token 加权、防抖。
- `test/integration.test.mjs`：mock ctx 走 `apply()`，验证 hook 注册、面板视图/数据、`ops_*` 跳过裁剪、普通工具裁剪。
