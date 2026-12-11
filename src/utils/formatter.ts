import { LogEntry, FormatOptions } from '../core/types'
import { ColorUtils } from './color-utils'
import { formatDate } from './date-utils'
import { safeStringify, truncate } from './serialize'

/**
 * 格式化器运行时配置
 */
export interface FormatterSettings {
  consoleTimestamp: boolean
  consoleColors: boolean
  format: {
    enabled: boolean
    timestampFormat: string
    formatter?: (entry: LogEntry) => string
    includeStack: boolean
    includeName: boolean
    json: boolean
    jsonIndent: number
    /** 需要脱敏的字段路径（由 Logger 在创建 entry 时应用，这里仅做类型声明） */
    redact?: string[]
    /** 单条日志最大字符数，0 / undefined 表示不限制 */
    maxMessageLength?: number
  }
}

/**
 * 日志格式化器
 * @internal
 * 负责将 LogEntry 转换为可输出的字符串，支持普通文本、彩色控制台和 JSON 格式。
 */
export class LogFormatter {
  settings: FormatterSettings

  constructor(settings: FormatterSettings) {
    this.settings = settings
  }

  /**
   * 更新格式化选项（支持部分更新）
   */
  updateFormat(options: Partial<FormatOptions>): void {
    const f = this.settings.format
    if (options.enabled !== undefined) f.enabled = options.enabled
    if (options.timestampFormat !== undefined) f.timestampFormat = options.timestampFormat
    if (options.formatter !== undefined) f.formatter = options.formatter
    if (options.includeStack !== undefined) f.includeStack = options.includeStack
    if (options.includeName !== undefined) f.includeName = options.includeName
    if (options.json !== undefined) f.json = options.json
    if (options.jsonIndent !== undefined) f.jsonIndent = options.jsonIndent
    if (options.redact !== undefined) f.redact = options.redact
    if (options.maxMessageLength !== undefined) f.maxMessageLength = options.maxMessageLength
  }

  // ─── 公开格式化方法 ───────────────────────────────────────

  /**
   * 格式化为文件输出字符串。
   * 注意：文件日志始终包含时间戳，与控制台的 consoleTimestamp 开关无关。
   */
  formatMessage(entry: LogEntry): string {
    const { format } = this.settings

    // 自定义格式化函数
    if (format.enabled && format.formatter) {
      const custom = this.runCustomFormatter(entry)
      if (custom !== undefined) return custom
    }

    if (format.json) return this.buildJson(entry)

    // 默认格式：文件日志始终包含时间戳
    return this.buildPlainText(entry, true)
  }

  /**
   * 格式化为控制台字符串。
   * - JSON 模式下与文件输出保持一致（便于本地复现线上日志）
   * - 无色模式下遵守 consoleTimestamp 开关（与文件格式独立）
   * - 自定义 formatter 函数的优先级高于颜色开关
   */
  formatConsoleMessage(entry: LogEntry): string {
    const { consoleColors, consoleTimestamp, format } = this.settings

    if (format.enabled && format.formatter) {
      const custom = this.runCustomFormatter(entry)
      if (custom !== undefined) return custom
    }

    // JSON 模式下不做颜色渲染：着色会破坏可解析性
    if (format.json) return this.buildJson(entry)

    if (!consoleColors) {
      // 无色模式：纯文本，遵守 consoleTimestamp 开关。
      // 不能调用 formatMessage()，因为文件格式始终包含时间戳，两者策略不同。
      return this.buildPlainText(entry, consoleTimestamp)
    }

    const parts: string[] = []

    if (consoleTimestamp) {
      parts.push(ColorUtils.colorizeTimestamp(entry.timestamp))
    }

    if (entry.name) parts.push(ColorUtils.colorizeName(entry.name))

    parts.push(ColorUtils.colorizeLevel(entry.level))

    if (entry.file && entry.line) {
      parts.push(ColorUtils.colorizeFileLocation(`${entry.file}:${entry.line}`))
    }

    parts.push(ColorUtils.colorizeMessage(entry.level, this.clip(entry.message)))

    if (entry.context !== undefined) parts.push(this.serialize(entry.context))

    if (entry.data !== undefined) parts.push(this.serialize(entry.data))

    return parts.join(' ')
  }

  // ─── 私有辅助 ───────────────────────────────────────────────

  private runCustomFormatter(entry: LogEntry): string | undefined {
    const formatter = this.settings.format.formatter
    if (!formatter) return undefined
    try {
      return formatter(entry)
    } catch (error) {
      console.error('Error in custom formatter:', error)
      return undefined
    }
  }

  private clip(text: string): string {
    const max = this.settings.format.maxMessageLength
    return max && max > 0 ? truncate(text, max) : text
  }

  private serialize(value: unknown, indent?: number): string {
    return safeStringify(value, indent, this.settings.format.maxMessageLength ?? 0)
  }

  /**
   * 构建纯文本日志行，供文件输出和无色控制台复用。
   * @param includeTimestamp 是否包含时间戳（文件格式始终传 true；控制台按 consoleTimestamp 传入）
   */
  private buildPlainText(entry: LogEntry, includeTimestamp: boolean): string {
    const { format } = this.settings
    const parts: string[] = []

    if (includeTimestamp) {
      const ts = formatDate(entry.timestamp, format.timestampFormat)
      parts.push(`[${ts}]`)
    }

    if (format.includeName && entry.name) parts.push(`[${entry.name}]`)

    parts.push(entry.level.toUpperCase().padEnd(6))

    if (format.includeStack && entry.file && entry.line) {
      parts.push(`(${entry.file}:${entry.line})`)
    }

    parts.push(this.clip(entry.message))

    if (entry.context !== undefined) parts.push(this.serialize(entry.context))

    if (entry.data !== undefined) parts.push(this.serialize(entry.data))

    return parts.join(' ')
  }

  /**
   * 构建 JSON 日志行。控制台与文件共用，保证两边结构一致。
   */
  private buildJson(entry: LogEntry): string {
    const { format } = this.settings
    const jsonEntry: Record<string, unknown> = {
      timestamp: entry.timestamp,
      level: entry.level,
      message: this.clip(entry.message),
    }
    if (format.includeName && entry.name) jsonEntry.name = entry.name
    if (format.includeStack && entry.file && entry.line) {
      jsonEntry.file = entry.file
      jsonEntry.line = entry.line
    }
    if (entry.context !== undefined) jsonEntry.context = entry.context
    if (entry.data !== undefined) jsonEntry.data = this.jsonField(entry.data)
    // 整体不再截断：保证输出始终是合法 JSON
    return safeStringify(jsonEntry, format.jsonIndent)
  }

  /** JSON 模式下把超大字段降级为截断后的字符串，避免整行失效 */
  private jsonField(value: unknown): unknown {
    const max = this.settings.format.maxMessageLength
    if (!max || max <= 0) return value
    const text = safeStringify(value)
    return text.length > max ? truncate(text, max) : value
  }
}
