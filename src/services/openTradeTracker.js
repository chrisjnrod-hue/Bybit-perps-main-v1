const crypto = require('crypto');
const config = require('../config');
const {
  listOpenTrades,
  saveOpenTrade,
  updateOpenTradeStatus,
  getOpenTradeBySymbol,
  countOpenTrades
} = require('../db');
const { evaluateTrailingStop } = require('./trailingStopEngine');
const {
  evaluateAndSizeTrade,
  resolveBybitNetwork,
  invalidateAccountEquityCache
} = require('./liquidityGuard');
const { sendTelegramMessage } = require('./telegram');
const {
  formatTrailingStopAlert,
  formatTradeClosedAlert,
  formatTradeErrorAlert
} = require('./telegramFormatter');

const RECV_WINDOW = '5000';
const INSTRUMENT_CACHE_TTL_MS = 60 * 60 * 1000;
const POSITION_RECONCILE_DEFAULT_MS = 15 * 1000;
const DB_SAVE_MAX_ATTEMPTS = 3;
const TRADE_ALERT_DEDUPE_TTL_MS = 60 * 1000;
const TRADE_ERROR_DEDUPE_TTL_MS = 5 * 60 * 1000;
const TRADE_SKIP_DEDUPE_TTL_MS = 5 * 60 * 1000;
const AGREEMENT_BLOCK_TTL_MS = 24 * 60 * 60 * 1000;

const instrumentMetaCache = new Map();
const hedgeModeCache = new Map(); // key: baseUrl -> boolean
const leverageCache = new Map(); // key: `${baseUrl}:${symbol}` -> confirmed leverage number
const lastReconcileAtBySymbol = new Map();
const agreementBlockedBySymbol = new Map(); // key: `${baseUrl}:${symbol}` -> { blockedAt, retCode, retMsg }
const inFlightEntries = new Set();

function isAgreementRequiredError(res) {
  const code = Number(res?.retCode);
  const msg = String(res?.retMsg || '').toLowerCase();
  return (
    code === 110126 ||
    msg.includes('sign the required agreement') ||
    msg.includes('agreement before trading')
  );
}

function isAgreementBlocked(baseUrl, symbol) {
  const key = `${baseUrl}:${symbol}`;
  const entry = agreementBlockedBySymbol.get(key);
  if (!entry) {
    return false;
  }
  if (Date.now() - entry.blockedAt >= AGREEMENT_BLOCK_TTL_MS) {
    agreementBlockedBySymbol.delete(key);
    return false;
  }
  return true;
}

async function handleAgreementRequired(symbol, env, res, context = {}) {
  const key = `${env.baseUrl}:${symbol}`;
  const existing = agreementBlockedBySymbol.get(key);
  const alreadyBlocked =
    Boolean(existing) && Date.now() - existing.blockedAt < AGREEMENT_BLOCK_TTL_MS;

  if (alreadyBlocked) {
    return;
  }

  const retCode = res?.retCode ?? 110126;
  const retMsg = String(
    res?.retMsg || 'You must sign the required agreement before trading this contract.'
  );
  agreementBlockedBySymbol.set(key, {
    blockedAt: Date.now(),
    retCode,
    retMsg
  });

  const msg = `Bybit ${env.network} entry order failed (${retCode}): ${retMsg} (suppressing retries/alerts for 24h until agreement is signed).`;
  console.warn(`[openTradeTracker] ${symbol}: ${msg}`);
  await safeSendTradeAlert(
    formatTradeErrorAlert({
      symbol,
      severity: 'error',
      stage: context.stage || 'entry_order',
      side: context.side || null,
      network: env.network,
      message: msg,
      entryPrice: context.entryPrice ?? null,
      stopLoss: context.stopLoss ?? null,
      takeProfit: context.takeProfit ?? null
    }),
    `trade-err:${symbol}:agreement-required:${env.network}`,
    AGREEMENT_BLOCK_TTL_MS
  );
}

function safeInvalidateEquityCache() {
  if (typeof invalidateAccountEquityCache === 'function') {
    invalidateAccountEquityCache();
  }
}

function markAlertedError(error) {
  if (error && typeof error === 'object') {
    try {
      Object.defineProperty(error, '_tradeAlertSent', {
        value: true,
        enumerable: false,
        configurable: true
      });
    } catch (_) {
      // Ignore non-extensible error objects
    }
  }
  return error;
}

async function safeSendTradeAlert(
  text,
  dedupeKey,
  ttlMs = TRADE_ALERT_DEDUPE_TTL_MS
) {
  if (!text || typeof sendTelegramMessage !== 'function') {
    return null;
  }

  try {
    return await sendTelegramMessage(text, {
      dedupeKey,
      ttlMs
    });
  } catch (error) {
    console.warn(
      `[openTradeTracker] Telegram trade alert failed (${dedupeKey}): ${error.message}`
    );
    return null;
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function getHttpTimeoutMs() {
  const configured = Number(
    process.env.BYBIT_HTTP_TIMEOUT_MS ??
      config.BYBIT_HTTP_TIMEOUT_MS ??
      config.BYBIT_REST_TIMEOUT_MS ??
      10000
  );
  return Number.isFinite(configured) && configured >= 1000 ? configured : 10000;
}

function getPositionReconcileIntervalMs() {
  const configured = Number(
    process.env.POSITION_RECONCILE_INTERVAL_MS ??
      config.POSITION_RECONCILE_INTERVAL_MS ??
      POSITION_RECONCILE_DEFAULT_MS
  );
  return Number.isFinite(configured) && configured >= 0
    ? configured
    : POSITION_RECONCILE_DEFAULT_MS;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = getHttpTimeoutMs()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`HTTP request timed out after ${timeoutMs}ms: ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function isOpenTradesEnabled() {
  if (typeof config.ENABLE_OPEN_TRADES === 'boolean') {
    return config.ENABLE_OPEN_TRADES;
  }

  const raw = String(config.ENABLE_OPEN_TRADES ?? 'false')
    .trim()
    .toLowerCase();

  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function hasApiCredentials() {
  const apiKey = String(
    process.env.BYBIT_API_KEY || config.BYBIT_API_KEY || ''
  ).trim();
  const apiSecret = String(
    process.env.BYBIT_API_SECRET || config.BYBIT_API_SECRET || ''
  ).trim();

  return Boolean(apiKey && apiSecret);
}

function canExecuteLiveOrders() {
  return isOpenTradesEnabled() && hasApiCredentials();
}

function normalizeInternalSide(side = 'long') {
  const s = String(side || 'long').trim().toLowerCase();
  if (s === 'short' || s === 'sell') return 'short';
  return 'long';
}

function toBybitSide(side = 'long') {
  return normalizeInternalSide(side) === 'short' ? 'Sell' : 'Buy';
}

function oppositeBybitSide(bybitSide) {
  return bybitSide === 'Buy' ? 'Sell' : 'Buy';
}

function getActiveBybitCredentials() {
  return {
    apiKey: String(
      process.env.BYBIT_API_KEY || config.BYBIT_API_KEY || ''
    ).trim(),
    apiSecret: String(
      process.env.BYBIT_API_SECRET || config.BYBIT_API_SECRET || ''
    ).trim()
  };
}

function getExecutionEnv() {
  return resolveBybitNetwork(config);
}

function resolvePositionIdx(bybitSide, baseUrl) {
  const configuredRaw =
    process.env.BYBIT_POSITION_IDX !== undefined
      ? process.env.BYBIT_POSITION_IDX
      : config.BYBIT_POSITION_IDX;

  if (
    configuredRaw !== undefined &&
    configuredRaw !== null &&
    String(configuredRaw).trim() !== ''
  ) {
    const parsed = Number(configuredRaw);
    if ([0, 1, 2].includes(parsed)) {
      return parsed;
    }
  }

  if (hedgeModeCache.get(baseUrl) === true) {
    return bybitSide === 'Sell' ? 2 : 1;
  }

  return 0;
}

function isPositionIdxMismatch(res) {
  const code = Number(res?.retCode);
  const msg = String(res?.retMsg || '').toLowerCase();
  return code === 10001 && msg.includes('position idx');
}

function signBybitRequest(timestamp, apiKey, apiSecret, payload) {
  const signString = `${timestamp}${apiKey}${RECV_WINDOW}${payload}`;
  return crypto
    .createHmac('sha256', apiSecret)
    .update(signString)
    .digest('hex');
}

async function bybitPrivateRequest(method, path, payload = {}) {
  const { baseUrl, network } = getExecutionEnv();
  const { apiKey, apiSecret } = getActiveBybitCredentials();

  if (!apiKey || !apiSecret) {
    throw new Error('Missing BYBIT_API_KEY or BYBIT_API_SECRET.');
  }

  const timestamp = Date.now().toString();
  const upperMethod = method.toUpperCase();

  let url = `${baseUrl}${path}`;
  let bodyString = '';
  let signPayload = '';

  if (upperMethod === 'GET') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(payload)) {
      if (v !== undefined && v !== null && v !== '') {
        params.append(k, String(v));
      }
    }
    const qs = params.toString();
    if (qs) {
      url += `?${qs}`;
    }
    signPayload = qs;
  } else {
    bodyString = JSON.stringify(payload);
    signPayload = bodyString;
  }

  const signature = signBybitRequest(timestamp, apiKey, apiSecret, signPayload);

  const response = await fetchWithTimeout(url, {
    method: upperMethod,
    headers: {
      'X-BAPI-API-KEY': apiKey,
      'X-BAPI-SIGN': signature,
      'X-BAPI-TIMESTAMP': timestamp,
      'X-BAPI-RECV-WINDOW': RECV_WINDOW,
      'Content-Type': 'application/json'
    },
    ...(upperMethod === 'GET' ? {} : { body: bodyString })
  });

  if (!response.ok) {
    throw new Error(
      `Bybit ${network} HTTP ${response.status} on ${upperMethod} ${path}`
    );
  }

  const data = await response.json();
  return { ...data, network, baseUrl };
}

async function bybitPublicGet(path, params = {}) {
  const { baseUrl, network } = getExecutionEnv();
  const qs = new URLSearchParams(params).toString();
  const url = qs ? `${baseUrl}${path}?${qs}` : `${baseUrl}${path}`;

  const response = await fetchWithTimeout(url, { method: 'GET' });
  if (!response.ok) {
    throw new Error(`Bybit ${network} HTTP ${response.status} on GET ${path}`);
  }

  const data = await response.json();
  if (data.retCode !== 0) {
    throw new Error(
      `Bybit ${network} API error (${data.retCode}): ${data.retMsg}`
    );
  }

  return data;
}

function decimalsFromStep(stepStr) {
  const raw = String(stepStr ?? '').trim();
  if (!raw) return 0;

  // Handle scientific notation (e.g., "1e-7", "2.5E-6")
  const sciMatch = raw.match(/^([+-]?\d+)(?:\.(\d+))?[eE]([+-]?\d+)$/);
  if (sciMatch) {
    const fracLen = (sciMatch[2] || '').replace(/0+$/, '').length;
    const exp = parseInt(sciMatch[3], 10);
    return Math.max(0, fracLen - exp);
  }

  if (!raw.includes('.')) return 0;
  return raw.replace(/0+$/, '').split('.')[1]?.length || 0;
}

function roundToStep(value, step, mode = 'round') {
  const num = Number(value);
  const stepNum = Number(step);

  if (!Number.isFinite(num) || num <= 0) return null;
  if (!Number.isFinite(stepNum) || stepNum <= 0) return String(num);

  const decimals = Math.min(18, decimalsFromStep(step));
  const ratio = num / stepNum;
  const stepped =
    mode === 'floor'
      ? Math.floor(ratio + 1e-12) * stepNum
      : mode === 'ceil'
        ? Math.ceil(ratio - 1e-12) * stepNum
        : Math.round(ratio) * stepNum;

  if (!Number.isFinite(stepped) || stepped <= 0) {
    return null;
  }

  return stepped.toFixed(decimals);
}

async function getInstrumentMeta(symbol) {
  const { baseUrl } = getExecutionEnv();
  const cacheKey = `${baseUrl}:${symbol}`;
  const cached = instrumentMetaCache.get(cacheKey);

  if (cached && Date.now() - cached.cachedAt < INSTRUMENT_CACHE_TTL_MS) {
    return cached.meta;
  }

  const data = await bybitPublicGet('/v5/market/instruments-info', {
    category: 'linear',
    symbol
  });

  const info = data.result?.list?.[0];
  if (!info) {
    throw new Error(`Instrument metadata not found for ${symbol}`);
  }

  const meta = {
    qtyStep: info.lotSizeFilter?.qtyStep || '0.001',
    minOrderQty: Number(info.lotSizeFilter?.minOrderQty || 0),
    maxMktOrderQty: Number(
      info.lotSizeFilter?.maxMktOrderQty ||
        info.lotSizeFilter?.maxOrderQty ||
        0
    ),
    minNotionalValue: Number(info.lotSizeFilter?.minNotionalValue || 5),
    tickSize: info.priceFilter?.tickSize || '0.0001'
  };

  instrumentMetaCache.set(cacheKey, {
    cachedAt: Date.now(),
    meta
  });

  return meta;
}

async function fetchExecutionPrice(symbol) {
  const data = await bybitPublicGet('/v5/market/tickers', {
    category: 'linear',
    symbol
  });
  const ticker = data.result?.list?.[0];
  return Number(ticker?.markPrice || ticker?.lastPrice || 0);
}

async function fetchExecutionCandles(symbol, limit = 30, interval = 'D') {
  const data = await bybitPublicGet('/v5/market/kline', {
    category: 'linear',
    symbol,
    interval: String(interval || 'D'),
    limit: String(Math.max(15, Math.min(200, Number(limit) || 30)))
  });

  const rows = Array.isArray(data.result?.list) ? data.result.list : [];
  return rows
    .map((row) => ({
      open_time: Number(row[0] || 0),
      open: Number(row[1] || 0),
      high: Number(row[2] || 0),
      low: Number(row[3] || 0),
      close: Number(row[4] || 0),
      volume: Number(row[5] || 0)
    }))
    .filter((c) => Number.isFinite(c.open_time) && c.open_time > 0)
    .sort((a, b) => a.open_time - b.open_time);
}

async function fetchExecutionDailyCandles(symbol, limit = 30) {
  return fetchExecutionCandles(symbol, limit, 'D');
}

async function getLivePosition(symbol, expectedSide = 'Buy') {
  const data = await bybitPrivateRequest('GET', '/v5/position/list', {
    category: 'linear',
    symbol
  });

  if (data.retCode !== 0) {
    throw new Error(
      `Bybit position list error (${data.retCode}): ${data.retMsg}`
    );
  }

  const list = Array.isArray(data.result?.list) ? data.result.list : [];
  const match =
    list.find(
      (p) =>
        p.symbol === symbol &&
        Number(p.size || 0) > 0 &&
        (!expectedSide || p.side === expectedSide)
    ) ||
    list.find((p) => p.symbol === symbol && Number(p.size || 0) > 0) ||
    null;

  return match;
}

async function fetchFillDetails(symbol, bybitSide, fallbackPrice) {
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const pos = await getLivePosition(symbol, bybitSide);
      if (pos) {
        const avgPrice = Number(pos.avgPrice || 0);
        const size = Number(pos.size || 0);
        return {
          avgPrice: avgPrice > 0 ? avgPrice : fallbackPrice,
          size: size > 0 ? size : null,
          positionIdx: Number(pos.positionIdx || 0)
        };
      }
    } catch (error) {
      if (attempt === 2) {
        console.warn(
          `[openTradeTracker] Could not fetch fill details for ${symbol}: ${error.message}`
        );
      }
    }

    if (attempt < 2) {
      await delay(250);
    }
  }

  return { avgPrice: fallbackPrice, size: null, positionIdx: null };
}

async function ensureLeverage(symbol, leverage) {
  const env = getExecutionEnv();
  const levNum = Math.max(1, Number(leverage || config.DEFAULT_LEVERAGE || 1));
  const lev = String(levNum);
  const cacheKey = `${env.baseUrl}:${symbol}`;

  if (leverageCache.get(cacheKey) === levNum) {
    return { confirmed: true, cached: true };
  }

  try {
    const res = await bybitPrivateRequest('POST', '/v5/position/set-leverage', {
      category: 'linear',
      symbol,
      buyLeverage: lev,
      sellLeverage: lev
    });

    if (res.retCode === 0 || res.retCode === 110043) {
      leverageCache.set(cacheKey, levNum);
      return { confirmed: true, cached: false };
    }

    if (isAgreementRequiredError(res)) {
      await handleAgreementRequired(
        symbol,
        { baseUrl: env.baseUrl, network: res.network || env.network },
        res,
        { stage: 'set_leverage' }
      );
      return { confirmed: false, cached: false, agreementRequired: true };
    }

    const warnMsg = `${res.retCode} ${res.retMsg}`;
    console.warn(
      `[openTradeTracker] set-leverage warning for ${symbol} (${res.network}): ${warnMsg}`
    );
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'warn',
        stage: 'set_leverage',
        network: res.network || env.network,
        message: `Bybit set-leverage returned ${warnMsg}`
      }),
      `trade-lev:${symbol}:${res.retCode}`,
      TRADE_ERROR_DEDUPE_TTL_MS
    );
    return { confirmed: false, cached: false };
  } catch (error) {
    console.warn(
      `[openTradeTracker] set-leverage failed for ${symbol}: ${error.message}`
    );
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'warn',
        stage: 'set_leverage',
        network: env.network,
        message: error.message
      }),
      `trade-lev:${symbol}:error`,
      TRADE_ERROR_DEDUPE_TTL_MS
    );
    return { confirmed: false, cached: false };
  }
}

async function placeBybitMarketEntry(symbol, plan) {
  const env = getExecutionEnv();
  const bybitSide = toBybitSide(plan.side || 'long');
  const openCount = await countOpenTrades();
  const maxOpenTrades = Number(config.MAX_OPEN_TRADES || 3);

  if (openCount >= maxOpenTrades) {
    const skipMsg = `MAX_TRADES_REACHED (${openCount}/${maxOpenTrades})`;
    console.warn(
      `[openTradeTracker] Skipped ${env.network} order for ${symbol}: ${skipMsg}`
    );
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'skip',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: skipMsg
      }),
      `trade-skip:${symbol}:MAX_TRADES_REACHED`,
      TRADE_SKIP_DEDUPE_TTL_MS
    );
    return null;
  }

  if (isAgreementBlocked(env.baseUrl, symbol)) {
    return null;
  }

  const targetLeverage = Math.max(
    1,
    Number(plan.leverage || config.DEFAULT_LEVERAGE || 1)
  );
  const requestedNotional = Number(plan.notionalSizeUsd || 0);

  // Parallelize 50-level depth/equity sizing, instrument metadata, and uncached leverage setup
  const [sizing, meta, leverageResult] = await Promise.all([
    evaluateAndSizeTrade(symbol, bybitSide, {
      currentOpenTrades: openCount,
      leverage: targetLeverage,
      maxOpenTrades
    }),
    getInstrumentMeta(symbol),
    ensureLeverage(symbol, targetLeverage)
  ]);

  if (leverageResult?.agreementRequired || isAgreementBlocked(env.baseUrl, symbol)) {
    return null;
  }

  if (!sizing.execute) {
    console.warn(
      `[openTradeTracker] Skipped ${env.network} order for ${symbol}: ${sizing.reason}`,
      sizing.details || ''
    );
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'skip',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: `${sizing.reason || 'Liquidity/sizing check rejected entry'}`
      }),
      `trade-skip:${symbol}:${sizing.reason || 'sizing'}`,
      TRADE_SKIP_DEDUPE_TTL_MS
    );
    return null;
  }

  const effectiveNotional =
    requestedNotional > 0
      ? Math.min(requestedNotional, Number(sizing.notionalSizeUsd))
      : Number(sizing.notionalSizeUsd);

  if (!Number.isFinite(effectiveNotional) || effectiveNotional <= 0) {
    const msg = `Invalid notional size (${effectiveNotional})`;
    console.warn(`[openTradeTracker] ${msg} for ${symbol}`);
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'skip',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: msg
      }),
      `trade-skip:${symbol}:invalid-notional`,
      TRADE_SKIP_DEDUPE_TTL_MS
    );
    return null;
  }

  const orderBookRefPrice = Number(sizing.referencePrice || 0);
  const planPrice = Number(plan.price || 0);
  const maxSlippagePct = Math.max(
    0,
    Number(plan.slippagePercent ?? config.SLIPPAGE_PERCENT ?? 0.1)
  );

  // Guard against adverse entry drift exceeding configured SLIPPAGE_PERCENT
  if (orderBookRefPrice > 0 && planPrice > 0 && maxSlippagePct > 0) {
    const adverseSlippagePct =
      bybitSide === 'Buy'
        ? ((orderBookRefPrice - planPrice) / planPrice) * 100
        : ((planPrice - orderBookRefPrice) / planPrice) * 100;

    if (adverseSlippagePct > maxSlippagePct) {
      const msg = `SLIPPAGE_EXCEEDED (${adverseSlippagePct.toFixed(4)}% > max ${maxSlippagePct}%)`;
      console.warn(
        `[openTradeTracker] Skipped ${env.network} order for ${symbol}: ${msg}`
      );
      void safeSendTradeAlert(
        formatTradeErrorAlert({
          symbol,
          severity: 'skip',
          stage: 'entry_order',
          side: plan.side || 'long',
          network: env.network,
          message: msg,
          entryPrice: orderBookRefPrice
        }),
        `trade-skip:${symbol}:SLIPPAGE_EXCEEDED`,
        TRADE_SKIP_DEDUPE_TTL_MS
      );
      return null;
    }
  }

  const referencePrice =
    orderBookRefPrice > 0
      ? orderBookRefPrice
      : (await fetchExecutionPrice(symbol).catch(() => 0)) || planPrice;

  if (!(referencePrice > 0)) {
    const err = new Error(`Invalid reference price for ${symbol}`);
    await safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'error',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: err.message
      }),
      `trade-err:${symbol}:invalid-ref-price`,
      TRADE_ERROR_DEDUPE_TTL_MS
    );
    throw markAlertedError(err);
  }

  let rawQty = effectiveNotional / referencePrice;
  if (meta.maxMktOrderQty > 0 && rawQty > meta.maxMktOrderQty) {
    rawQty = meta.maxMktOrderQty;
  }

  const roundedQty = roundToStep(rawQty, meta.qtyStep, 'floor');
  const qtyNum = Number(roundedQty || 0);

  if (!roundedQty || qtyNum <= 0 || qtyNum < meta.minOrderQty) {
    const msg = `Qty ${roundedQty} below minOrderQty ${meta.minOrderQty}`;
    console.warn(`[openTradeTracker] ${msg} for ${symbol}`);
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'skip',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: msg
      }),
      `trade-skip:${symbol}:min-qty`,
      TRADE_SKIP_DEDUPE_TTL_MS
    );
    return null;
  }

  if (qtyNum * referencePrice < meta.minNotionalValue) {
    const msg = `Notional ${(qtyNum * referencePrice).toFixed(2)} below minNotional ${meta.minNotionalValue}`;
    console.warn(`[openTradeTracker] ${msg} for ${symbol}`);
    void safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'skip',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: msg
      }),
      `trade-skip:${symbol}:min-notional`,
      TRADE_SKIP_DEDUPE_TTL_MS
    );
    return null;
  }

  const slPercent = Number(plan.slPercent || config.DEFAULT_SL_PERCENT || 1.5);
  const tpPercent = Number(plan.tpPercent || config.DEFAULT_TP_PERCENT || 3);

  // Re-anchor SL/TP to execution reference price if plan price drifted materially
  let slPrice = Number(plan.stopLoss || 0);
  let tpPrice = Number(plan.takeProfit || 0);
  if (bybitSide === 'Buy') {
    if (!(slPrice > 0 && slPrice < referencePrice)) {
      slPrice = referencePrice * (1 - slPercent / 100);
    }
    if (!(tpPrice > 0 && tpPrice > referencePrice)) {
      tpPrice = referencePrice * (1 + tpPercent / 100);
    }
  } else {
    if (!(slPrice > 0 && slPrice > referencePrice)) {
      slPrice = referencePrice * (1 + slPercent / 100);
    }
    if (!(tpPrice > 0 && tpPrice < referencePrice)) {
      tpPrice = referencePrice * (1 - tpPercent / 100);
    }
  }

  const roundedSl = roundToStep(
    slPrice,
    meta.tickSize,
    bybitSide === 'Buy' ? 'floor' : 'ceil'
  );
  const roundedTp = roundToStep(
    tpPrice,
    meta.tickSize,
    bybitSide === 'Buy' ? 'ceil' : 'floor'
  );

  const slNum = Number(roundedSl || 0);
  const tpNum = Number(roundedTp || 0);
  const slValid =
    bybitSide === 'Buy'
      ? slNum > 0 && slNum < referencePrice
      : slNum > referencePrice;
  const tpValid =
    bybitSide === 'Buy'
      ? tpNum > referencePrice
      : tpNum > 0 && tpNum < referencePrice;

  if (!slValid) {
    const err = new Error(
      `Refusing to open unprotected ${bybitSide} position for ${symbol}: invalid SL ${roundedSl} vs reference ${referencePrice}`
    );
    await safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'error',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: err.message,
        entryPrice: referencePrice,
        stopLoss: roundedSl
      }),
      `trade-err:${symbol}:invalid-sl`,
      TRADE_ERROR_DEDUPE_TTL_MS
    );
    throw markAlertedError(err);
  }

  const positionIdx = resolvePositionIdx(bybitSide, env.baseUrl);
  const orderBody = {
    category: 'linear',
    symbol,
    side: bybitSide,
    orderType: 'Market',
    qty: roundedQty,
    positionIdx,
    orderLinkId: `mtf-${symbol}-${Date.now()}`.slice(0, 36),
    stopLoss: roundedSl,
    slTriggerBy: 'MarkPrice',
    tpslMode: 'Full',
    ...(tpValid
      ? {
          takeProfit: roundedTp,
          tpTriggerBy: 'MarkPrice'
        }
      : {})
  };

  let res = await bybitPrivateRequest('POST', '/v5/order/create', orderBody);

  // Auto-retry once in Hedge Mode if account rejects One-Way positionIdx=0
  if (isPositionIdxMismatch(res) && positionIdx === 0) {
    const hedgeIdx = bybitSide === 'Sell' ? 2 : 1;
    hedgeModeCache.set(env.baseUrl, true);
    res = await bybitPrivateRequest('POST', '/v5/order/create', {
      ...orderBody,
      positionIdx: hedgeIdx,
      orderLinkId: `mtf-${symbol}-${Date.now()}h`.slice(0, 36)
    });
  }

  if (res.retCode !== 0) {
    if (isAgreementRequiredError(res)) {
      await handleAgreementRequired(symbol, env, res, {
        stage: 'entry_order',
        side: plan.side || 'long',
        entryPrice: referencePrice,
        stopLoss: roundedSl,
        takeProfit: tpValid ? roundedTp : null
      });
      return null;
    }

    const err = new Error(
      `Bybit ${env.network} entry order failed (${res.retCode}): ${res.retMsg}`
    );
    await safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol,
        severity: 'error',
        stage: 'entry_order',
        side: plan.side || 'long',
        network: env.network,
        message: err.message,
        entryPrice: referencePrice,
        stopLoss: roundedSl,
        takeProfit: tpValid ? roundedTp : null
      }),
      `trade-err:${symbol}:entry-${res.retCode}`,
      TRADE_ALERT_DEDUPE_TTL_MS
    );
    throw markAlertedError(err);
  }

  agreementBlockedBySymbol.delete(`${env.baseUrl}:${symbol}`);
  safeInvalidateEquityCache();

  const fill = await fetchFillDetails(symbol, bybitSide, referencePrice);
  const filledQty = fill.size || qtyNum;
  const filledPrice = fill.avgPrice || referencePrice;

  console.log(
    `[openTradeTracker] Opened ${env.network} ${bybitSide} ${filledQty} ${symbol} @ ${filledPrice} (orderId=${res.result?.orderId || 'n/a'}, SL=${roundedSl}, TP=${tpValid ? roundedTp : 'none'}, posIdx=${fill.positionIdx ?? orderBody.positionIdx})`
  );

  return {
    orderId: res.result?.orderId || null,
    qty: filledQty,
    notionalSizeUsd: Number((filledQty * filledPrice).toFixed(2)),
    stopLoss: slNum,
    takeProfit: tpValid ? tpNum : tpPrice,
    referencePrice: filledPrice,
    network: env.network
  };
}

async function updateBybitTrailingStop(symbol, side, newStopLoss, previousStop = 0) {
  const env = getExecutionEnv();
  const bybitSide = toBybitSide(side);
  const meta = await getInstrumentMeta(symbol);
  const roundedSl = roundToStep(
    newStopLoss,
    meta.tickSize,
    bybitSide === 'Buy' ? 'floor' : 'ceil'
  );
  const roundedSlNum = Number(roundedSl);

  if (!roundedSl || !(roundedSlNum > 0)) {
    return { updated: false, notModified: false, alreadyClosed: false };
  }

  const prevStopNum = Number(previousStop || 0);
  if (prevStopNum > 0) {
    const isLong = bybitSide === 'Buy';
    const unchangedOrWorse = isLong
      ? roundedSlNum <= prevStopNum + 1e-12
      : roundedSlNum >= prevStopNum - 1e-12;
    if (unchangedOrWorse) {
      return {
        updated: false,
        notModified: true,
        alreadyClosed: false,
        stopLoss: prevStopNum
      };
    }
  }

  const position = await getLivePosition(symbol, bybitSide);

  if (!position) {
    return { updated: false, notModified: false, alreadyClosed: true };
  }

  const res = await bybitPrivateRequest('POST', '/v5/position/trading-stop', {
    category: 'linear',
    symbol,
    tpslMode: 'Full',
    positionIdx: Number(position.positionIdx || 0),
    stopLoss: roundedSl,
    slTriggerBy: 'MarkPrice'
  });

  // 34040 = "not modified"
  if (res.retCode === 34040) {
    return {
      updated: false,
      notModified: true,
      alreadyClosed: false,
      stopLoss: roundedSlNum
    };
  }

  if (res.retCode !== 0) {
    throw new Error(
      `Bybit ${env.network} trading-stop failed (${res.retCode}): ${res.retMsg}`
    );
  }

  return {
    updated: true,
    notModified: false,
    alreadyClosed: false,
    stopLoss: roundedSlNum
  };
}

async function closeBybitPosition(symbol, side, reason) {
  const env = getExecutionEnv();
  const bybitSide = toBybitSide(side);
  const position = await getLivePosition(symbol, bybitSide);

  if (!position) {
    console.log(
      `[openTradeTracker] ${symbol} already flat on ${env.network} (${reason}).`
    );
    return { alreadyClosed: true };
  }

  const qty = String(position.size || '0');
  if (Number(qty) <= 0) {
    return { alreadyClosed: true };
  }

  const res = await bybitPrivateRequest('POST', '/v5/order/create', {
    category: 'linear',
    symbol,
    side: oppositeBybitSide(position.side || bybitSide),
    orderType: 'Market',
    qty,
    reduceOnly: true,
    positionIdx: Number(position.positionIdx || 0),
    orderLinkId: `exit-${symbol}-${Date.now()}`.slice(0, 36)
  });

  if (res.retCode !== 0) {
    throw new Error(
      `Bybit ${env.network} close order failed (${res.retCode}): ${res.retMsg}`
    );
  }

  safeInvalidateEquityCache();

  console.log(
    `[openTradeTracker] Closed ${env.network} position ${qty} ${symbol} reason=${reason} orderId=${res.result?.orderId || 'n/a'}`
  );

  return { orderId: res.result?.orderId || null, qty };
}

async function resolveClosedTradePnl(
  symbol,
  trade,
  side,
  fallbackExitPrice = null,
  fallbackQty = null,
  liveOrdersEnabled = false
) {
  const entryFallback = Number(trade?.entry_price || 0);
  const exitFallback = Number(fallbackExitPrice || 0);
  const qtyFallback = Number(fallbackQty || trade?.qty || 0);
  const isShort = normalizeInternalSide(side) === "short";
  const expectedCloseSide = isShort ? "Buy" : "Sell";

  if (liveOrdersEnabled) {
    const openedRaw = trade?.opened_at || trade?.created_at || null;
    const openedAtMs = openedRaw ? new Date(openedRaw).getTime() : 0;

    const retryDelaysMs = [500, 1000, 1500];

    for (let attempt = 1; attempt <= retryDelaysMs.length; attempt += 1) {
      await delay(retryDelaysMs[attempt - 1]);

      try {
        const res = await bybitPrivateRequest("GET", "/v5/position/closed-pnl", {
          category: "linear",
          symbol,
          limit: 10
        });

        if (res.retCode === 0) {
          const rows = Array.isArray(res.result?.list) ? res.result.list : [];
          const candidates = rows
            .filter((row) => {
              if (String(row?.symbol || "").toUpperCase() !== String(symbol).toUpperCase()) {
                return false;
              }
              const sideOk = !row.side || row.side === expectedCloseSide;
              const rowTime = Number(row.updatedTime || row.createdTime || 0);
              const timeOk =
                !Number.isFinite(openedAtMs) ||
                openedAtMs <= 0 ||
                (rowTime > 0 && rowTime >= openedAtMs - 2000);
              const rowEntry = Number(row.avgEntryPrice || 0);
              const entryOk =
                !(entryFallback > 0) ||
                !(rowEntry > 0) ||
                Math.abs(rowEntry - entryFallback) / entryFallback <= 0.05;
              return sideOk && timeOk && entryOk;
            })
            .sort(
              (a, b) =>
                Number(b.updatedTime || b.createdTime || 0) -
                Number(a.updatedTime || a.createdTime || 0)
            );

          const match = candidates[0] || null;

          if (match) {
            const avgEntry = Number(match.avgEntryPrice || entryFallback || 0);
            const avgExit = Number(match.avgExitPrice || exitFallback || 0);
            const closedSize = Number(match.closedSize || match.qty || qtyFallback || 0);
            const closedPnl = Number(match.closedPnl);
            const notional = avgEntry > 0 && closedSize > 0 ? avgEntry * closedSize : 0;
            const pnlPercent =
              Number.isFinite(closedPnl) && notional > 0
                ? (closedPnl / notional) * 100
                : avgEntry > 0 && avgExit > 0
                  ? isShort
                    ? ((avgEntry - avgExit) / avgEntry) * 100
                    : ((avgExit - avgEntry) / avgEntry) * 100
                  : null;

            return {
              entryPrice: avgEntry > 0 ? avgEntry : entryFallback,
              exitPrice: avgExit > 0 ? avgExit : exitFallback || null,
              qty: closedSize > 0 ? closedSize : qtyFallback > 0 ? qtyFallback : null,
              pnlUsd: Number.isFinite(closedPnl) ? closedPnl : null,
              pnlPercent: Number.isFinite(pnlPercent) ? pnlPercent : null,
              pnlEstimated: false
            };
          }
        }
      } catch (error) {
        if (attempt === retryDelaysMs.length) {
          console.warn(
            `[openTradeTracker] Could not fetch closed PnL for ${symbol}: ${error.message}`
          );
        }
      }
    }
  }

  let pnlPercent = null;
  let pnlUsd = null;
  if (entryFallback > 0 && exitFallback > 0) {
    pnlPercent = isShort
      ? ((entryFallback - exitFallback) / entryFallback) * 100
      : ((exitFallback - entryFallback) / entryFallback) * 100;
    if (qtyFallback > 0) {
      pnlUsd = isShort
        ? (entryFallback - exitFallback) * qtyFallback
        : (exitFallback - entryFallback) * qtyFallback;
    }
  }

  return {
    entryPrice: entryFallback,
    exitPrice: exitFallback > 0 ? exitFallback : null,
    qty: qtyFallback > 0 ? qtyFallback : null,
    pnlUsd,
    pnlPercent,
    pnlEstimated: pnlUsd !== null || pnlPercent !== null
  };
}

async function markTradeClosedSafe(symbol, reason) {
  lastReconcileAtBySymbol.delete(symbol);
  try {
    await updateOpenTradeStatus(symbol, 'closed', reason);
  } catch (error) {
    // Fallback if the open_trades table does not yet have a `reason` column
    await updateOpenTradeStatus(symbol, 'closed');
  }
}

async function closeTradeBySymbol(
  symbol,
  reason = 'close_least_profitable_before_boundary',
  fallbackExitPrice = null
) {
  const trade = await getOpenTradeBySymbol(symbol);
  if (!trade || trade.status !== 'open') {
    return { closed: false, alreadyClosed: true };
  }

  const side = normalizeInternalSide(trade.side || 'long');
  const liveOrdersEnabled = canExecuteLiveOrders();
  const env = getExecutionEnv();
  const alertNetwork = liveOrdersEnabled ? env.network : 'paper';

  let closeRes = null;
  if (liveOrdersEnabled) {
    try {
      closeRes = await closeBybitPosition(symbol, side, reason);
    } catch (error) {
      await safeSendTradeAlert(
        formatTradeErrorAlert({
          symbol,
          severity: 'critical',
          stage: 'close_order',
          side,
          network: env.network,
          message: `Exit (${reason}) failed: ${error.message}`,
          entryPrice: Number(trade.entry_price || 0),
          stopLoss: Number(trade.stop_loss || 0),
          takeProfit: Number(trade.take_profit || 0)
        }),
        `trade-close-err:${symbol}:${reason}`,
        TRADE_ALERT_DEDUPE_TTL_MS
      );
      throw error;
    }
  }

  const finalReason = closeRes?.alreadyClosed
    ? 'exchange_position_closed'
    : reason;

  const pnlInfo = await resolveClosedTradePnl(
    symbol,
    trade,
    side,
    fallbackExitPrice,
    closeRes?.qty || null,
    liveOrdersEnabled
  );
  await markTradeClosedSafe(symbol, finalReason);
  await safeSendTradeAlert(
    formatTradeClosedAlert({
      symbol,
      side,
      network: alertNetwork,
      reason: finalReason,
      entryPrice: pnlInfo.entryPrice,
      exitPrice: pnlInfo.exitPrice,
      stopLoss: Number(trade.stop_loss || 0),
      takeProfit: Number(trade.take_profit || 0),
      qty: pnlInfo.qty,
      pnlUsd: pnlInfo.pnlUsd,
      pnlPercent: pnlInfo.pnlPercent,
      pnlEstimated: pnlInfo.pnlEstimated,
      orderId: closeRes?.orderId || null
    }),
    `trade-closed:${symbol}:${trade.id || finalReason}:${closeRes?.orderId || 'rotation'}`,
    TRADE_ALERT_DEDUPE_TTL_MS
  );

  return {
    closed: true,
    alreadyClosed: Boolean(closeRes?.alreadyClosed),
    reason: finalReason
  };
}

async function saveOpenTradeWithRetry(trade, isLiveOrder, executionMeta = null) {
  let lastError = null;

  for (let attempt = 1; attempt <= DB_SAVE_MAX_ATTEMPTS; attempt += 1) {
    try {
      return await saveOpenTrade(trade);
    } catch (error) {
      lastError = error;
      console.error(
        `[openTradeTracker] saveOpenTrade failed for ${trade.symbol} (attempt ${attempt}/${DB_SAVE_MAX_ATTEMPTS}): ${error.message}`
      );
      if (attempt < DB_SAVE_MAX_ATTEMPTS) {
        await delay(300 * attempt);
      }
    }
  }

  if (isLiveOrder) {
    const criticalMsg =
      `Live position opened but DB save failed after ${DB_SAVE_MAX_ATTEMPTS} attempts! Manual reconciliation required. (${lastError?.message || 'unknown DB error'})`;
    console.error(
      `[openTradeTracker] CRITICAL: Live position opened for ${trade.symbol} (${trade.side} @ ${trade.entry_price}, SL=${trade.stop_loss}, TP=${trade.take_profit}) but DB save failed after ${DB_SAVE_MAX_ATTEMPTS} attempts! Manual reconciliation required.`
    );
    await safeSendTradeAlert(
      formatTradeErrorAlert({
        symbol: trade.symbol,
        severity: 'critical',
        stage: 'db_save',
        side: trade.side,
        network: executionMeta?.network || getExecutionEnv().network,
        message: criticalMsg,
        entryPrice: trade.entry_price,
        stopLoss: trade.stop_loss,
        takeProfit: trade.take_profit,
        orderId: executionMeta?.orderId || null
      }),
      `trade-db-critical:${trade.symbol}:${executionMeta?.orderId || Date.now()}`,
      TRADE_ERROR_DEDUPE_TTL_MS
    );
  }

  throw lastError;
}

async function ensureTradeFromSignal(signal, plan) {
  const symbol = signal?.symbol;
  if (!symbol) {
    return null;
  }

  if (inFlightEntries.has(symbol)) {
    return null;
  }

  inFlightEntries.add(symbol);

  try {
    const existing = await getOpenTradeBySymbol(symbol);

    if (existing && existing.status === 'open') {
      if (typeof existing === 'object') {
        Object.defineProperty(existing, '_alreadyOpen', {
          value: true,
          enumerable: false,
          configurable: true
        });
      }
      return existing;
    }

    const side = normalizeInternalSide(plan?.side || signal?.side || 'long');
    const slPercent = Number(plan?.slPercent || config.DEFAULT_SL_PERCENT || 1.5);
    const tpPercent = Number(plan?.tpPercent || config.DEFAULT_TP_PERCENT || 3);
    const rawEntryPrice = Number(plan?.price || signal?.price || 0);

    let stopLoss = Number(plan?.stopLoss || 0);
    let takeProfit = Number(plan?.takeProfit || 0);

    if (!(stopLoss > 0) && rawEntryPrice > 0) {
      stopLoss =
        side === 'short'
          ? rawEntryPrice * (1 + slPercent / 100)
          : rawEntryPrice * (1 - slPercent / 100);
    }

    if (!(takeProfit > 0) && rawEntryPrice > 0) {
      takeProfit =
        side === 'short'
          ? rawEntryPrice * (1 - tpPercent / 100)
          : rawEntryPrice * (1 + tpPercent / 100);
    }

    let entryPrice = rawEntryPrice;
    let execution = null;

    if (canExecuteLiveOrders()) {
      try {
        execution = await placeBybitMarketEntry(symbol, {
          ...plan,
          side,
          price: rawEntryPrice,
          stopLoss,
          takeProfit,
          slPercent,
          tpPercent
        });
      } catch (error) {
        if (!error?._tradeAlertSent) {
          await safeSendTradeAlert(
            formatTradeErrorAlert({
              symbol,
              severity: 'error',
              stage: 'entry_order',
              side,
              network: getExecutionEnv().network,
              message: error?.message || 'Unexpected entry execution error',
              entryPrice: rawEntryPrice,
              stopLoss,
              takeProfit
            }),
            `trade-err:${symbol}:entry-exception`,
            TRADE_ALERT_DEDUPE_TTL_MS
          );
        }
        throw error;
      }

      if (!execution) {
        return null;
      }

      entryPrice = Number(execution.referencePrice || rawEntryPrice);
      stopLoss = Number(execution.stopLoss || stopLoss);
      takeProfit = Number(execution.takeProfit || takeProfit);
    }

    const trade = {
      symbol,
      side,
      entry_price: entryPrice,
      stop_loss: stopLoss,
      take_profit: takeProfit,
      trailing_stop: stopLoss,
      status: 'open',
      score: Number(signal.customScore || 0)
    };

    const saved = await saveOpenTradeWithRetry(
      trade,
      Boolean(execution),
      execution
    );

    if (execution && saved && typeof saved === 'object') {
      Object.defineProperties(saved, {
        _qty: { value: execution.qty, enumerable: false },
        _notionalSizeUsd: { value: execution.notionalSizeUsd, enumerable: false },
        _network: { value: execution.network, enumerable: false },
        _orderId: { value: execution.orderId, enumerable: false }
      });
    }

    return saved;
  } finally {
    inFlightEntries.delete(symbol);
  }
}

async function updateTradeFromMarket(symbol, currentPrice, candles) {
  const trade = await getOpenTradeBySymbol(symbol);
  if (!trade || trade.status !== 'open') {
    return;
  }

  const side = normalizeInternalSide(trade.side || 'long');
  const bybitSide = toBybitSide(side);
  const liveOrdersEnabled = canExecuteLiveOrders();
  const env = getExecutionEnv();

  const trailingLookback = Math.max(1, Number(config.TRAILING_LOOKBACK || 3));
  const trailTf = String(config.TRAILING_STOP_TIMEFRAME || 'D').trim() || 'D';
  const maEnabled =
    typeof config.TRAILING_STOP_MA_ENABLED === 'boolean'
      ? config.TRAILING_STOP_MA_ENABLED
      : String(config.TRAILING_STOP_MA_ENABLED ?? 'true').toLowerCase() !== 'false';
  const hardMaPeriod = Math.max(1, Number(config.TRAILING_STOP_MA_PERIOD || 14));
  const maType =
    String(config.TRAILING_STOP_MA_TYPE || 'SMA').trim().toUpperCase() === 'EMA'
      ? 'EMA'
      : 'SMA';
  const useCandleCloseForMa =
    typeof config.TRAILING_STOP_MA_USE_CANDLE_CLOSE === 'boolean'
      ? config.TRAILING_STOP_MA_USE_CANDLE_CLOSE
      : String(config.TRAILING_STOP_MA_USE_CANDLE_CLOSE ?? 'true').toLowerCase() !==
        'false';
  const candleLimit = Math.min(
    200,
    Math.max(
      30,
      maType === 'EMA' ? hardMaPeriod * 3 : hardMaPeriod + 15,
      trailingLookback + 5
    )
  );

  let effectivePrice = Number(currentPrice || 0);
  let effectiveCandles = Array.isArray(candles) ? candles : [];

  // Reconcile exchange position periodically so native SL/TP fills on wicks
  // never leave stale open rows blocking MAX_OPEN_TRADES slots.
  if (liveOrdersEnabled) {
    const now = Date.now();
    const lastReconcile = lastReconcileAtBySymbol.get(symbol) || 0;
    const reconcileInterval = getPositionReconcileIntervalMs();

    if (now - lastReconcile >= reconcileInterval) {
      lastReconcileAtBySymbol.set(symbol, now);
      try {
        const livePos = await getLivePosition(symbol, bybitSide);
        if (!livePos) {
          console.log(
            `[openTradeTracker] ${symbol} no longer open on ${env.network}; marking DB trade closed.`
          );
          const pnlInfo = await resolveClosedTradePnl(
            symbol,
            trade,
            side,
            effectivePrice,
            null,
            liveOrdersEnabled
          );
          await markTradeClosedSafe(symbol, 'exchange_position_closed');
          await safeSendTradeAlert(
            formatTradeClosedAlert({
              symbol,
              side,
              network: env.network,
              reason: 'exchange_position_closed',
              entryPrice: pnlInfo.entryPrice,
              exitPrice: pnlInfo.exitPrice,
              stopLoss: Number(trade.stop_loss || 0),
              takeProfit: Number(trade.take_profit || 0),
              qty: pnlInfo.qty,
              pnlUsd: pnlInfo.pnlUsd,
              pnlPercent: pnlInfo.pnlPercent,
              pnlEstimated: pnlInfo.pnlEstimated
            }),
            `trade-closed:${symbol}:${trade.id || trade.entry_price || 'reconcile'}`,
            TRADE_ALERT_DEDUPE_TTL_MS
          );
          return;
        }
      } catch (error) {
        console.warn(
          `[openTradeTracker] Position reconciliation failed for ${symbol}: ${error.message}`
        );
        void safeSendTradeAlert(
          formatTradeErrorAlert({
            symbol,
            severity: 'warn',
            stage: 'position_reconcile',
            side,
            network: env.network,
            message: error.message
          }),
          `trade-reconcile-err:${symbol}`,
          10 * 60 * 1000
        );
      }
    }
  }

  // On testnet with live execution enabled, fetch mark/last price AND trailstop-TF
  // candles from the execution venue so mainnet feeds never falsely exit testnet trades.
  if (liveOrdersEnabled && env.isTestnet) {
    const [venuePriceRes, venueCandlesRes] = await Promise.allSettled([
      fetchExecutionPrice(symbol),
      fetchExecutionCandles(symbol, candleLimit, trailTf)
    ]);

    if (venuePriceRes.status === 'fulfilled' && venuePriceRes.value > 0) {
      effectivePrice = venuePriceRes.value;
    } else if (venuePriceRes.status === 'rejected') {
      console.warn(
        `[openTradeTracker] Could not fetch testnet mark price for ${symbol}: ${venuePriceRes.reason?.message}`
      );
    }

    if (
      venueCandlesRes.status === 'fulfilled' &&
      Array.isArray(venueCandlesRes.value) &&
      venueCandlesRes.value.length >= hardMaPeriod
    ) {
      effectiveCandles = venueCandlesRes.value;
    } else if (venueCandlesRes.status === 'rejected') {
      console.warn(
        `[openTradeTracker] Could not fetch testnet ${trailTf} candles for ${symbol}: ${venueCandlesRes.reason?.message}`
      );
    }
  }

  const result = evaluateTrailingStop({
    symbol,
    side,
    entryPrice: Number(trade.entry_price || 0),
    stopLoss: Number(trade.stop_loss || 0),
    takeProfit: Number(trade.take_profit || 0),
    currentPrice: effectivePrice,
    candles: effectiveCandles,
    trailingLookback,
    hardMaPeriod,
    maEnabled,
    maType,
    useCandleCloseForMa,
    breakEvenMode: config.BREAK_EVEN_MODE,
    breakEvenActive: config.BREAK_EVEN_ACTIVE,
    breakEvenTrailing: config.BREAK_EVEN_TRAILING,
    breakEvenTriggerPercent: config.BREAK_EVEN_TRIGGER_PERCENT,
    breakEvenPercent: config.BREAK_EVEN_PERCENT
  });

  const alertNetwork = liveOrdersEnabled ? env.network : 'paper';

  if (result.shouldExit) {
    let closeRes = null;
    if (liveOrdersEnabled) {
      try {
        closeRes = await closeBybitPosition(symbol, side, result.reason);
      } catch (error) {
        await safeSendTradeAlert(
          formatTradeErrorAlert({
            symbol,
            severity: 'critical',
            stage: 'close_order',
            side,
            network: env.network,
            message: `Exit (${result.reason}) failed: ${error.message}`,
            entryPrice: Number(trade.entry_price || 0),
            stopLoss: Number(trade.stop_loss || 0),
            takeProfit: Number(trade.take_profit || 0)
          }),
          `trade-close-err:${symbol}:${result.reason}`,
          TRADE_ALERT_DEDUPE_TTL_MS
        );
        throw error;
      }
    }
    const finalReason = closeRes?.alreadyClosed
      ? 'exchange_position_closed'
      : result.reason;
    const pnlInfo = await resolveClosedTradePnl(
      symbol,
      trade,
      side,
      effectivePrice,
      closeRes?.qty || null,
      liveOrdersEnabled
    );
    await markTradeClosedSafe(symbol, finalReason);
    await safeSendTradeAlert(
      formatTradeClosedAlert({
        symbol,
        side,
        network: alertNetwork,
        reason: finalReason,
        entryPrice: pnlInfo.entryPrice,
        exitPrice: pnlInfo.exitPrice,
        stopLoss: Number(trade.stop_loss || 0),
        takeProfit: Number(trade.take_profit || 0),
        qty: pnlInfo.qty,
        pnlUsd: pnlInfo.pnlUsd,
        pnlPercent: pnlInfo.pnlPercent,
        pnlEstimated: pnlInfo.pnlEstimated,
        orderId: closeRes?.orderId || null
      }),
      `trade-closed:${symbol}:${trade.id || finalReason}:${closeRes?.orderId || 'flat'}`,
      TRADE_ALERT_DEDUPE_TTL_MS
    );
    return;
  }

  const nextStop = Number(result.stopLoss || 0);
  const prevStop = Number(trade.stop_loss || 0);
  const isLong = side !== 'short';
  const stopChanged =
    nextStop > 0 &&
    (prevStop <= 0 ||
      (isLong ? nextStop > prevStop + 1e-12 : nextStop < prevStop - 1e-12));

  if (nextStop > 0 && stopChanged) {
    let persistedStop = nextStop;

    if (liveOrdersEnabled) {
      try {
        const stopRes = await updateBybitTrailingStop(
          symbol,
          side,
          nextStop,
          prevStop
        );
        if (stopRes.alreadyClosed) {
          const pnlInfo = await resolveClosedTradePnl(
            symbol,
            trade,
            side,
            effectivePrice,
            null,
            liveOrdersEnabled
          );
          await markTradeClosedSafe(symbol, 'exchange_position_closed');
          await safeSendTradeAlert(
            formatTradeClosedAlert({
              symbol,
              side,
              network: env.network,
              reason: 'exchange_position_closed',
              entryPrice: pnlInfo.entryPrice,
              exitPrice: pnlInfo.exitPrice,
              stopLoss: prevStop,
              takeProfit: Number(trade.take_profit || 0),
              qty: pnlInfo.qty,
              pnlUsd: pnlInfo.pnlUsd,
              pnlPercent: pnlInfo.pnlPercent,
              pnlEstimated: pnlInfo.pnlEstimated
            }),
            `trade-closed:${symbol}:${trade.id || prevStop}:sl-sync-closed`,
            TRADE_ALERT_DEDUPE_TTL_MS
          );
          return;
        }
        if (stopRes.notModified) {
          return;
        }
        if (!stopRes.updated) {
          const msg = `Skipping DB stop update: exchange stop was not updated (target SL=${nextStop}).`;
          console.warn(`[openTradeTracker] ${symbol}: ${msg}`);
          void safeSendTradeAlert(
            formatTradeErrorAlert({
              symbol,
              severity: 'warn',
              stage: 'trading_stop_update',
              side,
              network: env.network,
              message: msg,
              entryPrice: Number(trade.entry_price || 0),
              stopLoss: nextStop,
              takeProfit: Number(trade.take_profit || 0)
            }),
            `trade-sl-skip:${symbol}:${nextStop}`,
            TRADE_ERROR_DEDUPE_TTL_MS
          );
          return;
        }
        if (Number(stopRes.stopLoss) > 0) {
          persistedStop = Number(stopRes.stopLoss);
        }
      } catch (error) {
        console.error(
          `[openTradeTracker] Failed to update exchange trailing stop for ${symbol}: ${error.message}`
        );
        void safeSendTradeAlert(
          formatTradeErrorAlert({
            symbol,
            severity: 'error',
            stage: 'trading_stop_update',
            side,
            network: env.network,
            message: error.message,
            entryPrice: Number(trade.entry_price || 0),
            stopLoss: nextStop,
            takeProfit: Number(trade.take_profit || 0)
          }),
          `trade-sl-err:${symbol}:${nextStop}`,
          TRADE_ERROR_DEDUPE_TTL_MS
        );
        // Do NOT update DB stop_loss when exchange stop update failed
        return;
      }
    }

    const actuallyMoved =
      prevStop <= 0 ||
      (isLong
        ? persistedStop > prevStop + 1e-12
        : persistedStop < prevStop - 1e-12);
    if (!actuallyMoved) {
      return;
    }

    const tradeToSave = {
      ...trade,
      trailing_stop: persistedStop,
      stop_loss: persistedStop
    };

    await saveOpenTrade(tradeToSave);

    const breakEvenEnabled =
      String(config.BREAK_EVEN_MODE || 'off').trim().toLowerCase() !== 'off' ||
      Boolean(config.BREAK_EVEN_ACTIVE);

    void safeSendTradeAlert(
      formatTrailingStopAlert({
        symbol,
        side,
        network: alertNetwork,
        entryPrice: Number(trade.entry_price || 0),
        previousStop: prevStop,
        newStop: persistedStop,
        currentPrice: effectivePrice,
        ...(breakEvenEnabled
          ? {}
          : { isBreakEven: false })
      }),
      `trade-sl-moved:${symbol}:${persistedStop}`,
      TRADE_ALERT_DEDUPE_TTL_MS
    );
  }
}

module.exports = {
  ensureTradeFromSignal,
  updateTradeFromMarket,
  closeTradeBySymbol,
  countOpenTrades,
  getExecutionEnv,
  canExecuteLiveOrders,
  fetchExecutionPrice,
  fetchExecutionCandles,
  fetchExecutionDailyCandles
};
