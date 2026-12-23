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
      const idx = normalized.indexOf(region);
      if (idx !== -1) {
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
    // 排除类似 2027/03/01 或 2027-03-01 的日期片段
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
    // 必须明确带有 /日 或 /天 单位，严防把按量 ￥2.48/时 误判为 <= 50 元包日卡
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
    createCircuitBreaker
  };

  if (typeof window !== 'undefined') {
    window.__AUTODL_SNIPER__ = exported;
  }
})();
