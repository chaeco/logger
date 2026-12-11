# @chaeco/logger — AI-Assisted Usage Guide

> This file guides both contributors to the logger library and downstream consumers using it.
> AI coding tools (Claude Code, Cursor, Copilot, etc.) should reference these patterns.

## For Contributors (working on this repo)

### Build & Test

```bash
npm run build          # Rollup → dist/index.js (CJS) + index.mjs (ESM) + index.d.ts
npm test               # Jest (264 tests)
npm run test:coverage  # Jest with coverage (阈值 90%，低于即失败)
npm run typecheck      # src + tests + examples 全量类型检查
npm run lint           # ESLint（src + tests + examples）
npm run format:check   # Prettier check
npm run bench          # 本地基准（耗时约 30s）
npm run verify         # 全量验证（构建 + 测试 + 类型 + lint + 格式 + 文档 + 多进程 + 基准）
```

### Project Structure

| Path           | Purpose                                         |
| -------------- | ----------------------------------------------- |
| `src/index.ts` | Public API exports + default logger instance    |
| `src/core/`    | Logger core, types                              |
| `src/file/`    | FileManager, rotation, compression, async queue, process-id |
| `src/utils/`   | Formatter, caller-info, date utils, redact, serialize |
| `tests/`       | Jest test suites                                |
| `examples/`    | Runnable examples                               |
| `docs/`        | Extended documentation (reference.md is canonical) |
| `bench/`       | `npm run bench` — numbers quoted in the docs    |
| `scripts/`     | `check-docs.mjs` — docs/site consistency gate   |
| `website/`     | Landing page (zh at `/`, en at `/en/`)          |

### Architecture Notes

- `Logger` is a flat class (no inheritance). Child loggers share the parent's `FileManager` via `ownsFileManager` flag.
- `FileManager` handles file rotation, compression, and async queue. One per process unless explicitly isolated.
- `NodeWriter` holds **one persistent fd** (`fs.openSync` + `writeSync`) — do not go back to `appendFileSync`, it is ~2 orders of magnitude slower.
- `AsyncQueue` is bounded: exponential backoff → circuit breaker (`failureThreshold`) → `blockTimeout`. Never let it retry unbounded (that starves the event loop).
- `CallerInfoHelper` is **opt-in** (`format.includeStack`, default `false`); it captures a stack per log line.
- `LogFormatter` splits console vs file formatting; `json` mode applies to **both**.
- `redact` runs in `Logger.createLogEntry` — every sink sees the same redacted data.
- All public types live in `src/core/types.ts`. Internal types stay in their respective modules.

> Canonical defaults/semantics live in `docs/reference.md`. If code and docs disagree, fix the doc **and** add a check to `scripts/check-docs.mjs`.

### Gate

Run `npm run verify` before pushing — it chains build → tests(+coverage gate) → typecheck →
lint → format → docs/site consistency → real multi-process check → bench.
`npm run verify -- --fast` skips the last two (what `prepublishOnly` runs).
Coverage thresholds are enforced by Jest (90% statements/lines, 85% branches).

---

## For Downstream Consumers (AI tools using @chaeco/logger in a project)

### Canonical Import Pattern

```typescript
// Default instance: quick start for single-service apps
import { logger } from '@chaeco/logger'

// Custom instance: multiple services, isolated configs
import { Logger } from '@chaeco/logger'
```

### Minimum Production Config

The library has a **default instance** (`logger`) ready out of the box, but for production control, create one explicitly:

```typescript
import { Logger } from '@chaeco/logger'

const log = new Logger({
  name: 'app',
  level: (process.env.LOG_LEVEL as any) ?? 'info',
  file: {
    path: process.env.LOG_PATH ?? './logs',
    filename: 'app',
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
    overflowStrategy: 'block', // waits when full; bounded by backoff + circuit breaker
  },
  console: {
    enabled: process.env.NODE_ENV !== 'production',
    colors: true,
    timestamp: true,
  },
  errorHandling: {
    silent: true,
    onError: (err, ctx) => {
      /* alerting */
    },
  },
})
```

### Graceful Shutdown (REQUIRED)

**Always** call `await log.close()` on process exit — failing to do so will lose buffered async log messages.

```typescript
async function shutdown(signal: string) {
  log.info(`Received ${signal}, shutting down...`)
  await log.close()
  process.exit(0)
}
process.on('SIGTERM', () => shutdown('SIGTERM'))
process.on('SIGINT', () => shutdown('SIGINT'))
```

### Child Loggers (same-process only)

```typescript
const dbLog = log.child('db') // inherits all config, name becomes "app:db"
dbLog.info('Connected')
```

Child loggers share the parent's file writer — no new FileManager, no file contention.

### JSON Output (for ELK / Loki / Datadog)

```typescript
const log = new Logger({
  format: { json: true, jsonIndent: 0, includeStack: false },
})
```

### Runtime Level Change

```typescript
log.setLevel('debug') // increase verbosity on the fly without restart
log.setLevel('silent') // suppress all output
```

### API Surface (types from `@chaeco/logger`)

```typescript
import type {
  LogLevel,
  LoggerOptions,
  FileOptions,
  ConsoleOptions,
  FormatOptions,
  AsyncWriteOptions,
  ErrorHandlingOptions,
  LogEntry,
  LoggerEvent,
  Transport,
  TransportFormat,
} from '@chaeco/logger'
```

### Level Priority

`debug` (0) < `info` (1) < `warn` (2) < `error` (3) < `silent` (999)

### Async Strategy Decision Table

| Workload        | strategy | Why                              |
| --------------- | -------- | -------------------------------- |
| Audit / payment | `block`  | Must not lose logs               |
| Standard web    | `block`  | Prefer correctness over latency  |
| High-throughput | `drop`   | Prefer throughput, tolerate loss |
| Real-time       | `drop`   | Latency over log completeness    |

### File Retention

- `maxFiles` caps total physical files (`.log` + `.log.gz`) in the directory.
- `compress: true` merges same-day shards into a daily `.log.gz`, then prunes by count.
- Pruning favors newer dates and shards, always preserving the active file.

### Multi-Process (pm2 / cluster)

Filenames are **split per process automatically** when `pm_id` / `NODE_APP_INSTANCE` /
`NODE_UNIQUE_ID` is set. Do not add the pid yourself, and do not disable it:

```typescript
// pm_id=0 → logs/app-pm0-2026-12-11.log
new Logger({ file: { path: './logs', filename: 'app' } })
```

- `maxFiles` is **per process** now — divide your disk budget by the worker count.
- Headless process managers: set `LOGGER_PROCESS_ID` or `splitByProcess: true`.
- `splitByProcess: false` shares one file across processes → rotation collides and
  processes prune each other's files. Measure before assuming it is fine:
  with 3 workers × 3000 lines and `maxFiles: 4`, only 965/9000 lines survived.
- pm2 reload = SIGINT → SIGKILL; `process.on('exit')` does **not** run on signals.
  Use `log.handleProcessSignals()` if the app does not already handle them.

### Anti-Patterns (Do NOT)

- ❌ Do NOT forget `await log.close()` in shutdown handlers.
- ❌ Do NOT call `new Logger()` per request — create one instance at startup.
- ❌ Do NOT use `child()` across process boundaries.
- ❌ Do NOT set console `enabled: true` in production for high-throughput services.
- ❌ Do NOT set `includeStack: true` in high-QPS JSON mode (≈4.7× slower).
- ❌ Do NOT read `log.isLevelEnabled` — the method is `log.levelEnabled(level)`.
- ❌ Do NOT assume `block` never drops: on persistent disk failure it degrades to dropping. Watch `drop` events / `getQueueStatus().dropped`.
- ❌ The library is **Node.js only** (>= 18) — no browser support.
