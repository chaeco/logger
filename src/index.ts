/**
 * @chaeco/logger - 功能完整的日志模块
 *
 * @remarks
 * 仅支持 Node.js 运行时，提供多级别日志、彩色控制台输出、文件写入和错误事件处理等功能。
 *
 * @packageDocumentation
 */

import { Logger } from './core/logger'
import { LoggerOptions } from './core/types'

export { Logger }

/**
 * 默认 Logger 实例（name: 'app'，level: 'info'，写入 ./logs）。
 *
 * 适合脚本 / 快速验证。生产环境更推荐 `createLogger()`：配置显式、便于测试注入，
 * 也不会让「导入即单例」成为隐藏依赖。
 */
export const logger = new Logger({
  name: 'app',
  file: { enabled: true, path: './logs', maxSize: 10 * 1024 * 1024, maxFiles: 30 },
  console: { enabled: true, timestamp: true },
})

/**
 * 创建 Logger。相比 `new Logger()`，这个工厂函数便于在测试中注入替身、
 * 也避免调用方误用模块级单例。
 */
export function createLogger(options: LoggerOptions = {}): Logger {
  return new Logger(options)
}

export type {
  LogLevel,
  LoggerOptions,
  FileOptions,
  ConsoleOptions,
  LogEntry,
  LoggerEventType,
  LoggerEventHandler,
  LoggerEvent,
  FormatOptions,
  AsyncWriteOptions,
  ErrorHandlingOptions,
  Transport,
  TransportFormat,
} from './core/types'
