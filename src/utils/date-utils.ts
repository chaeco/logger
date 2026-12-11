/**
 * 原生日期格式化工具，替代 dayjs。
 * 支持格式令牌：YYYY / MM / DD / HH / mm / ss / SSS
 * @internal
 */

/** 数字补零；NaN 保持 'NaN'，避免输出 '0aN' */
function pad(n: number, len = 2): string {
  const s = String(n)
  // NaN / Infinity 不做补零，保持原有可见性
  return /^\d+$/.test(s) ? s.padStart(len, '0') : s
}

const TOKEN_RE = /YYYY|MM|DD|HH|mm|ss|SSS/g

/**
 * 将日期按指定格式输出字符串。
 * 单次扫描替换——所有令牌（包括重复出现的）都会被替换。
 * @param date   - Date 对象、ISO 字符串或时间戳（毫秒）
 * @param format - 格式字符串，支持 YYYY / MM / DD / HH / mm / ss / SSS
 */
export function formatDate(date: Date | string | number, format: string): string {
  const d = date instanceof Date ? date : new Date(date)
  return format.replace(TOKEN_RE, (token) => {
    switch (token) {
      case 'YYYY':
        return String(d.getFullYear())
      case 'MM':
        return pad(d.getMonth() + 1)
      case 'DD':
        return pad(d.getDate())
      case 'HH':
        return pad(d.getHours())
      case 'mm':
        return pad(d.getMinutes())
      case 'ss':
        return pad(d.getSeconds())
      case 'SSS':
        return pad(d.getMilliseconds(), 3)
      default:
        return token
    }
  })
}

/** 以指定格式输出当前时间字符串。 */
export function formatNow(format: string): string {
  return formatDate(new Date(), format)
}

// ─── 日期键缓存 ──────────────────────────────────────────────
// 命中路径（每次写入都要判断是否跨天）不应反复做字符串格式化。

let cachedDayKey = ''
let cachedDayAt = 0
const DAY_CACHE_TTL = 1000

/** 当前本地日期 'YYYY-MM-DD'，最多每秒重算一次。 */
export function todayKey(): string {
  const now = Date.now()
  if (cachedDayKey && now - cachedDayAt < DAY_CACHE_TTL && now >= cachedDayAt) {
    return cachedDayKey
  }
  cachedDayKey = formatDate(now, 'YYYY-MM-DD')
  cachedDayAt = now
  return cachedDayKey
}

/** 测试用：清空日期键缓存。 */
export function resetDayKeyCache(): void {
  cachedDayKey = ''
  cachedDayAt = 0
}
