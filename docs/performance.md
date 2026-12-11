---
title: 性能优化指南
summary: 异步写入、includeStack、JSON、控制台输出与轮转参数的实测开销，1.0.5 → 1.1.0 对比，以及内存占用估算（npm run bench 可复现）。
tags: [performance, benchmarks, tuning]
---

# 性能优化指南

> **运行时要求**：仅支持 Node.js，不支持浏览器环境。

---

## 先看结论：三个最贵的开关

| 开关 | 默认值 | 影响 |
|------|--------|------|
| `async.enabled` | `false` | 同步写入 vs 异步入队：**~2×** |
| `format.includeStack` | **`false`** | 开着会付调用栈捕获成本：**约 5–7×** |
| `console.enabled` | `true` | 生产环境关掉，省掉格式化 + 终端 I/O |

实测环境：Windows 11 / Node 24 / NVMe SSD，单进程，每条约 200 B。

> 所有数字都由仓库内 `npm run bench`（`bench/index.mjs`）产生，可自行复现。
> **绝对值随机器波动很大（Windows 上文件 I/O 尤其明显），请只看相对关系。**
> 下文的「1.0.5 → 1.1.0」对比使用同一台机器、同一脚本、同一参数。

---

## 核心性能策略

### 1. 开启异步写入

日志写入是 I/O 密集型操作。同步写入会阻塞事件循环，异步批量写入可将写 I/O 影响降至最低：

```typescript
const log = new Logger({
  async: {
    enabled: true,
    queueSize: 5000,
    batchSize: 200,
    flushInterval: 500,
    overflowStrategy: 'block',
  },
})
```

实测（200,000 条消息，脚本见 `bench/index.mjs`）：

| 模式 | 相对吞吐 | 丢失 |
|------|---------|------|
| 异步入队（batch=200） | 约为同步写入的 **2×** | 0 |
| 同步写入 | 基线 | — |

「零丢失」是可复现的硬指标：发送 200,000 条，落盘 200,000 条，丢失 0。

> 异步队列从来不阻塞调用方：`log.info()` 只是入队。真正的写盘发生在定时器 / 批次触发时。

若你的场景是极端吞吐优先（可接受少量日志丢失）：

```typescript
const log = new Logger({
  async: { enabled: true, queueSize: 10000, batchSize: 500, flushInterval: 100, overflowStrategy: 'drop' },
})
```

**关于 `block`**：它不是"无限等待"。队列满 + 写入持续失败时会有三层保护——
指数退避、连续失败熔断（`failureThreshold`，默认 10 次）、单条消息等待上限（`blockTimeout`，默认 5000 ms）。
触发熔断后新日志直接丢弃并计入 `dropped`，同时定时器低频探测，恢复写入后自动解除。
这样设计是因为旧版本在这里会无限自旋，把事件循环饿死（实测 8 秒 26 万次重试，服务假死）。

### 2. 合理设置日志级别

生产环境无需输出 `debug`：

```typescript
const log = new Logger({ level: 'warn' })
log.setLevel('debug') // 排查时临时提升，无需重启
log.setLevel('warn')
```

配合 `levelEnabled()` 可以进一步省掉参数构造：

```typescript
if (log.levelEnabled('debug')) {
  log.debug('snapshot', buildExpensiveSnapshot()) // 只有真会输出时才构造
}
```

### 3. 关闭控制台输出

生产环境建议关闭，控制台 I/O 在高并发下代价不低：

```typescript
const log = new Logger({ console: { enabled: false } })
```

> 颜色默认只在 stdout 是 TTY 时开启；管道 / CI / 容器里自动关闭，不会往日志里塞 ANSI 转义。

### 4. 保持 `includeStack: false`（默认）

`includeStack` 会为**每条**日志解析一次调用栈。实测（100k 条，仅格式化）：

| 配置 | 相对吞吐（`npm run bench`） |
|------|------|
| 默认（不解析） | 基线 |
| `includeStack: true` | 约 1/5 ~ 1/7 |

两者差 **约 5–7×**（多次测量的区间），而且命中缓存也省不掉——缓存 key 就是调用栈字符串本身。
所以在 1.1.0 里它被改成**默认关闭**：这条路径本身的实现优化（裁帧、收紧
`stackTraceLimit`）只能减少一部分开销，真正的收益来自「默认不做」。

### 5. 使用 JSON 格式

JSON 对采集系统更友好，而且**不会再出现「控制台是文本、文件是 JSON」**的割裂：

```typescript
const log = new Logger({
  format: { json: true, jsonIndent: 0 },
  console: { enabled: false },
})
```

实测 JSON 与纯文本的格式化成本**大致相当**（本机 JSON 略慢约 10%，因为要做
`JSON.stringify`；纯文本是字符串拼接）。也就是说：选 JSON 是为了可采集性，
不是为了让 CPU 更省。JSON 模式同时作用于控制台和文件，两边结构一致。

### 6. 合理配置文件大小与轮转

- `maxSize` 过小 → 轮转频繁，增加 `stat` / 文件创建开销
- `maxSize` 过大 → 单文件 I/O 变慢，崩溃恢复代价大

**推荐**：50–200 MB。批次会在 `maxSize` 边界处切分，不会出现一个大批次把文件撑爆的情况。

---

## 基准数据（参考）

> 下面给的是**相对关系**。绝对值在普通开发机上单次测量波动可达 ±20–50%，
> `bench/index.mjs` 已经改成取多次运行的中位数，但跨机器/跨时段仍会漂移。

| 模式 | 相对关系 |
|------|----------|
| 纯格式化（无 I/O，纯文本） | 基线 |
| 纯格式化（无 I/O，JSON） | 与纯文本**无显著差异**（噪声范围内） |
| 纯格式化 + `includeStack: true` | 慢 **约 5–7×** |
| 同步写文件 | 约 0.2–0.6× 基线（I/O 主导） |
| 异步入队（batch=200） | 约 **2×** 同步写入 |

与 1.0.5 对比（同一台机器、同一脚本、同一参数，旧版取 `git show HEAD:dist/index.js`）：

| 场景 | 1.0.5 → 1.1.0 | 说明 |
|------|----------------|------|
| 同步写文件 | **一个数量级以上**（Windows 实测 20–75×，Linux 约 5–10×） | 每条日志 open/write/close → 常驻 fd |
| 默认配置 | **约 4–5×** | 默认不再解析调用栈 |
| `maxSize: 2000` 实际文件大小 | 67 KB → 1.9 KB | 批次按边界切分，修复合规 |

> 「75×」这类具体数字来自 Windows 本机单次测量，`fs.open/close` 在 Windows 上
> 比 Linux 贵得多；换成 Linux 再测会明显变小。**结论是量级，不是精确倍数。**

同步写入提升主要来自**持久文件句柄**：旧实现每条日志都 `open + write + close`，
Windows 上这一步比真正的写盘贵两个数量级。

---

## 内存开销

- **AsyncQueue**：每条消息约 100–300 B，`queueSize=5000` 约占 1–2 MB
- **CallerInfoHelper 缓存**：最多 1000 条调用点，约 200 KB（缓存键是截断后的短栈）
- **Logger 实例**：约 5–10 KB（不含 FileManager）
- **`redact`**：只在配置了脱敏路径时才做深拷贝，未配置时零开销

---

## 最优生产配置小结

```typescript
const log = new Logger({
  name: 'app',
  level: 'info',
  file: {
    path: './logs',
    filename: 'app',
    maxSize: 100 * 1024 * 1024,
    maxFiles: 14,
    maxAge: 30,
    compress: true,
  },
  async: {
    enabled: true,
    queueSize: 5000,
    batchSize: 500,
    flushInterval: 500,
    overflowStrategy: 'block',
  },
  format: {
    json: true,
    jsonIndent: 0,
    redact: ['req.headers.authorization', '*.pwd', '*.token'],
    maxMessageLength: 8192,
  },
  console: { enabled: false },
  errorHandling: { silent: true, fallbackToConsole: false },
})
```
