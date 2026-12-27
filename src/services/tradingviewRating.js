const config = require('../config');

const ratingCache = new Map();
const lastKnownRatingCache = new Map();
const unavailableCache = new Map();
const inFlightBySymbol = new Map();
let lastRequestAt = 0;
let activeRequests = 0;
const pendingRequestQueue = [];
let dispatchTimer = null;
let blockedUntil = 0;

const UNAVAILABLE_CACHE_MS = Math.max(
  1000,
  Number(config.TRADINGVIEW_UNAVAILABLE_CACHE_MS || 5000)
);
const BATCH_CHUNK_SIZE = Math.max(
  1,
  Math.min(25, Number(config.TRADINGVIEW_BATCH_CHUNK_SIZE || 20))
);
const MAX_CONCURRENCY = Math.max(
  1,
  Math.min(6, Number(config.TRADINGVIEW_MAX_CONCURRENCY || 1))
);
const STALE_FALLBACK_MS = Math.max(
  60 * 1000,
  Number(config.TRADINGVIEW_STALE_CACHE_MS || 15 * 60 * 1000)
);

function labelForScore(score) {
  if (score >= 0.5) return 'Strong Buy';
  if (score >= 0.1) return 'Buy';
  if (score <= -0.5) return 'Strong Sell';
  if (score <= -0.1) return 'Sell';
  return 'Neutral';
}

function isEnabled(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

function mapIntervalSuffix(interval) {
  const raw = String(interval || '1D').trim().toUpperCase();
  if (raw === '1D' || raw === 'D' || raw === '24H') return '';
  if (raw === '4H' || raw === '240') return '|240';
  if (raw === '1H' || raw === '60') return '|60';
  if (raw === '15M' || raw === '15') return '|15';
  if (raw === '5M' || raw === '5') return '|5';
  return '';
}

function buildPrimaryTickerCandidates(cleanSymbol) {
  if (cleanSymbol.includes(':')) {
    return [cleanSymbol];
  }

  const baseSymbol = cleanSymbol.endsWith('.P')
    ? cleanSymbol.slice(0, -2)
    : cleanSymbol;

  const candidates = [
    `BYBIT:${baseSymbol}.P`,
    `BYBIT:${baseSymbol}`,
    `BINANCE:${baseSymbol}.P`,
    `BINANCE:${baseSymbol}`,
    `OKX:${baseSymbol}.P`,
    `OKX:${baseSymbol}`
  ];

  const multiplierMatch = baseSymbol.match(/^(1000000|10000|1000)(.+)$/);
  if (multiplierMatch) {
    const unscaled = multiplierMatch[2];
    candidates.push(
      `BYBIT:${unscaled}.P`,
      `BINANCE:${unscaled}.P`
    );
  }

  return [...new Set(candidates)];
}

function buildTickerCandidates(cleanSymbol) {
  if (cleanSymbol.includes(':')) {
    return [cleanSymbol];
  }

  const baseSymbol = cleanSymbol.endsWith('.P')
    ? cleanSymbol.slice(0, -2)
    : cleanSymbol;

  const candidates = [
    `BYBIT:${baseSymbol}.P`,
    `BYBIT:${baseSymbol}`,
    `BINANCE:${baseSymbol}.P`,
    `BINANCE:${baseSymbol}`,
    `OKX:${baseSymbol}.P`,
    `OKX:${baseSymbol}`,
    `BITGET:${baseSymbol}.P`,
    `BITGET:${baseSymbol}`,
    `GATEIO:${baseSymbol}.P`,
    `GATEIO:${baseSymbol}`,
    `MEXC:${baseSymbol}.P`,
    `MEXC:${baseSymbol}`,
    `KUCOIN:${baseSymbol}`,
    `COINBASE:${baseSymbol}`
  ];

  const multiplierMatch = baseSymbol.match(/^(1000000|10000|1000)(.+)$/);
  if (multiplierMatch) {
    const unscaled = multiplierMatch[2];
    candidates.push(
      `BINANCE:${unscaled}.P`,
      `BINANCE:${unscaled}`,
      `BYBIT:${unscaled}.P`,
      `BYBIT:${unscaled}`,
      `OKX:${unscaled}.P`,
      `OKX:${unscaled}`
    );
  }

  return [...new Set(candidates)];
}

const DEFAULT_CRYPTO_ENDPOINT = 'https://scanner.tradingview.com/crypto/scan';
const DEFAULT_GLOBAL_ENDPOINT = 'https://scanner.tradingview.com/global/scan';
const DEFAULT_TRADFI_ENDPOINT = 'https://scanner.tradingview.com/america/scan';
let lastBackoffLogAt = 0;
let lastBlockedReason = '';

function isTradfiFallbackEnabled() {
  if (config.TRADINGVIEW_TRADFI_FALLBACK_ENABLED === undefined) {
    return true;
  }
  return isEnabled(config.TRADINGVIEW_TRADFI_FALLBACK_ENABLED);
}

function buildTradfiTickerCandidates(cleanSymbol) {
  if (!isTradfiFallbackEnabled() || !cleanSymbol || cleanSymbol.includes(':')) {
    return [];
  }

  let base = cleanSymbol.endsWith('.P')
    ? cleanSymbol.slice(0, -2)
    : cleanSymbol;

  if (base.endsWith('USDT')) {
    base = base.slice(0, -4);
  } else if (base.endsWith('USDC')) {
    base = base.slice(0, -4);
  } else if (base.endsWith('USD')) {
    base = base.slice(0, -3);
  } else {
    return [];
  }

  // Only attempt US equity/ETF scanner for clean 1-5 letter stock/ETF tickers.
  if (!/^[A-Z]{1,5}$/.test(base)) {
    return [];
  }

  return [
    `NASDAQ:${base}`,
    `NYSE:${base}`,
    `AMEX:${base}`,
    `BATS:${base}`,
    `CBOE:${base}`,
    `ARCA:${base}`
  ];
}

function formatRating(score) {
  const clamped = Math.max(-1, Math.min(1, Number(score)));
  return {
    available: true,
    score: Number(clamped.toFixed(4)),
    percent: Number((((clamped + 1) / 2) * 100).toFixed(1)),
    label: labelForScore(clamped),
    source: 'TradingView'
  };
}

function unavailableResult(label = 'N/A') {
  return {
    available: false,
    score: null,
    percent: null,
    label,
    source: 'TradingView'
  };
}

function drainRequestQueue() {
  if (dispatchTimer) {
    clearTimeout(dispatchTimer);
    dispatchTimer = null;
  }

  const minIntervalMs = Math.max(
    150,
    Number(config.TRADINGVIEW_MIN_REQUEST_INTERVAL_MS || 220)
  );

  while (activeRequests < MAX_CONCURRENCY && pendingRequestQueue.length > 0) {
    const now = Date.now();

    if (now < blockedUntil) {
      while (pendingRequestQueue.length > 0) {
        const entry = pendingRequestQueue.shift();
        entry.reject(new Error('HTTP 403/429 backoff active'));
      }
      return;
    }

    const waitMs = Math.max(0, lastRequestAt + minIntervalMs - now);
    if (waitMs > 0) {
      dispatchTimer = setTimeout(() => {
        dispatchTimer = null;
        drainRequestQueue();
      }, waitMs);
      dispatchTimer.unref?.();
      return;
    }

    const entry = pendingRequestQueue.shift();
    activeRequests += 1;
    lastRequestAt = Date.now();

    Promise.resolve()
      .then(() => entry.taskFn())
      .then(entry.resolve, entry.reject)
      .finally(() => {
        activeRequests -= 1;
        drainRequestQueue();
      });
  }
}

function enqueueThrottledRequest(taskFn, { priority = false } = {}) {
  return new Promise((resolve, reject) => {
    if (Date.now() < blockedUntil) {
      reject(new Error('HTTP 403/429 backoff active'));
      return;
    }

    const entry = { taskFn, resolve, reject, priority: priority === true };
    if (entry.priority) {
      const firstNonPriorityIdx = pendingRequestQueue.findIndex(
        (item) => !item.priority
      );
      if (firstNonPriorityIdx === -1) {
        pendingRequestQueue.push(entry);
      } else {
        pendingRequestQueue.splice(firstNonPriorityIdx, 0, entry);
      }
    } else {
      pendingRequestQueue.push(entry);
    }
    drainRequestQueue();
  });
}

async function postScannerTickers(tickers, intervalSuffix, options = {}) {
  const recommendField = `Recommend.All${intervalSuffix}`;
  const endpoint =
    String(options?.endpoint || config.TRADINGVIEW_RATING_ENDPOINT || '').trim() ||
    DEFAULT_CRYPTO_ENDPOINT;
  const timeoutMs = Math.max(
    1000,
    Number(config.TRADINGVIEW_RATING_TIMEOUT_MS || 5000)
  );
  const backoffMs = Math.max(
    10000,
    Number(config.TRADINGVIEW_403_BACKOFF_MS || 5 * 60 * 1000)
  );

  return enqueueThrottledRequest(async () => {
    const reqHeaders = {
      'Content-Type': 'application/json',
      Origin: 'https://www.tradingview.com',
      Referer: 'https://www.tradingview.com/',
      'User-Agent':
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
    };
    const reqBody = JSON.stringify({
      symbols: {
        tickers,
        query: { types: [] }
      },
      columns: [recommendField],
      range: [0, Math.max(tickers.length * 2, 100)]
    });

    const executeFetch = async (targetUrl) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const res = await fetch(targetUrl, {
          method: 'POST',
          headers: reqHeaders,
          body: reqBody,
          signal: controller.signal
        });
        return res;
      } finally {
        clearTimeout(timeout);
      }
    };

    let response = await executeFetch(endpoint);

    // On Render's shared IP, TradingView occasionally 403/429s /crypto/scan
    // while /global/scan still responds cleanly. Try /global/scan once in the
    // same queue slot before tripping the global backoff timer.
    if (
      (response.status === 403 || response.status === 429) &&
      endpoint === DEFAULT_CRYPTO_ENDPOINT
    ) {
      const globalEndpoint =
        String(config.TRADINGVIEW_GLOBAL_ENDPOINT || '').trim() ||
        DEFAULT_GLOBAL_ENDPOINT;
      try {
        const fallbackRes = await executeFetch(globalEndpoint);
        if (fallbackRes.ok) {
          response = fallbackRes;
        }
      } catch (_) {
        // Keep original 403/429 response for accurate backoff handling.
      }
    }

    if (response.status === 403 || response.status === 429) {
      const retryAfterSec = Number(response.headers?.get?.('retry-after'));
      const retryAfterMs =
        Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(backoffMs, Math.round(retryAfterSec * 1000))
          : null;
      const effectiveBackoffMs =
        response.status === 429
          ? retryAfterMs || Math.min(backoffMs, 60 * 1000)
          : backoffMs;
      blockedUntil = Date.now() + effectiveBackoffMs;
      lastBlockedReason = `HTTP ${response.status} on ${endpoint}`;
      console.warn(
        `[tradingviewRating] Backoff activated for ${Math.round(effectiveBackoffMs / 1000)}s (${lastBlockedReason}).`
      );
      throw new Error(`HTTP ${response.status}`);
    }

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json();
    return Array.isArray(payload?.data) ? payload.data : [];
  }, { priority: options?.priority === true });
}

function extractScoreFromRows(rows, tickers) {
  const rowMap = new Map();
  for (const row of rows) {
    const key = String(row?.s || '').toUpperCase();
    const val = row?.d?.[0];
    if (key && typeof val === 'number' && Number.isFinite(val)) {
      rowMap.set(key, val);
    }
  }

  for (const ticker of tickers) {
    const val = rowMap.get(ticker.toUpperCase());
    if (typeof val === 'number' && Number.isFinite(val)) {
      return Math.max(-1, Math.min(1, val));
    }
  }

  return null;
}

function storeValidRating(cleanSymbol, rating, timestamp = Date.now()) {
  ratingCache.set(cleanSymbol, { timestamp, rating });
  lastKnownRatingCache.set(cleanSymbol, { timestamp, rating });
  unavailableCache.delete(cleanSymbol);
}

function getCachedRating(cleanSymbol, now, cacheMs) {
  const cached = ratingCache.get(cleanSymbol);
  if (cached && now - cached.timestamp < cacheMs) {
    return cached.rating;
  }

  return null;
}

function getStaleFallbackRating(cleanSymbol, now) {
  const stale = lastKnownRatingCache.get(cleanSymbol);
  if (stale && now - stale.timestamp < STALE_FALLBACK_MS) {
    return stale.rating;
  }

  return null;
}

function getCachedTradingViewRatings(symbols = [], { allowStale = false } = {}) {
  const now = Date.now();
  const cacheMs = Math.max(
    0,
    Number(config.TRADINGVIEW_RATING_CACHE_MS || 60000)
  );
  const cachedMap = new Map();

  for (const symbol of symbols || []) {
    const cleanSymbol = String(symbol || '').trim().toUpperCase();
    if (!cleanSymbol || cachedMap.has(cleanSymbol)) {
      continue;
    }
    const cached = getCachedRating(cleanSymbol, now, cacheMs);
    if (cached) {
      cachedMap.set(cleanSymbol, cached);
    } else if (allowStale) {
      const stale = getStaleFallbackRating(cleanSymbol, now);
      if (stale) {
        cachedMap.set(cleanSymbol, stale);
      }
    }
  }

  return cachedMap;
}

async function fetchSingleSymbolRating(cleanSymbol, intervalSuffix) {
  const tickers = buildTickerCandidates(cleanSymbol);

  try {
    let rows = await postScannerTickers(tickers, intervalSuffix, {
      priority: true
    });
    let score = extractScoreFromRows(rows, tickers);

    if (score === null && Date.now() >= blockedUntil) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      rows = await postScannerTickers(tickers, intervalSuffix, {
        priority: true
      });
      score = extractScoreFromRows(rows, tickers);
    }

    if (score === null && Date.now() >= blockedUntil) {
      const tradfiTickers = buildTradfiTickerCandidates(cleanSymbol);
      if (tradfiTickers.length > 0) {
        try {
          const tradfiEndpoint =
            String(config.TRADINGVIEW_TRADFI_ENDPOINT || '').trim() ||
            DEFAULT_TRADFI_ENDPOINT;
          const tradfiRows = await postScannerTickers(
            tradfiTickers,
            intervalSuffix,
            { priority: true, endpoint: tradfiEndpoint }
          );
          score = extractScoreFromRows(tradfiRows, tradfiTickers);
        } catch (tradfiError) {
          console.warn(
            `[tradingviewRating] TradFi fallback failed for ${cleanSymbol}:`,
            tradfiError.message
          );
        }
      }
    }

    if (score === null) {
      const stale = getStaleFallbackRating(cleanSymbol, Date.now());
      unavailableCache.set(cleanSymbol, Date.now());
      if (stale) {
        return stale;
      }
      console.warn(
        `[tradingviewRating] No Recommend.All data returned for ${tickers.join(', ')}`
      );
      return unavailableResult();
    }

    const rating = formatRating(score);
    storeValidRating(cleanSymbol, rating);
    return rating;
  } catch (error) {
    console.error(
      `[tradingviewRating] Scanner request failed for ${cleanSymbol}:`,
      error.message
    );
    return getStaleFallbackRating(cleanSymbol, Date.now()) || unavailableResult();
  }
}

async function getTradingViewRatingsBatch(symbols = [], options = {}) {
  if (!isEnabled(config.TRADINGVIEW_RATING_ENABLED)) {
    return new Map();
  }

  const ignoreUnavailableCache = options?.ignoreUnavailableCache === true;
  const skipRetry = options?.skipRetry === true;
  const priority = options?.priority === true;
  const now = Date.now();
  const cacheMs = Math.max(
    0,
    Number(config.TRADINGVIEW_RATING_CACHE_MS || 60000)
  );
  const results = new Map();

  const uniqueEarly = [
    ...new Set(
      (symbols || [])
        .map((s) => String(s || '').trim().toUpperCase())
        .filter(Boolean)
    )
  ];

  if (now < blockedUntil) {
    // Serve valid fresh/recent cached ratings instead of returning an empty Map during backoff
    for (const cleanSymbol of uniqueEarly) {
      const cached =
        getCachedRating(cleanSymbol, now, cacheMs) ||
        getStaleFallbackRating(cleanSymbol, now);
      if (cached) {
        results.set(cleanSymbol, cached);
      }
    }
    if (now - lastBackoffLogAt >= 30 * 1000) {
      lastBackoffLogAt = now;
      console.warn(
        `[tradingviewRating] Backoff active (${Math.ceil((blockedUntil - now) / 1000)}s left${lastBlockedReason ? `, ${lastBlockedReason}` : ''}); serving ${results.size}/${uniqueEarly.length} cached rating(s).`
      );
    }
    return results;
  }

  const toFetch = [];
  const waitingPromises = [];
  const uniqueSymbols = [
    ...new Set(
      (symbols || [])
        .map((s) => String(s || '').trim().toUpperCase())
        .filter(Boolean)
    )
  ];

  for (const cleanSymbol of uniqueSymbols) {
    const cached = getCachedRating(cleanSymbol, now, cacheMs);
    if (cached) {
      results.set(cleanSymbol, cached);
      continue;
    }

    const inFlight = inFlightBySymbol.get(cleanSymbol);
    if (inFlight) {
      waitingPromises.push(
        inFlight.then((rating) => {
          results.set(cleanSymbol, rating);
        })
      );
      continue;
    }

    if (!ignoreUnavailableCache) {
      const negCachedAt = unavailableCache.get(cleanSymbol) || 0;
      if (now - negCachedAt < UNAVAILABLE_CACHE_MS) {
        results.set(
          cleanSymbol,
          getStaleFallbackRating(cleanSymbol, now) || unavailableResult()
        );
        continue;
      }
    }

    toFetch.push(cleanSymbol);
  }

  const intervalSuffix = mapIntervalSuffix(
    config.TRADINGVIEW_RATING_INTERVAL || '1D'
  );

  // Register in-flight promises up front so concurrent callers deduplicate cleanly
  const primaryCandidatesBySymbol = new Map();
  const fullCandidatesBySymbol = new Map();
  const resolvers = new Map();
  for (const sym of toFetch) {
    primaryCandidatesBySymbol.set(sym, buildPrimaryTickerCandidates(sym));
    fullCandidatesBySymbol.set(sym, buildTickerCandidates(sym));
    const promise = new Promise((resolve) => {
      resolvers.set(sym, resolve);
    });
    inFlightBySymbol.set(sym, promise);
  }

  const pendingSymbols = new Set(toFetch);
  const finishSymbol = (sym, rating) => {
    if (!pendingSymbols.has(sym)) {
      return;
    }
    pendingSymbols.delete(sym);
    inFlightBySymbol.delete(sym);
    results.set(sym, rating);
    const resolve = resolvers.get(sym);
    if (resolve) {
      resolve(rating);
    }
  };

  const makeChunks = (list, size) => {
    const out = [];
    for (let i = 0; i < list.length; i += size) {
      out.push(list.slice(i, i + size));
    }
    return out;
  };

  try {
    // Pass 1: fetch all symbols concurrently (bounded) using compact primary
    // exchange candidates + explicit range so TradingView never truncates rows.
    const missedSymbols = [];
    const transientFailedSymbols = [];
    const pass1Chunks = makeChunks(toFetch, BATCH_CHUNK_SIZE);

    await Promise.all(
      pass1Chunks.map(async (chunkSymbols) => {
        if (Date.now() < blockedUntil) {
          return;
        }

        const allTickers = new Set();
        for (const sym of chunkSymbols) {
          for (const ticker of primaryCandidatesBySymbol.get(sym) || []) {
            allTickers.add(ticker);
          }
        }

        try {
          const rows = await postScannerTickers(
            [...allTickers],
            intervalSuffix,
            { priority }
          );
          const fetchedAt = Date.now();

          for (const sym of chunkSymbols) {
            const score = extractScoreFromRows(
              rows,
              primaryCandidatesBySymbol.get(sym)
            );
            if (score !== null) {
              const rating = formatRating(score);
              storeValidRating(sym, rating, fetchedAt);
              finishSymbol(sym, rating);
            } else {
              missedSymbols.push(sym);
            }
          }
        } catch (error) {
          console.error(
            `[tradingviewRating] Batch scanner request failed:`,
            error.message
          );

          if (Date.now() >= blockedUntil) {
            // Transient timeout/network/5xx: retry in Pass 2 instead of dropping chunk
            transientFailedSymbols.push(...chunkSymbols);
          } else {
            const staleNow = Date.now();
            for (const sym of chunkSymbols) {
              finishSymbol(
                sym,
                getStaleFallbackRating(sym, staleNow) || unavailableResult()
              );
            }
          }
        }
      })
    );

    // Pass 2: retry missed symbols with full exchange candidates (and retry
    // any transient chunk failures). Never negative-cache transient errors.
    const retrySymbols = [
      ...new Set([...missedSymbols, ...transientFailedSymbols])
    ];
    const retryMissedSet = new Set(missedSymbols);

    const tradfiCandidatesQueue = [];

    if (!skipRetry && retrySymbols.length > 0 && Date.now() >= blockedUntil) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      const retryChunkSize = Math.max(1, Math.min(8, BATCH_CHUNK_SIZE));
      const pass2Chunks = makeChunks(retrySymbols, retryChunkSize);

      await Promise.all(
        pass2Chunks.map(async (chunkSymbols) => {
          if (Date.now() < blockedUntil) {
            return;
          }

          const allTickers = new Set();
          for (const sym of chunkSymbols) {
            for (const ticker of fullCandidatesBySymbol.get(sym) || []) {
              allTickers.add(ticker);
            }
          }

          try {
            const rows = await postScannerTickers(
              [...allTickers],
              intervalSuffix,
              { priority }
            );
            const fetchedAt = Date.now();

            for (const sym of chunkSymbols) {
              const score = extractScoreFromRows(
                rows,
                fullCandidatesBySymbol.get(sym)
              );
              if (score !== null) {
                const rating = formatRating(score);
                storeValidRating(sym, rating, fetchedAt);
                finishSymbol(sym, rating);
              } else {
                const tradfiTickers = buildTradfiTickerCandidates(sym);
                if (tradfiTickers.length > 0) {
                  tradfiCandidatesQueue.push({ sym, tradfiTickers });
                } else {
                  unavailableCache.set(sym, fetchedAt);
                  finishSymbol(
                    sym,
                    getStaleFallbackRating(sym, fetchedAt) || unavailableResult()
                  );
                }
              }
            }
          } catch (error) {
            console.error(
              `[tradingviewRating] Batch retry request failed:`,
              error.message
            );

            const staleNow = Date.now();
            for (const sym of chunkSymbols) {
              if (!retryMissedSet.has(sym)) {
                unavailableCache.delete(sym);
              }
              finishSymbol(
                sym,
                getStaleFallbackRating(sym, staleNow) || unavailableResult()
              );
            }
          }
        })
      );
    }

    // Pass 3: TradFi US stock/ETF fallback via /america/scan for Bybit
    // linear equity/ETF perpetuals (e.g. LRCXUSDT, RAMUSDT, VISTUSDT, XLUUSDT).
    if (tradfiCandidatesQueue.length > 0 && Date.now() >= blockedUntil) {
      const tradfiEndpoint =
        String(config.TRADINGVIEW_TRADFI_ENDPOINT || '').trim() ||
        DEFAULT_TRADFI_ENDPOINT;
      const tradfiChunks = makeChunks(tradfiCandidatesQueue, 8);

      await Promise.all(
        tradfiChunks.map(async (chunk) => {
          if (Date.now() < blockedUntil) {
            return;
          }

          const allTickers = new Set();
          for (const item of chunk) {
            for (const ticker of item.tradfiTickers) {
              allTickers.add(ticker);
            }
          }

          try {
            const rows = await postScannerTickers(
              [...allTickers],
              intervalSuffix,
              { priority, endpoint: tradfiEndpoint }
            );
            const fetchedAt = Date.now();

            for (const item of chunk) {
              const score = extractScoreFromRows(rows, item.tradfiTickers);
              if (score !== null) {
                const rating = formatRating(score);
                storeValidRating(item.sym, rating, fetchedAt);
                finishSymbol(item.sym, rating);
              } else {
                unavailableCache.set(item.sym, fetchedAt);
                finishSymbol(
                  item.sym,
                  getStaleFallbackRating(item.sym, fetchedAt) ||
                    unavailableResult()
                );
              }
            }
          } catch (error) {
            console.warn(
              `[tradingviewRating] TradFi batch fallback failed:`,
              error.message
            );
            const staleNow = Date.now();
            for (const item of chunk) {
              finishSymbol(
                item.sym,
                getStaleFallbackRating(item.sym, staleNow) ||
                  unavailableResult()
              );
            }
          }
        })
      );
    }
  } finally {
    // Guarantee no in-flight promise is ever left dangling (e.g. after 403/429 backoff).
    // If TradingView errored/backed off, preserve a recent valid score when available.
    const fallbackNow = Date.now();
    for (const sym of [...pendingSymbols]) {
      const stale = getStaleFallbackRating(sym, fallbackNow);
      finishSymbol(sym, stale || unavailableResult());
    }
  }

  if (waitingPromises.length > 0) {
    await Promise.all(waitingPromises);
  }

  return results;
}

async function getTradingViewRating(symbol) {
  const cleanSymbol = String(symbol || '').trim().toUpperCase();

  if (!cleanSymbol) {
    return unavailableResult();
  }

  if (!isEnabled(config.TRADINGVIEW_RATING_ENABLED)) {
    return unavailableResult('Disabled');
  }

  const now = Date.now();
  const cacheMs = Math.max(
    0,
    Number(config.TRADINGVIEW_RATING_CACHE_MS || 60000)
  );
  const cached = getCachedRating(cleanSymbol, now, cacheMs);

  if (cached) {
    return cached;
  }

  const inFlight = inFlightBySymbol.get(cleanSymbol);
  if (inFlight) {
    return inFlight;
  }

  const negCachedAt = unavailableCache.get(cleanSymbol) || 0;
  if (now - negCachedAt < UNAVAILABLE_CACHE_MS) {
    return getStaleFallbackRating(cleanSymbol, now) || unavailableResult();
  }

  if (now < blockedUntil) {
    return getStaleFallbackRating(cleanSymbol, now) || unavailableResult();
  }

  const intervalSuffix = mapIntervalSuffix(
    config.TRADINGVIEW_RATING_INTERVAL || '1D'
  );

  const promise = fetchSingleSymbolRating(cleanSymbol, intervalSuffix).finally(
    () => {
      inFlightBySymbol.delete(cleanSymbol);
    }
  );
  inFlightBySymbol.set(cleanSymbol, promise);

  return promise;
}

module.exports = {
  getTradingViewRating,
  getTradingViewRatingsBatch,
  getCachedTradingViewRatings,
  labelForScore
};
