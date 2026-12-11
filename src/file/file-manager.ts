import { FileOptions, AsyncWriteOptions, ErrorReporter } from '../core/types'
import { NodeWriter } from './node-writer'
import { AsyncQueue } from './async-queue'
import { applyProcessSuffix } from './process-id'

/** 初始化失败后，两次重试之间的最小间隔，避免每条日志都去撞一次墙 */
const REINIT_INTERVAL_MS = 1000

/**
 * 文件管理器 - 管理日志文件写入（仅 Node.js）。
 * @internal
 */
export class FileManager {
  private isInitialized = false
  private initError?: Error
  private nodeWriter: NodeWriter
  private asyncQueue?: AsyncQueue
  private readonly options: Required<FileOptions>
  private readonly asyncOptions?: AsyncWriteOptions
  private readonly reporter: ErrorReporter
  private readonly onDrop?: (total: number) => void
  private lastInitAttempt = 0

  constructor(
    options: FileOptions = {},
    asyncOptions?: AsyncWriteOptions,
    reporter?: ErrorReporter,
    onDrop?: (total: number) => void
  ) {
    this.onDrop = onDrop
    this.reporter =
      reporter ??
      ((error, context) => {
        console.warn(`@chaeco/logger: ${context}:`, error.message)
      })
    this.asyncOptions = asyncOptions
    this.options = {
      enabled: options.enabled ?? true,
      path: options.path ?? './logs',
      maxSize: options.maxSize ?? 10 * 1024 * 1024,
      maxFiles: options.maxFiles ?? 30,
      // 多进程（pm2 / cluster）：默认按进程拆分文件名，
      // 否则 N 个进程会各自轮转、互相删掉对方正在写的文件
      filename: applyProcessSuffix(options.filename ?? 'app', options.splitByProcess),
      maxAge: options.maxAge ?? 30,
      compress: options.compress ?? false,
      retryCount: options.retryCount ?? 3,
      retryDelay: options.retryDelay ?? 100,
      splitByProcess: options.splitByProcess ?? true,
    }

    this.nodeWriter = new NodeWriter(this.options, this.reporter)
    if (asyncOptions?.enabled) {
      const ao: Required<AsyncWriteOptions> = {
        enabled: asyncOptions.enabled,
        queueSize: asyncOptions.queueSize ?? 5000,
        batchSize: asyncOptions.batchSize ?? 200,
        flushInterval: asyncOptions.flushInterval ?? 500,
        overflowStrategy: asyncOptions.overflowStrategy ?? 'block',
        failureThreshold: asyncOptions.failureThreshold ?? 10,
        backoffBase: asyncOptions.backoffBase ?? 50,
        backoffMax: asyncOptions.backoffMax ?? 2000,
        blockTimeout: asyncOptions.blockTimeout ?? 5000,
      }
      this.asyncQueue = new AsyncQueue(
        ao,
        (msgs) => this.nodeWriter.writeBatch(msgs),
        (error, context) => this.reporter(error, context),
        this.onDrop
      )
      this.asyncQueue.start()
    }
  }

  /** 提前初始化（可选，首次写入时也会自动初始化） */
  public init(): void {
    if (this.isInitialized) return
    try {
      this.nodeWriter.init()
      if (this.nodeWriter.initError) this.initError = this.nodeWriter.initError
      else this.isInitialized = true
    } catch (e) {
      this.initError = e instanceof Error ? e : new Error(String(e))
      this.reporter(this.initError, 'Failed to initialize FileManager')
    }
  }

  async write(message: string): Promise<void> {
    if (!this.options.enabled) return

    if (!this.isInitialized) {
      const now = Date.now()
      if (this.initError && now - this.lastInitAttempt < REINIT_INTERVAL_MS) {
        // 刚失败过：别再撞墙，直接丢弃（错误已经上报过一次）
        return
      }
      this.lastInitAttempt = now
      this.initError = undefined
      this.isInitialized = false
      this.init()
      if (this.initError) return
    }

    if (this.asyncQueue) {
      await this.asyncQueue.enqueue(message)
      return
    }

    await this.nodeWriter.write(message)
  }

  /** 把队列中剩余消息全部刷到磁盘 */
  async flush(): Promise<void> {
    if (!this.asyncQueue) return
    let guard = 0
    while (this.asyncQueue.size > 0 && guard < 1000) {
      const ok = await this.asyncQueue.flush()
      if (!ok) break
      guard++
    }
  }

  /** 获取当前文件配置（只读），供 child logger 复制时使用 */
  getOptions(): Readonly<Required<FileOptions>> {
    return this.options
  }

  /** 获取异步写入配置（只读），供 child logger 继承异步策略 */
  getAsyncOptions(): Readonly<AsyncWriteOptions> | undefined {
    return this.asyncOptions
  }

  /** 关闭存储，刷新剩余队列并释放文件句柄 */
  async close(): Promise<void> {
    await this.asyncQueue?.stop()
    // 等待后台压缩完成，避免退出时留下 .tmp / .bak 残留
    await this.nodeWriter.closeAsync()
  }

  /**
   * 同步兜底刷新：进程即将退出时使用。
   * 只能处理同步部分——队列里的消息走同步追加，避免最后一批日志丢失。
   */
  flushSync(): void {
    const queue = this.asyncQueue
    if (queue) {
      queue.drainSync((batch) => this.nodeWriter.writeBatchSync(batch))
    }
    this.nodeWriter.flushSync()
  }

  /** 获取异步队列状态 */
  getQueueStatus(): { size: number; isWriting: boolean; degraded: boolean; dropped: number } {
    return {
      size: this.asyncQueue?.size ?? 0,
      isWriting: this.asyncQueue?.writing ?? false,
      degraded: this.asyncQueue?.isDegraded ?? false,
      dropped: this.asyncQueue?.droppedCount ?? 0,
    }
  }
}
