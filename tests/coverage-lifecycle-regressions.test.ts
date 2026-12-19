import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Logger } from '../src/core/logger'
import { AsyncQueue } from '../src/file/async-queue'
import { FileManager } from '../src/file/file-manager'

function deferred() {
  let resolve!: () => void
  let reject!: (reason: Error) => void
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok
    reject = fail
  })
  return { promise, resolve, reject }
}

it('关闭的 logger 不再初始化文件或刷新 transport', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-closed-'))
  const options = { file: { path: path.join(dir, 'not-created') }, console: { enabled: false } }
  const transport = { write: jest.fn(), flush: jest.fn() }
  const root = new Logger({ ...options, transports: [transport] })
  const child = root.child('child')
  const stillOpen = root.child('still-open')

  try {
    await child.close()
    child.init()
    await child.flush()
    await root.close()
    root.init()
    stillOpen.init()
    await root.flush()
    await stillOpen.flush()
    expect(fs.existsSync(options.file.path)).toBe(false)
    expect(transport.flush).not.toHaveBeenCalled()
  } finally {
    await root.close()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

it('仅改异步参数不会为禁用文件输出的 logger 创建写入器', async () => {
  const init = jest.spyOn(FileManager.prototype, 'init')
  const logger = new Logger({ file: { enabled: false }, console: { enabled: false } })

  try {
    await logger.updateConfig({ async: { enabled: true, queueSize: 4 } })
    logger.init()
    logger.info('not written')
    await logger.flush()
    expect(init).not.toHaveBeenCalled()
  } finally {
    await logger.close()
    init.mockRestore()
  }
})

it('禁用文件输出后立刻关闭仍等待退役的写入器', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-retire-'))
  const held = deferred()
  const original = FileManager.prototype.close
  const retiring = jest
    .spyOn(FileManager.prototype, 'close')
    .mockImplementationOnce(async function (this: FileManager) {
      await held.promise
      await original.call(this)
    })
  const transport = { write: jest.fn(), close: jest.fn() }
  const root = new Logger({
    file: { path: dir },
    console: { enabled: false },
    transports: [transport],
  })
  let disabled: Promise<void> | undefined
  let closed: Promise<void> | undefined

  try {
    disabled = root.updateConfig({ file: { enabled: false } })
    closed = root.close()
    await Promise.resolve()
    expect(retiring).toHaveBeenCalledTimes(1)
    expect(transport.close).not.toHaveBeenCalled()
  } finally {
    held.resolve()
    await Promise.all([disabled, closed, root.close()])
    retiring.mockRestore()
    fs.rmSync(dir, { recursive: true, force: true })
  }
  expect(transport.close).toHaveBeenCalledTimes(1)
})

it('并发 flush 共用同一失败结果，drain 不会立即重写回队批次', async () => {
  const initial = deferred()
  const write = jest
    .fn((_messages: string[]) => Promise.resolve())
    .mockReturnValueOnce(initial.promise)
  const report = jest.fn()
  const queue = new AsyncQueue({ batchSize: 2 }, write, report)
  try {
    await queue.enqueue('first')
    const first = queue.flush()
    const second = queue.flush()
    const drain = queue.drain()
    initial.reject(new Error('temporarily unavailable'))
    expect(await Promise.all([first, second])).toEqual([false, false])
    await drain
    expect(write).toHaveBeenCalledTimes(1)
    expect(queue.size).toBe(1)
    expect(report).toHaveBeenCalledTimes(1)
    await queue.drain()
    expect(write).toHaveBeenNthCalledWith(2, ['first'])
    expect(queue.size).toBe(0)
  } finally {
    initial.resolve()
    await queue.stop()
  }
})

it('drain 自己遇到失败批次时保留顺序，直到下次调用才重试', async () => {
  const write = jest
    .fn((_messages: string[]) => Promise.resolve())
    .mockRejectedValueOnce(new Error('write error'))
  const queue = new AsyncQueue({ batchSize: 3 }, write, jest.fn())
  try {
    await queue.enqueue('first')
    await queue.enqueue('second')
    await queue.drain()
    expect(write).toHaveBeenCalledTimes(1)
    expect(queue.size).toBe(2)
    await queue.drain()
    expect(write).toHaveBeenNthCalledWith(2, ['first', 'second'])
    expect(queue.size).toBe(0)
  } finally {
    await queue.stop()
  }
})

it('文件路径不可用时拒绝初始化，等待前序写入器的批次也报告失败', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-path-'))
  const badParent = path.join(dir, 'file')
  fs.writeFileSync(badParent, 'not a directory')
  const invalid = { path: path.join(badParent, 'logs') }
  const report = jest.fn()
  const noPredecessor = new FileManager(invalid, { enabled: true, batchSize: 1 }, report)
  const blocked = deferred()
  const next = new FileManager(
    invalid,
    { enabled: true, batchSize: 1 },
    report,
    undefined,
    blocked.promise
  )

  try {
    await noPredecessor.write('must not write')
    const pending = next.write('wait then fail')
    blocked.resolve()
    await pending
    expect(report.mock.calls.some(([error]: [Error]) => error instanceof Error)).toBe(true)
    expect(report.mock.calls.some(([, context]) => String(context).includes('flush'))).toBe(true)
    expect(fs.readFileSync(badParent, 'utf8')).toBe('not a directory')
  } finally {
    blocked.resolve()
    await Promise.all([noPredecessor.close(), next.close()])
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
