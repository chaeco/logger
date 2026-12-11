/* eslint-disable @typescript-eslint/no-explicit-any */
import * as fs from 'fs'
import * as path from 'path'
import { Logger } from '../src/core/logger'
import { FileManager } from '../src/file/file-manager'
import { applyProcessSuffix, resolveProcessLabel } from '../src/file/process-id'

const TEST_DIR = './test-logs-mp'

function cleanup() {
  if (fs.existsSync(TEST_DIR)) fs.rmSync(TEST_DIR, { recursive: true, force: true })
}

const ENV_KEYS = ['pm_id', 'NODE_APP_INSTANCE', 'NODE_UNIQUE_ID', 'LOGGER_PROCESS_ID']
let saved: Record<string, string | undefined> = {}

beforeEach(() => {
  cleanup()
  saved = {}
  for (const k of ENV_KEYS) {
    saved[k] = process.env[k]
    delete process.env[k]
  }
})

afterEach(() => {
  cleanup()
  for (const k of ENV_KEYS) {
    if (saved[k] === undefined) delete process.env[k]
    else process.env[k] = saved[k]
  }
})

describe('process-id — 进程识别', () => {
  it('无进程管理环境时返回 undefined', () => {
    expect(resolveProcessLabel()).toBeUndefined()
    expect(applyProcessSuffix('app')).toBe('app')
  })

  it('识别 pm2 的 pm_id', () => {
    process.env.pm_id = '3'
    expect(resolveProcessLabel()).toEqual({ label: 'pm3', source: 'pm2' })
    expect(applyProcessSuffix('app')).toBe('app-pm3')
  })

  it('识别 NODE_APP_INSTANCE', () => {
    process.env.NODE_APP_INSTANCE = '1'
    expect(resolveProcessLabel()).toEqual({ label: 'pm1', source: 'pm2' })
  })

  it('识别 cluster worker', () => {
    process.env.NODE_UNIQUE_ID = '2'
    expect(resolveProcessLabel()).toEqual({ label: 'w2', source: 'cluster' })
  })

  it('支持自定义 LOGGER_PROCESS_ID', () => {
    process.env.LOGGER_PROCESS_ID = 'shard-7'
    expect(resolveProcessLabel()).toEqual({ label: 'shard-7', source: 'env' })
  })

  it('环境变量里的路径分隔符会被清理', () => {
    process.env.LOGGER_PROCESS_ID = '../etc/passwd'
    const name = applyProcessSuffix('app')
    expect(name).not.toContain('/')
    expect(name).not.toContain('\\')
    expect(name).toBe('app-___etc_passwd')
  })

  it('已经带后缀时不重复追加', () => {
    process.env.pm_id = '0'
    expect(applyProcessSuffix('app-pm0')).toBe('app-pm0')
  })

  it('splitByProcess=false 强制不拆分', () => {
    process.env.pm_id = '0'
    expect(applyProcessSuffix('app', false)).toBe('app')
  })

  it('splitByProcess=true 在无环境变量时也拆分（需 LOGGER_PROCESS_ID）', () => {
    expect(applyProcessSuffix('app', true)).toBe('app') // 没有标识就不拆
    process.env.LOGGER_PROCESS_ID = 'x1'
    expect(applyProcessSuffix('app', true)).toBe('app-x1')
  })
})

describe('多进程文件隔离', () => {
  function loggerFor(pmId: string, overrides: Record<string, unknown> = {}) {
    process.env.pm_id = pmId
    return new Logger({
      file: { path: TEST_DIR, filename: 'app', ...overrides },
      console: { enabled: false },
      format: { includeStack: false },
    })
  }

  it('文件名自动带上进程后缀', async () => {
    const log = loggerFor('0')
    log.info('from worker 0')
    await log.close()

    const files = fs.readdirSync(TEST_DIR)
    expect(files.some((f) => f.includes('app-pm0-'))).toBe(true)
  })

  it('两个进程各写各的文件，内容不串', async () => {
    const a = loggerFor('0')
    a.info('worker-0-line')
    await a.close()

    const b = loggerFor('1')
    b.info('worker-1-line')
    await b.close()

    const files = fs.readdirSync(TEST_DIR)
    const fileA = files.find((f) => f.includes('app-pm0-'))!
    const fileB = files.find((f) => f.includes('app-pm1-'))!
    expect(fileA).toBeDefined()
    expect(fileB).toBeDefined()

    const contentA = fs.readFileSync(path.join(TEST_DIR, fileA), 'utf8')
    const contentB = fs.readFileSync(path.join(TEST_DIR, fileB), 'utf8')
    expect(contentA).toContain('worker-0-line')
    expect(contentA).not.toContain('worker-1-line')
    expect(contentB).toContain('worker-1-line')
    expect(contentB).not.toContain('worker-0-line')
  })

  it('一个进程的裁剪不会删掉另一个进程的文件', async () => {
    // 进程 0：写满若干分片
    const a = loggerFor('0', { maxSize: 40, maxFiles: 5 })
    for (let i = 0; i < 6; i++) a.info('a'.repeat(20), { i })
    await a.close()

    const beforeB = fs.readdirSync(TEST_DIR).filter((f) => f.includes('app-pm0-'))
    expect(beforeB.length).toBeGreaterThan(0)

    // 进程 1：同样配置，只写一条，但 maxFiles 很小
    const b = loggerFor('1', { maxSize: 40, maxFiles: 1 })
    b.info('b'.repeat(20))
    await b.close()

    const afterB = fs.readdirSync(TEST_DIR).filter((f) => f.includes('app-pm0-'))
    // 进程 1 的裁剪只能动自己的文件
    expect(afterB.length).toBe(beforeB.length)
  })

  it('进程 1 的压缩不会碰进程 0 的分片', async () => {
    const y = new Date(Date.now() - 24 * 60 * 60 * 1000)
    const ymd = `${y.getFullYear()}-${String(y.getMonth() + 1).padStart(2, '0')}-${String(y.getDate()).padStart(2, '0')}`

    fs.mkdirSync(TEST_DIR, { recursive: true })
    fs.writeFileSync(path.join(TEST_DIR, `app-pm0-${ymd}.log`), 'worker0\n')

    const b = loggerFor('1', { compress: true, maxFiles: 10 })
    b.info('worker1')
    await b.close()

    // 进程 0 的历史分片必须原样保留（进程 1 不该去压缩别人的文件）
    expect(fs.existsSync(path.join(TEST_DIR, `app-pm0-${ymd}.log`))).toBe(true)
    expect(fs.existsSync(path.join(TEST_DIR, `app-pm0-${ymd}.log.gz`))).toBe(false)
  })

  it('splitByProcess=false 时退回共享文件名（旧行为）', async () => {
    process.env.pm_id = '0'
    const log = new Logger({
      file: { path: TEST_DIR, filename: 'shared', splitByProcess: false },
      console: { enabled: false },
      format: { includeStack: false },
    })
    log.info('x')
    await log.close()

    const files = fs.readdirSync(TEST_DIR)
    expect(files.some((f) => f.startsWith('shared-') && !f.includes('pm'))).toBe(true)
  })

  it('isManagedFile 不会误匹配前缀相同的其它文件名', () => {
    const fm = new FileManager({ path: TEST_DIR, filename: 'app', splitByProcess: false })
    const writer = (fm as any).nodeWriter
    expect(writer.isManagedFile('app-2026-12-11.log')).toBe(true)
    expect(writer.isManagedFile('app-2026-12-11.3.log')).toBe(true)
    expect(writer.isManagedFile('app-2026-12-10.log.gz')).toBe(true)
    // 别的进程 / 同前缀不同名
    expect(writer.isManagedFile('app-pm1-2026-12-11.log')).toBe(false)
    expect(writer.isManagedFile('application-2026-12-11.log')).toBe(false)
    expect(writer.isManagedFile('app-2026-12-11.log.tmp')).toBe(false)
    expect(writer.isManagedFile('app-2026-12-11.log.gz.bak')).toBe(false)
  })
})

describe('Logger — 进程信号', () => {
  it('注册后能卸载，且不重复注册', () => {
    const log = new Logger({ file: { enabled: false }, console: { enabled: false } })
    const before = process.listenerCount('SIGTERM')

    const uninstall = log.handleProcessSignals(['SIGTERM'])
    expect(process.listenerCount('SIGTERM')).toBe(before + 1)
    uninstall()
    expect(process.listenerCount('SIGTERM')).toBe(before)

    // 卸载后再卸载不抛错
    expect(() => uninstall()).not.toThrow()
  })
})
