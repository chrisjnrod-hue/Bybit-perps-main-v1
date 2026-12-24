const axios = require('axios');
const config = require('../config');

const DEFAULT_SYMBOL_FILTER_PATTERN = '^[A-Z0-9]+USDT(\\.P)?$';

function buildRestBaseUrls() {
  const rawList = Array.isArray(config.BYBIT_REST_BASES)
    ? config.BYBIT_REST_BASES
    : typeof config.BYBIT_REST_BASES === 'string' && config.BYBIT_REST_BASES.trim()
      ? config.BYBIT_REST_BASES.split(',')
      : [];

  const primary = String(
    config.BYBIT_REST_BASE || config.BYBIT_API_URL || 'https://api.bybit.com'
  ).trim();

  const merged = [primary, ...rawList, 'https://api.bybit.com']
    .map((u) => String(u || '').trim().replace(/\/+$/, ''))
    .filter(Boolean);

  return [...new Set(merged)];
}

function compileSymbolFilter() {
  const raw = String(config.SYMBOL_FILTER || DEFAULT_SYMBOL_FILTER_PATTERN).trim();
  try {
    return new RegExp(raw || DEFAULT_SYMBOL_FILTER_PATTERN);
  } catch (err) {
    console.warn(
      `[bybitRest] Invalid SYMBOL_FILTER regex "${raw}" (${err.message}); using default.`
    );
    return new RegExp(DEFAULT_SYMBOL_FILTER_PATTERN);
  }
}

const restBaseUrls = buildRestBaseUrls();
const symbolFilterRegex = compileSymbolFilter();
let activeBaseIndex = 0;

function getClientForBase(baseURL) {
  return axios.create({
    baseURL,
    timeout: Number(config.BYBIT_REST_TIMEOUT_MS || 7000)
  });
}

const clientsByBase = new Map(
  restBaseUrls.map((url) => [url, getClientForBase(url)])
);

function getActiveBaseUrl() {
  return restBaseUrls[activeBaseIndex] || restBaseUrls[0];
}

function getActiveClient() {
  const url = getActiveBaseUrl();
  if (!clientsByBase.has(url)) {
    clientsByBase.set(url, getClientForBase(url));
  }
  return clientsByBase.get(url);
}

const rateLimiter = {
  lastCallAt: 0,
  intervalMs: Math.max(50, Number(config.BYBIT_FETCH_RATE_LIMIT_MS || 250))
};

async function waitForRateLimit() {
  const now = Date.now();
  const elapsed = now - rateLimiter.lastCallAt;
  const wait = Math.max(0, rateLimiter.intervalMs - elapsed);

  if (wait > 0) {
    await new Promise((resolve) => setTimeout(resolve, wait));
  }

  rateLimiter.lastCallAt = Date.now();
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

function shouldFailoverToNextBase(err) {
  const status = err?.response?.status;
  if (!status) {
    return true; // network error / timeout / DNS failure
  }
  return status === 429 || status >= 500;
}

async function safeBybitRequest(fn, context = 'request', options = {}) {
  const { swallowHttpErrors = false } = options;
  const totalBases = Math.max(1, restBaseUrls.length);
  const startIndex = activeBaseIndex;
  let lastErr = null;

  for (let attempt = 0; attempt < totalBases; attempt += 1) {
    const idx = (startIndex + attempt) % totalBases;
    const baseURL = restBaseUrls[idx];
    const activeClient = clientsByBase.get(baseURL) || getClientForBase(baseURL);

    try {
      await waitForRateLimit();
      const result = await fn(activeClient, baseURL);
      activeBaseIndex = idx;
      return result;
    } catch (err) {
      lastErr = err;
      const info = formatBybitError(err);
      const status = err?.response?.status;
      const hasMoreBases = attempt + 1 < totalBases;

      if (hasMoreBases && shouldFailoverToNextBase(err)) {
        const nextUrl = restBaseUrls[(idx + 1) % totalBases];
        console.warn(
          `[Bybit ${context}] Failed on ${baseURL} (${status || info.message}); failing over to ${nextUrl}`
        );
        continue;
      }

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

      if ([400, 402, 403, 404, 429].includes(status)) {
        console.error(`[Bybit ${context}] HTTP ${status}: ${info.retMsg || info.message}`);

        if (swallowHttpErrors) {
          return null;
        }

        throw err;
      }

      throw err;
    }
  }

  throw lastErr;
}

function normalizeUsdtSymbol(symbol, contractType = 'LinearPerpetual') {
  if (!symbol) return null;

  const s = String(symbol).trim().toUpperCase();
  if (!s) return null;

  // Apply configured SYMBOL_FILTER regex (defaults to linear USDT perpetuals)
  if (!symbolFilterRegex.test(s)) return null;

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
      (c) =>
        c.get('/v5/market/instruments-info', {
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

async function fetchKlines(symbol, interval = 'D', limit = 200) {
  const cleanSymbol = String(symbol || '').toUpperCase().trim();
  const cleanInterval = String(interval || 'D').trim();
  const enforcedLimit = Math.min(200, Math.max(1, Number(limit) || 200));

  try {
    const res = await safeBybitRequest(
      (c) =>
        c.get('/v5/market/kline', {
          params: {
            category: 'linear',
            symbol: cleanSymbol,
            interval: cleanInterval,
            limit: String(enforcedLimit)
          }
        }),
      `fetchKlines:${cleanSymbol}:${cleanInterval}`,
      { swallowHttpErrors: false }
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

async function fetchTicker(symbol) {
  const res = await safeBybitRequest(
    (c) =>
      c.get('/v5/market/tickers', {
        params: {
          category: 'linear',
          symbol: String(symbol).toUpperCase().trim()
        }
      }),
    `fetchTicker:${symbol}`
  );

  if (!res) return null;

  const list = res?.data?.result?.list || [];
  return list[0] || null;
}

async function fetchOrderBook(symbol, limit = 25) {
  const enforcedLimit = Math.min(50, Math.max(1, Number(limit)));

  const res = await safeBybitRequest(
    (c) =>
      c.get('/v5/market/orderbook', {
        params: {
          category: 'linear',
          symbol: String(symbol).toUpperCase().trim(),
          limit: String(enforcedLimit)
        }
      }),
    `fetchOrderBook:${symbol}`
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
    (c) =>
      c.get('/v5/market/funding/history', {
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

function getSeedSymbols(symbols) {
  if (!Array.isArray(symbols)) return [];

  return symbols.filter((item) => {
    if (!item || !item.symbol) return false;

    const symbol = String(item.symbol).trim().toUpperCase();
    return symbolFilterRegex.test(symbol) && !/USDT[QHUZ0-9]/.test(symbol.slice(-6));
  });
}

module.exports = {
  fetchAllSymbols,
  fetchKlines,
  fetchTicker,
  fetchOrderBook,
  fetchFundingRate,
  getSeedSymbols,
  normalizeUsdtSymbol,
  getRestBaseUrls: () => [...restBaseUrls],
  getActiveBaseUrl,
  getActiveClient
};
