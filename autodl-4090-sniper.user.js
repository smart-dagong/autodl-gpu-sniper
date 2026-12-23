// ==UserScript==
// @name         AutoDL 智能多卡监控与自动抢卡助手 (可视化配置版)
// @namespace    https://www.autodl.com/
// @version      2.1.0
// @description  在 AutoDL 创建实例页可视化点选目标大区、显卡型号(4090/5090/3090/A100/H800等)、同机卡数、单卡上限、轮询间隔及计费方式(按量/包日/包周/包月/包年)，自动选基础镜像下单开机占卡并持续响铃/Webhook提醒
// @author       AutoDL GPU Sniper
// @match        https://www.autodl.com/*
// @match        https://autodl.com/*
// @grant        GM_notification
// @grant        GM_xmlhttpRequest
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const STORAGE_LOCK_KEY = '__AUTODL_4090_SNIPER_ORDER_LOCK__';
  const STORAGE_CONFIG_KEY = '__AUTODL_4090_SNIPER_CONFIG_V1__';
  const STORAGE_QUOTA_KEY = '__AUTODL_SNIPER_QUOTA_LEDGER_V1__';
  const STORAGE_TAB_REGIONS_KEY = '__AUTODL_SNIPER_TAB_REGIONS_V1__';
  const BROADCAST_CHANNEL_NAME = '__AUTODL_SNIPER_SYNC_V1__';

  const PRICE_NUM_CAPTURE = '(?<![\\d.,])(\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?)(?![\\d,])';

  const BILLING_MODES = Object.freeze({
    payg: Object.freeze({
      key: 'payg',
      label: '按量',
      fullLabel: '按量计费',
      unitText: '元/时',
      shortUnit: '时',
      defaultCap: 3.5,
      tabPattern: /^(?:按量计费|按量付费|按量)(?:特惠|优惠|推荐|[\(（].*|\d.*)?$/,
      priceRegex: new RegExp('(?:￥|¥|RMB)?\\s*' + PRICE_NUM_CAPTURE + '\\s*(?:元)?\\s*\\/\\s*(?:时|小时)', 'i'),
      conflictFooterUnit: /\/\s*(?:日|天|周|月|年)/
    }),
    daily: Object.freeze({
      key: 'daily',
      label: '包日',
      fullLabel: '包日',
      unitText: '元/日',
      shortUnit: '日',
      defaultCap: 50,
      tabPattern: /^(?:包日|按天|包天)(?:特惠|优惠|推荐|[\(（].*|\d.*)?$/,
      priceRegex: new RegExp('(?:￥|¥|RMB)?\\s*' + PRICE_NUM_CAPTURE + '\\s*(?:元)?\\s*\\/\\s*(?:日|天)', 'i'),
      conflictFooterUnit: /\/\s*(?:时|小时|周|月|年)/
    }),
    weekly: Object.freeze({
      key: 'weekly',
      label: '包周',
      fullLabel: '包周',
      unitText: '元/周',
      shortUnit: '周',
      defaultCap: 320,
      tabPattern: /^(?:包周|按周)(?:特惠|优惠|推荐|[\(（].*|\d.*)?$/,
      priceRegex: new RegExp('(?:￥|¥|RMB)?\\s*' + PRICE_NUM_CAPTURE + '\\s*(?:元)?\\s*\\/\\s*周', 'i'),
      conflictFooterUnit: /\/\s*(?:时|小时|日|天|月|年)/
    }),
    monthly: Object.freeze({
      key: 'monthly',
      label: '包月',
      fullLabel: '包月',
      unitText: '元/月',
      shortUnit: '月',
      defaultCap: 1300,
      tabPattern: /^(?:包月|按月)(?:特惠|优惠|推荐|[\(（].*|\d.*)?$/,
      priceRegex: new RegExp('(?:￥|¥|RMB)?\\s*' + PRICE_NUM_CAPTURE + '\\s*(?:元)?\\s*\\/\\s*月', 'i'),
      conflictFooterUnit: /\/\s*(?:时|小时|日|天|周|年)/
    }),
    yearly: Object.freeze({
      key: 'yearly',
      label: '包年',
      fullLabel: '包年',
      unitText: '元/年',
      shortUnit: '年',
      defaultCap: 14000,
      tabPattern: /^(?:(?:包年|按年)(?:特惠|优惠|推荐|[\(（].*|\d.*)?|(?:1年|12个月)(?:特惠|优惠|推荐|[\(（].*|[\d.]+折)?)$/,
      priceRegex: new RegExp('(?:￥|¥|RMB)?\\s*' + PRICE_NUM_CAPTURE + '\\s*(?:元)?\\s*\\/\\s*年', 'i'),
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

  function normalizeGpuQuotaKey(gpuModel) {
    return String(gpuModel || 'RTX 4090')
      .trim()
      .replace(/\s+/g, ' ')
      .replace(/(\d)\s+(D|Ti|SUPER|S|G|M|XT|XTX|NVL)$/i, '$1$2')
      .toUpperCase();
  }

  function normalizeGpuTargets(rawConfig) {
    const cfg = rawConfig || {};
    const bType = cfg.billingType && BILLING_MODES[cfg.billingType] ? cfg.billingType : 'daily';
    const fallbackCap = resolveUnitPriceCap(cfg);

    if (Array.isArray(cfg.gpuTargets) && cfg.gpuTargets.length > 0) {
      return cfg.gpuTargets
        .map((r, idx) => {
          if (!r || typeof r !== 'object') return null;
          const model = String(r.gpuModel || 'RTX 4090').trim() || 'RTX 4090';
          const count = Math.max(1, Math.round(Number(r.requiredGpuCount) || 1));
          const orderLimit = Math.max(1, Math.round(Number(r.targetOrderCount) || 1));
          const caps = Object.assign({}, DEFAULT_PRICE_CAPS, r.priceCapByBilling || {});
          let unitCap = fallbackCap;
          if (r.maxUnitPrice !== undefined && Number.isFinite(Number(r.maxUnitPrice)) && Number(r.maxUnitPrice) > 0) {
            unitCap = Number(r.maxUnitPrice);
          } else if (r.priceCapByBilling && Number.isFinite(Number(r.priceCapByBilling[bType])) && Number(r.priceCapByBilling[bType]) > 0) {
            unitCap = Number(r.priceCapByBilling[bType]);
          }
          caps[bType] = unitCap;
          return {
            id: String(r.id || 'rule-' + (idx + 1)),
            enabled: r.enabled !== false,
            gpuModel: model,
            requiredGpuCount: count,
            targetOrderCount: orderLimit,
            maxUnitPrice: unitCap,
            priceCapByBilling: caps,
            allow4090D: Boolean(r.allow4090D)
          };
        })
        .filter(Boolean);
    }

    const singleCaps = Object.assign({}, DEFAULT_PRICE_CAPS, cfg.priceCapByBilling || {});
    singleCaps[bType] = fallbackCap;
    return [
      {
        id: 'rule-1',
        enabled: true,
        gpuModel: String(cfg.gpuModel || 'RTX 4090').trim() || 'RTX 4090',
        requiredGpuCount: Math.max(1, Math.round(Number(cfg.requiredGpuCount) || 2)),
        targetOrderCount: Math.max(1, Math.round(Number(cfg.targetOrderCount) || 1)),
        maxUnitPrice: fallbackCap,
        priceCapByBilling: singleCaps,
        allow4090D: Boolean(cfg.allow4090D)
      }
    ];
  }

  function createMultiTabQuotaCoordinator(options) {
    const opts = options || {};
    const store = opts.storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const tabId = String(opts.tabId || 'T' + Math.random().toString(36).slice(2, 6).toUpperCase());
    const subscribers = new Set();

    let customChannel = opts.channel || null;
    let unsubCustomChannel = null;
    let nativeBc = null;

    function notifySubscribers(msg) {
      subscribers.forEach((fn) => {
        try {
          fn(msg);
        } catch (_) {}
      });
    }

    if (customChannel && typeof customChannel.subscribe === 'function') {
      unsubCustomChannel = customChannel.subscribe((msg) => notifySubscribers(msg));
    } else if (!opts.storage && typeof BroadcastChannel !== 'undefined') {
      try {
        nativeBc = new BroadcastChannel(BROADCAST_CHANNEL_NAME);
        nativeBc.onmessage = function (ev) {
          if (ev && ev.data && ev.data.senderTabId !== tabId) {
            notifySubscribers(ev.data);
          }
        };
      } catch (_) {
        nativeBc = null;
      }
    }

    function onWindowStorage(ev) {
      if (!ev) return;
      if (ev.key === STORAGE_QUOTA_KEY) {
        notifySubscribers({ type: 'STORAGE_QUOTA_SYNC', senderTabId: 'external' });
      } else if (ev.key === STORAGE_CONFIG_KEY) {
        notifySubscribers({ type: 'SHARED_CONFIG_UPDATED', senderTabId: 'external' });
      }
    }
    if (!opts.storage && typeof window !== 'undefined' && window.addEventListener) {
      window.addEventListener('storage', onWindowStorage);
    }

    function broadcast(payload) {
      const msg = Object.assign({ senderTabId: tabId, ts: Date.now() }, payload || {});
      if (customChannel && typeof customChannel.postMessage === 'function') {
        customChannel.postMessage(msg);
      } else if (nativeBc) {
        try {
          nativeBc.postMessage(msg);
        } catch (_) {}
      }
    }

    function getLedger() {
      if (!store) return { byGpu: {} };
      try {
        const raw = store.getItem(STORAGE_QUOTA_KEY);
        if (!raw) return { byGpu: {} };
        const parsed = JSON.parse(raw);
        if (!parsed || typeof parsed !== 'object' || typeof parsed.byGpu !== 'object') {
          return { byGpu: {} };
        }
        return parsed;
      } catch (_) {
        return { byGpu: {} };
      }
    }

    function saveLedger(ledger) {
      if (!store) return;
      try {
        ledger.updatedAt = Date.now();
        store.setItem(STORAGE_QUOTA_KEY, JSON.stringify(ledger));
      } catch (_) {}
    }

    function getClaimedCount(gpuModel) {
      const key = normalizeGpuQuotaKey(gpuModel);
      const ledger = getLedger();
      const entry = ledger.byGpu[key];
      return entry && Number.isFinite(Number(entry.claimedCount)) ? Number(entry.claimedCount) : 0;
    }

    function isRuleSatisfied(rule) {
      if (!rule || rule.enabled === false) return true;
      const limit = Math.max(1, Math.round(Number(rule.targetOrderCount) || 1));
      return getClaimedCount(rule.gpuModel) >= limit;
    }

    function getRemainingRules(rules) {
      return (rules || []).filter((r) => r && r.enabled !== false && !isRuleSatisfied(r));
    }

    function tryClaimQuota(rule, orderMeta) {
      const key = normalizeGpuQuotaKey(rule.gpuModel);
      const limit = Math.max(1, Math.round(Number(rule.targetOrderCount) || 1));
      const ledger = getLedger();
      const entry = ledger.byGpu[key] || { gpuModel: rule.gpuModel, claimedCount: 0, orders: [] };
      const curCount = Number(entry.claimedCount) || 0;

      if (curCount >= limit) {
        return { ok: false, claimedCount: curCount };
      }

      const orderId = tabId + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6);
      const record = Object.assign(
        {
          orderId,
          ownerTabId: tabId,
          lockedAt: Date.now(),
          acknowledged: false
        },
        orderMeta || {}
      );
      entry.gpuModel = rule.gpuModel;
      entry.claimedCount = curCount + 1;
      entry.orders = Array.isArray(entry.orders) ? entry.orders : [];
      entry.orders.push(record);
      ledger.byGpu[key] = entry;
      saveLedger(ledger);

      const evt = {
        type: 'QUOTA_CLAIMED',
        gpuModel: rule.gpuModel,
        gpuKey: key,
        claimedCount: entry.claimedCount,
        targetOrderCount: limit,
        record
      };
      broadcast(evt);
      notifySubscribers(Object.assign({ senderTabId: tabId, isLocal: true }, evt));
      return { ok: true, orderId, claimedCount: entry.claimedCount, record };
    }

    function rollbackClaim(gpuModel, orderId) {
      const key = normalizeGpuQuotaKey(gpuModel);
      const ledger = getLedger();
      const entry = ledger.byGpu[key];
      if (!entry) return;
      if (Array.isArray(entry.orders) && orderId) {
        const beforeLen = entry.orders.length;
        entry.orders = entry.orders.filter((o) => o && o.orderId !== orderId);
        if (entry.orders.length < beforeLen) {
          entry.claimedCount = Math.max(0, (Number(entry.claimedCount) || 1) - 1);
        }
      } else {
        entry.claimedCount = Math.max(0, (Number(entry.claimedCount) || 1) - 1);
      }
      ledger.byGpu[key] = entry;
      saveLedger(ledger);
      const evt = { type: 'QUOTA_ROLLBACK', gpuModel, gpuKey: key };
      broadcast(evt);
      notifySubscribers(Object.assign({ senderTabId: tabId, isLocal: true }, evt));
    }

    function broadcastInsufficientBalance(detail) {
      broadcast({ type: 'INSUFFICIENT_BALANCE_PAUSE', detail: detail || '' });
    }

    function broadcastConfigUpdated() {
      broadcast({ type: 'SHARED_CONFIG_UPDATED' });
    }

    function resetModelQuota(gpuModel) {
      const key = normalizeGpuQuotaKey(gpuModel);
      const ledger = getLedger();
      delete ledger.byGpu[key];
      saveLedger(ledger);
      const evt = { type: 'QUOTA_RESET', gpuModel, gpuKey: key };
      broadcast(evt);
      notifySubscribers(Object.assign({ senderTabId: tabId, isLocal: true }, evt));
    }

    function resetAll() {
      saveLedger({ byGpu: {} });
      const evt = { type: 'QUOTA_RESET', gpuModel: null };
      broadcast(evt);
      notifySubscribers(Object.assign({ senderTabId: tabId, isLocal: true }, evt));
    }

    function getUnacknowledgedOrders() {
      const ledger = getLedger();
      const list = [];
      Object.keys(ledger.byGpu || {}).forEach((k) => {
        const orders = (ledger.byGpu[k] && ledger.byGpu[k].orders) || [];
        orders.forEach((o) => {
          if (o && !o.acknowledged) list.push(o);
        });
      });
      list.sort((a, b) => (b.lockedAt || 0) - (a.lockedAt || 0));
      return list;
    }

    function acknowledgeOrders() {
      const ledger = getLedger();
      Object.keys(ledger.byGpu || {}).forEach((k) => {
        const orders = (ledger.byGpu[k] && ledger.byGpu[k].orders) || [];
        orders.forEach((o) => {
          if (o) o.acknowledged = true;
        });
      });
      saveLedger(ledger);
      broadcast({ type: 'ORDERS_ACKNOWLEDGED' });
    }

    function subscribe(fn) {
      if (typeof fn !== 'function') return function () {};
      subscribers.add(fn);
      return function () {
        subscribers.delete(fn);
      };
    }

    function destroy() {
      subscribers.clear();
      if (unsubCustomChannel) {
        unsubCustomChannel();
        unsubCustomChannel = null;
      }
      if (nativeBc) {
        try {
          nativeBc.close();
        } catch (_) {}
        nativeBc = null;
      }
      if (!opts.storage && typeof window !== 'undefined' && window.removeEventListener) {
        window.removeEventListener('storage', onWindowStorage);
      }
    }

    return {
      tabId,
      getLedger,
      getClaimedCount,
      isRuleSatisfied,
      getRemainingRules,
      tryClaimQuota,
      rollbackClaim,
      broadcastInsufficientBalance,
      broadcastConfigUpdated,
      resetModelQuota,
      resetAll,
      getUnacknowledgedOrders,
      acknowledgeOrders,
      subscribe,
      destroy
    };
  }

  function escapeHtml(str) {
    return String(str == null ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  const PRESET_REGIONS = Object.freeze([
    '西北B区',
    '北京B区',
    '重庆A区',
    '内蒙B区',
    '西北企业区',
    '北京A区',
    '内蒙A区',
    '芜湖区',
    '广东A区'
  ]);

  const FOUR_4090_REGIONS = Object.freeze(['西北B区', '北京B区', '重庆A区', '内蒙B区']);

  const PRESET_GPU_MODELS = Object.freeze([
    'RTX 4090',
    'RTX 4090D',
    'RTX 5090',
    'RTX 3090',
    'RTX 3080 Ti',
    'RTX 3080',
    'A100',
    'A800',
    'H800',
    'H20',
    'L40',
    'L20',
    'V100'
  ]);

  function loadSavedConfig(storage, tabSessionStorage) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const tabStore =
      tabSessionStorage !== undefined
        ? tabSessionStorage
        : !storage && typeof window !== 'undefined'
        ? window.sessionStorage
        : null;

    const base = {
      billingType: DEFAULT_CONFIG.billingType,
      gpuModel: DEFAULT_CONFIG.gpuModel,
      targetRegions: Array.from(DEFAULT_CONFIG.targetRegions),
      requiredGpuCount: DEFAULT_CONFIG.requiredGpuCount,
      maxUnitPrice: DEFAULT_CONFIG.maxUnitPrice,
      maxDailyUnitPrice: DEFAULT_CONFIG.maxDailyUnitPrice,
      priceCapByBilling: Object.assign({}, DEFAULT_PRICE_CAPS),
      gpuTargets: null,
      minIntervalMs: DEFAULT_CONFIG.minIntervalMs,
      maxIntervalMs: DEFAULT_CONFIG.maxIntervalMs,
      backoffMs: DEFAULT_CONFIG.backoffMs,
      allow4090D: DEFAULT_CONFIG.allow4090D,
      webhookUrl: DEFAULT_CONFIG.webhookUrl
    };
    if (store) {
      try {
        const raw = store.getItem(STORAGE_CONFIG_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object') {
            if (parsed.billingType && BILLING_MODES[parsed.billingType]) {
              base.billingType = parsed.billingType;
            }
            if (typeof parsed.gpuModel === 'string' && parsed.gpuModel.trim()) {
              base.gpuModel = parsed.gpuModel.trim();
            }
            if (Array.isArray(parsed.targetRegions) && parsed.targetRegions.length > 0) {
              base.targetRegions = parsed.targetRegions.map((s) => String(s).trim()).filter(Boolean);
            }
            if (Number.isFinite(Number(parsed.requiredGpuCount)) && Number(parsed.requiredGpuCount) >= 1) {
              base.requiredGpuCount = Math.round(Number(parsed.requiredGpuCount));
            }
            if (parsed.priceCapByBilling && typeof parsed.priceCapByBilling === 'object') {
              Object.keys(BILLING_MODES).forEach((k) => {
                const v = Number(parsed.priceCapByBilling[k]);
                if (Number.isFinite(v) && v > 0) {
                  base.priceCapByBilling[k] = v;
                }
              });
            }
            const savedUnit = Number(parsed.maxUnitPrice !== undefined ? parsed.maxUnitPrice : parsed.maxDailyUnitPrice);
            if (Number.isFinite(savedUnit) && savedUnit > 0) {
              base.maxUnitPrice = savedUnit;
              base.maxDailyUnitPrice = savedUnit;
              base.priceCapByBilling[base.billingType] = savedUnit;
            } else {
              base.maxUnitPrice = base.priceCapByBilling[base.billingType];
              base.maxDailyUnitPrice = base.maxUnitPrice;
            }
            if (Array.isArray(parsed.gpuTargets) && parsed.gpuTargets.length > 0) {
              base.gpuTargets = normalizeGpuTargets(Object.assign({}, base, { gpuTargets: parsed.gpuTargets }));
            }
            if (Number.isFinite(Number(parsed.minIntervalMs)) && Number(parsed.minIntervalMs) >= 300) {
              base.minIntervalMs = Math.round(Number(parsed.minIntervalMs));
            }
            if (Number.isFinite(Number(parsed.maxIntervalMs)) && Number(parsed.maxIntervalMs) >= base.minIntervalMs) {
              base.maxIntervalMs = Math.round(Number(parsed.maxIntervalMs));
            }
            base.allow4090D = Boolean(parsed.allow4090D);
            base.webhookUrl = String(parsed.webhookUrl || '').trim();
          }
        }
      } catch (_) {}
    }

    if (!base.gpuTargets) {
      base.gpuTargets = normalizeGpuTargets(base);
    }

    // 单窗口独立大区会话覆盖：开 4 个标签页各自盯 1 个区时，刷新页面保持本标签页自己的大区不被其他窗口覆盖
    if (tabStore) {
      try {
        const rawTabRegs = tabStore.getItem(STORAGE_TAB_REGIONS_KEY);
        if (rawTabRegs) {
          const tabRegs = JSON.parse(rawTabRegs);
          if (Array.isArray(tabRegs) && tabRegs.length > 0) {
            base.targetRegions = tabRegs.map((s) => String(s).trim()).filter(Boolean);
          }
        }
      } catch (_) {}
    }

    return base;
  }

  function saveConfigToStorage(cfg, storage, tabSessionStorage) {
    const store = storage || (typeof window !== 'undefined' ? window.localStorage : null);
    const tabStore =
      tabSessionStorage !== undefined
        ? tabSessionStorage
        : !storage && typeof window !== 'undefined'
        ? window.sessionStorage
        : null;
    if (store) {
      try {
        store.setItem(STORAGE_CONFIG_KEY, JSON.stringify(cfg));
      } catch (_) {}
    }
    if (tabStore && Array.isArray(cfg.targetRegions)) {
      try {
        tabStore.setItem(STORAGE_TAB_REGIONS_KEY, JSON.stringify(cfg.targetRegions));
      } catch (_) {}
    }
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
    // 将空格转为 \s*，同时兼容 "4090D"/"4090 D"、"3080Ti"/"3080 Ti" 等紧凑或带空格写法
    let pattern = escapeRegExp(raw)
      .replace(/\s+/g, '\\s*')
      .replace(/(\d)(D|Ti|SUPER|S|G|M|XT|XTX|NVL)$/i, '$1\\s*$2');

    if (allow4090D && /4090$/i.test(raw)) {
      pattern += '(?:\\s*D)?';
    }

    // 统一强制末尾不能紧跟字母或数字(防 L40->L40S / V100->V100S / A100->A1000)，且不能接独立变体词(防 4070 Ti -> 4070 Ti SUPER)
    const lookahead = '(?![A-Za-z0-9])(?!\\s*(?:Ti|SUPER|Pro|Ada|S|D|G|M|XT|XTX|NVL)(?![A-Za-z0-9]))';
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
    const val = parseFloat(String(m[1]).replace(/,/g, ''));
    if (!Number.isFinite(val) || val <= 0) return null;
    return val;
  }

  function parseDailyPrice(text) {
    return parsePriceByBilling(text, 'daily');
  }

  // 递归提取元素文本，在相邻块级/子元素边界自动插入空格，彻底避免 <div>MTT S4000</div><div>48GB</div> 粘连成 "MTT S400048GB"
  function extractSpacedText(node) {
    if (!node) return '';
    if (node.nodeType === 3) {
      return node.nodeValue || '';
    }
    if (node.nodeType !== 1) {
      return '';
    }
    if (!node.childNodes || node.childNodes.length === 0) {
      return node.textContent || '';
    }
    const chunks = [];
    for (let i = 0; i < node.childNodes.length; i++) {
      const sub = extractSpacedText(node.childNodes[i]);
      if (sub) chunks.push(sub);
    }
    return chunks.join(' ').replace(/\s+/g, ' ').trim();
  }

  // 真实 AutoDL 底部栏并列显示“日常费用：¥0.00/日”与“配置费用：¥1.86/时”，必须锁定“配置费用”等算力合计词并排除“日常费用”
  const TOTAL_KEYWORD_RE = /(?:配置费用|算力费用|实例费用|费用合计|应付金额|实付金额|总费用|总价|总计|合计|应付|实付|需付)/g;
  const TOTAL_AMOUNT_RE = new RegExp(
    '(?:￥|¥|RMB)\\s*' + PRICE_NUM_CAPTURE + '|' + PRICE_NUM_CAPTURE + '\\s*元',
    'i'
  );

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
    const m = targetSlice.match(TOTAL_AMOUNT_RE);
    const mode = BILLING_MODES[billingType || 'daily'];
    if (!m) {
      return null;
    }
    const unitWindow = targetSlice.slice(0, m.index + m[0].length + 14);
    if (mode && mode.conflictFooterUnit.test(unitWindow)) {
      return null;
    }
    const rawNum = m[1] || m[2];
    const val = parseFloat(String(rawNum).replace(/,/g, ''));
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
    const rowText = extractSpacedText(rowEl);
    if (/(?:不可租|租期不足|已售罄|维护中)/.test(rowText)) {
      return true;
    }
    const radioWrap = rowEl.querySelector('.el-radio, .el-checkbox, [class*="radio"]');
    if (radioWrap && (radioWrap.classList.contains('is-disabled') || radioWrap.classList.contains('disabled'))) {
      return true;
    }
    const input = rowEl.querySelector('input[type="radio"], input[type="checkbox"]');
    if (input) {
      return Boolean(input.disabled);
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
    const texts = cells.length > 0 ? cells.map((td) => extractSpacedText(td)) : [extractSpacedText(rowEl)];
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

  function readCleanNodeText(el) {
    if (!el) return '';
    if (el.children && el.children.length > 1 && el.children.length <= 6) {
      const parts = [];
      for (let i = 0; i < el.children.length; i++) {
        const t = (el.children[i].textContent || '').trim();
        if (t) parts.push(t);
      }
      if (parts.length > 0) {
        return parts.join(' ').replace(/\s+/g, ' ').trim();
      }
    }
    return (el.textContent || '').replace(/\s+/g, ' ').trim();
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

  function mergeEngineConfig(baseCfg, incomingCfg) {
    const patch = incomingCfg || {};
    const merged = Object.assign({}, baseCfg, patch);
    const bType = merged.billingType && BILLING_MODES[merged.billingType] ? merged.billingType : 'daily';
    if (
      bType !== 'daily' &&
      patch.maxUnitPrice === undefined &&
      patch.maxDailyUnitPrice === undefined &&
      baseCfg === DEFAULT_CONFIG
    ) {
      const caps = patch.priceCapByBilling || DEFAULT_PRICE_CAPS;
      merged.maxUnitPrice = caps[bType] !== undefined ? Number(caps[bType]) : BILLING_MODES[bType].defaultCap;
      merged.maxDailyUnitPrice = merged.maxUnitPrice;
    }
    return merged;
  }

  function isRegionOptionNode(el, rawTxt) {
    if (!el) return false;
    const cleanTxt = String(rawTxt !== undefined ? rawTxt : el.textContent || '')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanTxt || cleanTxt === '全部' || cleanTxt.length > 14) return false;
    if (/(?:计费|按量|包日|包周|包月|包年|基础镜像|社区镜像|我的镜像)/.test(cleanTxt)) return false;
    const row = el.closest && el.closest('.region-section, .el-form-item, .form-row');
    if (row && !row.querySelector('table, .el-table')) {
      if (row.classList.contains('region-section') || /(?:选择地区|地区\s*[:：]?)/.test(row.textContent || '')) {
        return true;
      }
    }
    return /(?:西北|北京|重庆|内蒙|广东|佛山|芜湖|上海|南京|宿迁|贵阳|成都|专区|企业区|[A-Z]区)/.test(cleanTxt);
  }

  function createSniperEngine(options) {
    const opts = options || {};
    const root = opts.root || (typeof document !== 'undefined' ? document : null);
    let config = mergeEngineConfig(DEFAULT_CONFIG, opts.config);
    const quotaCoordinator = opts.quotaCoordinator || null;
    const breaker = opts.breaker || createCircuitBreaker();
    const onLog = typeof opts.onLog === 'function' ? opts.onLog : function () {};
    const onSuccess = typeof opts.onSuccess === 'function' ? opts.onSuccess : function () {};
    const onOrderRollback = typeof opts.onOrderRollback === 'function' ? opts.onOrderRollback : function () {};
    const onStateChange = typeof opts.onStateChange === 'function' ? opts.onStateChange : function () {};

    let stepInFlight = false;
    let stoppedByPeerClaim = false;
    const state = {
      pollCount: 0,
      currentRegion: '',
      lastAction: 'IDLE',
      nextDelayMs: computeJitterDelay(config.minIntervalMs, config.maxIntervalMs)
    };

    function isEngineFullyLocked() {
      if (quotaCoordinator) {
        const rules = normalizeGpuTargets(config).filter((r) => r.enabled !== false);
        return rules.length > 0 && quotaCoordinator.getRemainingRules(rules).length === 0;
      }
      return breaker.isLocked();
    }

    function emitState(action) {
      state.lastAction = action;
      onStateChange(Object.assign({}, state, { running: timer.isRunning(), locked: isEngineFullyLocked() }));
    }

    function updateConfig(patch) {
      config = mergeEngineConfig(config, patch);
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
        if (el.closest && el.closest('table, .el-table')) continue;
        const txt = (el.textContent || '').replace(/\s+/g, '').trim();
        if (!txt || txt.length > 22) continue;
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
        if (el.closest && el.closest('table, .el-table')) continue;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!txt) continue;
        if (isRegionOptionNode(el, txt) && isOptionActive(el)) {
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

    function collectGpuFilterItems() {
      const filterRows = Array.from(root.querySelectorAll('.gpu-filter-section, .el-form-item, .form-row')).filter((row) => {
        if (row.closest && row.closest('#autodl-sniper-hud')) return false;
        if (row.querySelector('table, .el-table')) return false;
        if (row.classList.contains('gpu-filter-section')) return true;
        return /(?:GPU\s*类型|GPU\s*型号|显卡型号|显卡类型)/i.test(row.textContent || '');
      });
      if (filterRows.length > 0) {
        const scopedItems = [];
        filterRows.forEach((r) => {
          Array.from(r.querySelectorAll('.el-checkbox, .el-radio-button, .gpu-filter-btn')).forEach((el) => {
            if (scopedItems.indexOf(el) === -1) scopedItems.push(el);
          });
        });
        return scopedItems;
      }
      return Array.from(root.querySelectorAll('.el-checkbox, .el-radio-button, .gpu-filter-btn')).filter((el) => {
        if (el.closest && el.closest('#autodl-sniper-hud')) return false;
        if (el.closest && el.closest('table, .el-table')) return false;
        return true;
      });
    }

    // 返回是否触发了筛选项变更（触发变更时需等待下一拍表格刷新）
    function findGpuFilterButtons(activeRule) {
      const items = collectGpuFilterItems();
      const targetModel = String((activeRule && activeRule.gpuModel) || config.gpuModel || 'RTX 4090').trim();
      const ruleAllow4090D = activeRule ? Boolean(activeRule.allow4090D) : Boolean(config.allow4090D);
      let primaryBtn = null;
      let btn4090D = null;
      let fallbackToggleBtn = null;
      let totalModelCount = 0;
      const otherCheckedBoxes = [];

      for (let i = 0; i < items.length; i++) {
        const el = items[i];
        const rawTxt = readCleanNodeText(el);
        const cleanLabel = rawTxt
          .replace(/\s*[\(（\[][\d\s\/]+[\)）\]]\s*$/, '')
          .trim();
        if (!cleanLabel) continue;
        if (cleanLabel === '全部') {
          if (!isControlDisabled(el)) fallbackToggleBtn = el;
          continue;
        }
        totalModelCount++;
        const isPrimary = matchGpuModel(cleanLabel, { gpuModel: targetModel, allow4090D: false });
        const is4090D = /^RTX\s*4090\s*D$/i.test(cleanLabel);
        if (isPrimary) {
          primaryBtn = el;
        } else if (is4090D) {
          btn4090D = el;
        }
        const allowedAs4090D = is4090D && /4090$/i.test(targetModel) && ruleAllow4090D;
        if (!isPrimary && !allowedAs4090D && el.classList.contains('el-checkbox') && !isControlDisabled(el) && isOptionActive(el)) {
          otherCheckedBoxes.push(el);
        }
      }
      return { primaryBtn, btn4090D, fallbackToggleBtn, targetModel, totalModelCount, otherCheckedBoxes };
    }

    function syncGpuModelFilter(remainingRules) {
      const rules = Array.isArray(remainingRules) && remainingRules.length > 0 ? remainingRules : normalizeGpuTargets(config);
      // 当同时监控 >= 2 种不同型号的显卡时（如同时抢 RTX 4090 + A800），优先切到“全部”一次扫出所有卡型主机
      if (rules.length >= 2) {
        const { fallbackToggleBtn } = findGpuFilterButtons(rules[0]);
        if (fallbackToggleBtn && !isOptionActive(fallbackToggleBtn)) {
          triggerClick(fallbackToggleBtn);
          return true;
        }
        return false;
      }

      const singleRule = rules[0];
      const ruleAllow4090D = singleRule ? Boolean(singleRule.allow4090D) : Boolean(config.allow4090D);
      const initial = findGpuFilterButtons(singleRule);

      // 若当前大区根本没有该未满额显卡的筛选项（例如 4090 已抢满剩 A800，而当前区只有 4090 且此前被勾选），自动切回“全部”避免死卡在旧型号上
      if (!initial.primaryBtn) {
        if (initial.otherCheckedBoxes.length > 0 && initial.fallbackToggleBtn && !isOptionActive(initial.fallbackToggleBtn)) {
          triggerClick(initial.fallbackToggleBtn);
          return true;
        }
        return false;
      }

      let changed = false;
      if (!isControlDisabled(initial.primaryBtn) && !isOptionActive(initial.primaryBtn)) {
        triggerClick(initial.primaryBtn);
        changed = true;
      }
      const afterPrimary = changed ? findGpuFilterButtons(singleRule) : initial;
      if (
        /4090$/i.test(afterPrimary.targetModel) &&
        ruleAllow4090D &&
        afterPrimary.btn4090D &&
        afterPrimary.btn4090D.classList.contains('el-checkbox') &&
        !isControlDisabled(afterPrimary.btn4090D) &&
        !isOptionActive(afterPrimary.btn4090D)
      ) {
        triggerClick(afterPrimary.btn4090D);
        changed = true;
      }

      // 重新读取最新 DOM：在多选 checkbox 组中若仍有已满额/非目标旧型号残留勾选（且页面存在 >=2 种具体卡型），取消旧型号勾选
      const latest = changed ? findGpuFilterButtons(singleRule) : afterPrimary;
      if (
        latest.totalModelCount >= 2 &&
        latest.otherCheckedBoxes.length > 0 &&
        !(latest.fallbackToggleBtn && isOptionActive(latest.fallbackToggleBtn))
      ) {
        latest.otherCheckedBoxes.forEach((cb) => {
          if (isOptionActive(cb)) {
            triggerClick(cb);
            changed = true;
          }
        });
      }
      return changed;
    }

    async function waitLoadingSettled(minMs, maxMs) {
      await sleep(minMs);
      const deadline = Date.now() + Math.max(0, maxMs - minMs);
      while (Date.now() < deadline && hasLoadingMask()) {
        await sleep(30);
      }
    }

    // 当只选了 1 个监控大区时，点击已激活的同一个单选按钮不会触发 Vue/Element UI 的 change 请求；
    // 通过借道同组相邻地区瞬切回目标区（无邻区时降级 Toggle GPU 筛选或计费按钮），强制刷新 GPU 类型库存与主机列表
    async function forceRefreshSingleRegion(onlyTargetTab, bType, remainingRules) {
      const activeRules = Array.isArray(remainingRules) && remainingRules.length > 0 ? remainingRules : normalizeGpuTargets(config);
      // 1. 首选：借页面上任意其他未禁用的地区单选按钮瞬切回唯一目标区（兼容两排地区分行布局，同时刷新 GPU 类型栏余量 + 主机列表）
      const allPageRegionBtns = Array.from(
        root.querySelectorAll('.el-radio-button, .el-tabs__item, .region-item')
      ).filter((el) => {
        if (el.closest && el.closest('#autodl-sniper-hud')) return false;
        if (el.closest && el.closest('table, .el-table')) return false;
        if (el === onlyTargetTab.el || isControlDisabled(el) || isOptionActive(el)) return false;
        const txt = readCleanNodeText(el);
        return isRegionOptionNode(el, txt);
      });
      if (allPageRegionBtns.length > 0) {
        triggerClick(allPageRegionBtns[0]);
        await waitLoadingSettled(65, 250);
        const refreshedOrdered = findTargetRegionTabs().ordered;
        const backTab = refreshedOrdered.find((t) => t.name === onlyTargetTab.name) || refreshedOrdered[0];
        triggerClick((backTab && backTab.el) || onlyTargetTab.el);
        await waitLoadingSettled(55, 240);
        syncGpuModelFilter(activeRules);
        return 'REGION_BOUNCE';
      }

      // 2. 次选（页面仅 1 个地区按钮时）：切换 GPU 类型筛选（切“全部”或取消复选框后再勾回目标 GPU）
      const gpuBtns = findGpuFilterButtons(activeRules[0]);
      if (gpuBtns.primaryBtn && !isControlDisabled(gpuBtns.primaryBtn) && isOptionActive(gpuBtns.primaryBtn)) {
        if (gpuBtns.fallbackToggleBtn && !isOptionActive(gpuBtns.fallbackToggleBtn)) {
          triggerClick(gpuBtns.fallbackToggleBtn);
          await waitLoadingSettled(55, 200);
          syncGpuModelFilter(activeRules);
          return 'GPU_FILTER_TOGGLE';
        }
        if (gpuBtns.primaryBtn.classList.contains('el-checkbox')) {
          triggerClick(gpuBtns.primaryBtn);
          await waitLoadingSettled(55, 200);
          syncGpuModelFilter(activeRules);
          return 'GPU_CHECKBOX_TOGGLE';
        }
      }

      // 3. 兜底：借相邻计费按钮瞬切回目标计费方式
      const curBilling = findBillingOption(bType).el;
      if (curBilling && curBilling.parentElement) {
        const siblingBillings = Array.from(
          curBilling.parentElement.querySelectorAll('.el-radio-button, .el-radio, .el-tabs__item')
        ).filter((el) => el !== curBilling && !isControlDisabled(el) && !isOptionActive(el));
        if (siblingBillings.length > 0) {
          triggerClick(siblingBillings[0]);
          await waitLoadingSettled(60, 220);
          const backBilling = findBillingOption(bType).el;
          if (backBilling) triggerClick(backBilling);
          await waitLoadingSettled(55, 220);
          return 'BILLING_BOUNCE';
        }
      }

      triggerClick(onlyTargetTab.el);
      return 'FALLBACK_CLICK';
    }

    function findGpuAmountSection() {
      // 仅查找不包含主机大表格的具体表单行，杜绝匹配到整页根 div#app
      const candidates = Array.from(root.querySelectorAll('.gpu-amount-section, .el-form-item, .form-row'));
      for (let i = 0; i < candidates.length; i++) {
        const sec = candidates[i];
        if (sec.closest && sec.closest('#autodl-sniper-hud')) continue;
        if (sec.querySelector('table, .el-table')) continue;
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
          if (lb.parentElement && !lb.parentElement.querySelector('table, .el-table')) {
            return lb.parentElement;
          }
        }
      }
      return null;
    }

    async function selectAndVerifyGpuAmount(amount) {
      const targetStr = String(amount);
      const sec = findGpuAmountSection();
      if (!sec) return false;

      function checkAmountActive() {
        const refreshedSec = findGpuAmountSection() || sec;
        const refreshedCtrls = Array.from(refreshedSec.querySelectorAll('.el-radio-button, .el-radio'));
        return refreshedCtrls.some((c) => {
          const ct = (c.textContent || '').replace(/\s+/g, '').trim();
          return (ct === targetStr || ct === targetStr + '卡') && isOptionActive(c) && !isControlDisabled(c);
        });
      }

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
          if (checkAmountActive()) {
            return true;
          }
          // 等待真实 Vue nextTick 异步渲染 .is-active 类名后再回读校验
          await sleep(30);
          return checkAmountActive();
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
        if (sec.querySelector('table, .el-table')) continue;
        const txt = (sec.textContent || '').trim();
        if (txt.indexOf('基础镜像') !== -1 || txt.indexOf('选择镜像') !== -1 || /(?:^|\s)镜像(?:\s|[:：])/.test(txt)) {
          const inps = Array.from(
            sec.querySelectorAll('input.el-input__inner, input.base-image-input, input[type="text"], input:not([type])')
          ).filter((inp) => isElVisible(inp, root));
          if (inps.length > 0) return inps;
        }
      }
      return Array.from(root.querySelectorAll('input.el-input__inner, input')).filter((inp) => {
        if (inp.closest && inp.closest('#autodl-sniper-hud')) return false;
        if (!isElVisible(inp, root)) return false;
        const ph = (inp.getAttribute('placeholder') || '') + ' ' + (inp.className || '');
        return /(?:框架|镜像|CUDA|MUSA|Python|base-image)/i.test(ph);
      });
    }

    function areImageInputsFilled() {
      const inps = findImageSectionInputs();
      return inps.length > 0 && inps.every((inp) => Boolean((inp.value || '').trim()));
    }

    async function openDropdownOnce(inputEl, scope, getMenusFn, excludedMenus) {
      if (!inputEl) return [];
      // 单次点击 input（事件自然冒泡到外层 .el-select 触发 toggleMenu，严禁连点 .el-select + input 导致一开一关抵消！）
      triggerClick(inputEl);
      await sleep(60);
      let fresh = getMenusFn().filter((m) => !excludedMenus || !excludedMenus.has(m));
      if (fresh.length === 0) {
        const wrapper = inputEl.closest && inputEl.closest('.el-select, .el-cascader');
        if (wrapper && wrapper !== inputEl) {
          triggerClick(wrapper);
          await sleep(60);
          fresh = getMenusFn().filter((m) => !excludedMenus || !excludedMenus.has(m));
        }
      }
      return fresh.length > 0 ? fresh : getMenusFn();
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
      if (imageInputs.length === 0) {
        return false;
      }

      const searchRoots = root === document || !document ? [root] : [root, document];
      const usedSelectMenus = new Set();

      // 先单次点击第 1 个镜像输入框展开下拉面板
      triggerClick(imageInputs[0]);
      await sleep(65);

      for (let r = 0; r < searchRoots.length; r++) {
        const scope = searchRoots[r];
        const getCascaderMenus = () =>
          Array.from(scope.querySelectorAll('.el-cascader-menu__list')).filter((m) => isElVisible(m, scope));
        const getSelectMenus = () =>
          Array.from(scope.querySelectorAll('.el-select-dropdown__list')).filter((m) => isElVisible(m, scope));

        let cascaders = getCascaderMenus();
        let selects = getSelectMenus();
        if (cascaders.length === 0 && selects.length === 0 && r === 0) {
          const wrap0 = imageInputs[0].closest && imageInputs[0].closest('.el-select, .el-cascader');
          if (wrap0 && wrap0 !== imageInputs[0]) {
            triggerClick(wrap0);
            await sleep(65);
            cascaders = getCascaderMenus();
            selects = getSelectMenus();
          }
        }
        if (cascaders.length === 0 && selects.length === 0) continue;

        // 分支 A：级联菜单 (.el-cascader-menu__list 三列同屏展开)
        if (cascaders.length > 0) {
          const firstItems = Array.from(cascaders[0].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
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

          const cas1 = getCascaderMenus();
          if (cas1[1]) {
            const verItems = Array.from(cas1[1].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
              (n) => !isControlDisabled(n)
            );
            if (verItems[0]) {
              triggerClick(verItems[0]);
              await sleep(50);
            }
          }

          const cas2 = getCascaderMenus();
          if (cas2[2]) {
            const cudaItems = Array.from(cas2[2].querySelectorAll('.el-cascader-node, .el-select-dropdown__item')).filter(
              (n) => !isControlDisabled(n)
            );
            const preferredCuda = cudaItems.find((n) => /12\./.test(n.textContent || '')) || cudaItems[0];
            if (preferredCuda) {
              triggerClick(preferredCuda);
              await sleep(40);
            }
          }
          break;
        }

        // 分支 B：真实 AutoDL 3 个独立 <el-select>（框架 / 版本 / CUDA或MUSA），逐个单次点击打开并跳过正在渐隐关闭的旧菜单
        const menu0 = selects[selects.length - 1];
        if (menu0) {
          usedSelectMenus.add(menu0);
          const items0 = Array.from(menu0.querySelectorAll('.el-select-dropdown__item')).filter((n) => !isControlDisabled(n));
          const fwItem =
            items0.find((n) => /PyTorch/i.test(n.textContent || '')) ||
            items0.find((n) => /Miniconda|Ubuntu/i.test(n.textContent || '')) ||
            items0[0];
          if (fwItem) {
            triggerClick(fwItem);
            await sleep(60);
          }
        }

        const latestInputs = findImageSectionInputs();
        for (let idx = 1; idx < latestInputs.length; idx++) {
          if (!(latestInputs[idx].value || '').trim()) {
            const freshMenus = await openDropdownOnce(latestInputs[idx], scope, getSelectMenus, usedSelectMenus);
            const targetMenu = freshMenus[freshMenus.length - 1];
            if (targetMenu) {
              usedSelectMenus.add(targetMenu);
              const optsList = Array.from(targetMenu.querySelectorAll('.el-select-dropdown__item')).filter(
                (n) => !isControlDisabled(n)
              );
              const preferred =
                idx === 2 ? optsList.find((n) => /12\./.test(n.textContent || '')) || optsList[0] : optsList[0];
              if (preferred) {
                triggerClick(preferred);
                await sleep(60);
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

      function hasKeywordAndValueOrPlaceholder(str) {
        if (!str || str.length > 220) return false;
        TOTAL_KEYWORD_RE.lastIndex = 0;
        if (!TOTAL_KEYWORD_RE.test(str)) return false;
        const afterKw = extractAfterTotalKeyword(str);
        // 关键词右侧必须包含金额数字或异步占位符 "--"，跳过独立的纯标签叶子 <span>配置费用：</span>
        return /(?:￥|¥|RMB|\d|--)/i.test(afterKw);
      }

      let bestText = '';
      for (let i = 0; i < candidates.length; i++) {
        const el = candidates[i];
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (!hasKeywordAndValueOrPlaceholder(txt)) continue;
        const childHasFullPair = Array.from(el.children || []).some((ch) =>
          hasKeywordAndValueOrPlaceholder((ch.textContent || '').replace(/\s+/g, ' ').trim())
        );
        if (!childHasFullPair) {
          bestText = txt;
          break;
        }
        if (!bestText) bestText = txt;
      }

      if (!bestText) {
        return { hasFooterNode: false, unitMismatch: false, price: null };
      }
      const afterKeyword = extractAfterTotalKeyword(bestText);
      const amtMatch = afterKeyword.match(TOTAL_AMOUNT_RE);
      const unitCheckSlice = amtMatch
        ? afterKeyword.slice(0, amtMatch.index + amtMatch[0].length + 14)
        : afterKeyword.slice(0, 28);
      if (mode.conflictFooterUnit.test(unitCheckSlice)) {
        return { hasFooterNode: true, unitMismatch: true, price: null };
      }
      const p = parseTotalOrderPrice(bestText, mode.key);
      return { hasFooterNode: true, unitMismatch: false, price: p };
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
          if (!errTxt) continue;
          if (/(?:余额不足|请先充值)/.test(errTxt)) {
            return { status: 'INSUFFICIENT_BALANCE', message: errTxt };
          }
          // 点击创建后弹出的任何可见 .el-message--error（如“空闲GPU数量不足”、“该主机暂不可租”等）均视为后端拒单
          return { status: 'ORDER_ERROR', message: errTxt };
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
          if (okBtn && !box.getAttribute('data-sniper-confirmed')) {
            box.setAttribute('data-sniper-confirmed', '1');
            triggerClick(okBtn);
            return { status: 'CONFIRMED' };
          }
        }
      }
      return { status: 'OK' };
    }

    async function observePostCreateOutcome(createBtn) {
      let deadline = Date.now() + 200;
      const hardMax = Date.now() + 750;
      while (Date.now() < deadline) {
        await sleep(35);
        const check = inspectAndConfirmPostCreate();
        if (check.status === 'INSUFFICIENT_BALANCE' || check.status === 'ORDER_ERROR') {
          return check;
        }
        if (check.status === 'CONFIRMED') {
          // 点击了二次确认弹窗发出真实创建请求后，重新开启观察期等待后端响应
          deadline = Math.min(hardMax, Date.now() + 200);
          continue;
        }
        const btnLoading = Boolean(createBtn && createBtn.classList && createBtn.classList.contains('is-loading'));
        if ((btnLoading || hasLoadingMask()) && deadline < hardMax) {
          deadline = Math.min(hardMax, Date.now() + 140);
        }
      }
      return inspectAndConfirmPostCreate();
    }

    async function step() {
      if (stepInFlight) {
        return 'STEP_IN_FLIGHT';
      }
      stepInFlight = true;
      try {
        const allActiveRules = normalizeGpuTargets(config).filter((r) => r.enabled !== false);
        const remainingRules = quotaCoordinator ? quotaCoordinator.getRemainingRules(allActiveRules) : allActiveRules;

        if (quotaCoordinator ? remainingRules.length === 0 : breaker.isLocked()) {
          timer.stop();
          emitState('LOCKED');
          return 'LOCKED';
        }

        state.pollCount++;
        state.nextDelayMs = computeJitterDelay(config.minIntervalMs, config.maxIntervalMs);

        const rateMsg = checkRateLimitMessage();
        if (rateMsg) {
          state.nextDelayMs = Number(config.backoffMs) || 5000;
          onLog('⏳ 检测到频繁提示（' + rateMsg + '），退避 ' + (state.nextDelayMs / 1000).toFixed(1) + 's 后恢复扫描', 'warn');
          emitState('BACKOFF_RATE_LIMIT');
          return 'BACKOFF_RATE_LIMIT';
        }

        if (hasLoadingMask()) {
          emitState('WAITING_LOADING');
          return 'WAITING_LOADING';
        }

        const bType = config.billingType && BILLING_MODES[config.billingType] ? config.billingType : 'daily';
        const billingMode = BILLING_MODES[bType];
        const billingLookup = findBillingOption(bType);

        if (!billingLookup.el) {
          if (billingLookup.sawAnyBillingTab) {
            timer.stop();
            onLog(
              '⚠️ 当前页面未提供【' + billingMode.fullLabel + '】计费选项（算力市场个人主机通常仅支持按量/包日/包周/包月），已自动暂停，请切换计费方式！',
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

        if (syncGpuModelFilter(remainingRules)) {
          const filterDesc = remainingRules.length >= 2 ? '全部(多卡同时监控)' : remainingRules[0].gpuModel;
          onLog('已自动切换【' + filterDesc + '】筛选，等待列表刷新...', 'info');
          emitState('SWITCHED_GPU_FILTER');
          return 'SWITCHED_GPU_FILTER';
        }

        const rows = Array.from(root.querySelectorAll('tr.el-table__row'));
        const candidates = [];
        for (let rIdx = 0; rIdx < remainingRules.length; rIdx++) {
          const rule = remainingRules[rIdx];
          const ruleEvalCfg = Object.assign({}, config, {
            gpuModel: rule.gpuModel,
            requiredGpuCount: rule.requiredGpuCount,
            maxUnitPrice: rule.maxUnitPrice,
            maxDailyUnitPrice: rule.maxUnitPrice,
            allow4090D: Boolean(rule.allow4090D)
          });
          for (let i = 0; i < rows.length; i++) {
            const ev = evaluateHostRow(rows[i], ruleEvalCfg, true);
            if (ev.matched) {
              candidates.push({ rulePriority: rIdx, rule, index: i, row: rows[i], evalResult: ev });
            }
          }
        }

        if (candidates.length > 0) {
          candidates.sort((a, b) => {
            if (a.rulePriority !== b.rulePriority) {
              return a.rulePriority - b.rulePriority;
            }
            if (a.evalResult.unitPrice !== b.evalResult.unitPrice) {
              return a.evalResult.unitPrice - b.evalResult.unitPrice;
            }
            return b.evalResult.idle - a.evalResult.idle;
          });

          const best = candidates[0];
          const matchedRule = best.rule;
          const hostMeta = best.evalResult;
          onLog(
            '🎯 命中【' +
              matchedRule.gpuModel +
              '】！【' +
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
              matchedRule.requiredGpuCount +
              ' 卡！',
            'success'
          );

          const rowClickTarget =
            best.row.querySelector('.el-radio, input[type="radio"], td:first-child [class*="radio"], td:first-child .cell, td:first-child') ||
            best.row;
          triggerClick(rowClickTarget);
          await sleep(30);

          if (!(await selectAndVerifyGpuAmount(matchedRule.requiredGpuCount))) {
            onLog(
              '🛑 安全中止：未能将 GPU 数量切换为 ' +
                matchedRule.requiredGpuCount +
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

          const maxTotalBudget = Number(matchedRule.maxUnitPrice) * Number(matchedRule.requiredGpuCount);
          const footerCheck = readFooterTotalPrice(bType);
          if (footerCheck.unitMismatch) {
            onLog('🛑 安全拦截：底部结算计费单位与所选【' + billingMode.fullLabel + '】不一致，已中止提交！', 'error');
            emitState('ABORTED_OVER_BUDGET');
            return 'ABORTED_OVER_BUDGET';
          }
          if (footerCheck.hasFooterNode && footerCheck.price === null) {
            onLog('⏳ 底部合计金额尚在异步计算中（如 ￥--），暂缓本拍提交以确保总价护栏生效', 'warn');
            emitState('ABORTED_FOOTER_PRICE_PENDING');
            return 'ABORTED_FOOTER_PRICE_PENDING';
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
              gpuModel: matchedRule.gpuModel,
              billingType: bType,
              billingLabel: billingMode.fullLabel,
              shortUnit: billingMode.shortUnit,
              unitPrice: hostMeta.unitPrice,
              dailyPrice: hostMeta.unitPrice,
              gpuCount: matchedRule.requiredGpuCount,
              totalPrice: footerCheck.price !== null ? footerCheck.price : hostMeta.unitPrice * matchedRule.requiredGpuCount,
              webhookSent: Boolean(config.webhookUrl)
            };

            let claimedOrderId = null;
            if (quotaCoordinator) {
              const claim = quotaCoordinator.tryClaimQuota(matchedRule, orderRecord);
              if (!claim.ok) {
                onLog('ℹ️ 【' + matchedRule.gpuModel + '】刚刚已在其他窗口抢满配额，跳过重复下单！', 'info');
                if (quotaCoordinator.getRemainingRules(allActiveRules).length === 0) {
                  timer.stop();
                  emitState('LOCKED');
                  return 'LOCKED';
                }
                emitState('PEER_PARTIAL_CLAIM');
                return 'PEER_PARTIAL_CLAIM';
              }
              claimedOrderId = claim.orderId;
            } else if (!breaker.tryAcquire(orderRecord)) {
              timer.stop();
              emitState('LOCKED');
              return 'LOCKED';
            }

            triggerClick(createBtn);
            const postCheck = await observePostCreateOutcome(createBtn);

            if (postCheck.status === 'INSUFFICIENT_BALANCE') {
              if (quotaCoordinator) {
                quotaCoordinator.rollbackClaim(matchedRule.gpuModel, claimedOrderId);
                quotaCoordinator.broadcastInsufficientBalance(postCheck.message);
              } else {
                breaker.reset();
              }
              timer.stop();
              onLog('🛑 下单失败：账户余额不足，已暂停挂机，请充值后重新点击【开始挂机】！', 'error');
              emitState('ABORTED_INSUFFICIENT_BALANCE');
              return 'ABORTED_INSUFFICIENT_BALANCE';
            }
            if (postCheck.status === 'ORDER_ERROR') {
              if (quotaCoordinator) {
                quotaCoordinator.rollbackClaim(matchedRule.gpuModel, claimedOrderId);
              } else {
                breaker.reset();
              }
              onLog('⚠️ 提交被拒（' + (postCheck.message || '库存变动') + '），已回退配额继续扫描下一区', 'warn');
              emitState('ORDER_REJECTED_RETRY');
              return 'ORDER_REJECTED_RETRY';
            }

            const stillRemaining = quotaCoordinator ? quotaCoordinator.getRemainingRules(allActiveRules) : [];
            const wasPollingBeforeStop = timer.isRunning();
            if (!quotaCoordinator || stillRemaining.length === 0) {
              timer.stop();
            }

            // 针对极慢网络(>200ms~1000ms)延迟弹出的后端报错补充守护：若页面仍在 /create 且报错则补偿回退配额并停铃
            let lateRolledBack = false;
            const guardLateFailure = () => {
              if (lateRolledBack) return;
              if (typeof window !== 'undefined' && window.location && /^\/console\/instance/.test(window.location.pathname || '')) {
                return;
              }
              const lateCheck = inspectAndConfirmPostCreate();
              if (lateCheck.status === 'INSUFFICIENT_BALANCE' || lateCheck.status === 'ORDER_ERROR') {
                lateRolledBack = true;
                if (quotaCoordinator) {
                  quotaCoordinator.rollbackClaim(matchedRule.gpuModel, claimedOrderId);
                  if (lateCheck.status === 'INSUFFICIENT_BALANCE') {
                    quotaCoordinator.broadcastInsufficientBalance(lateCheck.message);
                  }
                } else {
                  breaker.reset();
                }
                onOrderRollback(lateCheck);
                if (lateCheck.status === 'INSUFFICIENT_BALANCE') {
                  timer.stop();
                  onLog('🛑 延迟响应：账户余额不足，已回退配额并停止响铃！', 'error');
                  emitState('ABORTED_INSUFFICIENT_BALANCE');
                } else {
                  onLog('⚠️ 延迟响应提交被拒（' + (lateCheck.message || '库存变动') + '），已补偿回退配额！', 'warn');
                  if (wasPollingBeforeStop && !timer.isRunning()) {
                    timer.start(() => state.nextDelayMs);
                  }
                  emitState('ORDER_REJECTED_RETRY');
                }
              }
            };
            setTimeout(guardLateFailure, 450);
            setTimeout(guardLateFailure, 1000);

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

        const waitingSummary = remainingRules.map((r) => r.requiredGpuCount + 'x ' + r.gpuModel).join(' / ');

        if (orderedTabs.length === 1) {
          const singleTab = orderedTabs[0];
          await forceRefreshSingleRegion(singleTab, bType, remainingRules);
          state.currentRegion = singleTab.name;
          onLog('[' + state.pollCount + '] 【' + singleTab.name + '】无达标 (' + waitingSummary + ') -> 已强制刷新当前区库存与 GPU 类型', 'info');
          emitState('ROTATED_REGION');
          return 'ROTATED_REGION';
        }

        if (orderedTabs.length > 1) {
          const nextIdx = (activeTargetIdx + 1) % orderedTabs.length;
          const nextTab = orderedTabs[nextIdx];
          triggerClick(nextTab.el);
          state.currentRegion = nextTab.name;
          onLog(
            '[' +
              state.pollCount +
              '] ' +
              (orderedTabs[activeTargetIdx] ? orderedTabs[activeTargetIdx].name : '当前区') +
              ' 无达标 (' +
              waitingSummary +
              ') -> 切【' +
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

    let unsubCoordinator = null;
    if (quotaCoordinator && typeof quotaCoordinator.subscribe === 'function') {
      unsubCoordinator = quotaCoordinator.subscribe((msg) => {
        if (!msg || msg.isLocal) return;
        if (msg.type === 'QUOTA_CLAIMED' || msg.type === 'STORAGE_QUOTA_SYNC') {
          const activeRules = normalizeGpuTargets(config).filter((r) => r.enabled !== false);
          const rem = quotaCoordinator.getRemainingRules(activeRules);
          if (activeRules.length > 0 && rem.length === 0) {
            const wasRunning = timer.isRunning();
            if (wasRunning) {
              stoppedByPeerClaim = true;
            }
            timer.stop();
            if (wasRunning) {
              const peerInfo =
                msg.record && msg.record.region
                  ? '【' + msg.record.region + ' - ' + (msg.record.hostName || '') + '】'
                  : '其他窗口';
              onLog('🛑 ' + peerInfo + '已完成目标显卡抢购，本窗口所有任务均已达标，自动急停！', 'success');
            }
            emitState('STOPPED_BY_PEER');
          } else if (stoppedByPeerClaim && !timer.isRunning() && rem.length > 0) {
            stoppedByPeerClaim = false;
            timer.start(() => state.nextDelayMs);
            onLog('🔄 检测到未满额目标恢复（其他窗口回退或配额更新），本窗口自动恢复轮询！', 'info');
            emitState('RUNNING');
          } else if (msg.type === 'QUOTA_CLAIMED' && timer.isRunning()) {
            onLog(
              '✅ 其他窗口已抢到 1 台【' +
                msg.gpuModel +
                '】，本窗口继续监控未满额目标：【' +
                rem.map((r) => r.gpuModel).join(' / ') +
                '】',
              'info'
            );
            emitState('PEER_PARTIAL_CLAIM');
          }
        } else if (msg.type === 'INSUFFICIENT_BALANCE_PAUSE') {
          stoppedByPeerClaim = false;
          if (timer.isRunning()) {
            timer.stop();
            onLog('🛑 其他窗口下单检测到账户余额不足，本窗口已同步暂停，请充值后再启动！', 'error');
            emitState('ABORTED_INSUFFICIENT_BALANCE');
          }
        } else if (msg.type === 'QUOTA_ROLLBACK') {
          const activeRules = normalizeGpuTargets(config).filter((r) => r.enabled !== false);
          const rem = quotaCoordinator.getRemainingRules(activeRules);
          if (stoppedByPeerClaim && !timer.isRunning() && rem.length > 0) {
            stoppedByPeerClaim = false;
            timer.start(() => state.nextDelayMs);
            onLog('🔄 其他窗口预占提交未成交并回退了配额，本窗口自动恢复轮询抢卡！', 'info');
            emitState('RUNNING');
          } else {
            emitState('IDLE');
          }
        } else if (msg.type === 'QUOTA_RESET') {
          stoppedByPeerClaim = false;
          emitState('IDLE');
        }
      });
    }

    function start() {
      stoppedByPeerClaim = false;
      if (isEngineFullyLocked()) {
        onLog('🔒 当前所有目标显卡均已抢满配额（防重锁生效），如需继续抢请先重置对应显卡配额！', 'warn');
        emitState('LOCKED');
        return;
      }
      if (!Array.isArray(config.targetRegions) || config.targetRegions.length === 0) {
        onLog('⚠️ 请至少点选 1 个要监控的目标大区！', 'error');
        emitState('PAUSED');
        return;
      }
      const bMode = BILLING_MODES[config.billingType] || BILLING_MODES.daily;
      const remRules = quotaCoordinator
        ? quotaCoordinator.getRemainingRules(normalizeGpuTargets(config))
        : normalizeGpuTargets(config);
      const ruleSummary = remRules
        .map((r) => r.requiredGpuCount + 'x ' + r.gpuModel + '(<=￥' + r.maxUnitPrice + ')')
        .join(', ');
      onLog(
        '🚀 启动 ' +
          (config.minIntervalMs / 1000).toFixed(1) +
          '~' +
          (config.maxIntervalMs / 1000).toFixed(1) +
          's 轮询：[' +
          config.targetRegions.join(' / ') +
          '] | ' +
          bMode.fullLabel +
          ' | 目标: ' +
          ruleSummary,
        'info'
      );
      timer.start(() => state.nextDelayMs);
      emitState('RUNNING');
      step();
    }

    function stop() {
      stoppedByPeerClaim = false;
      timer.stop();
      onLog('⏸ 已暂停挂机轮询', 'info');
      emitState('PAUSED');
    }

    function destroy() {
      timer.stop();
      if (unsubCoordinator) {
        unsubCoordinator();
        unsubCoordinator = null;
      }
    }

    return {
      step,
      start,
      stop,
      destroy,
      updateConfig,
      getState: () => Object.assign({}, state, { running: timer.isRunning(), locked: isEngineFullyLocked() })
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

    function startAlarm(summaryText, webhookUrl, customTitle) {
      const title = customTitle || '🎉 AutoDL 目标 GPU 已自动抢到并开机！';
      const detail = summaryText || '已自动配置并创建开机占卡，请尽快上机检查！';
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
          document.title = toggle ? '【🎉已抢到 GPU！】' : originalTitle;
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

  function discoverRegionsFromPage(engineRoot, savedRegions) {
    const seen = new Set();
    const list = [];
    function addRegion(name) {
      const clean = String(name || '')
        .replace(/\s*[\(（].*?[\)）]\s*$/, '')
        .replace(/\s+/g, '')
        .trim();
      if (!clean || clean === '全部' || clean.length > 12) return;
      if (!seen.has(clean)) {
        seen.add(clean);
        list.push(clean);
      }
    }

    // 优先把页面上真实存在的地区按钮顺序纳入，再补充内置主流大区与已保存大区
    if (engineRoot && engineRoot.querySelectorAll) {
      const nodes = Array.from(engineRoot.querySelectorAll('.region-section .el-radio-button, .region-item, .el-radio-button, .el-tabs__item'));
      nodes.forEach((el) => {
        if (el.closest && el.closest('#autodl-sniper-hud')) return;
        if (el.closest && el.closest('table, .el-table')) return;
        const txt = (el.textContent || '').replace(/\s+/g, ' ').trim();
        if (isRegionOptionNode(el, txt)) {
          addRegion(txt);
        }
      });
    }
    PRESET_REGIONS.forEach(addRegion);
    (savedRegions || []).forEach(addRegion);
    return list;
  }

  function discoverGpuModelsFromPage(engineRoot) {
    const seen = new Set();
    const list = [];
    function addGpu(name) {
      const clean = String(name || '')
        .replace(/\s*[\(（\[][\d\s\/]+[\)）\]]\s*$/, '')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean || clean === '全部' || clean.length > 26) return;
      const key = clean.toUpperCase();
      if (!seen.has(key)) {
        seen.add(key);
        list.push(clean);
      }
    }
    PRESET_GPU_MODELS.forEach(addGpu);
    if (engineRoot && engineRoot.querySelectorAll) {
      // 同时支持通用 .el-form-item（按标签“GPU类型/GPU型号/显卡”识别）与测试靶场容器
      const rows = Array.from(engineRoot.querySelectorAll('.gpu-filter-section, .el-form-item, .form-row'));
      rows.forEach((row) => {
        if (row.closest && row.closest('#autodl-sniper-hud')) return;
        if (row.querySelector('table, .el-table')) return;
        const rowTxt = (row.textContent || '').trim();
        if (!/(?:GPU\s*类型|GPU\s*型号|显卡型号|显卡类型)/i.test(rowTxt) && !row.classList.contains('gpu-filter-section')) {
          return;
        }
        const opts = Array.from(row.querySelectorAll('.el-checkbox, .el-radio-button, .gpu-filter-btn'));
        opts.forEach((el) => addGpu(extractSpacedText(el)));
      });
    }
    return list;
  }

  function mountHudPanel(container, options) {
    const opts = options || {};
    const hostContainer = container || (typeof document !== 'undefined' ? document.body : null);
    const engineRoot = opts.root || (typeof document !== 'undefined' ? document : null);
    const cfgStore = opts.configStorage || (typeof window !== 'undefined' ? window.localStorage : null);
    const tabStore =
      opts.tabSessionStorage !== undefined
        ? opts.tabSessionStorage
        : !opts.configStorage && typeof window !== 'undefined'
        ? window.sessionStorage
        : null;
    const lockStore = opts.lockStorage || (typeof window !== 'undefined' ? window.sessionStorage : null);

    const useLegacyBreakerOnly = Boolean(opts.breaker && !opts.quotaCoordinator && !opts.quotaStorage);
    const quotaCoordinator = useLegacyBreakerOnly
      ? null
      : opts.quotaCoordinator ||
        createMultiTabQuotaCoordinator({
          storage: opts.quotaStorage || opts.lockStorage || undefined,
          channel: opts.channel,
          tabId: opts.tabId
        });
    const breaker = opts.breaker || createCircuitBreaker(lockStore);
    const notifier = opts.notifier || createAlarmNotifier({ silentAudio: Boolean(opts.silentAudio) });

    let config = loadSavedConfig(cfgStore, tabStore);
    let activeBilling = config.billingType && BILLING_MODES[config.billingType] ? config.billingType : 'daily';
    let selectedRegions = new Set(config.targetRegions || FOUR_4090_REGIONS);
    let rulesState = normalizeGpuTargets(config);

    const allRegions = discoverRegionsFromPage(engineRoot, config.targetRegions);
    let allGpuModels = discoverGpuModelsFromPage(engineRoot);

    const existing = hostContainer.querySelector('#autodl-sniper-hud');
    if (existing) existing.remove();

    const logs = [];
    const hud = document.createElement('div');
    hud.id = 'autodl-sniper-hud';
    hud.style.cssText =
      'position:fixed;top:14px;right:14px;width:366px;max-height:calc(100vh - 28px);z-index:2147483640;background:#111827;color:#f9fafb;border-radius:12px;box-shadow:0 14px 32px rgba(0,0,0,0.45);font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;font-size:12px;border:1px solid #374151;display:flex;flex-direction:column;overflow:hidden;';

    const billingOrder = ['payg', 'daily', 'weekly', 'monthly', 'yearly'];
    const quickGpuCountButtons = [1, 2, 3, 4, 8];
    const allGpuCountSelectOptions = [1, 2, 3, 4, 5, 6, 7, 8, 10, 12];

    hud.innerHTML =
      '<style>' +
      '#autodl-sniper-hud .as-seg-btn{flex:1;padding:5px 0;border:1px solid #374151;background:#1f2937;color:#d1d5db;border-radius:5px;cursor:pointer;font-size:11px;font-weight:600;text-align:center;transition:all .12s}' +
      '#autodl-sniper-hud .as-seg-btn.is-selected{background:#2563eb;border-color:#3b82f6;color:#fff}' +
      '#autodl-sniper-hud .as-chip{padding:3px 8px;border:1px solid #374151;background:#1f2937;color:#9ca3af;border-radius:99px;cursor:pointer;font-size:11px;user-select:none;transition:all .12s}' +
      '#autodl-sniper-hud .as-chip.is-selected{background:#1d4ed8;border-color:#60a5fa;color:#fff;font-weight:600}' +
      '#autodl-sniper-hud .as-mini-link{background:none;border:none;color:#60a5fa;cursor:pointer;font-size:11px;padding:0 3px}' +
      '#autodl-sniper-hud .as-mini-link:hover{text-decoration:underline}' +
      '#autodl-sniper-hud .as-rule-card{background:#182132;border:1px solid #334155;border-radius:8px;padding:7px 8px;margin-bottom:6px}' +
      '</style>' +
      '<div style="background:#1f2937;padding:9px 14px;display:flex;align-items:center;justify-content:space-between;border-bottom:1px solid #374151;flex-shrink:0">' +
        '<div style="font-weight:700;font-size:13px;display:flex;align-items:center;gap:6px"><span>🎯 AutoDL 智能抢卡器</span><span data-role="badge" style="font-size:11px;padding:2px 7px;border-radius:99px;background:#374151;color:#d1d5db;font-weight:600">待命</span></div>' +
        '<button type="button" data-action="toggle-fold" style="background:transparent;border:none;color:#9ca3af;cursor:pointer;font-size:12px;padding:2px 6px">收起</button>' +
      '</div>' +
      '<div data-role="body" style="padding:11px 14px;overflow-y:auto">' +
        '<div style="margin-bottom:8px;color:#9ca3af;display:flex;justify-content:space-between;background:#0f172a;padding:5px 8px;border-radius:6px">' +
          '<span>当前大区：<strong data-role="cur-region" style="color:#60a5fa">-</strong></span>' +
          '<span>扫描轮次：<strong data-role="poll-count" style="color:#f3f4f6">0</strong></span>' +
        '</div>' +
        // 1. 计费方式分段选择
        '<div style="margin-bottom:9px">' +
          '<label style="display:block;color:#9ca3af;margin-bottom:4px">1. 计费方式</label>' +
          '<div style="display:flex;gap:4px">' +
            billingOrder
              .map((k) => {
                const m = BILLING_MODES[k];
                return (
                  '<button type="button" class="as-seg-btn ' +
                  (activeBilling === k ? 'is-selected' : '') +
                  '" data-billing-opt="' +
                  k +
                  '">' +
                  escapeHtml(m.label) +
                  '</button>'
                );
              })
              .join('') +
          '</div>' +
        '</div>' +
        // 2. 多显卡独立规则列表（每种卡独立设同机张数、需抢台数、单卡上限与配额进度）
        '<div style="margin-bottom:9px">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">' +
            '<label style="color:#9ca3af">2. 目标显卡列表（按型号独立记账停抢）</label>' +
            '<button type="button" class="as-mini-link" data-action="add-gpu-rule" style="font-weight:700">+ 添加显卡目标</button>' +
          '</div>' +
          '<div data-role="rules-container"></div>' +
        '</div>' +
        // 3. 大区胶囊点选（按当前窗口独立记忆）
        '<div style="margin-bottom:9px">' +
          '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:4px">' +
            '<label style="color:#9ca3af">3. 本窗口监控大区（多开窗口互不覆盖）</label>' +
            '<div>' +
              '<button type="button" class="as-mini-link" data-action="regions-4090">仅4090四区</button>' +
              '<button type="button" class="as-mini-link" data-action="regions-all">全选</button>' +
              '<button type="button" class="as-mini-link" data-action="regions-clear">清空</button>' +
            '</div>' +
          '</div>' +
          '<div data-role="region-chips" style="display:flex;flex-wrap:wrap;gap:5px">' +
            allRegions
              .map(
                (r) =>
                  '<span class="as-chip ' +
                  (selectedRegions.has(r) ? 'is-selected' : '') +
                  '" data-region-chip="' +
                  escapeHtml(r) +
                  '">' +
                  escapeHtml(r) +
                  '</span>'
              )
              .join('') +
          '</div>' +
          '<input data-field="targetRegions" type="hidden" value="' + escapeHtml(Array.from(selectedRegions).join(', ')) + '" />' +
        '</div>' +
        // 4. 时间间隔与合计预算摘要
        '<div style="display:flex;gap:8px;align-items:flex-end;margin-bottom:7px">' +
          '<div style="flex:1">' +
            '<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:3px">' +
              '<label style="color:#9ca3af">4. 轮询间隔(秒)</label>' +
              '<div>' +
                '<button type="button" class="as-mini-link" data-interval-preset="1-2">1~2s</button>' +
                '<button type="button" class="as-mini-link" data-interval-preset="2-4">2~4s</button>' +
                '<button type="button" class="as-mini-link" data-interval-preset="4-6">4~6s</button>' +
              '</div>' +
            '</div>' +
            '<div style="display:flex;gap:4px;align-items:center">' +
              '<input data-field="minSec" type="number" min="0.4" max="60" step="0.5" value="' +
              escapeHtml((config.minIntervalMs / 1000).toFixed(1)) +
              '" style="width:50%;box-sizing:border-box;padding:5px 4px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
              '<span>~</span>' +
              '<input data-field="maxSec" type="number" min="0.5" max="60" step="0.5" value="' +
              escapeHtml((config.maxIntervalMs / 1000).toFixed(1)) +
              '" style="width:50%;box-sizing:border-box;padding:5px 4px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px" />' +
            '</div>' +
          '</div>' +
          '<div style="flex:1;text-align:right;color:#fbbf24;font-size:11px;padding-bottom:4px">' +
            '<span data-role="count-summary">' +
            escapeHtml(rulesState[0].requiredGpuCount) +
            '</span>卡单台上限：￥<strong data-role="total-cap">' +
            escapeHtml(Number((rulesState[0].maxUnitPrice * rulesState[0].requiredGpuCount).toFixed(2))) +
            '</strong>/<span data-role="short-unit-summary">' +
            escapeHtml(BILLING_MODES[activeBilling].shortUnit) +
            '</span>' +
          '</div>' +
        '</div>' +
        '<div style="margin-bottom:9px">' +
          '<input data-field="webhookUrl" type="text" placeholder="可选 Webhook(飞书/钉钉/企微/Bark/Server酱)" value="' +
          escapeHtml(config.webhookUrl) +
          '" style="width:100%;box-sizing:border-box;padding:5px 8px;border-radius:6px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:11px" />' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:7px">' +
          '<button type="button" data-action="toggle-run" style="flex:1.4;background:#10b981;color:#fff;border:none;padding:7px 0;border-radius:6px;cursor:pointer;font-weight:700;font-size:12px">🚀 开始挂机</button>' +
          '<button type="button" data-action="save-config" style="flex:1;background:#2563eb;color:#fff;border:none;padding:7px 0;border-radius:6px;cursor:pointer;font-weight:600;font-size:12px">💾 保存配置</button>' +
        '</div>' +
        '<div style="display:flex;gap:6px;margin-bottom:9px">' +
          '<button type="button" data-action="test-alarm" style="flex:1;background:#374151;color:#e5e7eb;border:none;padding:5px 0;border-radius:6px;cursor:pointer;font-size:11px">🔔 试听/停铃</button>' +
          '<button type="button" data-action="reset-lock" style="flex:1;background:#374151;color:#fca5a5;border:none;padding:5px 0;border-radius:6px;cursor:pointer;font-size:11px">🔓 重置全部配额锁</button>' +
        '</div>' +
        '<div data-role="log-box" style="background:#030712;border:1px solid #1f2937;border-radius:6px;padding:7px 8px;height:98px;overflow-y:auto;font-family:Consolas,monospace;font-size:11px;line-height:1.45;color:#9ca3af"></div>' +
      '</div>';

    hostContainer.appendChild(hud);

    const badgeEl = hud.querySelector('[data-role="badge"]');
    const curRegionEl = hud.querySelector('[data-role="cur-region"]');
    const pollCountEl = hud.querySelector('[data-role="poll-count"]');
    const totalCapEl = hud.querySelector('[data-role="total-cap"]');
    const countSummaryEl = hud.querySelector('[data-role="count-summary"]');
    const shortUnitSummaryEl = hud.querySelector('[data-role="short-unit-summary"]');
    const rulesContainerEl = hud.querySelector('[data-role="rules-container"]');
    const hiddenRegionsInput = hud.querySelector('[data-field="targetRegions"]');
    const logBoxEl = hud.querySelector('[data-role="log-box"]');
    const toggleRunBtn = hud.querySelector('[data-action="toggle-run"]');
    const bodyEl = hud.querySelector('[data-role="body"]');
    const foldBtn = hud.querySelector('[data-action="toggle-fold"]');
    const regionChipsBoxEl = hud.querySelector('[data-role="region-chips"]');

    function pullDomIntoRulesState() {
      const cards = Array.from(rulesContainerEl.querySelectorAll('[data-rule-row]'));
      cards.forEach((card, idx) => {
        const rule = rulesState[idx];
        if (!rule) return;
        const sel = card.querySelector('[data-rule-field="gpuModelSelect"]');
        const cust = card.querySelector('[data-rule-field="customGpuModel"]');
        const cntSel = card.querySelector('[data-rule-field="requiredGpuCount"]');
        const ordInp = card.querySelector('[data-rule-field="targetOrderCount"]');
        const prInp = card.querySelector('[data-rule-field="maxUnitPrice"]');
        const d4090 = card.querySelector('[data-rule-field="allow4090D"]');

        if (sel) {
          rule._isCustom = sel.value === '__custom__';
          rule.gpuModel = sel.value === '__custom__' ? (cust ? cust.value : '') : sel.value;
        }
        if (cntSel) {
          rule.requiredGpuCount = Math.max(1, parseInt(cntSel.value, 10) || 1);
        }
        if (ordInp) {
          rule.targetOrderCount = Math.max(1, parseInt(ordInp.value, 10) || 1);
        }
        if (prInp) {
          const pv = parseFloat(prInp.value);
          if (Number.isFinite(pv) && pv > 0) {
            rule.maxUnitPrice = pv;
            rule.priceCapByBilling = rule.priceCapByBilling || Object.assign({}, DEFAULT_PRICE_CAPS);
            rule.priceCapByBilling[activeBilling] = pv;
          } else {
            rule._rawInvalidPrice = prInp.value;
          }
        }
        if (d4090) {
          rule.allow4090D = !rule._isCustom && /^RTX\s*4090$/i.test(rule.gpuModel) && Boolean(d4090.checked);
        }
      });
    }

    function refreshBudgetSummary() {
      pullDomIntoRulesState();
      const first = rulesState[0] || { requiredGpuCount: 2, maxUnitPrice: BILLING_MODES[activeBilling].defaultCap };
      const mode = BILLING_MODES[activeBilling];
      countSummaryEl.textContent = String(first.requiredGpuCount);
      totalCapEl.textContent = String(Number((first.maxUnitPrice * first.requiredGpuCount).toFixed(2)));
      shortUnitSummaryEl.textContent = mode.shortUnit;
      hud.querySelectorAll('[data-role="price-unit-label"]').forEach((lb) => {
        lb.textContent = '单卡上限(' + mode.unitText + ')';
      });
    }

    function refreshQuotaBadgesOnly() {
      const cards = Array.from(rulesContainerEl.querySelectorAll('[data-rule-row]'));
      cards.forEach((card, idx) => {
        const rule = rulesState[idx];
        if (!rule) return;
        const qBadge = card.querySelector('[data-role="rule-quota-badge"]');
        if (!qBadge) return;
        const modelName = (rule.gpuModel || '').trim() || '未填';
        const claimed = quotaCoordinator ? quotaCoordinator.getClaimedCount(modelName) : breaker.isLocked() ? 1 : 0;
        const targetOrd = Math.max(1, Number(rule.targetOrderCount) || 1);
        const done = claimed >= targetOrd;
        qBadge.textContent = (done ? '✅ ' : '⏳ ') + claimed + '/' + targetOrd + '台';
        qBadge.style.background = done ? '#065f46' : '#1e293b';
        qBadge.style.color = done ? '#6ee7b7' : '#93c5fd';
      });
    }

    function renderRulesCards() {
      const mode = BILLING_MODES[activeBilling];
      rulesContainerEl.innerHTML = rulesState
        .map((rule, idx) => {
          const matchedPreset = allGpuModels.find((m) => m.toUpperCase() === String(rule.gpuModel || '').trim().toUpperCase());
          const isCustom = Boolean(rule._isCustom) || (!matchedPreset && String(rule.gpuModel || '').trim() !== '');
          const selectVal = isCustom ? '__custom__' : matchedPreset || allGpuModels[0] || 'RTX 4090';
          const customVal = isCustom ? String(rule.gpuModel || '') : '';
          const quickOpts = quickGpuCountButtons.slice();
          if (quickOpts.indexOf(rule.requiredGpuCount) === -1) {
            quickOpts.push(rule.requiredGpuCount);
            quickOpts.sort((a, b) => a - b);
          }
          const selectCountOpts = allGpuCountSelectOptions.slice();
          if (selectCountOpts.indexOf(rule.requiredGpuCount) === -1) {
            selectCountOpts.push(rule.requiredGpuCount);
            selectCountOpts.sort((a, b) => a - b);
          }
          const claimed = quotaCoordinator ? quotaCoordinator.getClaimedCount(rule.gpuModel) : breaker.isLocked() ? 1 : 0;
          const targetOrd = Math.max(1, Number(rule.targetOrderCount) || 1);
          const done = claimed >= targetOrd;

          return (
            '<div class="as-rule-card" data-rule-row="' +
            idx +
            '">' +
            '<div style="display:flex;align-items:center;gap:5px;margin-bottom:5px">' +
              '<select data-rule-field="gpuModelSelect" ' +
              (idx === 0 ? 'data-field="gpuModelSelect" ' : '') +
              'style="flex:1;min-width:0;padding:4px 6px;border-radius:5px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:12px">' +
                allGpuModels
                  .map((m) => '<option value="' + escapeHtml(m) + '" ' + (m === selectVal ? 'selected' : '') + '>' + escapeHtml(m) + '</option>')
                  .join('') +
                '<option value="__custom__" ' +
                (selectVal === '__custom__' ? 'selected' : '') +
                '>自定义型号...</option>' +
              '</select>' +
              '<span data-role="rule-quota-badge" style="padding:2px 6px;border-radius:99px;font-size:11px;font-weight:600;white-space:nowrap;background:' +
              (done ? '#065f46' : '#1e293b') +
              ';color:' +
              (done ? '#6ee7b7' : '#93c5fd') +
              '">' +
              (done ? '✅ ' : '⏳ ') +
              claimed +
              '/' +
              targetOrd +
              '台</span>' +
              '<button type="button" data-action="reset-rule-quota" data-rule-idx="' +
              idx +
              '" title="重置该显卡已抢台数" style="background:#374151;border:none;color:#cbd5e1;border-radius:4px;padding:2px 6px;cursor:pointer;font-size:11px">↺</button>' +
              (rulesState.length > 1
                ? '<button type="button" data-action="remove-rule" data-rule-idx="' +
                  idx +
                  '" title="删除此显卡目标" style="background:#450a0a;border:none;color:#fca5a5;border-radius:4px;padding:2px 6px;cursor:pointer;font-size:11px">✕</button>'
                : '') +
            '</div>' +
            '<input data-rule-field="customGpuModel" ' +
            (idx === 0 ? 'data-field="customGpuModel" ' : '') +
            'type="text" placeholder="输入自定义显卡型号，如 MTT S4000" value="' +
            escapeHtml(customVal) +
            '" style="display:' +
            (selectVal === '__custom__' ? 'block' : 'none') +
            ';width:100%;box-sizing:border-box;padding:4px 7px;border-radius:5px;border:1px solid #60a5fa;background:#1f2937;color:#fff;font-size:12px;margin-bottom:5px" />' +
            (idx === 0
              ? '<div style="display:flex;gap:4px;margin-bottom:5px">' +
                quickOpts
                  .map(
                    (n) =>
                      '<button type="button" class="as-seg-btn ' +
                      (rule.requiredGpuCount === n ? 'is-selected' : '') +
                      '" data-gpu-count="' +
                      n +
                      '">' +
                      n +
                      '卡</button>'
                  )
                  .join('') +
                '</div>'
              : '') +
            '<div style="display:flex;gap:6px;align-items:flex-end">' +
              '<div style="flex:0.9">' +
                '<label style="display:block;color:#9ca3af;font-size:10px;margin-bottom:2px">同机张数</label>' +
                '<select data-rule-field="requiredGpuCount" style="width:100%;padding:4px 4px;border-radius:5px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:11px">' +
                  selectCountOpts
                    .map((n) => '<option value="' + n + '" ' + (rule.requiredGpuCount === n ? 'selected' : '') + '>' + n + '张/台</option>')
                    .join('') +
                '</select>' +
              '</div>' +
              '<div style="flex:0.8">' +
                '<label style="display:block;color:#9ca3af;font-size:10px;margin-bottom:2px">需抢台数</label>' +
                '<input data-rule-field="targetOrderCount" type="number" min="1" max="20" step="1" value="' +
                escapeHtml(targetOrd) +
                '" style="width:100%;box-sizing:border-box;padding:4px 5px;border-radius:5px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:11px" />' +
              '</div>' +
              '<div style="flex:1.2">' +
                '<label data-role="price-unit-label" style="display:block;color:#9ca3af;font-size:10px;margin-bottom:2px">单卡上限(' +
                escapeHtml(mode.unitText) +
                ')</label>' +
                '<input data-rule-field="maxUnitPrice" ' +
                (idx === 0 ? 'data-field="maxDailyUnitPrice" ' : '') +
                'type="number" min="0.1" max="999999" step="0.1" value="' +
                escapeHtml(rule.maxUnitPrice) +
                '" style="width:100%;box-sizing:border-box;padding:4px 6px;border-radius:5px;border:1px solid #4b5563;background:#1f2937;color:#fff;font-size:11px" />' +
              '</div>' +
            '</div>' +
            '<label data-role="allow-4090d-wrap" style="display:' +
            (!isCustom && /^RTX\s*4090$/i.test(selectVal) ? 'flex' : 'none') +
            ';align-items:center;gap:4px;cursor:pointer;color:#cbd5e1;font-size:10px;margin-top:4px"><input type="checkbox" data-rule-field="allow4090D" ' +
            (idx === 0 ? 'data-field="allow4090D" ' : '') +
            (rule.allow4090D ? 'checked' : '') +
            ' />兼容 RTX 4090D</label>' +
            '</div>'
          );
        })
        .join('');

      bindRuleCardEvents();
    }

    function bindRuleCardEvents() {
      Array.from(rulesContainerEl.querySelectorAll('[data-rule-row]')).forEach((card, idx) => {
        const sel = card.querySelector('[data-rule-field="gpuModelSelect"]');
        const cust = card.querySelector('[data-rule-field="customGpuModel"]');
        const cntSel = card.querySelector('[data-rule-field="requiredGpuCount"]');
        const ordInp = card.querySelector('[data-rule-field="targetOrderCount"]');
        const prInp = card.querySelector('[data-rule-field="maxUnitPrice"]');
        const d4090Wrap = card.querySelector('[data-role="allow-4090d-wrap"]');
        const d4090 = card.querySelector('[data-rule-field="allow4090D"]');

        if (sel) {
          sel.addEventListener('change', () => {
            const v = sel.value;
            if (cust) cust.style.display = v === '__custom__' ? 'block' : 'none';
            if (d4090Wrap) d4090Wrap.style.display = /^RTX\s*4090$/i.test(v) ? 'flex' : 'none';
            pullDomIntoRulesState();
            refreshQuotaBadgesOnly();
            if (v !== '__custom__') syncLiveIfRunning();
          });
        }
        if (cust) {
          cust.addEventListener('input', () => {
            pullDomIntoRulesState();
            refreshQuotaBadgesOnly();
          });
          cust.addEventListener('change', syncLiveIfRunning);
        }
        if (cntSel) {
          cntSel.addEventListener('change', () => {
            if (idx === 0) {
              const nVal = parseInt(cntSel.value, 10) || 1;
              card.querySelectorAll('[data-gpu-count]').forEach((b) => {
                b.classList.toggle('is-selected', parseInt(b.getAttribute('data-gpu-count'), 10) === nVal);
              });
            }
            refreshBudgetSummary();
            syncLiveIfRunning();
          });
        }
        if (idx === 0) {
          card.querySelectorAll('[data-gpu-count]').forEach((btn) => {
            btn.addEventListener('click', () => {
              const nVal = parseInt(btn.getAttribute('data-gpu-count'), 10) || 1;
              if (cntSel) cntSel.value = String(nVal);
              card.querySelectorAll('[data-gpu-count]').forEach((b) => {
                b.classList.toggle('is-selected', parseInt(b.getAttribute('data-gpu-count'), 10) === nVal);
              });
              refreshBudgetSummary();
              syncLiveIfRunning();
            });
          });
        }
        if (ordInp) {
          ordInp.addEventListener('change', () => {
            pullDomIntoRulesState();
            refreshQuotaBadgesOnly();
            syncLiveIfRunning();
          });
        }
        if (prInp) {
          prInp.addEventListener('input', refreshBudgetSummary);
          prInp.addEventListener('change', () => {
            refreshBudgetSummary();
            syncLiveIfRunning();
          });
        }
        if (d4090) {
          d4090.addEventListener('change', () => {
            pullDomIntoRulesState();
            syncLiveIfRunning();
          });
        }
      });

      rulesContainerEl.querySelectorAll('[data-action="reset-rule-quota"]').forEach((btn) => {
        btn.addEventListener('click', () => {
          pullDomIntoRulesState();
          const idx = parseInt(btn.getAttribute('data-rule-idx'), 10);
          const rule = rulesState[idx];
          if (!rule) return;
          if (quotaCoordinator) {
            quotaCoordinator.resetModelQuota(rule.gpuModel);
          } else {
            breaker.reset();
          }
          refreshQuotaBadgesOnly();
          appendLog('↺ 已重置【' + rule.gpuModel + '】已抢台数配额', 'info');
        });
      });

      rulesContainerEl.querySelectorAll('[data-action="remove-rule"]').forEach((btn) => {
        btn.addEventListener('click', () => {
          pullDomIntoRulesState();
          const idx = parseInt(btn.getAttribute('data-rule-idx'), 10);
          if (rulesState.length <= 1) return;
          rulesState.splice(idx, 1);
          renderRulesCards();
          refreshBudgetSummary();
          syncLiveIfRunning();
        });
      });
    }

    renderRulesCards();

    hud.querySelector('[data-action="add-gpu-rule"]').addEventListener('click', () => {
      pullDomIntoRulesState();
      const usedKeys = new Set(rulesState.map((r) => normalizeGpuQuotaKey(r.gpuModel)));
      const nextModel =
        allGpuModels.find((m) => !usedKeys.has(normalizeGpuQuotaKey(m))) ||
        'A800';
      const defaultCap = BILLING_MODES[activeBilling].defaultCap;
      rulesState.push({
        id: 'rule-' + Date.now() + '-' + rulesState.length,
        enabled: true,
        gpuModel: nextModel,
        requiredGpuCount: 1,
        targetOrderCount: 1,
        maxUnitPrice: defaultCap,
        priceCapByBilling: Object.assign({}, DEFAULT_PRICE_CAPS),
        allow4090D: false
      });
      renderRulesCards();
      refreshBudgetSummary();
    });

    function bindSingleRegionChip(chip) {
      chip.addEventListener('click', () => {
        const rName = chip.getAttribute('data-region-chip');
        if (selectedRegions.has(rName)) {
          selectedRegions.delete(rName);
        } else {
          selectedRegions.add(rName);
        }
        syncRegionChipsUi();
        syncLiveIfRunning();
      });
    }

    function refreshDiscoveredOptions() {
      const latestRegions = discoverRegionsFromPage(engineRoot, Array.from(selectedRegions));
      const existingChipSet = new Set(
        Array.from(hud.querySelectorAll('[data-region-chip]')).map((c) => c.getAttribute('data-region-chip'))
      );
      latestRegions.forEach((r) => {
        if (!existingChipSet.has(r)) {
          allRegions.push(r);
          const span = document.createElement('span');
          span.className = 'as-chip ' + (selectedRegions.has(r) ? 'is-selected' : '');
          span.setAttribute('data-region-chip', r);
          span.textContent = r;
          regionChipsBoxEl.appendChild(span);
          bindSingleRegionChip(span);
        }
      });

      const latestGpus = discoverGpuModelsFromPage(engineRoot);
      const knownUpper = new Set(allGpuModels.map((g) => g.toUpperCase()));
      let addedGpu = false;
      latestGpus.forEach((g) => {
        if (!knownUpper.has(g.toUpperCase())) {
          knownUpper.add(g.toUpperCase());
          allGpuModels.push(g);
          addedGpu = true;
        }
      });
      if (addedGpu) {
        rulesContainerEl.querySelectorAll('[data-rule-field="gpuModelSelect"]').forEach((sel) => {
          const existingOptUpper = new Set(
            Array.from(sel.options)
              .filter((o) => o.value !== '__custom__')
              .map((o) => o.value.toUpperCase())
          );
          const customOpt = sel.querySelector('option[value="__custom__"]');
          allGpuModels.forEach((g) => {
            if (!existingOptUpper.has(g.toUpperCase())) {
              const opt = document.createElement('option');
              opt.value = g;
              opt.textContent = g;
              sel.insertBefore(opt, customOpt);
            }
          });
        });
      }
    }

    function syncRegionChipsUi() {
      const orderedSelected = [];
      hud.querySelectorAll('[data-region-chip]').forEach((chip) => {
        const rName = chip.getAttribute('data-region-chip');
        if (selectedRegions.has(rName)) {
          chip.classList.add('is-selected');
          orderedSelected.push(rName);
        } else {
          chip.classList.remove('is-selected');
        }
      });
      hiddenRegionsInput.value = orderedSelected.join(', ');
      if (tabStore && orderedSelected.length > 0) {
        try {
          tabStore.setItem(STORAGE_TAB_REGIONS_KEY, JSON.stringify(orderedSelected));
        } catch (_) {}
      }
      config = Object.assign({}, config, { targetRegions: orderedSelected });
    }

    function syncLiveIfRunning() {
      if (!engine || !engine.getState().running) return;
      const validated = validateAndCollectFormConfig();
      if (!validated.valid) {
        engine.stop();
        appendLog(validated.error + '（已自动暂停挂机）', 'error');
        return;
      }
      config = validated.config;
      saveConfigToStorage(config, cfgStore, tabStore);
      if (quotaCoordinator) quotaCoordinator.broadcastConfigUpdated();
      engine.updateConfig(config);
      appendLog(
        '⚡ 已实时热更新运行配置：' +
          config.gpuTargets.map((r) => r.requiredGpuCount + 'x ' + r.gpuModel).join(' + ') +
          ' [' +
          BILLING_MODES[config.billingType].fullLabel +
          ']',
        'info'
      );
    }

    hud.querySelectorAll('[data-billing-opt]').forEach((btn) => {
      btn.addEventListener('click', () => {
        pullDomIntoRulesState();
        activeBilling = btn.getAttribute('data-billing-opt');
        hud.querySelectorAll('[data-billing-opt]').forEach((b) => {
          b.classList.toggle('is-selected', b.getAttribute('data-billing-opt') === activeBilling);
        });
        rulesState.forEach((rule, idx) => {
          rule.priceCapByBilling = rule.priceCapByBilling || Object.assign({}, DEFAULT_PRICE_CAPS);
          rule.maxUnitPrice =
            rule.priceCapByBilling[activeBilling] !== undefined
              ? rule.priceCapByBilling[activeBilling]
              : BILLING_MODES[activeBilling].defaultCap;
          const card = rulesContainerEl.querySelector('[data-rule-row="' + idx + '"]');
          const prInp = card && card.querySelector('[data-rule-field="maxUnitPrice"]');
          if (prInp) prInp.value = String(rule.maxUnitPrice);
        });
        refreshBudgetSummary();
        syncLiveIfRunning();
      });
    });

    hud.querySelectorAll('[data-region-chip]').forEach(bindSingleRegionChip);
    hud.querySelector('[data-action="regions-4090"]').addEventListener('click', () => {
      selectedRegions = new Set(FOUR_4090_REGIONS);
      syncRegionChipsUi();
      syncLiveIfRunning();
    });
    hud.querySelector('[data-action="regions-all"]').addEventListener('click', () => {
      refreshDiscoveredOptions();
      selectedRegions = new Set(Array.from(hud.querySelectorAll('[data-region-chip]')).map((c) => c.getAttribute('data-region-chip')));
      syncRegionChipsUi();
      syncLiveIfRunning();
    });
    hud.querySelector('[data-action="regions-clear"]').addEventListener('click', () => {
      selectedRegions.clear();
      syncRegionChipsUi();
      syncLiveIfRunning();
    });

    hud.querySelectorAll('[data-interval-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const parts = (btn.getAttribute('data-interval-preset') || '1-2').split('-');
        hud.querySelector('[data-field="minSec"]').value = Number(parts[0]).toFixed(1);
        hud.querySelector('[data-field="maxSec"]').value = Number(parts[1]).toFixed(1);
        syncLiveIfRunning();
      });
    });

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
      quotaCoordinator,
      onLog: appendLog,
      onSuccess: (rec) => {
        refreshQuotaBadgesOnly();
        const modelName = rec.gpuModel || config.gpuModel || 'RTX 4090';
        const bLabel = rec.billingLabel || BILLING_MODES[activeBilling].fullLabel;
        const sUnit = rec.shortUnit || BILLING_MODES[activeBilling].shortUnit;
        const uPrice = rec.unitPrice !== undefined ? rec.unitPrice : rec.dailyPrice;
        const customTitle = '🎉 AutoDL ' + rec.gpuCount + 'x ' + modelName + '（' + bLabel + '）已抢到并开机！';
        const summary =
          '大区：' +
          rec.region +
          ' | 主机：' +
          rec.hostName +
          ' | ' +
          rec.gpuCount +
          'x ' +
          modelName +
          ' ' +
          bLabel +
          '（单价 ￥' +
          uPrice +
          '/' +
          sUnit +
          '，合计 ￥' +
          rec.totalPrice +
          '）已直接开机占卡！';
        notifier.startAlarm(summary, config.webhookUrl, customTitle);
      },
      onOrderRollback: () => {
        notifier.stopAlarm();
        refreshQuotaBadgesOnly();
      },
      onStateChange: (st) => {
        refreshDiscoveredOptions();
        refreshQuotaBadgesOnly();
        pollCountEl.textContent = String(st.pollCount || 0);
        if (st.currentRegion) {
          curRegionEl.textContent = st.currentRegion;
        }
        if (st.lastAction === 'STOPPED_BY_PEER') {
          badgeEl.textContent = '🛑 他窗已抢够';
          badgeEl.style.background = '#059669';
          badgeEl.style.color = '#fff';
          toggleRunBtn.textContent = '✅ 目标已满额';
          toggleRunBtn.style.background = '#4b5563';
        } else if (st.locked) {
          badgeEl.textContent = '🎉 已满额';
          badgeEl.style.background = '#059669';
          badgeEl.style.color = '#fff';
          toggleRunBtn.textContent = '🔒 已抢满停机';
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

    let unsubHudQuota = null;
    if (quotaCoordinator) {
      unsubHudQuota = quotaCoordinator.subscribe((msg) => {
        refreshQuotaBadgesOnly();
        if (msg && msg.type === 'SHARED_CONFIG_UPDATED' && !msg.isLocal) {
          const latest = loadSavedConfig(cfgStore, tabStore);
          rulesState = normalizeGpuTargets(latest);
          activeBilling = latest.billingType || activeBilling;
          hud.querySelectorAll('[data-billing-opt]').forEach((b) => {
            b.classList.toggle('is-selected', b.getAttribute('data-billing-opt') === activeBilling);
          });
          const minInp = hud.querySelector('[data-field="minSec"]');
          const maxInp = hud.querySelector('[data-field="maxSec"]');
          const whInp = hud.querySelector('[data-field="webhookUrl"]');
          if (minInp && latest.minIntervalMs) minInp.value = (latest.minIntervalMs / 1000).toFixed(1);
          if (maxInp && latest.maxIntervalMs) maxInp.value = (latest.maxIntervalMs / 1000).toFixed(1);
          if (whInp && latest.webhookUrl !== undefined) whInp.value = latest.webhookUrl;
          renderRulesCards();
          refreshBudgetSummary();
          const localRegs = Array.from(selectedRegions);
          config = Object.assign({}, latest, {
            targetRegions: localRegs.length > 0 ? localRegs : latest.targetRegions
          });
          engine.updateConfig(config);
          if (engine.getState().running) {
            if (engine.getState().locked) {
              engine.stop();
              appendLog('🛑 其他窗口更新共享配置后，本窗口目标均已满额，自动暂停！', 'info');
            } else {
              appendLog('🔄 已同步其他窗口修改的最新显卡目标与计费配置（保留本窗监控大区）', 'info');
            }
          }
        }
      });
    }

    function validateAndCollectFormConfig() {
      const orderedRegions = [];
      hud.querySelectorAll('[data-region-chip].is-selected').forEach((ch) => {
        orderedRegions.push(ch.getAttribute('data-region-chip'));
      });
      if (orderedRegions.length === 0) {
        return { valid: false, error: '⚠️ 未选中任何监控大区，请至少点击勾选 1 个大区！' };
      }

      const cards = Array.from(rulesContainerEl.querySelectorAll('[data-rule-row]'));
      const collectedRules = [];
      const seenGpuKeys = new Set();
      for (let i = 0; i < cards.length; i++) {
        const card = cards[i];
        const prevRule = rulesState[i] || {};
        const sel = card.querySelector('[data-rule-field="gpuModelSelect"]');
        const cust = card.querySelector('[data-rule-field="customGpuModel"]');
        const cntSel = card.querySelector('[data-rule-field="requiredGpuCount"]');
        const ordInp = card.querySelector('[data-rule-field="targetOrderCount"]');
        const prInp = card.querySelector('[data-rule-field="maxUnitPrice"]');
        const d4090 = card.querySelector('[data-rule-field="allow4090D"]');

        let chosenGpu = sel ? sel.value : 'RTX 4090';
        const isCust = chosenGpu === '__custom__';
        if (isCust) {
          const rawCustom = (cust ? cust.value : '').trim();
          if (!rawCustom) {
            return { valid: false, error: '⚠️ 第 ' + (i + 1) + ' 条显卡规则的自定义型号为空，请输入显卡型号！' };
          }
          chosenGpu = rawCustom;
        }

        const quotaKey = normalizeGpuQuotaKey(chosenGpu);
        if (seenGpuKeys.has(quotaKey)) {
          return {
            valid: false,
            error: '⚠️ 存在重复的显卡目标【' + chosenGpu + '】，请合并为一条规则并调大“需抢台数”！'
          };
        }
        seenGpuKeys.add(quotaKey);

        const priceVal = parseFloat(prInp ? prInp.value : '');
        if (!Number.isFinite(priceVal) || priceVal <= 0) {
          return { valid: false, error: '⚠️ 【' + chosenGpu + '】的单卡上限必须为大于 0 的数字！' };
        }

        const reqCnt = Math.max(1, parseInt(cntSel ? cntSel.value : '1', 10) || 1);
        const ordCnt = Math.max(1, parseInt(ordInp ? ordInp.value : '1', 10) || 1);
        const caps = Object.assign({}, DEFAULT_PRICE_CAPS, prevRule.priceCapByBilling || {});
        caps[activeBilling] = priceVal;

        collectedRules.push({
          id: prevRule.id || 'rule-' + (i + 1),
          enabled: true,
          _isCustom: isCust,
          gpuModel: chosenGpu,
          requiredGpuCount: reqCnt,
          targetOrderCount: ordCnt,
          maxUnitPrice: priceVal,
          priceCapByBilling: caps,
          allow4090D: !isCust && /^RTX\s*4090$/i.test(chosenGpu) && Boolean(d4090 && d4090.checked)
        });
      }

      rulesState = collectedRules;
      const primary = collectedRules[0];
      const minSec = parseFloat(hud.querySelector('[data-field="minSec"]').value);
      const maxSec = parseFloat(hud.querySelector('[data-field="maxSec"]').value);
      const webhookUrl = (hud.querySelector('[data-field="webhookUrl"]').value || '').trim();

      return {
        valid: true,
        config: Object.assign({}, config, {
          billingType: activeBilling,
          gpuModel: primary.gpuModel,
          requiredGpuCount: primary.requiredGpuCount,
          maxUnitPrice: primary.maxUnitPrice,
          maxDailyUnitPrice: primary.maxUnitPrice,
          priceCapByBilling: Object.assign({}, primary.priceCapByBilling),
          allow4090D: primary.allow4090D,
          gpuTargets: collectedRules.map((r) => ({
            id: r.id,
            enabled: true,
            gpuModel: r.gpuModel,
            requiredGpuCount: r.requiredGpuCount,
            targetOrderCount: r.targetOrderCount,
            maxUnitPrice: r.maxUnitPrice,
            priceCapByBilling: r.priceCapByBilling,
            allow4090D: r.allow4090D
          })),
          targetRegions: orderedRegions,
          minIntervalMs: Number.isFinite(minSec) && minSec >= 0.4 ? Math.round(minSec * 1000) : 1000,
          maxIntervalMs:
            Number.isFinite(maxSec) && maxSec >= (Number.isFinite(minSec) ? minSec : 1)
              ? Math.round(maxSec * 1000)
              : Math.max(2000, Number.isFinite(minSec) ? Math.round(minSec * 1000) : 2000),
          webhookUrl
        })
      };
    }

    hud.querySelector('[data-action="save-config"]').addEventListener('click', () => {
      const res = validateAndCollectFormConfig();
      if (!res.valid) {
        appendLog(res.error, 'error');
        return;
      }
      config = res.config;
      saveConfigToStorage(config, cfgStore, tabStore);
      if (quotaCoordinator) quotaCoordinator.broadcastConfigUpdated();
      engine.updateConfig(config);
      refreshBudgetSummary();
      refreshQuotaBadgesOnly();
      const bMode = BILLING_MODES[config.billingType];
      const rulesDesc = config.gpuTargets
        .map((r) => r.requiredGpuCount + 'x' + r.gpuModel + '*' + r.targetOrderCount + '台(<=￥' + r.maxUnitPrice + ')')
        .join(' + ');
      appendLog(
        '✅ 已保存：[' +
          bMode.fullLabel +
          '] ' +
          rulesDesc +
          ' | 本窗大区=' +
          config.targetRegions.join('/'),
        'success'
      );
    });

    toggleRunBtn.addEventListener('click', () => {
      notifier.unlockAudio();
      if (engine.getState().running) {
        engine.stop();
      } else {
        const res = validateAndCollectFormConfig();
        if (!res.valid) {
          appendLog(res.error, 'error');
          return;
        }
        config = res.config;
        saveConfigToStorage(config, cfgStore, tabStore);
        if (quotaCoordinator) quotaCoordinator.broadcastConfigUpdated();
        engine.updateConfig(config);
        refreshBudgetSummary();
        engine.start();
      }
    });

    hud.querySelector('[data-action="test-alarm"]').addEventListener('click', () => {
      notifier.unlockAudio();
      if (notifier.isAlarming()) {
        notifier.stopAlarm();
        appendLog('🔕 已停止响铃提醒', 'info');
      } else {
        const res = validateAndCollectFormConfig();
        const previewCfg = res.valid ? res.config : config;
        const bMode = BILLING_MODES[previewCfg.billingType] || BILLING_MODES.daily;
        notifier.startAlarm(
          '【试听演练】' +
            (previewCfg.targetRegions[0] || '目标区') +
            ' - ' +
            previewCfg.requiredGpuCount +
            'x ' +
            previewCfg.gpuModel +
            '（' +
            bMode.fullLabel +
            ' <=￥' +
            previewCfg.maxUnitPrice +
            '/' +
            bMode.shortUnit +
            '）已开机！',
          previewCfg.webhookUrl
        );
        appendLog('🔔 正在试听响铃' + (previewCfg.webhookUrl ? '（已同步发送测试 Webhook）' : '') + '，再点一次即可静音', 'info');
      }
    });

    function resetLock() {
      notifier.stopAlarm();
      if (quotaCoordinator) quotaCoordinator.resetAll();
      breaker.reset();
      engine.stop();
      refreshQuotaBadgesOnly();
      appendLog('🔓 已重置全局所有显卡配额锁，所有窗口均可重新挂机', 'info');
    }

    hud.querySelector('[data-action="reset-lock"]').addEventListener('click', resetLock);

    let folded = false;
    foldBtn.addEventListener('click', () => {
      folded = !folded;
      bodyEl.style.display = folded ? 'none' : 'block';
      foldBtn.textContent = folded ? '展开' : '收起';
    });

    appendLog('就绪：支持添加多种目标显卡并多开窗口分盯各大区', 'info');

    return {
      element: hud,
      engine,
      notifier,
      breaker,
      quotaCoordinator,
      resetLock,
      refreshDiscoveredOptions,
      getConfig: () => Object.assign({}, config),
      destroy: () => {
        if (unsubHudQuota) {
          unsubHudQuota();
          unsubHudQuota = null;
        }
        engine.destroy();
        if (quotaCoordinator && !opts.quotaCoordinator) {
          quotaCoordinator.destroy();
        }
        notifier.stopAlarm();
        hud.remove();
      }
    };
  }

  function mountInstanceSuccessRelay(container, options) {
    const opts = options || {};
    const hostContainer = container || (typeof document !== 'undefined' ? document.body : null);
    const breaker = opts.breaker || createCircuitBreaker();
    const quotaCoordinator =
      opts.quotaCoordinator ||
      (opts.breaker ? null : createMultiTabQuotaCoordinator({ storage: opts.quotaStorage }));
    const notifier = opts.notifier || createAlarmNotifier({ silentAudio: Boolean(opts.silentAudio) });
    const cfg = loadSavedConfig(opts.configStorage);

    const unackedList = quotaCoordinator ? quotaCoordinator.getUnacknowledgedOrders() : [];
    const legacyRec = breaker.getRecord();
    const record =
      unackedList.length > 0
        ? unackedList[0]
        : legacyRec && !legacyRec.acknowledged
        ? legacyRec
        : null;

    if (!record) {
      if (quotaCoordinator && !opts.quotaCoordinator) quotaCoordinator.destroy();
      return null;
    }

    const old = hostContainer.querySelector('#autodl-sniper-success-banner');
    if (old) old.remove();

    const banner = document.createElement('div');
    banner.id = 'autodl-sniper-success-banner';
    banner.style.cssText =
      'position:fixed;top:16px;left:50%;transform:translateX(-50%);z-index:2147483645;background:#065f46;color:#ecfdf5;padding:14px 22px;border-radius:10px;box-shadow:0 12px 30px rgba(0,0,0,0.35);border:2px solid #34d399;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;display:flex;align-items:center;gap:16px;max-width:90vw;';

    const modelName = record.gpuModel || 'RTX 4090';
    const bLabel = record.billingLabel || '包日';
    const sUnit = record.shortUnit || '日';
    const uPrice = record.unitPrice !== undefined ? record.unitPrice : record.dailyPrice;
    const gCount = record.gpuCount || 2;

    const summary =
      '【' +
      (record.region || '目标大区') +
      ' - ' +
      (record.hostName || '目标主机') +
      '】 ' +
      gCount +
      'x ' +
      modelName +
      ' ' +
      bLabel +
      '（单价 ￥' +
      uPrice +
      '/' +
      sUnit +
      '，合计 ￥' +
      record.totalPrice +
      '）已自动创建并正在开机占卡！';

    banner.innerHTML =
      '<div style="font-size:13px;line-height:1.5">' +
        '<div style="font-weight:700;font-size:15px;margin-bottom:2px">🎉 ' +
        escapeHtml(gCount + 'x ' + modelName + '（' + bLabel + '）') +
        ' 抢卡成功并已开机占卡！</div>' +
        '<div>' + escapeHtml(summary) + '</div>' +
      '</div>' +
      '<button type="button" data-action="ack-order" style="background:#10b981;color:#fff;border:none;padding:8px 16px;border-radius:8px;cursor:pointer;font-weight:700;white-space:nowrap;font-size:13px">我知道了（停止响铃）</button>';

    hostContainer.appendChild(banner);
    const relayWebhook = record.webhookSent ? '' : cfg.webhookUrl;
    notifier.startAlarm(summary, relayWebhook, '🎉 AutoDL ' + gCount + 'x ' + modelName + '（' + bLabel + '）已抢到并开机！');

    banner.querySelector('[data-action="ack-order"]').addEventListener('click', () => {
      notifier.stopAlarm();
      if (quotaCoordinator) quotaCoordinator.acknowledgeOrders();
      breaker.acknowledge();
      if (quotaCoordinator && !opts.quotaCoordinator) quotaCoordinator.destroy();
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

  function removeNavTip(hostContainer) {
    const oldTip = hostContainer && hostContainer.querySelector('#autodl-sniper-nav-tip');
    if (oldTip) oldTip.remove();
  }

  function mountMarketNavTip(hostContainer) {
    if (!hostContainer || hostContainer.querySelector('#autodl-sniper-nav-tip')) return;
    const tip = document.createElement('a');
    tip.id = 'autodl-sniper-nav-tip';
    tip.href = 'https://www.autodl.com/create';
    tip.style.cssText =
      'position:fixed;bottom:20px;right:20px;z-index:2147483640;background:#111827;color:#f9fafb;padding:9px 14px;border-radius:99px;box-shadow:0 8px 24px rgba(0,0,0,0.35);border:1px solid #3b82f6;font-family:system-ui,-apple-system,"Microsoft YaHei",sans-serif;font-size:12px;font-weight:600;text-decoration:none;display:flex;align-items:center;gap:6px;';
    tip.textContent = '🎯 AutoDL 智能抢卡器已就绪 -> 点此进入【创建实例页】开启挂机';
    hostContainer.appendChild(tip);
  }

  function bootForPathname(pathname, container, hudOpts) {
    const hostContainer = container || (typeof document !== 'undefined' ? document.body : null);
    if (!hostContainer) return;
    const path = String(pathname || '');

    if (path.indexOf('/create') === 0) {
      removeNavTip(hostContainer);
      if (!hostContainer.querySelector('#autodl-sniper-hud')) {
        activeHudController = mountHudPanel(hostContainer, Object.assign({ root: hostContainer === document.body ? document : hostContainer }, hudOpts || {}));
      }
      return;
    }

    if (path.indexOf('/console/instance') === 0) {
      removeNavTip(hostContainer);
      const prevHud = activeHudController;
      activeHudController = null;
      transitionToInstanceRelay(hostContainer, prevHud, hudOpts);
      return;
    }

    // 其他 AutoDL 页面（如 /home、/market/list 等）：卸载完整 HUD；若在算力市场页则展示右下角直达胶囊
    if (activeHudController) {
      activeHudController.destroy();
      activeHudController = null;
    }
    const strayHud = hostContainer.querySelector('#autodl-sniper-hud');
    if (strayHud) strayHud.remove();

    if (path.indexOf('/market') === 0) {
      mountMarketNavTip(hostContainer);
    } else {
      removeNavTip(hostContainer);
    }
  }

  function bootForCurrentUrl() {
    if (typeof window === 'undefined' || typeof document === 'undefined' || !document.body) return;
    bootForPathname(window.location.pathname || '', document.body);
  }

  const exported = {
    STORAGE_LOCK_KEY,
    STORAGE_CONFIG_KEY,
    STORAGE_QUOTA_KEY,
    STORAGE_TAB_REGIONS_KEY,
    BILLING_MODES,
    DEFAULT_PRICE_CAPS,
    DEFAULT_CONFIG,
    normalizeGpuQuotaKey,
    normalizeGpuTargets,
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
    createMultiTabQuotaCoordinator,
    computeJitterDelay,
    createWorkerTimer,
    createSniperEngine,
    createAlarmNotifier,
    mountHudPanel,
    mountInstanceSuccessRelay,
    transitionToInstanceRelay,
    bootForPathname,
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
