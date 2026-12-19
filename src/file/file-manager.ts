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
  private ready?: Promise<void>
  private readonly activeWrites = new Set<Promise<void>>()
  private closing?: Promise<void>

  constructor(
    options: FileOptions = {},
    asyncOptions?: AsyncWriteOptions,
    reporter?: ErrorReporter,
    onDrop?: (total: number) => void,
    predecessor?: Promise<void>
  ) {
    if (predecessor)
      this.ready = predecessor.then(() => {
        this.ready = undefined
      })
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
      this.asyncQueue = new AsyncQueue(
        asyncOptions,
        (msgs) => this.writeReadyBatch(msgs),
        (error, context) => this.reporter(error, context),
        this.onDrop
      )
      this.asyncQueue.start()
    }
  }

  /** 提前初始化（可选，首次写入时也会自动初始化） */
  public init(): void {
    if (this.isInitialized || this.ready) return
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
    if (!this.options.enabled || this.closing) return
    const write = this.writeAccepted(message)
    this.activeWrites.add(write)
    try {
      await write
    } finally {
      this.activeWrites.delete(write)
    }
  }

  private async writeAccepted(message: string): Promise<void> {
    if (this.asyncQueue) {
      // 容量限制和丢弃统计在调用时生效；不能在切换屏障之外堆积未计数的日志。
      if (!this.ready && !this.ensureInitialized()) return
      await this.asyncQueue.enqueue(message)
      return
    }
    if (this.ready) await this.ready
    if (this.ensureInitialized()) await this.nodeWriter.write(message)
  }

  private async writeReadyBatch(messages: string[]): Promise<void> {
    if (this.ready) await this.ready
    if (!this.ensureInitialized()) throw this.initError
    await this.nodeWriter.writeBatch(messages)
  }

  private ensureInitialized(): boolean {
    if (this.isInitialized) return true
    const now = Date.now()
    // 初始化失败时限制重试频率，避免磁盘故障时每条日志都触发一次重试。
    if (this.initError && now - this.lastInitAttempt < REINIT_INTERVAL_MS) return false
    this.lastInitAttempt = now
    this.initError = undefined
    this.init()
    return this.isInitialized
  }

  /** 等待当前批次，尝试排空调用时已入队的消息；写入失败时保留队列。 */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.activeWrites])
    await this.asyncQueue?.drain()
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
  close(): Promise<void> {
    return (this.closing ??= this.closeAccepted())
  }

  private async closeAccepted(): Promise<void> {
    // 已接收但正等待队列空位、磁盘重试或前一代释放的写入，均属于本代。
    if (this.ready) await this.ready
    await Promise.allSettled([...this.activeWrites])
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
