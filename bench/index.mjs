/**
 * @chaeco/logger 基准脚本
 *
 * 用法：npm run build && npm run bench
 *
 * 目的：让 docs/performance.md 里的数字可以被任何人复现，
 * 而不是靠某一次「在我机器上」的口头结论。
 *
 * 注意：绝对值随机器变化，看相对关系（开启/关闭某个特性）。
 */
import { createLogger } from '../dist/index.mjs'
import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'chaeco-bench-'))
let sinkBytes = 0

/** 只做格式化、不落盘的 transport，用来测量纯管道成本 */
const countingTransport = {
  write: (_entry, format) => {
    sinkBytes += format.plain().length
  },
}

/**
 * 多次运行取中位数。
 * 单次 os 测量在这类微基准上波动可达 ±50%（GC、CPU 调频、杀毒软件），
 * 只报一次结果等于把噪声当结论。
 */
function bench(label, fn, n, runs = 3) {
  const samples = []
  for (let r = 0; r < runs; r++) {
    // 预热，避免 JIT 首次编译干扰
    fn(Math.min(2000, n))
    sinkBytes = 0
    const t0 = process.hrtime.bigint()
    fn(n)
    const ms = Number(process.hrtime.bigint() - t0) / 1e6
    samples.push(n / (ms / 1000))
  }
  samples.sort((a, b) => a - b)
  const median = samples[Math.floor(samples.length / 2)]
  const spread = ((samples[samples.length - 1] / samples[0] - 1) * 100).toFixed(0)
  console.log(`${label.padEnd(44)} ${median.toFixed(0).padStart(9)} ops/s  (波动 ${spread}%)`)
  return median
}

const results = {}
const N = 100_000

console.log(`\nNode ${process.version} · ${process.platform} · 每条约 200 B\n`)

// ─── 纯管道（格式化，无 I/O）──────────────────────────────────────────────

results.pipeline = bench(
  '纯文本格式化（includeStack=false）',
  (n) => {
    const log = createLogger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [countingTransport],
    })
    for (let i = 0; i < n; i++) log.info('hello world', { a: 1 })
  },
  N
)

results.pipelineCaller = bench(
  '纯文本 + includeStack=true',
  (n) => {
    const log = createLogger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [countingTransport],
      format: { includeStack: true },
    })
    for (let i = 0; i < n; i++) log.info('hello world', { a: 1 })
  },
  N
)

results.pipelineJson = bench(
  'JSON 格式化（includeStack=false）',
  (n) => {
    const log = createLogger({
      file: { enabled: false },
      console: { enabled: false },
      transports: [countingTransport],
      format: { json: true },
    })
    for (let i = 0; i < n; i++) log.info('hello world', { a: 1 })
  },
  N
)

// ─── 文件写入 ──────────────────────────────────────────────────────────────

results.sync = bench(
  '同步写文件',
  (n) => {
    const log = createLogger({
      file: { path: path.join(ROOT, 'sync'), maxSize: 1e9 },
      console: { enabled: false },
    })
    for (let i = 0; i < n; i++) log.info('hello world', { a: 1 })
  },
  Math.min(N, 20_000),
  1
)

results.async = bench(
  '异步入队（batch=200，flush=500ms）',
  (n) => {
    const log = createLogger({
      file: { path: path.join(ROOT, 'async'), maxSize: 1e9 },
      console: { enabled: false },
      async: { enabled: true, batchSize: 200, flushInterval: 500 },
    })
    for (let i = 0; i < n; i++) log.info('hello world', { a: 1 })
    return log.close()
  },
  N,
  2
)

// ─── 行为验证（不是性能，但同样应该可复现）──────────────────────────────────

// 1. maxSize 是否被批次突破
{
  const dir = path.join(ROOT, 'rotation')
  const log = createLogger({
    file: { path: dir, maxSize: 2000, maxFiles: 1000 },
    console: { enabled: false },
    async: { enabled: true, batchSize: 500, flushInterval: 30 },
  })
  for (let i = 0; i < 2000; i++) log.info('x'.repeat(100))
  await log.close()
  const sizes = fs.readdirSync(dir).map((f) => fs.statSync(path.join(dir, f)).size)
  console.log(`\n轮转边界: maxSize=2000 → 文件数 ${sizes.length}，最大文件 ${Math.max(...sizes)} B`)
}

// 2. 磁盘永久失败时是否还会自旋
{
  const log = createLogger({
    file: { path: path.join(ROOT, 'broken') },
    console: { enabled: false },
    async: {
      enabled: true,
      queueSize: 1,
      batchSize: 1,
      flushInterval: 1e6,
      overflowStrategy: 'block',
      failureThreshold: 3,
      backoffBase: 1,
      backoffMax: 10,
      blockTimeout: 200,
    },
    errorHandling: { silent: true },
  })
  const writer = log.fileManager.nodeWriter
  writer.appendToFileWithRetry = async () => {
    throw new Error('ENOSPC')
  }
  writer.checkDateRotation = () => {}

  const started = Date.now()
  for (let i = 0; i < 10; i++) await log.fileManager.write('m' + i)
  const elapsed = Date.now() - started
  const status = log.getQueueStatus()

  console.log(
    `失败熔断: 10 次写入耗时 ${elapsed} ms，熔断=${status.degraded}，丢弃=${status.dropped}（旧版本会永久卡死）`
  )
}

// 3. 200k 条消息零丢失
{
  const dir = path.join(ROOT, 'lossless')
  const log = createLogger({
    file: { path: dir, maxSize: 50 * 1024 * 1024, maxFiles: 1000 },
    console: { enabled: false },
    async: {
      enabled: true,
      queueSize: 5000,
      batchSize: 200,
      flushInterval: 100,
      overflowStrategy: 'block',
    },
  })
  const total = 200_000
  const started = Date.now()
  for (let i = 0; i < total; i++) log.info('line ' + i)
  const enqueueMs = Date.now() - started
  await log.close()
  const written = fs
    .readdirSync(dir)
    .reduce((sum, f) => sum + fs.readFileSync(path.join(dir, f), 'utf8').split('\n').length - 1, 0)

  console.log(
    `零丢失验证: 发送 ${total} 条，落盘 ${written} 条，丢失 ${total - written} 条，耗时 ${enqueueMs} ms\n`
  )
}

console.log('相对关系：')
console.log(`  includeStack 开关开销 ≈ ${(results.pipeline / results.pipelineCaller).toFixed(1)}×`)
console.log(`  JSON vs 纯文本       ≈ ${(results.pipelineJson / results.pipeline).toFixed(2)}×`)
console.log(`  同步 vs 异步入队      ≈ ${(results.async / results.sync).toFixed(1)}×\n`)

fs.rmSync(ROOT, { recursive: true, force: true })
