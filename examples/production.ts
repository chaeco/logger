/**
 * @chaeco/logger — 生产场景示例
 *
 * 演示脱敏、请求上下文、自定义 transport、失败熔断与优雅关闭。
 */

import { Logger, type Transport } from '../src/index'

// ─── 1. 一条能直接上生产线的配置 ──────────────────────────────────────────────

const log = new Logger({
  name: 'api',
  level: 'info',
  file: {
    path: './logs',
    filename: 'api',
    maxSize: 100 * 1024 * 1024,
    maxFiles: 14,
    maxAge: 30,
    compress: true,
  },
  async: {
    enabled: true,
    queueSize: 5000,
    batchSize: 200,
    flushInterval: 500,
    // 熔断保护：磁盘写不进去时降级为丢日志，而不是把服务拖死
    overflowStrategy: 'block',
    failureThreshold: 10,
    blockTimeout: 5000,
  },
  console: { enabled: process.env.NODE_ENV !== 'production' },
  format: {
    json: true,
    jsonIndent: 0,
    // 敏感字段落盘前统一脱敏
    redact: ['req.headers.authorization', 'user.pwd', '*.token'],
    maxMessageLength: 8192,
  },
  errorHandling: {
    silent: true,
    onError: (err, ctx) => {
      // 这里接告警通道
      process.stderr.write(`[logger:${ctx}] ${err.message}\n`)
    },
  },
})

// ─── 2. 请求上下文：不必手动传 requestId ──────────────────────────────────────

function handleRequest(requestId: string) {
  return log.runWithContext({ requestId }, () => {
    log.info('开始处理')
    log.info('查询数据库', { table: 'orders' })
    // 每一行都会带上 context.requestId
  })
}

handleRequest('req-9f3a')

// ─── 3. 脱敏效果 ─────────────────────────────────────────────────────────────

log.info('登录', { user: { name: 'alice', pwd: 'hunter2' } })
// → {"user":{"name":"alice","pwd":"[REDACTED]"}}

// ─── 4. 自定义输出目标 ────────────────────────────────────────────────────────

const errorCollector: Transport = {
  name: 'errors',
  write(entry, format) {
    if (entry.level === 'error') {
      // 真实场景里换成 Sentry / Kafka / 采集 SDK
      process.stderr.write(`[collect] ${format.plain()}\n`)
    }
  },
}

const logWithTransport = new Logger({
  name: 'svc',
  file: { enabled: false },
  console: { enabled: false },
  transports: [errorCollector],
})
logWithTransport.error('支付回调失败', { orderId: 'A1001' })

// ─── 5. 避免无谓的参数构造 ────────────────────────────────────────────────────

if (log.levelEnabled('debug')) {
  log.debug('大对象快照', { rows: new Array(10_000).fill(0) })
}

// ─── 6. pm2 / cluster：文件名自动按进程拆分 ────────────────────────────────────

// 检测到 pm_id / NODE_APP_INSTANCE / NODE_UNIQUE_ID 时，文件名会自动变成
// app-pm0-2026-12-11.log，各进程只轮转、只裁剪自己的文件。
// 被信号杀死时不会执行 process.on('exit')，所以需要显式接管：
const uninstallSignals = log.handleProcessSignals(['SIGINT', 'SIGTERM'], 800)

// ─── 7. 观测队列健康度 ────────────────────────────────────────────────────────

setInterval(() => {
  const { size, degraded, dropped } = log.getQueueStatus()
  if (degraded || dropped > 0) {
    process.stderr.write(`logger 队列异常: size=${size} dropped=${dropped} degraded=${degraded}\n`)
  }
}, 30_000).unref()

// ─── 8. 优雅关闭 ─────────────────────────────────────────────────────────────

async function shutdown() {
  uninstallSignals()
  // flush：只刷盘；close：刷盘 + 释放句柄 + 关闭 transport
  await log.flush()
  await log.close()
  await logWithTransport.close()
}

shutdown().catch(console.error)
