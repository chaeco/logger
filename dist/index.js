'use strict';

var async_hooks = require('async_hooks');
var fs = require('fs');
var path = require('path');
var zlib = require('zlib');
var util = require('util');

function _interopNamespaceDefault(e) {
    var n = Object.create(null);
    if (e) {
        Object.keys(e).forEach(function (k) {
            if (k !== 'default') {
                var d = Object.getOwnPropertyDescriptor(e, k);
                Object.defineProperty(n, k, d.get ? d : {
                    enumerable: true,
                    get: function () { return e[k]; }
                });
            }
        });
    }
    n.default = e;
    return Object.freeze(n);
}

var fs__namespace = /*#__PURE__*/_interopNamespaceDefault(fs);
var path__namespace = /*#__PURE__*/_interopNamespaceDefault(path);
var zlib__namespace = /*#__PURE__*/_interopNamespaceDefault(zlib);

/**
 * 原生日期格式化工具，替代 dayjs。
 * 支持格式令牌：YYYY / MM / DD / HH / mm / ss / SSS
 * @internal
 */
/** 数字补零；NaN 保持 'NaN'，避免输出 '0aN' */
function pad(n, len = 2) {
    const s = String(n);
    // NaN / Infinity 不做补零，保持原有可见性
    return /^\d+$/.test(s) ? s.padStart(len, '0') : s;
}
const TOKEN_RE = /YYYY|MM|DD|HH|mm|ss|SSS/g;
/**
 * 将日期按指定格式输出字符串。
 * 单次扫描替换——所有令牌（包括重复出现的）都会被替换。
 * @param date   - Date 对象、ISO 字符串或时间戳（毫秒）
 * @param format - 格式字符串，支持 YYYY / MM / DD / HH / mm / ss / SSS
 */
function formatDate(date, format) {
    const d = date instanceof Date ? date : new Date(date);
    return format.replace(TOKEN_RE, (token) => {
        switch (token) {
            case 'YYYY':
                return String(d.getFullYear());
            case 'MM':
                return pad(d.getMonth() + 1);
            case 'DD':
                return pad(d.getDate());
            case 'HH':
                return pad(d.getHours());
            case 'mm':
                return pad(d.getMinutes());
            case 'ss':
                return pad(d.getSeconds());
            case 'SSS':
                return pad(d.getMilliseconds(), 3);
            default:
                return token;
        }
    });
}
/** 以指定格式输出当前时间字符串。 */
function formatNow(format) {
    return formatDate(new Date(), format);
}
// ─── 日期键缓存 ──────────────────────────────────────────────
// 命中路径（每次写入都要判断是否跨天）不应反复做字符串格式化。
let cachedDayKey = '';
let cachedDayAt = 0;
const DAY_CACHE_TTL = 1000;
/** 当前本地日期 'YYYY-MM-DD'，最多每秒重算一次。 */
function todayKey() {
    const now = Date.now();
    if (cachedDayKey && now - cachedDayAt < DAY_CACHE_TTL && now >= cachedDayAt) {
        return cachedDayKey;
    }
    cachedDayKey = formatDate(now, 'YYYY-MM-DD');
    cachedDayAt = now;
    return cachedDayKey;
}

const unlink = util.promisify(fs__namespace.unlink);
/**
 * Node.js 文件写入器 - 管理日志文件的创建、轮转、压缩与清理。
 *
 * 性能要点：保持一个长期打开的文件描述符，用 `fs.writeSync` 追加。
 * 每次 `fs.appendFileSync` 都要 open + write + close，实测比持久 fd 慢两个数量级
 * （Windows 上 3.8k vs 296k 次/秒）。
 * @internal
 */
class NodeWriter {
    /** 初始化错误（只读），如果初始化失败则值不为 undefined */
    get initError() {
        return this._initError;
    }
    constructor(options, reporter) {
        this.currentFilePath = '';
        this.currentFileSize = 0;
        this.fileIndex = 0;
        this.compressPromise = Promise.resolve();
        this.compressionPending = false;
        this.options = {
            ...options,
            // 清理文件名中的路径分隔符，防止目录穿越攻击（如 filename: '../../etc/passwd'）
            filename: options.filename.replace(/[/\\]/g, '_'),
        };
        this.report =
            reporter ??
                ((error, context) => {
                    console.warn(`@chaeco/logger: ${context}:`, error.message);
                });
    }
    init() {
        this._initError = undefined;
        this.ensureLogDirectory();
        // 目录建不出来时不必继续（后续写入只会反复失败）
        if (this._initError)
            return;
        this.initializeCurrentFile();
        if (!this._initError)
            this.cleanupOldFiles();
    }
    /** 当前文件大小（字节） */
    get size() {
        return this.currentFileSize;
    }
    /** 写入单条消息 */
    async write(message) {
        this.checkDateRotation();
        const content = message + '\n';
        const bytes = Buffer.byteLength(content, 'utf8');
        if (this.currentFileSize > 0 && this.currentFileSize + bytes > this.options.maxSize) {
            this.rotateFile();
        }
        await this.appendToFileWithRetry(content);
    }
    /**
     * 批量写入消息（由 AsyncQueue 刷新时调用）。
     * 会在 maxSize 边界处切分批次——否则一个 500 条的大批次能让文件
     * 远远超过 maxSize（实测 2KB 上限产出 67KB 文件）。
     */
    async writeBatch(messages) {
        if (messages.length === 0)
            return;
        this.checkDateRotation();
        for (const content of this.splitBatch(messages)) {
            await this.appendToFileWithRetry(content);
        }
    }
    /**
     * 两种刷盘路径共用字节边界，第一行也要计入现有分片的占用。
     * 生成器在调用方写完上一块后才轮转；单行过大时保留完整一行。
     */
    *splitBatch(messages) {
        let start = 0;
        let bytes = this.currentFileSize;
        for (let i = 0; i < messages.length; i++) {
            const next = Buffer.byteLength(messages[i], 'utf8') + 1;
            if (bytes > 0 && bytes + next > this.options.maxSize) {
                if (start < i)
                    yield messages.slice(start, i).join('\n') + '\n';
                this.rotateFile();
                start = i;
                bytes = 0;
            }
            bytes += next;
        }
        if (start < messages.length)
            yield messages.slice(start).join('\n') + '\n';
    }
    /** 释放文件描述符（同步版本，不等待压缩） */
    close() {
        this.closeFd();
    }
    /**
     * 关闭并等待后台压缩完成。
     * 如果不等待，进程正好在此时退出会留下未完成的 .tmp / .bak。
     */
    async closeAsync() {
        try {
            await this.compressPromise;
        }
        catch {
            /* 压缩失败不影响关闭 */
        }
        this.closeFd();
    }
    /**
     * 同步写入一批消息（仅用于进程退出前的兜底刷新）。
     * 退出阶段不允许 await，因此这里不做重试，失败只上报。
     */
    writeBatchSync(messages) {
        if (messages.length === 0)
            return;
        try {
            this.checkDateRotation();
            for (const content of this.splitBatch(messages)) {
                this.currentFileSize += this.writeAll(content);
            }
        }
        catch (e) {
            this.report(e instanceof Error ? e : new Error(String(e)), 'file_write_sync');
        }
    }
    /** 句柄写入没有用户态缓冲，flush 为空操作（保持 API 对称） */
    flushSync() {
        /* no-op */
    }
    // ─── 私有方法 ────────────────────────────────────────────
    ensureLogDirectory() {
        try {
            if (!fs__namespace.existsSync(this.options.path)) {
                fs__namespace.mkdirSync(this.options.path, { recursive: true, mode: 0o755 });
            }
        }
        catch (e) {
            this._initError = e instanceof Error ? e : new Error(String(e));
            this.report(this._initError, `Failed to create log directory "${this.options.path}"`);
        }
    }
    /**
     * 定位今天应写入的分片。
     * 用一次 `readdir` 找到当日最大分片索引——比逐个 `existsSync` 扫描快得多，
     * 而且不会因为中间某个分片被清理掉而复用旧编号。
     */
    initializeCurrentFile() {
        try {
            this.closeFd();
            this.fileIndex = 0;
            const base = `${this.options.filename}-${todayKey()}`;
            const shardRe = new RegExp(`^${escapeRegExp(base)}(?:\\.(\\d+))?\\.log$`);
            const files = fs__namespace.readdirSync(this.options.path);
            let maxIndex = -1;
            for (const file of files) {
                const m = shardRe.exec(file);
                if (!m)
                    continue;
                const idx = m[1] ? parseInt(m[1], 10) : 0;
                if (idx > maxIndex)
                    maxIndex = idx;
            }
            if (maxIndex < 0) {
                this.fileIndex = 0;
                this.currentFilePath = this.getIndexedFilePath();
                this.currentFileSize = 0;
                this._initError = undefined;
                return;
            }
            this.fileIndex = maxIndex;
            this.currentFilePath = this.getIndexedFilePath();
            this.currentFileSize = fs__namespace.statSync(this.currentFilePath).size;
            if (this.shouldRotateFile()) {
                this.fileIndex++;
                this.currentFilePath = this.getIndexedFilePath();
                this.currentFileSize = 0;
            }
            this._initError = undefined;
        }
        catch (e) {
            this._initError = e instanceof Error ? e : new Error(String(e));
            this.report(this._initError, 'Failed to initialize current file');
        }
    }
    getIndexedFilePath() {
        const base = `${this.options.filename}-${todayKey()}`;
        return this.fileIndex === 0
            ? path__namespace.join(this.options.path, `${base}.log`)
            : path__namespace.join(this.options.path, `${base}.${this.fileIndex}.log`);
    }
    shouldRotateFile() {
        return this.currentFileSize >= this.options.maxSize;
    }
    rotateFile() {
        this.closeFd();
        this.fileIndex++;
        this.currentFilePath = this.getIndexedFilePath();
        this.currentFileSize = 0;
        this.cleanupOldFiles();
    }
    cleanupOldFiles() {
        try {
            this.pruneExpiredFiles();
            if (this.options.compress && !this.compressionPending) {
                this.compressionPending = true;
                this.compressPromise = this.compressPromise
                    .then(async () => {
                    await this.compressOldLogs();
                    this.pruneFilesByCount();
                    this.compressionPending = false;
                })
                    .catch(() => {
                    this.compressionPending = false;
                });
            }
            else if (!this.options.compress) {
                this.pruneFilesByCount();
            }
        }
        catch {
            /* ignore cleanup errors */
        }
    }
    async compressOldLogs() {
        const today = todayKey();
        try {
            const files = fs__namespace
                .readdirSync(this.options.path)
                .filter((f) => this.isManagedFile(f) && f.endsWith('.log') && !f.endsWith('.log.gz'))
                .map((f) => ({ name: f, path: path__namespace.join(this.options.path, f) }));
            // 按日期分组，跳过今天和当前正在写入的文件
            const byDate = new Map();
            for (const file of files) {
                const fileDate = file.name.match(/(\d{4}-\d{2}-\d{2})/)?.[1];
                if (!fileDate || fileDate === today || file.path === this.currentFilePath)
                    continue;
                if (!byDate.has(fileDate))
                    byDate.set(fileDate, []);
                byDate.get(fileDate).push(file);
            }
            for (const [fileDate, dateFiles] of byDate) {
                // 按分片索引升序排列，保证内容时序正确
                // app-date.log → 0，app-date.1.log → 1，app-date.72.log → 72
                dateFiles.sort((a, b) => {
                    const ai = parseInt(a.name.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0');
                    const bi = parseInt(b.name.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0');
                    return ai - bi;
                });
                const gzPath = path__namespace.join(this.options.path, `${this.options.filename}-${fileDate}.log.gz`);
                const tmpPath = `${gzPath}.tmp`;
                const hasExistingArchive = fs__namespace.existsSync(gzPath);
                const sourceArchivePath = hasExistingArchive ? `${gzPath}.bak` : undefined;
                try {
                    if (hasExistingArchive && sourceArchivePath)
                        fs__namespace.renameSync(gzPath, sourceArchivePath);
                    // 流式压缩：每个分片逐块读取写入 gzip，不在内存中累积全部内容
                    await this.streamCompressDayFiles(dateFiles, tmpPath, sourceArchivePath);
                    // 原子替换：先写 .tmp，成功后 rename，保证中途失败不损坏目标
                    fs__namespace.renameSync(tmpPath, gzPath);
                    if (sourceArchivePath) {
                        try {
                            fs__namespace.unlinkSync(sourceArchivePath);
                        }
                        catch {
                            /* ignore */
                        }
                    }
                    // rename 成功后再删除原始分片
                    for (const file of dateFiles) {
                        try {
                            await unlink(file.path);
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }
                catch {
                    // 清理残留临时文件
                    try {
                        fs__namespace.unlinkSync(tmpPath);
                    }
                    catch {
                        /* ignore */
                    }
                    if (sourceArchivePath && fs__namespace.existsSync(sourceArchivePath) && !fs__namespace.existsSync(gzPath)) {
                        try {
                            fs__namespace.renameSync(sourceArchivePath, gzPath);
                        }
                        catch {
                            /* ignore */
                        }
                    }
                }
            }
        }
        catch {
            /* ignore */
        }
    }
    listManagedFiles() {
        return fs__namespace
            .readdirSync(this.options.path)
            .filter((f) => this.isManagedFile(f))
            .map((f) => {
            const stats = fs__namespace.statSync(path__namespace.join(this.options.path, f));
            const filePath = path__namespace.join(this.options.path, f);
            const fileDate = f.match(/(\d{4}-\d{2}-\d{2})/)?.[1] ?? null;
            const sortKey = fileDate ? new Date(fileDate).getTime() : stats.mtime.getTime();
            const shardIndex = this.getShardIndex(f);
            return {
                name: f,
                path: filePath,
                stats,
                fileDate,
                sortKey,
                shardIndex,
                isCurrent: filePath === this.currentFilePath,
            };
        })
            .sort((a, b) => {
            if (b.sortKey !== a.sortKey)
                return b.sortKey - a.sortKey;
            if (a.isCurrent !== b.isCurrent)
                return a.isCurrent ? -1 : 1;
            if (b.shardIndex !== a.shardIndex)
                return b.shardIndex - a.shardIndex;
            if (b.stats.mtime.getTime() !== a.stats.mtime.getTime())
                return b.stats.mtime.getTime() - a.stats.mtime.getTime();
            return b.name.localeCompare(a.name);
        });
    }
    /**
     * 判断某个文件名是否属于本写入器管理的范围。
     * 用「前缀 + 完整结构」校验而不是 startsWith：
     * `app` 不能把 `app-pm1-2026-12-11.log`（别的进程）当成自己的文件去裁剪。
     */
    isManagedFile(name) {
        // 兼容历史遗留的无日期文件：`{filename}.log` / `{filename}.log.gz`
        if (name === `${this.options.filename}.log`)
            return true;
        if (name === `${this.options.filename}.log.gz`)
            return true;
        const prefix = `${this.options.filename}-`;
        if (!name.startsWith(prefix))
            return false;
        return /^(\d{4}-\d{2}-\d{2})(?:\.(\d+))?\.log(?:\.gz)?$/.test(name.slice(prefix.length));
    }
    getShardIndex(fileName) {
        if (fileName.endsWith('.log.gz'))
            return Number.MAX_SAFE_INTEGER;
        return parseInt(fileName.match(/\d{4}-\d{2}-\d{2}\.(\d+)\.log$/)?.[1] ?? '0');
    }
    pruneExpiredFiles() {
        const maxAgeMs = this.options.maxAge * NodeWriter.ONE_DAY_MS;
        for (const file of this.listManagedFiles()) {
            // 正在写入的文件永远不删
            if (file.isCurrent)
                continue;
            const ageBasis = file.fileDate
                ? new Date(file.fileDate).getTime()
                : file.stats.mtime.getTime();
            if (Date.now() - ageBasis > maxAgeMs) {
                try {
                    fs__namespace.unlinkSync(file.path);
                }
                catch {
                    /* ignore */
                }
            }
        }
    }
    pruneFilesByCount() {
        const files = this.listManagedFiles();
        // 当前文件可能还没落盘，需要为它预留一个名额，否则实际文件数会是 maxFiles + 1
        const currentExists = files.some((f) => f.isCurrent);
        const keep = Math.max(1, this.options.maxFiles - (currentExists ? 0 : 1));
        if (files.length <= keep)
            return;
        for (const file of files.slice(keep)) {
            if (file.isCurrent)
                continue;
            try {
                fs__namespace.unlinkSync(file.path);
            }
            catch {
                /* ignore */
            }
        }
    }
    /**
     * 将多个分片文件流式合并压缩为单个 gzip 文件。
     * 逐块读取，内存占用与分片大小无关，适合大文件场景。
     */
    streamCompressDayFiles(dateFiles, outPath, existingArchivePath) {
        return new Promise((resolve, reject) => {
            const gzipStream = zlib__namespace.createGzip();
            const outStream = fs__namespace.createWriteStream(outPath);
            const sources = [];
            let settled = false;
            const fail = (error) => {
                if (settled)
                    return;
                settled = true;
                // 释放所有句柄，避免失败路径上泄漏 fd
                gzipStream.destroy();
                outStream.destroy();
                reject(error);
            };
            if (existingArchivePath)
                sources.push({ path: existingArchivePath, compressed: true });
            dateFiles.forEach((file) => sources.push({ path: file.path, compressed: false }));
            gzipStream.pipe(outStream);
            outStream.on('finish', () => {
                if (settled)
                    return;
                settled = true;
                resolve();
            });
            outStream.on('error', fail);
            gzipStream.on('error', fail);
            let i = 0;
            const pipeNext = () => {
                if (settled)
                    return;
                if (i >= sources.length) {
                    gzipStream.end();
                    return;
                }
                const source = sources[i++];
                let lastByte = null;
                const readStream = fs__namespace.createReadStream(source.path);
                let sourceStream = readStream;
                readStream.on('error', fail);
                if (source.compressed) {
                    const gunzipStream = zlib__namespace.createGunzip();
                    gunzipStream.on('error', fail);
                    sourceStream = readStream.pipe(gunzipStream);
                }
                sourceStream.on('data', (chunk) => {
                    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                    if (buf.length > 0)
                        lastByte = buf[buf.length - 1];
                });
                sourceStream.on('end', () => {
                    // 确保每个分片末尾有换行，避免拼接时相邻行粘连
                    if (lastByte !== null && lastByte !== 0x0a && i < sources.length) {
                        gzipStream.write(Buffer.from('\n'));
                    }
                    pipeNext();
                });
                sourceStream.pipe(gzipStream, { end: false });
            };
            pipeNext();
        });
    }
    /**
     * 跨天检测。用字符串包含判断而不是正则——这是每次写入都要跑的路径。
     */
    checkDateRotation() {
        if (this.currentFilePath.includes(todayKey()))
            return;
        this.initializeCurrentFile();
        this.cleanupOldFiles();
    }
    ensureFd() {
        if (this.fd !== undefined)
            return this.fd;
        this.ensureLogDirectory();
        if (!this.currentFilePath)
            this.initializeCurrentFile();
        this.fd = fs__namespace.openSync(this.currentFilePath, 'a', 0o644);
        return this.fd;
    }
    closeFd() {
        if (this.fd === undefined)
            return;
        try {
            fs__namespace.closeSync(this.fd);
        }
        catch {
            /* ignore */
        }
        this.fd = undefined;
    }
    writeAll(content) {
        const fd = this.ensureFd();
        const buffer = Buffer.from(content, 'utf8');
        let offset = 0;
        while (offset < buffer.length) {
            offset += fs__namespace.writeSync(fd, buffer, offset, buffer.length - offset);
        }
        return buffer.length;
    }
    async appendToFileWithRetry(content) {
        const { retryCount, retryDelay } = this.options;
        let lastError;
        for (let i = 0; i <= retryCount; i++) {
            try {
                if (i > 0)
                    await new Promise((r) => setTimeout(r, retryDelay * i));
                this.currentFileSize += this.writeAll(content);
                return;
            }
            catch (e) {
                lastError = e instanceof Error ? e : new Error(String(e));
                // 描述符可能已经失效（被外部删除 / 权限变化），下一次重试重新打开
                this.closeFd();
                if (i === 0)
                    this.initializeCurrentFile();
            }
        }
        this.report(lastError, 'file_write_after_retries');
        throw lastError;
    }
}
NodeWriter.ONE_DAY_MS = 24 * 60 * 60 * 1000;
function escapeRegExp(text) {
    return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function positiveSize(value, fallback) {
    return value !== undefined && Number.isSafeInteger(value) && value > 0 ? value : fallback;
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
class AsyncQueue {
    constructor(options, onFlush, onError, onDrop) {
        this.queue = [];
        this.isWriting = false;
        this.isStopping = false;
        /** 连续失败次数，成功一次即归零 */
        this.consecutiveFailures = 0;
        /** 熔断状态：为 true 时新消息直接丢弃，定时器仍做低频探测 */
        this.degraded = false;
        /** 累计丢弃条数（drop 策略 / 熔断 / 等待超时） */
        this.dropped = 0;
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
        };
        this.onFlush = onFlush;
        this.onDrop = onDrop;
        this.onError =
            onError ??
                ((error, context) => {
                    console.error(`@chaeco/logger: ${context}:`, error.message);
                });
    }
    get size() {
        return this.queue.length;
    }
    get writing() {
        return this.isWriting;
    }
    /** 是否处于熔断状态 */
    get isDegraded() {
        return this.degraded;
    }
    /** 累计丢弃条数 */
    get droppedCount() {
        return this.dropped;
    }
    /** 启动定时刷新器 */
    start() {
        if (this.flushTimer || this.isStopping)
            return;
        this.flushTimer = setInterval(() => {
            if (this.isStopping || this.queue.length === 0)
                return;
            // 熔断状态下也继续探测：写成功会自动恢复
            void this.flush();
        }, this.options.flushInterval);
        // unref 使定时器不阻止进程自然退出（进程中只剩这个定时器时可以退出）
        this.flushTimer.unref?.();
    }
    /** 将消息加入队列 */
    async enqueue(message) {
        // 关闭期间拒绝新消息，避免 stop() 提前终止
        if (this.isStopping)
            return;
        if (this.degraded) {
            this.recordDrop();
            return;
        }
        const deadline = Date.now() + this.options.blockTimeout;
        while (this.queue.length >= this.options.queueSize) {
            if (this.isStopping || this.options.overflowStrategy === 'drop') {
                this.recordDrop();
                return;
            }
            if (this.degraded) {
                this.recordDrop();
                return;
            }
            if (Date.now() >= deadline) {
                // 等待超时：宁可丢日志也不能拖住业务线程
                this.recordDrop();
                return;
            }
            if (this.isWriting) {
                // 正在写入时不要忙等，让出事件循环
                await sleep(10);
            }
            else {
                const failuresBefore = this.consecutiveFailures;
                await this.flush();
                if (this.consecutiveFailures > failuresBefore) {
                    // 刚好失败：退避后再试，避免死循环打爆 CPU
                    await sleep(this.backoffDelay());
                }
            }
        }
        // 等待空位期间可能已关闭或熔断，此时不能向无人消费的队列追加。
        if (this.isStopping || this.degraded) {
            this.recordDrop();
            return;
        }
        this.queue.push(message);
        if (!this.isWriting && this.queue.length >= this.options.batchSize) {
            await this.flush();
        }
    }
    /**
     * 立即刷新队列。
     * @returns 是否成功（队列为空也视为成功）
     */
    async flush() {
        if (this.inFlight)
            return this.inFlight;
        if (this.isWriting || this.queue.length === 0)
            return this.queue.length === 0;
        this.isWriting = true;
        this.inFlight = this.writeBatch();
        try {
            return await this.inFlight;
        }
        finally {
            this.inFlight = undefined;
            this.isWriting = false;
        }
    }
    /** 只等待调用时已入队的批次；持续到达的新日志不能无限拖延 flush。 */
    async drain() {
        const batches = Math.ceil(this.queue.length / this.options.batchSize);
        if (this.inFlight && !(await this.inFlight))
            return;
        for (let i = 0; i < batches && this.queue.length; i++) {
            // 不在这里立即重试，失败批次已回队，交给定时器或 stop 的有限重试。
            if (!(await this.flush()))
                return;
        }
    }
    async writeBatch() {
        const messages = this.queue.splice(0, this.options.batchSize);
        try {
            await this.onFlush(messages);
            this.consecutiveFailures = 0;
            this.degraded = false;
            return true;
        }
        catch (error) {
            this.queue.unshift(...messages);
            this.consecutiveFailures++;
            if (this.consecutiveFailures >= this.options.failureThreshold) {
                this.degraded = true;
            }
            this.reportFailure(error);
            return false;
        }
    }
    /** 停止定时器并持续刷新直到队列完全清空 */
    stop() {
        return (this.stopping ?? (this.stopping = this.stopOnce()));
    }
    async stopOnce() {
        if (this.flushTimer) {
            clearInterval(this.flushTimer);
            this.flushTimer = undefined;
        }
        this.isStopping = true;
        // 正在写的批次可能失败并退回队列；其结果确定后再计算重试预算。
        if (this.inFlight)
            await this.inFlight;
        // 循环直到队列彻底清空（每次最多写 batchSize 条）。
        // 若 onFlush 持续失败，flush() 会将消息退回队列，此处设置最大重试轮次防止死循环。
        const maxAttempts = Math.ceil(this.queue.length / this.options.batchSize) + 3;
        let attempts = 0;
        while (this.queue.length > 0 && attempts < maxAttempts) {
            if (this.isWriting) {
                await sleep(10);
                attempts++;
                continue;
            }
            const ok = await this.flush();
            attempts++;
            // 连续失败时退避，避免关闭流程把 CPU 打满
            if (!ok && this.consecutiveFailures > 1) {
                await sleep(this.backoffDelay());
            }
        }
        if (this.queue.length > 0) {
            // 关停已耗尽重试预算。先释放队列，重复 stop 时不能再次发送或重复计数。
            const discarded = this.queue.length;
            this.queue.length = 0;
            for (let i = 0; i < discarded; i++)
                this.recordDrop();
            this.onError(new Error(`${discarded} unwritten messages were discarded on shutdown`), 'async_queue_stop');
        }
    }
    /**
     * 同步清空队列（进程退出前的兜底）。
     * 退出阶段无法 await，只能一次性把剩余消息交给同步写入函数。
     */
    drainSync(write) {
        if (this.queue.length === 0)
            return;
        const batch = this.queue.splice(0, this.queue.length);
        try {
            write(batch);
        }
        catch {
            /* 退出阶段不再重试 */
        }
    }
    // ─── 内部 ────────────────────────────────────────────────
    /** 记录一次丢弃，并按节流上报（避免高并发下每个丢包都触发回调） */
    recordDrop() {
        this.dropped++;
        if (!this.onDrop)
            return;
        if (this.dropped === 1 || this.dropped % 1000 === 0) {
            try {
                this.onDrop(this.dropped);
            }
            catch {
                /* 回调异常不影响主流程 */
            }
        }
    }
    backoffDelay() {
        const exp = Math.min(this.options.failureThreshold, Math.max(0, this.consecutiveFailures - 1));
        return Math.min(this.options.backoffBase * Math.pow(2, exp), this.options.backoffMax);
    }
    /** 上报失败；高频重复失败只报一次，避免把 stderr 刷爆 */
    reportFailure(error) {
        const err = error instanceof Error ? error : new Error(String(error));
        if (this.consecutiveFailures === 1 || this.consecutiveFailures % 100 === 0) {
            this.onError(err, 'async_queue_flush');
        }
    }
}

/**
 * 多进程识别。
 *
 * pm2 / cluster 下多个进程会同时写同一个 `path + filename`：它们各自记录自己的
 * 文件大小、各自轮转、各自按数量裁剪——结果是分片互相覆盖、裁剪把别的进程正在
 * 写的文件删掉。正确做法是**每个进程写自己的文件**。
 *
 * 这里通过进程管理器注入的环境变量识别进程身份，不引入额外依赖：
 *  - pm2（cluster 与 fork 模式）：`pm_id`
 *  - pm2 / 其他工具：`NODE_APP_INSTANCE`
 *  - Node 原生 cluster worker：`NODE_UNIQUE_ID`
 * @internal
 */
/**
 * 解析当前进程标识。单进程环境下返回 undefined。
 */
function resolveProcessLabel() {
    const env = process.env;
    // pm2：cluster 与 fork 模式都会注入 pm_id
    if (env.pm_id !== undefined && env.pm_id !== '') {
        return { label: `pm${sanitize(env.pm_id)}`, source: 'pm2' };
    }
    // pm2 的 NODE_APP_INSTANCE（部分场景只有它）
    if (env.NODE_APP_INSTANCE !== undefined && env.NODE_APP_INSTANCE !== '') {
        return { label: `pm${sanitize(env.NODE_APP_INSTANCE)}`, source: 'pm2' };
    }
    // Node 原生 cluster worker
    if (env.NODE_UNIQUE_ID !== undefined && env.NODE_UNIQUE_ID !== '') {
        return { label: `w${sanitize(env.NODE_UNIQUE_ID)}`, source: 'cluster' };
    }
    // 显式指定（自定义进程管理器 / 容器序号）
    if (env.LOGGER_PROCESS_ID !== undefined && env.LOGGER_PROCESS_ID !== '') {
        return { label: sanitize(env.LOGGER_PROCESS_ID), source: 'env' };
    }
    return undefined;
}
/**
 * 按需给文件名加进程后缀。
 * @param filename 用户配置的文件名前缀
 * @param mode     `true` 强制拆分；`false` 强制不拆；`undefined` 自动检测
 */
function applyProcessSuffix(filename, mode) {
    const resolved = mode === undefined ? resolveProcessLabel() : mode ? resolveProcessLabel() : undefined;
    if (!resolved)
        return filename;
    // 已经带过后缀就不要重复加
    if (filename.endsWith(`-${resolved.label}`))
        return filename;
    return `${filename}-${resolved.label}`;
}
/** 只保留安全字符，避免环境变量污染文件名 */
function sanitize(value) {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

/** 初始化失败后，两次重试之间的最小间隔，避免每条日志都去撞一次墙 */
const REINIT_INTERVAL_MS = 1000;
/**
 * 文件管理器 - 管理日志文件写入（仅 Node.js）。
 * @internal
 */
class FileManager {
    constructor(options = {}, asyncOptions, reporter, onDrop, predecessor) {
        this.isInitialized = false;
        this.lastInitAttempt = 0;
        this.activeWrites = new Set();
        if (predecessor)
            this.ready = predecessor.then(() => {
                this.ready = undefined;
            });
        this.onDrop = onDrop;
        this.reporter =
            reporter ??
                ((error, context) => {
                    console.warn(`@chaeco/logger: ${context}:`, error.message);
                });
        this.asyncOptions = asyncOptions;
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
        };
        this.nodeWriter = new NodeWriter(this.options, this.reporter);
        if (asyncOptions?.enabled) {
            this.asyncQueue = new AsyncQueue(asyncOptions, (msgs) => this.writeReadyBatch(msgs), (error, context) => this.reporter(error, context), this.onDrop);
            this.asyncQueue.start();
        }
    }
    /** 提前初始化（可选，首次写入时也会自动初始化） */
    init() {
        if (this.isInitialized || this.ready)
            return;
        try {
            this.nodeWriter.init();
            if (this.nodeWriter.initError)
                this.initError = this.nodeWriter.initError;
            else
                this.isInitialized = true;
        }
        catch (e) {
            this.initError = e instanceof Error ? e : new Error(String(e));
            this.reporter(this.initError, 'Failed to initialize FileManager');
        }
    }
    async write(message) {
        if (!this.options.enabled || this.closing)
            return;
        const write = this.writeAccepted(message);
        this.activeWrites.add(write);
        try {
            await write;
        }
        finally {
            this.activeWrites.delete(write);
        }
    }
    async writeAccepted(message) {
        if (this.asyncQueue) {
            // 容量限制和丢弃统计在调用时生效；不能在切换屏障之外堆积未计数的日志。
            if (!this.ready && !this.ensureInitialized())
                return;
            await this.asyncQueue.enqueue(message);
            return;
        }
        if (this.ready)
            await this.ready;
        if (this.ensureInitialized())
            await this.nodeWriter.write(message);
    }
    async writeReadyBatch(messages) {
        if (this.ready)
            await this.ready;
        if (!this.ensureInitialized())
            throw this.initError;
        await this.nodeWriter.writeBatch(messages);
    }
    ensureInitialized() {
        if (this.isInitialized)
            return true;
        const now = Date.now();
        // 初始化失败时限制重试频率，避免磁盘故障时每条日志都触发一次重试。
        if (this.initError && now - this.lastInitAttempt < REINIT_INTERVAL_MS)
            return false;
        this.lastInitAttempt = now;
        this.initError = undefined;
        this.init();
        return this.isInitialized;
    }
    /** 等待当前批次，尝试排空调用时已入队的消息；写入失败时保留队列。 */
    async flush() {
        await Promise.allSettled([...this.activeWrites]);
        await this.asyncQueue?.drain();
    }
    /** 获取当前文件配置（只读），供 child logger 复制时使用 */
    getOptions() {
        return this.options;
    }
    /** 获取异步写入配置（只读），供 child logger 继承异步策略 */
    getAsyncOptions() {
        return this.asyncOptions;
    }
    /** 关闭存储，刷新剩余队列并释放文件句柄 */
    close() {
        return (this.closing ?? (this.closing = this.closeAccepted()));
    }
    async closeAccepted() {
        // 已接收但正等待队列空位、磁盘重试或前一代释放的写入，均属于本代。
        if (this.ready)
            await this.ready;
        await Promise.allSettled([...this.activeWrites]);
        await this.asyncQueue?.stop();
        // 等待后台压缩完成，避免退出时留下 .tmp / .bak 残留
        await this.nodeWriter.closeAsync();
    }
    /**
     * 同步兜底刷新：进程即将退出时使用。
     * 只能处理同步部分——队列里的消息走同步追加，避免最后一批日志丢失。
     */
    flushSync() {
        const queue = this.asyncQueue;
        if (queue) {
            queue.drainSync((batch) => this.nodeWriter.writeBatchSync(batch));
        }
        this.nodeWriter.flushSync();
    }
    /** 获取异步队列状态 */
    getQueueStatus() {
        return {
            size: this.asyncQueue?.size ?? 0,
            isWriting: this.asyncQueue?.writing ?? false,
            degraded: this.asyncQueue?.isDegraded ?? false,
            dropped: this.asyncQueue?.droppedCount ?? 0,
        };
    }
}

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
];
/** 主调用方法名，用于快速跳过 */
const LOGGER_METHOD_NAMES = ['Logger.debug', 'Logger.info', 'Logger.warn', 'Logger.error'];
class CallerInfoHelper {
    constructor(maxCacheSize = 1000, maxFrames = 6) {
        this.cache = new Map();
        this.maxCacheSize = maxCacheSize;
        this.maxFrames = Math.max(5, maxFrames);
    }
    /**
     * 获取当前调用者的文件路径和行号
     * @param skip 可选的「当前方法」引用，用于把内部帧从捕获阶段就裁掉
     */
    getCallerInfo(skip) {
        let stack;
        const prevLimit = Error.stackTraceLimit;
        try {
            // 只保留很少的帧：栈越长，格式化越贵
            Error.stackTraceLimit = this.maxFrames;
            const error = new Error();
            // 把 skip 及其之上的帧裁掉，用户帧会出现在第一行
            if (skip && typeof Error.captureStackTrace === 'function') {
                Error.captureStackTrace(error, skip);
            }
            stack = error.stack;
        }
        finally {
            Error.stackTraceLimit = prevLimit;
        }
        if (!stack)
            return {};
        const cached = this.cache.get(stack);
        if (cached) {
            // 命中：重新插入以维持 LRU 顺序
            this.cache.delete(stack);
            this.cache.set(stack, cached);
            return cached;
        }
        const result = this.parseStack(stack);
        this.cacheResult(stack, result);
        return result;
    }
    /** 清除缓存 */
    clearCache() {
        this.cache.clear();
    }
    /** 获取缓存大小（调试用） */
    getCacheSize() {
        return this.cache.size;
    }
    // ─── 内部实现 ──────────────────────────────────────────────
    parseStack(stack) {
        const stackLines = stack.split('\n');
        for (let i = 0; i < stackLines.length; i++) {
            const line = stackLines[i]?.trim();
            if (!line)
                continue;
            // 跳过 Error 本身的行（V8 堆栈首行）
            if (line.startsWith('Error'))
                continue;
            if (this.isInternalFrame(line))
                continue;
            const match = line.match(/\((.+?):(\d+):\d+\)$/) || line.match(/at (.+?):(\d+):\d+$/);
            if (!match || !match[1] || !match[2])
                continue;
            const filePath = match[1];
            const lineNumber = parseInt(match[2], 10);
            // 排除 Node.js 内部文件、依赖包和 logger 自身
            if (filePath.includes('@chaeco/logger') ||
                filePath.includes('node:internal') ||
                filePath.includes('node_modules') ||
                filePath.startsWith('node:')) {
                continue;
            }
            return { file: this.simplifyPath(filePath), line: lineNumber };
        }
        return {};
    }
    isInternalFrame(line) {
        for (const marker of INTERNAL_FRAME_MARKERS) {
            if (line.includes(marker))
                return true;
        }
        for (const marker of LOGGER_METHOD_NAMES) {
            if (line.includes(marker))
                return true;
        }
        return false;
    }
    simplifyPath(filePath) {
        let p = filePath;
        // ESM / node 堆栈里可能是 file:// URL
        if (p.startsWith('file://')) {
            p = p.slice('file://'.length);
            try {
                p = decodeURIComponent(p);
            }
            catch {
                /* 保留原样 */
            }
            // Windows: /C:/dir/a.ts → C:/dir/a.ts
            if (/^\/[a-zA-Z]:\//.test(p))
                p = p.slice(1);
        }
        try {
            // 统一成正斜杠再比较：Windows 的 cwd 用反斜杠，而堆栈里是正斜杠
            const cwd = process.cwd().replace(/\\/g, '/');
            const normalized = p.replace(/\\/g, '/');
            if (normalized.startsWith(cwd + '/')) {
                return normalized.slice(cwd.length + 1);
            }
        }
        catch {
            // 忽略路径简化失败
        }
        return p;
    }
    /** LRU 缓存写入：满时淘汰最旧项 */
    cacheResult(key, info) {
        if (this.cache.size >= this.maxCacheSize) {
            const firstKey = this.cache.keys().next().value;
            if (firstKey !== undefined) {
                this.cache.delete(firstKey);
            }
        }
        this.cache.set(key, info);
    }
}

const ansi = (code) => (text) => `\x1b[${code}m${text}\x1b[0m`;
const GRAY = ansi(90);
const BLUE = ansi(34);
const YELLOW = ansi(33);
const RED = ansi(31);
const WHITE = ansi(37);
const CYAN = ansi(36);
/**
 * 颜色工具类
 * @internal
 * @remarks
 * 用于处理控制台输出的颜色。为不同级别的日志提供不同的颜色显示。
 */
class ColorUtils {
    static getLevelColor(level) {
        switch (level.toLowerCase()) {
            case 'debug':
                return GRAY;
            case 'info':
                return BLUE;
            case 'warn':
                return YELLOW;
            case 'error':
                return RED;
            default:
                return WHITE;
        }
    }
    static colorizeLevel(level) {
        const color = this.getLevelColor(level);
        return color(level.toUpperCase().padEnd(6));
    }
    /**
     * 将时间戳渲染为灰色，内部添加方括号（与 colorizeName / colorizeFileLocation 约定一致）
     */
    static colorizeTimestamp(timestamp) {
        return GRAY(`[${timestamp}]`);
    }
    static colorizeName(name) {
        return CYAN(`[${name}]`);
    }
    static colorizeFileLocation(location) {
        return GRAY(`(${location})`);
    }
    static colorizeMessage(level, message) {
        const color = this.getLevelColor(level);
        return color(message);
    }
}

/**
 * 安全序列化：处理循环引用、BigInt、Error，并支持长度截断。
 * @internal
 */
/**
 * 循环引用检测。
 *
 * 常见写法（用一个 WeakSet 记录见过的所有对象）会把「同一对象被引用两次」
 * 误判成循环引用：`{a: shared, b: shared}` → `b` 变成 "[Circular]"。
 * 这里沿着 JSON.stringify 提供的 `this`（holder）回溯祖先链，
 * 只有真正的环才会命中。
 */
function circularReplacer() {
    const ancestors = [];
    return function (_key, value) {
        if (typeof value === 'bigint')
            return value.toString();
        if (typeof value !== 'object' || value === null)
            return value;
        // 回到当前节点的父节点：弹出所有不是 this 的祖先
        while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
            ancestors.pop();
        }
        if (ancestors.includes(value))
            return '[Circular]';
        ancestors.push(value);
        return value;
    };
}
/** 按字符数截断，并标注省略量 */
function truncate(text, max) {
    if (max <= 0 || text.length <= max)
        return text;
    const omitted = text.length - max;
    return `${text.slice(0, max)}…(+${omitted} chars)`;
}
/**
 * 安全 JSON 序列化。
 * @param obj    任意值
 * @param indent 缩进空格数
 * @param maxLen 最大长度（0 = 不限制）
 */
function safeStringify(obj, indent, maxLen = 0) {
    // 基础类型直接返回，避免无意义的序列化开销
    if (obj === null)
        return 'null';
    if (typeof obj !== 'object') {
        if (typeof obj === 'bigint')
            return obj.toString();
        if (typeof obj === 'string')
            return obj;
        return String(obj);
    }
    try {
        const json = JSON.stringify(obj, circularReplacer(), indent);
        return json === undefined ? String(obj) : truncate(json, maxLen);
    }
    catch {
        try {
            return truncate(String(obj), maxLen);
        }
        catch {
            return '[Unable to serialize]';
        }
    }
}

/**
 * 日志格式化器
 * @internal
 * 负责将 LogEntry 转换为可输出的字符串，支持普通文本、彩色控制台和 JSON 格式。
 */
class LogFormatter {
    constructor(settings) {
        this.settings = settings;
    }
    /**
     * 更新格式化选项（支持部分更新）
     */
    updateFormat(options) {
        const f = this.settings.format;
        if (options.enabled !== undefined)
            f.enabled = options.enabled;
        if (options.timestampFormat !== undefined)
            f.timestampFormat = options.timestampFormat;
        if (options.formatter !== undefined)
            f.formatter = options.formatter;
        if (options.includeStack !== undefined)
            f.includeStack = options.includeStack;
        if (options.includeName !== undefined)
            f.includeName = options.includeName;
        if (options.json !== undefined)
            f.json = options.json;
        if (options.jsonIndent !== undefined)
            f.jsonIndent = options.jsonIndent;
        if (options.redact !== undefined)
            f.redact = options.redact;
        if (options.maxMessageLength !== undefined)
            f.maxMessageLength = options.maxMessageLength;
    }
    // ─── 公开格式化方法 ───────────────────────────────────────
    /**
     * 格式化为文件输出字符串。
     * 注意：文件日志始终包含时间戳，与控制台的 consoleTimestamp 开关无关。
     */
    formatMessage(entry) {
        const { format } = this.settings;
        // 自定义格式化函数
        if (format.enabled && format.formatter) {
            const custom = this.runCustomFormatter(entry);
            if (custom !== undefined)
                return custom;
        }
        if (format.json)
            return this.buildJson(entry);
        // 默认格式：文件日志始终包含时间戳
        return this.buildPlainText(entry, true);
    }
    /**
     * 格式化为控制台字符串。
     * - JSON 模式下与文件输出保持一致（便于本地复现线上日志）
     * - 无色模式下遵守 consoleTimestamp 开关（与文件格式独立）
     * - 自定义 formatter 函数的优先级高于颜色开关
     */
    formatConsoleMessage(entry) {
        const { consoleColors, consoleTimestamp, format } = this.settings;
        if (format.enabled && format.formatter) {
            const custom = this.runCustomFormatter(entry);
            if (custom !== undefined)
                return custom;
        }
        // JSON 模式下不做颜色渲染：着色会破坏可解析性
        if (format.json)
            return this.buildJson(entry);
        if (!consoleColors) {
            // 无色模式：纯文本，遵守 consoleTimestamp 开关。
            // 不能调用 formatMessage()，因为文件格式始终包含时间戳，两者策略不同。
            return this.buildPlainText(entry, consoleTimestamp);
        }
        const parts = [];
        if (consoleTimestamp) {
            parts.push(ColorUtils.colorizeTimestamp(entry.timestamp));
        }
        if (entry.name)
            parts.push(ColorUtils.colorizeName(entry.name));
        parts.push(ColorUtils.colorizeLevel(entry.level));
        if (entry.file && entry.line) {
            parts.push(ColorUtils.colorizeFileLocation(`${entry.file}:${entry.line}`));
        }
        parts.push(ColorUtils.colorizeMessage(entry.level, this.clip(entry.message)));
        if (entry.context !== undefined)
            parts.push(this.serialize(entry.context));
        if (entry.data !== undefined)
            parts.push(this.serialize(entry.data));
        return parts.join(' ');
    }
    // ─── 私有辅助 ───────────────────────────────────────────────
    runCustomFormatter(entry) {
        const formatter = this.settings.format.formatter;
        if (!formatter)
            return undefined;
        try {
            return formatter(entry);
        }
        catch (error) {
            console.error('Error in custom formatter:', error);
            return undefined;
        }
    }
    clip(text) {
        const max = this.settings.format.maxMessageLength;
        return max && max > 0 ? truncate(text, max) : text;
    }
    serialize(value, indent) {
        return safeStringify(value, indent, this.settings.format.maxMessageLength ?? 0);
    }
    /**
     * 构建纯文本日志行，供文件输出和无色控制台复用。
     * @param includeTimestamp 是否包含时间戳（文件格式始终传 true；控制台按 consoleTimestamp 传入）
     */
    buildPlainText(entry, includeTimestamp) {
        const { format } = this.settings;
        const parts = [];
        if (includeTimestamp) {
            const ts = formatDate(entry.timestamp, format.timestampFormat);
            parts.push(`[${ts}]`);
        }
        if (format.includeName && entry.name)
            parts.push(`[${entry.name}]`);
        parts.push(entry.level.toUpperCase().padEnd(6));
        if (format.includeStack && entry.file && entry.line) {
            parts.push(`(${entry.file}:${entry.line})`);
        }
        parts.push(this.clip(entry.message));
        if (entry.context !== undefined)
            parts.push(this.serialize(entry.context));
        if (entry.data !== undefined)
            parts.push(this.serialize(entry.data));
        return parts.join(' ');
    }
    /**
     * 构建 JSON 日志行。控制台与文件共用，保证两边结构一致。
     */
    buildJson(entry) {
        const { format } = this.settings;
        const jsonEntry = {
            timestamp: entry.timestamp,
            level: entry.level,
            message: this.clip(entry.message),
        };
        if (format.includeName && entry.name)
            jsonEntry.name = entry.name;
        if (format.includeStack && entry.file && entry.line) {
            jsonEntry.file = entry.file;
            jsonEntry.line = entry.line;
        }
        if (entry.context !== undefined)
            jsonEntry.context = entry.context;
        if (entry.data !== undefined)
            jsonEntry.data = this.jsonField(entry.data);
        // 整体不再截断：保证输出始终是合法 JSON
        return safeStringify(jsonEntry, format.jsonIndent);
    }
    /** JSON 模式下把超大字段降级为截断后的字符串，避免整行失效 */
    jsonField(value) {
        const max = this.settings.format.maxMessageLength;
        if (!max || max <= 0)
            return value;
        const text = safeStringify(value);
        return text.length > max ? truncate(text, max) : value;
    }
}

/**
 * 字段脱敏工具。
 *
 * 日志里最常见的合规事故是「把用户密码 / 令牌 / 身份证号原样落盘」。
 * 这里提供按路径匹配的脱敏，路径中的 `*` 只匹配一段（包括数组下标）。
 * @internal
 */
const REDACTED = '[REDACTED]';
const MAX_DEPTH = 20;
function compilePatterns(paths) {
    return paths
        .filter((p) => typeof p === 'string' && p.length > 0)
        .map((p) => p.split('.').filter((s) => s.length > 0));
}
function matches(pattern, path) {
    if (pattern.length !== path.length)
        return false;
    for (let i = 0; i < pattern.length; i++) {
        const p = pattern[i];
        if (p !== '*' && p !== path[i])
            return false;
    }
    return true;
}
function shouldRedact(patterns, path) {
    for (const pattern of patterns) {
        if (matches(pattern, path))
            return true;
    }
    return false;
}
/**
 * 返回脱敏后的深拷贝。不会修改入参。
 * 仅在配置了 redact 路径时调用。
 */
function redact(value, paths) {
    const patterns = compilePatterns(paths);
    if (patterns.length === 0)
        return value;
    return walk(value, patterns, [], new WeakSet(), 0);
}
function walk(value, patterns, path, ancestors, depth) {
    if (value === null || typeof value !== 'object')
        return value;
    if (depth > MAX_DEPTH)
        return '[Truncated: depth]';
    const obj = value;
    // 只在「祖先链」上判环，兄弟节点共享引用不会被误判
    if (ancestors.has(obj))
        return '[Circular]';
    ancestors.add(obj);
    try {
        if (Array.isArray(value)) {
            const out = new Array(value.length);
            for (let i = 0; i < value.length; i++) {
                const childPath = path.concat(String(i));
                out[i] = shouldRedact(patterns, childPath)
                    ? REDACTED
                    : walk(value[i], patterns, childPath, ancestors, depth + 1);
            }
            return out;
        }
        if (value instanceof Date)
            return value;
        if (value instanceof Error) {
            return { name: value.name, message: value.message, stack: value.stack };
        }
        const out = {};
        for (const key of Object.keys(value)) {
            const childPath = path.concat(key);
            if (shouldRedact(patterns, childPath)) {
                out[key] = REDACTED;
            }
            else {
                out[key] = walk(value[key], patterns, childPath, ancestors, depth + 1);
            }
        }
        return out;
    }
    finally {
        ancestors.delete(obj);
    }
}

/**
 * 异步上下文存储。用于把 requestId / traceId 之类的信息
 * 自动带进每条日志，不必手动透传。
 */
const contextStorage = new async_hooks.AsyncLocalStorage();
/** 需要在进程退出前同步刷新的 FileManager 集合 */
const pendingFlushers = new Set();
let exitHookInstalled = false;
function registerExitFlush(fileManager) {
    pendingFlushers.add(fileManager);
    if (exitHookInstalled)
        return;
    exitHookInstalled = true;
    // 同步兜底：进程正常退出时把队列里剩下的日志写掉。
    // 注意 'exit' 回调里不能有异步操作，因此走同步写入路径。
    process.once('exit', () => {
        for (const fm of pendingFlushers) {
            try {
                fm.flushSync();
            }
            catch {
                /* 退出阶段不再抛错 */
            }
        }
    });
}
/**
 * 自动判断是否应该着色。
 * 管道 / CI / 日志采集场景下 stdout 不是 TTY，着色只会污染日志。
 */
function detectColorSupport() {
    const env = process.env;
    if (env.NO_COLOR !== undefined && env.NO_COLOR !== '')
        return false;
    if (env.FORCE_COLOR !== undefined && env.FORCE_COLOR !== '' && env.FORCE_COLOR !== '0')
        return true;
    return Boolean(process.stdout?.isTTY);
}
/**
 * 日志器主类
 * @remarks
 * 扁平结构，无继承。支持多级别日志、彩色控制台输出、文件写入、事件钩子与子 Logger。
 * 仅支持 Node.js 运行时。
 */
class Logger {
    get ownsFileManager() {
        return !this.fileOwner && this.ownsLocalFileManager;
    }
    get fileManager() {
        return this.fileOwner ? this.fileOwner.localFileManager : this.localFileManager;
    }
    get fileEnabled() {
        return this.fileEnabledOverride ?? this.fileOwner?.fileEnabled ?? true;
    }
    constructor(options = {}, sharedFileManager) {
        this.callerInfoHelper = new CallerInfoHelper();
        this.eventHandlers = new Map();
        this.errorHandling = {
            silent: true,
            onError: undefined,
            fallbackToConsole: true,
        };
        this.levelPriority = {
            debug: 0,
            info: 1,
            warn: 2,
            error: 3,
            silent: 999,
        };
        this.closed = false;
        /** 统一的错误上报入口，遵守 silent / onError 配置 */
        this.reportError = (error, context) => {
            try {
                this.errorHandling.onError?.(error, context);
            }
            catch (e) {
                // 用户回调自己抛错不能影响日志主流程
                console.error('Error in error handler:', e);
            }
            if (!this.errorHandling.silent) {
                console.error(`[Logger] ${context}:`, error.message);
            }
        };
        /** 队列丢日志时触发 drop 事件，便于接入监控告警 */
        this.handleDrop = (total) => {
            this.emitEvent('drop', `异步队列已丢弃 ${total} 条日志`, undefined, { dropped: total });
        };
        this.level = options.level ?? 'info';
        this.name = options.name;
        this.ownsLocalFileManager = !sharedFileManager;
        this.fileEnabledOverride = options.file?.enabled;
        this.transports = options.transports ? [...options.transports] : [];
        this.staticContext = options.context;
        this.flushOnExit = options.flushOnExit ?? true;
        if (sharedFileManager) {
            this.localFileManager = sharedFileManager;
        }
        else if (options.file?.enabled !== false) {
            this.localFileManager = new FileManager(options.file, options.async, this.reportError, this.handleDrop);
        }
        this.consoleEnabled = options.console?.enabled ?? true;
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
        });
        if (options.errorHandling)
            this.configureErrorHandling(options.errorHandling);
        // 只有异步队列才有「进程退出丢日志」的风险，同步写入不需要钩子
        if (this.ownsFileManager && this.fileManager?.getAsyncOptions()?.enabled && this.flushOnExit) {
            registerExitFlush(this.fileManager);
        }
    }
    // ─── 初始化 ──────────────────────────────────────────────
    init() {
        if (this.closed || this.fileOwner?.closed)
            return;
        this.fileManager?.init();
    }
    // ─── 核心日志方法 ─────────────────────────────────────────
    debug(...args) {
        this.log('debug', ...args);
    }
    info(...args) {
        this.log('info', ...args);
    }
    warn(...args) {
        this.log('warn', ...args);
    }
    error(...args) {
        this.log('error', ...args);
    }
    /**
     * 通用入口：按动态等级记录。
     * 同时配合 `levelEnabled()` 可以避免构造昂贵的日志参数。
     */
    log(level, ...args) {
        if (this.closed || this.fileOwner?.closed)
            return;
        if (!this.shouldLog(level))
            return;
        if (!this.hasAnySink())
            return;
        const entry = this.createLogEntry(level, ...args);
        this.writeToConsole(entry);
        this.writeToFile(entry);
        this.writeToTransports(entry);
    }
    // ─── 等级控制 ─────────────────────────────────────────────
    setLevel(level) {
        const old = this.level;
        this.level = level;
        this.emitEvent('levelChange', `日志等级已从 ${old} 更改为 ${level}`, undefined, {
            oldLevel: old,
            newLevel: level,
        });
    }
    getLevel() {
        return this.level;
    }
    /**
     * 当前等级是否会记录。
     * 用于避免在关闭级别上还去构造昂贵的日志参数：
     * `if (log.levelEnabled('debug')) log.debug(JSON.stringify(big))`
     */
    levelEnabled(level) {
        return this.shouldLog(level);
    }
    // ─── 上下文 ───────────────────────────────────────────────
    /**
     * 在指定上下文中执行函数，期间产生的日志都会自动带上这些字段。
     * @example
     * await log.runWithContext({ requestId }, () => handle(req))
     */
    runWithContext(context, fn) {
        return contextStorage.run({ ...contextStorage.getStore(), ...context }, fn);
    }
    /** 当前生效的上下文（静态 context + 异步上下文） */
    getContext() {
        const dynamic = contextStorage.getStore();
        if (!this.staticContext && !dynamic)
            return undefined;
        return { ...this.staticContext, ...dynamic };
    }
    // ─── 配置 ─────────────────────────────────────────────────
    configureFormat(options) {
        this.formatter.updateFormat(options);
    }
    configureErrorHandling(options) {
        if (options.silent !== undefined)
            this.errorHandling.silent = options.silent;
        if (options.onError !== undefined)
            this.errorHandling.onError = options.onError;
        if (options.fallbackToConsole !== undefined)
            this.errorHandling.fallbackToConsole = options.fallbackToConsole;
    }
    async updateConfig(options) {
        if (this.closed || this.fileOwner?.closed)
            return;
        if (options.level !== undefined)
            this.setLevel(options.level);
        if (options.console !== undefined) {
            this.consoleEnabled = options.console.enabled ?? this.consoleEnabled;
            this.formatter.settings.consoleColors =
                options.console.colors ?? this.formatter.settings.consoleColors;
            this.formatter.settings.consoleTimestamp =
                options.console.timestamp ?? this.formatter.settings.consoleTimestamp;
        }
        if (options.errorHandling)
            this.configureErrorHandling(options.errorHandling);
        if (options.format)
            this.configureFormat(options.format);
        if (!options.file && !options.async)
            return;
        if (options.file?.enabled !== undefined)
            this.fileEnabledOverride = options.file.enabled;
        if (!this.ownsFileManager) {
            if (options.file && options.file.enabled !== false) {
                console.warn('@chaeco/logger: updateConfig file options ignored for child logger (shares parent FileManager)');
            }
            return;
        }
        const previous = this.localFileManager;
        if (!previous && !options.file)
            return;
        // 先确定每条日志的归属；新写入器等待旧写入器完全关闭再访问文件，
        // 同一路径连续切换异步策略时也不能出现两个并行轮转的文件句柄。
        const retired = previous
            ? previous
                .close()
                .catch((e) => {
                console.warn('@chaeco/logger: Failed to close previous FileManager:', e);
            })
                .finally(() => pendingFlushers.delete(previous))
            : this.retirement;
        this.retirement = retired;
        if (this.fileEnabled) {
            const mergedAsync = { ...previous?.getAsyncOptions(), ...options.async };
            this.localFileManager = new FileManager({ ...previous?.getOptions(), ...options.file }, mergedAsync, this.reportError, this.handleDrop, retired);
            if (mergedAsync.enabled && this.flushOnExit)
                registerExitFlush(this.localFileManager);
        }
        else {
            this.localFileManager = undefined;
        }
        await retired;
        if (this.retirement === retired)
            this.retirement = undefined;
    }
    // ─── 事件 ────────────────────────────────────────────────
    on(type, handler) {
        if (!this.eventHandlers.has(type))
            this.eventHandlers.set(type, []);
        this.eventHandlers.get(type).push(handler);
    }
    off(type, handler) {
        const handlers = this.eventHandlers.get(type);
        if (!handlers)
            return;
        const i = handlers.indexOf(handler);
        if (i > -1)
            handlers.splice(i, 1);
    }
    // ─── 子 Logger ───────────────────────────────────────────
    child(name) {
        const { consoleColors, consoleTimestamp, format } = this.formatter.settings;
        const opts = {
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
        };
        // 不复制拥有者的文件句柄。即使父级尚未开启文件，旧子级也会看到之后的新目的地。
        opts.file = { enabled: false };
        const child = new Logger(opts);
        child.fileOwner = this.fileOwner ?? this;
        child.fileEnabledOverride = this.fileOwner ? this.fileEnabledOverride : undefined;
        // 共享事件总线与调用点缓存：子级的问题父级也能收到，缓存不重复占内存
        child.eventHandlers = this.eventHandlers;
        child.callerInfoHelper = this.callerInfoHelper;
        return child;
    }
    // ─── 生命周期 ────────────────────────────────────────────
    /** 把缓冲中的日志全部刷到磁盘 */
    async flush() {
        if (this.closed || this.fileOwner?.closed)
            return;
        const retirement = (this.fileOwner ?? this).retirement;
        const writer = this.fileManager;
        await Promise.all([retirement, writer?.flush()]);
        for (const transport of this.transports) {
            try {
                await transport.flush?.();
            }
            catch (e) {
                this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_flush');
            }
        }
    }
    close() {
        if (this.closing)
            return this.closing;
        this.closed = true;
        this.closing = this.closeResources();
        return this.closing;
    }
    async closeResources() {
        // 子级只关闭自身日志入口；文件和 transport 都由它们的拥有者释放。
        if (this.fileOwner)
            return;
        if (this.fileManager && this.ownsFileManager) {
            try {
                await this.fileManager.close();
            }
            catch (e) {
                console.error('Error closing FileManager:', e);
            }
            pendingFlushers.delete(this.fileManager);
        }
        if (this.retirement)
            await this.retirement;
        for (const transport of this.transports) {
            try {
                await transport.close?.();
            }
            catch (e) {
                this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_close');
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
    handleProcessSignals(signals = ['SIGINT', 'SIGTERM'], timeoutMs = 1000) {
        const registered = new Map();
        for (const signal of signals) {
            const handler = () => {
                // 先摘掉自己，避免重复触发；关闭完成后重新抛出信号，保持默认退出行为
                for (const [sig, fn] of registered)
                    process.removeListener(sig, fn);
                registered.clear();
                const timeout = new Promise((resolve) => {
                    const timer = setTimeout(resolve, timeoutMs);
                    timer.unref?.();
                });
                Promise.race([this.close(), timeout])
                    .catch(() => { })
                    .finally(() => {
                    process.kill(process.pid, signal);
                });
            };
            process.on(signal, handler);
            registered.set(signal, handler);
        }
        return () => {
            for (const [sig, fn] of registered)
                process.removeListener(sig, fn);
            registered.clear();
        };
    }
    /** 获取异步队列状态（未启用异步写入时全为 0） */
    getQueueStatus() {
        return (this.fileManager?.getQueueStatus() ?? {
            size: 0,
            isWriting: false,
            degraded: false,
            dropped: 0,
        });
    }
    // ─── 内部实现 ────────────────────────────────────────────
    shouldLog(level) {
        const priority = this.levelPriority[level];
        // 未知等级（运行时传入脏数据）一律不记录，避免 NaN 比较产生意外行为
        if (priority === undefined)
            return false;
        return priority >= this.levelPriority[this.level];
    }
    hasAnySink() {
        return (this.consoleEnabled || (this.fileEnabled && !!this.fileManager) || this.transports.length > 0);
    }
    emitEvent(type, message, error, data) {
        const handlers = this.eventHandlers.get(type);
        if (!handlers?.length)
            return;
        const event = {
            type,
            message,
            error,
            data,
            timestamp: formatNow('YYYY-MM-DD HH:mm:ss.SSS'),
        };
        for (const h of handlers) {
            try {
                h(event);
            }
            catch (e) {
                console.error('Error in logger event handler:', e);
            }
        }
    }
    createLogEntry(level, ...args) {
        let message;
        let data;
        if (args.length === 0) {
            message = '';
            data = undefined;
        }
        else if (typeof args[0] === 'string') {
            message = args[0];
            data = args.length === 2 ? args[1] : args.length > 2 ? args.slice(1) : undefined;
        }
        else if (args[0] instanceof Error) {
            message = args[0].message || String(args[0]);
            const errPayload = { message: args[0].message, name: args[0].name };
            if (args[0].stack)
                errPayload.stack = args[0].stack;
            data =
                args.length > 1
                    ? { error: errPayload, additionalData: args.slice(1) }
                    : { error: errPayload };
        }
        else {
            message = '';
            data = args.length === 1 ? args[0] : args;
        }
        // 脱敏：在进入任何输出通道之前完成，保证文件 / 控制台 / transport 一致
        const redactPaths = this.formatter.settings.format.redact;
        if (data !== undefined && redactPaths && redactPaths.length > 0) {
            data = redact(data, redactPaths);
        }
        const entry = {
            level,
            message,
            timestamp: formatNow('YYYY-MM-DD HH:mm:ss.SSS'),
            data,
        };
        const context = this.getContext();
        if (context)
            entry.context = context;
        if (this.name)
            entry.name = this.name;
        if (this.formatter.settings.format.includeStack) {
            const { file, line } = this.callerInfoHelper.getCallerInfo(this.log);
            if (file)
                entry.file = file;
            if (line)
                entry.line = line;
        }
        return entry;
    }
    writeToConsole(entry) {
        if (!this.consoleEnabled)
            return;
        const msg = this.formatter.formatConsoleMessage(entry);
        if (entry.level === 'error') {
            console.error(msg);
        }
        else if (entry.level === 'warn') {
            console.warn(msg);
        }
        else {
            console.log(msg);
        }
    }
    writeToFile(entry) {
        if (!this.fileManager || !this.fileEnabled)
            return;
        const msg = this.formatter.formatMessage(entry);
        this.fileManager.write(msg).catch((e) => this.handleWriteError(e, msg, entry));
    }
    writeToTransports(entry) {
        if (this.transports.length === 0)
            return;
        // 懒格式化：transport 不调用就不会产生字符串开销
        let plainCache;
        let consoleCache;
        const format = {
            plain: () => (plainCache ?? (plainCache = this.formatter.formatMessage(entry))),
            console: () => (consoleCache ?? (consoleCache = this.formatter.formatConsoleMessage(entry))),
        };
        for (const transport of this.transports) {
            try {
                const result = transport.write(entry, format);
                if (result && typeof result.catch === 'function') {
                    result.catch((e) => this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_write'));
                }
            }
            catch (e) {
                this.reportError(e instanceof Error ? e : new Error(String(e)), 'transport_write');
            }
        }
    }
    handleWriteError(error, message, entry) {
        const err = error instanceof Error ? error : new Error(String(error));
        this.reportError(err, 'file_write');
        const preview = message.length > 120 ? message.slice(0, 120) + '…' : message;
        this.emitEvent('fileWriteError', `文件写入失败: ${preview}`, err);
        this.emitEvent('error', '内部错误: file_write', err, { context: 'file_write' });
        if (this.errorHandling.fallbackToConsole && !this.errorHandling.silent) {
            console.error('[Logger Fallback]', this.formatter.formatConsoleMessage(entry));
        }
    }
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
const logger = new Logger({
    name: 'app',
    file: { enabled: true, path: './logs', maxSize: 10 * 1024 * 1024, maxFiles: 30 },
    console: { enabled: true, timestamp: true },
});
/**
 * 创建 Logger。相比 `new Logger()`，这个工厂函数便于在测试中注入替身、
 * 也避免调用方误用模块级单例。
 */
function createLogger(options = {}) {
    return new Logger(options);
}

exports.Logger = Logger;
exports.createLogger = createLogger;
exports.logger = logger;
//# sourceMappingURL=index.js.map
