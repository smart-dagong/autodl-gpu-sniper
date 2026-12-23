// ==UserScript==
// @name         AutoDL 同机双卡 RTX 4090 包日抢卡助手
// @namespace    https://www.autodl.com/
// @version      1.1.0
// @description  在 AutoDL 创建实例页以 1~2s 间隔精准轮询西北B区/北京B区/重庆A区/内蒙B区，自动抢购同一宿主机空闲 >=2 张且包日单卡 <=50 元的 RTX 4090（自动选 2 卡 + 官方 PyTorch 基础镜像 + 开机占卡 + 持续响铃通知）
// @author       AutoDL Sniper
// @match        https://www.autodl.com/create*
// @match        https://www.autodl.com/console/instance*
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_LOCK_KEY = '__AUTODL_4090_SNIPER_ORDER_LOCK__';
  const STORAGE_CONFIG_KEY = '__AUTODL_4090_SNIPER_CONFIG_V1__';

  const BILLING_MODES = Object.freeze({
    payg: Object.freeze({
      key: 'payg',
      label: '按量',
      fullLabel: '按量计费',
      unitText: '元/时',
      shortUnit: '时',
      defaultCap: 3.5,
      tabPattern: /^(?:按量计费|按量付费|按量)(?:特惠|优惠|推荐)?$/,
      priceRegex: /(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*(?:时|小时)/i,
      conflictFooterUnit: /\/\s*(?:日|天|周|月|年)/
    }),
    daily: Object.freeze({
      key: 'daily',
      label: '包日',
      fullLabel: '包日',
      unitText: '元/日',
      shortUnit: '日',
      defaultCap: 50,
      tabPattern: /^(?:包日|按天|包天)(?:特惠|优惠|推荐|\d.*)?$/,
      priceRegex: /(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*(?:日|天)/i,
      conflictFooterUnit: /\/\s*(?:时|小时|周|月|年)/
    }),
    weekly: Object.freeze({
      key: 'weekly',
      label: '包周',
      fullLabel: '包周',
      unitText: '元/周',
      shortUnit: '周',
      defaultCap: 320,
      tabPattern: /^(?:包周|按周)(?:特惠|优惠|推荐)?$/,
      priceRegex: /(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*周/i,
      conflictFooterUnit: /\/\s*(?:时|小时|日|天|月|年)/
    }),
    monthly: Object.freeze({
      key: 'monthly',
      label: '包月',
      fullLabel: '包月',
      unitText: '元/月',
      shortUnit: '月',
      defaultCap: 1300,
      tabPattern: /^(?:包月|按月)(?:特惠|优惠|推荐)?$/,
      priceRegex: /(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*月/i,
      conflictFooterUnit: /\/\s*(?:时|小时|日|天|周|年)/
    }),
    yearly: Object.freeze({
      key: 'yearly',
      label: '包年',
      fullLabel: '包年',
      unitText: '元/年',
      shortUnit: '年',
      defaultCap: 14000,
      tabPattern: /^(?:包年|按年|1年|12个月)(?:特惠|优惠|推荐)?$/,
      priceRegex: /(?:￥|¥|RMB)?\s*(\d+(?:\.\d+)?)\s*(?:元)?\s*\/\s*年/i,
      conflictFooterUnit: /\/\s*(?:时|小时|日|天|周|月)/
    })
  });

  const DEFAULT_PRICE_CAPS = Object.freeze({
    payg: 3.5,
    daily: 50,
    weekly: 320,
    monthly: 1300,
    yearly: 14000
  });

  const DEFAULT_CONFIG = Object.freeze({
    billingType: 'daily',
    gpuModel: 'RTX 4090',
    targetRegions: Object.freeze(['西北B区', '北京B区', '重庆A区', '内蒙B区']),
    requiredGpuCount: 2,
    maxUnitPrice: 50,
    maxDailyUnitPrice: 50,
    priceCapByBilling: DEFAULT_PRICE_CAPS,
    minIntervalMs: 1000,
    maxIntervalMs: 2000,
    backoffMs: 5000,
    allow4090D: false,
    webhookUrl: ''
  });

  function resolveUnitPriceCap(rawConfig) {
    const c = rawConfig || {};
    const bType = c.billingType && BILLING_MODES[c.billingType] ? c.billingType : 'daily';
    if (c.maxUnitPrice !== undefined && Number.isFinite(Number(c.maxUnitPrice)) && Number(c.maxUnitPrice) > 0) {
      // 若用户只改了旧字段 maxDailyUnitPrice 而 maxUnitPrice 仍是默认 50，优先尊重旧字段
      if (
        bType === 'daily' &&
        c.maxDailyUnitPrice !== undefined &&
        Number(c.maxDailyUnitPrice) !== 50 &&
        Number(c.maxUnitPrice) === 50
      ) {
        return Number(c.maxDailyUnitPrice);
      }
      return Number(c.maxUnitPrice);
    }
    if (c.maxDailyUnitPrice !== undefined && Number.isFinite(Number(c.maxDailyUnitPrice)) && Number(c.maxDailyUnitPrice) > 0) {
      return Number(c.maxDailyUnitPrice);
    }
    return BILLING_MODES[bType].defaultCap;
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function loadSavedConfig(storage) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const base = {
      targetRegions: Array.from(DEFAULT_CONFIG.targetRegions),
      requiredGpuCount: DEFAULT_CONFIG.requiredGpuCount,
      maxDailyUnitPrice: DEFAULT_CONFIG.maxDailyUnitPrice,
      minIntervalMs: DEFAULT_CONFIG.minIntervalMs,
      maxIntervalMs: DEFAULT_CONFIG.maxIntervalMs,
      backoffMs: DEFAULT_CONFIG.backoffMs,
      allow4090D: DEFAULT_CONFIG.allow4090D,
      webhookUrl: DEFAULT_CONFIG.webhookUrl
    };
    if (!store) return base;
    try {
      const raw = store.getItem(STORAGE_CONFIG_KEY);
      if (!raw) return base;
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object') return base;
      if (Array.isArray(parsed.targetRegions) && parsed.targetRegions.length > 0) {
        base.targetRegions = parsed.targetRegions.map((s) => String(s).trim()).filter(Boolean);
      }
      if (Number.isFinite(Number(parsed.requiredGpuCount)) && Number(parsed.requiredGpuCount) >= 1) {
        base.requiredGpuCount = Math.round(Number(parsed.requiredGpuCount));
      }
      if (Number.isFinite(Number(parsed.maxDailyUnitPrice)) && Number(parsed.maxDailyUnitPrice) > 0) {
        base.maxDailyUnitPrice = Number(parsed.maxDailyUnitPrice);
      }
      if (Number.isFinite(Number(parsed.minIntervalMs)) && Number(parsed.minIntervalMs) >= 300) {
        base.minIntervalMs = Math.round(Number(parsed.minIntervalMs));
      }
      if (Number.isFinite(Number(parsed.maxIntervalMs)) && Number(parsed.maxIntervalMs) >= base.minIntervalMs) {
        base.maxIntervalMs = Math.round(Number(parsed.maxIntervalMs));
      }
      base.allow4090D = Boolean(parsed.allow4090D);
      base.webhookUrl = String(parsed.webhookUrl || '').trim();
      return base;
    } catch (_) {
      return base;
    }
  }

  function saveConfigToStorage(cfg, storage) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    if (!store) return;
    try {
      store.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
    } catch (_) {}
  }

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

  function escapeRegExp(str) {
    return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  }

  function buildGpuMatchRegex(gpuModel, allow4090D) {
    const raw = String(gpuModel || 'RTX 4090').trim();
    if (!raw) return null;
    // 将空格转为 \s*，同时兼容 "4090D" 与 "4090 D"、"3080Ti" 与 "3080 Ti" 两种写法
    let pattern = escapeRegExp(raw)
      .replace(/\s+/g, '\\s*')
      .replace(/(\d)(D|Ti|SUPER)$/i, '$1\\s*$2');

    const hasExplicitVariantSuffix = /(?:\bTi|\bSUPER|\d\s*D|\bPro|\bAda)$/i.test(raw);
    let lookahead = '(?![0-9])';
    if (!hasExplicitVariantSuffix) {
      if (allow4090D && /4090$/i.test(raw)) {
        lookahead = '(?![0-9])(?!\\s*(?:Ti\\b|SUPER\\b|Pro\\b|Ada\\b))';
      } else {
        lookahead = '(?![0-9])(?!\\s*(?:Ti\\b|SUPER\\b|D(?![a-zA-Z])|Pro\\b|Ada\\b))';
      }
    }
    return new RegExp('(?<![A-Za-z0-9])' + pattern + lookahead, 'i');
  }

  function matchGpuModel(text, options) {
    if (!text) return false;
    const opts = options || {};
    const targetModel = opts.gpuModel || 'RTX 4090';
    const allow4090D = Boolean(opts.allow4090D);
    const re = buildGpuMatchRegex(targetModel, allow4090D);
    if (!re) return false;
    return re.test(String(text));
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

  function parsePriceByBilling(text, billingType) {
    if (!text) return null;
    const mode = BILLING_MODES[billingType || 'daily'];
    if (!mode) return null;
    const s = String(text);
    const m = s.match(mode.priceRegex);
    if (!m) return null;
    const val = parseFloat(m[1]);
    if (!Number.isFinite(val) || val <= 0) return null;
    return val;
  }

  function parseDailyPrice(text) {
    return parsePriceByBilling(text, 'daily');
  }

  const TOTAL_KEYWORD_RE = /(?:费用合计|应付金额|实付金额|总费用|总价|总计|合计|应付|实付|需付)/g;

  function extractAfterTotalKeyword(str) {
    const s = String(str || '');
    TOTAL_KEYWORD_RE.lastIndex = 0;
    let lastMatchEnd = -1;
    let m;
    while ((m = TOTAL_KEYWORD_RE.exec(s)) !== null) {
      lastMatchEnd = m.index + m[0].length;
    }
    return lastMatchEnd !== -1 ? s.slice(lastMatchEnd) : s;
  }

  function parseTotalOrderPrice(text, billingType) {
    if (!text) return null;
    const s = String(text);
    const targetSlice = extractAfterTotalKeyword(s);
    const mode = BILLING_MODES[billingType || 'daily'];
    if (mode && mode.conflictFooterUnit.test(targetSlice)) {
      return null;
    }
    const m = targetSlice.match(/(?:￥|¥|RMB)\s*(\d+(?:\.\d+)?)|(\d+(?:\.\d+)?)\s*元/i);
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
    const rowText = (rowEl.textContent || '').trim();
    if (/(?:不可租|租期不足|已售罄|维护中)/.test(rowText)) {
      return true;
    }
    const radioWrap = rowEl.querySelector('.el-radio, .el-checkbox');
    if (radioWrap && radioWrap.classList.contains('is-disabled')) {
      return true;
    }
    const input = rowEl.querySelector('input[type="radio"], input[type="checkbox"]');
    if (input) {
      return Boolean(input.disabled);
    }
    // 没有任何可勾选单选控件的主机行视为不可选中行
    if (!radioWrap) {
      return true;
    }
    return false;
  }

  function evaluateHostRow(rowEl, config, isTargetBillingActive) {
    const rawCfg = config || {};
    const cfg = Object.assign({}, DEFAULT_CONFIG, rawCfg);
    const bType = cfg.billingType && BILLING_MODES[cfg.billingType] ? cfg.billingType : 'daily';
    const priceCap = resolveUnitPriceCap(rawCfg);

    if (!isTargetBillingActive) {
      return { matched: false, reason: 'WRONG_BILLING_MODE' };
    }
    if (!rowEl || isRowDisabled(rowEl)) {
      return { matched: false, reason: 'ROW_DISABLED' };
    }

    const cells = Array.from(rowEl.querySelectorAll('td'));
    const texts = cells.length > 0 ? cells.map((td) => (td.textContent || '').trim()) : [(rowEl.textContent || '').trim()];
    const fullText = texts.join(' | ');

    if (!matchGpuModel(fullText, { gpuModel: cfg.gpuModel, allow4090D: cfg.allow4090D })) {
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

    let unitPrice = null;
    for (let i = 0; i < texts.length; i++) {
      unitPrice = parsePriceByBilling(texts[i], bType);
      if (unitPrice !== null) break;
    }
    if (unitPrice === null) {
      unitPrice = parsePriceByBilling(fullText, bType);
    }
    if (unitPrice === null) {
      return { matched: false, reason: 'NO_MATCHING_PRICE_UNIT', idle: idleInfo.idle };
    }
    if (unitPrice > priceCap) {
      return {
        matched: false,
        reason: 'PRICE_EXCEEDS_CAP',
        unitPrice,
        dailyPrice: unitPrice,
        idle: idleInfo.idle
      };
    }

    const hostName = (texts[0] || '目标主机').replace(/\s+/g, ' ').trim() || '目标主机';
    return {
      matched: true,
      reason: 'OK',
      billingType: bType,
      idle: idleInfo.idle,
      total: idleInfo.total,
      unitPrice,
      dailyPrice: unitPrice,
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

    function acknowledge() {
      const rec = getRecord();
      if (!rec || !store) return;
      rec.acknowledged = true;
      try {
        store.setItem(STORAGE_LOCK_KEY, JSON.stringify(rec));
      } catch (_) {}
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
      acknowledge,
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
    let workerBlobUrl = null;
    let fallbackTimerId = null;
    let getDelayFn = () => 1500;

    function cleanupWorker() {
      if (worker) {
        try {
          worker.terminate();
        } catch (_) {}
        worker = null;
      }
      if (workerBlobUrl && typeof URL !== 'undefined' && URL.revokeObjectURL) {
        try {
          URL.revokeObjectURL(workerBlobUrl);
        } catch (_) {}
        workerBlobUrl = null;
      }
    }

    function scheduleNext() {
      if (!running) return;
      const delay = Math.max(200, Number(getDelayFn()) || 1500);
      if (worker) {
        try {
          worker.postMessage({ cmd: 'schedule', delay });
          return;
        } catch (_) {
          cleanupWorker();
        }
      }
      if (fallbackTimerId !== null) {
        clearTimeout(fallbackTimerId);
      }
      fallbackTimerId = setTimeout(handleTick, delay);
    }

    async function handleTick() {
      fallbackTimerId = null;
      if (!running) return;
      try {
        await onTick();
      } catch (_) {}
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
        workerBlobUrl = URL.createObjectURL(blob);
        worker = new Worker(workerBlobUrl);
        worker.onmessage = function () {
          handleTick();
        };
        worker.onerror = function (errEvt) {
          if (errEvt && typeof errEvt.preventDefault === 'function') {
            errEvt.preventDefault();
          }
          cleanupWorker();
          if (running && fallbackTimerId === null) {
            scheduleNext();
          }
        };
      } catch (_) {
        cleanupWorker();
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

  function isControlDisabled(el) {
    if (!el) return true;
    if (el.disabled) return true;
    if (el.classList && (el.classList.contains('is-disabled') || el.classList.contains('disabled'))) {
      return true;
    }
    if (el.closest && el.closest('.is-disabled')) {
      return true;
    }
    const inp = el.querySelector && el.querySelector('input');
    if (inp && inp.disabled) {
      return true;
    }
    return false;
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

    let stepInFlight = false;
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

    function findBillingOption(billingType) {
      const mode = BILLING_MODES[billingType || 'daily'] || BILLING_MODES.daily;
      const candidates = Array.from(root.querySelectorAll('.el-radio-button, .el-radio, .el-tabs__item'));
      let sawAnyBillingTab = false;
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (el.closest && el.closest('#autodl-sniper-hud')) continue;
        const txt = (el.textContent || '').replace(/\s+/g, '').trim();
        if (!txt || txt.length > 14) continue;
        if (/^(?:按量计费|按量付费|按量|包日|按天|包天|包周|按周|包月|按月|包年|按年)/.test(txt)) {
          sawAnyBillingTab = true;
        }
        if (mode.tabPattern.test(txt)) {
          return { el, sawAnyBillingTab: true };
        }
      }
      return { el: null, sawAnyBillingTab };
    }

    function findTargetRegionTabs() {
      const candidates = Array.from(root.querySelectorAll('.el-radio-button, .el-tabs__item, .region-item'));
      const matchedByRegion = {};
      let activeAnyRegionText = '';

      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        if (el.closest && el.closest('#autodl-sniper-hud')) continue;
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

    // 返回是否触发了筛选项变更（触发变更时需等待下一拍表格刷新）
    function syncGpuModelFilter() {
      const items = Array.from(root.querySelectorAll('.el-checkbox, .el-radio-button, .gpu-filter-btn'));
      const targetModel = String(config.gpuModel || 'RTX 4090').trim();
      let primaryBtn = null;
      let btn4090D = null;

      for (let i = 0; i < items.length; i++) {
        const el = items[i];
        if (el.closest && el.closest('#autodl-sniper-hud')) continue;
        const rawTxt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        // 剥离末尾括号余量数字如 "RTX 4090 (2)" -> "RTX 4090"
        const cleanLabel = rawTxt.replace(/\s*[\(（]\d+[\)）]\s*$/, '').trim();
        if (!cleanLabel || cleanLabel === '全部') continue;
        if (matchGpuModel(cleanLabel, { gpuModel: targetModel, allow4090D: false })) {
          primaryBtn = el;
        } else if (/^RTX\s*4090\s*D$/i.test(cleanLabel)) {
          btn4090D = el;
        }
      }

      let changed = false;
      if (primaryBtn && !isControlDisabled(primaryBtn) && !isOptionActive(primaryBtn)) {
        triggerClick(primaryBtn);
        changed = true;
      }
      if (
        /4090$/i.test(targetModel) &&
        config.allow4090D &&
        btn4090D &&
        btn4090D.classList.contains('el-checkbox') &&
        !isControlDisabled(btn4090D) &&
        !isOptionActive(btn4090D)
      ) {
        triggerClick(btn4090D);
        changed = true;
      }
      return changed;
    }

    function findGpuAmountSection() {
      // 仅查找不包含主机大表格的具体表单行，杜绝匹配到整页根 div#app
      const candidates = Array.from(root.querySelectorAll('.gpu-amount-section, .el-form-item, .form-row'));
      for (let i = 0; i < candidates.length; i++) {
        const sec = candidates[i];
        if (sec.closest && sec.closest('#autodl-sniper-hud')) continue;
        if (sec.querySelector('table.el-table')) continue;
        const txt = (sec.textContent || '').trim();
        if (txt.indexOf('GPU数量') !== -1 || txt.indexOf('卡数') !== -1) {
          return sec;
        }
      }
      // 兜底：通过文本为“GPU数量”的标签节点向上找直接行父级
      const labels = Array.from(root.querySelectorAll('label, span, div'));
      for (let i = 0; i < labels.length; i++) {
        const lb = labels[i];
        if (lb.closest && lb.closest('#autodl-sniper-hud')) continue;
        if (lb.children.length === 0 && /^(?:GPU数量|卡数)[:：]?$/.test((lb.textContent || '').trim())) {
          if (lb.parentElement && !lb.parentElement.querySelector('table.el-table')) {
            return lb.parentElement;
          }
        }
      }
      return null;
    }

    function selectAndVerifyGpuAmount(amount) {
      const targetStr = String(amount);
      const sec = findGpuAmountSection();
      if (!sec) return false;

      // 仅匹配真正的单选按钮控件（不含裸 span），严防误点分页器或禁用子 span
      const controls = Array.from(sec.querySelectorAll('.el-radio-button, .el-radio'));
      for (let i = 0; i < controls.length; i++) {
        const ctrl = controls[i];
        const t = (ctrl.textContent || '').replace(/\s+/g, '').trim();
        if (t === targetStr || t === targetStr + '卡') {
          if (isControlDisabled(ctrl)) {
            return false;
          }
          if (!isOptionActive(ctrl)) {
            triggerClick(ctrl);
          }
          // 回读最新 DOM 校验 2 卡选项确实已激活
          const refreshedSec = findGpuAmountSection() || sec;
          const refreshedCtrls = Array.from(refreshedSec.querySelectorAll('.el-radio-button, .el-radio'));
          const verified = refreshedCtrls.some((c) => {
            const ct = (c.textContent || '').replace(/\s+/g, '').trim();
            return (ct === targetStr || ct === targetStr + '卡') && isOptionActive(c) && !isControlDisabled(c);
          });
          return verified;
        }
      }

      const numInput = sec.querySelector('.el-input-number input, input[type="number"]');
      if (numInput && !isControlDisabled(numInput)) {
        numInput.value = targetStr;
        numInput.dispatchEvent(new Event('input', { bubbles: true }));
        numInput.dispatchEvent(new Event('change', { bubbles: true }));
        return String(numInput.value).trim() === targetStr;
      }

      return false;
    }

    function findImageSectionInputs() {
      const sections = Array.from(root.querySelectorAll('.image-section, .el-form-item, .form-row'));
      for (let i = 0; i < sections.length; i++) {
        const sec = sections[i];
        if (sec.closest && sec.closest('#autodl-sniper-hud')) continue;
        if (sec.querySelector('table.el-table')) continue;
        const txt = (sec.textContent || '').trim();
        if (txt.indexOf('基础镜像') !== -1 || /(?:^|\s)镜像(?:\s|[:：])/.test(txt)) {
          const inps = Array.from(sec.querySelectorAll('input.el-input__inner, input.base-image-input, input[type="text"], input:not([type])'));
          if (inps.length > 0) return inps;
        }
      }
      return Array.from(root.querySelectorAll('input.el-input__inner, input')).filter((inp) => {
        if (inp.closest && inp.closest('#autodl-sniper-hud')) return false;
        const ph = (inp.getAttribute('placeholder') || '') + ' ' + (inp.className || '');
        return /(?:框架|镜像|CUDA|base-image)/i.test(ph);
      });
    }

    function areImageInputsFilled() {
      const inps = findImageSectionInputs();
      return inps.length > 0 && inps.every((inp) => Boolean((inp.value || '').trim()));
    }

    async function ensureBaseImageSelected() {
      if (areImageInputsFilled()) {
        return true;
      }

      const tabs = Array.from(root.querySelectorAll('.el-tabs__item, .el-radio-button, span, div'));
      for (let i = 0; i < tabs.length; i++) {
        if (tabs[i].closest && tabs[i].closest('#autodl-sniper-hud')) continue;
        if (tabs[i].children.length > 1) continue;
        const t = (tabs[i].textContent || '').replace(/\s+/g, '').trim();
        if (t === '基础镜像' && !isOptionActive(tabs[i])) {
          triggerClick(tabs[i]);
          await sleep(40);
          break;
        }
      }

      const imageInputs = findImageSectionInputs();
      if (imageInputs.length > 0) {
        triggerClick(imageInputs[0]);
        await sleep(50);
      }

      const searchRoots = root === document || !document ? [root] : [root, document];
      for (let r = 0; r < searchRoots.length; r++) {
        const scope = searchRoots[r];
        const getVisibleMenus = () =>
          Array.from(scope.querySelectorAll('.el-cascader-menu__list, .el-select-dropdown__list')).filter((m) =>
            isElVisible(m, scope)
          );

        const menus = getVisibleMenus();
        if (menus.length === 0) continue;

        const firstItems = Array.from(menus[0].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
          (n) => !isControlDisabled(n)
        );
        const pytorchItem =
          firstItems.find((n) => /PyTorch/i.test(n.textContent || '')) ||
          firstItems.find((n) => /Miniconda|Ubuntu/i.test(n.textContent || '')) ||
          firstItems[0];
        if (pytorchItem) {
          triggerClick(pytorchItem);
          await sleep(50);
        }

        const refreshedMenus = getVisibleMenus();
        if (refreshedMenus[1]) {
          const verItems = Array.from(refreshedMenus[1].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
            (n) => !isControlDisabled(n)
          );
          if (verItems[0]) {
            triggerClick(verItems[0]);
            await sleep(50);
          }
        }

        const refreshedMenus2 = getVisibleMenus();
        if (refreshedMenus2[2]) {
          const cudaItems = Array.from(refreshedMenus2[2].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
            (n) => !isControlDisabled(n)
          );
          const preferredCuda = cudaItems.find((n) => /12\./.test(n.textContent || '')) || cudaItems[0];
          if (preferredCuda) {
            triggerClick(preferredCuda);
            await sleep(40);
          }
        }

        const latestInputs = findImageSectionInputs();
        if (latestInputs.length >= 3) {
          for (let idx = 1; idx < 3; idx++) {
            if (!(latestInputs[idx].value || '').trim()) {
              triggerClick(latestInputs[idx]);
              await sleep(60);
              const dropdowns = getVisibleMenus();
              const lastMenu = dropdowns[dropdowns.length - 1];
              if (lastMenu) {
                const optsList = Array.from(lastMenu.querySelectorAll('.el-select-dropdown__item')).filter(
                  (n) => !isControlDisabled(n)
                );
                const preferred =
                  idx === 2 ? optsList.find((n) => /12\./.test(n.textContent || '')) || optsList[0] : optsList[0];
                if (preferred) {
                  triggerClick(preferred);
                  await sleep(50);
                }
              }
            }
          }
        }
        break;
      }

      return areImageInputsFilled();
    }

    function readFooterTotalPrice(billingType) {
      const mode = BILLING_MODES[billingType || 'daily'] || BILLING_MODES.daily;
      const candidates = Array.from(root.querySelectorAll('.order-total, .order-footer, .price-total, .footer, div, span')).filter(
        (el) => !(el.closest && el.closest('#autodl-sniper-hud'))
      );

      let bestText = '';
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        TOTAL_KEYWORD_RE.lastIndex = 0;
        if (!TOTAL_KEYWORD_RE.test(txt) || txt.length > 180) continue;
        const childHasKeyword = Array.from(el.children || []).some((ch) => {
          TOTAL_KEYWORD_RE.lastIndex = 0;
          return TOTAL_KEYWORD_RE.test(ch.textContent || '');
        });
        if (!childHasKeyword) {
          bestText = txt;
          break;
        }
        if (!bestText) bestText = txt;
      }

      if (!bestText) {
        return { unitMismatch: false, price: null };
      }
      const afterKeyword = extractAfterTotalKeyword(bestText);
      if (mode.conflictFooterUnit.test(afterKeyword)) {
        return { unitMismatch: true, price: null };
      }
      const p = parseTotalOrderPrice(bestText, mode.key);
      return { unitMismatch: false, price: p };
    }

    function findCreateButton() {
      const buttons = Array.from(root.querySelectorAll('button, .el-button'));
      for (let i = 0; i < buttons.length; i++) {
        const btn = buttons[i];
        if (btn.closest && btn.closest('#autodl-sniper-hud')) continue;
        const txt = (btn.textContent || '').replace(/\s+/g, '').trim();
        if ((txt === '立即创建' || txt === '创建并开机' || txt === '确认创建') && !isControlDisabled(btn)) {
          return btn;
        }
      }
      return null;
    }

    // 返回: { status: 'INSUFFICIENT_BALANCE' | 'ORDER_ERROR' | 'CONFIRMED' | 'OK', message?: string }
    function inspectAndConfirmPostCreate() {
      const scopes = root === document || !document ? [root] : [root, document];
      for (let s = 0; s < scopes.length; s++) {
        const errMsgs = Array.from(scopes[s].querySelectorAll('.el-message--error'));
        for (let i = 0; i < errMsgs.length; i++) {
          if (!isElVisible(errMsgs[i], scopes[s])) continue;
          const errTxt = (errMsgs[i].textContent || '').trim();
          if (/(?:余额不足|请先充值)/.test(errTxt)) {
            return { status: 'INSUFFICIENT_BALANCE', message: errTxt };
          }
          if (/(?:请选择镜像|库存不足|已被抢|无可用|失败)/.test(errTxt)) {
            return { status: 'ORDER_ERROR', message: errTxt };
          }
        }

        const boxes = Array.from(scopes[s].querySelectorAll('.el-message-box, .el-dialog'));
        for (let i = 0; i < boxes.length; i++) {
          const box = boxes[i];
          if (!isElVisible(box, scopes[s])) continue;
          const content = (box.textContent || '').trim();
          if (/(?:余额不足|请先充值|去充值)/.test(content)) {
            return { status: 'INSUFFICIENT_BALANCE', message: content };
          }
          const btns = Array.from(box.querySelectorAll('button, .el-button--primary'));
          const okBtn = btns.find((b) => /^(?:确定|确认|立即创建|确认支付)$/.test((b.textContent || '').replace(/\s+/g, '').trim()));
          if (okBtn) {
            triggerClick(okBtn);
            return { status: 'CONFIRMED' };
          }
        }
      }
      return { status: 'OK' };
    }

    async function step() {
      if (stepInFlight) {
        return 'STEP_IN_FLIGHT';
      }
      stepInFlight = true;
      try {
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
          onLog('⏳ 检测到频繁提示（' + rateMsg + '），退避 ' + (state.nextDelayMs / 1000).toFixed(1) + 's 后恢复 1~2s 扫描', 'warn');
          emitState('BACKOFF_RATE_LIMIT');
          return 'BACKOFF_RATE_LIMIT';
        }

        if (hasLoadingMask()) {
          emitState('WAITING_LOADING');
          return 'WAITING_LOADING';
        }

        const bType = config.billingType && BILLING_MODES[config.billingType] ? config.billingType : 'daily';
        const billingMode = BILLING_MODES[bType];
        const unitCap = resolveUnitPriceCap(config);
        const billingLookup = findBillingOption(bType);

        if (!billingLookup.el) {
          if (billingLookup.sawAnyBillingTab) {
            onLog(
              '⚠️ 当前页面未提供【' + billingMode.fullLabel + '】计费选项（算力市场个人主机通常仅支持按量/包日/包周/包月），请切换计费方式！',
              'error'
            );
            emitState('BILLING_OPTION_UNSUPPORTED');
            return 'BILLING_OPTION_UNSUPPORTED';
          }
          onLog('等待创建实例页面加载【' + billingMode.fullLabel + '】计费选项...', 'warn');
          emitState('WAITING_LOADING');
          return 'WAITING_LOADING';
        }
        if (!isOptionActive(billingLookup.el)) {
          triggerClick(billingLookup.el);
          onLog('已自动切换计费方式为【' + billingMode.fullLabel + '】', 'info');
          const switchCode = bType === 'daily' ? 'SWITCHED_BILLING_DAILY' : 'SWITCHED_BILLING_MODE';
          emitState(switchCode);
          return switchCode;
        }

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

        if (orderedTabs.length > 0 && activeTargetIdx === -1) {
          const firstTarget = orderedTabs[0];
          triggerClick(firstTarget.el);
          state.currentRegion = firstTarget.name;
          onLog('跳过非目标区（' + (regionInfo.activeAnyRegionText || '当前区') + '） -> 切入【' + firstTarget.name + '】', 'info');
          emitState('ROTATED_REGION');
          return 'ROTATED_REGION';
        }

        // 若显卡筛选刚刚发生点击切换，等待下一拍表格异步更新后再扫描
        if (syncGpuModelFilter()) {
          onLog('已自动勾选【' + (config.gpuModel || 'RTX 4090') + '】筛选，等待列表刷新...', 'info');
          emitState('SWITCHED_GPU_FILTER');
          return 'SWITCHED_GPU_FILTER';
        }

        const rows = Array.from(root.querySelectorAll('tr.el-table__row'));
        const candidates = [];
        for (let i = 0; i < rows.length; i++) {
          const ev = evaluateHostRow(rows[i], config, true);
          if (ev.matched) {
            candidates.push({ index: i, row: rows[i], evalResult: ev });
          }
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            if (a.evalResult.unitPrice !== b.evalResult.unitPrice) {
              return a.evalResult.unitPrice - b.evalResult.unitPrice;
            }
            return b.evalResult.idle - a.evalResult.idle;
          });

          const best = candidates[0];
          const hostMeta = best.evalResult;
          onLog(
            '🎯 命中！【' +
              (state.currentRegion || '目标区') +
              ' - ' +
              hostMeta.hostName +
              '】空闲 ' +
              hostMeta.idle +
              ' 卡 | ￥' +
              hostMeta.unitPrice +
              '/' +
              billingMode.shortUnit +
              '，准备锁定 ' +
              config.requiredGpuCount +
              ' 卡！',
            'success'
          );

          const radioEl = best.row.querySelector('.el-radio, input[type="radio"]');
          triggerClick(radioEl || best.row);
          await sleep(30);

          if (!selectAndVerifyGpuAmount(config.requiredGpuCount)) {
            onLog(
              '🛑 安全中止：未能将 GPU 数量切换为 ' +
                config.requiredGpuCount +
                ' 卡（可能该主机刚被抢走或不支持该卡数），跳过！',
              'error'
            );
            emitState('ABORTED_GPU_COUNT_FAILED');
            return 'ABORTED_GPU_COUNT_FAILED';
          }
          await sleep(30);

          const imageOk = await ensureBaseImageSelected();
          if (!imageOk) {
            onLog('⚠️ 未能自动选定基础镜像，已放弃本次提交（您也可在页面手动选好一个基础镜像后继续挂机）', 'warn');
            emitState('ABORTED_IMAGE_NOT_SELECTED');
            return 'ABORTED_IMAGE_NOT_SELECTED';
          }
          await sleep(30);

          const maxTotalBudget = Number(unitCap) * Number(config.requiredGpuCount);
          const footerCheck = readFooterTotalPrice(bType);
          if (footerCheck.unitMismatch) {
            onLog('🛑 安全拦截：底部结算计费单位与所选【' + billingMode.fullLabel + '】不一致，已中止提交！', 'error');
            emitState('ABORTED_OVER_BUDGET');
            return 'ABORTED_OVER_BUDGET';
          }
          if (footerCheck.price !== null && footerCheck.price > maxTotalBudget) {
            onLog(
              '🛑 安全拦截：合计总价 ￥' + footerCheck.price.toFixed(2) + ' 超过预算上限 ￥' + maxTotalBudget.toFixed(2) + '，已中止提交！',
              'error'
            );
            emitState('ABORTED_OVER_BUDGET');
            return 'ABORTED_OVER_BUDGET';
          }

          const createBtn = findCreateButton();
          if (!createBtn) {
            onLog('⚠️ 未找到可用的“立即创建”按钮，继续扫描下一区', 'warn');
          } else {
            const orderRecord = {
              region: state.currentRegion || '目标区',
              hostName: hostMeta.hostName,
              gpuModel: config.gpuModel || 'RTX 4090',
              billingType: bType,
              billingLabel: billingMode.fullLabel,
              shortUnit: billingMode.shortUnit,
              unitPrice: hostMeta.unitPrice,
              dailyPrice: hostMeta.unitPrice,
              gpuCount: config.requiredGpuCount,
              totalPrice: footerCheck.price !== null ? footerCheck.price : hostMeta.unitPrice * config.requiredGpuCount,
              webhookSent: Boolean(config.webhookUrl)
            };
            if (!breaker.tryAcquire(orderRecord)) {
              timer.stop();
              emitState('LOCKED');
              return 'LOCKED';
            }

            triggerClick(createBtn);
            await sleep(60);
            const postCheck = inspectAndConfirmPostCreate();

            if (postCheck.status === 'INSUFFICIENT_BALANCE') {
              breaker.reset();
              timer.stop();
              onLog('🛑 下单失败：账户余额不足，已暂停挂机，请充值后重新点击【开始挂机】！', 'error');
              emitState('ABORTED_INSUFFICIENT_BALANCE');
              return 'ABORTED_INSUFFICIENT_BALANCE';
            }
            if (postCheck.status === 'ORDER_ERROR') {
              breaker.reset();
              onLog('⚠️ 提交被拒（' + (postCheck.message || '库存变动') + '），已自动解锁继续扫描下一区', 'warn');
              emitState('ORDER_REJECTED_RETRY');
              return 'ORDER_REJECTED_RETRY';
            }

            timer.stop();
            setTimeout(inspectAndConfirmPostCreate, 350);

            onLog(
              '🎉 已下单开机占卡！【' +
                orderRecord.region +
                ' - ' +
                orderRecord.hostName +
                '】' +
                orderRecord.gpuCount +
                'x ' +
                orderRecord.gpuModel +
                ' ' +
                orderRecord.billingLabel +
                '（单卡 ￥' +
                orderRecord.unitPrice +
                '/' +
                orderRecord.shortUnit +
                '）',
              'success'
            );
            onSuccess(orderRecord);
            emitState('ORDERED');
            return 'ORDERED';
          }
        }

        if (orderedTabs.length > 0) {
          const nextIdx = (activeTargetIdx + 1) % orderedTabs.length;
          const nextTab = orderedTabs[nextIdx];
          triggerClick(nextTab.el);
          state.currentRegion = nextTab.name;
          onLog(
            '[' +
              state.pollCount +
              '] ' +
              (orderedTabs[activeTargetIdx] ? orderedTabs[activeTargetIdx].name : '当前区') +
              ' 无达标 ' +
              config.requiredGpuCount +
              'x ' +
              (config.gpuModel || 'RTX 4090') +
              ' -> 切【' +
              nextTab.name +
              '】',
            'info'
          );
          emitState('ROTATED_REGION');
          return 'ROTATED_REGION';
        }

        emitState('NO_TARGET_REGION_TABS');
        return 'NO_TARGET_REGION_TABS';
      } finally {
        stepInFlight = false;
      }
    }

    const timer = createWorkerTimer(step);

    function start() {
      if (breaker.isLocked()) {
        onLog('🔒 防重复下单锁已激活，如需再次抢卡请先点【重置防重锁】', 'warn');
        emitState('LOCKED');
        return;
      }
      onLog(
        '🚀 启动 1~2s 高速轮询：[' +
          config.targetRegions.join(' / ') +
          '] 同机 >=' +
          config.requiredGpuCount +
          ' 张 RTX 4090，包日 <=' +
          config.maxDailyUnitPrice +
          ' 元',
        'info'
      );
      timer.start(() => state.nextDelayMs);
      emitState('RUNNING');
      step();
    }

    function stop() {
      timer.stop();
      onLog('⏸ 已暂停挂机轮询', 'info');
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

  // === Task 3: 声光/桌面/跨域 Webhook 强提醒器、右上角 HUD 面板与跨页成功横幅 ===

  function getGmXhr() {
    if (typeof GM_xmlhttpRequest === 'function') return GM_xmlhttpRequest;
    if (typeof window !== 'undefined' && typeof window.GM_xmlhttpRequest === 'function') {
      return window.GM_xmlhttpRequest;
    }
    return null;
  }

  function sendWebhookPush(webhookUrl, title, text) {
    const url = String(webhookUrl || '').trim();
    if (!url) return;
    try {
      const gmXhr = getGmXhr();
      const fullMsg = title + '\n' + text;
      if (/api\.day\.app/i.test(url)) {
        const barkTarget = url.replace(/\/+$/, '') + '/' + encodeURIComponent(title) + '/' + encodeURIComponent(text);
        if (gmXhr) {
          gmXhr({ method: 'GET', url: barkTarget });
        } else if (typeof fetch === 'function') {
          fetch(barkTarget).catch(() => {});
        }
        return;
      }

      let payload = { text: fullMsg, content: fullMsg };
      if (/feishu\.cn|larksuite\.com/i.test(url)) {
        payload = { msg_type: 'text', content: { text: fullMsg } };
      } else if (/dingtalk\.com|weixin\.qq\.com/i.test(url)) {
        payload = { msgtype: 'text', text: { content: fullMsg } };
      } else if (/ftqq\.com/i.test(url)) {
        payload = { title, desp: text };
      }
      const bodyStr = JSON.stringify(payload);

      // 优先使用油猴 GM_xmlhttpRequest 绕过飞书/钉钉/企业微信浏览器 CORS 预检拦截
      if (gmXhr) {
        gmXhr({
          method: 'POST',
          url,
          headers: { 'Content-Type': 'application/json' },
          data: bodyStr
        });
      } else if (typeof fetch === 'function') {
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: bodyStr
        }).catch(() => {});
      }
    } catch (_) {}
  }

  function createAlarmNotifier(options) {
    const opts = options || {};
    const silentAudio = Boolean(opts.silentAudio);
    let audioCtx = null;
    let alarming = false;
    let beepTimer = null;
    let titleTimer = null;
    let originalTitle = typeof document !== 'undefined' ? document.title : 'AutoDL';

    function unlockAudio() {
      if (silentAudio || typeof window === 'undefined') return;
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (Ctx && !audioCtx) {
          audioCtx = new Ctx();
        }
        if (audioCtx && audioCtx.state === 'suspended') {
          audioCtx.resume();
        }
      } catch (_) {}
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
          Notification.requestPermission().catch(() => {});
        }
      } catch (_) {}
    }

    function playChime() {
      if (silentAudio || typeof window === 'undefined') return;
      try {
        const Ctx = window.AudioContext || window.webkitAudioContext;
        if (!Ctx) return;
        if (!audioCtx) audioCtx = new Ctx();
        if (audioCtx.state === 'suspended') audioCtx.resume();

        const notes = [880, 1174.66, 1318.51];
        const now = audioCtx.currentTime;
        notes.forEach((freq, idx) => {
          const osc = audioCtx.createOscillator();
          const gain = audioCtx.createGain();
          osc.type = 'triangle';
          osc.frequency.setValueAtTime(freq, now + idx * 0.16);
          gain.gain.setValueAtTime(0.22, now + idx * 0.16);
          gain.gain.exponentialRampToValueAtTime(0.001, now + idx * 0.16 + 0.15);
          osc.connect(gain);
          gain.connect(audioCtx.destination);
          osc.start(now + idx * 0.16);
          osc.stop(now + idx * 0.16 + 0.16);
        });
      } catch (_) {}
    }

    function fireSystemNotification(title, body) {
      try {
        if (typeof GM_notification === 'function') {
          GM_notification({ title, text: body, timeout: 15000 });
          return;
        }
      } catch (_) {}
      try {
        if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
          new Notification(title, { body, requireInteraction: true });
        }
      } catch (_) {}
    }

    function startAlarm(summaryText, webhookUrl) {
      const title = '🎉 AutoDL 同机 2x RTX 4090 已抢到并开机！';
      const detail = summaryText || '已自动选择包日 + 2卡 + 官方基础镜像创建开机，请尽快上机检查！';
      stopAlarm();
      alarming = true;
      if (typeof document !== 'undefined') {
        const curTitle = document.title || 'AutoDL';
        if (curTitle.indexOf('已抢到') === -1) {
          originalTitle = curTitle;
        }
      }

      playChime();
      beepTimer = setInterval(playChime, 1800);

      let toggle = false;
      titleTimer = setInterval(() => {
        if (typeof document !== 'undefined') {
          toggle = !toggle;
          document.title = toggle ? '【🎉已抢到 2x4090！】' : originalTitle;
        }
      }, 700);

      if (!silentAudio) {
        fireSystemNotification(title, detail);
      }
      if (webhookUrl) {
        sendWebhookPush(webhookUrl, title, detail);
      }
    }

    function stopAlarm() {
      alarming = false;
      if (beepTimer !== null) {
        clearInterval(beepTimer);
        beepTimer = null;
      }
      if (titleTimer !== null) {
        clearInterval(titleTimer);
        titleTimer = null;
      }
      if (typeof document !== 'undefined' && originalTitle) {
        document.title = originalTitle;
      }
    }

    return {
      unlockAudio,
      playChime,
      startAlarm,
      stopAlarm,
      isAlarming: () => alarming
    };
  }

  function mountHudPanel(container, options) {
    const opts = options || {};
    const hostContainer = container || (typeof document !== 'undefined' ? document.body : null);
    const engineRoot = opts.root || (typeof document !== 'undefined' ? document : null);
    const cfgStore = opts.configStorage || (typeof window !== 'undefined' ? window.localStorage : null);
    const lockStore = opts.lockStorage || (typeof window !== 'undefined' ? window.sessionStorage : null);

    let config = loadSavedConfig(cfgStore);
    const breaker = opts.breaker || createCircuitBreaker(lockStore);
    const notifier = opts.notifier || createAlarmNotifier({ silentAudio: Boolean(opts.silentAudio) });

    const existing = hostContainer.querySelector('#autodl-sniper-hud');
    if (existing) existing.remove();

    const logs = [];
    const hud = document.createElement('div');
    hud.id = 'autodl-sniper-hud';
    hud.style.cssText =
      'position:fixed;top:16px;right:16px;width:328px;z-index:2147483640;background:#111827;color:#f9fafb;border-radius:12px;box-shadow:0 12px 28px rgba(0,0,0,0.38);font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;font-size:12px;border:1px solid #374151;overflow:hidden;';

    hud.innerHTML =
      '<div style="background:#1f2937;padding:10px 14px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #374151">' +
        '<div style="font-weight:700;font-size:13px;display:flex;align-items:center;gap:6px"><span>🎯 2x4090 包日抢卡器</span><span data-role="badge" style="font-size:11px;padding:2px 7px;border-radius:99px;background:#374151;color:#d1d5db;font-weight:600">待命</span></div>' +
        '<button type="button" data-action="toggle-fold" style="background:transparent;border:none;color:#9ca3af;cursor:pointer;font-size:13px;padding:2px 6px">收起</button>' +
      '</div>' +
      '<div data-role="body" style="padding:12px 14px">' +
        '<div style="margin-bottom:8px;color:#9ca3af;display:flex;justify-content:space-between">' +
          '<span>当前大区：<strong data-role="cur-region" style="color:#60a5fa">-</strong></span>' +
          '<span>扫描轮次：<strong data-role="poll-count" style="color:#f3f4f6">0</strong></span>' +
        '</div>' +
        '<div style="margin-bottom:8px">' +
          '<label style="display:block;color:#9ca3af;margin-bottom:3px">轮询大区（仅盯有 4090 的四区，逗号分隔）</label>' +
          '<input data-field="targetRegions" type="text" value="' + escapeHtml(config.targetRegions.join(', ')) + '" style="width:100%;box-sizing:border-box;padding:5px 8px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
        '</div>' +
        '<div style="display:flex;gap:8px;margin-bottom:8px">' +
          '<div style="flex:1">' +
            '<label style="display:block;color:#9ca3af;margin-bottom:3px">单卡包日上限(元)</label>' +
            '<input data-field="maxDailyUnitPrice" type="number" min="1" max="500" step="0.5" value="' + escapeHtml(config.maxDailyUnitPrice) + '" style="width:100%;box-sizing:border-box;padding:5px 8px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
          '</div>' +
          '<div style="flex:1">' +
            '<label style="display:block;color:#9ca3af;margin-bottom:3px">间隔范围(秒)</label>' +
            '<div style="display:flex;gap:4px;align-items:center">' +
              '<input data-field="minSec" type="number" min="0.5" max="30" step="0.5" value="' + escapeHtml((config.minIntervalMs / 1000).toFixed(1)) + '" style="width:50%;box-sizing:border-box;padding:5px 4px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
              '<span>~</span>' +
              '<input data-field="maxSec" type="number" min="0.5" max="30" step="0.5" value="' + escapeHtml((config.maxIntervalMs / 1000).toFixed(1)) + '" style="width:50%;box-sizing:border-box;padding:5px 4px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
            '</div>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:8px">' +
          '<label style="display:flex;align-items:center;gap:5px;cursor:pointer;color:#d1d5db"><input data-field="allow4090D" type="checkbox" ' + (config.allow4090D ? 'checked' : '') + ' />允许 RTX 4090D</label>' +
          '<span style="color:#fbbf24;font-size:11px">同机固定抢 2 卡(总上限 <span data-role="total-cap">' + escapeHtml(config.maxDailyUnitPrice * 2) + '</span>元)</span>' +
        '</div>' +
        '<div style="margin-bottom:10px">' +
          '<input data-field="webhookUrl" type="text" placeholder="可选 Webhook(飞书/钉钉/企微/Bark/Server酱)" value="' + escapeHtml(config.webhookUrl) + '" style="width:100%;box-sizing:border-box;padding:5px 8px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:11px" />' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:8px">' +
          '<button type="button" data-action="toggle-run" style="flex:1.4;background:#10b981;color:#fff;border:none;padding:7px 0;border-radius:6px;cursor:pointer;font-weight:700;font-size:12px">🚀 开始挂机</button>' +
          '<button type="button" data-action="save-config" style="flex:1;background:#2563eb;color:#fff;border:none;padding:7px 0;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px">💾 保存配置</button>' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:10px">' +
          '<button type="button" data-action="test-alarm" style="flex:1;background:#374151;color:#e5e7eb;border:none;padding:5px 0;border-radius:6px;cursor:pointer;font-size:11px">🔔 试听/停铃</button>' +
          '<button type="button" data-action="reset-lock" style="flex:1;background:#374151;color:#fca5a5;border:none;padding:5px 0;border-radius:6px;cursor:pointer;font-size:11px">🔓 重置防重锁</button>' +
        '</div>' +
        '<div data-role="log-box" style="background:#030712;border:1px solid #1f2937;border-radius:6px;padding:7px 8px;height:118px;overflow-y:auto;font-family:Consolas,monospace;font-size:11px;line-height:1.45;color:#9ca3af"></div>' +
      '</div>';

    hostContainer.appendChild(hud);

    const badgeEl = hud.querySelector('[data-role="badge"]');
    const curRegionEl = hud.querySelector('[data-role="cur-region"]');
    const pollCountEl = hud.querySelector('[data-role="poll-count"]');
    const totalCapEl = hud.querySelector('[data-role="total-cap"]');
    const logBoxEl = hud.querySelector('[data-role="log-box"]');
    const toggleRunBtn = hud.querySelector('[data-action="toggle-run"]');
    const bodyEl = hud.querySelector('[data-role="body"]');
    const foldBtn = hud.querySelector('[data-action="toggle-fold"]');

    function appendLog(msg, level) {
      const now = new Date();
      const ts =
        String(now.getHours()).padStart(2, '0') +
        ':' +
        String(now.getMinutes()).padStart(2, '0') +
        ':' +
        String(now.getSeconds()).padStart(2, '0');
      const colorMap = {
        info: '#9ca3af',
        warn: '#fbbf24',
        error: '#f87171',
        success: '#34d399'
      };
      logs.push({ ts, msg, color: colorMap[level] || '#9ca3af' });
      if (logs.length > 40) logs.shift();
      logBoxEl.innerHTML = logs
        .map((item) => '<div style="color:' + item.color + '">[' + item.ts + '] ' + escapeHtml(item.msg) + '</div>')
        .join('');
      logBoxEl.scrollTop = logBoxEl.scrollHeight;
    }

    const engine = createSniperEngine({
      root: engineRoot,
      config,
      breaker,
      onLog: appendLog,
      onSuccess: (rec) => {
        const summary =
          '大区：' +
          rec.region +
          ' | 主机：' +
          rec.hostName +
          ' | ' +
          rec.gpuCount +
          'x RTX 4090 包日（单价 ￥' +
          rec.dailyPrice +
          '/日，合计 ￥' +
          rec.totalPrice +
          '）已直接开机占卡！';
        notifier.startAlarm(summary, config.webhookUrl);
      },
      onStateChange: (st) => {
        pollCountEl.textContent = String(st.pollCount || 0);
        if (st.currentRegion) {
          curRegionEl.textContent = st.currentRegion;
        }
        if (st.locked || st.lastAction === 'ORDERED') {
          badgeEl.textContent = '🎉 已锁单';
          badgeEl.style.background = '#059669';
          badgeEl.style.color = '#fff';
          toggleRunBtn.textContent = '🔒 已抢成停机';
          toggleRunBtn.style.background = '#4b5563';
        } else if (st.running) {
          badgeEl.textContent = st.lastAction === 'BACKOFF_RATE_LIMIT' ? '⏳ 退避中' : '⚡ 轮询中';
          badgeEl.style.background = st.lastAction === 'BACKOFF_RATE_LIMIT' ? '#d97706' : '#2563eb';
          badgeEl.style.color = '#fff';
          toggleRunBtn.textContent = '⏸ 暂停挂机';
          toggleRunBtn.style.background = '#dc2626';
        } else {
          badgeEl.textContent = '待命';
          badgeEl.style.background = '#374151';
          badgeEl.style.color = '#d1d5db';
          toggleRunBtn.textContent = '🚀 开始挂机';
          toggleRunBtn.style.background = '#10b981';
        }
      }
    });

    function collectFormConfig() {
      const regStr = hud.querySelector('[data-field="targetRegions"]').value || '';
      const regions = regStr
        .split(/[,，、\/]+/)
        .map((s) => s.trim())
        .filter(Boolean);
      const priceVal = parseFloat(hud.querySelector('[data-field="maxDailyUnitPrice"]').value);
      const minSec = parseFloat(hud.querySelector('[data-field="minSec"]').value);
      const maxSec = parseFloat(hud.querySelector('[data-field="maxSec"]').value);
      const allow4090D = Boolean(hud.querySelector('[data-field="allow4090D"]').checked);
      const webhookUrl = (hud.querySelector('[data-field="webhookUrl"]').value || '').trim();

      return Object.assign({}, config, {
        targetRegions: regions.length > 0 ? regions : Array.from(DEFAULT_CONFIG.targetRegions),
        maxDailyUnitPrice: Number.isFinite(priceVal) && priceVal > 0 ? priceVal : 50,
        minIntervalMs: Number.isFinite(minSec) && minSec >= 0.4 ? Math.round(minSec * 1000) : 1000,
        maxIntervalMs:
          Number.isFinite(maxSec) && maxSec >= (Number.isFinite(minSec) ? minSec : 1)
            ? Math.round(maxSec * 1000)
            : Math.max(2000, Number.isFinite(minSec) ? Math.round(minSec * 1000) : 2000),
        allow4090D,
        webhookUrl
      });
    }

    hud.querySelector('[data-action="save-config"]').addEventListener('click', () => {
      config = collectFormConfig();
      saveConfigToStorage(config, cfgStore);
      engine.updateConfig(config);
      totalCapEl.textContent = String(config.maxDailyUnitPrice * config.requiredGpuCount);
      appendLog(
        '✅ 配置已保存：四区=[' +
          config.targetRegions.join('/') +
          ']，包日上限=' +
          config.maxDailyUnitPrice +
          '元，间隔=' +
          (config.minIntervalMs / 1000).toFixed(1) +
          '~' +
          (config.maxIntervalMs / 1000).toFixed(1) +
          's',
        'success'
      );
    });

    toggleRunBtn.addEventListener('click', () => {
      notifier.unlockAudio();
      if (engine.getState().running) {
        engine.stop();
      } else {
        config = collectFormConfig();
        saveConfigToStorage(config, cfgStore);
        engine.updateConfig(config);
        totalCapEl.textContent = String(config.maxDailyUnitPrice * config.requiredGpuCount);
        engine.start();
      }
    });

    hud.querySelector('[data-action="test-alarm"]').addEventListener('click', () => {
      notifier.unlockAudio();
      if (notifier.isAlarming()) {
        notifier.stopAlarm();
        appendLog('🔕 已停止响铃提醒', 'info');
      } else {
        config = collectFormConfig();
        notifier.startAlarm('【试听演练】重庆A区 - 模拟主机 2x RTX 4090 包日 ￥48/日 已开机！', config.webhookUrl);
        appendLog('🔔 正在试听响铃' + (config.webhookUrl ? '（已同步发送测试 Webhook）' : '') + '，再点一次即可静音', 'info');
      }
    });

    function resetLock() {
      notifier.stopAlarm();
      breaker.reset();
      engine.stop();
      appendLog('🔓 已重置防重复下单锁，可重新开始挂机', 'info');
    }

    hud.querySelector('[data-action="reset-lock"]').addEventListener('click', resetLock);

    let folded = false;
    foldBtn.addEventListener('click', () => {
      folded = !folded;
      bodyEl.style.display = folded ? 'none' : 'block';
      foldBtn.textContent = folded ? '展开' : '收起';
    });

    appendLog('就绪：请确认账户余额 >= 100 元后点击【开始挂机】', 'info');
    if (breaker.isLocked()) {
      const rec = breaker.getRecord();
      appendLog(
        '🔒 已有抢单锁记录（' + (rec ? rec.region + ' ' + rec.hostName : '已下单') + '），如需再抢一台请点【重置防重锁】',
        'warn'
      );
    }

    return {
      element: hud,
      engine,
      notifier,
      breaker,
      resetLock,
      getConfig: () => Object.assign({}, config),
      destroy: () => {
        engine.stop();
        notifier.stopAlarm();
        hud.remove();
      }
    };
  }

  function mountInstanceSuccessRelay(container, options) {
    const opts = options || {};
    const hostContainer = container || (typeof document !== 'undefined' ? document.body : null);
    const breaker = opts.breaker || createCircuitBreaker();
    const notifier = opts.notifier || createAlarmNotifier({ silentAudio: Boolean(opts.silentAudio) });
    const cfg = loadSavedConfig(opts.configStorage);

    const record = breaker.getRecord();
    if (!record || record.acknowledged) {
      return null;
    }

    const old = hostContainer.querySelector('#autodl-sniper-success-banner');
    if (old) old.remove();

    const banner = document.createElement('div');
    banner.id = 'autodl-sniper-success-banner';
    banner.style.cssText =
      'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483645;background:#065f46;color:#ecfdf5;padding:14px 22px;border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,0.35);border:2px solid #34d399;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;display:flex;align-items:center;gap:16px;max-width:90vw;';

    const summary =
      '【' +
      (record.region || '目标大区') +
      ' - ' +
      (record.hostName || '目标主机') +
      '】 ' +
      (record.gpuCount || 2) +
      'x RTX 4090 包日（单价 ￥' +
      record.dailyPrice +
      '/日，合计 ￥' +
      record.totalPrice +
      '）已自动创建并正在开机占卡！';

    banner.innerHTML =
      '<div style="font-size:13px;line-height:1.5">' +
        '<div style="font-weight:700;font-size:15px;margin-bottom:2px">🎉 双卡 RTX 4090 抢卡成功并已开机占卡！</div>' +
        '<div>' + escapeHtml(summary) + '</div>' +
      '</div>' +
      '<button type="button" data-action="ack-order" style="background:#10b981;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;font-weight:700;white-space:nowrap;font-size:13px">我知道了（停止响铃）</button>';

    hostContainer.appendChild(banner);
    // 若在 /create 下单瞬间已发送过一次 Webhook，跨页接力只启动本地持续响铃，避免重复推两次通知
    const relayWebhook = record.webhookSent ? '' : cfg.webhookUrl;
    notifier.startAlarm(summary, relayWebhook);

    banner.querySelector('[data-action="ack-order"]').addEventListener('click', () => {
      notifier.stopAlarm();
      breaker.acknowledge();
      banner.remove();
    });

    return { element: banner, notifier };
  }

  function transitionToInstanceRelay(container, hudController, options) {
    if (hudController && typeof hudController.destroy === 'function') {
      hudController.destroy();
    }
    return mountInstanceSuccessRelay(container, options);
  }

  let activeHudController = null;
  function bootForCurrentUrl() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return;
    const path = window.location.pathname || '';
    if (path.indexOf('/create') === 0) {
      if (!document.getElementById('autodl-sniper-hud')) {
        activeHudController = mountHudPanel(document.body);
      }
    } else if (path.indexOf('/console/instance') === 0) {
      const prevHud = activeHudController;
      activeHudController = null;
      transitionToInstanceRelay(document.body, prevHud);
    }
  }

  const exported = {
    STORAGE_LOCK_KEY,
    STORAGE_CONFIG_KEY,
    BILLING_MODES,
    DEFAULT_PRICE_CAPS,
    DEFAULT_CONFIG,
    loadSavedConfig,
    saveConfigToStorage,
    matchTargetRegion,
    matchGpuModel,
    parseIdleGpuCount,
    parsePriceByBilling,
    parseDailyPrice,
    parseTotalOrderPrice,
    evaluateHostRow,
    createCircuitBreaker,
    computeJitterDelay,
    createWorkerTimer,
    createSniperEngine,
    createAlarmNotifier,
    mountHudPanel,
    mountInstanceSuccessRelay,
    transitionToInstanceRelay,
    bootForCurrentUrl
  };

  if (typeof window !== 'undefined') {
    window.__AUTODL_SNIPER__ = exported;
    if (!window.__AUTODL_SNIPER_TEST_MODE__) {
      bootForCurrentUrl();
      let lastHref = window.location.href;
      setInterval(() => {
        if (window.location.href !== lastHref) {
          lastHref = window.location.href;
          bootForCurrentUrl();
        }
      }, 800);
    }
  }
})();
