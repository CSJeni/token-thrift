# token-thrift（省算力）

DSH / dsh-go 的本地插件：减少不必要的 token 消耗，并统计每日用量。

## 功能

- **工具结果裁剪**：超长工具输出裁成 head + 尾部，全文落盘（spill），节省输入 token。
- **精简输出**：附加精简回复指令，降低输出长度。
- **用量统计面板**：扫描 DSH 会话日志（zstd JSONL），聚合每日输入、输出、缓存命中与节省量；无 reasoningTokens 时按字符权重估算思考 token。
- **自适应思考档位**：按消息复杂度自动选择 reasoning effort（simple / normal / complex），支持 `[effort: xxx]` 本轮临时指定、`[effort: auto]` 解锁、循环保护、模型能力缓存与手动锁定。
- **自适应开关默认关闭**：`adaptiveReasoning` 默认 `false`，不开启时保持原样并恢复已改动的档位。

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

3. 重启 DSH，输入框上方出现「算力用量」胶囊，面板可在会话标签页 / 功能页打开。

## 依赖

- Node.js（内置 `node:fs`、`node:zlib` 等，无第三方 npm 依赖）。
- DSH `>=0.2.1-rc.2 <0.4.0-0`（见 `package.json` 的 `engines`）。
- 测试使用本机 `/opt/node/bin/node`，其他环境可用 `node` 替代。

## 配置项

在 `cordis.patch.yml` 或 profile 的 `cordis.patch.yml` 中配置（`mergeConfig` 只接受 `DEFAULTS` 中存在的键，未写的键使用默认值）：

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
```

> 面板中的自适应开关写入运行时覆盖 `$DSH_HOME/dsh-go/token-thrift.adaptive.json` 的 `runtimeOverride`，优先级高于配置文件；点面板「恢复配置默认」可清除。

## 测试

```bash
cd ~/.dsh/dsh-go/plugins/token-thrift
/opt/node/bin/node test/adaptive.test.mjs
/opt/node/bin/node test/integration.test.mjs
# 或
npm test
```

- `test/adaptive.test.mjs`：启发式分档、`[effort]` 标记、clamp、手动锁定、循环保护、缓存、配置来源等场景。
- `test/integration.test.mjs`：mock ctx 走 `apply()`，验证 hook 注册、面板视图/数据、工具结果裁剪。
