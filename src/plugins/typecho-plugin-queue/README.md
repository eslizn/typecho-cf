# Queue (typecho-plugin-queue)

Typecho-CF 的默认后台任务队列 provider 插件，基于 Cloudflare Queues 与 Worker `scheduled` / `queue` 入口提供任务传输与监控看板。

## Capability

| Capability | 版本 | Scope | 说明 |
|------------|------|-------|------|
| `tasks.queue` | 1 | `any` | 供 HTTP 请求、Cron 与 Queue 消费上下文解析的队列发送/监控能力。默认启用；停用后不再接收新任务，已积压消息将重试至上限后丢弃 |

## 配置参数

所有配置通过 `typecho_options` 的 `plugin:typecho-plugin-queue` 保存，不依赖额外 Worker 环境变量。

| 参数 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `queueName` | text | `typecho-cf-tasks` | 队列展示名与配置漂移告警基准，应与 `wrangler.jsonc` 中的 producer/consumer 队列名一致（1–255 字符，不含空白或控制字符） |
| `accountId` | text | — | 可选。Cloudflare 账户 ID，仅用于只读账户级队列监控 API（1–64 位字母、数字、`_`、`-`） |
| `apiToken` | password | — | 可选。仅需 `Queues Read` 权限的 Cloudflare API Token，必须与 `accountId` 成对填写或同时留空 |

## 投递与运行约束

- 交付语义：Cloudflare Queues **至少一次**交付，业务 handler 必须自行保持幂等。
- 批量切分：单次 `sendBatch` 按最多 **100 条** 且整批 UTF-8 JSON 不超过 **256,000 bytes**（预留 1,024 bytes 封装开销）自动切批；单个消息超过上限抛出 `RangeError`。
- 延迟范围：`delaySeconds` 必须是 `0` 至 `86,400` 之间的安全整数；handler 返回越界值时，核心回退到 5–300 秒指数退避。
- 冷启动入口：`src/worker.ts` 静态导入 `virtual:typecho-plugin-registry` 后导出 `scheduled` / `queue`；触发时先运行 `ensureDatabaseReady(env.DB)`，再从 D1 `first-primary` 叠加插件启用态与配置。站点未安装（表缺失或 `installed` 未置位）时，Cron 跳过执行，Queue 批次回退延迟重试。
- 漂移告警：实际送达批次的 `batch.queue` 与插件 `queueName` 不一致时记录 `task.unexpected_queue` 告警，但不丢弃合法任务。

## 后台看板

启用后可在后台队列页查看队列配置、消费者与指标快照。`accountId`/`apiToken` 留空时仍保留诊断页面（不调用账户 API）；API 响应体上限为 1 MiB。
