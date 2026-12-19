---
title: 生产环境部署指南
summary: 按 QPS 的推荐配置、文件管理策略、pm2 / cluster 多进程行为、异步参数与熔断、脱敏、上下文、transport、持久性边界、关闭流程、磁盘估算。
tags: [production, deployment, pm2, monitoring]
---

# 生产环境部署指南

> **运行时要求**：仅支持 Node.js（>= 18），不支持浏览器环境。

---

## 推荐配置

### 标准 Web 服务（1k-10k req/s）

```typescript
import { Logger } from '@chaeco/logger'

const log = new Logger({
  name: 'app',
  level: (process.env.LOG_LEVEL as any) ?? 'info',
  file: {
    path: process.env.LOG_PATH ?? './logs',
    filename: 'app',
    maxSize: 100 * 1024 * 1024, // 100 MB 时自动轮转
    maxFiles: 14,               // 保留最多 14 个文件
    maxAge: 30,                 // 超过 30 天自动删除
    compress: true,             // 压缩非当日日志为 .gz
  },
  async: {
    enabled: true,
    queueSize: 5000,
    batchSize: 200,
    flushInterval: 500,
    overflowStrategy: 'block',  // 队列满时等待；有退避 + 熔断保护
  },
  console: {
    enabled: process.env.NODE_ENV !== 'production',
    timestamp: true,
    // colors 不设置 = 按 TTY 自动判断
  },
  format: {
    json: process.env.NODE_ENV === 'production',
    redact: ['req.headers.authorization', '*.secret', '*.token'],
    maxMessageLength: 8192,
  },
  errorHandling: {
    silent: true,
    fallbackToConsole: false,
    onError: (err, ctx) => externalAlert(err, ctx),
  },
})

// 进程退出时把队列里剩下的日志刷掉（也支持显式 await log.close()）
process.on('SIGTERM', async () => {
  await log.close()
  process.exit(0)
})
```

### 高频微服务（> 10k req/s）

```typescript
const log = new Logger({
  name: 'svc',
  level: 'warn',
  file: {
    path: './logs',
    filename: `svc-${process.pid}`, // 多进程时按进程拆分，避免互相截断
    maxSize: 200 * 1024 * 1024,
    maxFiles: 7,
    compress: true,
  },
  async: {
    enabled: true,
    queueSize: 10000,
    batchSize: 500,
    flushInterval: 100,
    overflowStrategy: 'drop', // 吞吐优先；丢弃量可从 getQueueStatus().dropped 观察
  },
  console: { enabled: false },
  format: {
    json: true,
    jsonIndent: 0,
    includeStack: false,
    maxMessageLength: 4096,
  },
})
```

---

## 文件管理策略

| 参数 | 说明 | 推荐值 |
|------|------|--------|
| `maxSize` | 单文件最大字节数，超出后自动轮转 | `50–200 MB` |
| `maxFiles` | 保留文件数量上限 | `7–30` |
| `maxAge` | 文件保留天数，超期自动删除 | `7–30` |
| `compress` | 压缩非当日 `.log` 为 `.log.gz` | `true`（磁盘紧张时） |
| `retryCount` | 写入失败重试次数 | `3`（默认） |
| `retryDelay` | 重试间隔基数（毫秒），实际延迟 = `retryDelay × attempt` | `100`（默认） |

`maxFiles` 语义补充：
- 统计对象是物理文件总数（`.log` + `.log.gz`），**包含当前正在写的文件**。
- 在 `compress: true` 下，先压缩归档，再执行数量裁剪。
- 数量裁剪优先保留新日期和新分片，并保护当前活跃文件。
- 批次写入会在 `maxSize` 边界切分，单文件不会因为批次过大而严重超限。

多进程边界见下一节。

---

## pm2 / cluster 多进程

多个进程同时写同一个 `path + filename` 会出现三个互相叠加的问题：

1. 各自维护自己的 `currentFileSize`，轮转会撞车——两个进程往同一个 `.1.log` 里追加，
   实测分片能到 `maxSize` 的 2 倍。
2. 各自按 `maxFiles` 裁剪，会**删掉别的进程正在写的文件**。
3. 压缩会去合并别的进程的分片。

**默认已经按进程拆分了**，无需额外配置：

```typescript
new Logger({ file: { path: './logs', filename: 'app' } })
// pm_id=0 → logs/app-pm0-2026-12-11.log
// pm_id=1 → logs/app-pm1-2026-12-11.log
```

识别依据：`pm_id`（pm2，cluster/fork 模式都有）、`NODE_APP_INSTANCE`、`NODE_UNIQUE_ID`（Node cluster）。
识别依据：`pm_id`（pm2，cluster/fork 模式都有）、`NODE_APP_INSTANCE`、`NODE_UNIQUE_ID`（Node cluster）。
自定义进程管理器可以设置 `LOGGER_PROCESS_ID`。`splitByProcess: true` 只是强制开启拆分：
四个环境变量都没有时，文件名保持不变（没有可用的进程标识就无后缀可加）。

实测（3 进程 × 3000 条，`maxFiles: 4`，`maxSize: 20 KB`）：

| 配置 | 文件数 | 分片最大 | 最终保留行数 |
|------|--------|----------|--------------|
| 共享文件名（`splitByProcess: false`） | 4 | 40 KB（超限 2×） | **965 / 9000** |
| 按进程拆分（默认） | 12（每进程 ≤4） | 20 KB | 2640 / 9000 † |

† 保留行数受 `maxFiles` 策略影响，不是丢失；对比重点在于共享文件名下 **89% 的行被其它进程裁掉**。

> `maxFiles` 是**按进程**计的。3 个进程 + `maxFiles: 7` = 最多 21 个文件。
> 想控制总磁盘占用，按进程数除一下。

### 重启 / 重载时的最后一批日志

pm2 的重载流程是 `SIGINT` →（`kill_timeout` 后）`SIGKILL`。被信号终止时
`process.on('exit')` **不会执行**，异步队列里的日志会丢。

```typescript
// 接管信号：先刷盘再按原语义退出；超时（默认 1s）直接放行，不阻塞重启
log.handleProcessSignals(['SIGINT', 'SIGTERM'], 800)
```

如果应用自己已经处理了信号，就在自己的 handler 里 `await log.close()`，不要重复接管。

---

## 异步写入参数速查表

| 并发规模 | QPS | queueSize | batchSize | flushInterval | overflowStrategy |
|--------|-----|----|----------|---------------|-----------------|
| 低流量 | < 1k | 1000 | 50-100 | 1000-2000 | `drop` |
| **标准** | **1k-10k** | **5000** | **200** | **500** | **`block`** |
| 高流量 | > 10k | 10000 | 500+ | 100-300 | `drop` |

**失败保护参数**（1.1.0 新增，默认值即可用）：

| 参数 | 默认 | 说明 |
|------|------|------|
| `failureThreshold` | 10 | 连续失败多少次后熔断，熔断期间新日志直接丢弃并计数 |
| `backoffBase` | 50 | 退避基数（ms），按 2 的幂增长 |
| `backoffMax` | 2000 | 退避上限（ms） |
| `blockTimeout` | 5000 | `block` 策略下单条消息最长等待时间，超时丢弃 |

> **为什么需要熔断**：磁盘满 / 权限变更时，`block` 策略如果只是"一直等"，
> 就会变成无限自旋，把事件循环饿死——整个服务假死，且 stderr 被刷爆。
> 熔断后系统会降级为"丢日志但不影响业务"，并在磁盘恢复后自动继续写入。

`getQueueStatus()` 可用于暴露指标：

```typescript
setInterval(() => {
  const { size, degraded, dropped } = log.getQueueStatus()
  metrics.gauge('logger.queue_size', size)
  metrics.gauge('logger.dropped_total', dropped)
  if (degraded) alerting.warn('日志写入已熔断，请检查磁盘')
}, 10_000)
```

---

## 敏感信息脱敏

日志里出现密码 / 令牌是合规红线。用 `redact` 在进入任何输出通道前统一处理：

```typescript
format: {
  redact: [
    'req.headers.authorization',
    'user.secret',
    '*.token',
    'cards.*.cvv',
  ],
}
```

- 路径用 `.` 分隔，`*` 匹配任意一层（数组下标也算一层）。
- 命中后替换为 `[REDACTED]`，原始对象不会被修改。
- 未配置时不产生任何拷贝开销。
- 只作用于 `data` 参数；`message` 与 `context` 原样输出。

---

## 请求上下文（traceId）

不必手动往每条日志里塞 `requestId`：

```typescript
import { AsyncLocalStorage } from 'node:async_hooks'

app.use((req, res, next) => {
  log.runWithContext({ requestId: req.id, userId: req.user?.id }, next)
})

// 之后任何位置调用的 log.info 都会自动带上 requestId
```

context 会作为 `context` 字段出现在 JSON 输出里，也会拼在纯文本行尾。

---

## 自定义输出目标（transport）

需要同时发 Sentry / Kafka / 采集端时，不用 fork：

```typescript
const sentryTransport: Transport = {
  name: 'sentry',
  write(entry, format) {
    if (entry.level === 'error') {
      Sentry.captureMessage(format.plain(), { level: 'error' })
    }
  },
}

const log = new Logger({
  transports: [sentryTransport],
  file: { enabled: true, path: './logs' },
})
```

- transport 拿到的是**原始 entry**，需要字符串时调用 `format.plain()` / `format.console()`（懒执行）。
- 单个 transport 抛错或 reject 不会影响其它输出，错误走 `errorHandling.onError`。

---

## 持久性边界（必须知道）

- 写入走 `writeSync`，进的是**操作系统页缓存**，没有 `fsync`。进程崩溃不会丢已经写出的行；
  **整机断电 / 内核崩溃仍可能丢最后几秒**。
- 要更强持久性：将日志交给会确认持久化的采集端。`await log.flush()` 等待当前批次，但不会强制写入介质；对目录执行 `fsync` 也不能代替同步文件内容。
- `block` 策略保证的是「尽量不丢」，不是「断电不丢」；磁盘持续故障时会熔断降级为丢弃（见 `drop` 事件）。

## 优雅关闭

**正常退出**：`process.once('exit')` 钩子会同步刷掉队列里剩余消息（仅异步模式注册）。
`process.exit()` 与未捕获异常同样会触发 `exit` 事件，队列照样被刷掉；真正拦不住的是信号：
`SIGINT` / `SIGTERM` / `SIGKILL` 不执行 `exit` 钩子（用 `handleProcessSignals()` 接管），
重要场景仍建议显式关闭：

```typescript
async function shutdown(signal: string) {
  log.info(`收到 ${signal}，正在关闭...`)
  await log.close() // 刷队列 + 释放文件句柄 + 关闭 transport
  process.exit(0)
}

process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
```

只想刷盘、不销毁实例时用 `await log.flush()`（serverless 场景常用）。

---

## 日志级别建议

| 环境 | 推荐级别 | 说明 |
|------|----------|------|
| 开发 | `debug` | 完整信息，便于排查 |
| 测试 | `info` | 过滤冗余调试信息 |
| 生产 | `warn` 或 `info` | 减少 I/O，按需调整 |
| 降障排查 | 运行时 `setLevel('debug')` | 动态提升，无需重启 |

---

## 事件监控接入

```typescript
log.on('fileWriteError', (e) => {
  alerting.trigger({
    title: '日志写入失败',
    message: e.message,
    severity: 'critical',
  })
})

log.on('levelChange', (e) => {
  metrics.gauge('log_level', e.data?.newLevel)
})
```

---

## 目录权限

运行进程需要对日志目录有 **读写** 权限：

```bash
mkdir -p /var/log/myapp
chown app:app /var/log/myapp
chmod 755 /var/log/myapp
```

---

## 磁盘空间估算

```text
daily_size = avg_msg_bytes × msgs_per_second × 86400
total_size = daily_size × maxAge
```

例：平均消息 200 B，1000 条/秒，保留 7 天：
```text
200 × 1000 × 86400 × 7 ≈ 120 GB
```

建议配合 `maxFiles` + `compress: true` 控制实际占用。
