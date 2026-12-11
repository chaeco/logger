---
title: 从 1.0.x 升级到 1.1.0
summary: 1.1.0 的 4 个默认值变更与 3 个运维语义变化，含 30 秒检查清单、逐项 before/after、迁移后自检与回滚路径。
tags: [migration, breaking-changes, upgrade]
---

# 从 1.0.x 升级到 1.1.0

1.1.0 有 4 个 breaking change（默认值/行为变了）和 3 个影响运维的语义变化。
大部分项目不需要改代码，但**下面这几项建议逐条确认**。

---

## 30 秒检查清单

| 你依赖的东西 | 会不会受影响 | 要做什么 |
|---|---|---|
| 日志里出现 `(file:line)` | ⚠️ **会消失** | 显式开 `format.includeStack: true` |
| 控制台靠颜色区分级别 | 可能变无色 | 管道/CI 下本就不该有颜色；需要就显式 `colors: true` |
| `format.json: true` + 控制台输出 | ⚠️ **格式变了** | 控制台现在也是 JSON |
| Node 16 | ⚠️ **不再支持** | 升级到 18+ |
| pm2 / cluster 多进程 | ⚠️ **文件名变了** | 见下方「日志采集规则」 |
| `log.close()` 之后还继续打日志 | 行为变了 | 现在关闭后是真停 |

---

## 1. `format.includeStack` 默认改成 `false`

**为什么**：它给每条日志都解析一次调用栈，实测约 5–7× 开销，而多数生产环境并不需要。

```typescript
// 1.0.x：默认就有 file:line
logger.info('hi')
// [2026-12-11 12:00:00.000] INFO   (src/app.ts:42) hi

// 1.1.0：默认没有
// [2026-12-11 12:00:00.000] INFO   hi
```

要恢复：

```typescript
new Logger({ format: { includeStack: true } })
```

> 建议只在排查期开。常开的替代方案是 `child('模块名')` + `runWithContext({ requestId })`。

---

## 2. `console.colors` 默认改为按 TTY 判断

1.0.x 是「永远开着」，于是 `kubectl logs`、CI、日志采集里全是 `\x1b[34m` 转义。

```typescript
// 1.1.0 默认：stdout 是 TTY 才着色，且尊重 NO_COLOR / FORCE_COLOR
// 想强制：colors: true
```

如果你的测试断言了带颜色的输出，需要改成 `colors: false` 或断言去色后的内容。

---

## 3. `format.json` 现在也作用于控制台

1.0.x：文件是 JSON，控制台是纯文本 —— 本地看到的和线上采集到的不是一回事。
1.1.0：两边一致。如果你依赖控制台的人类可读格式，用 `console.enabled: false` 或拆两个实例：

```typescript
const fileLog = new Logger({ format: { json: true }, console: { enabled: false } })
const devLog = new Logger({ file: { enabled: false }, format: { json: false } })
```

---

## 4. Node.js 最低版本 18

`engines.node` 已声明 `>=18`。16 上装会收到 EBADENGINE 警告（不会硬失败，但不再测试）。

---

## 5. 运维相关：pm2 / cluster 的文件名

**这是最容易踩的一条。** 1.1.0 起，检测到 `pm_id` / `NODE_APP_INSTANCE` / `NODE_UNIQUE_ID` 时，
文件名会自动带上进程后缀：

```text
1.0.x:  logs/app-2026-12-11.log          （N 个进程抢同一个文件）
1.1.0:  logs/app-pm0-2026-12-11.log
        logs/app-pm1-2026-12-11.log
```

**为什么必须变**：多个进程共享一个文件名时，各自维护自己的文件大小与 `maxFiles` 预算 ——
实测 3 进程 × 3000 行、`maxFiles: 4` 时，9000 行只剩 **965 行**（互相裁剪掉），
且分片能涨到 `maxSize` 的 2 倍。

**你需要改的**：

- 日志采集规则如果是精确匹配 `app-YYYY-MM-DD.log`，改成 `app-pm*-YYYY-MM-DD.log`（或 `app-*`）。
- `maxFiles` 现在是**按进程**计：3 worker × `maxFiles: 7` = 最多 21 个文件，磁盘预算记得除。
- 历史的无后缀文件不会被新进程接管，会按 `maxAge` 自然过期。
- 确实想保留旧行为（不推荐）：`file: { splitByProcess: false }`。

另外被信号杀死时 `process.on('exit')` 不执行，队列里的日志会丢。pm2 reload 走的是 SIGINT：

```typescript
log.handleProcessSignals(['SIGINT', 'SIGTERM'], 800)
```

---

## 6. `close()` / `flush()` 的语义

| | 1.0.x | 1.1.0 |
|---|---|---|
| 同步模式下 `close()` 后继续写 | **仍然写入** | 停止 |
| 异步模式下 `close()` 后继续写 | 静默丢弃 | 停止（有 `closed` 标记，不再尝试） |
| 只刷盘不销毁 | 不支持 | `await log.flush()` |
| 进程正常退出 | 队列可能丢 | 自动同步刷队列（`flushOnExit`，仅异步模式） |

`close()` 现在还会**等待后台压缩完成**，不会再留下 `.tmp` / `.bak`。

---

## 7. `overflowStrategy: 'block'` 有了上界

1.0.x 的 `block` 在磁盘持续写不进去时会无限重试 —— 实测 8 秒 26 万次、事件循环完全饿死。

1.1.0 增加 `failureThreshold`（默认 10）、`backoffBase`/`backoffMax`、`blockTimeout`（默认 5000ms）。
熔断期间新日志被丢弃并计入 `dropped`，磁盘恢复后自动解除。

**如果你把 `block` 当成「绝对不丢」**：现在要改预期。需要更强的保证请接 `drop` 事件告警：

```typescript
log.on('drop', (e) => alerting.warn(`日志丢弃 ${e.data.dropped} 条`))
```

---

## 迁移后自检

```typescript
// 1. 行号回来了吗？
//    没有 → format.includeStack: true

// 2. 控制台还是人看的格式吗？
//    不是 → console.enabled: false，或拆两个实例

// 3. 文件命名对得上采集规则吗？
ls logs/ | head
// app-pm0-2026-12-11.log ...

// 4. 队列健康吗？
log.getQueueStatus()   // { size, isWriting, degraded, dropped }
```

跑一遍 `npm run verify`（如果这个仓库是你自己的fork）或者依赖方跑一次完整测试。

---

## 回滚

1.1.0 没有移除任何公开 API，回滚只需要把版本钉回 `1.0.5`：

```bash
npm i @chaeco/logger@1.0.5
```

需要注意的是：如果你已经把 `pm2` 环境切到 1.1.0 的多进程文件名，回滚后采集规则也要一并回滚。
