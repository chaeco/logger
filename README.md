# @chaeco/logger

A feature-rich, high-performance logging library for Node.js.

[![npm version](https://img.shields.io/badge/version-1.1.0-blue.svg)](https://github.com/chaeco/logger)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-3178c6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Build](https://img.shields.io/badge/build-passing-brightgreen.svg)](https://github.com/chaeco/logger)
[![Tests](https://img.shields.io/badge/tests-264%20passing-brightgreen.svg)](https://github.com/chaeco/logger)

[English](README.md) | [中文](README.zh-CN.md)

## Features

- ✅ **Standard Log Levels**: `debug`, `info`, `warn`, `error`, and `silent`.
- ✅ **Optional Caller Info**: File/line capture via `includeStack` (off by default for speed).
- ✅ **File Management**: Size-based rotation, age/count cleanup, Gzip compression.
- ✅ **Async Queue**: Batch writing with `drop` / `block` strategies.
- ✅ **Formatting**: Plain text, JSON, and custom `formatter` function.
- ✅ **Event Hooks**: `levelChange`, `fileWriteError` event listeners.
- ✅ **Child Logger**: `logger.child('module')` inherits config with scoped name.
- ✅ **Redaction**: Mask passwords/tokens by path (`redact: ['user.pwd']`).
- ✅ **Request Context**: `runWithContext()` auto-attaches `requestId`/`traceId` via AsyncLocalStorage.
- ✅ **Custom Transports**: Pipe entries to Sentry/Kafka/anything without forking.
- ✅ **pm2 / cluster ready**: Auto per-process filenames + optional signal flushing.
- ✅ **ESM + CJS**: Dual build with proper `exports` map.
- ✅ **TypeScript Native**: Full type safety and intellisense.
- ⚠️ **Node.js only**: Browser environments are not supported.

## Installation

```bash
npm install @chaeco/logger
```

## Quick Start

### Basic Usage

```typescript
import { logger } from '@chaeco/logger'

// Use directly - directory is created automatically on first write
logger.info('Application started')
logger.warn('Warning detected', { code: 4001 })
logger.error(new Error('Database connection failed'))
logger.debug('Debug details', { timing: 142 })

// Disable logging
logger.setLevel('silent')
```

> **Note**: Log directories are created automatically upon the first log entry. No manual initialization is required.

### Advanced Configuration

```typescript
import { Logger } from '@chaeco/logger'

const logger = new Logger({
  level: 'info',
  name: 'api-service',
  file: {
    path: './logs',
    maxSize: 10 * 1024 * 1024, // 10MB
    maxFiles: 30,
    maxAge: 30, // days
    compress: true, // gzip logs older than today
  },
  console: { enabled: true, colors: true, timestamp: true },
  async: {
    enabled: true,
    queueSize: 5000, // default: suitable for medium-high concurrency
    batchSize: 200,
    flushInterval: 500,
    overflowStrategy: 'block', // recommended: prevents log loss
  },
  format: { json: true, jsonIndent: 2 },
  errorHandling: {
    silent: true,
    onError: (err, ctx) => console.error(`[${ctx}]`, err.message),
  },
})
```

#### Async Queue Configuration Guide

Choose async queue parameters based on application QPS (only when `async.enabled: true`):

| Concurrency Level | QPS    | queueSize  | batchSize | flushInterval | overflowStrategy |
| ----------------- | ------ | ---------- | --------- | ------------- | ---------------- |
| Low               | < 1k   | 1000-2000  | 50-100    | 1000-2000     | drop             |
| Medium-High       | 1k-10k | **5000**   | **200**   | **500**       | **block**        |
| High              | > 10k  | 8000-10000 | 300-500   | 100-300       | block            |

**Field Descriptions**:

- `queueSize`: Maximum buffered messages in memory before applying `overflowStrategy`
- `batchSize`: Number of messages per disk write (higher = better I/O throughput)
- `flushInterval`: Max wait time before triggering a write (milliseconds)
- `overflowStrategy`: Behavior when queue is full
  - `drop`: Discard new messages (fastest, but may lose logs)
  - `block`: Wait for the queue to drain, with backoff + circuit breaker (recommended)

> In 1.1.0 `block` is bounded: `failureThreshold` (default 10 consecutive failures),
> `backoffBase` / `backoffMax`, and `blockTimeout` (default 5000 ms per message).
> When the disk is unwritable the queue degrades to dropping instead of spinning the
> event loop. Watch `getQueueStatus()` for `degraded` / `dropped`.

#### File Retention Semantics

- `maxFiles` is a hard cap on physical files (`.log` + `.log.gz`) under the same `path + filename` scope.
- When `compress: true`, old same-day shards are merged into one daily `.log.gz`, then count-based pruning runs.
- Count pruning prioritizes newer dates and newer shards; the current active file is preserved.

#### Process Boundary

- In a single process, parent logger and `child()` loggers share one file writer.
- Multi-process writes (different Node processes writing to the same `path + filename`) are **not guaranteed** to be lossless or strictly ordered.
- For clustered/process-manager deployments, use unique `filename` per process (or include PID) and aggregate upstream.

### Child Logger

```typescript
const dbLogger = logger.child('db')
dbLogger.info('Connected') // logged as [api-service:db]

const reqLogger = logger.child('request')
reqLogger.warn('Slow response', { duration: 3200 })
```

> Child loggers share the same file output pipeline with the parent logger in the same process.

### Event Hooks

```typescript
logger.on('levelChange', (e) => {
  console.log(`Level changed: ${e.data.oldLevel} → ${e.data.newLevel}`)
})

logger.on('fileWriteError', (e) => {
  // trigger external alert (e.g. Sentry, PagerDuty)
  console.error('Log write failed:', e.error?.message)
})
```

### Lifecycle

```typescript
await logger.flush() // drain the async queue, keep the instance usable
await logger.close() // drain + close file handles + close transports

// Async mode also registers a process 'exit' hook, so buffered lines are not
// lost on a normal shutdown. process.exit() / kill -9 are still unrecoverable.
process.on('SIGTERM', async () => {
  await logger.close()
  process.exit(0)
})
```

### Redaction

```typescript
const logger = new Logger({
  format: {
    redact: ['req.headers.authorization', 'user.pwd', '*.token'],
  },
})

logger.info('login', { user: { pwd: 'hunter2', name: 'alice' } })
// → {"user":{"pwd":"[REDACTED]","name":"alice"}}
```

`*` matches any single level (array indices included). The input object is never mutated.

### Request Context

```typescript
logger.runWithContext({ requestId: req.id }, () => handle(req))
// every log inside handle() carries context.requestId
```

### Custom Transports

```typescript
const sentry: Transport = {
  write(entry, format) {
    if (entry.level === 'error') Sentry.captureMessage(format.plain())
  },
}

const logger = new Logger({ transports: [sentry] })
```

Transports receive the raw `LogEntry`; `format.plain()` / `format.console()` are lazy,
so you only pay for formatting if you ask for it.

### pm2 / Cluster

Nothing to configure — when `pm_id` (pm2), `NODE_APP_INSTANCE`, or `NODE_UNIQUE_ID` (cluster)
is present, the filename is split per process automatically:

```
logs/app-pm0-2026-12-11.log
logs/app-pm1-2026-12-11.log
```

Each process only rotates and prunes its own files. `maxFiles` is therefore **per process**
(3 workers × `maxFiles: 7` = up to 21 files).

```typescript
// pm2 reload sends SIGINT; without a handler the async queue is lost.
log.handleProcessSignals(['SIGINT', 'SIGTERM'], 800)
```

> Sharing one filename across processes (`splitByProcess: false`) is not supported:
> rotation collides (shards reach 2× `maxSize`) and processes delete each other's files.

### Avoiding Wasted Work

```typescript
if (logger.levelEnabled('debug')) {
  logger.debug('snapshot', buildExpensiveSnapshot())
}
```

## Upgrading from 1.0.x

Four defaults changed in 1.1.0 — most projects need no code changes, but check these:

| Changed | What to do |
|---|---|
| `format.includeStack` is now `false` | add `format: { includeStack: true }` if you rely on `(file:line)` |
| `console.colors` follows TTY | pass `colors: true` to force |
| `format.json` also applies to the console | split loggers or disable console for JSON output |
| Node.js `>= 18` | upgrade |

**pm2 / cluster users:** filenames now include the process (`app-pm0-2026-12-11.log`) so workers
stop pruning each other's files. Update log collection patterns and remember `maxFiles` is
**per process**.

Full guide with before/after snippets: [docs/migration-1.1.md](docs/migration-1.1.md).

## Documentation

| 文档 | 内容 |
|------|------|
| [Configuration Reference](docs/reference.md) | **所有选项与默认值的唯一权威表**（含 9 条不变量） |
| [Examples](docs/examples.md) | 逐项用法：脱敏、上下文、transport、生命周期 |
| [Performance](docs/performance.md) | 实测数字与优化开关（`npm run bench` 可复现） |
| [Production](docs/production.md) | 按 QPS 的推荐配置、熔断参数、监控接入 |
| [Architecture](docs/architecture.mmd) | 类图（Logger / FileManager / AsyncQueue / Transport） |
| [Layers](docs/layers.mmd) | 分层结构 |
| [Log Flow](docs/log-flow.mmd) | 一条日志从调用到落盘的完整路径（含熔断分支） |
| [Migration 1.0 → 1.1](docs/migration-1.1.md) | 升级检查清单与 before/after |
| [Changelog](CHANGELOG.md) | 版本变更记录 |

站点：[英文](https://chaeco.github.io/logger/en/) · [中文](https://chaeco.github.io/logger/)

> 文档与代码的一致性由 `npm run docs:check` 校验（版本号 / Node 版本 / 测试数量 / 废弃说法 / 相对链接），CI 中会跑。

## License

MIT © [chaeco](https://github.com/chaeco)
