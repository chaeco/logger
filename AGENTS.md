# Contribution rules for @chaeco/logger

## API and implementation

- Keep runtime dependencies at zero unless a dependency change is explicitly approved.
- Expose public symbols only through `src/index.ts`. Keep public types in `src/core/types.ts` and internal types next to their owners.
- Apply each default in one place: Logger, FileManager or AsyncQueue. Keep the corresponding JSDoc and reference table in sync.
- Use two spaces, LF, single quotes, no semicolons and a print width of 100. Follow the repository ESLint and Prettier scopes.
- Keep the persistent file descriptor and apply the same byte-based rotation rules to asynchronous writes and synchronous drains. Isolate filenames, retention and pruning by process.
- Keep the async queue bounded. Preserve backoff, the circuit breaker, block timeout and drop accounting. Wait for active writes at shutdown and reject late enqueues.
- Register only owning writers for exit draining, share the process hook, and deregister on close or reconfiguration. Do not treat signal handling as an exit-hook guarantee.
- Preserve JSON formatting across console and file outputs. Limit path redaction to data; never claim it covers messages or context.
- Distinguish writer error callbacks from direct console diagnostics for unsupported child configuration, reconfiguration cleanup and user handler failures.

## Documentation and verification

- Update both READMEs, `llms.txt` and `docs/reference.md` with every export, default or error-context change. Keep section order, examples and tables equivalent across languages.
- Register every new guide under Docs in `llms.txt`. Keep claims factual; publish only reproducible benchmark figures with machine-dependent caveats.
- Never edit `dist/` or `llms-full.txt` by hand. Rebuild the package, verify both CommonJS and ESM entry points, and regenerate the documentation bundle twice to check determinism.
- Test new behavior and regressions in the closest suite. Keep coverage at or above 90% for statements and lines and 85% for branches.
- Pass type checking, lint, formatting, coverage and documentation checks. Review public symbols, defaults, error contexts and translations before reporting completion.
- Run the full verification gate for file-layer changes, including process isolation. Benchmark performance-sensitive changes.
