/**
 * 字段脱敏工具。
 *
 * 日志里最常见的合规事故是「把用户密码 / 令牌 / 身份证号原样落盘」。
 * 这里提供按路径匹配的脱敏，路径中的 `*` 只匹配一段（包括数组下标）。
 * @internal
 */

export const REDACTED = '[REDACTED]'

const MAX_DEPTH = 20

type PathPattern = string[]

function compilePatterns(paths: string[]): PathPattern[] {
  return paths
    .filter((p) => typeof p === 'string' && p.length > 0)
    .map((p) => p.split('.').filter((s) => s.length > 0))
}

function matches(pattern: PathPattern, path: string[]): boolean {
  if (pattern.length !== path.length) return false
  for (let i = 0; i < pattern.length; i++) {
    const p = pattern[i]
    if (p !== '*' && p !== path[i]) return false
  }
  return true
}

function shouldRedact(patterns: PathPattern[], path: string[]): boolean {
  for (const pattern of patterns) {
    if (matches(pattern, path)) return true
  }
  return false
}

/**
 * 返回脱敏后的深拷贝。不会修改入参。
 * 仅在配置了 redact 路径时调用。
 */
export function redact(value: unknown, paths: string[]): unknown {
  const patterns = compilePatterns(paths)
  if (patterns.length === 0) return value
  return walk(value, patterns, [], new WeakSet<object>(), 0)
}

function walk(
  value: unknown,
  patterns: PathPattern[],
  path: string[],
  ancestors: WeakSet<object>,
  depth: number
): unknown {
  if (value === null || typeof value !== 'object') return value
  if (depth > MAX_DEPTH) return '[Truncated: depth]'

  const obj = value as object
  // 只在「祖先链」上判环，兄弟节点共享引用不会被误判
  if (ancestors.has(obj)) return '[Circular]'
  ancestors.add(obj)

  try {
    if (Array.isArray(value)) {
      const out = new Array(value.length)
      for (let i = 0; i < value.length; i++) {
        const childPath = path.concat(String(i))
        out[i] = shouldRedact(patterns, childPath)
          ? REDACTED
          : walk(value[i], patterns, childPath, ancestors, depth + 1)
      }
      return out
    }

    if (value instanceof Date) return value
    if (value instanceof Error) {
      return { name: value.name, message: value.message, stack: value.stack }
    }

    const out: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>)) {
      const childPath = path.concat(key)
      if (shouldRedact(patterns, childPath)) {
        out[key] = REDACTED
      } else {
        out[key] = walk(
          (value as Record<string, unknown>)[key],
          patterns,
          childPath,
          ancestors,
          depth + 1
        )
      }
    }
    return out
  } finally {
    ancestors.delete(obj)
  }
}
