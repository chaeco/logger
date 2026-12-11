/**
 * 测试资源回收辅助。
 *
 * NodeWriter 会常驻一个文件描述符（性能所需），而 `fs.openSync` 返回的数字 fd
 * **没有 finalizer**：测试里忘了 close，fd 就活到进程结束。在 Windows 上这会
 * 让 `fs.rmSync(dir)` 报 ENOTEMPTY/EBUSY —— 于是测试之间互相污染，且结果依赖 GC
 * 时机（Node 18 稳定挂、22/24 侥幸过）。
 *
 * 这里的做法：让测试文件用子类替换被测类，构造即登记，afterEach 统一关闭。
 * 调用点不需要改。
 * @internal
 */
import * as fs from 'fs'

interface Closable {
  close(): unknown
}

const opened: Closable[] = []

/** 子类工厂：扩展被测类并自动登记实例 */
export function tracked<T extends new (...args: any[]) => Closable>(Base: T): T {
  return class extends (Base as any) {
    constructor(...args: any[]) {
      super(...args)
      opened.push(this as unknown as Closable)
    }
  } as unknown as T
}

/** 关闭所有登记实例（afterEach 调用）。失败不影响其它实例。 */
export async function closeTracked(): Promise<void> {
  const list = opened.splice(0, opened.length)
  for (const instance of list) {
    try {
      await instance.close()
    } catch {
      /* 关闭失败不应让测试失败 */
    }
  }
}

/**
 * 删除测试目录。
 * 带重试：Windows 上偶发 EBUSY（杀毒 / 索引服务短暂占用）。
 */
export function rmDir(dir: string): void {
  if (!fs.existsSync(dir)) return
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}
