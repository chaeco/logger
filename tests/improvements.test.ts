/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs'
import * as path from 'path'
import { Logger } from '../src/core/logger'
import { NodeWriter } from '../src/file/node-writer'
import { AsyncQueue } from '../src/file/async-queue'
import { redact, REDACTED } from '../src/utils/redact'
import { safeStringify, truncate } from '../src/utils/serialize'
import { formatDate } from '../src/utils/date-utils'
import type { Transport, LogEntry } from '../src/core/types'

const TEST_DIR = './test-logs-improvements'

function cleanup() {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true })
}

beforeEach(cleanup)
afterEach(cleanup)

function makeWriter(overrides: Record<string, unknown> = {}) {
  return new NodeWriter({
    enabled: true,
    path: TEST_DIR,
    filename: 'app',
    maxSize: 10 * 1024 * 1024,
    maxFiles: 30,
    maxAge: 30,
    compress: false,
    retryCount: 0,
    retryDelay: 0,
    ...overrides,
  } as any)
}

// ─── 序列化 ──────────────────────────────────────────────────────────────────

describe('serialize — 循环引用判断', () => {
  it('同一对象被引用两次不算循环引用', () => {
    const shared = { id: 1 }
    const out = safeStringify({ a: shared, b: shared })
    expect(JSON.parse(out)).toEqual({ a: { id: 1 }, b: { id: 1 } })
  })

  it('真正的循环引用标记为 [Circular]', () => {
    const obj: any = { name: 'root' }
    obj.self = obj
    const out = JSON.parse(safeStringify(obj))
    expect(out.self).toBe('[Circular]')
  })

  it('支持 BigInt（原生 JSON.stringify 会抛错）', () => {
    expect(safeStringify({ n: 10n })).toContain('"10"')
  })

  it('按最大长度截断', () => {
    const out = truncate('a'.repeat(50), 10)
    expect(out.startsWith('a'.repeat(10))).toBe(true)
    expect(out).toContain('+40')
  })
})

// ─── 脱敏 ────────────────────────────────────────────────────────────────────

describe('redact — 字段脱敏', () => {
  it('按路径脱敏且不修改原对象', () => {
    const input = { user: { pwd: 'secret', name: 'alice' } }
    const out: any = redact(input, ['user.pwd'])
    expect(out.user.pwd).toBe(REDACTED)
    expect(out.user.name).toBe('alice')
    expect(input.user.pwd).toBe('secret')
  })

  it('通配符匹配任意层级', () => {
    const out: any = redact({ a: { token: 'x' }, b: { token: 'y' } }, ['*.token'])
    expect(out.a.token).toBe(REDACTED)
    expect(out.b.token).toBe(REDACTED)
  })

  it('数组下标也算一层', () => {
    const out: any = redact({ users: [{ pwd: 'p1' }, { pwd: 'p2' }] }, ['users.*.pwd'])
    expect(out.users[0].pwd).toBe(REDACTED)
    expect(out.users[1].pwd).toBe(REDACTED)
  })

  it('空路径列表不做任何处理', () => {
    const input = { pwd: 'x' }
    expect(redact(input, [])).toBe(input)
  })
})

// ─── 日期格式化 ──────────────────────────────────────────────────────────────

describe('date-utils — 重复令牌', () => {
  it('同一令牌出现多次都会被替换', () => {
    const d = new Date(2026, 11, 11, 1, 2, 3, 45)
    expect(formatDate(d, 'HH:mm | HH:mm')).toBe('01:02 | 01:02')
  })

  it('SSS 不会被 ss 影响', () => {
    const d = new Date(2026, 11, 11, 1, 2, 3, 45)
    expect(formatDate(d, 'ss.SSS')).toBe('03.045')
  })
})

// ─── 异步队列熔断 ────────────────────────────────────────────────────────────

describe('AsyncQueue — 失败熔断', () => {
  it('持续写失败时不会饿死事件循环，并最终熔断', async () => {
    const onFlush = jest.fn(async () => {
      throw new Error('ENOSPC')
    })
    const q = new AsyncQueue(
      {
        enabled: true,
        queueSize: 1,
        batchSize: 1,
        flushInterval: 60000,
        overflowStrategy: 'block',
        failureThreshold: 3,
        backoffBase: 1,
        backoffMax: 5,
        blockTimeout: 300,
      },
      onFlush,
      () => {}
    )

    let ticks = 0
    const timer = setInterval(() => ticks++, 5)

    // 队列满 + 永远写失败：旧实现会在这里死循环
    await q.enqueue('a')
    await q.enqueue('b')
    await q.enqueue('c')

    clearInterval(timer)
    expect(ticks).toBeGreaterThan(0) // 定时器仍然能跑 = 事件循环没被饿死
    expect(q.isDegraded).toBe(true)
    expect(q.droppedCount).toBeGreaterThan(0)

    await q.stop()
  })

  it('熔断后恢复成功会解除熔断', async () => {
    let fail = true
    const onFlush = jest.fn(async () => {
      if (fail) throw new Error('boom')
    })
    const q = new AsyncQueue(
      {
        enabled: true,
        queueSize: 10,
        batchSize: 10,
        flushInterval: 60000,
        overflowStrategy: 'drop',
        failureThreshold: 2,
        backoffBase: 1,
        backoffMax: 5,
        blockTimeout: 50,
      },
      onFlush,
      () => {}
    )
    await q.enqueue('a')
    await q.flush() // 失败 #1
    await q.flush() // 失败 #2 → 熔断
    expect(q.isDegraded).toBe(true)

    fail = false
    while (q.size > 0) await q.flush()
    expect(q.isDegraded).toBe(false)
    expect(q.size).toBe(0)

    await q.stop()
  })
})

// ─── 文件写入 ────────────────────────────────────────────────────────────────

describe('NodeWriter — 批量写入不超限', () => {
  it('批次会按 maxSize 切分，不再出现 33 倍超限', async () => {
    const w = makeWriter({ filename: 'cap', maxSize: 2000 })
    w.init()
    const messages = Array.from({ length: 500 }, () => 'x'.repeat(100))
    await w.writeBatch(messages)
    w.close()

    const sizes = fs.readdirSync(TEST_DIR).map((f) => fs.statSync(path.join(TEST_DIR, f)).size)
    expect(sizes.length).toBeGreaterThan(1)
    // 允许单条消息越过边界，但不允许整批一股脑写进一个文件
    for (const size of sizes) expect(size).toBeLessThan(2000 + 200)
  })
})

describe('NodeWriter — 持久文件句柄', () => {
  it('写入后保持句柄，轮转 / 关闭时释放', async () => {
    const w = makeWriter({ filename: 'fd', maxSize: 20 })
    w.init()
    await w.write('0123456789')
    expect(typeof (w as any).fd).toBe('number')

    await w.write('0123456789') // 超过 maxSize → 轮转
    expect((w as any).currentFilePath).toContain('.1.log')

    w.close()
    expect((w as any).fd).toBeUndefined()
  })

  it('当前文件算进 maxFiles 名额', async () => {
    fs.mkdirSync(TEST_DIR, { recursive: true })
    for (let i = 1; i <= 10; i++) {
      fs.writeFileSync(path.join(TEST_DIR, `q-2026-01-${String(i).padStart(2, '0')}.log`), 'x\n')
    }
    const w = makeWriter({ filename: 'q', maxFiles: 3 })
    w.init()
    await w.write('new')
    w.close()

    const files = fs.readdirSync(TEST_DIR).filter((f) => f.endsWith('.log'))
    expect(files.length).toBeLessThanOrEqual(3)
  })
})

// ─── Logger 新能力 ───────────────────────────────────────────────────────────

describe('Logger — 默认值', () => {
  it('默认不解析调用栈（性能优先）', () => {
    const log = new Logger({ file: { enabled: false }, console: { enabled: false } })
    expect((log as any).formatter.settings.format.includeStack).toBe(false)
  })

  it('非 TTY 环境默认关闭颜色', () => {
    const log = new Logger({ file: { enabled: false }, console: { enabled: true } })
    expect((log as any).formatter.settings.consoleColors).toBe(Boolean(process.stdout.isTTY))
  })

  it('levelEnabled 可用于跳过昂贵参数构造', () => {
    const log = new Logger({ level: 'warn', file: { enabled: false }, console: { enabled: false } })
    expect(log.levelEnabled('debug')).toBe(false)
    expect(log.levelEnabled('error')).toBe(true)
  })
})

describe('Logger — 脱敏 + 上下文', () => {
  it('落盘内容经过脱敏', async () => {
    const log = new Logger({
      name: 'app',
      file: { path: TEST_DIR, filename: 'redact' },
      console: { enabled: false },
      format: { includeStack: false, redact: ['user.pwd'] },
    })
    log.info('login', { user: { pwd: 'hunter2', name: 'alice' } })
    await log.close()

    const file = fs.readdirSync(TEST_DIR)[0]
    const content = fs.readFileSync(path.join(TEST_DIR, file), 'utf8')
    expect(content).toContain('alice')
    expect(content).not.toContain('hunter2')
    expect(content).toContain(REDACTED)
  })

  it('runWithContext 把上下文带进日志', async () => {
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'ctx' },
      console: { enabled: false },
      format: { includeStack: false, json: true },
    })

    log.runWithContext({ requestId: 'req-1' }, () => {
      log.info('inside')
    })
    log.info('outside')
    await log.close()

    const file = fs.readdirSync(TEST_DIR)[0]
    const lines = fs.readFileSync(path.join(TEST_DIR, file), 'utf8').trim().split('\n')
    expect(JSON.parse(lines[0]).context.requestId).toBe('req-1')
    expect(JSON.parse(lines[1]).context).toBeUndefined()
  })

  it('静态 context 与异步 context 合并', async () => {
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'ctx2' },
      console: { enabled: false },
      format: { includeStack: false, json: true },
      context: { service: 'api' },
    })
    log.runWithContext({ requestId: 'r1' }, () => log.info('x'))
    await log.close()

    const file = fs.readdirSync(TEST_DIR)[0]
    const entry = JSON.parse(fs.readFileSync(path.join(TEST_DIR, file), 'utf8').trim())
    expect(entry.context).toEqual({ service: 'api', requestId: 'r1' })
  })
})

describe('Logger — transport', () => {
  it('transport 能收到原始 entry，且懒格式化', async () => {
    const entries: LogEntry[] = []
    const transport: Transport = { write: (entry) => void entries.push(entry) }

    const log = new Logger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [transport],
      format: { includeStack: false },
    })
    log.warn('hello', { a: 1 })

    expect(entries.length).toBe(1)
    expect(entries[0].level).toBe('warn')
    expect(entries[0].data).toEqual({ a: 1 })
    await log.close()
  })

  it('transport 抛错不会影响其它输出', async () => {
    const onError = jest.fn()
    const bad: Transport = {
      write: () => {
        throw new Error('transport boom')
      },
    }
    const good = jest.fn()
    const log = new Logger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [bad, { write: good }],
      errorHandling: { onError, silent: true },
      format: { includeStack: false },
    })
    log.info('x')

    expect(good).toHaveBeenCalled()
    expect(onError).toHaveBeenCalledWith(expect.any(Error), 'transport_write')
    await log.close()
  })
})

describe('Logger — 关闭语义', () => {
  it('close 之后同步写入也会停止', async () => {
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'closed' },
      console: { enabled: false },
      format: { includeStack: false },
    })
    log.info('before')
    await log.close()
    log.info('after')

    const file = fs.readdirSync(TEST_DIR)[0]
    const content = fs.readFileSync(path.join(TEST_DIR, file), 'utf8')
    expect(content).toContain('before')
    expect(content).not.toContain('after')
  })

  it('重复 close 不抛出', async () => {
    const log = new Logger({ file: { enabled: false }, console: { enabled: false } })
    await log.close()
    await expect(log.close()).resolves.not.toThrow()
  })

  it('flush 会清空异步队列', async () => {
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'flush' },
      console: { enabled: false },
      async: { enabled: true, batchSize: 1000, flushInterval: 60000 },
      format: { includeStack: false },
    })
    log.info('buffered')
    expect(log.getQueueStatus().size).toBe(1)
    await log.flush()
    expect(log.getQueueStatus().size).toBe(0)
    await log.close()
  })
})

describe('Logger — JSON 模式一致性', () => {
  it('JSON 模式下控制台输出也是 JSON', () => {
    const log = new Logger({
      file: { enabled: false },
      console: { enabled: true, colors: true },
      format: { json: true, includeStack: false },
    })
    const spy = jest.spyOn(console, 'log').mockImplementation(() => {})
    log.info('structured', { a: 1 })
    const output = spy.mock.calls[0][0] as string
    spy.mockRestore()

    expect(() => JSON.parse(output)).not.toThrow()
    expect(JSON.parse(output).message).toBe('structured')
  })
})

describe('NodeWriter — 关闭时等待压缩完成', () => {
  it('close 之后压缩已落盘，不留下 .tmp / .bak', async () => {
    const y = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const ymd = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`
    fs.mkdirSync(TEST_DIR, { recursive: true })
    fs.writeFileSync(path.join(TEST_DIR, `cz-${ymd}.log`), 'old\n')

    const w = makeWriter({ filename: 'cz', compress: true, maxFiles: 10 })
    w.init()
    await w.write('today')
    await w.closeAsync()

    const files = fs.readdirSync(TEST_DIR)
    expect(files.some((f) => f.endsWith(`${ymd}.log.gz`))).toBe(true)
    expect(files.some((f) => f.endsWith('.tmp') || f.endsWith('.bak'))).toBe(false)
  })
})

describe('Logger — drop 事件', () => {
  it('队列丢弃日志时触发 drop 事件', async () => {
    const dropped: any[] = []
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'drop' },
      console: { enabled: false },
      async: { enabled: true, queueSize: 1, batchSize: 1, overflowStrategy: 'drop', flushInterval: 60000 },
      format: { includeStack: false },
    })
    log.on('drop', (e) => dropped.push(e.data))

    // 让写入一直失败，队列被占满后新消息会走 drop 分支
    const nw = (log as any).fileManager.nodeWriter
    jest.spyOn(nw, 'writeBatch').mockRejectedValue(new Error('disk full'))

    for (let i = 0; i < 5; i++) await (log as any).fileManager.write('m' + i)

    expect(dropped.length).toBeGreaterThan(0)
    expect(dropped[0].dropped).toBeGreaterThanOrEqual(1)
    expect(log.getQueueStatus().dropped).toBeGreaterThan(0)

    await log.close()
  })
})
