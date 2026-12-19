# @chaeco/logger

面向生产环境的 Node.js 日志库：按级别过滤的控制台输出、按大小轮转并支持 gzip 归档的文件输出、有上界的异步批量写入、按路径脱敏日志数据、基于 AsyncLocalStorage 的请求上下文、自定义 transport，以及 pm2 / cluster 下按进程隔离的文件名。零运行时依赖。

[![npm version](https://img.shields.io/badge/版本-1.1.1-blue.svg)](https://github.com/chaeco/logger)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![TypeScript](https://img.shields.io/badge/TypeScript-Ready-3178c6.svg)](https://www.typescriptlang.org/)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D18-339933.svg)](https://nodejs.org/)
[![Tests](https://img.shields.io/badge/测试-281%20passing-brightgreen.svg)](https://github.com/chaeco/logger)

[English](./README.md) · [安装](#安装) · [快速开始](#快速开始) · [API](#api) · [错误](#错误)

<details open>
<summary><strong>架构图 · 从日志调用到各个输出通道</strong></summary>

```mermaid
flowchart TD
    Call["Logger.log"] --> Check{"达到日志级别且存在输出通道？"}
    Check -->|否| Stop["跳过该条日志"]
    Check -->|是| Entry["生成 LogEntry：合并上下文，按需脱敏 data"]
    Entry --> Console["控制台格式化"]
    Entry --> File["文件格式化与 FileManager"]
    Entry --> Custom["自定义输出通道"]
    File -->|直接写入| Writer["NodeWriter"]
    File -->|缓冲| Queue["有容量上限的 AsyncQueue"]
    Queue -->|批量写入| Writer
    Writer --> Disk["日志文件、轮转与可选 gzip 压缩"]
```

日志依次发往已启用的控制台、文件和自定义输出通道。内置批量队列只用于文件写入。脱敏仅作用于 `data`，不处理消息正文或上下文。

</details>

**[English](./README.md) · [简体中文](./README.zh-CN.md) · [更新日志](./CHANGELOG.md) · [llms.txt](./llms.txt) · [AGENTS.md](./AGENTS.md)**

## 安装

<details open>
<summary>安装命令与运行环境</summary>

```bash
npm install @chaeco/logger
```

| 要求 | 取值 |
|---|---|
| Node.js | `>= 18` |
| 运行时依赖 | 无 |
| 模块格式 | ESM（`import`）与 CommonJS（`require`）双构建 |
| TypeScript | 自带类型定义，无需额外 `@types/*` 包 |

</details>

## 快速开始

<details open>
<summary>创建实例、写入日志并关闭</summary>

```ts
// 保存为 quick-start.mjs，运行 node quick-start.mjs
import { createLogger } from '@chaeco/logger'

const log = createLogger({
  name: 'api',
  level: 'info',
  file: { path: './logs', filename: 'api', maxSize: 10 * 1024 * 1024, maxFiles: 30, compress: true },
  async: { enabled: true, queueSize: 5000, batchSize: 200, flushInterval: 500 },
})

log.info('服务已启动', { port: 3000 })
log.warn('慢查询', { ms: 3200 })
log.error(new Error('数据库连接断开'))

await log.flush() // 把缓冲中的日志刷到磁盘，实例仍可继续使用
await log.close() // 刷盘 + 释放文件描述符 + 关闭 transport
```

日志目录在首次写入时创建；需要提前创建时调用 `log.init()`。包内还自带一个默认实例（`import { logger } from '@chaeco/logger'`，写入 `./logs`）；推荐使用 `createLogger()`，因为配置显式、便于测试注入。

</details>

## API

<details>
<summary>构造方式、实例方法和类型</summary>

运行时导出为 `Logger`、`createLogger`、`logger`；类型导出列在本节末尾。

### `new Logger(options?) => Logger`

<details>
<summary>指定日志实例配置</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `options` | `LoggerOptions` | 否 | `{}` | 实例配置，所有字段可选（完整表见 [docs/reference.md](docs/reference.md)）。 |

**返回** `Logger` — 可用实例。此步不写文件、不创建目录。

**抛出** — 配置问题不会抛出。`mkdir` 或文件初始化失败通过 `errorHandling.onError` 上报，context 为 `Failed to create log directory "<path>"` 或 `Failed to initialize FileManager`。

```ts
import { Logger } from '@chaeco/logger'

const log = new Logger({ name: 'api', file: { path: './logs', maxSize: 1024 * 1024 } })
log.info('就绪')
await log.close()
```

#### 方法

<details>
<summary>日志写入、配置和生命周期</summary>

| 签名 | 返回 | 抛出 | 说明 |
|---|---|---|---|
| `log(level, ...args)` | `void` | 不抛出 | 动态级别入口；先过级别过滤，再判断是否存在输出通道。 |
| `debug(...args)` / `info(...args)` / `warn(...args)` / `error(...args)` | `void` | 不抛出 | `log()` 的快捷方式；参数形态见 [行为](#日志参数形态)。 |
| `setLevel(level)` | `void` | 不抛出 | 触发 `levelChange` 事件，`data` 为 `{ oldLevel, newLevel }`。 |
| `getLevel()` | `LogLevel` | 不抛出 | 当前级别阈值。 |
| `levelEnabled(level)` | `boolean` | 不抛出 | 该级别是否会输出；用于跳过昂贵参数的构造。 |
| `runWithContext(context, fn)` | `fn` 的返回值 | 原样抛出 `fn` 的错误 | 字段合并进 `fn` 内所有日志的 `context`，跨 `await` 有效。 |
| `getContext()` | `Record<string, unknown> \| undefined` | 不抛出 | 静态 `context` 与异步上下文合并，动态字段优先。 |
| `child(name)` | `Logger` | 不抛出 | 名称为 `parent:child`；共享父级 `FileManager`、事件总线与调用点缓存。 |
| `configureFormat(options)` | `void` | 不抛出 | 局部更新 `enabled`、`timestampFormat`、`formatter`、`includeStack`、`includeName`、`json`、`jsonIndent`、`redact`、`maxMessageLength`。 |
| `configureErrorHandling(options)` | `void` | 不抛出 | 局部更新 `silent`、`onError`、`fallbackToConsole`。 |
| `updateConfig(options)` | `Promise<void>` | 不会 reject | `level`、`console`、`errorHandling`、`format` 就地生效；`file` 与 `async` 会重建文件写入器。`name`、`transports`、`context`、`flushOnExit` 不生效。 |
| `on(type, handler)` / `off(type, handler)` | `void` | 不抛出 | 事件类型：`levelChange`、`fileWriteError`、`error`、`drop`。handler 抛错会被隔离并打到 stderr。 |
| `flush()` | `Promise<void>` | 不会 reject | 等待进行中的写入、尝试排空当前队列并调用 `transport.flush()`；实例仍可用。 |
| `close()` | `Promise<void>` | 不会 reject | 刷盘、释放文件描述符、关闭 transport。终态：之后的日志调用直接返回。 |
| `handleProcessSignals(signals?, timeoutMs?)` | `() => void`（卸载函数） | 不抛出 | 默认 `['SIGINT', 'SIGTERM']` 与 `1000` ms。收到信号先关闭，再重发同一信号以保留默认退出语义。 |
| `getQueueStatus()` | `{ size, isWriting, degraded, dropped }` | 不抛出 | 未启用 `async.enabled` 时全为 0。 |
| `init()` | `void` | 不抛出 | 提前建目录并定位当天分片。 |

```ts
import { Logger } from '@chaeco/logger'

const log = new Logger({ name: 'api', file: { path: './logs' }, async: { enabled: true } })

const db = log.child('db')
db.info('已连接', { pool: 10 }) // 输出名称为 "api:db"

log.runWithContext({ requestId: 'req-1' }, () => log.info('已处理', { status: 200 }))

log.on('fileWriteError', (event) => console.error('写入失败:', event.error?.message))
log.getQueueStatus() // { size: 0, isWriting: false, degraded: false, dropped: 0 }

await log.close()
```

</details>

</details>

### `createLogger(options?) => Logger`

<details>
<summary>用工厂函数创建实例</summary>

| 参数 | 类型 | 必填 | 默认值 | 说明 |
|---|---|---|---|---|
| `options` | `LoggerOptions` | 否 | `{}` | 原样传给 `Logger` 构造函数。 |

**返回** `Logger` — 与 `new Logger(options)` 完全一致。

**抛出** — 与构造函数相同：不抛出。

```ts
import { createLogger } from '@chaeco/logger'

const log = createLogger({ name: 'worker', level: 'warn' })
log.warn('队列积压', { depth: 812 })
await log.close()
```

</details>

### `logger`

<details>
<summary>导入预设实例</summary>

已配置 `name: 'app'`、`level: 'info'`、`file: { enabled: true, path: './logs', maxSize: 10485760, maxFiles: 30 }`、`console: { enabled: true, timestamp: true }`；不收参数，也不会抛出。

```ts
import { logger } from '@chaeco/logger'

logger.info('脚本启动') // 写入 ./logs/app-YYYY-MM-DD.log，同时输出一行控制台日志
```

它是共享单例，两个模块无法各自配置；脚本之外的场景请用 `createLogger()`。

</details>

### 类型

<details>
<summary>选项、日志条目和输出接口</summary>

| 类型 | 形态 |
|---|---|
| `LogLevel` | `'debug' \| 'info' \| 'warn' \| 'error' \| 'silent'` |
| `LoggerOptions` | `level`、`file`、`console`、`name`、`format`、`async`、`errorHandling`、`transports`、`context`、`flushOnExit` |
| `FileOptions` | `enabled`、`path`、`maxSize`、`maxFiles`、`filename`、`maxAge`、`compress`、`retryCount`、`retryDelay`、`splitByProcess` |
| `ConsoleOptions` | `enabled`、`colors`、`timestamp` |
| `FormatOptions` | `enabled`、`timestampFormat`、`formatter`、`includeStack`、`includeName`、`json`、`jsonIndent`、`redact`、`maxMessageLength` |
| `AsyncWriteOptions` | `enabled`、`queueSize`、`batchSize`、`flushInterval`、`overflowStrategy`、`failureThreshold`、`backoffBase`、`backoffMax`、`blockTimeout` |
| `ErrorHandlingOptions` | `silent`、`onError`、`fallbackToConsole` |
| `LogEntry` | `level`、`message`、`timestamp`、`name?`、`file?`、`line?`、`data?`、`context?` |
| `LoggerEventType` | `'error' \| 'fileWriteError' \| 'levelChange' \| 'drop'` |
| `LoggerEventHandler` | `(event: LoggerEvent) => void` |
| `LoggerEvent` | `type`、`message`、`timestamp`、`error?`、`data?` |
| `Transport` | `name?`、`write(entry, format)`、`flush?()`、`close?()` |
| `TransportFormat` | `plain(): string`、`console(): string` |

每个选项的默认值与语义见 [docs/reference.md](docs/reference.md)。

</details>

</details>

## 行为

<details>
<summary>日志如何筛选、格式化与写入</summary>

### 日志参数形态

<details>
<summary>不同参数如何映射到条目字段</summary>

| 调用 | `entry.message` | `entry.data` |
|---|---|---|
| `log.info()` | `''` | `undefined` |
| `log.info('text')` | `'text'` | `undefined` |
| `log.info('text', value)` | `'text'` | `value` |
| `log.info('text', a, b)` | `'text'` | `[a, b]` |
| `log.error(error)` | `error.message` | `{ error: { message, name, stack } }` |
| `log.info(obj)` | `''` | `obj` |
| `log.info(a, b)` | `''` | `[a, b]` |

需要记住的推论：`Error` 作为**第二个**参数时落在 `data` 里，序列化结果是 `{}`，因为 `JSON.stringify` 看不到 `Error` 的自有可枚举属性。要记录 `message`、`name`、`stack`，把错误放在第一个参数（`log.error(err)`）。

</details>

### 级别过滤

<details>
<summary>决定哪些日志通过阈值</summary>

优先级由低到高：`debug` 0、`info` 1、`warn` 2、`error` 3、`silent` 999。当 `priority(调用级别) >= priority(配置级别)` 时输出。

1. `level: 'warn'` 只输出 `warn` 与 `error`。
2. `level: 'silent'`（999）抑制 `debug`、`info`、`warn`、`error`。
3. 未知级别字符串永不输出（`priority === undefined`），避免运行时脏数据变成 `NaN` 比较。
4. 配置级别也是 `silent` 时，`log('silent', ...)` 不会被过滤——判断是 `>=`，它会以 `level: 'silent'` 写出。

</details>

### 输出通道与顺序

<details>
<summary>控制台、文件和自定义输出</summary>

同时通过级别过滤且至少存在一个输出通道时，按此顺序执行：构造 `LogEntry`（上下文、脱敏、可选调用点信息）→ 控制台 → 文件 → transport。

| 通道 | 启用条件 | 使用的格式 | 跳过条件 |
|---|---|---|---|
| 控制台 | `console.enabled`（默认 `true`） | `error` → `console.error`，`warn` → `console.warn`，其余 → `console.log` | 被关闭 |
| 文件 | `file.enabled`（默认 `true`）且存在 `FileManager` | 纯文本（始终带时间戳）或 JSON | 被关闭或无写入器 |
| transport | `transports` 数组非空 | `format.plain()` / `format.console()`，懒执行 | 数组为空 |

没有任何输出通道时，日志条目连格式化都不会发生。单个 transport 抛错或 reject 只上报，不影响其它通道。

</details>

### 控制台颜色

<details>
<summary>终端检测如何影响着色</summary>

`console.colors` 不设置表示自动判断，在构造时解析一次：`NO_COLOR` 非空就关闭颜色，`FORCE_COLOR` 非空且不为 `0` 就强制开启，否则跟随 `process.stdout.isTTY`。空字符串取值被忽略。`colors: true` 总是着色、`colors: false` 永不着色，与 TTY 无关。JSON 模式永不着色，因为 ANSI 转义会破坏解析。

</details>

### 文件轮转与 gzip

<details>
<summary>切换文件与压缩的触发条件</summary>

1. 每次写入先检查本地日期；跨天会重新初始化到新一天的文件并执行一次清理。
2. 再与 `maxSize` 比较：文件已有内容且 `当前大小 + 本次字节数 > maxSize` 时，先切新分片再写入。单条消息本身超过 `maxSize` 时会写进一个空文件，因此单文件最多超出一条消息的长度。
3. 分片命名 `{filename}-{YYYY-MM-DD}.log`，之后是 `{filename}-{YYYY-MM-DD}.1.log`、`.2.log`；起始索引取当天已存在的最大分片，用一次 `readdir` 得到。
4. 异步批次和退出时的同步写入都按 UTF-8 字节数切分。旧分片还有数据时，连批次首行也会先检查剩余空间，不足就先轮转。
5. gzip 只在清理阶段执行，触发点是初始化、轮转、跨天——没有定时器，也不会压缩当天的文件。对每个存在受管 `.log` 分片的历史日期，按索引顺序流式合并为 `{filename}-{date}.log.gz`（先合并已有归档，写入 `.log.gz.tmp`，再 `rename` 就位），只有 `rename` 成功后才删除原始分片。
6. 按数量裁剪紧跟在压缩之后；未开启 `compress` 时直接在清理阶段执行。

</details>

### 保留策略

<details>
<summary>过期文件的筛选方式</summary>

| 配置 | 语义 |
|---|---|
| `maxAge`（默认 `30` 天） | 清理时删除日期（取自文件名，遗留的 `{filename}.log` 取 `mtime`）早于 `maxAge` 天的受管文件。 |
| `maxFiles`（默认 `30`） | `path` 下受管物理文件（`.log` 与 `.log.gz`）总数上限，包含当前文件。当前文件尚未创建时会为它预留名额，因此总数不会超过 `maxFiles`。 |
| 当前文件 | `maxAge` 与 `maxFiles` 都不会删除它。 |

“受管”指文件名匹配本写入器的前缀且符合完整的 `{YYYY-MM-DD}[.n].log[.gz]` 结构，因此 `app` 永远不会裁剪别的进程的 `app-pm1-…` 文件。

</details>

### 异步队列：刷盘、溢出、熔断

<details>
<summary>批量写入、积压与故障恢复</summary>

`async.enabled` 默认 `false`；关闭时每条日志都通过常驻文件描述符同步写入。

| 触发点 | 时机 |
|---|---|
| 批量刷盘 | 队列长度达到 `batchSize`（正整数，默认或非法值回退到 `200`） |
| 定时刷盘 | 每 `flushInterval` 毫秒（默认 `500`），定时器已 `unref`，队列为空或正在停止时跳过 |
| 溢出时刷盘 | 队列已满且 `block` 在等待时，非写入状态会尝试刷一次 |

`queue.length >= queueSize`（默认 `5000`）时的行为：

1. `overflowStrategy: 'drop'` — 丢弃新日志并计入 `dropped`。
2. `overflowStrategy: 'block'`（默认）— 等待腾出空间：正在写入就睡 10 ms，否则尝试刷盘，失败后按退避时长等待。
3. `block` 受 `blockTimeout`（默认 `5000` ms）约束，逐条计时；超时的日志被丢弃。
4. 熔断打开（`degraded`）时，新日志立即丢弃，不再等待。

失败处理：

1. 刷盘失败的批次放回队列头部，顺序不变。
2. `consecutiveFailures` 自增；失败上报按首次、之后每 100 次节流。
3. 连续失败达到 `failureThreshold`（默认 `10`）时熔断：`degraded` 变为 `true`，新日志不再重试而是直接丢弃。
4. 定时器仍按 `flushInterval` 低频探测；一次成功刷盘就把 `consecutiveFailures` 归零并解除熔断。
5. 退避时长为 `min(backoffBase * 2^(failures-1), backoffMax)`，默认基数 `50` ms、上限 `2000` ms。
6. `dropped` 统计所有丢弃（`drop` 策略、熔断打开、`blockTimeout` 超时或关闭重试耗尽）。`drop` 事件在首次丢弃与之后每 1000 条时触发，`data` 为 `{ dropped: 总数 }`。

`flush()` 等待正在写入的文件批次，并尝试写完调用时已入队的日志。它不等待后续日志，也不执行 `fsync`。写入失败请检查错误回调。

`close()` 会停掉定时器、拒绝新日志，等当前批次结束后再有限次重试剩余写入；残留日志以 `<n> unwritten messages were discarded on shutdown` 上报，context 为 `async_queue_stop`。

</details>

### 退出与信号刷盘

<details>
<summary>进程关闭前如何写出剩余日志</summary>

1. 同时满足 `async.enabled`、`flushOnExit`（默认 `true`）、本实例自己持有 FileManager 时，每进程只注册一个 `process.once('exit')` 钩子；它同步清空队列并写入，不做重试。
2. `flushOnExit: false`、`close()` 或子 logger 会把该实例从刷盘集合中移除。
3. 显式 `process.exit()` 与未捕获异常同样会触发 `exit`，队列在进程结束前被刷盘。真正漏掉的是信号：`SIGINT` / `SIGTERM` / `SIGKILL` 不执行 `exit` 钩子。
4. 信号场景请调用 `handleProcessSignals()`：它先摘掉自己的监听，让 `close()` 与 `timeoutMs`（默认 `1000`）竞速，然后重发信号，退出码与 pm2 行为保持不变。

</details>

### 脱敏作用范围

<details>
<summary>可以隐藏哪些字段</summary>

`format.redact` 在 `createLogEntry` 中执行一次，位于任何输出通道之前，并且**只处理 `data` 参数**。`message` 与 `context`（静态 `context` 与 `runWithContext` 字段）原样写出。

| 规则 | 细节 |
|---|---|
| 路径语法 | 以 `.` 分隔的层级，例如 `user.pwd`、`req.headers.authorization`。 |
| 通配符 | `*` 只匹配一层，数组下标也算一层（`cards.*.cvv`）。 |
| 长度 | 模式段数必须与路径段数相同；`token` 匹配不到 `a.token`。 |
| 替换值 | 命中后写成 `[REDACTED]`。 |
| 变更 | 不修改入参，返回拷贝。 |
| 开销 | 未配置 `redact` 时零拷贝。 |
| 边界 | 深度超过 20 变成 `[Truncated: depth]`；真正的环变成 `[Circular]`；`Error` 变成 `{ name, message, stack }`；`Date` 保持原值。 |

</details>

### 请求上下文

<details>
<summary>在异步调用间传递上下文</summary>

1. `runWithContext(fields, fn)` 把字段写入作用域限定在 `fn` 的 `AsyncLocalStorage` 存储，`fn` 内部（含 `await` 之后）的日志都会带上它们。
2. `new Logger({ context })` 提供静态字段。
3. `getContext()` 先合并静态、再合并动态；`entry.context` 走同一合并逻辑，因此同名动态字段覆盖静态字段。
4. 上下文在 JSON 输出中是 `context` 字段，在纯文本中是行尾序列化的对象；它不会被脱敏。

</details>

### 多进程文件名

<details>
<summary>为每个进程区分日志文件</summary>

| 配置 | 行为 |
|---|---|
| `splitByProcess` 未设置（默认） | 检测到 `pm_id`、`NODE_APP_INSTANCE`、`NODE_UNIQUE_ID`、`LOGGER_PROCESS_ID` 时，文件名追加 `-pm0` / `-pm1` / `-w0` / `-<值>` 后缀。 |
| `splitByProcess: true` | 同上检测，但强制开启——只有这些环境变量存在时才会出现后缀。 |
| `splitByProcess: false` | 不加后缀，所有进程写同一批文件名。 |

于是每个进程只轮转、压缩、裁剪自己的文件，`maxFiles` 是按进程的预算（3 个 worker × `maxFiles: 7` = 最多 21 个文件）。共享同一批文件名不受支持：各进程各自维护 `currentFileSize`，分片能涨到 `maxSize` 的 2 倍，裁剪还会删掉别的进程正在写的文件。环境变量取值只保留 `[A-Za-z0-9_-]`。

</details>

### 子 Logger

<details>
<summary>子实例继承和共用的内容</summary>

`child(name)` 复制 `level`、`console`、`format`、`errorHandling`、`transports` 与静态 `context`，把名称设为 `parent:child`，并共享父级 `FileManager`、事件 handler 列表与调用点缓存。不继承的实例状态：子级的 `flushOnExit` 强制为 `false`（共享队列由父级的退出钩子刷盘）；只有拥有者可以更改共享文件目的地或异步策略；对子级设置不支持的文件选项会打印警告。

已创建的子级也会跟随父级文件目的地切换。子级可以单独禁用文件输出；关闭子级不会关闭共享 transport。关闭拥有者才会排空先前接收的写入并释放共享资源。队列容量不是正安全整数时回退为 5000。

</details>

### 时间戳与 JSON

<details>
<summary>各输出通道的格式差异</summary>

1. `entry.timestamp` 始终以 `YYYY-MM-DD HH:mm:ss.SSS` 生成。
2. `format.timestampFormat` 只影响纯文本输出（文件与控制台的非 JSON 模式）对这些时间戳的重新渲染。可用令牌：`YYYY`、`MM`、`DD`、`HH`、`mm`、`ss`、`SSS`，同一令牌可以出现多次。JSON 输出始终保留原始的 `YYYY-MM-DD HH:mm:ss.SSS`。
3. `console.timestamp` 只影响非 JSON 的控制台输出；文件格式始终带时间戳。
4. `format.json` 同时作用于控制台与文件，因此 JSON logger 在两边只有一种结构；JSON 模式不会插入 ANSI 颜色。
5. `format.maxMessageLength` 截断 `message` 与序列化后的 `data`，并追加 `…(+N chars)` 标记，因此截断结果会比上限略长。JSON 模式下 `data` 字段会被替换为这个截断字符串，保证整行仍可解析。
6. `format.includeStack`（默认 `false`）解析调用点写入 `entry.file` / `entry.line`，会过滤内部帧，并按唯一短栈缓存（最多 1000 条）。它给每条日志都增加一次调用栈捕获，实测慢约 5 到 7 倍，见 [docs/performance.md](docs/performance.md)。

</details>

</details>

## 错误

<details>
<summary>出错场景与处理方式</summary>

库不向外抛异常：内部失败统一上报到 `errorHandling.onError(error, context)`，并触发 `error` / `fileWriteError` 事件。默认 `errorHandling.silent: true` 时不打印任何 stderr；`silent: false` 时打印 `[Logger] <context>: <message>`，`fallbackToConsole: true` 时会额外重新打印失败的那条日志。

| 报错 / 消息 | 触发条件 | 处理方式 |
|---|---|---|
| `Failed to create log directory "<path>"` — 底层 `fs` 错误 | 初始化时 `mkdir` 失败 | 初始化中止，1 秒内的写入被跳过，之后重新尝试初始化。修正权限或 `path`。 |
| `Failed to initialize FileManager` — 底层错误 | `init()` 抛错 | 同上；错误保留在实例上。 |
| `Failed to initialize current file` — 底层错误 | 当天分片的 `readdir` / `stat` 失败 | 直到下一次初始化成功前，写入被跳过。 |
| `file_write_after_retries` — 最后一次写入错误 | 写入器内 `retryCount + 1` 次尝试全部失败 | 每次尝试之间关闭并重开描述符；失败上报一次后继续抛给 `Logger.handleWriteError`。 |
| `file_write` — 写入错误或写入器已抛出的错误 | 某条日志写文件失败 | 触发 `fileWriteError` 与 `error` 事件，可选控制台降级。控制台与 transport 仍会收到该条目。 |
| `file_write_sync` — 写入错误 | 退出钩子写入失败 | 退出阶段不重试，该行丢失。 |
| `async_queue_flush` — 写入错误 | 批次刷盘失败 | 批次放回队列头部，按退避等待，连续失败达到 `failureThreshold` 时熔断。 |
| `async_queue_stop` — `<n> unwritten messages were discarded on shutdown` | `close()` 耗尽重试次数后丢弃剩余日志 | 日志丢失；先检查写入错误和磁盘吞吐。若刷新间隔过长造成积压，可缩短 `flushInterval`。 |
| `transport_write` — 抛出的值 | `Transport.write()` 抛错或 reject | 该条目跳过这个 transport，其它通道继续。 |
| `transport_flush` — 抛出的值 | `Transport.flush()` 抛错 | 上报，`flush()` 继续。 |
| `transport_close` — 抛出的值 | `Transport.close()` 抛错 | 上报，`close()` 继续。 |

有三类失败绕过 `errorHandling` 直接走 `console`：给子 logger 传 `file` 配置、`updateConfig` 期间 `FileManager.close()` 失败、用户的事件 handler 或 `onError` 回调自身抛错。它们用 `console.warn` / `console.error` 打印，不会被 `silent: true` 隐藏。

</details>

## 兼容性

<details>
<summary>运行环境、模块格式与升级事项</summary>

| 项目 | 取值 | 说明 |
|---|---|---|
| 运行时 | Node.js `>= 18` | 不发布浏览器、Deno、Bun 专用或 edge-runtime 构建。 |
| 模块格式 | ESM `dist/index.mjs`（`import`）、CommonJS `dist/index.js`（`require`）、类型 `dist/index.d.ts` | 双构建都在包里，无需额外构建步骤。 |
| `exports` 映射 | `.` → `types` / `import` / `require`；`./package.json` | 不暴露其它深层导入路径。 |
| 运行时依赖 | 无 | 只 import Node 内置模块 `fs`、`path`、`zlib`、`util`、`async_hooks`。 |
| 类型 | 随包提供 | 无需 `@types/chaeco__logger`。 |
| 加载期副作用 | 无 | import 不会触碰文件系统。 |
| 协同工具 | Node.js 进程信号（`handleProcessSignals`）、pm2 `pm_id`、cluster `NODE_UNIQUE_ID` | 支撑按进程隔离的文件名与优雅刷盘。 |

浏览器打包器会在 `fs`、`zlib`、`async_hooks` 上失败，这是设计选择：没有纯内存的降级实现。

### 升级

<details>
<summary>默认选项和命名规则变更</summary>

1.1.0 改了 4 个默认值；多数项目不用改代码，但这几项要逐条确认：

- `format.includeStack` 默认 `false` — 依赖 `(file:line)` 就显式开启。
- `console.colors` 按 TTY 判断 — 需要强制就 `colors: true`。
- `format.json` 也作用于控制台 — 拆两个实例，或关掉控制台。
- Node.js `>= 18` — 升级运行时。

pm2 / cluster 用户：文件名现在带进程后缀（`app-pm0-2026-12-11.log`），各 worker 不再互相裁剪；采集规则要同步改，`maxFiles` 现在是按进程计算的。

完整说明（含 before/after）：[docs/migration-1.1.md](docs/migration-1.1.md)。

</details>

</details>

## 文档

<details>
<summary>参数参考、示例与专题指南</summary>

| 文件 | 内容 |
|---|---|
| [README.md](README.md) | 英文版主页：安装、快速开始、API、行为、错误、兼容性。 |
| [README.zh-CN.md](README.zh-CN.md) | 本页，与英文版逐节对应。 |
| [docs/reference.md](docs/reference.md) | 所有选项与默认值、方法、事件，以及 10 条不变量。 |
| [docs/production.md](docs/production.md) | 按 QPS 的推荐配置、熔断参数、监控接入。 |
| [docs/examples.md](docs/examples.md) | 每个特性一个可运行片段：脱敏、上下文、transport、生命周期。 |
| [docs/performance.md](docs/performance.md) | 实测数字与对应开关（`npm run bench` 可复现）。 |
| [docs/migration-1.1.md](docs/migration-1.1.md) | 1.0 → 1.1 升级检查清单与 before/after。 |
| [AGENTS.md](AGENTS.md) | 贡献规则与提交前检查要求。 |
| [CHANGELOG.md](CHANGELOG.md) | 版本变更记录。 |
| [llms.txt](llms.txt) | 面向 LLM 的索引：快速事实、最小示例、逐导出 API 行、约束。 |
| [llms-full.txt](llms-full.txt) | 由 `npm run docs:llms` 生成的上述全部文档合集。 |

图：[architecture.mmd](docs/architecture.mmd)（类图）、[layers.mmd](docs/layers.mmd)（分层）、[log-flow.mmd](docs/log-flow.mmd)（一条日志的完整路径）。

站点：[中文](https://chaeco.github.io/logger/) · [English](https://chaeco.github.io/logger/en/)

`npm run docs:check` 会校验版本号、Node 版本、测试数量、废弃说法、相对链接、导出覆盖与生成的 `llms-full.txt`，CI 每次推送都会跑。

</details>

## 许可证

<details>
<summary>授权协议与版权信息</summary>

MIT © [chaeco](https://github.com/chaeco)

</details>
