const axios = require('axios');
const config = require('../config');

function resolveRestBaseUrls() {
  const candidates = [
    config.BYBIT_REST_BASE,
    config.BYBIT_API_URL,
    ...(Array.isArray(config.BYBIT_REST_BASES) ? config.BYBIT_REST_BASES : []),
    'https://api.bybit.com'
  ]
    .map((url) => String(url || '').trim().replace(/\/+$/, ''))
    .filter(Boolean);

  return [...new Set(candidates)];
}

const REST_BASE_URLS = resolveRestBaseUrls();
const timeoutMs = Number(config.BYBIT_REST_TIMEOUT_MS || 7000);
const clients = REST_BASE_URLS.map((url) =>
  axios.create({
    baseURL: url,
    timeout: timeoutMs
  })
);
let activeClientIndex = 0;

const rateLimiter = {
  nextAt: 0,
  cooldownUntil: 0,
  rateLimitedAt: 0,
  intervalMs: Math.max(50, Number(config.BYBIT_FETCH_RATE_LIMIT_MS || 250)),
  priorityQueue: [],
  normalQueue: [],
  draining: false,
  timer: null
};
const RATE_LIMIT_RET_CODES = new Set([10006, 10018]);
const ADAPTIVE_THROTTLE_WINDOW_MS = 60 * 1000;

function buildSymbolFilterRegex() {
  const pattern = String(config.SYMBOL_FILTER || '^[A-Z0-9]+USDT(\\.P)?$').trim();
  try {
    return new RegExp(pattern);
  } catch (err) {
    console.warn(
      `[bybitRest] Invalid SYMBOL_FILTER "${pattern}", falling back to default.`
    );
    return /^[A-Z0-9]+USDT(?:\.P)?$/;
  }
}

const SYMBOL_FILTER_REGEX = buildSymbolFilterRegex();

function getEffectiveSpacingMs() {
  const now = Date.now();
  if (
    rateLimiter.rateLimitedAt > 0 &&
    now - rateLimiter.rateLimitedAt < ADAPTIVE_THROTTLE_WINDOW_MS
  ) {
    return rateLimiter.intervalMs;
  }
  // Keep public market scans smooth without bursting concurrently on the same ms.
  return Math.min(rateLimiter.intervalMs, 50);
}

function recordRateLimitBackoff(retryAfterHeader, attempt = 1) {
  const now = Date.now();
  rateLimiter.rateLimitedAt = now;
  const retryAfterSec = Number(retryAfterHeader);
  const backoffMs =
    Number.isFinite(retryAfterSec) && retryAfterSec > 0
      ? Math.min(10000, Math.ceil(retryAfterSec * 1000))
      : Math.min(5000, 1000 * attempt);
  rateLimiter.cooldownUntil = Math.max(rateLimiter.cooldownUntil, now + backoffMs);
  rateLimiter.nextAt = Math.max(rateLimiter.nextAt, rateLimiter.cooldownUntil);
  return backoffMs;
}

function drainRateLimitQueue() {
  if (rateLimiter.draining) {
    return;
  }
  rateLimiter.draining = true;

  try {
    while (
      rateLimiter.priorityQueue.length > 0 ||
      rateLimiter.normalQueue.length > 0
    ) {
      const now = Date.now();
      const earliest = Math.max(now, rateLimiter.cooldownUntil, rateLimiter.nextAt);
      const wait = earliest - now;

      if (wait > 0) {
        if (!rateLimiter.timer) {
          rateLimiter.timer = setTimeout(() => {
            rateLimiter.timer = null;
            drainRateLimitQueue();
          }, wait);
          rateLimiter.timer.unref?.();
        }
        return;
      }

      const spacing = getEffectiveSpacingMs();
      rateLimiter.nextAt = now + spacing;

      const next =
        rateLimiter.priorityQueue.length > 0
          ? rateLimiter.priorityQueue.shift()
          : rateLimiter.normalQueue.shift();

      if (next) {
        next.resolve();
      }
    }
  } finally {
    rateLimiter.draining = false;
  }
}

function waitForRateLimit(priority = false) {
  return new Promise((resolve) => {
    if (priority) {
      rateLimiter.priorityQueue.push({ resolve });
    } else {
      rateLimiter.normalQueue.push({ resolve });
    }
    drainRateLimitQueue();
  });
}

function formatBybitError(err) {
  const reqConfig = err?.config || {};
  const url =
    reqConfig.baseURL && reqConfig.url
      ? new URL(reqConfig.url, reqConfig.baseURL).toString()
      : reqConfig.url || 'unknown';

  return {
    url,
    method: reqConfig.method || 'GET',
    params: reqConfig.params || {},
    status: err?.response?.status || null,
    statusText: err?.response?.statusText || null,
    retCode: err?.response?.data?.retCode || null,
    retMsg: err?.response?.data?.retMsg || null,
    rawData: err?.response?.data || null,
    message: err?.message || null
  };
}

function isRateLimitError(err) {
  const status = err?.response?.status;
  const retCode = Number(err?.response?.data?.retCode || 0);
  return status === 429 || RATE_LIMIT_RET_CODES.has(retCode);
}

function isTransientError(err) {
  if (isRateLimitError(err)) return true;
  const status = err?.response?.status;
  if (!status) return true; // network/timeout error
  return status >= 500;
}

function shouldFailoverError(err) {
  return isTransientError(err);
}

async function safeBybitRequest(fn, context = 'request', options = {}) {
  const {
    swallowHttpErrors = false,
    maxRetries = 2,
    priority = false
  } = options;
  let lastError = null;
  const totalAttempts = Math.max(1, maxRetries + 1);

  for (let attempt = 1; attempt <= totalAttempts; attempt += 1) {
    for (let offset = 0; offset < clients.length; offset += 1) {
      const idx = (activeClientIndex + offset) % clients.length;
      const activeClient = clients[idx];

      try {
        await waitForRateLimit(priority === true);
        const result = await fn(activeClient);
        const bodyRetCode = Number(result?.data?.retCode || 0);

        if (RATE_LIMIT_RET_CODES.has(bodyRetCode)) {
          const rateErr = new Error(
            result?.data?.retMsg || `Bybit rate limit retCode=${bodyRetCode}`
          );
          rateErr.response = {
            status: 429,
            statusText: 'Rate Limited',
            headers: result?.headers || {},
            data: result?.data
          };
          rateErr.config = result?.config;
          throw rateErr;
        }

        if (idx !== activeClientIndex) {
          activeClientIndex = idx;
        }
        return result;
      } catch (err) {
        lastError = err;

        if (isRateLimitError(err)) {
          recordRateLimitBackoff(err?.response?.headers?.['retry-after'], attempt);
        }

        const canRetryNextBase =
          offset < clients.length - 1 && shouldFailoverError(err);

        if (canRetryNextBase) {
          console.warn(
            `[Bybit ${context}] Failing over from ${REST_BASE_URLS[idx]} to next BYBIT_REST_BASES endpoint (${err?.message || 'error'})`
          );
          continue;
        }

        if (attempt < totalAttempts && isTransientError(err)) {
          const backoffMs = isRateLimitError(err)
            ? 0 // cooldownUntil already set by recordRateLimitBackoff
            : Math.min(2000, 300 * attempt);
          if (backoffMs > 0) {
            await new Promise((resolve) => setTimeout(resolve, backoffMs));
          }
          break;
        }

        const info = formatBybitError(err);
        console.error('=== BYBIT FAILURE ===');
        console.error('context:', context);
        console.error('method:', info.method);
        console.error('url:', info.url);
        console.error('params:', JSON.stringify(info.params, null, 2));
        console.error('status:', info.status);
        console.error('statusText:', info.statusText);
        console.error('retCode:', info.retCode);
        console.error('retMsg:', info.retMsg);
        console.error('rawData:', JSON.stringify(info.rawData, null, 2));
        console.error('axios message:', info.message);
        console.error('stack:', err?.stack);
        console.error('====================');

        const status = err?.response?.status;

        if ([400, 402, 403, 404, 429].includes(status)) {
          console.error(
            `[Bybit ${context}] HTTP ${status}: ${info.retMsg || info.message}`
          );

          if (swallowHttpErrors) {
            return null;
          }

          throw err;
        }

        throw err;
      }
    }
  }

  throw lastError;
}

function normalizeUsdtSymbol(symbol, contractType = 'LinearPerpetual') {
  if (!symbol) return null;

  const s = String(symbol).trim().toUpperCase();
  if (!s) return null;

  // ALLOW numeric prefixes like 10000NEXUSDT
  if (!SYMBOL_FILTER_REGEX.test(s)) return null;

  if (
    contractType &&
    String(contractType).trim().toUpperCase() !== 'LINEARPERPETUAL'
  ) {
    return null;
  }

  if (/-[0-9]{2}[A-Z]{3}[0-9]{2}$/.test(s)) return null;

  const stockSymbols = new Set([
    'AALUSDT',
    'AAOIUSDT',
    'TSLAUSDT',
    'NVDAUSDT',
    'AAPLUSDT',
    'MSFTUSDT'
  ]);

  if (stockSymbols.has(s)) return null;

  return s;
}

async function fetchAllSymbols() {
  const list = [];
  let cursor = null;

  while (true) {
    const requestParams = {
      category: 'linear',
      limit: 1000,
      ...(cursor ? { cursor } : {})
    };

    const res = await safeBybitRequest(
      (httpClient) =>
        httpClient.get('/v5/market/instruments-info', {
          params: requestParams
        }),
      'fetchAllSymbols',
      { swallowHttpErrors: false }
    );

    if (!res) throw new Error('fetchAllSymbols returned null; upstream request failed.');

    const page = res?.data?.result?.list || [];

    for (const item of page) {
      if (String(item?.status || '').trim() !== 'Trading') continue;

      const symbol = normalizeUsdtSymbol(item.symbol, item.contractType);
      if (!symbol) continue;

      list.push({
        symbol,
        base: item.baseCoin || symbol.replace(/USDT(\.P)?$/i, ''),
        quote: item.quoteCoin || 'USDT'
      });
    }

    cursor = res?.data?.result?.nextPageCursor || null;
    if (!cursor) break;
  }

  const dedup = new Map();
  for (const item of list) dedup.set(item.symbol, item);

  return [...dedup.values()].sort((a, b) => a.symbol.localeCompare(b.symbol));
}

async function fetchKlines(symbol, interval = 'D', limit = 200, options = {}) {
  const cleanSymbol = String(symbol || '').toUpperCase().trim();
  const cleanInterval = String(interval || 'D').trim();
  const enforcedLimit = Math.min(200, Math.max(1, Number(limit) || 200));

  try {
    const res = await safeBybitRequest(
      (httpClient) =>
        httpClient.get('/v5/market/kline', {
          params: {
            category: 'linear',
            symbol: cleanSymbol,
            interval: cleanInterval,
            limit: String(enforcedLimit)
          }
        }),
      `fetchKlines:${cleanSymbol}:${cleanInterval}`,
      { swallowHttpErrors: false, priority: options?.priority === true }
    );

    if (!res) return [];

    const rows = res?.data?.result?.list || [];

    return rows
      .map((row) => {
        if (Array.isArray(row)) {
          return {
            open_time: Number(row[0] || 0),
            open: Number(row[1] || 0),
            high: Number(row[2] || 0),
            low: Number(row[3] || 0),
            close: Number(row[4] || 0),
            volume: Number(row[5] || 0)
          };
        }

        return {
          open_time: Number(row.start || 0),
          open: Number(row.open || 0),
          high: Number(row.high || 0),
          low: Number(row.low || 0),
          close: Number(row.close || 0),
          volume: Number(row.volume || 0)
        };
      })
      .sort((a, b) => a.open_time - b.open_time);
  } catch (err) {
    console.error('[bybitRest] v5 kline fetch failed permanently', {
      symbol: cleanSymbol,
      interval: cleanInterval,
      message: err?.message
    });
    return [];
  }
}

async function fetchTicker(symbol, options = {}) {
  const res = await safeBybitRequest(
    (httpClient) =>
      httpClient.get('/v5/market/tickers', {
        params: {
          category: 'linear',
          symbol: String(symbol).toUpperCase().trim()
        }
      }),
    `fetchTicker:${symbol}`,
    { priority: options?.priority === true }
  );

  if (!res) return null;

  const list = res?.data?.result?.list || [];
  return list[0] || null;
}

async function fetchOrderBook(symbol, limit = 25, options = {}) {
  const enforcedLimit = Math.min(50, Math.max(1, Number(limit)));

  const res = await safeBybitRequest(
    (httpClient) =>
      httpClient.get('/v5/market/orderbook', {
        params: {
          category: 'linear',
          symbol: String(symbol).toUpperCase().trim(),
          limit: String(enforcedLimit)
        }
      }),
    `fetchOrderBook:${symbol}`,
    { priority: options?.priority === true }
  );

  if (!res) return { bids: [], asks: [] };

  const result = res?.data?.result || {};
  return {
    bids: Array.isArray(result.b) ? result.b : [],
    asks: Array.isArray(result.a) ? result.a : []
  };
}

async function fetchFundingRate(symbol) {
  const res = await safeBybitRequest(
    (httpClient) =>
      httpClient.get('/v5/market/funding/history', {
        params: {
          category: 'linear',
          symbol: String(symbol).toUpperCase().trim(),
          limit: '1'
        }
      }),
    `fetchFundingRate:${symbol}`
  );

  if (!res) return null;

  const list = res?.data?.result?.list || [];
  return list[0] || null;
}

async function fetchOpenInterestHistory(
  symbol,
  intervalTime = '1h',
  limit = 5,
  options = {}
) {
  const cleanSymbol = String(symbol || '').toUpperCase().trim();
  const cleanInterval = String(intervalTime || '1h').trim();
  const enforcedLimit = Math.min(200, Math.max(2, Number(limit) || 5));

  try {
    const res = await safeBybitRequest(
      (httpClient) =>
        httpClient.get('/v5/market/open-interest', {
          params: {
            category: 'linear',
            symbol: cleanSymbol,
            intervalTime: cleanInterval,
            limit: String(enforcedLimit)
          }
        }),
      `fetchOpenInterest:${cleanSymbol}:${cleanInterval}`,
      { swallowHttpErrors: true, priority: options?.priority === true }
    );

    if (!res) return [];

    const rows = Array.isArray(res?.data?.result?.list)
      ? res.data.result.list
      : [];

    return rows
      .map((row) => ({
        timestamp: Number(row?.timestamp || 0),
        openInterest: Number(row?.openInterest || 0)
      }))
      .filter(
        (item) =>
          Number.isFinite(item.timestamp) &&
          item.timestamp > 0 &&
          Number.isFinite(item.openInterest) &&
          item.openInterest >= 0
      )
      .sort((a, b) => a.timestamp - b.timestamp);
  } catch (err) {
    console.warn('[bybitRest] open interest fetch failed:', {
      symbol: cleanSymbol,
      intervalTime: cleanInterval,
      message: err?.message
    });
    return [];
  }
}

function getSeedSymbols(symbols) {
  if (!Array.isArray(symbols)) return [];

  return symbols.filter((item) => {
    if (!item || !item.symbol) return false;

    const symbol = String(item.symbol).trim().toUpperCase();
    return (
      /[A-Z0-9]+USDT(\.P)?$/.test(symbol) &&
      !/USDT[QHUZ0-9]/.test(symbol.slice(-6))
    );
  });
}

module.exports = {
  fetchAllSymbols,
  fetchKlines,
  fetchTicker,
  fetchOrderBook,
  fetchFundingRate,
  fetchOpenInterestHistory,
  getSeedSymbols,
  normalizeUsdtSymbol
};
