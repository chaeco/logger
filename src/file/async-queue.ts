import { AsyncWriteOptions, ErrorReporter } from '../core/types'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** 内部实际使用的完整配置 */
type ResolvedOptions = Required<AsyncWriteOptions>

function positiveSize(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback
}

/**
 * 异步写入队列 - 批量缓冲日志消息，按批次大小或定时间隔写入。
 *
 * 失败处理是这里最关键的部分：
 * 队列满 + 磁盘写不进去时，绝不能无限自旋（那会把事件循环饿死，服务整体假死）。
 * 因此设置了三级保护：
 *  1. 失败后退避（指数增长，有上限）
 *  2. 连续失败达到阈值后熔断，直接丢弃新消息并上报
 *  3. block 策略有单条消息的等待上限
 * 熔断后定时器仍会低频探测，写成功即自动恢复。
 * @internal
 */
export class AsyncQueue {
  private queue: string[] = []
  private isWriting = false
  /** 已经从 queue 取走的批次仍可能在重试；flush/stop 必须等待其结果。 */
  private inFlight?: Promise<boolean>
  private isStopping = false
  private stopping?: Promise<void>
  private flushTimer?: NodeJS.Timeout
  private readonly options: ResolvedOptions
  private readonly onFlush: (messages: string[]) => Promise<void>
  private readonly onError: ErrorReporter
  /** 丢弃回调：把「累计丢了多少条」暴露给上层（Logger 会转成 drop 事件） */
  private readonly onDrop?: (total: number) => void

  /** 连续失败次数，成功一次即归零 */
  private consecutiveFailures = 0
  /** 熔断状态：为 true 时新消息直接丢弃，定时器仍做低频探测 */
  private degraded = false
  /** 累计丢弃条数（drop 策略 / 熔断 / 等待超时） */
  private dropped = 0

  constructor(
    options: AsyncWriteOptions,
    onFlush: (messages: string[]) => Promise<void>,
    onError?: ErrorReporter,
    onDrop?: (total: number) => void
  ) {
    this.options = {
      enabled: options.enabled ?? true,
      queueSize: positiveSize(options.queueSize, 5000),
      batchSize: positiveSize(options.batchSize, 200),
      flushInterval: options.flushInterval ?? 500,
      overflowStrategy: options.overflowStrategy ?? 'block',
      failureThreshold: options.failureThreshold ?? 10,
      backoffBase: options.backoffBase ?? 50,
      backoffMax: options.backoffMax ?? 2000,
      blockTimeout: options.blockTimeout ?? 5000,
    }
    this.onFlush = onFlush
    this.onDrop = onDrop
    this.onError =
      onError ??
      ((error, context) => {
        console.error(`@chaeco/logger: ${context}:`, error.message)
      })
  }

  get size(): number {
    return this.queue.length
  }
  get writing(): boolean {
    return this.isWriting
  }
  /** 是否处于熔断状态 */
  get isDegraded(): boolean {
    return this.degraded
  }
  /** 累计丢弃条数 */
  get droppedCount(): number {
    return this.dropped
  }

  /** 启动定时刷新器 */
  start(): void {
    if (this.flushTimer || this.isStopping) return
    this.flushTimer = setInterval(() => {
      if (this.isStopping || this.queue.length === 0) return
      // 熔断状态下也继续探测：写成功会自动恢复
      void this.flush()
    }, this.options.flushInterval)
    // unref 使定时器不阻止进程自然退出（进程中只剩这个定时器时可以退出）
    this.flushTimer.unref?.()
  }

  /** 将消息加入队列 */
  async enqueue(message: string): Promise<void> {
    // 关闭期间拒绝新消息，避免 stop() 提前终止
    if (this.isStopping) return
    if (this.degraded) {
      this.recordDrop()
      return
    }

    const deadline = Date.now() + this.options.blockTimeout

    while (this.queue.length >= this.options.queueSize) {
      if (this.isStopping || this.options.overflowStrategy === 'drop') {
        this.recordDrop()
        return
      }
      if (this.degraded) {
        this.recordDrop()
        return
      }
      if (Date.now() >= deadline) {
        // 等待超时：宁可丢日志也不能拖住业务线程
        this.recordDrop()
        return
      }

      if (this.isWriting) {
        // 正在写入时不要忙等，让出事件循环
        await sleep(10)
      } else {
        const failuresBefore = this.consecutiveFailures
        await this.flush()
        if (this.consecutiveFailures > failuresBefore) {
          // 刚好失败：退避后再试，避免死循环打爆 CPU
          await sleep(this.backoffDelay())
        }
      }
    }

    // 等待空位期间可能已关闭或熔断，此时不能向无人消费的队列追加。
    if (this.isStopping || this.degraded) {
      this.recordDrop()
      return
    }
    this.queue.push(message)
    if (!this.isWriting && this.queue.length >= this.options.batchSize) {
      await this.flush()
    }
  }

  /**
   * 立即刷新队列。
   * @returns 是否成功（队列为空也视为成功）
   */
  async flush(): Promise<boolean> {
    if (this.inFlight) return this.inFlight
    if (this.isWriting || this.queue.length === 0) return this.queue.length === 0
    this.isWriting = true
    this.inFlight = this.writeBatch()
    try {
      return await this.inFlight
    } finally {
      this.inFlight = undefined
      this.isWriting = false
    }
  }

  /** 只等待调用时已入队的批次；持续到达的新日志不能无限拖延 flush。 */
  async drain(): Promise<void> {
    const batches = Math.ceil(this.queue.length / this.options.batchSize)
    if (this.inFlight && !(await this.inFlight)) return
    for (let i = 0; i < batches && this.queue.length; i++) {
      // 不在这里立即重试，失败批次已回队，交给定时器或 stop 的有限重试。
      if (!(await this.flush())) return
    }
  }

  private async writeBatch(): Promise<boolean> {
    const messages = this.queue.splice(0, this.options.batchSize)
    try {
      await this.onFlush(messages)
      this.consecutiveFailures = 0
      this.degraded = false
      return true
    } catch (error) {
      this.queue.unshift(...messages)
      this.consecutiveFailures++
      if (this.consecutiveFailures >= this.options.failureThreshold) {
        this.degraded = true
      }
      this.reportFailure(error)
      return false
    }
  }

  /** 停止定时器并持续刷新直到队列完全清空 */
  stop(): Promise<void> {
    return (this.stopping ??= this.stopOnce())
  }

  private async stopOnce(): Promise<void> {
    if (this.flushTimer) {
      clearInterval(this.flushTimer)
      this.flushTimer = undefined
    }
    this.isStopping = true
    // 正在写的批次可能失败并退回队列；其结果确定后再计算重试预算。
    if (this.inFlight) await this.inFlight

    // 循环直到队列彻底清空（每次最多写 batchSize 条）。
    // 若 onFlush 持续失败，flush() 会将消息退回队列，此处设置最大重试轮次防止死循环。
    const maxAttempts = Math.ceil(this.queue.length / this.options.batchSize) + 3
    let attempts = 0

    while (this.queue.length > 0 && attempts < maxAttempts) {
      if (this.isWriting) {
        await sleep(10)
        attempts++
        continue
      }
      const ok = await this.flush()
      attempts++
      // 连续失败时退避，避免关闭流程把 CPU 打满
      if (!ok && this.consecutiveFailures > 1) {
        await sleep(this.backoffDelay())
      }
    }

    if (this.queue.length > 0) {
      // 关停已耗尽重试预算。先释放队列，重复 stop 时不能再次发送或重复计数。
      const discarded = this.queue.length
      this.queue.length = 0
      for (let i = 0; i < discarded; i++) this.recordDrop()
      this.onError(
        new Error(`${discarded} unwritten messages were discarded on shutdown`),
        'async_queue_stop'
      )
    }
  }

  /**
   * 同步清空队列（进程退出前的兜底）。
   * 退出阶段无法 await，只能一次性把剩余消息交给同步写入函数。
   */
  drainSync(write: (messages: string[]) => void): void {
    if (this.queue.length === 0) return
    const batch = this.queue.splice(0, this.queue.length)
    try {
      write(batch)
    } catch {
      /* 退出阶段不再重试 */
    }
  }

  // ─── 内部 ────────────────────────────────────────────────

  /** 记录一次丢弃，并按节流上报（避免高并发下每个丢包都触发回调） */
  private recordDrop(): void {
    this.dropped++
    if (!this.onDrop) return
    if (this.dropped === 1 || this.dropped % 1000 === 0) {
      try {
        this.onDrop(this.dropped)
      } catch {
        /* 回调异常不影响主流程 */
      }
    }
  }

  private backoffDelay(): number {
    const exp = Math.min(this.options.failureThreshold, Math.max(0, this.consecutiveFailures - 1))
    return Math.min(this.options.backoffBase * Math.pow(2, exp), this.options.backoffMax)
  }

  /** 上报失败；高频重复失败只报一次，避免把 stderr 刷爆 */
  private reportFailure(error: unknown): void {
    const err = error instanceof Error ? error : new Error(String(error))
    if (this.consecutiveFailures === 1 || this.consecutiveFailures % 100 === 0) {
      this.onError(err, 'async_queue_flush')
    }
  }
}
