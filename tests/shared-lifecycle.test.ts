import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'
import { Logger } from '../src/core/logger'
import { AsyncQueue } from '../src/file/async-queue'

const dirs: string[] = []
function tempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-lifecycle-'))
  dirs.push(dir)
  return dir
}
function messages(dir: string): string {
  return fs
    .readdirSync(dir)
    .filter((f) => f.endsWith('.log'))
    .map((f) => fs.readFileSync(path.join(dir, f), 'utf8'))
    .join('')
}
afterEach(() => {
  for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true })
})

it('已有孙级跟随后续切换：切换期间的日志不丢、不串旧目录', async () => {
  const a = tempDir(),
    b = tempDir(),
    c = tempDir()
  const parent = new Logger({
    file: { path: a },
    console: { enabled: false },
    async: { enabled: true, flushInterval: 60000 },
  })
  const child = parent.child('a').child('b')
  try {
    child.info('message-0')
    const first = parent.updateConfig({ file: { path: b } })
    child.info('message-1')
    const second = parent.updateConfig({ file: { path: c } })
    child.info('message-2')
    await Promise.all([first, second, child.flush()])
    expect(messages(a)).toContain('message-0')
    expect(messages(b)).toContain('message-1')
    expect(messages(c)).toContain('message-2')
    expect(messages(a)).not.toMatch(/message-[12]/)
    expect(messages(b)).not.toContain('message-2')
  } finally {
    await parent.close()
  }
})
it('父级未开启文件时创建的子级，随父级启停，同时保留自己的禁用状态', async () => {
  const dir = tempDir()
  const parent = new Logger({ file: { enabled: false }, console: { enabled: false } })
  const kid = parent.child('kid'),
    muted = kid.child('muted')
  try {
    await muted.updateConfig({ file: { enabled: false } })
    await parent.updateConfig({ file: { enabled: true, path: dir } })
    kid.info('received-1')
    muted.info('never-1')
    await parent.updateConfig({ file: { enabled: false } })
    kid.info('never-2')
    await parent.updateConfig({ file: { enabled: true, path: dir } })
    kid.info('received-2')
    await parent.flush()
    expect(messages(dir)).toContain('received-1')
    expect(messages(dir)).toContain('received-2')
    expect(messages(dir)).not.toContain('never-')
  } finally {
    await parent.close()
  }
})
it('子级关闭不关闭共享 transport；根关闭对所有后代生效且并发关闭等待同一释放', async () => {
  let finish!: () => void
  const hold = new Promise<void>((r) => {
    finish = r
  })
  const transport = { write: jest.fn(), close: jest.fn(() => hold) }
  const root = new Logger({
    file: { enabled: false },
    console: { enabled: false },
    transports: [transport],
  })
  const kid = root.child('first'),
    sibling = root.child('second')
  const early = kid.close()
  const earlyCloseCount = transport.close.mock.calls.length
  if (earlyCloseCount) finish()
  await early
  expect(earlyCloseCount).toBe(0)
  root.info('root')
  sibling.info('sibling')
  const first = root.close(),
    second = root.close()
  let done = false
  void second.then(() => {
    done = true
  })
  await Promise.resolve()
  await Promise.resolve()
  try {
    expect(done).toBe(false)
    sibling.info('late')
  } finally {
    finish()
    await Promise.all([first, second])
  }
  expect(transport.close).toHaveBeenCalledTimes(1)
  expect(transport.write).toHaveBeenCalledTimes(2)
})
it('关闭后配置不再创建写入器', async () => {
  const root = new Logger({ file: { enabled: false }, console: { enabled: false } })
  await root.close()
  const dir = tempDir()
  await root.updateConfig({ file: { enabled: true, path: dir } })
  root.child('late').info('no resource resurrection')
  expect(messages(dir)).toBe('')
})
it.each([0, -1, NaN, 1.5, Infinity])(
  '非法队列容量 %s 回退为默认值，首条不丢失',
  async (capacity) => {
    const written: string[] = []
    const queue = new AsyncQueue(
      { queueSize: capacity, batchSize: 10, blockTimeout: 1 },
      async (batch) => {
        written.push(...batch)
      }
    )
    await queue.enqueue('first')
    await queue.stop()
    expect(written).toEqual(['first'])
    expect(queue.droppedCount).toBe(0)
  }
)

it('同一文件切换期间立即关闭也等候前后两代按顺序交付', async () => {
  const dir = tempDir()
  const root = new Logger({
    file: { path: dir },
    console: { enabled: false },
    async: { enabled: true, batchSize: 100, flushInterval: 60000 },
  })
  const child = root.child('child')
  for (let i = 0; i < 5; i++) child.info('record-' + i)
  const rotation = root.updateConfig({ async: { enabled: false } })
  for (let i = 5; i < 10; i++) child.info('record-' + i)
  const close = root.close()
  child.info('record-10')
  await Promise.all([rotation, close, root.close()])
  expect(messages(dir).match(/record-\d+/g)).toEqual(
    Array.from({ length: 10 }, (_, i) => 'record-' + i)
  )
})

it('即使旧写入器未释放，新队列也立即执行 drop 容量限制', async () => {
  const dir = tempDir()
  const root = new Logger({ file: { path: dir }, console: { enabled: false } })
  const child = root.child('child')
  const rotation = root.updateConfig({
    async: { enabled: true, queueSize: 1, batchSize: 10, overflowStrategy: 'drop' },
  })
  try {
    for (let i = 0; i < 3; i++) child.info('queued-' + i)
    expect(child.getQueueStatus()).toMatchObject({ size: 1, dropped: 2 })
  } finally {
    await rotation
    await root.close()
  }
  expect(messages(dir).match(/queued-\d+/g)).toEqual(['queued-0'])
})
