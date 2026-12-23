# AutoDL 多开窗口与多显卡独立配额联动急停 — 简短设计文档

## 1. 意图与背景 (Intent & Why)
支持在同一浏览器多开标签页/窗口分别盯防不同大区（如四窗各盯一区），同时支持配置**多种目标显卡规则**（例如同时抢 `RTX 4090` 和 `A800`）。每种显卡可独立设置**需要几张卡、单卡上限金额与需抢台数**，并按**显卡型号独立统计完成配额**：当 `RTX 4090` 抢够设定数量时，所有窗口仅停止抢 `RTX 4090`，仍未抢够的 `A800` 继续正常监控，直到当前窗口负责的所有目标显卡全部抢够后才自动停机。

## 2. 目标、非目标与反目标 (Goals, Non-goals & Anti-goals)
- **目标 (Goals)**：
  - **多显卡独立规则列表 (`gpuTargets`)**：面板支持添加 1 条或多条目标显卡规则，每条规则独立配置：`显卡型号`、`同机张数 (1/2/3/4/8卡)`、`需抢台数 (默认 1 台)`、`单卡上限金额`。
  - **按型号独立的全局配额锁 (`quotaLedger` in `localStorage` + `BroadcastChannel`)**：
    - 某窗口抢成 1 台 `2x RTX 4090` 时，全局账本将该型号 `completedOrders + 1` 并实时广播；
    - 其余窗口收到广播后：若该窗口只抢 `RTX 4090`（已无剩余未完成卡型），**立即自动急停**；若该窗口同时还勾选了未满额的 `A800`，则自动跳过已满额的 `RTX 4090`，**继续抢 `A800`**！
  - **单窗口独立选区 + 公共卡池共享**：4 个窗口共享目标显卡规则与实时配额进度（如 `RTX 4090: ✅ 1/1台`、`A800: ⏳ 0/1台`），而每个窗口勾选的“监控大区”独立保存在各自标签页 `sessionStorage` 中互不覆盖。
  - **仅获胜窗口响铃防吵闹**：每次成交仅由下单窗口（及其跳转后的实例页）触发响铃与 Webhook；任意窗口支持单独重置某款显卡配额或一键全部重置。
- **反目标 / 安全红线 (Anti-goals)**：
  - **严禁 `4090` 满额误停 `A800`**：熔断与停机判定严格按单种显卡配额计算，仅当某窗口下**所有启用显卡规则均已满额**时该窗口才停机。
  - **严禁多窗口同卡型超额双扣**：点击“立即创建”前在 `localStorage` 对该具体 `gpuModel` 执行同步原子预占 `tryClaimGpuQuota(gpuModel, targetOrders, orderMeta)`，满额即拒。

## 3. 核心数据结构 (Decided How)
- **单条显卡规则 `GpuTargetRule`**：
  `{ id, enabled: true, gpuModel: 'RTX 4090', requiredGpuCount: 2, targetOrderCount: 1, maxUnitPrice: 50, allow4090D: false }`
- **全局跨窗配额账本 (`localStorage['__AUTODL_SNIPER_QUOTA_LEDGER_V1__']`)**：
  按标准化的 `gpuModelKey`（如 `'RTX 4090'`、`'A800'`）记录 `{ claimedCount, orders: [orderMeta...] }`，配合 `BroadcastChannel('__AUTODL_SNIPER_SYNC__')` 与 `storage` 事件实现跨标签页 0 毫秒同步。
