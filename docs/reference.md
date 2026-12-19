---
title: 配置参考
summary: 全部选项（LoggerOptions / FileOptions / ConsoleOptions / FormatOptions / AsyncWriteOptions / ErrorHandlingOptions）的类型、默认值与语义，外加级别优先级、事件、方法表与 10 条不变量。
tags: [reference, defaults, options, invariants]
---

# 配置参考（唯一权威）

> 这份表是**所有默认值与语义的唯一出处**。README、website、其他 docs 若与本文冲突，以本文为准。
> 版本：1.1.1 · 运行时：Node.js ≥ 18

---

## LoggerOptions

| 选项 | 类型 | 默认值 | 说明 |
|------|------|--------|------|
| `level` | `LogLevel` | `'info'` | 低于该级别的日志不处理 |
| `name` | `string` | `undefined` | 出现在日志行中，child 为 `parent:child` |
| `file` | `FileOptions` | 见下 | 文件输出 |
| `console` | `ConsoleOptions` | 见下 | 控制台输出 |
| `format` | `FormatOptions` | 见下 | 格式化 |
| `async` | `AsyncWriteOptions` | 见下 | 异步批量写入 |
| `errorHandling` | `ErrorHandlingOptions` | 见下 | 内部错误处理 |
| `transports` | `Transport[]` | `[]` | 自定义输出目标 |
| `context` | `Record<string, unknown>` | `undefined` | 静态上下文字段 |
| `flushOnExit` | `boolean` | `true` | 进程正常退出时同步刷队列（仅异步模式） |

### FileOptions

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `enabled` | `true` | 关闭后不再创建目录/文件 |
| `path` | `'./logs'` | 日志目录，不存在时自动创建 |
| `filename` | `'app'` | 文件名前缀（`/`、`\` 会被替换为 `_` 防止目录穿越） |
| `maxSize` | `10 * 1024 * 1024` | 单文件字节上限，超限后开新分片 |
| `maxFiles` | `30` | 物理文件总数上限（`.log` + `.log.gz`，**含当前活跃文件**） |
| `maxAge` | `30` | 保留天数，按文件名中的日期计算 |
| `compress` | `false` | 非当日分片合并为 `-YYYY-MM-DD.log.gz` |
| `retryCount` | `3` | 写入失败重试次数 |
| `retryDelay` | `100` | 重试间隔基数（ms），第 n 次等待 `retryDelay × n` |
| `splitByProcess` | **自动** | pm2 / cluster 下自动给文件名加进程后缀（见下方「多进程」） |

文件命名：`{filename}-{YYYY-MM-DD}.log`，分片依次为 `.1.log`、`.2.log`……

### ConsoleOptions

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `enabled` | `true` | 关闭后不产生任何 stdout/stderr 输出 |
| `colors` | **自动** | `undefined` 时按 `stdout.isTTY` 判断；`NO_COLOR` 关闭、`FORCE_COLOR` 强制开启 |
| `timestamp` | `true` | 控制台是否带时间戳（文件日志始终带） |

### FormatOptions

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `enabled` | `false` | 是否启用自定义 `formatter` 函数 |
| `formatter` | `undefined` | `(entry: LogEntry) => string`，抛错时回退默认格式 |
| `timestampFormat` | `'YYYY-MM-DD HH:mm:ss.SSS'` | 支持 `YYYY/MM/DD/HH/mm/ss/SSS`，可重复出现 |
| `includeStack` | **`false`** | 是否解析并输出调用者 `file:line`（性能开销明显） |
| `includeName` | `true` | 是否输出 `name` |
| `json` | `false` | JSON 输出，**同时作用于控制台与文件** |
| `jsonIndent` | `0` | JSON 缩进空格数 |
| `redact` | `undefined` | 需脱敏的字段路径，`*` 匹配任意一层 |
| `maxMessageLength` | `undefined` | 单条日志最大字符数，超出后截断并追加 `…(+N chars)` 标记，0 / 不设置表示不限制 |

### AsyncWriteOptions

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `enabled` | `false` | 关闭时每条日志同步写盘 |
| `queueSize` | `5000` | 内存队列上限，非正安全整数时回退 5000 |
| `batchSize` | `200` | 每批写入的消息条数；非正整数回退到默认值 |
| `flushInterval` | `500` | 最长等待时间（ms） |
| `overflowStrategy` | `'block'` | 队列满时：`'drop'` 丢新消息 / `'block'` 等待 |
| `failureThreshold` | `10` | 连续失败多少次后熔断 |
| `backoffBase` | `50` | 失败退避基数（ms），按 2 的幂增长 |
| `backoffMax` | `2000` | 退避上限（ms） |
| `blockTimeout` | `5000` | `block` 下单条消息最长等待时间（ms），超时丢弃 |

### ErrorHandlingOptions

| 选项 | 默认值 | 说明 |
|------|--------|------|
| `silent` | `true` | 抑制内部失败向 stderr 的输出；仍会走 `onError` 与事件 |
| `onError` | `undefined` | `(error, context) => void`，内部失败统一入口 |
| `fallbackToConsole` | `true` | 与 `silent: false` 配合，写入失败时降级打印 |

---

## 级别与优先级

`debug` (0) < `info` (1) < `warn` (2) < `error` (3) < `silent` (999)

`level: 'warn'` 只会输出 `warn` 及以上；`level: 'silent'` 全静默。
未知级别字符串一律不输出（防止运行时脏数据导致 `NaN` 比较）。

---

## 事件

| 事件 | 触发时机 | `data` |
|------|----------|--------|
| `levelChange` | `setLevel()` | `{ oldLevel, newLevel }` |
| `fileWriteError` | 文件写入最终失败 | `{ message }`（`event.error` 为原始错误） |
| `error` | 内部错误（含 `file_write`） | `{ context }` |
| `drop` | 异步队列丢弃日志 | `{ dropped }` 累计条数，按首次 / 每 1000 条节流 |

---

## 方法

| 方法 | 说明 |
|------|------|
| `debug/info/warn/error(...args)` | 记录日志 |
| `log(level, ...args)` | 动态级别入口 |
| `levelEnabled(level)` | 该级别是否会输出（用于跳过昂贵参数构造） |
| `setLevel/getLevel` | 运行时调整级别 |
| `child(name)` | 子 logger，跟随文件写入器切换并共享事件总线；关闭子级不释放共享 transport |
| `runWithContext(ctx, fn)` | 在异步上下文中执行，日志自动带 `context` |
| `getContext()` | 读取当前生效的上下文 |
| `configureFormat/configureErrorHandling` | 局部更新配置 |
| `updateConfig(options)` | 运行时重配（支持重建写入器） |
| `flush()` | 等待在写批次、尝试排空调用时的队列并刷新 transport；实例仍可用，不执行 `fsync` |
| `close()` | 拒绝新日志、等待在写批次、有限次重试剩余写入，再释放句柄并关闭 transport |
| `getQueueStatus()` | `{ size, isWriting, degraded, dropped }` |
| `handleProcessSignals(signals?, timeoutMs?)` | 接管信号：先刷盘再按原语义退出，返回卸载函数（默认 `['SIGINT','SIGTERM']` / 1000ms） |

---

## 不变量（改代码前请先读）

1. **一条日志 = 一行**。`message` 含换行会破坏按行解析；JSON 模式已转义。
2. **文件日志始终带时间戳**，与控制台 `timestamp` 开关无关。
3. **`includeStack` 默认关闭**。开启会为每条日志捕获调用栈，官方基准约 4.7× 开销。
4. **当前活跃文件永远不被裁剪**，`maxFiles`/`maxAge` 都不会删它。
5. **批次会在 `maxSize` 边界切分**，单文件最多超出一条消息的长度。
6. **`block` 有上界**：退避 + 熔断 + `blockTimeout`，磁盘故障时降级为丢弃而不是自旋。
7. **child 与父共享同一写入器和事件总线**，跨进程不共享。
8. **脱敏发生在写入任何通道之前**，文件 / 控制台 / transport 看到的是同一份脱敏数据。
9. **多进程（pm2 / cluster）默认按进程拆分文件名**：检测到 `pm_id` / `NODE_APP_INSTANCE` / `NODE_UNIQUE_ID` 时，文件名变成 `{filename}-pm0-2026-12-11.log`。
   每个进程只轮转、只裁剪自己的文件。`maxFiles` 因此是**按进程**计算的：N 个进程最多占 N × maxFiles 个文件。
   若显式设置 `splitByProcess: false`，则退回「多进程共享同一文件」，此时轮转与裁剪会互相踩，属于不受支持的行为。
10. **被信号杀死时不会执行 `process.on('exit')`**。需要保证最后一批日志落盘，用 `logger.handleProcessSignals()`（pm2 重启走 SIGINT）。
