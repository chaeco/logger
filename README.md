# @chaeco/logger

Node.js production logger: level filtering, size-rotated files with gzip, bounded async batch writes, path-based redaction, AsyncLocalStorage context, custom transports, pm2/cluster-safe filenames, zero runtime deps.

[![npm version](https://img.shields.io/badge/version-1.1.1-blue.svg)](https://github.com/chaeco/logger)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-3178c6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/tests-281%20passing-brightgreen.svg)](https://github.com/chaeco/logger)

[简体中文](./README.zh-CN.md) · [Install](#install) · [Quick start](#quick-start) · [API](#api) · [Errors](#errors)

<details open>
<summary><strong>Architecture · From a log call to its outputs</strong></summary>

```mermaid
flowchart TD
    Call["Logger.log"] --> Check{"Level passes and a sink is enabled?"}
    Check -->|No| Stop["Skip entry"]
    Check -->|Yes| Entry["Build LogEntry: context and optional data redaction"]
    Entry --> Console["Console formatter"]
    Entry --> File["File formatter and FileManager"]
    Entry --> Custom["Custom transports"]
    File -->|Direct| Writer["NodeWriter"]
    File -->|Buffered| Queue["Bounded AsyncQueue"]
    Queue -->|Batch| Writer
    Writer --> Disk["Log files, rotation and optional gzip"]
```

The logger dispatches to enabled outputs in order: console, file, then transports. Only file writes can use the built-in batch queue. Redaction applies to `data`, not to the message or context.

</details>

**[English](./README.md) · [简体中文](./README.zh-CN.md) · [CHANGELOG](./CHANGELOG.md) · [llms.txt](./llms.txt) · [AGENTS.md](./AGENTS.md)**

## Install

<details open>
<summary>Package installation and runtime requirements</summary>

```bash
npm install @chaeco/logger
```

| Requirement | Value |
|---|---|
| Node.js | `>= 18` |
| Runtime dependencies | none |
| Module formats | ESM (`import`) and CommonJS (`require`) |
| TypeScript | shipped types, no `@types/*` package needed |

</details>

## Quick start

<details open>
<summary>Create a logger, write entries and close it</summary>

```ts
// Save as quick-start.mjs and run node quick-start.mjs
import { createLogger } from '@chaeco/logger'

const log = createLogger({
  name: 'api',
  level: 'info',
  file: { path: './logs', filename: 'api', maxSize: 10 * 1024 * 1024, maxFiles: 30, compress: true },
  async: { enabled: true, queueSize: 5000, batchSize: 200, flushInterval: 500 },
})

log.info('server started', { port: 3000 })
log.warn('slow query', { ms: 3200 })
log.error(new Error('db connection lost'))

await log.flush() // wait for queued writes, the instance stays usable
await log.close() // flush + release the file descriptor + close transports
```

The log directory is created on the first write; `log.init()` forces it earlier. The package also ships a pre-built default instance (`import { logger } from '@chaeco/logger'`) writing to `./logs`; `createLogger()` is preferred because the configuration is explicit and injectable in tests.

</details>

## API

<details>
<summary>Constructors, instance methods and types</summary>

Runtime exports are `Logger`, `createLogger` and `logger`; the type exports are listed at the end of this section.

### `new Logger(options?) => Logger`

<details>
<summary>Create an instance with explicit options</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `options` | `LoggerOptions` | no | `{}` | Instance configuration; every field is optional (see [docs/reference.md](docs/reference.md)). |

**Returns** `Logger` — a usable instance. Nothing is written and no directory is created here.

**Throws** — never for configuration problems. A failed `mkdir` or file init is reported through `errorHandling.onError` with context `Failed to create log directory "<path>"` or `Failed to initialize FileManager`.

```ts
import { Logger } from '@chaeco/logger'

const log = new Logger({ name: 'api', file: { path: './logs', maxSize: 1024 * 1024 } })
log.info('ready')
await log.close()
```

#### Methods

<details>
<summary>Logging, configuration and lifecycle controls</summary>

| Signature | Returns | Throws | Notes |
|---|---|---|---|
| `log(level, ...args)` | `void` | never | Entry point for dynamic levels; applies level filter, then sink check. |
| `debug(...args)` / `info(...args)` / `warn(...args)` / `error(...args)` | `void` | never | Shortcuts for `log()`; argument shapes are in [Behavior](#log-call-shapes). |
| `setLevel(level)` | `void` | never | Emits `levelChange` with `{ oldLevel, newLevel }`. |
| `getLevel()` | `LogLevel` | never | Current threshold. |
| `levelEnabled(level)` | `boolean` | never | `true` when that level would be emitted; use it to skip expensive argument construction. |
| `runWithContext(context, fn)` | return value of `fn` | rethrows whatever `fn` throws | Fields merge into `context` of every entry logged inside `fn`, across awaits. |
| `getContext()` | `Record<string, unknown> \| undefined` | never | Static `context` merged with the active async context, dynamic keys win. |
| `child(name)` | `Logger` | never | Name becomes `parent:child`; shares the parent `FileManager`, event handlers and caller-info cache. |
| `configureFormat(options)` | `void` | never | Partial update: `enabled`, `timestampFormat`, `formatter`, `includeStack`, `includeName`, `json`, `jsonIndent`, `redact`, `maxMessageLength`. |
| `configureErrorHandling(options)` | `void` | never | Partial update: `silent`, `onError`, `fallbackToConsole`. |
| `updateConfig(options)` | `Promise<void>` | does not reject | `level`, `console`, `errorHandling`, `format` apply in place; `file` and `async` rebuild the file writer. `name`, `transports`, `context`, `flushOnExit` are ignored. |
| `on(type, handler)` / `off(type, handler)` | `void` | never | Types: `levelChange`, `fileWriteError`, `error`, `drop`. A throwing handler is isolated and logged to stderr. |
| `flush()` | `Promise<void>` | does not reject | Waits for writes already in progress, attempts to drain the current queue and calls `transport.flush()`; the instance stays usable. |
| `close()` | `Promise<void>` | does not reject | Flushes, releases the file descriptor, closes transports. Final: later log calls return immediately. |
| `handleProcessSignals(signals?, timeoutMs?)` | `() => void` (uninstall) | never | Defaults `['SIGINT', 'SIGTERM']` and `1000` ms. Closes on the signal, then re-raises the same signal so the default exit behavior is preserved. |
| `getQueueStatus()` | `{ size, isWriting, degraded, dropped }` | never | All zeros when `async.enabled` is not set. |
| `init()` | `void` | never | Creates the directory and locates today's shard eagerly. |

```ts
import { Logger } from '@chaeco/logger'

const log = new Logger({ name: 'api', file: { path: './logs' }, async: { enabled: true } })

const db = log.child('db')
db.info('connected', { pool: 10 }) // emitted with name "api:db"

log.runWithContext({ requestId: 'req-1' }, () => log.info('handled', { status: 200 }))

log.on('fileWriteError', (event) => console.error('write failed:', event.error?.message))
log.getQueueStatus() // { size: 0, isWriting: false, degraded: false, dropped: 0 }

await log.close()
```

</details>

</details>

### `createLogger(options?) => Logger`

<details>
<summary>Use the factory instead of the constructor</summary>

| Param | Type | Required | Default | Description |
|---|---|---|---|---|
| `options` | `LoggerOptions` | no | `{}` | Passed straight to the `Logger` constructor. |

**Returns** `Logger` — identical to `new Logger(options)`.

**Throws** — same as the constructor: never.

```ts
import { createLogger } from '@chaeco/logger'

const log = createLogger({ name: 'worker', level: 'warn' })
log.warn('queue depth high', { depth: 812 })
await log.close()
```

</details>

### `logger`

<details>
<summary>Import the default instance</summary>

Pre-configured with `name: 'app'`, `level: 'info'`, `file: { enabled: true, path: './logs', maxSize: 10485760, maxFiles: 30 }` and `console: { enabled: true, timestamp: true }`; it takes no parameters and throws nothing.

```ts
import { logger } from '@chaeco/logger'

logger.info('script started') // writes ./logs/app-YYYY-MM-DD.log and one console line
```

Because it is a shared singleton, two modules cannot configure it independently; use `createLogger()` for anything beyond a script.

</details>

### Types

<details>
<summary>Option, entry and transport contracts</summary>

| Type | Shape |
|---|---|
| `LogLevel` | `'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` |
| `LoggerOptions` | `level`, `file`, `console`, `name`, `format`, `async`, `errorHandling`, `transports`, `context`, `flushOnExit` |
| `FileOptions` | `enabled`, `path`, `maxSize`, `maxFiles`, `filename`, `maxAge`, `compress`, `retryCount`, `retryDelay`, `splitByProcess` |
| `ConsoleOptions` | `enabled`, `colors`, `timestamp` |
| `FormatOptions` | `enabled`, `timestampFormat`, `formatter`, `includeStack`, `includeName`, `json`, `jsonIndent`, `redact`, `maxMessageLength` |
| `AsyncWriteOptions` | `enabled`, `queueSize`, `batchSize`, `flushInterval`, `overflowStrategy`, `failureThreshold`, `backoffBase`, `backoffMax`, `blockTimeout` |
| `ErrorHandlingOptions` | `silent`, `onError`, `fallbackToConsole` |
| `LogEntry` | `level`, `message`, `timestamp`, `name?`, `file?`, `line?`, `data?`, `context?` |
| `LoggerEventType` | `'error' \| 'fileWriteError' \| 'levelChange' \| 'drop'` |
| `LoggerEventHandler` | `(event: LoggerEvent) => void` |
| `LoggerEvent` | `type`, `message`, `timestamp`, `error?`, `data?` |
| `Transport` | `name?`, `write(entry, format)`, `flush?()`, `close?()` |
| `TransportFormat` | `plain(): string`, `console(): string` |

Every option with its default and semantics: [docs/reference.md](docs/reference.md).

</details>

</details>

## Behavior

<details>
<summary>How entries are filtered, formatted and delivered</summary>

### Log call shapes

<details>
<summary>Argument combinations and resulting fields</summary>

| Call | `entry.message` | `entry.data` |
|---|---|---|
| `log.info()` | `''` | `undefined` |
| `log.info('text')` | `'text'` | `undefined` |
| `log.info('text', value)` | `'text'` | `value` |
| `log.info('text', a, b)` | `'text'` | `[a, b]` |
| `log.error(error)` | `error.message` | `{ error: { message, name, stack } }` |
| `log.info(obj)` | `''` | `obj` |
| `log.info(a, b)` | `''` | `[a, b]` |

Consequence worth remembering: an `Error` passed as the **second** argument lands in `data` and serializes to `{}`, because `JSON.stringify` sees no enumerable own properties on an `Error`. Pass the error first (`log.error(err)`) to capture `message`, `name` and `stack`.

</details>

### Level filtering

<details>
<summary>Which entries pass the threshold</summary>

Priority order, lowest to highest: `debug` 0, `info` 1, `warn` 2, `error` 3, `silent` 999. A call is emitted when `priority(call level) >= priority(configured level)`.

1. `level: 'warn'` emits `warn` and `error` only.
2. `level: 'silent'` (999) suppresses `debug`, `info`, `warn` and `error`.
3. An unknown level string is never emitted (`priority === undefined`), so runtime garbage cannot slip through as `NaN` comparisons.
4. `log('silent', ...)` is not filtered when the configured level is also `silent`; it is written with `level: 'silent'` because the comparison is `>=`.

</details>

### Sink order and output

<details>
<summary>Console, file and custom transports</summary>

A call that passes the level filter and has at least one sink runs, in this order: create `LogEntry` (context, redaction, optional caller info) → console → file → transports.

| Sink | Enabled by | Format used | Skipped when |
|---|---|---|---|
| console | `console.enabled` (default `true`) | `error` → `console.error`, `warn` → `console.warn`, others → `console.log` | disabled |
| file | `file.enabled` (default `true`) and a `FileManager` exists | plain text, always timestamped, or JSON | disabled, or no writer |
| transports | non-empty `transports` array | `format.plain()` / `format.console()`, lazily | empty array |

If no sink is available the entry is never formatted. A transport that throws or rejects is reported and does not affect other sinks.

</details>

### Console colors

<details>
<summary>How TTY detection affects formatting</summary>

`console.colors` unset means auto-detection, resolved once at construction: a non-empty `NO_COLOR` disables colors, a non-empty `FORCE_COLOR` other than `0` forces them, otherwise colors follow `process.stdout.isTTY`. Empty-string values are ignored. `colors: true` always colors and `colors: false` never does, regardless of TTY. JSON mode never colors, because ANSI escapes would break parsing.

</details>

### File rotation and gzip

<details>
<summary>When a file rolls over or gets compressed</summary>

1. Every write first checks the local date; a date change re-initializes the writer on the new day's file and runs cleanup.
2. The next write is compared against `maxSize`: when the file already holds content and `currentSize + bytes > maxSize`, a new shard is opened **before** writing. A single line larger than `maxSize` still goes to a fresh file, so a file can exceed `maxSize` by at most one line.
3. Shard names are `{filename}-{YYYY-MM-DD}.log`, then `{filename}-{YYYY-MM-DD}.1.log`, `.2.log`, and so on; the starting index is the highest existing shard for that day, found with one `readdir`.
4. Both async writes and synchronous exit drains use UTF-8 byte counts. The first line in a batch also rotates a partially filled shard if it would cross the limit.
5. gzip runs during cleanup, which happens on init, on rotation and on the date roll — never on a timer and never for today's files. For every past date that has managed `.log` shards, the shards are streamed in index order into `{filename}-{date}.log.gz` (existing archive merged first, written to `.log.gz.tmp`, then `rename`d into place), and the original shards are deleted only after the rename succeeds.
6. Count-based pruning runs right after compression; without `compress` it runs directly during cleanup.

</details>

### Retention

<details>
<summary>How old files are selected for removal</summary>

| Setting | Semantics |
|---|---|
| `maxAge` (default `30` days) | Managed files whose date (from the filename, or `mtime` for legacy `{filename}.log`) is older than `maxAge` days are deleted at cleanup. |
| `maxFiles` (default `30`) | Cap on managed physical files in `path` (`.log` and `.log.gz`), current file included. A slot is reserved when the current file does not exist yet, so the total never exceeds `maxFiles`. |
| current file | Never deleted by `maxAge` or `maxFiles`. |

"Managed" means the filename matches this writer's prefix and the full `{YYYY-MM-DD}[.n].log[.gz]` structure, so `app` never prunes another process's `app-pm1-…` files.

</details>

### Async queue: flush, overflow, circuit breaker

<details>
<summary>Batch triggers, backpressure and recovery</summary>

`async.enabled` defaults to `false`; without it each line is written synchronously through the persistent file descriptor.

| Trigger | When |
|---|---|
| batch flush | queue length reaches `batchSize` (positive integer; otherwise `200`) |
| timer flush | every `flushInterval` ms (default `500`), timer is `unref`ed and skips empty or stopping queues |
| overflow flush | while the queue is full and `block` is waiting, a non-writing queue is flushed |

Overflow behavior when `queue.length >= queueSize` (default `5000`):

1. `overflowStrategy: 'drop'` — the new line is discarded and counted in `dropped`.
2. `overflowStrategy: 'block'` (default) — wait until there is room: sleep 10 ms while a write is in flight, otherwise try a flush and sleep the backoff delay when it failed.
3. `block` is bounded by `blockTimeout` (default `5000` ms) per line; past the deadline the line is discarded.
4. When the breaker is open (`degraded`), new lines are discarded immediately without waiting.

Failure handling:

1. A failed flush puts the batch back at the head of the queue, so ordering is preserved.
2. `consecutiveFailures` increments; the failure is reported on the first failure and then every 100th.
3. At `failureThreshold` (default `10`) consecutive failures the breaker opens: `degraded` becomes `true` and new lines are dropped without retrying.
4. The timer keeps probing at `flushInterval`; one successful flush resets `consecutiveFailures` to `0` and closes the breaker.
5. Backoff delay is `min(backoffBase * 2^(failures-1), backoffMax)`, defaults `50` ms base and `2000` ms cap.
6. `dropped` counts every discard (drop strategy, open breaker, `blockTimeout` expiry or shutdown retry exhaustion). The `drop` event fires on the first drop and then every 1000th; the payload is `{ dropped: total }`.

`flush()` waits for an in-flight file batch and attempts to write the lines already queued. It does not wait for future log calls or force `fsync`. Check the error handler for failed writes.

`close()` stops the timer, refuses new lines, waits for the active batch and retries remaining writes a bounded number of times; leftovers are reported as `<n> unwritten messages were discarded on shutdown` with context `async_queue_stop`.

</details>

### Exit and signal flushing

<details>
<summary>Draining pending entries before shutdown</summary>

1. With `async.enabled`, `flushOnExit` (default `true`) and a FileManager owned by this instance, a single `process.once('exit')` hook is installed per process; it drains the queue synchronously and writes without retries.
2. `flushOnExit: false`, `close()`, or a child logger removes that instance from the flush set.
3. Explicit `process.exit()` and uncaught exceptions still emit `exit`, so the queue is flushed before the process ends. The real gap is signals: `SIGINT` / `SIGTERM` / `SIGKILL` never run `exit` handlers.
4. For signals, call `handleProcessSignals()`: it removes its own listeners, races `close()` against `timeoutMs` (default `1000`), then re-raises the signal so exit codes and pm2 behavior stay unchanged.

</details>

### Redaction scope

<details>
<summary>Which fields can be masked</summary>

`format.redact` is applied in `createLogEntry`, once, before any sink, and it rewrites **only the `data` argument**. `message` and `context` (static `context` and `runWithContext` fields) are written verbatim.

| Rule | Detail |
|---|---|
| Path syntax | Dot-separated segments, e.g. `user.pwd`, `req.headers.authorization`. |
| Wildcard | `*` matches exactly one segment, array indices included (`cards.*.cvv`). |
| Length | A pattern must have the same segment count as the path; `token` does not match `a.token`. |
| Replacement | The matched value becomes `[REDACTED]`. |
| Mutation | The input object is never modified; a copy is produced. |
| Cost | Zero copies when `redact` is unset. |
| Guards | Depth beyond 20 becomes `[Truncated: depth]`; a real cycle becomes `[Circular]`; `Error` values become `{ name, message, stack }`; `Date` values are kept. |

</details>

### Request context

<details>
<summary>Propagate fields across asynchronous calls</summary>

1. `runWithContext(fields, fn)` stores fields in an `AsyncLocalStorage` store scoped to `fn`, so anything logged inside — including in awaited continuations — carries them.
2. `new Logger({ context })` supplies static fields.
3. `getContext()` merges static first, dynamic second; the same merge produces `entry.context`, so a dynamic key shadows a static key.
4. Context appears as the `context` field in JSON output and as a trailing serialized object in plain text; it is not redacted.

</details>

### Multi-process filenames

<details>
<summary>How each worker gets its own files</summary>

| Configuration | Behavior |
|---|---|
| `splitByProcess` unset (default) | When `pm_id`, `NODE_APP_INSTANCE`, `NODE_UNIQUE_ID` or `LOGGER_PROCESS_ID` is set, the filename gets a `-pm0` / `-pm1` / `-w0` / `-<value>` suffix. |
| `splitByProcess: true` | Same detection, forced on — but the suffix only appears when one of those variables is present. |
| `splitByProcess: false` | No suffix; every process writes the same filenames. |

Each process then rotates, compresses and prunes only its own files, so `maxFiles` is a per-process budget (3 workers × `maxFiles: 7` = up to 21 files). Sharing a filename set is unsupported: writers keep their own `currentFileSize`, shards can reach twice `maxSize`, and pruning deletes files another process is still writing. Environment values are sanitized to `[A-Za-z0-9_-]`.

</details>

### Child loggers

<details>
<summary>What children inherit and share</summary>

`child(name)` copies `level`, `console`, `format`, `errorHandling`, `transports` and static `context`, sets the name to `parent:child`, and shares the parent `FileManager`, event handler list and caller-info cache. Per-instance state that is *not* inherited: `flushOnExit` is forced to `false` for the child (the parent's exit hook flushes the shared queue), and only the owner can change the shared file destination or async policy. Unsupported child file settings emit a warning.

Existing children follow file destination changes. A child may disable its own file output; closing it never closes shared transports. Close the owner to drain all earlier writes and release shared resources. Invalid queue capacities (non-positive or not safe integers) fall back to 5000.

</details>

### Timestamps and JSON

<details>
<summary>How formats differ across outputs</summary>

1. `entry.timestamp` is always produced as `YYYY-MM-DD HH:mm:ss.SSS`.
2. `format.timestampFormat` re-renders that string for plain-text output (file and non-JSON console). Tokens: `YYYY`, `MM`, `DD`, `HH`, `mm`, `ss`, `SSS`; each may appear more than once. JSON output always keeps the raw `YYYY-MM-DD HH:mm:ss.SSS` value.
3. `console.timestamp` only affects non-JSON console output; the file format is always timestamped.
4. `format.json` applies to console and file alike, so a JSON logger has one structure on both; ANSI colors are never added in JSON mode.
5. `format.maxMessageLength` truncates `message` and the serialized `data` with a `…(+N chars)` marker, so truncated results are slightly longer than the limit. In JSON mode the `data` field is replaced by that truncated string, which keeps the line parseable.
6. `format.includeStack` (default `false`) parses the call site into `entry.file` / `entry.line`, filtered of internal frames and cached per unique short stack (max 1000 entries). It costs a stack capture per line — measured about 5 to 7 times slower in [docs/performance.md](docs/performance.md).

</details>

</details>

## Errors

<details>
<summary>Failure contexts and recovery options</summary>

No exception escapes the library: internal failures are reported to `errorHandling.onError(error, context)` and to `error` / `fileWriteError` events. With the default `errorHandling.silent: true` nothing is printed to stderr; `silent: false` prints `[Logger] <context>: <message>`, and `fallbackToConsole: true` additionally reprints the failed entry.

| Code / message | When it is raised | How to handle |
|---|---|---|
| `Failed to create log directory "<path>"` — underlying `fs` error | `mkdir` failed on init | Init aborts; writes are skipped for 1 s, then a fresh init attempt is made. Fix the permissions or `path`. |
| `Failed to initialize FileManager` — underlying error | `init()` threw | Same as above; the error is kept on the instance. |
| `Failed to initialize current file` — underlying error | `readdir` / `stat` of today's shard failed | Writes are skipped until the next init attempt succeeds. |
| `file_write_after_retries` — last write error | every `retryCount + 1` attempt failed inside the writer | The descriptor is reopened between attempts; the failure is reported once and rethrown to `Logger.handleWriteError`. |
| `file_write` — write error or already-thrown writer error | a file write failed for one entry | `fileWriteError` and `error` events fire; optional console fallback. Console and transports still get the entry. |
| `file_write_sync` — write error | the exit hook could not write | No retry at exit; the line is lost. |
| `async_queue_flush` — write error | a batch flush failed | Batch is re-queued at the head, backoff applies, breaker opens at `failureThreshold`. |
| `async_queue_stop` — `<n> unwritten messages were discarded on shutdown` | `close()` exhausted its retries and discarded the remaining lines | Lines are lost; check writer errors and disk throughput first. Shorten `flushInterval` if a long interval builds up a backlog. |
| `transport_write` — thrown value | a `Transport.write()` threw or rejected | The transport is skipped for that entry, others continue. |
| `transport_flush` — thrown value | a `Transport.flush()` threw | Reported, `flush()` continues. |
| `transport_close` — thrown value | a `Transport.close()` threw | Reported, `close()` continues. |

Three failures bypass `errorHandling` and use `console` directly: a child logger reconfigured with `file` options, a failed `FileManager.close()` during `updateConfig`, and an exception thrown by a user event handler or `onError` callback. They are printed with `console.warn` / `console.error` so they cannot be hidden by `silent: true`.

</details>

## Compatibility

<details>
<summary>Runtime, module formats and upgrade notes</summary>

| Item | Value | Notes |
|---|---|---|
| Runtime | Node.js `>= 18` | No browser, Deno, Bun-specific or edge-runtime build is published. |
| Module formats | ESM `dist/index.mjs` (`import`), CommonJS `dist/index.js` (`require`), typings `dist/index.d.ts` | Both builds ship in the package; no extra build step. |
| `exports` map | `.` → `types` / `import` / `require`; `./package.json` | No other deep import path is exposed. |
| Runtime dependencies | none | Imports only the Node builtins `fs`, `path`, `zlib`, `util`, `async_hooks`. |
| Types | bundled | No `@types/chaeco__logger` package needed. |
| Readiness | no top-level side effects | Importing does not touch the filesystem. |
| Peer tooling | Node.js process signals (`handleProcessSignals`), pm2 `pm_id`, cluster `NODE_UNIQUE_ID` | Backs process-scoped filenames and graceful flushing. |

Browser bundlers reject the package on purpose: `fs`, `zlib` and `async_hooks` have no browser equivalent, and there is no in-memory-only fallback.

### Upgrading

<details>
<summary>Changes to defaults and file naming</summary>

Four defaults changed in 1.1.0; most projects need no code change, but check each:

- `format.includeStack` is now `false` — add `format: { includeStack: true }` if you rely on `(file:line)`.
- `console.colors` follows TTY — pass `colors: true` to force.
- `format.json` also applies to the console — split loggers or disable console for JSON output.
- Node.js `>= 18` — upgrade the runtime.

pm2 / cluster users: filenames now include the process (`app-pm0-2026-12-11.log`), so workers stop pruning each other's files. Update log collection patterns, and remember `maxFiles` is per process.

Full guide with before/after snippets: [docs/migration-1.1.md](docs/migration-1.1.md).

</details>

</details>

## Docs

<details>
<summary>Reference, examples and supporting guides</summary>

| File | Contents |
|---|---|
| [README.md](README.md) | This page: install, quick start, API, behavior, errors, compatibility. |
| [README.zh-CN.md](README.zh-CN.md) | Simplified Chinese mirror of this page, section by section. |
| [docs/reference.md](docs/reference.md) | Every option and its default, methods, events, and the 10 invariants. |
| [docs/production.md](docs/production.md) | Per-QPS configuration, breaker parameters, monitoring wiring. |
| [docs/examples.md](docs/examples.md) | One recipe per feature: redaction, context, transports, lifecycle. |
| [docs/performance.md](docs/performance.md) | Measured numbers and the switches behind them (`npm run bench` reproduces). |
| [docs/migration-1.1.md](docs/migration-1.1.md) | 1.0 → 1.1 upgrade checklist with before/after snippets. |
| [AGENTS.md](AGENTS.md) | Contribution rules and required checks. |
| [CHANGELOG.md](CHANGELOG.md) | Release history. |
| [llms.txt](llms.txt) | LLM-oriented index: quick facts, minimal example, per-export API lines, constraints. |
| [llms-full.txt](llms-full.txt) | Every doc above concatenated by `npm run docs:llms`. |

Diagrams: [architecture.mmd](docs/architecture.mmd) (classes), [layers.mmd](docs/layers.mmd) (folders), [log-flow.mmd](docs/log-flow.mmd) (one log call end to end).

Site: [English](https://chaeco.github.io/logger/en/) · [中文](https://chaeco.github.io/logger/)

`npm run docs:check` verifies version, Node requirement, test count, retired claims, relative links, export coverage and the generated `llms-full.txt`; CI runs it on every push.

</details>

## License

<details>
<summary>License and copyright</summary>

MIT © [chaeco](https://github.com/chaeco)

</details>
