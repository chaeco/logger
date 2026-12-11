---
title: 使用示例
summary: 逐个特性的可运行片段：快速开始、子 Logger、级别、参数形式、异步队列、JSON、自定义 formatter、事件、错误处理、运行时重配、优雅关闭、脱敏、请求上下文、transport、队列监控。
tags: [examples, how-to, recipes]
---

# 使用示例

本文档展示 `@chaeco/logger` 的常见用法。`examples/basic.ts`、`advanced.ts`、`production.ts` 覆盖了其中的主线场景，可直接运行。

> **运行时要求**：仅支持 Node.js (>= 18)，不支持浏览器环境。
>
> 默认值与语义以 [配置参考](./reference.md) 为准，本文只演示用法。

---

## 快速开始

```typescript
import { logger } from '@chaeco/logger'

logger.info('应用启动')
logger.warn('内存使用率偏高', { usage: '78%' })
logger.error(new Error('数据库连接失败')) // Error 作为第一个参数，message / name / stack 都会保留
```

---

## 创建自定义 Logger

```typescript
import { Logger } from '@chaeco/logger'

const log = new Logger({
  name: 'app',
  level: 'debug',
  file: {
    path: './logs',
    filename: 'app',
    maxSize: 10 * 1024 * 1024, // 10 MB
    maxFiles: 30,
    maxAge: 7,
    compress: true,
  },
  console: { enabled: true, colors: true, timestamp: true },
})

log.debug('调试模式已启用')
log.info('服务初始化完成', { port: 3000 })
```

---

## 子 Logger

子 Logger 继承父级的级别、文件配置、格式设置，名称格式为 `parent:child`。**同一进程内，子 Logger 与父 Logger 共享同一文件写入管线**，不会产生重复写入或文件句柄竞争。

```typescript
const dbLogger = log.child('db')
dbLogger.info('已连接到 PostgreSQL')   // 输出: [app:db] INFO ...

const httpLogger = log.child('http')
httpLogger.warn('响应超时', { url: '/api/data', ms: 3200 })
```

---

## 日志级别

支持 5 个级别，优先级递增：`debug` < `info` < `warn` < `error` < `silent`。

```typescript
// 运行时修改级别
log.setLevel('warn')    // debug/info 不再输出
log.setLevel('silent')  // 完全静默
log.setLevel('debug')   // 恢复最详细

// 获取当前级别
console.log(log.getLevel()) // 'debug'
```

---

## 参数形式

```typescript
// 无参数
log.info()

// 纯消息
log.info('用户登录')

// 消息 + 元数据
log.info('请求完成', { method: 'GET', url: '/api', status: 200 })

// Error 对象
log.error(new Error('未捕获异常'))

// 多参数（自动打包为数组）
log.debug('多字段调试', { a: 1 }, { b: 2 })
```

第二个参数是 `Error` 时它落在 `data` 里，序列化结果是 `{}`——`JSON.stringify` 看不到 `Error` 的自有可枚举属性。需要 `message` / `name` / `stack` 就把错误放在第一个参数。

---

## 异步批量写入

适合高并发、高吞吐服务，把写 I/O 从调用路径上移开。

```typescript
const log = new Logger({
  name: 'server',
  file: { path: './logs', filename: 'server' },
  async: {
    enabled: true,
    queueSize: 5000,     // 推荐：中高并发默认容量
    batchSize: 200,      // 每批写入条数
    flushInterval: 500,  // 最长等待刷新时间（毫秒）
    overflowStrategy: 'block', // 推荐：队列满时等待；带退避 + 熔断，不会卡死进程
    // 失败保护（默认值即可用）
    failureThreshold: 10,      // 连续失败 10 次后熔断，降级为丢弃
    blockTimeout: 5000,        // 单条消息最长等待 5s
  },
})
```

---

## JSON 格式输出

适合 ELK、Loki、Datadog 这类日志采集系统。

```typescript
const log = new Logger({
  file: { path: './logs', filename: 'json' },
  format: {
    json: true,
    jsonIndent: 0,       // 单行 JSON，利于采集器解析
    includeName: true,
    includeStack: false,
  },
})

log.info('用户登录', { userId: 'u-001' })
// 输出: {"timestamp":"...","level":"info","message":"用户登录","data":{"userId":"u-001"}}
```

---

## 自定义格式化函数

```typescript
import type { LogEntry } from '@chaeco/logger'

function myFormatter(entry: LogEntry): string {
  return `[${entry.timestamp}] ${entry.level.toUpperCase()} ${entry.message}`
}

const log = new Logger({
  format: { enabled: true, formatter: myFormatter },
})
```

---

## 事件钩子

```typescript
// 监控级别变更
log.on('levelChange', (e) => {
  console.log(`级别变更: ${e.data?.oldLevel} → ${e.data?.newLevel}`)
})

// 监控文件写入失败（接入告警系统）
log.on('fileWriteError', (e) => {
  alerting.send({ title: '日志写入失败', message: e.message, error: e.error })
})

// 取消监听
const handler = (e: LoggerEvent) => console.log(e)
log.on('levelChange', handler)
log.off('levelChange', handler)
```

---

## 错误处理

```typescript
const log = new Logger({
  errorHandling: {
    silent: true,              // 抑制 stderr 输出
    fallbackToConsole: false,  // 写入失败时不降级到控制台
    onError: (err, ctx) => {
      // 接入外部告警（Sentry、PagerDuty 等）
      sentry.captureException(err, { extra: { context: ctx } })
    },
  },
})
```

---

## updateConfig 运行时重配

```typescript
await log.updateConfig({ level: 'debug' })

await log.updateConfig({
  console: { colors: false, timestamp: false },
})

// 动态开启文件写入（初始为仅控制台时）
await log.updateConfig({
  file: { enabled: true, path: './logs', filename: 'runtime' },
})
```

---

## 优雅关闭

```typescript
process.on('SIGTERM', async () => {
  await log.close() // 刷新异步队列，确保所有日志落盘
  process.exit(0)
})
```

---

## 脱敏

密码、令牌这类字段不该出现在任何日志里。`redact` 在进入输出通道之前统一处理：

```typescript
const log = new Logger({
  format: {
    redact: [
      'req.headers.authorization', // 固定路径
      'user.pwd',
      '*.token',                   // 任意一层的 token
      'cards.*.cvv',               // 数组下标也算一层
    ],
  },
})

log.info('登录', { user: { name: 'alice', pwd: 'hunter2' } })
// 输出: {"user":{"name":"alice","pwd":"[REDACTED]"}}
```

- 原始对象不会被修改。
- 未配置时不产生任何深拷贝开销。
- 文件 / 控制台 / transport 看到的是同一份脱敏后的数据。
- 只作用于 `data` 参数（上面例子里的第二个参数）。`message` 与 `context`（含 `runWithContext` 写入的字段）原样输出。

---

## 请求上下文（requestId / traceId）

不必手动往每条日志里塞 `requestId`：

```typescript
app.use((req, res, next) => {
  log.runWithContext({ requestId: req.id, userId: req.user?.id }, () => next())
})

// 之后任意深度的 log.info 都会自动带上 context
```

静态上下文可以放在 `new Logger({ context: { service: 'api' } })`，会与异步上下文合并。

---

## 自定义输出目标（transport）

需要同时发 Sentry / Kafka / 采集端时，不用改库：

```typescript
import type { Transport } from '@chaeco/logger'

const sentry: Transport = {
  name: 'sentry',
  write(entry, format) {
    // format.plain() / format.console() 是懒执行的，不调用就没有格式化开销
    if (entry.level === 'error') Sentry.captureMessage(format.plain())
  },
}

const log = new Logger({ transports: [sentry] })
```

单个 transport 抛错或 reject 不影响其它输出，错误会走 `errorHandling.onError`。

---

## 避免无谓的参数构造

```typescript
if (log.levelEnabled('debug')) {
  log.debug('快照', buildExpensiveSnapshot()) // 只有真会输出时才构造
}
```

---

## pm2 / cluster

文件名会自动按进程拆分，无需配置；pm2 reload 走 SIGINT，需要接管信号才能保证最后一批日志落盘。
完整说明见 [生产部署指南](./production.md#pm2--cluster-多进程)。

---

## 刷盘而不销毁

```typescript
await log.flush() // 队列刷盘，实例继续可用（serverless / 测试常用）

// 进程正常退出、显式 process.exit()、未捕获异常都会自动刷一次（仅异步模式）；
// 信号（SIGINT / SIGTERM / SIGKILL）不会触发 exit 钩子，需要 handleProcessSignals()
await log.close() // 刷盘 + 释放句柄 + 关闭 transport
```

---

## 监控队列健康度

```typescript
log.on('drop', (e) => metrics.increment('logger.dropped', e.data.dropped))

setInterval(() => {
  const { size, degraded, dropped } = log.getQueueStatus()
  metrics.gauge('logger.queue_size', size)
  if (degraded) alerting.warn('日志写入已熔断，请检查磁盘')
}, 10_000)
```
