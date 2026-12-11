import { AsyncLocalStorage } from 'async_hooks'
import {
  LogLevel,
  LoggerOptions,
  LogEntry,
  LoggerEventType,
  LoggerEventHandler,
  LoggerEvent,
  FormatOptions,
  ErrorHandlingOptions,
  Transport,
  TransportFormat,
  ErrorReporter,
} from './types'
import { FileManager } from '../file/file-manager'
import { CallerInfoHelper } from '../utils/caller-info'
import { LogFormatter } from '../utils/formatter'
import { formatNow } from '../utils/date-utils'
import { redact } from '../utils/redact'

/**
 * 异步上下文存储。用于把 requestId / traceId 之类的信息
 * 自动带进每条日志，不必手动透传。
 */
const contextStorage = new AsyncLocalStorage<Record<string, unknown>>()

/** 需要在进程退出前同步刷新的 FileManager 集合 */
const pendingFlushers = new Set<FileManager>()
let exitHookInstalled = false

function registerExitFlush(fileManager: FileManager): void {
  pendingFlushers.add(fileManager)
  if (exitHookInstalled) return
  exitHookInstalled = true
  // 同步兜底：进程正常退出时把队列里剩下的日志写掉。
  // 注意 'exit' 回调里不能有异步操作，因此走同步写入路径。
  process.once('exit', () => {
    for (const fm of pendingFlushers) {
      try {
        fm.flushSync()
      } catch {
        /* 退出阶段不再抛错 */
      }
    }
  })
}

/**
 * 自动判断是否应该着色。
 * 管道 / CI / 日志采集场景下 stdout 不是 TTY，着色只会污染日志。
 */
function detectColorSupport(): boolean {
  const env = process.env
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return false
  if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0')
    return true
  return Boolean(process.stdout?.isTTY)
}

/**
 * 日志器主类
 * @remarks
 * 扁平结构，无继承。支持多级别日志、彩色控制台输出、文件写入、事件钩子与子 Logger。
 * 仅支持 Node.js 运行时。
 */
export class Logger {
  private level: LogLevel
  private readonly name: string | undefined
  private fileManager: FileManager | undefined
  private readonly ownsFileManager: boolean
  private fileEnabled: boolean
  private consoleEnabled: boolean
  private readonly formatter: LogFormatter
  private callerInfoHelper = new CallerInfoHelper()
  private eventHandlers: Map<LoggerEventType, LoggerEventHandler[]> = new Map()
  private readonly errorHandling: Required<ErrorHandlingOptions> = {
    silent: true,
    onError: undefined as any,
    fallbackToConsole: true,
  }
  private readonly levelPriority: Record<LogLevel, number> = {
    debug: 0,
    info: 1,
    warn: 2,
    error: 3,
    silent: 999,
  }
  private readonly transports: Transport[]
  private readonly staticContext?: Record<string, unknown>
  private readonly flushOnExit: boolean
  private closed = false

  constructor(options: LoggerOptions = {}, sharedFileManager?: FileManager) {
    this.level = options.level ?? 'info'
    this.name = options.name
    this.ownsFileManager = !sharedFileManager
    this.fileEnabled = options.file?.enabled ?? true
    this.transports = options.transports ? [...options.transports] : []
    this.staticContext = options.context
    this.flushOnExit = options.flushOnExit ?? true

    if (sharedFileManager) {
      this.fileManager = sharedFileManager
    } else if (options.file?.enabled !== false) {
      this.fileManager = new FileManager(
        options.file,
        options.async,
        this.reportError,
        this.handleDrop
      )
    }

    this.consoleEnabled = options.console?.enabled ?? true

    this.formatter = new LogFormatter({
      consoleColors: options.console?.colors ?? detectColorSupport(),
      consoleTimestamp: options.console?.timestamp ?? true,
      format: {
        enabled: options.format?.enabled ?? false,
        timestampFormat: options.format?.timestampFormat ?? 'YYYY-MM-DD HH:mm:ss.SSS',
        formatter: options.format?.formatter,
        includeStack: options.format?.includeStack ?? false,
        includeName: options.format?.includeName ?? true,
        json: options.format?.json ?? false,
        jsonIndent: options.format?.jsonIndent ?? 0,
        redact: options.format?.redact,
        maxMessageLength: options.format?.maxMessageLength,
      },
    })

    if (options.errorHandling) this.configureErrorHandling(options.errorHandling)

    // 只有异步队列才有「进程退出丢日志」的风险，同步写入不需要钩子
    if (this.ownsFileManager && this.fileManager?.getAsyncOptions()?.enabled && this.flushOnExit) {
      registerExitFlush(this.fileManager)
    }
  }

  // ─── 初始化 ──────────────────────────────────────────────

  init(): void {
    this.fileManager?.init()
  }

  // ─── 核心日志方法 ─────────────────────────────────────────

  debug(...args: any[]): void {
    this.log('debug', ...args)
  }
  info(...args: any[]): void {
    this.log('info', ...args)
  }
  warn(...args: any[]): void {
    this.log('warn', ...args)
  }
  error(...args: any[]): void {
    this.log('error', ...args)
  }

  /**
   * 通用入口：按动态等级记录。
   * 同时配合 `levelEnabled()` 可以避免构造昂贵的日志参数。
   */
  log(level: LogLevel, ...args: any[]): void {
    if (this.closed) return
    if (!this.shouldLog(level)) return
    if (!this.hasAnySink()) return

    const entry = this.createLogEntry(level, ...args)
    this.writeToConsole(entry)
    this.writeToFile(entry)
    this.writeToTransports(entry)
  }

  // ─── 等级控制 ─────────────────────────────────────────────

  setLevel(level: LogLevel): void {
    const old = this.level
    this.level = level
    this.emitEvent('levelChange', `日志等级已从 ${old} 更改为 ${level}`, undefined, {
      oldLevel: old,
      newLevel: level,
    })
  }

  getLevel(): LogLevel {
    return this.level
  }

  /**
   * 当前等级是否会记录。
   * 用于避免在关闭级别上还去构造昂贵的日志参数：
   * `if (log.levelEnabled('debug')) log.debug(JSON.stringify(big))`
   */
  levelEnabled(level: LogLevel): boolean {
    return this.shouldLog(level)
  }

  // ─── 上下文 ───────────────────────────────────────────────

  /**
   * 在指定上下文中执行函数，期间产生的日志都会自动带上这些字段。
   * @example
   * await log.runWithContext({ requestId }, () => handle(req))
   */
  runWithContext<T>(context: Record<string, unknown>, fn: () => T): T {
    return contextStorage.run({ ...contextStorage.getStore(), ...context }, fn)
  }

  /** 当前生效的上下文（静态 context + 异步上下文） */
  getContext(): Record<string, unknown> | undefined {
    const dynamic = contextStorage.getStore()
    if (!this.staticContext && !dynamic) return undefined
    return { ...this.staticContext, ...dynamic }
  }

  // ─── 配置 ─────────────────────────────────────────────────

  configureFormat(options: Partial<FormatOptions>): void {
    this.formatter.updateFormat(options)
  }

  configureErrorHandling(options: ErrorHandlingOptions): void {
    if (options.silent !== undefined) this.errorHandling.silent = options.silent
    if (options.onError !== undefined) this.errorHandling.onError = options.onError
    if (options.fallbackToConsole !== undefined)
      this.errorHandling.fallbackToConsole = options.fallbackToConsole
  }

  async updateConfig(options: LoggerOptions): Promise<void> {
    if (options.level !== undefined) this.setLevel(options.level)
    if (options.console !== undefined) {
      this.consoleEnabled = options.console.enabled ?? this.consoleEnabled
      this.formatter.settings.consoleColors =
        options.console.colors ?? this.formatter.settings.consoleColors
      this.formatter.settings.consoleTimestamp =
        options.console.timestamp ?? this.formatter.settings.consoleTimestamp
    }
    if (options.errorHandling) this.configureErrorHandling(options.errorHandling)
    if (options.format) this.configureFormat(options.format)

    const asyncChanged = options.async !== undefined

    if (options.file !== undefined) {
      this.fileEnabled = options.file.enabled ?? this.fileEnabled

      if (!this.ownsFileManager) {
        // child logger 共享父级 FileManager，文件配置变更不生效
        if (options.file.enabled !== false) {
          console.warn(
            '@chaeco/logger: updateConfig file options ignored for child logger (shares parent FileManager)'
          )
        }
      } else if (options.file.enabled === false) {
        if (this.fileManager) {
          try {
            await this.fileManager.close()
          } catch (e) {
            console.warn(
              '@chaeco/logger: Failed to close FileManager while disabling file output:',
              e instanceof Error ? e.message : String(e)
            )
          }
          pendingFlushers.delete(this.fileManager)
          this.fileManager = undefined
        }
      } else {
        // 文件配置变更时重建 FileManager（路径/轮转/压缩/异步策略）
        if (this.fileManager) {
          try {
            await this.fileManager.close()
          } catch (e) {
            console.warn(
              '@chaeco/logger: Failed to close previous FileManager while applying file config changes:',
              e instanceof Error ? e.message : String(e)
            )
          }
          pendingFlushers.delete(this.fileManager)
        }
        const mergedFile = { ...this.fileManager?.getOptions(), ...options.file }
        const mergedAsync = options.async ?? this.fileManager?.getAsyncOptions()
        this.fileManager = new FileManager(
          mergedFile,
          mergedAsync,
          this.reportError,
          this.handleDrop
        )
        if (mergedAsync?.enabled && this.flushOnExit) registerExitFlush(this.fileManager)
      }
    } else if (asyncChanged && this.ownsFileManager && this.fileManager) {
      // 只改异步策略：用现有文件配置重建
      const mergedAsync = { ...this.fileManager.getAsyncOptions(), ...options.async }
      const fileOptions = this.fileManager.getOptions()
      try {
        await this.fileManager.close()
      } catch (e) {
        console.warn(
          '@chaeco/logger: Failed to close FileManager while applying async config changes:',
          e instanceof Error ? e.message : String(e)
        )
      }
      pendingFlushers.delete(this.fileManager)
      this.fileManager = new FileManager(
        fileOptions,
        mergedAsync,
        this.reportError,
        this.handleDrop
      )
      if (mergedAsync.enabled && this.flushOnExit) registerExitFlush(this.fileManager)
    }
  }

  // ─── 事件 ────────────────────────────────────────────────

  on(type: LoggerEventType, handler: LoggerEventHandler): void {
    if (!this.eventHandlers.has(type)) this.eventHandlers.set(type, [])
    this.eventHandlers.get(type)!.push(handler)
  }

  off(type: LoggerEventType, handler: LoggerEventHandler): void {
    const handlers = this.eventHandlers.get(type)
    if (!handlers) return
    const i = handlers.indexOf(handler)
    if (i > -1) handlers.splice(i, 1)
  }

  // ─── 子 Logger ───────────────────────────────────────────

  child(name: string): Logger {
    const { consoleColors, consoleTimestamp, format } = this.formatter.settings
    const opts: LoggerOptions = {
      level: this.level,
      name: this.name ? `${this.name}:${name}` : name,
      console: {
        enabled: this.consoleEnabled,
        colors: consoleColors,
        timestamp: consoleTimestamp,
      },
      format: { ...format },
      errorHandling: { ...this.errorHandling },
      transports: this.transports,
      context: this.staticContext,
      flushOnExit: false,
    }
    const fmOpts = this.fileManager?.getOptions()
    if (this.fileManager && fmOpts) {
      // 注意：child logger 与父级共享同一个 FileManager（见下方 new Logger(opts, this.fileManager)），
      // 这里的 file 配置仅用于让子级携带配置信息，实际写入路径/轮转/压缩均由共享的父级 FileManager 决定。
      opts.file = { ...fmOpts, enabled: true }
      opts.async = this.fileManager.getAsyncOptions()
    } else {
      opts.file = { enabled: false }
    }

    const child = new Logger(opts, this.fileManager)
    // 共享事件总线与调用点缓存：子级的问题父级也能收到，缓存不重复占内存
    child.eventHandlers = this.eventHandlers
    child.callerInfoHelper = this.callerInfoHelper
    return child
  }

  // ─── 生命周期 ────────────────────────────────────────────

  /** 把缓冲中的日志全部刷到磁盘 */
  async flush(): Promise<void> {
    await this.fileManager?.flush()
    for (const transport of this.transports) {
      try {
        await transport.flush?.()
      } catch (e) {
        this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_flush')
      }
    }
  }

  async close(): Promise<void> {
    if (this.closed) return
    this.closed = true

    if (this.fileManager && this.ownsFileManager) {
      try {
        await this.fileManager.close()
      } catch (e) {
        console.error('Error closing FileManager:', e)
      }
      pendingFlushers.delete(this.fileManager)
    }

    for (const transport of this.transports) {
      try {
        await transport.close?.()
      } catch (e) {
        this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_close')
      }
    }
  }

  /**
   * 接管进程信号，先刷盘再按原语义退出。返回卸载函数。
   *
   * 为什么需要：被信号杀死时 `process.on('exit')` 不会执行，异步队列里的日志会丢。
   * pm2 重启/重载走的就是 SIGINT →（超时后）SIGKILL。
   *
   * 默认只做“有限时间内的优雅关闭”：超时就直接放行，不能因为写日志而卡住退出。
   */
  handleProcessSignals(
    signals: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'],
    timeoutMs = 1000
  ): () => void {
    const registered = new Map<NodeJS.Signals, () => void>()

    for (const signal of signals) {
      const handler = () => {
        // 先摘掉自己，避免重复触发；关闭完成后重新抛出信号，保持默认退出行为
        for (const [sig, fn] of registered) process.removeListener(sig, fn)
        registered.clear()

        const timeout = new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, timeoutMs)
          timer.unref?.()
        })

        Promise.race([this.close(), timeout])
          .catch(() => {})
          .finally(() => {
            process.kill(process.pid, signal)
          })
      }
      process.on(signal, handler)
      registered.set(signal, handler)
    }

    return () => {
      for (const [sig, fn] of registered) process.removeListener(sig, fn)
      registered.clear()
    }
  }

  /** 获取异步队列状态（未启用异步写入时全为 0） */
  getQueueStatus(): { size: number; isWriting: boolean; degraded: boolean; dropped: number } {
    return (
      this.fileManager?.getQueueStatus() ?? {
        size: 0,
        isWriting: false,
        degraded: false,
        dropped: 0,
      }
    )
  }

  // ─── 内部实现 ────────────────────────────────────────────

  private shouldLog(level: LogLevel): boolean {
    const priority = this.levelPriority[level]
    // 未知等级（运行时传入脏数据）一律不记录，避免 NaN 比较产生意外行为
    if (priority === undefined) return false
    return priority >= this.levelPriority[this.level]
  }

  private hasAnySink(): boolean {
    return (
      this.consoleEnabled || (this.fileEnabled && !!this.fileManager) || this.transports.length > 0
    )
  }

  /** 统一的错误上报入口，遵守 silent / onError 配置 */
  private readonly reportError: ErrorReporter = (error, context) => {
    try {
      this.errorHandling.onError?.(error, context)
    } catch (e) {
      // 用户回调自己抛错不能影响日志主流程
      console.error('Error in error handler:', e)
    }
    if (!this.errorHandling.silent) {
      console.error(`[Logger] ${context}:`, error.message)
    }
  }

  /** 队列丢日志时触发 drop 事件，便于接入监控告警 */
  private readonly handleDrop = (total: number): void => {
    this.emitEvent('drop', `异步队列已丢弃 ${total} 条日志`, undefined, { dropped: total })
  }

  private emitEvent(type: LoggerEventType, message: string, error?: Error, data?: any): void {
    const handlers = this.eventHandlers.get(type)
    if (!handlers?.length) return
    const event: LoggerEvent = {
      type,
      message,
      error,
      data,
      timestamp: formatNow('YYYY-MM-DD HH:mm:ss.SSS'),
    }
    for (const h of handlers) {
      try {
        h(event)
      } catch (e) {
        console.error('Error in logger event handler:', e)
      }
    }
  }

  private createLogEntry(level: LogLevel, ...args: any[]): LogEntry {
    let message: string
    let data: any

    if (args.length === 0) {
      message = ''
      data = undefined
    } else if (typeof args[0] === 'string') {
      message = args[0]
      data = args.length === 2 ? args[1] : args.length > 2 ? args.slice(1) : undefined
    } else if (args[0] instanceof Error) {
      message = args[0].message || String(args[0])
      const errPayload: Record<string, unknown> = { message: args[0].message, name: args[0].name }
      if (args[0].stack) errPayload.stack = args[0].stack
      data =
        args.length > 1
          ? { error: errPayload, additionalData: args.slice(1) }
          : { error: errPayload }
    } else {
      message = ''
      data = args.length === 1 ? args[0] : args
    }

    // 脱敏：在进入任何输出通道之前完成，保证文件 / 控制台 / transport 一致
    const redactPaths = this.formatter.settings.format.redact
    if (data !== undefined && redactPaths && redactPaths.length > 0) {
      data = redact(data, redactPaths)
    }

    const entry: LogEntry = {
      level,
      message,
      timestamp: formatNow('YYYY-MM-DD HH:mm:ss.SSS'),
      data,
    }

    const context = this.getContext()
    if (context) entry.context = context
    if (this.name) entry.name = this.name

    if (this.formatter.settings.format.includeStack) {
      const { file, line } = this.callerInfoHelper.getCallerInfo(this.log)
      if (file) entry.file = file
      if (line) entry.line = line
    }

    return entry
  }

  private writeToConsole(entry: LogEntry): void {
    if (!this.consoleEnabled) return
    const msg = this.formatter.formatConsoleMessage(entry)
    if (entry.level === 'error') {
      console.error(msg)
    } else if (entry.level === 'warn') {
      console.warn(msg)
    } else {
      console.log(msg)
    }
  }

  private writeToFile(entry: LogEntry): void {
    if (!this.fileManager || !this.fileEnabled) return
    const msg = this.formatter.formatMessage(entry)
    this.fileManager.write(msg).catch((e) => this.handleWriteError(e, msg, entry))
  }

  private writeToTransports(entry: LogEntry): void {
    if (this.transports.length === 0) return

    // 懒格式化：transport 不调用就不会产生字符串开销
    let plainCache: string | undefined
    let consoleCache: string | undefined
    const format: TransportFormat = {
      plain: () => (plainCache ??= this.formatter.formatMessage(entry)),
      console: () => (consoleCache ??= this.formatter.formatConsoleMessage(entry)),
    }

    for (const transport of this.transports) {
      try {
        const result = transport.write(entry, format) as Promise<void> | void
        if (result && typeof result.catch === 'function') {
          result.catch((e: unknown) =>
            this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_write')
          )
        }
      } catch (e) {
        this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_write')
      }
    }
  }

  private handleWriteError(error: unknown, message: string, entry: LogEntry): void {
    const err = error instanceof Error ? error : new Error(String(error))
    this.reportError(err, 'file_write')

    const preview = message.length > 120 ? message.slice(0, 120) + '…' : message
    this.emitEvent('fileWriteError', `文件写入失败: ${preview}`, err)
    this.emitEvent('error', '内部错误: file_write', err, { context: 'file_write' })

    if (this.errorHandling.fallbackToConsole && !this.errorHandling.silent) {
      console.error('[Logger Fallback]', this.formatter.formatConsoleMessage(entry))
    }
  }
}
