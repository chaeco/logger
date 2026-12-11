#!/usr/bin/env node
/**
 * 全量验证：发版前跑这一条就够。
 *
 *   npm run verify            # 全部
 *   npm run verify -- --fast  # 跳过 bench / 多进程（只跑代码与文档闸门）
 *
 * 任何一项失败都会以非 0 退出，并打印该项的最后几行输出。
 */
import { execFileSync, execSync, spawnSync } from 'child_process'
import { pathToFileURL } from 'url'
import fs from 'fs'
import os from 'os'
import path from 'path'

const root = process.cwd()
const fast = process.argv.includes('--fast')
const isWin = process.platform === 'win32'

let passed = 0
let failed = 0

function step(name, fn) {
  process.stdout.write(`  ${name} … `)
  try {
    const detail = fn()
    console.log(detail ? `ok (${detail})` : 'ok')
    passed++
  } catch (e) {
    console.log('FAILED')
    const out = (e.stdout ?? e.message ?? '').toString().trim().split('\n')
    for (const line of out.slice(-12)) console.log(`      ${line}`)
    failed++
  }
}

/** 通过 npx 调用本地 bin（跨平台） */
function run(cmd, args, opts = {}) {
  return execFileSync(cmd, args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    ...opts,
  })
}

function npmRun(script, extra = []) {
  // 必须走 shell：Node 18.20+ 起 spawnSync 直接调 npm.cmd 会 EINVAL（Windows）
  const tail = extra.length > 0 ? ` -- ${extra.join(' ')}` : ''
  try {
    return execSync(`npm run ${script}${tail}`, {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch (e) {
    const err = new Error(`npm run ${script} failed`)
    // 有的命令把日志写 stdout、有的写 stderr，取非空的那个避免重复输出
    err.stdout =
      [e.stdout, e.stderr].map((v) => (v ?? '').toString()).find((v) => v.trim()) || e.message
    throw err
  }
}

function nodeOk(code) {
  const r = spawnSync(process.execPath, ['-e', code], { cwd: root, encoding: 'utf8' })
  if (r.status !== 0) {
    const err = new Error('node check failed')
    err.stdout = `${r.stdout ?? ''}\n${r.stderr ?? ''}`
    throw err
  }
}

/** 3 个进程同时写同一目录，验证按进程隔离（不依赖 jest 的环境） */
function multiProcess() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'logger-verify-'))
  const worker = path.join(dir, 'worker.mjs')
  fs.writeFileSync(
    worker,
    `import { Logger } from ${JSON.stringify(pathToFileURL(path.join(root, 'dist', 'index.mjs')).href)}
const log = new Logger({
  file: { path: process.argv[2], filename: 'app', maxSize: 20 * 1024, maxFiles: 20 },
  console: { enabled: false },
  async: { enabled: true, batchSize: 50, flushInterval: 20 },
})
for (let i = 0; i < 500; i++) log.info('worker-' + process.env.pm_id + ' line ' + i)
await log.close()
`
  )

  const output = path.join(dir, 'logs')
  for (const id of ['0', '1', '2']) {
    const r = spawnSync(process.execPath, [worker, output], {
      env: { ...process.env, pm_id: id },
      encoding: 'utf8',
    })
    if (r.status !== 0) {
      const err = new Error(`worker ${id} failed`)
      err.stdout = r.stderr
      throw err
    }
  }

  const files = fs.readdirSync(output)
  let total = 0
  for (const id of ['0', '1', '2']) {
    const mine = files.filter((f) => f.includes(`app-pm${id}-`))
    if (mine.length === 0) throw new Error(`worker ${id} 没有产出文件`)
    const lines = mine.flatMap((f) =>
      fs.readFileSync(path.join(output, f), 'utf8').split('\n').filter(Boolean)
    )
    const foreign = lines.filter((l) => !l.includes(`worker-${id} `))
    if (foreign.length > 0) throw new Error(`worker ${id} 的文件里出现其他进程的行`)
    if (lines.length !== 500) throw new Error(`worker ${id} 丢了行: ${lines.length}/500`)
    total += lines.length
  }
  fs.rmSync(dir, { recursive: true, force: true })
  return `${total} 行 / 3 进程，无串行`
}

console.log('\n全量验证\n')

console.log('构建')
step('build (cjs + esm + d.ts)', () => npmRun('build') && '')
step('cjs 入口可加载', () =>
  nodeOk("const m=require('./dist/index.js'); if(!m.Logger) process.exit(1)")
)
step('esm 入口可加载', () =>
  nodeOk("import('./dist/index.mjs').then(m=>{ if(!m.Logger) process.exit(1) })")
)

console.log('\n质量闸门')
step('tests + coverage 阈值', () => npmRun('test:coverage') && '')
step('typecheck', () => npmRun('typecheck') && '')
step('lint', () => npmRun('lint') && '')
step('format', () => npmRun('format:check') && '')

console.log('\n文档与站点')
step('docs/site 一致性', () => (run(process.execPath, ['scripts/check-docs.mjs']) ? '' : ''))

if (!fast) {
  console.log('\n运行时行为')
  step('多进程隔离（真实 3 进程）', multiProcess)
  step('基准可运行', () => {
    npmRun('bench')
    return 'bench 完成'
  })
}

console.log(`\n结果: ${passed} passed, ${failed} failed\n`)
process.exit(failed === 0 ? 0 : 1)
