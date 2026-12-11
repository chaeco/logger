#!/usr/bin/env node
/**
 * 文档一致性检查。
 *
 * 这个脚本存在的理由：版本号、Node 版本要求、测试数量这些事实被复制在
 * README、website、CLAUDE.md、docs 里，靠人肉同步必然漂移。与其每次都
 * 「记得改一下」，不如让它变成一次构建失败。
 *
 * 检查项：
 *  1. 各处版本号 == package.json version
 *  2. 各处 Node 版本要求 == engines.node
 *  3. 各处测试数量 == 实际 jest 用例数
 *  4. 已移除的旧 API / 旧默认值不再出现在文档里
 *  5. 文档里的相对链接都真实存在
 *
 * 用法：node scripts/check-docs.mjs [--skip-tests]
 */
import fs from 'fs'
import path from 'path'
import { execFileSync } from 'child_process'

const root = process.cwd()
const failures = []
const warnings = []

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'))
const version = pkg.version
const nodeRange = (pkg.engines?.node ?? '').replace(/^>=?\s*/, '')

const read = (p) => fs.readFileSync(path.join(root, p), 'utf8')
const fail = (msg) => failures.push(msg)

// ─── 1. 版本号 ──────────────────────────────────────────────────────────────

const versionFiles = [
  'README.md',
  'README.zh-CN.md',
  'website/index.html',
  'website/en/index.html',
  'docs/reference.md',
]
for (const file of versionFiles) {
  if (!fs.existsSync(path.join(root, file))) continue
  const text = read(file)
  // 匹配形如 version-1.2.3 / v1.2.3 / 版本：1.2.3
  const found = [...text.matchAll(/\b(?:version-|版本-|v)(\d+\.\d+\.\d+)\b/g)].map((m) => m[1])
  for (const v of found) {
    if (v !== version) fail(`${file}: 版本号 ${v} 与 package.json (${version}) 不一致`)
  }
}

// package-lock 的版本也得跟着走（否则 npm ci 的元数据与包版本对不上）
if (fs.existsSync(path.join(root, 'package-lock.json'))) {
  const lock = JSON.parse(read('package-lock.json'))
  if (lock.version !== version)
    fail(`package-lock.json: 版本 ${lock.version} 与 package.json (${version}) 不一致`)
  if (lock.packages?.['']?.version !== version)
    fail(`package-lock.json: packages[""].version 与 package.json 不一致`)
}

// CHANGELOG 应该有一条当前版本的记录
if (!read('CHANGELOG.md').includes(`## [${version}]`)) {
  fail(`CHANGELOG.md: 缺少当前版本 (${version}) 的条目`)
}

// ─── 2. Node 版本要求 ───────────────────────────────────────────────────────

const nodeClaimFiles = [
  ['README.md', /Node\.js-%3E%3D(\d+)/],
  ['README.zh-CN.md', /Node\.js-%3E%3D(\d+)/],
  ['website/index.html', /Node\.js\s*≥\s*(\d+)/],
  ['website/en/index.html', /Node\.js\s*≥\s*(\d+)/],
  ['docs/reference.md', /Node\.js\s*≥\s*(\d+)/],
  ['CLAUDE.md', /Node\.js\s*only.*?>=?\s*(\d+)/],
]
for (const [file, re] of nodeClaimFiles) {
  if (!fs.existsSync(path.join(root, file))) continue
  const m = read(file).match(re)
  if (!m) {
    warnings.push(`${file}: 没找到 Node 版本声明（检查正则是否需要更新）`)
    continue
  }
  if (m[1] !== nodeRange) {
    fail(`${file}: 声明 Node >= ${m[1]}，但 package.json engines 是 >= ${nodeRange}`)
  }
}

// ─── 3. 测试数量 ───────────────────────────────────────────────────────────

if (process.argv.includes('--skip-tests')) {
  warnings.push('已跳过测试数量检查（--skip-tests）')
} else {
  let total = null
  try {
    const jestBin = path.join(root, 'node_modules', 'jest', 'bin', 'jest.js')
    const out = execFileSync(
      process.execPath,
      [jestBin, '--json', '--silent', '--testPathPattern', 'tests/'],
      {
        cwd: root,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        maxBuffer: 32 * 1024 * 1024,
      }
    )
    total = JSON.parse(out).numTotalTests
  } catch (e) {
    // jest 在 --json 模式下仍会因覆盖率阈值/失败返回非 0；尝试从 stdout 解析
    try {
      total = JSON.parse(e.stdout).numTotalTests
    } catch {
      warnings.push('无法获取测试数量（jest 未返回可解析的 JSON）')
    }
  }

  if (total !== null) {
    const claimFiles = [
      ['README.md', /tests-(\d+)%20passing/],
      ['README.zh-CN.md', /测试-(\d+)%20passing/],
      ['website/index.html', /(\d+)\s*个测试覆盖/],
      ['website/en/index.html', /(\d+)\s*tests/],
      ['CLAUDE.md', /Jest\s*\((\d+)\s*tests\)/],
    ]
    for (const [file, re] of claimFiles) {
      if (!fs.existsSync(path.join(root, file))) continue
      const m = read(file).match(re)
      if (!m) {
        warnings.push(`${file}: 没找到测试数量声明`)
        continue
      }
      if (Number(m[1]) !== total) {
        fail(`${file}: 声明 ${m[1]} 个测试，实际 ${total} 个`)
      }
    }
    // website 事实带
    const site = read('website/index.html')
    const fact = site.match(/data-count="(\d+)">\d+<\/span>\s*<span class="fact__label">测试用例/)
    if (fact && Number(fact[1]) !== total) {
      fail(`website/index.html: 事实带显示 ${fact[1]} 个测试，实际 ${total} 个`)
    }
  }
}

// ─── 3.5 站点多语言一致性 ──────────────────────────────────────────────────

const sites = ['website/index.html', 'website/en/index.html']
const missingSite = sites.filter((f) => !fs.existsSync(path.join(root, f)))
if (missingSite.length > 0) {
  fail(`缺少站点文件: ${missingSite.join(', ')}`)
} else {
  const [zh, en] = sites.map((f) => read(f))

  // 结构必须一致：同样的锚点 id，否则两版会逐渐飘开
  const ids = (html) => [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]).sort()
  const zhIds = ids(zh)
  const enIds = ids(en)
  const onlyZh = zhIds.filter((id) => !enIds.includes(id))
  const onlyEn = enIds.filter((id) => !zhIds.includes(id))
  if (onlyZh.length > 0) fail(`website/en/index.html 缺少锚点: ${onlyZh.join(', ')}`)
  if (onlyEn.length > 0) fail(`website/index.html 缺少锚点: ${onlyEn.join(', ')}`)

  // 语言切换双向可达
  if (!/nav__lang[^>]*href="en\/index\.html"/.test(zh))
    fail('website/index.html: 缺少指向英文站的切换链接')
  if (!/nav__lang[^>]*href="\.\.\/index\.html"/.test(en))
    fail('website/en/index.html: 缺少指回中文站的切换链接')

  // 英文站不应残留中文（切link的中文标签除外）
  const enBody = en.replace(/<script[\s\S]*?<\/script>/g, '')
  // 注意：范围要包含中文标点（　-〿 / 全角 ＀-￯），
  // 只查 一-鿿 会漏掉「。」这种残留
  const strayCjk = [...enBody.matchAll(/[　-〿＀-￯一-鿿]+/g)].map((m) => m[0])
  const allowed = new Set(['中文', '中文版'])
  const stray = [...new Set(strayCjk)].filter((t) => !allowed.has(t))
  if (stray.length > 0) fail(`website/en/index.html: 残留中文 (${stray.slice(0, 5).join(', ')})`)
}

// ─── 4. 不得复活的旧说法 ───────────────────────────────────────────────────

const banned = [
  {
    re: /appendFileSync/g,
    files: [
      'README.md',
      'README.zh-CN.md',
      'docs/performance.md',
      'docs/production.md',
      'CLAUDE.md',
    ],
    why: '已经改用常驻 fd + writeSync，不要再把 appendFileSync 当实现方案',
  },
  {
    re: /Node\.js\s*≥\s*16|Node\.js-%3E%3D16/g,
    files: [
      'README.md',
      'README.zh-CN.md',
      'website/index.html',
      'website/en/index.html',
      'docs/reference.md',
    ],
    why: '最低支持版本是 18',
  },
  {
    re: /\b16 tests\b|\b196 tests\b|\b223\b/g,
    files: ['README.md', 'README.zh-CN.md', 'CLAUDE.md', 'website/index.html'],
    why: '测试数量是旧的',
  },
  {
    re: /默认不丢日志/g,
    files: ['README.md', 'website/index.html', 'docs/examples.md'],
    why: 'block 策略在磁盘故障时会熔断降级，不能宣传成「永不丢」',
  },
]
for (const { re, files, why } of banned) {
  for (const file of files) {
    if (!fs.existsSync(path.join(root, file))) continue
    const lines = read(file).split(String.fromCharCode(10))
    // 「不要/别再/never」这类反面提示不算违规
    const offending = lines.filter(
      (line) => new RegExp(re.source).test(line) && !/不要|别再|禁止|never|Do NOT|❌/i.test(line)
    )
    const hits = offending.length > 0 ? offending[0].match(re) : null
    if (hits) fail(`${file}: 出现已废弃的说法（${hits[0]}）— ${why}`)
  }
}

// ─── 5. 相对链接 ───────────────────────────────────────────────────────────

const linkFiles = [
  'README.md',
  'README.zh-CN.md',
  'CLAUDE.md',
  'AGENTS.md',
  'llms.txt',
  'docs/examples.md',
  'docs/reference.md',
  'docs/performance.md',
  'docs/production.md',
  'docs/migration-1.1.md',
]
for (const file of linkFiles) {
  if (!fs.existsSync(path.join(root, file))) continue
  const text = read(file)
  const baseDir = path.dirname(path.join(root, file))
  for (const m of text.matchAll(/\]\((\.{1,2}\/[^)#\s]+)(?:#[^)]*)?\)/g)) {
    const target = path.resolve(baseDir, m[1])
    if (!fs.existsSync(target)) fail(`${file}: 链接指向不存在的文件 ${m[1]}`)
  }
}

// ─── 6. 公开导出 vs 文档 ────────────────────────────────────────────────

/** 从 src/index.ts 解析运行时导出与类型导出（单一事实来源：源码本身） */
function exportedSymbols() {
  const src = read('src/index.ts')
  const names = new Set()
  for (const m of src.matchAll(/export\s+(?:const|let|function|class)\s+([A-Za-z_$][\w$]*)/g)) {
    names.add(m[1])
  }
  for (const m of src.matchAll(/export\s+(?:type\s+)?\{([^}]*)\}/g)) {
    for (const part of m[1].split(',')) {
      const name = part
        .trim()
        .split(/\s+as\s+/)
        .pop()
        ?.trim()
      if (name && /^[A-Za-z_$][\w$]*$/.test(name)) names.add(name)
    }
  }
  return [...names].sort()
}

const symbols = exportedSymbols()
if (symbols.length === 0) {
  fail('src/index.ts: 解析不到任何导出（check-docs.mjs 的正则需要更新）')
} else {
  for (const file of ['README.md', 'llms.txt']) {
    if (!fs.existsSync(path.join(root, file))) {
      fail(`缺少 ${file}（公开导出必须在其中逐项说明）`)
      continue
    }
    const text = read(file)
    const missing = symbols.filter((name) => !new RegExp(`\\b${name}\\b`).test(text))
    if (missing.length > 0) {
      fail(`${file}: 未提及公开导出 ${missing.join(', ')}（来自 src/index.ts）`)
    }
  }
}

// ─── 7. README 骨架（章节顺序） ───────────────────────────────────────────

const readmeSkeleton = {
  'README.md': [
    '## Install',
    '## Quick start',
    '## API',
    '## Behavior',
    '## Errors',
    '## Compatibility',
    '## Docs',
    '## License',
  ],
  'README.zh-CN.md': [
    '## 安装',
    '## 快速开始',
    '## API',
    '## 行为',
    '## 错误',
    '## 兼容性',
    '## 文档',
    '## 许可证',
  ],
}

for (const [file, sections] of Object.entries(readmeSkeleton)) {
  if (!fs.existsSync(path.join(root, file))) continue
  const text = read(file)
  let previous = -1
  for (const section of sections) {
    const at = text.indexOf(`${section}\n`)
    if (at === -1) {
      fail(`${file}: 缺少章节 ${section}`)
      continue
    }
    if (at < previous) fail(`${file}: 章节 ${section} 的顺序不对`)
    previous = at
  }
}

// ─── 8. LLM 语料（llms.txt / llms-full.txt） ─────────────────────────────

const docsMarkdown = () =>
  fs
    .readdirSync(path.join(root, 'docs'))
    .filter((name) => name.endsWith('.md'))
    .sort()
    .map((name) => `docs/${name}`)

const llmsFile = 'llms.txt'
if (!fs.existsSync(path.join(root, llmsFile))) {
  fail('缺少 llms.txt（面向 AI/LLM 的文档索引）')
} else {
  const text = read(llmsFile)
  const lines = text.replace(/\n$/, '').split('\n')
  if (lines[0] !== '# @chaeco/logger') fail(`${llmsFile}: 首行必须是 \`# @chaeco/logger\``)
  if (!/^> \S/.test(lines[1] ?? '')) {
    fail(`${llmsFile}: 第二行必须是一句话定义（blockquote）`)
  }
  if (lines.length >= 200) {
    fail(`${llmsFile}: ${lines.length} 行，超过 llmstxt.org 约定的 200 行上限`)
  }
  for (const section of ['Quick facts', 'Minimal example', 'Docs', 'API', 'Constraints']) {
    if (!lines.includes(`## ${section}`)) fail(`${llmsFile}: 缺少 \`## ${section}\` 章节`)
  }
  if (!text.includes(version)) fail(`${llmsFile}: 没有当前版本号 ${version}`)
  const nodeClaim = text.match(/Node:\s*`>=\s*(\d+)`/)
  if (!nodeClaim) {
    warnings.push(`${llmsFile}: 没找到 Node 版本声明（检查正则是否需要更新）`)
  } else if (nodeClaim[1] !== nodeRange) {
    fail(`${llmsFile}: 声明 Node >= ${nodeClaim[1]}，但 package.json engines 是 >= ${nodeRange}`)
  }
  if (!text.includes('npm install @chaeco/logger')) {
    fail(`${llmsFile}: 缺少安装命令 npm install @chaeco/logger`)
  }
  const listedDocs = ['README.md', 'README.zh-CN.md', 'CHANGELOG.md', ...docsMarkdown()]
  for (const file of listedDocs) {
    if (!text.includes(`](${file})`)) fail(`${llmsFile}: ## Docs 未列出 ${file}`)
  }
  // llms.txt 用裸相对路径（docs/x.md），上面的相对链接检查只看 ./ 开头，这里单独覆盖
  for (const m of text.matchAll(/\]\(([^)\s]+)\)/g)) {
    const target = m[1]
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) continue
    const clean = target.split('#')[0]
    if (clean && !fs.existsSync(path.resolve(root, clean))) {
      fail(`${llmsFile}: 链接指向不存在的文件 ${target}`)
    }
  }
  const example = text.match(/## Minimal example\n+```[a-z]+\n([\s\S]*?)```/)
  if (!example) {
    fail(`${llmsFile}: ## Minimal example 需要一个带语言标签的代码块`)
  } else if (example[1].replace(/\n$/, '').split('\n').length > 15) {
    fail(`${llmsFile}: ## Minimal example 超过 15 行`)
  }
}

const llmsFullFile = 'llms-full.txt'
if (!fs.existsSync(path.join(root, llmsFullFile))) {
  fail('缺少 llms-full.txt（运行 npm run docs:llms 生成）')
} else {
  try {
    execFileSync(process.execPath, [path.join(root, 'scripts', 'build-llms.mjs'), '--check'], {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    })
  } catch {
    fail('llms-full.txt 已过期：运行 npm run docs:llms 重新生成')
  }
}

// ─── 汇总 ──────────────────────────────────────────────────────────────────

for (const w of warnings) console.log(`⚠ ${w}`)
if (failures.length === 0) {
  console.log(`✓ 文档一致性检查通过（v${version} · Node >= ${nodeRange}）`)
  process.exit(0)
}
console.error('\n文档一致性检查失败：')
for (const f of failures) console.error(`  ✗ ${f}`)
console.error('')
process.exit(1)
