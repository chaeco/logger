import * as fs from 'fs'
import * as path from 'path'
import * as zlib from 'zlib'
import { promisify } from 'util'
import { todayKey } from '../utils/date-utils'
import { FileOptions } from '../core/types'

const unlink = promisify(fs.unlink)

/** 压缩任务串行化，避免并发读写竞态 */
type Reporter = (error: Error, context: string) => void

/**
 * Node.js 文件写入器 - 管理日志文件的创建、轮转、压缩与清理。
 *
 * 性能要点：保持一个长期打开的文件描述符，用 `fs.writeSync` 追加。
 * 每次 `fs.appendFileSync` 都要 open + write + close，实测比持久 fd 慢两个数量级
 * （Windows 上 3.8k vs 296k 次/秒）。
 * @internal
 */
export class NodeWriter {
  /** NodeWriter 不关心 splitByProcess（那是 FileManager 层的事） */
  private readonly options: Required<Omit<FileOptions, 'splitByProcess'>>
  private readonly report: Reporter

  private currentFilePath = ''
  private currentFileSize = 0
  private fileIndex = 0
  private _initError: Error | undefined

  /** 当前日志文件的常驻描述符；轮转 / 跨天 / 关闭时释放 */
  private fd: number | undefined

  private compressPromise: Promise<void> = Promise.resolve()
  private compressionPending = false

  private static readonly ONE_DAY_MS = 24 * 60 * 60 * 1000

  /** 初始化错误（只读），如果初始化失败则值不为 undefined */
  get initError(): Error | undefined {
    return this._initError
  }

  constructor(options: Required<Omit<FileOptions, 'splitByProcess'>>, reporter?: Reporter) {
    this.options = {
      ...options,
      // 清理文件名中的路径分隔符，防止目录穿越攻击（如 filename: '../../etc/passwd'）
      filename: options.filename.replace(/[/\\]/g, '_'),
    }
    this.report =
      reporter ??
      ((error, context) => {
        console.warn(`@chaeco/logger: ${context}:`, error.message)
      })
  }

  init(): void {
    this._initError = undefined
    this.ensureLogDirectory()
    // 目录建不出来时不必继续（后续写入只会反复失败）
    if (this._initError) return
    this.initializeCurrentFile()
    if (!this._initError) this.cleanupOldFiles()
  }

  /** 当前文件大小（字节） */
  get size(): number {
    return this.currentFileSize
  }

  /** 写入单条消息 */
  async write(message: string): Promise<void> {
    this.checkDateRotation()

    const content = message + '\n'
    const bytes = Buffer.byteLength(content, 'utf8')
    if (this.currentFileSize > 0 && this.currentFileSize + bytes > this.options.maxSize) {
      this.rotateFile()
    }
    await this.appendToFileWithRetry(content)
  }

  /**
   * 批量写入消息（由 AsyncQueue 刷新时调用）。
   * 会在 maxSize 边界处切分批次——否则一个 500 条的大批次能让文件
   * 远远超过 maxSize（实测 2KB 上限产出 67KB 文件）。
   */
  async writeBatch(messages: string[]): Promise<void> {
    if (messages.length === 0) return
    this.checkDateRotation()

    let buffer: string[] = []
    let bufferBytes = 0

    const flushBuffer = async (): Promise<void> => {
      if (buffer.length === 0) return
      // 与单条写入保持一致：先判断是否该换新文件
      if (this.currentFileSize >= this.options.maxSize) this.rotateFile()
      const content = buffer.join('\n') + '\n'
      buffer = []
      bufferBytes = 0
      await this.appendToFileWithRetry(content)
    }

    for (const message of messages) {
      const bytes = Buffer.byteLength(message, 'utf8') + 1
      // 已缓冲内容 + 新消息会超限 → 先落盘并开新文件
      if (buffer.length > 0 && this.currentFileSize + bufferBytes + bytes > this.options.maxSize) {
        await flushBuffer()
        this.rotateFile()
      }
      buffer.push(message)
      bufferBytes += bytes
    }

    await flushBuffer()
  }

  /** 释放文件描述符（同步版本，不等待压缩） */
  close(): void {
    this.closeFd()
  }

  /**
   * 关闭并等待后台压缩完成。
   * 如果不等待，进程正好在此时退出会留下未完成的 .tmp / .bak。
   */
  async closeAsync(): Promise<void> {
    try {
      await this.compressPromise
    } catch {
      /* 压缩失败不影响关闭 */
    }
    this.closeFd()
  }

  /**
   * 同步写入一批消息（仅用于进程退出前的兜底刷新）。
   * 退出阶段不允许 await，因此这里不做重试，失败只上报。
   */
  writeBatchSync(messages: string[]): void {
    if (messages.length === 0) return
    try {
      this.checkDateRotation()
      const content = messages.join('\n') + '\n'
      const bytes = Buffer.byteLength(content, 'utf8')
      if (this.currentFileSize > 0 && this.currentFileSize + bytes > this.options.maxSize) {
        this.rotateFile()
      }
      this.currentFileSize += this.writeAll(content)
    } catch (e) {
      this.report(e instanceof Error ? e : new Error(String(e)), 'file_write_sync')
    }
  }

  /** 句柄写入没有用户态缓冲，flush 为空操作（保持 API 对称） */
  flushSync(): void {
    /* no-op */
  }

  // ─── 私有方法 ────────────────────────────────────────────

  private ensureLogDirectory(): void {
    try {
      if (!fs.existsSync(this.options.path)) {
        fs.mkdirSync(this.options.path, { recursive: true, mode: 0o755 })
      }
    } catch (e) {
      this._initError = e instanceof Error ? e : new Error(String(e))
      this.report(this._initError, `Failed to create log directory "${this.options.path}"`)
    }
  }

  /**
   * 定位今天应写入的分片。
   * 用一次 `readdir` 找到当日最大分片索引——比逐个 `existsSync` 扫描快得多，
   * 而且不会因为中间某个分片被清理掉而复用旧编号。
   */
  private initializeCurrentFile(): void {
    try {
      this.closeFd()
      this.fileIndex = 0

      const base = `${this.options.filename}-${todayKey()}`
      const shardRe = new RegExp(`^${escapeRegExp(base)}(?:\\.(\\d+))?\\.log$`)

      const files: string[] = fs.readdirSync(this.options.path)

      let maxIndex = -1
      for (const file of files) {
        const m = shardRe.exec(file)
        if (!m) continue
        const idx = m[1] ? parseInt(m[1], 10) : 0
        if (idx > maxIndex) maxIndex = idx
      }

      if (maxIndex < 0) {
        this.fileIndex = 0
        this.currentFilePath = this.getIndexedFilePath()
        this.currentFileSize = 0
        this._initError = undefined
        return
      }

      this.fileIndex = maxIndex
      this.currentFilePath = this.getIndexedFilePath()
      this.currentFileSize = fs.statSync(this.currentFilePath).size

      if (this.shouldRotateFile()) {
        this.fileIndex++
        this.currentFilePath = this.getIndexedFilePath()
        this.currentFileSize = 0
      }
      this._initError = undefined
    } catch (e) {
      this._initError = e instanceof Error ? e : new Error(String(e))
      this.report(this._initError, 'Failed to initialize current file')
    }
  }

  private getIndexedFilePath(): string {
    const base = `${this.options.filename}-${todayKey()}`
    return this.fileIndex === 0
      ? path.join(this.options.path, `${base}.log`)
      : path.join(this.options.path, `${base}.${this.fileIndex}.log`)
  }

  private shouldRotateFile(): boolean {
    return this.currentFileSize >= this.options.maxSize
  }

  private rotateFile(): void {
    this.closeFd()
    this.fileIndex++
    this.currentFilePath = this.getIndexedFilePath()
    this.currentFileSize = 0
    this.cleanupOldFiles()
  }

  private cleanupOldFiles(): void {
    try {
      this.pruneExpiredFiles()

      if (this.options.compress && !this.compressionPending) {
        this.compressionPending = true
        this.compressPromise = this.compressPromise
          .then(async () => {
            await this.compressOldLogs()
            this.pruneFilesByCount()
            this.compressionPending = false
          })
          .catch(() => {
            this.compressionPending = false
          })
      } else if (!this.options.compress) {
        this.pruneFilesByCount()
      }
    } catch {
      /* ignore cleanup errors */
    }
  }

  private async compressOldLogs(): Promise<void> {
    const today = todayKey()
    try {
      const files = fs
        .readdirSync(this.options.path)
        .filter((f) => this.isManagedFile(f) && f.endsWith('.log') && !f.endsWith('.log.gz'))
        .map((f) => ({ name: f, path: path.join(this.options.path, f) }))

      // 按日期分组，跳过今天和当前正在写入的文件
      const byDate = new Map<string, Array<{ name: string; path: string }>>()
      for (const file of files) {
        const fileDate = file.name.match(/(\d{4}-\d{2}-\d{2})/)?.[1]
        if (!fileDate || fileDate === today || file.path === this.currentFilePath) continue
        if (!byDate.has(fileDate)) byDate.set(fileDate, [])
        byDate.get(fileDate)!.push(file)
      }

      for (const [fileDate, dateFiles] of byDate) {
        // 按分片索引升序排列，保证内容时序正确
        // app-date.log → 0，app-date.1.log → 1，app-date.72.log → 72
        dateFiles.sort((a, b) => {
          const ai = parseInt(a.name.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0')
          const bi = parseInt(b.name.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0')
          return ai - bi
        })

        const gzPath = path.join(this.options.path, `${this.options.filename}-${fileDate}.log.gz`)
        const tmpPath = `${gzPath}.tmp`
        const hasExistingArchive = fs.existsSync(gzPath)
        const sourceArchivePath = hasExistingArchive ? `${gzPath}.bak` : undefined
        try {
          if (hasExistingArchive && sourceArchivePath) fs.renameSync(gzPath, sourceArchivePath)
          // 流式压缩：每个分片逐块读取写入 gzip，不在内存中累积全部内容
          await this.streamCompressDayFiles(dateFiles, tmpPath, sourceArchivePath)
          // 原子替换：先写 .tmp，成功后 rename，保证中途失败不损坏目标
          fs.renameSync(tmpPath, gzPath)
          if (sourceArchivePath) {
            try {
              fs.unlinkSync(sourceArchivePath)
            } catch {
              /* ignore */
            }
          }
          // rename 成功后再删除原始分片
          for (const file of dateFiles) {
            try {
              await unlink(file.path)
            } catch {
              /* ignore */
            }
          }
        } catch {
          // 清理残留临时文件
          try {
            fs.unlinkSync(tmpPath)
          } catch {
            /* ignore */
          }
          if (sourceArchivePath && fs.existsSync(sourceArchivePath) && !fs.existsSync(gzPath)) {
            try {
              fs.renameSync(sourceArchivePath, gzPath)
            } catch {
              /* ignore */
            }
          }
        }
      }
    } catch {
      /* ignore */
    }
  }

  private listManagedFiles(): Array<{
    name: string
    path: string
    stats: fs.Stats
    fileDate: string | null
    sortKey: number
    shardIndex: number
    isCurrent: boolean
  }> {
    return fs
      .readdirSync(this.options.path)
      .filter((f) => this.isManagedFile(f))
      .map((f) => {
        const stats = fs.statSync(path.join(this.options.path, f))
        const filePath = path.join(this.options.path, f)
        const fileDate = f.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? null
        const sortKey = fileDate ? new Date(fileDate).getTime() : stats.mtime.getTime()
        const shardIndex = this.getShardIndex(f)
        return {
          name: f,
          path: filePath,
          stats,
          fileDate,
          sortKey,
          shardIndex,
          isCurrent: filePath === this.currentFilePath,
        }
      })
      .sort((a, b) => {
        if (b.sortKey !== a.sortKey) return b.sortKey - a.sortKey
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
        if (b.shardIndex !== a.shardIndex) return b.shardIndex - a.shardIndex
        if (b.stats.mtime.getTime() !== a.stats.mtime.getTime())
          return b.stats.mtime.getTime() - a.stats.mtime.getTime()
        return b.name.localeCompare(a.name)
      })
  }

  /**
   * 判断某个文件名是否属于本写入器管理的范围。
   * 用「前缀 + 完整结构」校验而不是 startsWith：
   * `app` 不能把 `app-pm1-2026-12-11.log`（别的进程）当成自己的文件去裁剪。
   */
  private isManagedFile(name: string): boolean {
    // 兼容历史遗留的无日期文件：`{filename}.log` / `{filename}.log.gz`
    if (name === `${this.options.filename}.log`) return true
    if (name === `${this.options.filename}.log.gz`) return true

    const prefix = `${this.options.filename}-`
    if (!name.startsWith(prefix)) return false
    return /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log(?:\.gz)?$/.test(name.slice(prefix.length))
  }

  private getShardIndex(fileName: string): number {
    if (fileName.endsWith('.log.gz')) return Number.MAX_SAFE_INTEGER
    return parseInt(fileName.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0')
  }

  private pruneExpiredFiles(): void {
    const maxAgeMs = this.options.maxAge * NodeWriter.ONE_DAY_MS
    for (const file of this.listManagedFiles()) {
      // 正在写入的文件永远不删
      if (file.isCurrent) continue
      const ageBasis = file.fileDate
        ? new Date(file.fileDate).getTime()
        : file.stats.mtime.getTime()
      if (Date.now() - ageBasis > maxAgeMs) {
        try {
          fs.unlinkSync(file.path)
        } catch {
          /* ignore */
        }
      }
    }
  }

  private pruneFilesByCount(): void {
    const files = this.listManagedFiles()

    // 当前文件可能还没落盘，需要为它预留一个名额，否则实际文件数会是 maxFiles + 1
    const currentExists = files.some((f) => f.isCurrent)
    const keep = Math.max(1, this.options.maxFiles - (currentExists ? 0 : 1))
    if (files.length <= keep) return

    for (const file of files.slice(keep)) {
      if (file.isCurrent) continue
      try {
        fs.unlinkSync(file.path)
      } catch {
        /* ignore */
      }
    }
  }

  /**
   * 将多个分片文件流式合并压缩为单个 gzip 文件。
   * 逐块读取，内存占用与分片大小无关，适合大文件场景。
   */
  private streamCompressDayFiles(
    dateFiles: Array<{ name: string; path: string }>,
    outPath: string,
    existingArchivePath?: string
  ): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const gzipStream = zlib.createGzip()
      const outStream = fs.createWriteStream(outPath)
      const sources: Array<{ path: string; compressed: boolean }> = []
      let settled = false

      const fail = (error: Error): void => {
        if (settled) return
        settled = true
        // 释放所有句柄，避免失败路径上泄漏 fd
        gzipStream.destroy()
        outStream.destroy()
        reject(error)
      }

      if (existingArchivePath) sources.push({ path: existingArchivePath, compressed: true })
      dateFiles.forEach((file) => sources.push({ path: file.path, compressed: false }))

      gzipStream.pipe(outStream)
      outStream.on('finish', () => {
        if (settled) return
        settled = true
        resolve()
      })
      outStream.on('error', fail)
      gzipStream.on('error', fail)

      let i = 0
      const pipeNext = (): void => {
        if (settled) return
        if (i >= sources.length) {
          gzipStream.end()
          return
        }
        const source = sources[i++]
        let lastByte: number | null = null
        const readStream = fs.createReadStream(source.path)
        let sourceStream: NodeJS.ReadableStream = readStream

        readStream.on('error', fail)
        if (source.compressed) {
          const gunzipStream = zlib.createGunzip()
          gunzipStream.on('error', fail)
          sourceStream = readStream.pipe(gunzipStream)
        }

        sourceStream.on('data', (chunk: Buffer | string) => {
          const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk
          if (buf.length > 0) lastByte = buf[buf.length - 1]
        })
        sourceStream.on('end', () => {
          // 确保每个分片末尾有换行，避免拼接时相邻行粘连
          if (lastByte !== null && lastByte !== 0x0a && i < sources.length) {
            gzipStream.write(Buffer.from('\n'))
          }
          pipeNext()
        })
        sourceStream.pipe(gzipStream, { end: false })
      }
      pipeNext()
    })
  }

  /**
   * 跨天检测。用字符串包含判断而不是正则——这是每次写入都要跑的路径。
   */
  private checkDateRotation(): void {
    if (this.currentFilePath.includes(todayKey())) return
    this.initializeCurrentFile()
    this.cleanupOldFiles()
  }

  private ensureFd(): number {
    if (this.fd !== undefined) return this.fd
    this.ensureLogDirectory()
    if (!this.currentFilePath) this.initializeCurrentFile()
    this.fd = fs.openSync(this.currentFilePath, 'a', 0o644)
    return this.fd
  }

  private closeFd(): void {
    if (this.fd === undefined) return
    try {
      fs.closeSync(this.fd)
    } catch {
      /* ignore */
    }
    this.fd = undefined
  }

  private writeAll(content: string): number {
    const fd = this.ensureFd()
    const buffer = Buffer.from(content, 'utf8')
    let offset = 0
    while (offset < buffer.length) {
      offset += fs.writeSync(fd, buffer, offset, buffer.length - offset)
    }
    return buffer.length
  }

  private async appendToFileWithRetry(content: string): Promise<void> {
    const { retryCount, retryDelay } = this.options
    let lastError: Error | undefined
    for (let i = 0; i <= retryCount; i++) {
      try {
        if (i > 0) await new Promise((r) => setTimeout(r, retryDelay * i))
        this.currentFileSize += this.writeAll(content)
        return
      } catch (e) {
        lastError = e instanceof Error ? e : new Error(String(e))
        // 描述符可能已经失效（被外部删除 / 权限变化），下一次重试重新打开
        this.closeFd()
        if (i === 0) this.initializeCurrentFile()
      }
    }
    this.report(lastError!, 'file_write_after_retries')
    throw lastError
  }
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}
