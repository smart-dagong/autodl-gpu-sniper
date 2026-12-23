# AutoDL 多开窗口与多显卡独立配额联动急停 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 支持同一浏览器多开标签页/窗口分别盯防不同大区，并支持同时配置多种目标显卡规则（每种卡独立设置同机张数、需抢台数与单卡价格上限），实现“某卡抢够仅停抢该卡、未够的卡继续抢、某窗口全部目标卡抢够后跨窗毫秒级自动急停”。

**Architecture:** 新增跨标签页配额协调器 `createMultiTabQuotaCoordinator`（基于共享 `localStorage` 原子读写 + `BroadcastChannel` / `storage` 双实时事件总线），按标准化显卡型号键独立维护 `{ claimedCount, orders }`。引擎升级为扫描所有尚未满额的 `gpuTargets` 规则；HUD 升级为多显卡规则卡片列表，并将 `targetRegions` 存入标签页级 `sessionStorage` 实现“四窗各自独立盯一区、共享多卡目标池与实时配额”。

**Tech Stack:** Vanilla JavaScript (ES2020+), `localStorage` + `sessionStorage` + `BroadcastChannel` API, Tampermonkey UserScript, Chromium 浏览器自动化测试套件。

**Spec:** `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\docs\superpowers\specs\2026-12-23-multi-tab-sync-stop-design.md`

## Global Constraints

- 向下兼容：单卡配置（仅传 `gpuModel` / `requiredGpuCount` / `maxUnitPrice`）自动映射为单条 `gpuTargets` 规则，既有 31 项浏览器测试保持 100% 通过。
- 单条显卡规则结构：`{ id, enabled, gpuModel, requiredGpuCount, targetOrderCount, maxUnitPrice, priceCapByBilling, allow4090D }`，默认第 1 条规则为 `RTX 4090 | 同机 2 卡 | 需抢 1 台 | 包日上限 50 元`。
- 按卡型独立熔断：`RTX 4090` 达到 `targetOrderCount` 时，仅停止匹配 `RTX 4090`，任何仍未满额的其他规则（如 `A800`）必须继续轮询抢卡；仅当窗口内所有启用规则均满额时，该窗口自动急停。
- 单窗口独立选区：每个标签页勾选的 `targetRegions` 优先读写该标签页 `sessionStorage['__AUTODL_SNIPER_TAB_REGIONS_V1__']`，避免多开 4 个标签页分别选 4 个区时互相覆盖。
- 仅获胜窗口报警：跨窗口广播触发陪跑窗口急停时，陪跑窗口仅停机并更新 UI 状态，不重复响铃、不重复发送 Webhook。

## Review Focus

1. **两个窗口同一瞬间刷到同款卡并发超额买单**：`tryClaimQuota` 必须在点击 `createBtn` 前对共享 `localStorage` 同步执行读-判-写，超额立即返回 `{ ok: false }` 阻断第 2 个窗口点击创建。
2. **自定义或大小写不一致的同款显卡配额分裂（如 `'rtx 4090'` vs `'RTX  4090'`）**：配额账本 key 必须统一做空白折叠与大写归一化 `normalizeGpuQuotaKey(model)`。
3. **多卡规则下切换计费方式时各规则价格上限丢失混淆**：每条规则各自维护 `priceCapByBilling`，切换顶部计费方式时每条规则同步切换到自己在该周期下的记忆上限。
4. **多卡同时监控时页面“GPU类型”只勾了第 1 种卡导致第 2 种卡被页面过滤掉**：当剩余未满额规则 `>= 2` 种时，若筛选器为复选框则勾选全部未满额目标卡（取消已满额卡），若为单选框则切回 `全部`。
5. **获胜窗口因余额不足或库存秒光下单失败后把其他窗口永久误停**：`ORDER_ERROR` 回滚配额并广播 `QUOTA_ROLLBACK`；`INSUFFICIENT_BALANCE` 回滚配额并广播暂停所有窗口提示充值。

---

### Task 1: 跨标签页配额协调器与多显卡独立规则引擎

**Files:**
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\autodl-4090-sniper.user.js`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\tests\test-runner.html`

**Interfaces:**
- Produces (挂载于 `window.__AUTODL_SNIPER__`)：
  - `normalizeGpuQuotaKey(gpuModel: string) -> string`
  - `normalizeGpuTargets(config: object) -> Array<GpuTargetRule>`
  - `createMultiTabQuotaCoordinator(options?: { storage?: Storage, bus?: object, tabId?: string }) -> { tabId, getClaimedCount, isRuleSatisfied, getRemainingRules, tryClaimQuota, rollbackClaim, broadcastInsufficientBalance, resetModelQuota, resetAll, getLedger, acknowledgeOrders, subscribe, destroy }`
  - `createSniperEngine`: 支持 `config.gpuTargets` 多规则评估（按命中规则各自的 `requiredGpuCount` 与 `maxUnitPrice` 锁单），订阅 `quotaCoordinator` 实时广播：当 `getRemainingRules().length === 0` 时毫秒级自动 `stop()`！

- [ ] **Step 1: 在 `tests/test-runner.html` 中新增多窗口协同急停与多卡独立配额失败测试**

新增测试用例：
- `test_multi_tab_same_gpu_one_finishes_others_auto_stop_without_double_alarm`: 模拟 4 个标签页引擎（共享同一个 `sharedLocalStorage` 与 `sharedBus`）分别盯 `西北B区`、`北京B区`、`重庆A区`、`内蒙B区` 抢 `RTX 4090 (同机2卡, 需1台)`，全部处于 `running = true`；当第 3 个标签页（`重庆A区`）刷出双卡并下单成功时，断言其余 3 个标签页在收到广播后**立即自动变为 `running === false`**，且只有标签页 3 触发了 1 次 `onSuccess`。
- `test_multi_gpu_4090_satisfied_does_not_stop_A800_and_uses_per_card_count_and_price`: 配置两条规则：`[{ gpuModel: 'RTX 4090', requiredGpuCount: 2, targetOrderCount: 1, maxUnitPrice: 50 }, { gpuModel: 'A800', requiredGpuCount: 4, targetOrderCount: 1, maxUnitPrice: 120 }]`，开两个窗口（窗口 1 盯 `重庆A区`，窗口 2 盯 `西北企业区`）：
  1. 窗口 1 抢到 1 台 `2x RTX 4090 (￥48/日)` -> 断言 `RTX 4090` 配额变为 `1/1` 已满，但**窗口 1 和窗口 2 均保持继续运行（未停机！）**，因为 `A800` 仍为 `0/1`；
  2. 随后 `重庆A区` 又放出第 2 台 `2x RTX 4090` -> 窗口 1 必须跳过不再买第 2 台 `4090`；
  3. 窗口 2 在 `西北企业区` 刷出 `A800 (空闲 4/8, ￥110/日)` -> 窗口 2 自动按 `A800` 规则将 GPU 数量选为 **`4` 卡**（总上限 `480` 元）下单成功 -> 此时两条规则全部满额，**窗口 1 与窗口 2 同步全部自动急停**！

- [ ] **Step 2: 运行 `python tests/run_tests.py` 验证新增测试失败 (RED)**

Expected: 2 个新增测试 `FAIL`。

- [ ] **Step 3: 实现 `createMultiTabQuotaCoordinator`、`normalizeGpuTargets` 与多规则引擎协同逻辑**

- [ ] **Step 4: 运行 `python tests/run_tests.py` 验证全部测试通过 (GREEN)**

Expected: `33/33 PASS`。

---

### Task 2: 多显卡规则列表 UI、单窗口独立选区隔离与 GitHub 推送

**Files:**
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\autodl-4090-sniper.user.js`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\tests\test-runner.html`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\README.md`

**Interfaces:**
- Consumes: `createMultiTabQuotaCoordinator`, `normalizeGpuTargets`, `createSniperEngine`
- Produces:
  - 升级版 `mountHudPanel`：
    - 支持 `[data-action="add-gpu-rule"]` 动态添加多条目标显卡卡片（每张卡片独立选择显卡型号、同机张数 `1/2/3/4/8卡`、需抢台数 `targetOrderCount`、单卡上限，并实时显示 `已抢/目标台数` 进度与单卡重置按钮）；
    - 每个标签页将 `targetRegions` 独立持久化在各自的 `tabSessionStorage`（`__AUTODL_SNIPER_TAB_REGIONS_V1__`）中，多开 4 个窗口各自勾选 1 个大区互不覆盖；
    - 监听跨窗口配额广播实时刷新每条显卡规则的 `✅ 已完成 / ⏳ 进度` 与急停状态徽章。

- [ ] **Step 1: 在 `tests/test-runner.html` 中新增多窗口独立选区隔离与多显卡 UI 规则测试**

新增测试用例：
- `test_hud_multi_gpu_rules_ui_and_per_tab_region_isolation`:
  - 模拟两个标签页 HUD 共享同一个 `sharedLocalStorage` 和 `sharedBus`，但拥有各自独立的 `tab1SessionStorage` 与 `tab2SessionStorage`；
  - 在标签页 1 点击 `[data-action="add-gpu-rule"]` 添加第 2 条显卡规则并设为 `A800 | 同机 4 卡 | 需 2 台 | 上限 120`，大区仅选 `西北B区` 并保存；
  - 在标签页 2 将大区改为仅选 `重庆A区` 并保存；
  - 重新挂载（模拟按 F5 刷新）标签页 1 与标签页 2：断言标签页 1 的大区依然是 `['西北B区']`，标签页 2 的大区依然是 `['重庆A区']`（互不串区），且两个标签页都共享 `RTX 4090` + `A800 (4卡, 2台, <=120)` 两条目标卡规则！

- [ ] **Step 2: 运行 `python tests/run_tests.py` 验证新增 HUD 测试失败 (RED)**

Expected: 新增 HUD 测试 `FAIL`。

- [ ] **Step 3: 实现多显卡规则 UI、标签页独立选区存储并更新 `README.md`**

- [ ] **Step 4: 运行全量测试验证 `34/34 PASS`、独立审查并推送至 GitHub**

Expected: `34/34 PASS`，`git push origin main` 成功。
