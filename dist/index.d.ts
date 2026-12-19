/**
 * 日志等级类型
 * @remarks
 * - debug: 调试信息，最详细的日志级别
 * - info: 一般信息，用于记录正常的系统操作
 * - warn: 警告信息，表示潜在的问题
 * - error: 错误信息，表示系统出现错误
 * - silent: 静默模式，不输出任何日志
 */
type LogLevel = 'debug' | 'info' | 'warn' | 'error' | 'silent';
/**
 * 错误上报回调。
 * 所有内部失败（文件写入、队列刷新、transport 异常）都通过它上报，
 * 由 Logger 统一决定是否静默、是否降级到 console。
 * @internal
 */
type ErrorReporter = (error: Error, context: string) => void;
/**
 * Logger 配置选项
 */
interface LoggerOptions {
    /** 日志等级，默认为 'info' */
    level?: LogLevel;
    /** 文件输出配置 */
    file?: FileOptions;
    /** 控制台输出配置 */
    console?: ConsoleOptions;
    /** Logger 名称，用于区分不同的 logger 实例 */
    name?: string;
    /** 日志格式化配置 */
    format?: FormatOptions;
    /** 异步写入配置（Node.js） */
    async?: AsyncWriteOptions;
    /** 错误处理配置 */
    errorHandling?: ErrorHandlingOptions;
    /** 自定义输出目标（可与内置 console / file 并存） */
    transports?: Transport[];
    /** 静态上下文，会合并进每条日志的 context 字段 */
    context?: Record<string, unknown>;
    /**
     * 是否在进程退出时同步刷新异步队列，默认为 true。
     * 只对启用异步写入的 logger 生效。`process.exit()` 与未捕获异常都会触发
     * `exit` 事件，因此同样会刷盘；信号（SIGINT / SIGTERM / SIGKILL）不会执行
     * `exit` 钩子，需要 `handleProcessSignals()` 才能保住最后一批日志。
     */
    flushOnExit?: boolean;
}
/**
 * 文件输出配置选项
 */
interface FileOptions {
    /** 是否启用文件输出，默认为 true */
    enabled?: boolean;
    /** 日志文件存储路径，默认为 './logs' */
    path?: string;
    /** 单个日志文件的最大大小（字节），默认为 10485760（10 MB） */
    maxSize?: number;
    /** 最大保留的日志文件数量，默认为 30 */
    maxFiles?: number;
    /** 日志文件名前缀，默认为 'app' */
    filename?: string;
    /** 日志文件最大保留天数，超过该天数的日志将被自动删除，默认为 30 天 */
    maxAge?: number;
    /** 是否压缩旧的日志文件（gzip），默认为 false */
    compress?: boolean;
    /** 写入失败时的重试次数，默认为 3 */
    retryCount?: number;
    /** 重试间隔基数（毫秒），实际延迟为 retryDelay * attempt，默认为 100 */
    retryDelay?: number;
    /**
     * 多进程（pm2 / cluster）下是否自动给文件名加进程后缀，默认为自动检测。
     *
     * - 不设置：检测到 `pm_id` / `NODE_APP_INSTANCE` / `NODE_UNIQUE_ID` 时自动拆分
     * - `true`：总是拆分（自定义进程管理器可配合 `LOGGER_PROCESS_ID`）
     * - `false`：关闭拆分（你自己保证每个进程用不同的 `filename`）
     *
     * 拆分后文件名形如 `app-pm0-2026-12-11.log`，各进程只轮转/裁剪自己的文件。
     * 注意 `maxFiles` 是**按进程**计算的，N 个进程最终会占用 N × maxFiles 个文件。
     */
    splitByProcess?: boolean;
}
/**
 * 控制台输出配置选项
 */
interface ConsoleOptions {
    /** 是否启用控制台输出，默认为 true */
    enabled?: boolean;
    /**
     * 是否启用彩色输出。
     * - `true`：总是输出 ANSI 颜色
     * - `false`：从不输出
     * - 不设置（默认）：仅当 stdout 是 TTY 且未设置 NO_COLOR 时输出
     */
    colors?: boolean;
    /** 是否显示时间戳，默认为 true */
    timestamp?: boolean;
}
/**
 * 日志条目。
 * 自定义 formatter 与 transport 都会收到它。
 */
interface LogEntry {
    /** 日志等级 */
    level: LogLevel;
    /** 日志消息内容 */
    message: string;
    /** 时间戳 */
    timestamp: string;
    /** Logger 名称 */
    name?: string;
    /** 调用者文件路径 */
    file?: string;
    /** 调用者行号 */
    line?: number;
    /** 附加数据（已脱敏） */
    data?: any;
    /** 上下文（静态 context + 异步上下文） */
    context?: Record<string, unknown>;
}
/**
 * Logger 事件类型
 */
type LoggerEventType = 'error' | 'fileWriteError' | 'levelChange' | 'drop';
/**
 * Logger 事件处理程序
 */
type LoggerEventHandler = (event: LoggerEvent) => void;
/**
 * Logger 事件接口
 */
interface LoggerEvent {
    /** 事件类型 */
    type: LoggerEventType;
    /** 事件消息 */
    message: string;
    /** 事件发生的时间戳 */
    timestamp: string;
    /** 相关的错误对象（如果有） */
    error?: Error;
    /** 事件的附加数据 */
    data?: any;
}
/**
 * 日志格式化配置选项
 */
interface FormatOptions {
    /** 是否启用自定义 formatter 函数，默认为 false。
     *  仅控制 `formatter` 函数是否生效；`json` 模式独立工作，不受此开关影响 */
    enabled?: boolean;
    /** 日期时间格式，默认为 'YYYY-MM-DD HH:mm:ss.SSS' */
    timestampFormat?: string;
    /** 自定义格式化函数 */
    formatter?: (entry: LogEntry) => string;
    /** 是否解析并输出调用者文件/行号，默认为 false（解析堆栈开销较大） */
    includeStack?: boolean;
    /** 是否包含 logger 名称，默认为 true */
    includeName?: boolean;
    /** JSON 格式输出（同时作用于控制台与文件），默认为 false */
    json?: boolean;
    /** JSON 缩进空格数（仅当 json=true 时生效），0 表示不缩进 */
    jsonIndent?: number;
    /** 需要脱敏的字段路径，例如 ['user.pwd', 'headers.authorization', 'req.body.secret']；'*' 只匹配一段路径 */
    redact?: string[];
    /** 单条日志（消息或序列化后的 data）的最大字符数，超出部分截断，0 表示不限制 */
    maxMessageLength?: number;
}
/**
 * 异步写入配置选项（Node.js）
 */
interface AsyncWriteOptions {
    /** 是否启用异步写入，默认为 false */
    enabled?: boolean;
    /** 写入队列最大长度，须为正安全整数，否则使用默认值 5000。
     *  - 低并发（< 1000 req/s）：1000-2000 可接受
     *  - 中等并发（1000-10000 req/s）：3000-5000 推荐
     *  - 高并发（> 10000 req/s）：8000-10000 推荐 */
    queueSize?: number;
    /** 批量写入的最大条数，须为正安全整数，否则使用默认值 200。
     *  - 低并发：50-100
     *  - 中等并发：100-200
     *  - 高并发：300-500 */
    batchSize?: number;
    /** 批量写入的最大等待时间（毫秒），默认为 500。
     *  - 低延迟需求：100-200
     *  - 一般应用：500-1000
     *  - 吞吐量优先：1000+ */
    flushInterval?: number;
    /** 队列满时的处理策略：'drop'（丢弃新消息）、'block'（等待队列腾出空间，有超时保护） */
    overflowStrategy?: 'drop' | 'block';
    /** 连续刷新失败多少次后熔断（停止自动重试，直接丢弃并上报），默认为 10 */
    failureThreshold?: number;
    /** 失败退避基数（毫秒），实际延迟按 2 的幂次增长，默认为 50 */
    backoffBase?: number;
    /** 失败退避上限（毫秒），默认为 2000 */
    backoffMax?: number;
    /** 'block' 策略下单条消息最长等待时间（毫秒），超时后丢弃，默认为 5000 */
    blockTimeout?: number;
}
/**
 * 错误处理配置选项
 */
interface ErrorHandlingOptions {
    /** 是否静默错误：true（默认）→ 抑制所有 stderr 输出，仅通过 onError 回调和事件通知；
     *  false → 与 fallbackToConsole 协同：当 fallbackToConsole:true 时输出 console.error */
    silent?: boolean;
    /** 错误回调函数 */
    onError?: (error: Error, context: string) => void;
    /** 是否在错误时降级到控制台输出，默认为 true */
    fallbackToConsole?: boolean;
}
/**
 * 传给 transport 的格式化助手。懒执行——不调用就不会产生格式化开销。
 */
interface TransportFormat {
    /** 纯文本（文件格式，始终带时间戳） */
    plain(): string;
    /** 控制台格式（可能带 ANSI 颜色） */
    console(): string;
}
/**
 * 自定义输出目标。
 * @example
 * const sentry: Transport = {
 *   write: (entry) => {
 *     if (entry.level === 'error') Sentry.captureMessage(entry.message)
 *   },
 * }
 */
interface Transport {
    /** 便于定位问题的名字 */
    name?: string;
    /** 写入一条日志。可以是同步或异步，异常会被捕获并上报 */
    write(entry: LogEntry, format: TransportFormat): void | Promise<void>;
    /** 刷新缓冲区（可选） */
    flush?(): void | Promise<void>;
    /** 释放资源（可选） */
    close?(): void | Promise<void>;
}

/**
 * 文件管理器 - 管理日志文件写入（仅 Node.js）。
 * @internal
 */
declare class FileManager {
    private isInitialized;
    private initError?;
    private nodeWriter;
    private asyncQueue?;
    private readonly options;
    private readonly asyncOptions?;
    private readonly reporter;
    private readonly onDrop?;
    private lastInitAttempt;
    private ready?;
    private readonly activeWrites;
    private closing?;
    constructor(options?: FileOptions, asyncOptions?: AsyncWriteOptions, reporter?: ErrorReporter, onDrop?: (total: number) => void, predecessor?: Promise<void>);
    /** 提前初始化（可选，首次写入时也会自动初始化） */
    init(): void;
    write(message: string): Promise<void>;
    private writeAccepted;
    private writeReadyBatch;
    private ensureInitialized;
    /** 等待当前批次，尝试排空调用时已入队的消息；写入失败时保留队列。 */
    flush(): Promise<void>;
    /** 获取当前文件配置（只读），供 child logger 复制时使用 */
    getOptions(): Readonly<Required<FileOptions>>;
    /** 获取异步写入配置（只读），供 child logger 继承异步策略 */
    getAsyncOptions(): Readonly<AsyncWriteOptions> | undefined;
    /** 关闭存储，刷新剩余队列并释放文件句柄 */
    close(): Promise<void>;
    private closeAccepted;
    /**
     * 同步兜底刷新：进程即将退出时使用。
     * 只能处理同步部分——队列里的消息走同步追加，避免最后一批日志丢失。
     */
    flushSync(): void;
    /** 获取异步队列状态 */
    getQueueStatus(): {
        size: number;
        isWriting: boolean;
        degraded: boolean;
        dropped: number;
    };
}

/**
 * 日志器主类
 * @remarks
 * 扁平结构，无继承。支持多级别日志、彩色控制台输出、文件写入、事件钩子与子 Logger。
 * 仅支持 Node.js 运行时。
 */
declare class Logger {
    private level;
    private readonly name;
    private localFileManager?;
    private fileOwner?;
    private readonly ownsLocalFileManager;
    private fileEnabledOverride?;
    private retirement?;
    private closing?;
    private get ownsFileManager();
    private get fileManager();
    private get fileEnabled();
    private consoleEnabled;
    private readonly formatter;
    private callerInfoHelper;
    private eventHandlers;
    private readonly errorHandling;
    private readonly levelPriority;
    private readonly transports;
    private readonly staticContext?;
    private readonly flushOnExit;
    private closed;
    constructor(options?: LoggerOptions, sharedFileManager?: FileManager);
    init(): void;
    debug(...args: any[]): void;
    info(...args: any[]): void;
    warn(...args: any[]): void;
    error(...args: any[]): void;
    /**
     * 通用入口：按动态等级记录。
     * 同时配合 `levelEnabled()` 可以避免构造昂贵的日志参数。
     */
    log(level: LogLevel, ...args: any[]): void;
    setLevel(level: LogLevel): void;
    getLevel(): LogLevel;
    /**
     * 当前等级是否会记录。
     * 用于避免在关闭级别上还去构造昂贵的日志参数：
     * `if (log.levelEnabled('debug')) log.debug(JSON.stringify(big))`
     */
    levelEnabled(level: LogLevel): boolean;
    /**
     * 在指定上下文中执行函数，期间产生的日志都会自动带上这些字段。
     * @example
     * await log.runWithContext({ requestId }, () => handle(req))
     */
    runWithContext<T>(context: Record<string, unknown>, fn: () => T): T;
    /** 当前生效的上下文（静态 context + 异步上下文） */
    getContext(): Record<string, unknown> | undefined;
    configureFormat(options: Partial<FormatOptions>): void;
    configureErrorHandling(options: ErrorHandlingOptions): void;
    updateConfig(options: LoggerOptions): Promise<void>;
    on(type: LoggerEventType, handler: LoggerEventHandler): void;
    off(type: LoggerEventType, handler: LoggerEventHandler): void;
    child(name: string): Logger;
    /** 把缓冲中的日志全部刷到磁盘 */
    flush(): Promise<void>;
    close(): Promise<void>;
    private closeResources;
    /**
     * 接管进程信号，先刷盘再按原语义退出。返回卸载函数。
     *
     * 为什么需要：被信号杀死时 `process.on('exit')` 不会执行，异步队列里的日志会丢。
     * pm2 重启/重载走的就是 SIGINT →（超时后）SIGKILL。
     *
     * 默认只做“有限时间内的优雅关闭”：超时就直接放行，不能因为写日志而卡住退出。
     */
    handleProcessSignals(signals?: NodeJS.Signals[], timeoutMs?: number): () => void;
    /** 获取异步队列状态（未启用异步写入时全为 0） */
    getQueueStatus(): {
        size: number;
        isWriting: boolean;
        degraded: boolean;
        dropped: number;
    };
    private shouldLog;
    private hasAnySink;
    /** 统一的错误上报入口，遵守 silent / onError 配置 */
    private readonly reportError;
    /** 队列丢日志时触发 drop 事件，便于接入监控告警 */
    private readonly handleDrop;
    private emitEvent;
    private createLogEntry;
    private writeToConsole;
    private writeToFile;
    private writeToTransports;
    private handleWriteError;
}

/**
 * @chaeco/logger - 功能完整的日志模块
 *
 * @remarks
 * 仅支持 Node.js 运行时，提供多级别日志、彩色控制台输出、文件写入和错误事件处理等功能。
 *
 * @packageDocumentation
 */

/**
 * 默认 Logger 实例（name: 'app'，level: 'info'，写入 ./logs）。
 *
 * 适合脚本 / 快速验证。生产环境更推荐 `createLogger()`：配置显式、便于测试注入，
 * 也不会让「导入即单例」成为隐藏依赖。
 */
declare const logger: Logger;
/**
 * 创建 Logger。相比 `new Logger()`，这个工厂函数便于在测试中注入替身、
 * 也避免调用方误用模块级单例。
 */
declare function createLogger(options?: LoggerOptions): Logger;

export { Logger, createLogger, logger };
export type { AsyncWriteOptions, ConsoleOptions, ErrorHandlingOptions, FileOptions, FormatOptions, LogEntry, LogLevel, LoggerEvent, LoggerEventHandler, LoggerEventType, LoggerOptions, Transport, TransportFormat };
