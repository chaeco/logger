/**
 * 调用栈解析工具
 * @internal
 * 负责从 Error 堆栈中提取调用日志方法的文件路径和行号，并带 LRU 缓存。
 *
 * 性能说明：V8 只有在读取 `err.stack` 时才会真正格式化调用栈，因此这里的
 * 主要成本是「格式化」。捕获期间临时收紧 stackTraceLimit 可以显著减少
 * 需要格式化的帧数（实测约 2× 提升）。
 */

/** 需要跳过的 logger 内部帧 */
const INTERNAL_FRAME_MARKERS = [
  'Logger.log',
  'Logger.createLogEntry',
  'getCallerInfo',
  'CallerInfoHelper',
]

/** 主调用方法名，用于快速跳过 */
const LOGGER_METHOD_NAMES = ['Logger.debug', 'Logger.info', 'Logger.warn', 'Logger.error']

export interface CallerInfo {
  file?: string
  line?: number
}

export class CallerInfoHelper {
  private readonly cache: Map<string, CallerInfo> = new Map()
  private readonly maxCacheSize: number
  private readonly maxFrames: number

  constructor(maxCacheSize = 1000, maxFrames = 6) {
    this.maxCacheSize = maxCacheSize
    this.maxFrames = Math.max(5, maxFrames)
  }

  /**
   * 获取当前调用者的文件路径和行号
   * @param skip 可选的「当前方法」引用，用于把内部帧从捕获阶段就裁掉
   */
  getCallerInfo(skip?: (...args: never[]) => unknown): CallerInfo {
    let stack: string | undefined

    const prevLimit = Error.stackTraceLimit
    try {
      // 只保留很少的帧：栈越长，格式化越贵
      Error.stackTraceLimit = this.maxFrames
      const error = new Error()
      // 把 skip 及其之上的帧裁掉，用户帧会出现在第一行
      if (skip && typeof Error.captureStackTrace === 'function') {
        Error.captureStackTrace(error, skip)
      }
      stack = error.stack
    } finally {
      Error.stackTraceLimit = prevLimit
    }

    if (!stack) return {}

    const cached = this.cache.get(stack)
    if (cached) {
      // 命中：重新插入以维持 LRU 顺序
      this.cache.delete(stack)
      this.cache.set(stack, cached)
      return cached
    }

    const result = this.parseStack(stack)
    this.cacheResult(stack, result)
    return result
  }

  /** 清除缓存 */
  clearCache(): void {
    this.cache.clear()
  }

  /** 获取缓存大小（调试用） */
  getCacheSize(): number {
    return this.cache.size
  }

  // ─── 内部实现 ──────────────────────────────────────────────

  private parseStack(stack: string): CallerInfo {
    const stackLines = stack.split('\n')

    for (let i = 0; i < stackLines.length; i++) {
      const line = stackLines[i]?.trim()
      if (!line) continue

      // 跳过 Error 本身的行（V8 堆栈首行）
      if (line.startsWith('Error')) continue
      if (this.isInternalFrame(line)) continue

      const match = line.match(/\((.+?):(\d+):\d+\)$/) || line.match(/at (.+?):(\d+):\d+$/)
      if (!match || !match[1] || !match[2]) continue

      const filePath = match[1]
      const lineNumber = parseInt(match[2], 10)

      // 排除 Node.js 内部文件、依赖包和 logger 自身
      if (
        filePath.includes('@chaeco/logger') ||
        filePath.includes('node:internal') ||
        filePath.includes('node_modules') ||
        filePath.startsWith('node:')
      ) {
        continue
      }

      return { file: this.simplifyPath(filePath), line: lineNumber }
    }

    return {}
  }

  private isInternalFrame(line: string): boolean {
    for (const marker of INTERNAL_FRAME_MARKERS) {
      if (line.includes(marker)) return true
    }
    for (const marker of LOGGER_METHOD_NAMES) {
      if (line.includes(marker)) return true
    }
    return false
  }

  private simplifyPath(filePath: string): string {
    let p = filePath
    // ESM / node 堆栈里可能是 file:// URL
    if (p.startsWith('file://')) {
      p = p.slice('file://'.length)
      try {
        p = decodeURIComponent(p)
      } catch {
        /* 保留原样 */
      }
      // Windows: /C:/dir/a.ts → C:/dir/a.ts
      if (/^\/[a-zA-Z]:\//.test(p)) p = p.slice(1)
    }
    try {
      // 统一成正斜杠再比较：Windows 的 cwd 用反斜杠，而堆栈里是正斜杠
      const cwd = process.cwd().replace(/\\/g, '/')
      const normalized = p.replace(/\\/g, '/')
      if (normalized.startsWith(cwd + '/')) {
        return normalized.slice(cwd.length + 1)
      }
    } catch {
      // 忽略路径简化失败
    }
    return p
  }

  /** LRU 缓存写入：满时淘汰最旧项 */
  private cacheResult(key: string, info: CallerInfo): void {
    if (this.cache.size >= this.maxCacheSize) {
      const firstKey = this.cache.keys().next().value
      if (firstKey !== undefined) {
        this.cache.delete(firstKey)
      }
    }
    this.cache.set(key, info)
  }
}
