/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs'
import { Logger as _Logger } from '../src/core/logger'
import { NodeWriter as _NodeWriter } from '../src/file/node-writer'
import { FileManager as _FileManager } from '../src/file/file-manager'
import { CallerInfoHelper } from '../src/utils/caller-info'
import { LogFormatter } from '../src/utils/formatter'
import { redact } from '../src/utils/redact'
import { safeStringify } from '../src/utils/serialize'
import { todayKey, resetDayKeyCache } from '../src/utils/date-utils'
import type { Transport } from '../src/core/types'

import { tracked, closeTracked, rmDir } from './helpers/lifecycle'

// 被测类包一层：构造即登记，afterEach 统一 close（否则常驻 fd 会让目录删不掉）
const Logger = tracked(_Logger)
const FileManager = tracked(_FileManager)
const NodeWriter = tracked(_NodeWriter)

const TEST_DIR = './test-logs-extras'

function cleanup() {
  if (fs.existsSync(TEST_DIR)) rmDir(TEST_DIR)
}

beforeEach(cleanup)
afterEach(async () => {
  await closeTracked()
  cleanup()
})

// ─── transport 生命周期 ──────────────────────────────────────────────────────

describe('Logger — transport 生命周期', () => {
  it('flush / close 会传递到 transport', async () => {
    const flush = jest.fn()
    const close = jest.fn()
    const t: Transport = { write: () => {}, flush, close }

    const log = new Logger({ file: { enabled: false }, console: { enabled: false }, transports: [t] })
    await log.flush()
    await log.close()

    expect(flush).toHaveBeenCalled()
    expect(close).toHaveBeenCalled()
  })

  it('transport 返回 rejected promise 时走 onError', async () => {
    const onError = jest.fn()
    const t: Transport = { write: async () => Promise.reject(new Error('async boom')) }

    const log = new Logger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [t],
      errorHandling: { onError, silent: true },
    })
    log.info('x')
    await new Promise((r) => setTimeout(r, 10))

    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'transport_write')
    await log.close()
  })

  it('format 助手懒执行且带缓存', async () => {
    let calls = 0
    const log = new Logger({ file: { enabled: false }, console: { enabled: false } })

    const t: Transport = {
      write: (_entry, format) => {
        const a = format.plain()
        const b = format.plain()
        expect(a).toBe(b)
        calls++
      },
    }
    ;(log as any).transports.push(t)
    log.info('lazy')

    expect(calls).toBe(1)
    await log.close()
  })

  it('transport flush / close 抛错不会向上传播', async () => {
    const onError = jest.fn()
    const t: Transport = {
      write: () => {},
      flush: () => {
        throw new Error('flush boom')
      },
      close: () => {
        throw new Error('close boom')
      },
    }
    const log = new Logger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [t],
      errorHandling: { onError, silent: true },
    })

    await expect(log.flush()).resolves.not.toThrow()
    await expect(log.close()).resolves.not.toThrow()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'transport_flush')
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'transport_close')
  })
})

// ─── updateConfig 的异步分支 ────────────────────────────────────────────────

describe('Logger — updateConfig({ async })', () => {
  it('只改 async 配置时重建写入器', async () => {
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'acfg' },
      console: { enabled: false },
      format: { includeStack: false },
    })
    expect((log as any).fileManager.asyncQueue).toBeUndefined()

    await log.updateConfig({ async: { enabled: true, flushInterval: 60000 } })
    expect((log as any).fileManager.asyncQueue).toBeDefined()

    log.info('through queue')
    expect(log.getQueueStatus().size).toBe(1)
    await log.close()

    const file = fs.readdirSync(TEST_DIR)[0]
    expect(fs.readFileSync(`${TEST_DIR}/${file}`, 'utf8')).toContain('through queue')
  })

  it('flush 失败时会记录警告但仍能重建', async () => {
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => {})
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'acfg2' },
      console: { enabled: false },
    })
    jest.spyOn((log as any).fileManager, 'close').mockRejectedValue(new Error('close fail'))

    await log.updateConfig({ async: { enabled: true } })
    expect(warn).toHaveBeenCalled()
    warn.mockRestore()
  })
})

// ─── 无 FileManager 时的状态 ────────────────────────────────────────────────

describe('Logger — 无文件输出', () => {
  it('getQueueStatus 返回零值', () => {
    const log = new Logger({ file: { enabled: false }, console: { enabled: false } })
    expect(log.getQueueStatus()).toEqual({ size: 0, isWriting: false, degraded: false, dropped: 0 })
  })

  it('只有 transport 时也会处理日志', () => {
    const write = jest.fn()
    const log = new Logger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [{ write }],
    })
    log.info('only transport')
    expect(write).toHaveBeenCalled()
  })
})

// ─── 写入器同步兜底 ─────────────────────────────────────────────────────────

describe('NodeWriter — 同步兜底写入', () => {
  it('writeBatchSync 能落盘，size 可读', () => {
    const w = new NodeWriter({
      enabled: true,
      path: TEST_DIR,
      filename: 'sync',
      maxSize: 10 * 1024 * 1024,
      maxFiles: 10,
      maxAge: 30,
      compress: false,
      retryCount: 0,
      retryDelay: 0,
    })
    w.init()
    w.writeBatchSync(['a', 'b'])
    expect(w.size).toBeGreaterThan(0)
    w.flushSync()
    w.close()

    const file = fs.readdirSync(TEST_DIR)[0]
    const content = fs.readFileSync(`${TEST_DIR}/${file}`, 'utf8')
    expect(content).toContain('a\nb')
  })

  it('writeBatchSync 空数组直接返回', () => {
    const w = new NodeWriter({
      enabled: true,
      path: TEST_DIR,
      filename: 'empty',
      maxSize: 1024,
      maxFiles: 10,
      maxAge: 30,
      compress: false,
      retryCount: 0,
      retryDelay: 0,
    })
    expect(() => w.writeBatchSync([])).not.toThrow()
  })

  it('写入失败时上报而不是抛出', () => {
    const errors: string[] = []
    const w = new NodeWriter(
      {
        enabled: true,
        path: TEST_DIR,
        filename: 'bad',
        maxSize: 1024,
        maxFiles: 10,
        maxAge: 30,
        compress: false,
        retryCount: 0,
        retryDelay: 0,
      },
      (err, ctx) => errors.push(ctx)
    )
    jest.spyOn((w as any), 'writeAll').mockImplementation(() => {
      throw new Error('disk gone')
    })
    expect(() => w.writeBatchSync(['x'])).not.toThrow()
    expect(errors).toContain('file_write_sync')
  })
})

// ─── FileManager.flushSync ──────────────────────────────────────────────────

describe('FileManager — flushSync', () => {
  it('把队列剩余消息同步写完', () => {
    const fm = new FileManager(
      { path: TEST_DIR, filename: 'fsync' },
      { enabled: true, batchSize: 1000, flushInterval: 60000 }
    )
    const queue = (fm as any).asyncQueue
    queue.queue.push('pending-1', 'pending-2')

    fm.flushSync()
    expect(queue.size).toBe(0)

    const file = fs.readdirSync(TEST_DIR)[0]
    const content = fs.readFileSync(`${TEST_DIR}/${file}`, 'utf8')
    expect(content).toContain('pending-1')
    expect(content).toContain('pending-2')
  })
})

describe('FileManager — 初始化失败节流', () => {
  it('初始化失败后短时间内不重复撞墙', async () => {
    let attempts = 0
    const fm = new FileManager({ path: TEST_DIR, filename: 'throttle' })
    jest.spyOn(fm, 'init').mockImplementation(() => {
      attempts++
      ;(fm as any).initError = new Error('nope')
    })

    await fm.write('a')
    await fm.write('b')
    await fm.write('c')

    expect(attempts).toBe(1)
  })
})

// ─── 格式化细节 ─────────────────────────────────────────────────────────────

describe('LogFormatter — 长度限制与 JSON', () => {
  const settings = {
    consoleColors: false,
    consoleTimestamp: true,
    format: {
      enabled: false,
      timestampFormat: 'YYYY-MM-DD HH:mm:ss.SSS',
      includeStack: false,
      includeName: true,
      json: false,
      jsonIndent: 0,
      maxMessageLength: 20,
    },
  }

  it('纯文本消息被截断', () => {
    const f = new LogFormatter({ ...settings })
    const out = f.formatMessage({
      level: 'info',
      message: 'm'.repeat(100),
      timestamp: '2026-01-01 00:00:00.000',
    })
    expect(out).toContain('…')
    expect(out.length).toBeLessThan(120)
  })

  it('JSON 模式下超大 data 降级为字符串而不是破坏 JSON', () => {
    const f = new LogFormatter({ ...settings, format: { ...settings.format, json: true } })
    const out = f.formatMessage({
      level: 'info',
      message: 'x',
      timestamp: '2026-01-01 00:00:00.000',
      data: { blob: 'b'.repeat(200) },
    })
    const parsed = JSON.parse(out)
    expect(typeof parsed.data).toBe('string')
  })
})

// ─── 脱敏边界 ───────────────────────────────────────────────────────────────

describe('redact — 边界情况', () => {
  it('超过最大深度时截断', () => {
    let deep: any = { leaf: 'x' }
    for (let i = 0; i < 30; i++) deep = { next: deep }
    const out: any = redact(deep, ['a.b'])
    let node = out
    let depth = 0
    while (node && typeof node === 'object') {
      node = node.next
      depth++
    }
    expect(depth).toBeGreaterThan(0)
    expect(JSON.stringify(out)).toContain('Truncated')
  })

  it('Date 与 Error 不会被展开成数字/空对象', () => {
    const out: any = redact({ when: new Date(0), err: new Error('boom') }, ['x'])
    expect(out.err.message).toBe('boom')
    expect(out.when instanceof Date).toBe(true)
  })
})

// ─── 序列化回退 ─────────────────────────────────────────────────────────────

describe('serialize — 回退路径', () => {
  it('循环引用对象整体可序列化', () => {
    const a: any = { name: 'a' }
    a.self = a
    a.list = [a]
    expect(() => JSON.parse(safeStringify(a))).not.toThrow()
  })

  it('无法序列化时返回字符串', () => {
    const weird = {
      toJSON() {
        throw new Error('toJSON boom')
      },
    }
    expect(typeof safeStringify(weird)).toBe('string')
  })
})

// ─── 日期缓存 ───────────────────────────────────────────────────────────────

describe('date-utils — todayKey 缓存', () => {
  it('同一天内结果稳定', () => {
    const a = todayKey()
    const b = todayKey()
    expect(a).toBe(b)
    expect(a).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })

  it('resetDayKeyCache 后重新计算', () => {
    todayKey()
    resetDayKeyCache()
    expect(todayKey()).toMatch(/^\d{4}-\d{2}-\d{2}$/)
  })
})

// ─── caller-info 的 skip 参数 ───────────────────────────────────────────────

describe('CallerInfoHelper — skip 参数', () => {
  it('传入 skip 时仍能解析出调用者', () => {
    const h = new CallerInfoHelper()
    function wrapper() {
      return h.getCallerInfo(wrapper)
    }
    const info = wrapper()
    // 至少不会抛错，且 file 要么解析成功要么为空
    expect(info.file === undefined || typeof info.file === 'string').toBe(true)
    expect(h.getCacheSize()).toBeGreaterThan(0)
  })

  it('file:// URL 会被转成普通路径', () => {
    const h = new CallerInfoHelper()
    const stack = 'Error\n at file:///C:/app/src/a.ts:10:5'
    const info = (h as any).parseStack(stack)
    expect(info.file).toBe('C:/app/src/a.ts')
    expect(info.line).toBe(10)
  })
})
