# @chaeco/logger Changelog

All notable changes to this project will be documented in this file.

## [Unreleased]

## [1.1.1] - 2026-12-19

### Fixed

- 已存在的子 logger 现在会跟随拥有者的文件目的地和异步策略。换写入器时先结束旧写入，再开始新写入；新队列立即执行容量和丢弃策略。
- 关闭子 logger 不再释放父子共享的 transport；并发关闭等待同一次资源释放。
- 无效的队列容量（不是正安全整数）回退到 5000，避免容量为 0 时首条记录卡到超时。

- `flush()` 与 `close()` 等待在写批次；显式刷新不再受固定 1000 批上限影响，关闭期间等待入队的写入不会重新进入已停队列。关停重试耗尽后，残留日志只丢弃并计数一次。
- 异步与退出时的同步批量写入按 UTF-8 字节数切分，首行也会检查当前分片的剩余空间。无效的批大小回退到 200。

## [1.1.0] - 2026-12-11

聚焦「生产可用性」：修复一个会导致服务假死的问题、一批性能问题，并补齐脱敏 / 上下文 / 自定义输出。

### Fixed

- **`overflowStrategy: 'block'` 可能饿死事件循环** — 磁盘写不进去且队列已满时，
  `enqueue()` 会无限重试。实测 8 秒内触发 26 万次刷新、定时器完全无法执行，进程假死。
  现在引入指数退避 + 熔断（`failureThreshold`）+ 单条等待上限（`blockTimeout`），
  并在磁盘恢复后自动解除熔断。
- **同步写入性能** — `fs.appendFileSync` 每条日志都 open/write/close，
  改为常驻文件描述符 + `writeSync`。同一基准下同步写入提升一个数量级以上（Linux 约 5–10×，Windows 可到数十倍）。
- **调用栈解析开销** — `includeStack` 现默认 `false`，默认配置整体吞吐约 4–5×。
  捕获路径本身也做了优化（`Error.captureStackTrace` 裁帧 + 收紧 `stackTraceLimit`），
  但显式开启时与旧版基本持平——真正的收益来自「默认不做」。
- **`safeStringify` 误判循环引用** — 同一对象被引用两次时第二处被写成 `"[Circular]"`，
  导致日志丢数据。改为沿 holder 链回溯祖先。
- **批量写入突破 `maxSize`** — `writeBatch` 只在批次前检查一次大小，
  `maxSize: 2000` 实际能产出 67 KB 文件。现在按边界切分。
- **`close()` 语义不一致** — 同步模式关闭后仍继续写、异步模式静默丢弃。
  现在两种模式都会停止写入，并新增 `flush()` 用于「只刷盘不销毁」。
- **`updateConfig({ async })` 被静默忽略** — 现在会重建写入器并生效。
- **`format.json` 只作用于文件** — 控制台现在是同样的 JSON，便于本地复现线上日志。
- **非 TTY 环境输出 ANSI 颜色** — 管道 / CI / 容器中默认关闭，支持 `NO_COLOR` / `FORCE_COLOR`。
- **`formatDate` 只替换第一个令牌** — `'HH:mm | HH:mm'` 第二处会原样保留。
- **`maxFiles` 少算当前文件** — 实际文件数会变成 `maxFiles + 1`。
- **分片索引复用** — 改为一次 `readdir` 取当日最大分片，避免中间分片被清理后复用旧编号。
- **child logger 的事件不上抛** — 父子现在共享事件总线与调用点缓存。
- **`errorHandling.silent` 未全局生效** — 内部所有失败统一走 `onError` / `silent` 策略。

### Added

- **pm2 / cluster 多进程支持** — 检测 `pm_id` / `NODE_APP_INSTANCE` / `NODE_UNIQUE_ID` 后
  自动按进程拆分文件名，各进程只轮转、只裁剪自己的文件；可用 `splitByProcess` 关闭。
  修复前：3 进程共享文件名 + `maxFiles: 4` 时 9000 行只剩 965 行（互相裁剪），
  且分片能涨到 `maxSize` 的 2 倍。
- **`handleProcessSignals()`** — 接管 SIGINT/SIGTERM 先刷盘再退出（pm2 reload 不会执行 `exit` 钩子）。
- **`format.redact`** — 按路径脱敏（`user.pwd`、`*.token`，`*` 匹配任意层级）。
- **`format.maxMessageLength`** — 限制单条日志长度，避免一个巨型对象撑爆文件。
- **`context` / `runWithContext()`** — 基于 AsyncLocalStorage 自动携带 requestId / traceId。
- **`transports`** — 自定义输出目标，transport 拿到原始 entry，格式化懒执行。
- **`levelEnabled()` / `log(level, ...)`** — 支持动态等级与跳过昂贵参数构造。
- **`flush()`** — 只把队列刷盘，不销毁实例。
- **`drop` 事件** — 队列丢日志时触发（按首次 / 每 1000 条节流），配合 `getQueueStatus().dropped` 做监控。
- **进程退出兜底** — 异步模式注册 `exit` 钩子，正常退出时同步刷掉剩余消息（`flushOnExit`）。
- **`getQueueStatus()`** 增加 `degraded` / `dropped`，便于暴露监控指标。
- **`createLogger()`** 工厂函数。
- **ESM 构建** — 新增 `dist/index.mjs` 与 `exports` 映射，同时保留 CJS。

### Changed

- `format.includeStack` 默认值 `true` → **`false`**（性能优先，需要时显式开启）。
- `console.colors` 默认改为「按 TTY 自动判断」。
- `engines.node` 声明为 `>= 18`；补齐 `exports` / `sideEffects`。
- `npm run docs` 输出到 `docs/api`，不再清空手写的 `docs/*.md`。
- 测试 196 → 264，新增序列化、脱敏、熔断、批量切分、transport、上下文等覆盖；Jest 增加覆盖率闸门（90% 语句 / 85% 分支），低于阈值直接失败。

### Tooling / Docs

- **`docs/reference.md`** — 新增「所有默认值与语义的唯一权威表」+ 10 条不变量，其他文档改为链接它。
- **`npm run docs:check`** — 版本号 / Node 版本 / 测试数量 / 废弃说法 / 相对链接一致性校验，接入 CI。
- **`npm run bench`** — 基准脚本入库，性能文档里的数字可复现（含 1.0.5 vs 1.1.0 同基准对比口径）。
- **架构图重绘** — `docs/architecture.mmd` / `layers.mmd` / `log-flow.mmd`（原文件名带空格且内容过期）。
- **英文站点** — `website/en/`，与中文站结构完全对齐（锚点、切换链接、版本/测试数由 `docs:check` 校验）。
- **CI** 增加 `format:check` 与 `docs:check`；`typecheck` 覆盖 examples。

## [1.0.5] - 2026-08-24

### Removed

- **Husky & lint-staged** — removed `husky` and `lint-staged` devDependencies, `.husky/` directory, `prepare`/`precommit` scripts, and `lint-staged` config. Reset `core.hooksPath` git configuration.

### Fixed

- **Windows CI** — `node-writer.test.ts`: skipped permission-dependent tests that rely on POSIX chmod model (not applicable on Windows); fixed `getIndexedFilePath` regex to accept both forward and backslash (`/` and `\`) path separators.

## [1.0.4] - 2026-08-19

### Changed

- **Build system → Rollup** — replaced `tsc` emit with a unified `rollup` bundle (single CJS `dist/index.js` + bundled `dist/index.d.ts`). `moduleResolution` is now `bundler`.

## [v1.0.3] - 2026-08-14

### Fixed

- **`updateConfig` FileManager 关闭失败不再静默** — 重建或禁用文件输出时，旧 `FileManager.close()` 失败（如异步队列仍有残留数据）现在会输出 `console.warn` 提示，而不是静默吞掉可能的数据丢失。

### Changed

- **Install docs** — READMEs (EN/ZH) 改为 `npm install @chaeco/logger`（包已发布到 npm），移除原先的 GitHub 安装指令。
- **package-lock version sync** — lockfile 自引用版本已同步（此前停留在 1.0.0）。

### Added

- **Project website** — `website/` 落地页（统一 Chaeco 深色终端风格），含活终端演示、异步队列 QPS 参考表与安装 CTA。
- **GitHub Pages workflow** — `.github/workflows/pages.yml` 将 `website/` 部署到 GitHub Pages。

## [v1.0.2] - 2026-08-01

### Fixed

- **P1: `updateConfig` 缺少 `await` 导致数据丢失**: `updateConfig` 改为 `async`，`close()` 加上 `await`，确保异步队列刷新完成后再替换 FileManager。
- **P2: `CallerInfoHelper` 过时路径排除**: 将 `/plugins/logger/` 替换为 `@chaeco/logger`，确保库内部帧被正确过滤。
- **P2: `CallerInfoHelper` 缓存淘汰策略**: 从 FIFO 改为真正 LRU，缓存命中时重新插入到末尾，提高高频调用点的缓存命中率。
- **P2: `AsyncQueue.stop()` 并发 `enqueue` 问题**: 添加 `isStopping` 标志，`stop()` 期间拒绝新消息，防止提前终止导致日志丢失。
- **`warn` 级别控制台路由**: 从 `console.log` 改为 `console.warn`，与主流日志库行为一致。
- **Error 对象序列化**: 将 `error.stack` 拆解为 `{message, name, stack}` 结构体，修复 JSON 输出时 Error 被序列化为 `{}` 的问题。
- **`overflowStrategy` 默认值**: 从 `'drop'` 改为 `'block'`，默认不丢日志。

### Removed

- **`overflow` 溢出策略**: 移除与 `block` 完全等效的冗余 `overflow` 策略，简化类型和逻辑。
- **`CallerInfoHelper.simpleHash`**: 移除 13 行自定义哈希函数，直接用堆栈字符串作为缓存键，消除碰撞风险，简化代码。

### Changed

- **`updateConfig` 签名**: 从 `void` 改为 `Promise<void>`（`async`），调用方需 `await`。
- **`AsyncWriteOptions.overflowStrategy` 类型**: 从 `'drop' | 'block' | 'overflow'` 简化为 `'drop' | 'block'`。
- **`tsconfig.json`**: 移除多余的 `DOM` 库类型和 `experimentalDecorators`/`emitDecoratorMetadata`。
- **`jest.config.js`**: 移除 `!src/index.ts` 覆盖排除，使默认 logger 实例纳入覆盖统计。
- 文档和示例中的 `updateConfig` 调用添加 `await`。

### Verification

- Build and test baseline for this release:
  - `npm run build`
  - `npx jest` (196 tests passed)

## [v1.0.1] - 2026-06-09

### Added

- `CLAUDE.md` with architecture notes, build/test commands, and AI-tooling guidance for contributors.

### Changed

- Removed `CLAUDE.md` from npm publish files (it serves contributors in-repo, not consumers).

## [v1.0.0] - 2026-03-24

### Highlights

- First stable major release.
- Async queue defaults tuned for production-ready behavior under medium/high traffic.
- Documentation and examples aligned with default-safe strategy guidance.

### Changed

- Promoted package version to **1.0.0** for the first stable release.
- Updated async queue defaults for better production behavior under medium-to-high concurrency:
  - `queueSize`: `1000` -> `5000`
  - `batchSize`: `100` -> `200`
  - `flushInterval`: `1000` -> `500`

### Breaking Changes

- No API signature breaking changes.
- Behavioral change: when async logging is enabled and custom async options are not provided, buffering/flush behavior now uses the new defaults listed above.

### Upgrade Guide

1. If you rely on old flush cadence/queue limits, pin explicit async options in your logger config to preserve previous behavior.
2. Review overflow policy by workload:
   - Prefer `overflowStrategy: 'block'` for audit/critical logs (no loss).
   - Prefer `overflowStrategy: 'drop'` for throughput-first workloads (bounded latency).
3. In multi-process deployments, keep per-process `filename` (or include PID) to avoid cross-process write contention.

### Verification

- Build and test baseline for this release:
  - `npm run build`
  - `npx jest --coverage` (162 tests passed)

### Docs

- Updated README/README.zh-CN version badges to `1.0.0`.
- Unified async strategy guidance across docs:
  - Default recommendation: `overflowStrategy: 'block'` to avoid log loss.
  - Throughput-first scenarios may use `overflowStrategy: 'drop'`.

## [v0.1.9] - 2026-03-23

### Fixed

- **Child logger shared FileManager**: `logger.child()` now shares the parent's `FileManager` instead of creating an independent writer. This prevents concurrent write conflicts when multiple child loggers target the same file path in the same process.
- **Compression ordering**: `maxFiles` count-based pruning is now deferred until _after_ compression completes, preventing active day-shards from being deleted before they are archived.
- **Existing archive preservation**: When compressing old log shards, any pre-existing `.log.gz` archive is merged with the new shards rather than overwritten. The original archive is restored automatically on compression failure.
- **Empty shard blank lines**: A shared `lastByte` state across source files caused spurious blank lines when empty shards were compressed. Each source file now gets its own `lastByte` reset.
- **Same-day shard sort stability**: `pruneFilesByCount()` previously had an unstable sort for shards sharing the same date, which could delete the current active file. The sort now uses `shardIndex` and `isCurrent` to guarantee the active file is always preserved.

### Added

- `ownsFileManager` flag on `Logger`: child loggers set this to `false` so `child.close()` does not shut down the shared writer.
- Process boundary documentation: README and `docs/production.md` now document multi-process write limitations and recommend per-process `filename` strategies.

### Changed

- Test suite expanded from 82 to **162 tests** across 9 suites.
- ESLint: replaced inline `require()` in test spies with top-level imports; annotated unavoidable `jest.isolateModules` `require()` with `eslint-disable` comments.

## [v0.1.4] - 2026-03-01

### Added

- Added English documentation as primary documentation.
- Performance metrics now tracks `filteredLogs`.
- `droppedLogs` now correctly includes logs dropped by filters.
- Enhanced file cleanup logic using filename dates instead of file modification times to handle compressed logs correctly.

### Changed

- Refactored `cleanupOldFiles` to use more accurate sorting and deletion criteria.
- Updated example files to use the unified `src/index.ts` entry point for better type safety.
- Optimized `safeStringify` performance for primitive data types.

### Fixed

- Fixed an issue where child loggers would not correctly inherit `retryCount` and `retryDelay` settings.
- Fixed a bug in `AsyncQueue` where stopping the queue during an active flush could result in lost logs.
- Fixed a duplicate property bug in `advanced-features-v2.ts` example.

## [v0.1.3] - 2026-02-28

### Added

- Log sampling support (`SamplingOptions`).
- Log rate limiting support (`RateLimitOptions`).
- Custom log filtering support (`FilterOptions`).
- Performance metrics tracking (`PerformanceMetrics`).

### Fixed

- Fixed browser console colors not showing correctly in some environments.
- Corrected file rotation logic when multiple log levels were used.

## [v0.1.2] - 2026-02-25

### Added

- Asynchronous batch writing support for Node.js (`AsyncWriteOptions`).
- Gzip compression for archived log files.
- Level change event notification.

### Changed

- Improved stack trace parsing performance by 40%.

## [v0.1.1] - 2026-02-20

### Added

- Initial stable release.
- Node.js file logging with size-based rotation.
- Browser console logging support.
- TypeScript definitions.
