# AGENTS.md

Operating manual for automated contributors working inside `@chaeco/logger` — a zero-dependency Node.js logging library (level filtering, console + rotated/gzip file output, bounded async batch writes, redaction, AsyncLocalStorage context, transports, pm2/cluster-safe filenames).

## Key paths

| Path | Responsibility |
|---|---|
| `src/index.ts` | Public surface only: `logger` (default instance), `createLogger()`, `Logger`, and the type re-exports. Adding an export here is an API change that the docs gate enforces. |
| `src/core/logger.ts` | `Logger` class: level filtering, `LogEntry` construction (context merge, redaction, optional caller info), sink fan-out (console → file → transports), event bus, `child()`, lifecycle (`flush`/`close`/`handleProcessSignals`), the process `exit` flush hook registry. |
| `src/core/types.ts` | Every public option and payload interface (`LoggerOptions`, `FileOptions`, `ConsoleOptions`, `FormatOptions`, `AsyncWriteOptions`, `ErrorHandlingOptions`, `LogEntry`, `LoggerEvent`, `Transport`, `TransportFormat`) plus the internal `ErrorReporter`. Defaults are documented here and must match the code that applies them. |
| `src/file/file-manager.ts` | Resolves `FileOptions` defaults, applies the process suffix, wires `NodeWriter` + `AsyncQueue`, owns init/retry policy and `write` / `flush` / `close` / `flushSync` / `getQueueStatus`. |
| `src/file/node-writer.ts` | One persistent file descriptor (`fs.openSync` + `writeSync`), day roll, size rotation, atomic gzip archiving (`zlib.createGzip` into `.tmp` then `rename`), `maxAge` / `maxFiles` pruning, managed-filename matching. |
| `src/file/async-queue.ts` | Batch buffer: timer + batch-size flush triggers, overflow strategies, exponential backoff, circuit breaker, drop accounting, `drainSync` for process exit. |
| `src/file/process-id.ts` | pm2 / cluster identity detection (`pm_id`, `NODE_APP_INSTANCE`, `NODE_UNIQUE_ID`, `LOGGER_PROCESS_ID`) and the filename suffix. |
| `src/utils/formatter.ts` | `LogEntry` → string for the file (always timestamped) and the console (color and timestamp switches, JSON mode shared by both). |
| `src/utils/redact.ts` | Path-pattern redaction of the `data` argument; copy-on-redact, depth and cycle guards. |
| `src/utils/serialize.ts` | `safeStringify` (BigInt, real-cycle detection) and `truncate`. |
| `src/utils/caller-info.ts` | Opt-in call-site parsing with an LRU cache and internal-frame filtering. |
| `src/utils/date-utils.ts` | Token-based date formatting and the cached `todayKey()`. |
| `src/utils/color-utils.ts` | ANSI helpers used only by console formatting. |
| `tests/` | Jest suites; coverage gates are 90% statements/lines and 85% branches. |
| `scripts/` | `verify.mjs` (full gate), `check-docs.mjs` (docs consistency), `build-llms.mjs` (generates `llms-full.txt`). |
| `docs/` | Long-form docs; `docs/reference.md` is the canonical defaults table, and the `.mmd` files are Mermaid sources. |
| `dist/` | Build output from `rollup.config.mjs`. Generated, never edited. |
| `bench/` | `npm run bench`; every performance number quoted in the docs comes from it. |

## Commands

| Command | Purpose |
|---|---|
| `npm install` | Install dev dependencies (the package itself has none). |
| `npm run build` | Clean `dist/`, then Rollup → CJS + ESM + `index.d.ts`. |
| `npm test` | Jest suites. |
| `npm run test:coverage` | Jest with the coverage gates (fails below 90% statements/lines, 85% branches). |
| `npm run typecheck` | `tsc --noEmit` over `src`, `tests`, `examples`. |
| `npm run lint` | ESLint over `src`, `tests`, `examples`. |
| `npm run format:check` | Prettier check over `src`, `examples`, `bench`, `scripts` (`docs/` is excluded in `.prettierignore`). |
| `npm run format` | Prettier write for the same globs. |
| `npm run docs:check` | Docs gate: version, Node requirement, test count, retired claims, relative links, export coverage, `llms-full.txt` freshness. |
| `npm run docs:llms` | Regenerate `llms-full.txt` from `llms.txt` + `README.md` + `docs/*.md`. |
| `npm run docs:readme` | Validate `README.md` and `README.zh-CN.md` against the shared five-package README template (`docs:check` runs it too). |
| `npm run docs` | TypeDoc into `docs/api/` (gitignored; not part of the deliverable). |
| `npm run bench` | Local benchmark (~30 s) that produces the quoted numbers. |
| `npm run verify` | Full gate: build → tests+coverage → typecheck → lint → format → docs → multi-process → bench. |
| `npm run verify -- --fast` | Same, minus the multi-process check and bench (what `prepublishOnly` runs). |

## Conventions

1. **Code and types.** `src/core/types.ts` is the single home for public types; internal types stay in their module. Defaults are applied in one place (`Logger` for logger options, `FileManager` for file options, `AsyncQueue` for queue options) and the JSDoc there is the contract.
2. **Docs.** Any change to an export, default, or error context string must update `README.md`, `README.zh-CN.md`, `llms.txt`, `docs/reference.md`, and then `npm run docs:llms`. The English and Chinese READMEs must carry the same sections, tables and code blocks in the same order.
3. **Style.** Prettier: no semicolons, single quotes, 2-space indent, width 100, LF. ESLint governs `src`, `tests`, `examples`; `scripts/*.mjs` is only formatted.
4. **Dependencies.** Runtime dependencies stay at zero. A new `dependencies` entry needs an explicit decision, not a convenience install.
5. **Tests.** New behavior ships with a test in the closest existing suite; a bug fix ships with a regression test. Coverage gates are not negotiable.
6. **Numbers in docs.** Performance claims must be reproducible with `npm run bench`; the docs state that absolute values vary per machine.
7. **No marketing language.** Describe behavior: options in tables, levels of magnitude instead of adjectives.

## Gotchas

1. **`dist/` is generated.** Never hand-edit `dist/index.js`, `dist/index.mjs`, `dist/index.d.ts` or the maps; run `npm run build`. CI has a job that builds and loads both entry points.
2. **Async queue + process exit.** With `async.enabled`, `flushOnExit: true` (default) and a writer owned by the instance, one `process.once('exit')` hook per process synchronously drains every registered `FileManager`. `close()` and `updateConfig` deregister their writer; `child()` loggers set `flushOnExit: false` because they share the parent's writer. Explicit `process.exit()` and uncaught exceptions still emit `exit`, so the queue is flushed there too. `SIGINT`/`SIGTERM`/`SIGKILL` never run `exit` handlers — that is what `handleProcessSignals()` exists for.
3. **pm2 / cluster writes.** Filenames get a `-pm0` / `-w0` / custom suffix when a process identity is detectable, and each process prunes only files matching its own prefix plus the full date pattern. `splitByProcess: false` (or sharing one `filename`) is unsupported: shards reach twice `maxSize` and processes delete each other's files. `maxFiles` is a per-process budget.
4. **`docs:check` fails on export drift.** It reads the export list out of `src/index.ts` and requires every symbol in `README.md` and `llms.txt`. Adding an export means updating both files in the same change.
5. **`llms-full.txt` is a build artifact.** `npm run docs:llms` regenerates it and `docs:check` fails when it is stale. Never hand-edit it; the generator is deterministic (fixed file order, no timestamps).
6. **`NodeWriter` must keep its persistent descriptor.** Going back to per-line `open`/`write`/`close` costs roughly two orders of magnitude on Windows.
7. **The async queue must stay bounded.** Backoff → circuit breaker (`failureThreshold`) → `blockTimeout` is what keeps a failing disk from starving the event loop. Removing any of the three reintroduces the 1.0.x hang.
8. **`format.json` and `console.timestamp` interact.** JSON mode ignores `console.timestamp` (and `timestampFormat`) and applies to both console and file.
9. **Redaction covers `data` only.** `message` and `context` are written verbatim; do not describe redaction as covering the whole entry.
10. **Three failure paths bypass `errorHandling`.** Child `updateConfig({ file })`, `FileManager.close()` failures inside `updateConfig`, and exceptions thrown by user handlers print through `console.warn` / `console.error`.
11. **Register new docs.** A new `docs/*.md` is picked up by `build-llms.mjs` automatically, but `llms.txt` must list it — `docs:check` requires every `docs/*.md` to appear in the `## Docs` section.

## Verification checklist

Run before reporting work as done:

1. `npm run build` — both entry points load (`node -e "require('./dist/index.js')"`, `node -e "import('./dist/index.mjs')"`).
2. `npm test` (or `npm run test:coverage` when coverage-relevant code changed).
3. `npm run typecheck` and `npm run lint` and `npm run format:check`.
4. `npm run docs:llms` twice — the second run must report no change (determinism).
5. `npm run docs:check` — exits 0, prints the version and Node range it validated.
6. Manual review of doc deltas: defaults, exported symbols, error contexts, and both READMEs kept in sync.
7. If behavior changed: `npm run bench` for anything performance-related, and the multi-process check (`npm run verify` without `--fast`) for anything under `src/file/`.
