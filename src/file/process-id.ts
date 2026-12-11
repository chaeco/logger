/**
 * 多进程识别。
 *
 * pm2 / cluster 下多个进程会同时写同一个 `path + filename`：它们各自记录自己的
 * 文件大小、各自轮转、各自按数量裁剪——结果是分片互相覆盖、裁剪把别的进程正在
 * 写的文件删掉。正确做法是**每个进程写自己的文件**。
 *
 * 这里通过进程管理器注入的环境变量识别进程身份，不引入额外依赖：
 *  - pm2（cluster 与 fork 模式）：`pm_id`
 *  - pm2 / 其他工具：`NODE_APP_INSTANCE`
 *  - Node 原生 cluster worker：`NODE_UNIQUE_ID`
 * @internal
 */

export interface ProcessLabel {
  /** 环境变量里拿到的进程标识，例如 'pm0' / 'w1' */
  label: string
  /** 来源，便于日志与排障 */
  source: 'pm2' | 'cluster' | 'env'
}

/**
 * 解析当前进程标识。单进程环境下返回 undefined。
 */
export function resolveProcessLabel(): ProcessLabel | undefined {
  const env = process.env

  // pm2：cluster 与 fork 模式都会注入 pm_id
  if (env.pm_id !== undefined && env.pm_id !== '') {
    return { label: `pm${sanitize(env.pm_id)}`, source: 'pm2' }
  }

  // pm2 的 NODE_APP_INSTANCE（部分场景只有它）
  if (env.NODE_APP_INSTANCE !== undefined && env.NODE_APP_INSTANCE !== '') {
    return { label: `pm${sanitize(env.NODE_APP_INSTANCE)}`, source: 'pm2' }
  }

  // Node 原生 cluster worker
  if (env.NODE_UNIQUE_ID !== undefined && env.NODE_UNIQUE_ID !== '') {
    return { label: `w${sanitize(env.NODE_UNIQUE_ID)}`, source: 'cluster' }
  }

  // 显式指定（自定义进程管理器 / 容器序号）
  if (env.LOGGER_PROCESS_ID !== undefined && env.LOGGER_PROCESS_ID !== '') {
    return { label: sanitize(env.LOGGER_PROCESS_ID), source: 'env' }
  }

  return undefined
}

/**
 * 按需给文件名加进程后缀。
 * @param filename 用户配置的文件名前缀
 * @param mode     `true` 强制拆分；`false` 强制不拆；`undefined` 自动检测
 */
export function applyProcessSuffix(filename: string, mode?: boolean): string {
  const resolved =
    mode === undefined ? resolveProcessLabel() : mode ? resolveProcessLabel() : undefined
  if (!resolved) return filename
  // 已经带过后缀就不要重复加
  if (filename.endsWith(`-${resolved.label}`)) return filename
  return `${filename}-${resolved.label}`
}

/** 只保留安全字符，避免环境变量污染文件名 */
function sanitize(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, '_')
}
