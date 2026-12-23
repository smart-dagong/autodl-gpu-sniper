# AutoDL 可视化多维配置抢卡面板 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** 将油猴脚本升级为全可视化多维配置抢卡器，在悬浮面板直接点击选择目标大区、轮询间隔、GPU 型号与同机卡数、单卡价格上限及计费方式（按量 / 包日 / 包周 / 包月 / 包年）。

**Architecture:** 在 `autodl-4090-sniper.user.js` 中引入声明式计费周期注册表 `BILLING_MODES`（统一定义 5 种计费模式的按钮匹配正则、行价格单位正则、底部冲突单位正则与按模式记忆的默认单卡上限），将显卡匹配与状态机引擎泛化为配置驱动，并重构右上角 HUD 为胶囊多选大区 + 计费分段单选 + 卡型/卡数点选 + 实时总价护栏联动的紧凑控制界面。

**Tech Stack:** Vanilla JavaScript (ES2020+), Tampermonkey UserScript (`localStorage` / `sessionStorage` / `GM_notification` / `GM_xmlhttpRequest`), HTML5/CSS3 浏览器自动化测试套件。

**Spec:** `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\docs\superpowers\specs\2026-12-23-configurable-gpu-sniper-design.md`

## Global Constraints

- 默认初始配置保持向下兼容：`billingType = 'daily'`，`gpuModel = 'RTX 4090'`，`requiredGpuCount = 2`，`maxUnitPrice = 50`（同步兼容 `maxDailyUnitPrice`），`targetRegions = ['西北B区', '北京B区', '重庆A区', '内蒙B区']`，`minIntervalMs = 1000`，`maxIntervalMs = 2000`。
- 五种计费方式映射（`BILLING_MODES`）：
  - `payg`: 标签 `/^(?:按量计费|按量付费|按量)/`，单位 `/\/\s*(?:时|小时)/`，默认单卡上限 `3.5`
  - `daily`: 标签 `/^(?:包日|按天|包天)/`，单位 `/\/\s*(?:日|天)/`，默认单卡上限 `50`
  - `weekly`: 标签 `/^(?:包周|按周)/`，单位 `/\/\s*周/`，默认单卡上限 `320`
  - `monthly`: 标签 `/^(?:包月|按月)/`，单位 `/\/\s*月/`，默认单卡上限 `1300`
  - `yearly`: 标签 `/^(?:包年|按年|1年|12个月)/`，单位 `/\/\s*年/`，默认单卡上限 `14000`
- 任何计费模式下，行内价格与底部结算栏单位若不匹配当前 `billingType`，一律拒绝下单。
- 显卡型号匹配必须阻止变体后缀误匹配（如选 `RTX 4090` 排除 `RTX 4090D`，选 `RTX 3080` 排除 `RTX 3080 Ti`，选 `A100` 排除 `A1000`）。

## Review Focus

1. **切换计费方式忘记修改价格上限导致资损或抢不到卡**：维护 `priceCapByBilling` 字典，切换计费单选按钮时自动填入该计费模式上次保存的上限（如按量 `3.5`、包日 `50`、包月 `1300`），并实时刷新单位与 `单卡上限 × 卡数` 总预算提示。
2. **页面不支持“包年”按钮时的降级风险**：当 `billingType === 'yearly'` 而当前页面无包年选项时，`step()` 必须返回 `'BILLING_OPTION_UNSUPPORTED'` 并提示用户，绝不点击其他计费按钮。
3. **相似显卡型号后缀混淆**：`matchGpuModel('RTX 3080 Ti', { gpuModel: 'RTX 3080' })` 必须为 `false`，而 `matchGpuModel('RTX 3080 Ti 12GB', { gpuModel: 'RTX 3080 Ti' })` 为 `true`。
4. **大区全部取消勾选导致空轮询**：点击保存或开始挂机时若选中大区数为 `0`，阻止启动并在面板提示“请至少勾选 1 个目标大区”。
5. **动态抓取页面大区/显卡时混入 HUD 自身节点或“全部”筛选项**：扫描页面 DOM 提取可选项时必须排除 `#autodl-sniper-hud` 内部元素及 `"全部"` 标签。

---

### Task 1: 多计费周期与全卡型解析层及状态机泛化

**Files:**
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\autodl-4090-sniper.user.js`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\tests\test-runner.html`

**Interfaces:**
- Produces (挂载于 `window.__AUTODL_SNIPER__`，保留全部原有导出)：
  - `BILLING_MODES`: 包含 `payg` / `daily` / `weekly` / `monthly` / `yearly` 元数据
  - `parsePriceByBilling(text: string, billingType: string) -> number | null`
  - `matchGpuModel(text: string, options?: { gpuModel?: string, allow4090D?: boolean }) -> boolean`
  - `evaluateHostRow(rowEl: Element, config: object, isTargetBillingActive: boolean) -> object`（按 `config.billingType`、`config.gpuModel`、`config.maxUnitPrice ?? config.maxDailyUnitPrice`、`config.requiredGpuCount` 判定）
  - `createSniperEngine`: 支持切换任意 `config.billingType`（返回 `'SWITCHED_BILLING_MODE'`，兼容旧 `'SWITCHED_BILLING_DAILY'` 或统一暴露 `targetBilling`；若页面不存在目标计费按钮返回 `'BILLING_OPTION_UNSUPPORTED'`）并自动勾选对应 `config.gpuModel` 筛选项。

- [ ] **Step 1: 在 `tests/test-runner.html` 中新增多计费周期与多显卡型号失败测试**

新增测试用例：
- `test_parse_price_by_all_billing_modes`: 验证 `payg` (`￥2.48/时` -> `2.48`, 拒 `/日`)、`daily` (`￥48/日` -> `48`, 拒 `/时`)、`weekly` (`￥310/周` -> `310`)、`monthly` (`￥1280/月` -> `1280`, 拒 `/日`)、`yearly` (`￥13800/年` -> `13800`, 拒 `/月`)。
- `test_generic_gpu_model_matching_boundaries`: 验证 `gpuModel: 'RTX 4090D'` 只匹配 `4090D` 不匹配 `4090`；`gpuModel: 'RTX 3080'` 不匹配 `RTX 3080 Ti`；`gpuModel: 'RTX 3080 Ti'` 匹配 `RTX 3080 Ti (12GB)`；`gpuModel: 'A100'` 匹配 `A100-PCIE-80G` 且不匹配 `A1000`；`gpuModel: 'RTX 5090'` 匹配 `RTX 5090 32GB`。
- `test_engine_orders_payg_and_monthly_and_rejects_unsupported_yearly`:
  1. 配置 `billingType: 'payg', gpuModel: 'RTX 3090', requiredGpuCount: 4, maxUnitPrice: 1.8` -> 自动切“按量计费”、勾选 `RTX 3090`、选 4 卡、校验合计 `<= 7.2/时` 下单；
  2. 配置 `billingType: 'monthly', gpuModel: 'A100', requiredGpuCount: 1, maxUnitPrice: 3500` -> 自动切“包月”并下单；
  3. 配置 `billingType: 'yearly'` 而页面仅有 `按量计费/包日/包周/包月` -> 返回 `'BILLING_OPTION_UNSUPPORTED'` 且 `createClickCount === 0`。

- [ ] **Step 2: 运行 `python tests/run_tests.py` 验证新增测试失败 (RED)**

Expected: 3 个新增测试 `FAIL`。

- [ ] **Step 3: 在 `autodl-4090-sniper.user.js` 中实现 `BILLING_MODES`、通用 `parsePriceByBilling`、通用 `matchGpuModel` 及泛化引擎状态机**

保持当 `billingType === 'daily'` 时切换计费返回值仍为 `'SWITCHED_BILLING_DAILY'`（其余模式返回 `'SWITCHED_BILLING_MODE'`）以确保全部既有测试 100% 兼容。

- [ ] **Step 4: 运行 `python tests/run_tests.py` 验证全部测试通过 (GREEN)**

Expected: `23/23 PASS`。

---

### Task 2: 可视化多维配置 HUD 面板、文档更新与 GitHub 推送

**Files:**
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\autodl-4090-sniper.user.js`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\tests\test-runner.html`
- Modify: `C:\Users\j2721\.gemini\antigravity\scratch\autodl-4090-sniper\README.md`

**Interfaces:**
- Consumes: `BILLING_MODES`, `DEFAULT_CONFIG`, `createSniperEngine`
- Produces:
  - 升级版 `mountHudPanel`：
    - 大区多选胶囊按钮组 `[data-region-chip="<区名>"]` + 动态扫描页面地区按钮合并 + `data-action="regions-all"` / `data-action="regions-4090"` 快捷按钮；
    - 计费方式分段按钮组 `[data-billing-opt="payg|daily|weekly|monthly|yearly"]`（点击自动切换 `priceCapByBilling` 对应单卡上限、单位标签 `[data-role="price-unit-label"]` 及总预算 `[data-role="total-cap"]`）；
    - 显卡型号下拉框 `[data-field="gpuModelSelect"]`（含页面动态卡型与 `__custom__` 自定义输入框 `[data-field="customGpuModel"]`）+ 同机卡数点选按钮组 `[data-gpu-count="1|2|3|4|8"]`；
    - 轮询间隔 `minSec` / `maxSec` 输入框 + 快捷间隔按钮 `[data-interval-preset="1-2|2-4|4-6"]`。

- [ ] **Step 1: 在 `tests/test-runner.html` 中新增可视化 HUD 配置交互失败测试**

新增测试用例：
- `test_hud_visual_controls_regions_gpu_billing_and_price_linkage`:
  - 验证渲染出大区多选胶囊（默认选中 4 个 4090 大区，并自动发现页面上的 `西北企业区`、`北京A区` 作为未选中胶囊）；点击取消 `内蒙B区`、点击选中 `北京A区`，验证保存后 `targetRegions` 精确更新；
  - 点击计费按钮 `按量` (`[data-billing-opt="payg"]`) -> 断言单位标签变为 `元/时` 且单卡上限自动切换为按量默认档位 `3.5`；点击 `包月` (`[data-billing-opt="monthly"]`) -> 单位标签变为 `元/月`；
  - 切换显卡下拉框为 `A100`、点击卡数按钮 `4卡`、输入单卡上限 `3000` 并保存 -> 断言总上限显示 `12000` 且持久化配置中 `gpuModel === 'A100'`, `requiredGpuCount === 4`, `billingType === 'monthly'`, `maxUnitPrice === 3000`。
- `test_hud_blocks_empty_region_selection`: 取消所有大区胶囊后点击开始挂机，断言引擎未启动且日志提示至少选择一个大区。

- [ ] **Step 2: 运行 `python tests/run_tests.py` 验证新增 HUD 测试失败 (RED)**

Expected: 2 个新增 HUD 测试 `FAIL`。

- [ ] **Step 3: 实现升级版可视化 HUD 面板、更新靶场与 `README.md`**

实现完整的交互式配置 HUD、动态跨页成功横幅文案（按实际所抢卡型、卡数与计费方式展示）以及更新后的 `README.md` 功能说明。

- [ ] **Step 4: 运行全套浏览器测试验证 `25/25 PASS`、提交并推送至 GitHub**

Expected: `25/25 PASS`，`git push origin main` 成功。
