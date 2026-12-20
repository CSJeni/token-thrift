# token-thrift 验收

重跑方式（任意目录执行）：

    /opt/node/bin/node /root/.dsh/dsh-go/plugins/token-thrift/test/adaptive.test.mjs
    /opt/node/bin/node /root/.dsh/dsh-go/plugins/token-thrift/test/integration.test.mjs

或：

    cd /root/.dsh/dsh-go/plugins/token-thrift && /opt/node/bin/node test/adaptive.test.mjs && /opt/node/bin/node test/integration.test.mjs

- adaptive.test.mjs：21 个场景（启发式分档、代码块 [effort] 不误判、clamp、手动锁定、[effort] 本轮临时、[effort: auto] 解锁、关闭恢复、缓存 miss、loop-guard 让路、off→on 注入一次、配置来源、清除运行时覆盖、思考 token 加权、防抖、模型动态解锁开启/关闭与默认值）。
- integration.test.mjs：mock ctx 走 apply()，验证 hook 注册、面板视图/数据、ops_* 跳过裁剪、普通工具裁剪。
