// ==UserScript==
// @name         AutoDL 同机双卡 RTX 4090 包日抢卡助手
// @namespace    https://www.autodl.com/
// @version      1.0.0
// @description  在 AutoDL 创建实例页以 1~2s 间隔轮询西北B区/北京B区/重庆A区/内蒙B区，自动抢购同一宿主机空闲 >=2 张且包日单卡 <=50 元的 RTX 4090（自动选 2 卡 + 官方 PyTorch 基础镜像 + 开机占卡 + 持续响铃通知）
// @author       AutoDL Sniper
// @match        https://www.autodl.com/create*
// @match        https://www.autodl.com/console/instance*
// @grant        GM_notification
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_LOCK_KEY = '__AUTODL_4090_SNIPER_ORDER_LOCK__';
  const STORAGE_CONFIG_KEY = '__AUTODL_4090_SNIPER_CONFIG_V1__';

  const DEFAULT_CONFIG = Object.freeze({
    targetRegions: Object.freeze(['西北B区', '北京B区', '重庆A区', '内蒙B区']),
    requiredGpuCount: 2,
    maxDailyUnitPrice: 50,
    minIntervalMs: 1000,
    maxIntervalMs: 2000,
    backoffMs: 5000,
    allow4090D: false,
    webhookUrl: ''
  });

  function matchTargetRegion(tabText, targetRegions) {
    if (!tabText || !Array.isArray(targetRegions)) return null;
    const normalized = String(tabText).replace(/\s+/g, ' ').trim();
    if (!normalized) return null;
    for (let i = 0; i < targetRegions.length; i++) {
      const region = String(targetRegions[i] || '').trim();
      if (!region) continue;
      if (normalized.indexOf(region) !== -1) {
        return region;
      }
    }
    return null;
  }

  function matchGpuModel(text, options) {
    if (!text) return false;
    const allow4090D = Boolean(options && options.allow4090D);
    const s = String(text);
    if (!/RTX\s*4090/i.test(s)) return false;
    if (!allow4090D && /RTX\s*4090\s*D(?![a-zA-Z])/i.test(s)) {
      return false;
    }
    return true;
  }

  function parseIdleGpuCount(text) {
    if (!text) return null;
    const s = String(text);
    const cleaned = s.replace(/\b20\d{2}[\/\-]\d{1,2}[\/\-]\d{1,2}\b/g, ' ');
    const re = /(?:^|[^\d\/])(\d{1,2})\s*\/\s*(\d{1,2})(?![\d\/])/g;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const idle = parseInt(m[1], 10);
      const total = parseInt(m[2], 10);
      if (!Number.isNaN(idle) && !Number.isNaN(total) && total >= 1 && total <= 32 && idle >= 0 && idle <= total) {
        return { idle, total };
      }
    }
    return null;
  }

  function parseDailyPrice(text) {
    if (!text) return null;
    const s = String(text);
    const m = s.match(/(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*(?:日|天)/i);
    if (!m) return null;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return val;
  }

  function parseTotalOrderPrice(text) {
    if (!text) return null;
    const s = String(text);
    if (/\/\s*(?:时|小时)/.test(s) && !/(?:合计|应付|总价|共)/.test(s)) {
      return null;
    }
    const m = s.match(/(?:￥|¥|RMB)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*元/i);
    if (!m) return null;
    const val = parseFloat(m[1] || m[2]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return val;
  }

  function isRowDisabled(rowEl) {
    if (!rowEl) return true;
    if (rowEl.classList && (rowEl.classList.contains('is-disabled') || rowEl.classList.contains('disabled'))) {
      return true;
    }
    if (rowEl.getAttribute && rowEl.getAttribute('aria-disabled') === 'true') {
      return true;
    }
    const radioWrap = rowEl.querySelector('.el-radio, .el-checkbox');
    if (radioWrap && radioWrap.classList.contains('is-disabled')) {
      return true;
    }
    const input = rowEl.querySelector('input[type="radio"], input[type="checkbox"]');
    if (input && input.disabled) {
      return true;
    }
    return false;
  }

  function evaluateHostRow(rowEl, config, isDailyModeActive) {
    const cfg = Object.assign({}, DEFAULT_CONFIG, config || {});
    if (!isDailyModeActive) {
      return { matched: false, reason: 'NOT_DAILY_MODE' };
    }
    if (!rowEl || isRowDisabled(rowEl)) {
      return { matched: false, reason: 'ROW_DISABLED' };
    }

    const cells = Array.from(rowEl.querySelectorAll('td'));
    const texts = cells.length > 0 ? cells.map((td) => (td.textContent || '').trim()) : [(rowEl.textContent || '').trim()];
    const fullText = texts.join(' | ');

    if (!matchGpuModel(fullText, { allow4090D: cfg.allow4090D })) {
      return { matched: false, reason: 'GPU_MISMATCH' };
    }

    let idleInfo = null;
    for (let i = 0; i < texts.length; i++) {
      idleInfo = parseIdleGpuCount(texts[i]);
      if (idleInfo) break;
    }
    if (!idleInfo) {
      idleInfo = parseIdleGpuCount(fullText);
    }
    if (!idleInfo || idleInfo.idle < cfg.requiredGpuCount) {
      return {
        matched: false,
        reason: 'INSUFFICIENT_IDLE_GPU',
        idle: idleInfo ? idleInfo.idle : 0
      };
    }

    let dailyPrice = null;
    for (let i = 0; i < texts.length; i++) {
      dailyPrice = parseDailyPrice(texts[i]);
      if (dailyPrice !== null) break;
    }
    if (dailyPrice === null) {
      dailyPrice = parseDailyPrice(fullText);
    }
    if (dailyPrice === null) {
      return { matched: false, reason: 'NO_DAILY_PRICE_UNIT', idle: idleInfo.idle };
    }
    if (dailyPrice > cfg.maxDailyUnitPrice) {
      return {
        matched: false,
        reason: 'PRICE_EXCEEDS_CAP',
        dailyPrice,
        idle: idleInfo.idle
      };
    }

    const hostName = (texts[0] || '目标主机').replace(/\s+/g, ' ').trim() || '目标主机';
    return {
      matched: true,
      reason: 'OK',
      idle: idleInfo.idle,
      total: idleInfo.total,
      dailyPrice,
      hostName
    };
  }

  const fallbackLockMap = new WeakMap();
  let globalFallbackLocked = false;

  function createCircuitBreaker(storage) {
    const store = storage || (typeof window !== 'undefined' ? window.sessionStorage : null);

    function getFallbackLocked() {
      if (store && typeof store === 'object') {
        return Boolean(fallbackLockMap.get(store));
      }
      return globalFallbackLocked;
    }

    function setFallbackLocked(val) {
      if (store && typeof store === 'object') {
        fallbackLockMap.set(store, Boolean(val));
      } else {
        globalFallbackLocked = Boolean(val);
      }
    }

    function getRecord() {
      if (!store) return null;
      try {
        const raw = store.getItem(STORAGE_LOCK_KEY);
        if (!raw) return null;
        return JSON.parse(raw);
      } catch (_) {
        return null;
      }
    }

    function isLocked() {
      if (getFallbackLocked()) return true;
      return Boolean(getRecord());
    }

    function tryAcquire(meta) {
      if (isLocked()) return false;
      const record = Object.assign(
        {
          lockedAt: Date.now(),
          acknowledged: false
        },
        meta || {}
      );
      let persisted = false;
      if (store) {
        try {
          store.setItem(STORAGE_LOCK_KEY, JSON.stringify(record));
          persisted = Boolean(getRecord());
        } catch (_) {
          persisted = false;
        }
      }
      if (!persisted) {
        setFallbackLocked(true);
      }
      return true;
    }

    function reset() {
      setFallbackLocked(false);
      if (store) {
        try {
          store.removeItem(STORAGE_LOCK_KEY);
        } catch (_) {}
      }
    }

    return {
      isLocked,
      tryAcquire,
      getRecord,
      reset
    };
  }

  // === Task 2: Web Worker 防后台节流定时器与 DOM 自动抢卡引擎 ===

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function computeJitterDelay(minMs, maxMs) {
    const lo = Math.max(300, Number(minMs) || 1000);
    const hi = Math.max(lo, Number(maxMs) || 2000);
    return Math.round(lo + Math.random() * (hi - lo));
  }

  function createWorkerTimer(onTick) {
    let running = false;
    let worker = null;
    let fallbackTimerId = null;
    let getDelayFn = () => 1500;

    function scheduleNext() {
      if (!running) return;
      const delay = Math.max(200, Number(getDelayFn()) || 1500);
      if (worker) {
        worker.postMessage({ cmd: 'schedule', delay });
      } else {
        fallbackTimerId = setTimeout(handleTick, delay);
      }
    }

    async function handleTick() {
      if (!running) return;
      try {
        await onTick();
      } catch (_) {
        // 单步异常不中断主循环
      }
      if (running) {
        scheduleNext();
      }
    }

    function initWorker() {
      if (worker || typeof Worker === 'undefined' || typeof Blob === 'undefined' || typeof URL === 'undefined') {
        return;
      }
      try {
        const code =
          'let tid = null; self.onmessage = function(e) { clearTimeout(tid); if (e.data && e.data.cmd === "schedule") { tid = setTimeout(function(){ self.postMessage("tick"); }, e.data.delay); } };';
        const blob = new Blob([code], { type: 'application/javascript' });
        const url = URL.createObjectURL(blob);
        worker = new Worker(url);
        worker.onmessage = function () {
          handleTick();
        };
        worker.onerror = function () {
          try {
            worker.terminate();
          } catch (_) {}
          worker = null;
        };
      } catch (_) {
        worker = null;
      }
    }

    function start(getDelayMs) {
      if (typeof getDelayMs === 'function') {
        getDelayFn = getDelayMs;
      }
      if (running) return;
      running = true;
      initWorker();
      scheduleNext();
    }

    function stop() {
      running = false;
      if (fallbackTimerId !== null) {
        clearTimeout(fallbackTimerId);
        fallbackTimerId = null;
      }
      if (worker) {
        try {
          worker.postMessage({ cmd: 'cancel' });
        } catch (_) {}
      }
    }

    return {
      start,
      stop,
      isRunning: () => running
    };
  }

  function isElVisible(el, boundaryRoot) {
    if (!el || el.nodeType !== 1) return false;
    let cur = el;
    while (cur && cur.nodeType === 1 && cur !== boundaryRoot) {
      const style = cur.style;
      if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
        return false;
      }
      if (typeof window !== 'undefined' && window.getComputedStyle) {
        const cs = window.getComputedStyle(cur);
        if (cs.display === 'none' || cs.visibility === 'hidden') {
          return false;
        }
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function isOptionActive(el) {
    if (!el) return false;
    if (el.classList && (el.classList.contains('is-active') || el.classList.contains('is-checked') || el.classList.contains('active'))) {
      return true;
    }
    if (el.getAttribute && el.getAttribute('aria-checked') === 'true') {
      return true;
    }
    const input = el.querySelector && el.querySelector('input[type="radio"], input[type="checkbox"]');
    if (input && input.checked) {
      return true;
    }
    return false;
  }

  function triggerClick(el) {
    if (!el) return false;
    if (typeof el.click === 'function') {
      el.click();
      return true;
    }
    const evt = new MouseEvent('click', { bubbles: true, cancelable: true });
    el.dispatchEvent(evt);
    return true;
  }

  function createSniperEngine(options) {
    const opts = options || {};
    const root = opts.root || (typeof document !== 'undefined' ? document : null);
    let config = Object.assign({}, DEFAULT_CONFIG, opts.config || {});
    const breaker = opts.breaker || createCircuitBreaker();
    const onLog = typeof opts.onLog === 'function' ? opts.onLog : function () {};
    const onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};
    const onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : function () {};

    const state = {
      pollCount: 0,
      currentRegion: '',
      lastAction: 'IDLE',
      nextDelayMs: computeJitterDelay(config.minIntervalMs, config.maxIntervalMs)
    };

    function emitState(action) {
      state.lastAction = action;
      onStateChange(Object.assign({}, state, { running: timer.isRunning(), locked: breaker.isLocked() }));
    }

    function updateConfig(patch) {
      config = Object.assign({}, config, patch || {});
    }

    function hasLoadingMask() {
      const masks = Array.from(root.querySelectorAll('.el-loading-mask'));
      return masks.some((m) => isElVisible(m, root));
    }

    function checkRateLimitMessage() {
      const scopes = root === document || !document ? [root] : [root, document];
      for (let s = 0; s < scopes.length; s++) {
        const nodes = Array.from(scopes[s].querySelectorAll('.el-message, .el-notification'));
        for (let i = 0; i < nodes.length; i++) {
          if (!isElVisible(nodes[i], scopes[s])) continue;
          const txt = (nodes[i].textContent || '').trim();
          if (/(?:频繁|稍后再试|Too\s*Many|429)/i.test(txt)) {
            return txt;
          }
        }
      }
      return null;
    }

    function findBillingOption() {
      const candidates = Array.from(root.querySelectorAll('.el-radio-button, .el-radio, .el-tabs__item'));
      const dailyLabels = ['包日', '按天', '包天'];
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const txt = (el.textContent || '').replace(/\s+/g, '').trim();
        if (dailyLabels.indexOf(txt) !== -1) {
          return el;
        }
      }
      return null;
    }

    function findTargetRegionTabs() {
      const candidates = Array.from(root.querySelectorAll('.el-radio-button, .el-tabs__item, .region-item'));
      const matchedByRegion = {};
      let activeAnyRegionText = '';

      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        const isRegionLike = /(?:西北|北京|重庆|内蒙|广东|芜湖|上海|南京|专区|企业区|[A-Z]区)/.test(txt);
        if (isRegionLike && isOptionActive(el)) {
          activeAnyRegionText = txt;
        }
        const matchedName = matchTargetRegion(txt, config.targetRegions);
        if (matchedName && !matchedByRegion[matchedName]) {
          matchedByRegion[matchedName] = el;
        }
      }

      const ordered = [];
      for (let i = 0; i < config.targetRegions.length; i++) {
        const rName = config.targetRegions[i];
        if (matchedByRegion[rName]) {
          ordered.push({ name: rName, el: matchedByRegion[rName] });
        }
      }
      return { ordered, activeAnyRegionText };
    }

    function selectGpuAmount(amount) {
      const targetStr = String(amount);
      // 优先在包含“GPU数量”的表单行内寻找按钮 2 / 2卡
      const sections = Array.from(root.querySelectorAll('.gpu-amount-section, .el-form-item, .form-row, div'));
      for (let s = 0; s < sections.length; s++) {
        const sec = sections[s];
        const secTxt = (sec.textContent || '').trim();
        if (secTxt.indexOf('GPU数量') === -1 && secTxt.indexOf('卡数') === -1) continue;
        const btns = Array.from(sec.querySelectorAll('.el-radio-button, .el-radio, button, span'));
        for (let i = 0; i < btns.length; i++) {
          const btn = btns[i];
          const t = (btn.textContent || '').replace(/\s+/g, '').trim();
          if ((t === targetStr || t === targetStr + '卡') && !btn.classList.contains('is-disabled')) {
            if (!isOptionActive(btn)) {
              triggerClick(btn);
            }
            return true;
          }
        }
        const numInput = sec.querySelector('.el-input-number input, input[type="number"]');
        if (numInput) {
          numInput.value = targetStr;
          numInput.dispatchEvent(new Event('input', { bubbles: true }));
          numInput.dispatchEvent(new Event('change', { bubbles: true }));
          return true;
        }
      }
      return false;
    }

    async function ensureBaseImageSelected() {
      // 1. 检查镜像输入框是否已有选中值
      const inputs = Array.from(root.querySelectorAll('input.el-input__inner, input'));
      const imageInputs = inputs.filter((inp) => {
        const ph = (inp.getAttribute('placeholder') || '') + ' ' + (inp.className || '');
        return /(?:框架|镜像|CUDA|base-image)/i.test(ph);
      });

      if (imageInputs.length > 0 && imageInputs.every((inp) => Boolean((inp.value || '').trim()))) {
        return true;
      }

      // 2. 确保切到“基础镜像” Tab
      const tabs = Array.from(root.querySelectorAll('.el-tabs__item, .el-radio-button, span, div'));
      for (let i = 0; i < tabs.length; i++) {
        const t = (tabs[i].textContent || '').replace(/\s+/g, '').trim();
        if (t === '基础镜像' && !isOptionActive(tabs[i])) {
          triggerClick(tabs[i]);
          await sleep(40);
          break;
        }
      }

      // 3. 尝试点击级联输入框展开菜单并依次点选 PyTorch -> 版本 -> CUDA
      if (imageInputs.length > 0) {
        triggerClick(imageInputs[0]);
        await sleep(50);
      }

      const searchRoots = root === document || !document ? [root] : [root, document];
      for (let r = 0; r < searchRoots.length; r++) {
        const menus = Array.from(searchRoots[r].querySelectorAll('.el-cascader-menu__list, .el-select-dropdown__list'));
        if (menus.length === 0) continue;

        // 第一级优先选 PyTorch
        const firstItems = Array.from(menus[0].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
          (n) => !n.classList.contains('is-disabled')
        );
        const pytorchItem =
          firstItems.find((n) => /PyTorch/i.test(n.textContent || '')) ||
          firstItems.find((n) => /Miniconda|Ubuntu/i.test(n.textContent || '')) ||
          firstItems[0];
        if (pytorchItem) {
          triggerClick(pytorchItem);
          await sleep(50);
        }

        const refreshedMenus = Array.from(searchRoots[r].querySelectorAll('.el-cascader-menu__list, .el-select-dropdown__list'));
        if (refreshedMenus[1]) {
          const verItems = Array.from(refreshedMenus[1].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
            (n) => !n.classList.contains('is-disabled')
          );
          if (verItems[0]) {
            triggerClick(verItems[0]);
            await sleep(50);
          }
        }

        const refreshedMenus2 = Array.from(searchRoots[r].querySelectorAll('.el-cascader-menu__list, .el-select-dropdown__list'));
        if (refreshedMenus2[2]) {
          const cudaItems = Array.from(refreshedMenus2[2].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
            (n) => !n.classList.contains('is-disabled')
          );
          const preferredCuda = cudaItems.find((n) => /12\./.test(n.textContent || '')) || cudaItems[0];
          if (preferredCuda) {
            triggerClick(preferredCuda);
            await sleep(40);
          }
        }

        // 若为 3 个独立 el-select 下拉框（框架名称 / 框架版本 / CUDA版本）
        if (imageInputs.length >= 3) {
          for (let idx = 1; idx < 3; idx++) {
            if (!(imageInputs[idx].value || '').trim()) {
              triggerClick(imageInputs[idx]);
              await sleep(60);
              const dropdowns = Array.from(searchRoots[r].querySelectorAll('.el-select-dropdown__list'));
              const lastMenu = dropdowns[dropdowns.length - 1];
              if (lastMenu) {
                const optsList = Array.from(lastMenu.querySelectorAll('.el-select-dropdown__item')).filter(
                  (n) => !n.classList.contains('is-disabled') && isElVisible(n, searchRoots[r])
                );
                if (optsList[0]) {
                  triggerClick(optsList[0]);
                  await sleep(50);
                }
              }
            }
          }
        }
        return true;
      }
      return false;
    }

    function readFooterTotalPrice() {
      const footerNodes = Array.from(root.querySelectorAll('.order-total, .order-footer, .price-total, .footer, div, span'));
      for (let i = 0; i < footerNodes.length; i++) {
        const txt = (footerNodes[i].textContent || '').replace(/\s+/g, ' ').trim();
        if (/(?:费用合计|合计|应付|总计)/.test(txt) && txt.length < 120) {
          if (/\/\s*(?:时|小时)/.test(txt)) {
            return { isHourly: true, price: null };
          }
          const p = parseTotalOrderPrice(txt);
          if (p !== null) {
            return { isHourly: false, price: p };
          }
        }
      }
      return { isHourly: false, price: null };
    }

    function findCreateButton() {
      const buttons = Array.from(root.querySelectorAll('button, .el-button'));
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        const txt = (btn.textContent || '').replace(/\s+/g, '').trim();
        if ((txt === '立即创建' || txt === '创建并开机' || txt === '确认创建') && !btn.disabled && !btn.classList.contains('is-disabled')) {
          return btn;
        }
      }
      return null;
    }

    function tryConfirmOrderDialog() {
      const scopes = root === document || !document ? [root] : [root, document];
      for (let s = 0; s < scopes.length; s++) {
        const boxes = Array.from(scopes[s].querySelectorAll('.el-message-box, .el-dialog'));
        for (let i = 0; i < boxes.length; i++) {
          const box = boxes[i];
          if (!isElVisible(box, scopes[s])) continue;
          const content = (box.textContent || '').trim();
          if (/(?:余额不足|请先充值|去充值)/.test(content)) {
            onLog('⚠️ 账户余额不足以支付双卡包日预付款，请先充值！', 'error');
            return false;
          }
          const btns = Array.from(box.querySelectorAll('button, .el-button--primary'));
          const okBtn = btns.find((b) => /^(?:确定|确认|立即创建|确认支付)$/.test((b.textContent || '').replace(/\s+/g, '').trim()));
          if (okBtn) {
            triggerClick(okBtn);
            return true;
          }
        }
      }
      return false;
    }

    async function step() {
      if (breaker.isLocked()) {
        timer.stop();
        emitState('LOCKED');
        return 'LOCKED';
      }

      state.pollCount++;
      state.nextDelayMs = computeJitterDelay(config.minIntervalMs, config.maxIntervalMs);

      const rateMsg = checkRateLimitMessage();
      if (rateMsg) {
        state.nextDelayMs = Number(config.backoffMs) || 5000;
        onLog('⏳ 检测到请求频繁提示（' + rateMsg + '），自动退避 ' + (state.nextDelayMs / 1000).toFixed(1) + 's 后恢复高速扫描', 'warn');
        emitState('BACKOFF_RATE_LIMIT');
        return 'BACKOFF_RATE_LIMIT';
      }

      if (hasLoadingMask()) {
        emitState('WAITING_LOADING');
        return 'WAITING_LOADING';
      }

      // 1. 强制确保计费方式处于“包日”
      const dailyBtn = findBillingOption();
      if (!dailyBtn) {
        onLog('未找到“包日”计费选项，等待页面渲染...', 'warn');
        emitState('WAITING_LOADING');
        return 'WAITING_LOADING';
      }
      if (!isOptionActive(dailyBtn)) {
        triggerClick(dailyBtn);
        onLog('已自动切换计费方式为【包日】', 'info');
        emitState('SWITCHED_BILLING_DAILY');
        return 'SWITCHED_BILLING_DAILY';
      }

      // 2. 检查当前大区是否属于用户指定的四个目标大区（西北B区/北京B区/重庆A区/内蒙B区）
      const regionInfo = findTargetRegionTabs();
      const orderedTabs = regionInfo.ordered;
      let activeTargetIdx = -1;
      for (let i = 0; i < orderedTabs.length; i++) {
        if (isOptionActive(orderedTabs[i].el)) {
          activeTargetIdx = i;
          state.currentRegion = orderedTabs[i].name;
          break;
        }
      }

      // 若当前停在非目标大区（例如西北企业区/北京A区），直接跳到第一个目标大区（西北B区）
      if (orderedTabs.length > 0 && activeTargetIdx === -1) {
        const firstTarget = orderedTabs[0];
        triggerClick(firstTarget.el);
        state.currentRegion = firstTarget.name;
        onLog('跳过非 4090 大区（' + (regionInfo.activeAnyRegionText || '当前区') + '） -> 切入【' + firstTarget.name + '】', 'info');
        emitState('ROTATED_REGION');
        return 'ROTATED_REGION';
      }

      // 3. 扫描当前目标大区的所有宿主机行
      const rows = Array.from(root.querySelectorAll('tr.el-table__row'));
      const candidates = [];
      for (let i = 0; i < rows.length; i++) {
        const ev = evaluateHostRow(rows[i], config, true);
        if (ev.matched) {
          candidates.push({ index: i, row: rows[i], evalResult: ev });
        }
      }

      if (candidates.length > 0) {
        // 按包日单价升序、空闲卡数降序择优
        candidates.sort((a, b) => {
          if (a.evalResult.dailyPrice !== b.evalResult.dailyPrice) {
            return a.evalResult.dailyPrice - b.evalResult.dailyPrice;
          }
          return b.evalResult.idle - a.evalResult.idle;
        });

        const best = candidates[0];
        const hostMeta = best.evalResult;
        onLog(
          '🎯 命中目标主机！【' +
            (state.currentRegion || '目标区') +
            ' - ' +
            hostMeta.hostName +
            '】 空闲 ' +
            hostMeta.idle +
            ' 卡 | 包日 ￥' +
            hostMeta.dailyPrice +
            '/日，立即锁机下单！',
          'success'
        );

        // 点击选中该台主机行（以及内部 radio，兼容 Element Table 监听方式）
        const radioEl = best.row.querySelector('.el-radio, input[type="radio"]');
        if (radioEl) triggerClick(radioEl);
        triggerClick(best.row);
        await sleep(30);

        // 设置 GPU 数量 = 2
        selectGpuAmount(config.requiredGpuCount);
        await sleep(30);

        // 自动确保选上官方 PyTorch 基础镜像
        await ensureBaseImageSelected();
        await sleep(30);

        // 第二道资金护栏：检查底部订单总价 <= 单卡上限 * 卡数 (50 * 2 = 100)
        const maxTotalBudget = Number(config.maxDailyUnitPrice) * Number(config.requiredGpuCount);
        const footerCheck = readFooterTotalPrice();
        if (footerCheck.isHourly) {
          onLog('🛑 安全拦截：底部结算单位异常显示为按小时计费，已中止提交！', 'error');
          emitState('ABORTED_OVER_BUDGET');
          return 'ABORTED_OVER_BUDGET';
        }
        if (footerCheck.price !== null && footerCheck.price > maxTotalBudget) {
          onLog(
            '🛑 安全拦截：页面合计总价 ￥' + footerCheck.price.toFixed(2) + ' 超过双卡包日预算上限 ￥' + maxTotalBudget.toFixed(2) + '，已中止提交！',
            'error'
          );
          emitState('ABORTED_OVER_BUDGET');
          return 'ABORTED_OVER_BUDGET';
        }

        const createBtn = findCreateButton();
        if (!createBtn) {
          onLog('⚠️ 未找到可用的“立即创建”按钮，可能已被抢走，继续下一轮', 'warn');
        } else {
          const orderRecord = {
            region: state.currentRegion || '目标区',
            hostName: hostMeta.hostName,
            dailyPrice: hostMeta.dailyPrice,
            gpuCount: config.requiredGpuCount,
            totalPrice: footerCheck.price !== null ? footerCheck.price : hostMeta.dailyPrice * config.requiredGpuCount
          };
          if (!breaker.tryAcquire(orderRecord)) {
            timer.stop();
            emitState('LOCKED');
            return 'LOCKED';
          }

          triggerClick(createBtn);
          timer.stop();
          await sleep(40);
          tryConfirmOrderDialog();
          setTimeout(tryConfirmOrderDialog, 350);

          onLog(
            '🎉 已触发创建并开机占卡！【' +
              orderRecord.region +
              ' - ' +
              orderRecord.hostName +
              '】 ' +
              orderRecord.gpuCount +
              'x RTX 4090 包日（单价 ￥' +
              orderRecord.dailyPrice +
              '/日）',
            'success'
          );
          onSuccess(orderRecord);
          emitState('ORDERED');
          return 'ORDERED';
        }
      }

      // 4. 当前区未命中，轮询切换到四个目标大区中的下一个
      if (orderedTabs.length > 0) {
        const nextIdx = (activeTargetIdx + 1) % orderedTabs.length;
        const nextTab = orderedTabs[nextIdx];
        triggerClick(nextTab.el);
        state.currentRegion = nextTab.name;
        onLog('[' + state.pollCount + '] 当前区无达标双卡 4090 -> 切换至【' + nextTab.name + '】', 'info');
        emitState('ROTATED_REGION');
        return 'ROTATED_REGION';
      }

      emitState('NO_TARGET_REGION_TABS');
      return 'NO_TARGET_REGION_TABS';
    }

    const timer = createWorkerTimer(step);

    function start() {
      if (breaker.isLocked()) {
        onLog('🔒 检测到防重复下单熔断锁已激活，如需再次抢卡请先点击【重置防重锁】', 'warn');
        emitState('LOCKED');
        return;
      }
      onLog('🚀 开始高速挂机监控：锁定 ' + config.targetRegions.join(' / ') + '（同机 >=' + config.requiredGpuCount + ' 张 RTX 4090，包日 <=' + config.maxDailyUnitPrice + ' 元）', 'info');
      timer.start(() => state.nextDelayMs);
      emitState('RUNNING');
    }

    function stop() {
      timer.stop();
      onLog('⏸ 已暂停自动抢卡轮询', 'info');
      emitState('PAUSED');
    }

    return {
      step,
      start,
      stop,
      updateConfig,
      getState: () => Object.assign({}, state, { running: timer.isRunning(), locked: breaker.isLocked() })
    };
  }

  const exported = {
    STORAGE_LOCK_KEY,
    STORAGE_CONFIG_KEY,
    DEFAULT_CONFIG,
    matchTargetRegion,
    matchGpuModel,
    parseIdleGpuCount,
    parseDailyPrice,
    parseTotalOrderPrice,
    evaluateHostRow,
    createCircuitBreaker,
    computeJitterDelay,
    createWorkerTimer,
    createSniperEngine
  };

  if (typeof window !== 'undefined') {
    window.__AUTODL_SNIPER__ = exported;
  }
})();
