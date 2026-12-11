/**
 * 安全序列化：处理循环引用、BigInt、Error，并支持长度截断。
 * @internal
 */

/**
 * 循环引用检测。
 *
 * 常见写法（用一个 WeakSet 记录见过的所有对象）会把「同一对象被引用两次」
 * 误判成循环引用：`{a: shared, b: shared}` → `b` 变成 "[Circular]"。
 * 这里沿着 JSON.stringify 提供的 `this`（holder）回溯祖先链，
 * 只有真正的环才会命中。
 */
function circularReplacer() {
  const ancestors: unknown[] = []
  return function (this: unknown, _key: string, value: unknown): unknown {
    if (typeof value === 'bigint') return value.toString()
    if (typeof value !== 'object' || value === null) return value

    // 回到当前节点的父节点：弹出所有不是 this 的祖先
    while (ancestors.length > 0 && ancestors[ancestors.length - 1] !== this) {
      ancestors.pop()
    }
    if (ancestors.includes(value)) return '[Circular]'
    ancestors.push(value)
    return value
  }
}

/** 按字符数截断，并标注省略量 */
export function truncate(text: string, max: number): string {
  if (max <= 0 || text.length <= max) return text
  const omitted = text.length - max
  return `${text.slice(0, max)}…(+${omitted} chars)`
}

/**
 * 安全 JSON 序列化。
 * @param obj    任意值
 * @param indent 缩进空格数
 * @param maxLen 最大长度（0 = 不限制）
 */
export function safeStringify(obj: unknown, indent?: number, maxLen = 0): string {
  // 基础类型直接返回，避免无意义的序列化开销
  if (obj === null) return 'null'
  if (typeof obj !== 'object') {
    if (typeof obj === 'bigint') return obj.toString()
    if (typeof obj === 'string') return obj
    return String(obj)
  }

  try {
    const json = JSON.stringify(obj, circularReplacer(), indent)
    return json === undefined ? String(obj) : truncate(json, maxLen)
  } catch {
    try {
      return truncate(String(obj), maxLen)
    } catch {
      return '[Unable to serialize]'
    }
  }
}
