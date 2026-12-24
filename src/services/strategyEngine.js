const config = require('../config');
const { fetchAllSymbols, fetchKlines } = require('./bybitRest');
const bybitWs = require('./bybitWs');

const {
  query,
  upsertSymbol,
  getLatestCandles,
  listOpenTrades,
  saveKline,
  saveKlines,
  countOpenTrades,
  countNotificationsByPrefix,
  recordSignal,
  notificationWasSent,
  markNotificationSent,
  purgeStaleCache
} = require('../db');

const {
  evaluateSignal,
  detectDailyRootSignal
} = require('./signalManager');

const {
  shouldOpenTrade,
  rankTradeCandidates,
  buildTradePlan
} = require('./tradeManager');

const {
  ensureTradeFromSignal,
  updateTradeFromMarket,
  closeTradeBySymbol,
  canExecuteLiveOrders,
  getExecutionEnv,
  fetchExecutionPrice
} = require('./openTradeTracker');

const { sendTelegramMessage } = require('./telegram');

const {
  formatSummaryTelegramChunks,
  formatMtfAlignmentAlert,
  formatRecommendationTelegram
} = require('./telegramFormatter');

const { buildMarketData } = require('./marketData');
const {
  getTradingViewRatingsBatch,
  getCachedTradingViewRatings
} = require('./tradingviewRating');
const { setupKeepAlive } = require('./keepalive');

const BYBIT_TF_MS = {
  '1': 60 * 1000,
  '3': 3 * 60 * 1000,
  '5': 5 * 60 * 1000,
  '15': 15 * 60 * 1000,
  '30': 30 * 60 * 1000,
  '60': 60 * 60 * 1000,
  '120': 2 * 60 * 60 * 1000,
  '240': 4 * 60 * 60 * 1000,
  '360': 6 * 60 * 60 * 1000,
  '720': 12 * 60 * 60 * 1000,
  D: 24 * 60 * 60 * 1000,
  W: 7 * 24 * 60 * 60 * 1000
};

const MTF_TIMEFRAMES =
  Array.isArray(config.MTF_TFS) && config.MTF_TFS.length > 0
    ? [...new Set(config.MTF_TFS.map((tf) => String(tf).trim()).filter(Boolean))]
    : ['5', '15', '60', '240'];

const TRAILING_STOP_TF =
  String(config.TRAILING_STOP_TIMEFRAME || 'D').trim() || 'D';

const TIMEFRAMES = [...new Set([...MTF_TIMEFRAMES, TRAILING_STOP_TF, 'D'])];

const MTF_SCAN_BASE_MS = Math.min(
  ...MTF_TIMEFRAMES.map((tf) => BYBIT_TF_MS[tf] || BYBIT_TF_MS['5'])
);

const ROOT_SUMMARY_PREFIX = 'root-summary';
const ALIGNMENT_PREFIX = 'mtf-alignment';
const RECOMMENDATION_PREFIX = 'recommendation';

const MARKET_DATA_CACHE_TTL_MS = 1000;
const LIVE_TRADE_MARKET_FRESHNESS_MS = 500;
const EVALUATION_DEBOUNCE_MS = Math.max(
  0,
  Number(config.EVALUATION_DEBOUNCE_MS ?? 150)
);
const IMMEDIATE_EVALUATION_DEBOUNCE_MS = Math.max(
  0,
  Number(config.IMMEDIATE_EVALUATION_DEBOUNCE_MS ?? 75)
);
const NON_ROOT_MARKET_DEBOUNCE_MS = Math.max(
  150,
  Number(config.NON_ROOT_MARKET_DEBOUNCE_MS ?? 600)
);
const LIVE_ROOT_BATCH_WINDOW_MS = 1500;
const TRADE_RANKING_WINDOW_MS = Math.max(
  0,
  Number(config.TRADE_RANKING_WINDOW_MS ?? 250)
);
const BOUNDARY_SETTLE_BUFFER_MS = Math.max(
  500,
  Number(config.BOUNDARY_SETTLE_BUFFER_MS ?? 1500)
);
const MTF_5M_SETTLE_BUFFER_MS = Math.max(
  500,
  Number(config.MTF_5M_SETTLE_BUFFER_MS ?? 1200)
);
const DAILY_OPEN_SETTLE_BUFFER_MS = Math.max(
  1000,
  Number(config.DAILY_OPEN_SETTLE_BUFFER_MS ?? 1000)
);
const DAILY_OPEN_RETRY_DELAY_MS = Math.max(
  500,
  Number(config.DAILY_OPEN_RETRY_DELAY_MS ?? 2500)
);
const DAILY_OPEN_HANDOFF_MS = Math.max(
  3000,
  Number(config.DAILY_OPEN_HANDOFF_MS ?? 15000)
);
const DAILY_DB_WRITE_INTERVAL_MS = Math.max(
  1000,
  Number(config.DAILY_DB_WRITE_INTERVAL_MS ?? 5000)
);
const LIVE_MTF_FRESH_GRACE_MS = Math.max(
  0,
  Number(config.LIVE_MTF_FRESH_GRACE_MS ?? 1200)
);
const TV_PREWARM_WAIT_MS = Math.max(
  500,
  Number(config.TV_PREWARM_WAIT_MS ?? 4000)
);
const TV_SUMMARY_WAIT_MS = Math.max(
  TV_PREWARM_WAIT_MS,
  Number(config.TV_SUMMARY_WAIT_MS ?? 15000)
);
const MTF_REFRESH_COOLDOWN_MS = Math.max(
  500,
  Number(config.MTF_REFRESH_COOLDOWN_MS ?? 3000)
);
const DAILY_REFRESH_COOLDOWN_MS = Math.max(
  500,
  Number(config.DAILY_REFRESH_COOLDOWN_MS ?? 3000)
);
const DEFAULT_SCAN_CONCURRENCY = 12;
const DEFAULT_DISPATCH_CONCURRENCY = 6;
const DEFAULT_TRADE_CONCURRENCY = 4;
const DEFAULT_SEED_CONCURRENCY = 4;
const SUMMARY_CHUNK_INTERVAL_MS = 350;

const ROOT_DEBUG_SYMBOLS = new Set([
  'TRUSTUSDT',
  'TRUTHUSDT',
  'INITUSDT',
  'RIVERUSDT'
]);

let bootstrapped = false;
let startupReady = false;
let seedingHistory = false;
let batchScanRunning = false;
let boundaryScanRunning = false;
let dailyOpenScanRunning = false;
let mtf5mScanRunning = false;
let closeLeastProfitableRunning = false;
let cleanupRunning = false;
let tradeSyncRunning = false;
let tradeFlushRunning = false;
let tradeFlushPending = false;
let lastCleanupAt = 0;
let lastDailyOpenBoundaryAt = 0;
let lastClosedLeastProfitableSlotMs = 0;
let lastScheduledBoundarySlotMs = 0;
let lastScheduledCloseLeastSlotMs = 0;
let lastScheduledDailyOpenSlotMs = 0;
let lastScheduledMtf5mSlotMs = 0;
let tradeQueueTimer = null;
let liveRootQueueTimer = null;
let klineArrivalSeq = 0;
let activeBatchScanPromise = Promise.resolve();

const symbols = new Set();
const marketDataCache = new Map();
const pendingEvaluations = new Map();
const deferredSymbols = new Map();
const bufferedKlines = new Map();
const tradeCandidates = new Map();
const pendingLiveRoots = new Map();
const activeRoots = new Map();
const evaluatingSymbols = new Set();
const recheckAfterEvalSymbols = new Set();
const recheckOptionsBySymbol = new Map();
const pendingDiscoveredRootBySymbol = new Map();
const lastKlineOpenTimeByKey = new Map();
const lastKlineOpenSeqBySymbol = new Map();
const lastSeenCandleByKey = new Map();
const lastDailyDbWriteAtBySymbol = new Map();
const mtfRefreshCooldownByKey = new Map();
const dailyRefreshCooldownBySymbol = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const limit = Math.max(
    1,
    Math.min(Number(concurrency) || 1, items.length)
  );

  const results = new Array(items.length);
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const index = cursor++;

      if (index >= items.length) {
        return;
      }

      results[index] = await workerFn(items[index], index);
    }
  }

  await Promise.all(
    Array.from({ length: limit }, () => runWorker())
  );

  return results;
}

function runExclusiveBatchScan(task) {
  const run = activeBatchScanPromise.then(async () => {
    batchScanRunning = true;

    try {
      return await task();
    } finally {
      batchScanRunning = false;
      await drainDeferredSymbols();
    }
  });

  activeBatchScanPromise = run.catch(() => {});

  return run;
}

function isBoundaryScanEnabled() {
  if (typeof config.ENABLE_BOUNDARY_SCAN === 'boolean') {
    return config.ENABLE_BOUNDARY_SCAN;
  }

  return (
    String(config.ENABLE_BOUNDARY_SCAN || '')
      .trim()
      .toLowerCase() === 'true'
  );
}

function isDailyOpenScanEnabled() {
  if (typeof config.ENABLE_DAILY_OPEN_SCAN === 'boolean') {
    return config.ENABLE_DAILY_OPEN_SCAN;
  }

  const raw = String(config.ENABLE_DAILY_OPEN_SCAN ?? 'true')
    .trim()
    .toLowerCase();

  return raw !== 'false' && raw !== '0';
}

function isMtf5mScanEnabled() {
  if (typeof config.ENABLE_MTF_5M_SCAN === 'boolean') {
    return config.ENABLE_MTF_5M_SCAN;
  }

  const raw = String(config.ENABLE_MTF_5M_SCAN ?? 'true')
    .trim()
    .toLowerCase();

  return raw !== 'false' && raw !== '0';
}

function isAlignmentConfirmationAlertEnabled() {
  if (typeof config.ALIGNMENT_CONFIRMATION_ALERT === 'boolean') {
    return config.ALIGNMENT_CONFIRMATION_ALERT;
  }

  const raw = String(config.ALIGNMENT_CONFIRMATION_ALERT ?? 'true')
    .trim()
    .toLowerCase();

  return raw !== 'false' && raw !== '0' && raw !== 'no' && raw !== 'off';
}

function getMaxRootSignalsPerSymbol() {
  const raw = config.MAX_CONSECUTIVE_ROOT_SIGNALS_1D;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 2;
  }

  const parsed = Math.trunc(Number(raw));
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 2;
}

function isCloseLeastProfitableEnabled() {
  if (typeof config.CLOSE_LEAST_PROFITABLE_ENABLED === 'boolean') {
    return config.CLOSE_LEAST_PROFITABLE_ENABLED;
  }

  const raw = String(config.CLOSE_LEAST_PROFITABLE_ENABLED ?? 'false')
    .trim()
    .toLowerCase();

  return raw === 'true' || raw === '1' || raw === 'yes' || raw === 'on';
}

function getCloseLeastProfitableLeadMs() {
  const mins = Number(config.CLOSE_LEAST_PROFITABLE_MINS_BEFORE_BOUNDARY ?? 5);
  const rawMs = (Number.isFinite(mins) && mins > 0 ? mins : 5) * 60 * 1000;
  const maxLeadMs = Math.max(10000, getEffectiveBoundaryIntervalMs() - 30000);
  return Math.max(10000, Math.min(rawMs, maxLeadMs));
}

function getCurrentDailyOpenTime(nowMs = Date.now()) {
  return Math.floor(nowMs / BYBIT_TF_MS.D) * BYBIT_TF_MS.D;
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

function hasLiveAccountConfig() {
  return Boolean(
    config.BYBIT_API_KEY &&
      config.BYBIT_API_SECRET &&
      String(config.BYBIT_API_KEY).trim() &&
      String(config.BYBIT_API_SECRET).trim()
  );
}

function shouldQueueTrades() {
  return isOpenTradesEnabled() && hasLiveAccountConfig();
}

async function prewarmTradingViewRatings(
  roots,
  {
    timeoutMs = TV_PREWARM_WAIT_MS,
    ignoreUnavailableCache = false,
    retryMissing = false
  } = {}
) {
  if (
    typeof getTradingViewRatingsBatch !== 'function' ||
    !Array.isArray(roots) ||
    roots.length === 0
  ) {
    return new Map();
  }

  const uniqueSymbols = [
    ...new Set(
      roots
        .map((root) =>
          String(typeof root === 'string' ? root : root?.symbol || '')
            .trim()
            .toUpperCase()
        )
        .filter(Boolean)
    )
  ];

  if (uniqueSymbols.length === 0) {
    return new Map();
  }

  const startedAt = Date.now();
  const hasValidRating = (map, sym) => {
    const entry = map?.get(sym);
    return (
      entry?.available === true && Number.isFinite(Number(entry.score))
    );
  };

  async function runBatchWithBudget(syms, budgetMs) {
    let timer = null;
    try {
      const batchPromise = Promise.resolve()
        .then(() =>
          getTradingViewRatingsBatch(syms, { ignoreUnavailableCache })
        )
        .then((res) => (res instanceof Map ? res : new Map()))
        .catch((error) => {
          console.warn(
            '[strategyEngine] TradingView batch prewarm skipped:',
            error.message
          );
          return new Map();
        });

      if (!(budgetMs > 0)) {
        return await batchPromise;
      }

      const timeoutSymbol = Symbol('tv-prewarm-timeout');
      const timeoutPromise = new Promise((resolve) => {
        timer = setTimeout(() => resolve(timeoutSymbol), budgetMs);
        timer.unref?.();
      });

      const outcome = await Promise.race([batchPromise, timeoutPromise]);
      if (outcome !== timeoutSymbol) {
        return outcome;
      }

      const partial =
        typeof getCachedTradingViewRatings === 'function'
          ? getCachedTradingViewRatings(syms)
          : new Map();
      console.warn(
        `[strategyEngine] TradingView batch prewarm hit ${budgetMs}ms budget ` +
          `(using ${partial.size}/${syms.length} cached rating(s) for summary).`
      );
      return partial;
    } catch (error) {
      console.warn(
        '[strategyEngine] TradingView batch prewarm skipped:',
        error.message
      );
      return new Map();
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  }

  const merged = new Map(await runBatchWithBudget(uniqueSymbols, timeoutMs));

  if (retryMissing) {
    const missingSymbols = uniqueSymbols.filter(
      (sym) => !hasValidRating(merged, sym)
    );
    const remainingMs =
      timeoutMs > 0 ? timeoutMs - (Date.now() - startedAt) : 0;

    if (missingSymbols.length > 0 && (timeoutMs <= 0 || remainingMs >= 500)) {
      let retryTimer = null;
      try {
        const retryPromise = Promise.resolve()
          .then(() =>
            getTradingViewRatingsBatch(missingSymbols, {
              ignoreUnavailableCache: true
            })
          )
          .then((res) => (res instanceof Map ? res : new Map()))
          .catch(() => new Map());

        let retryMap;
        if (timeoutMs > 0) {
          const timeoutSymbol = Symbol('tv-retry-timeout');
          const retryTimeout = new Promise((resolve) => {
            retryTimer = setTimeout(() => resolve(timeoutSymbol), remainingMs);
            retryTimer.unref?.();
          });
          const outcome = await Promise.race([retryPromise, retryTimeout]);
          retryMap =
            outcome !== timeoutSymbol
              ? outcome
              : typeof getCachedTradingViewRatings === 'function'
                ? getCachedTradingViewRatings(missingSymbols)
                : new Map();
        } else {
          retryMap = await retryPromise;
        }

        for (const [sym, rating] of retryMap.entries()) {
          if (hasValidRating(retryMap, sym)) {
            merged.set(sym, rating);
          }
        }
      } finally {
        if (retryTimer) {
          clearTimeout(retryTimer);
        }
      }
    }
  }

  return merged;
}

function attachTvRatingsToRoots(roots, tvRatingsBySymbol) {
  if (!Array.isArray(roots)) {
    return [];
  }

  const map = tvRatingsBySymbol instanceof Map ? tvRatingsBySymbol : null;

  return roots.map((root) => {
    const cleanSymbol = String(root?.symbol || '').trim().toUpperCase();
    if (!cleanSymbol) {
      return root;
    }

    const rating = map ? map.get(cleanSymbol) || map.get(root.symbol) : null;
    if (
      rating?.available === true &&
      Number.isFinite(Number(rating.score))
    ) {
      return {
        ...root,
        tvScore: Number(rating.score),
        tvScorePercent: Number.isFinite(Number(rating.percent))
          ? Number(rating.percent)
          : null,
        tvScoreLabel: rating.label || 'unrated',
        tvScoreAvailable: true
      };
    }

    if (
      root.tvScoreAvailable === true &&
      Number.isFinite(Number(root.tvScore))
    ) {
      return root;
    }

    if (typeof getCachedTradingViewRatings === 'function') {
      const cached = getCachedTradingViewRatings([cleanSymbol]).get(cleanSymbol);
      if (
        cached?.available === true &&
        Number.isFinite(Number(cached.score))
      ) {
        return {
          ...root,
          tvScore: Number(cached.score),
          tvScorePercent: Number.isFinite(Number(cached.percent))
            ? Number(cached.percent)
            : null,
          tvScoreLabel: cached.label || 'unrated',
          tvScoreAvailable: true
        };
      }
    }

    return root;
  });
}

function dailySignalKey(signal) {
  return `${signal.symbol}:${Number(signal.dailyCandleTime || 0)}`;
}

function persistentNotificationKey(type, signal) {
  if (type === ALIGNMENT_PREFIX || type === RECOMMENDATION_PREFIX) {
    const flipTf =
      signal.latestFlippedBullishTimeframe ||
      signal.mtfLatestFlippedBullish ||
      'none';
    const flipTime = Number(signal.mtfLatestFlipCandleTime || 0);
    const flipOpenPrice = Number(signal.mtfLatestFlipOpenPrice || 0);
    const parts = [type, dailySignalKey(signal), flipTf, flipTime];

    if (Number.isFinite(flipOpenPrice) && flipOpenPrice > 0) {
      parts.push(flipOpenPrice);
    }

    return parts.join(':');
  }

  return `${type}:${dailySignalKey(signal)}`;
}

function normalizeRootTriggerTag(root) {
  const payload =
    root?.root && typeof root.root === 'object' ? root.root : root;

  const hasFlip = payload?.positiveFlip === true;
  const hasMa = payload?.openAndPriceAboveMa7 === true;

  if (hasFlip || hasMa) {
    return `flip=${hasFlip ? 1 : 0}:ma=${hasMa ? 1 : 0}`;
  }

  const normalizedReason = String(
    payload?.reason || root?.reason || 'root'
  )
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '_');

  return `reason=${normalizedReason || 'root'}`;
}

function rootSummaryKey(root) {
  const triggerTag = normalizeRootTriggerTag(root);

  return `${persistentNotificationKey(
    ROOT_SUMMARY_PREFIX,
    root
  )}:${triggerTag}`;
}

function mergeDiscoveredRoots(existing, incoming) {
  if (!existing) {
    return incoming || null;
  }

  if (!incoming) {
    return existing;
  }

  return {
    ...existing,
    ...incoming,
    newlyDiscovered:
      existing.newlyDiscovered === true ||
      incoming.newlyDiscovered === true,
    currentCriteriaMatched:
      existing.currentCriteriaMatched === true ||
      incoming.currentCriteriaMatched === true
  };
}

async function sendTelegramBlock(text, dedupeKey) {
  if (!text) {
    return null;
  }

  return sendTelegramMessage(text, {
    dedupeKey,
    ttlMs: Number(config.TELEGRAM_DEDUPE_TTL_MS || 60000)
  });
}

async function getMarketDataCached(
  symbol,
  { maxAgeMs = MARKET_DATA_CACHE_TTL_MS, forceRefresh = false } = {}
) {
  const cached = marketDataCache.get(symbol);

  if (
    !forceRefresh &&
    cached &&
    Date.now() - cached.cachedAt < maxAgeMs
  ) {
    return cached.data;
  }

  const data = await buildMarketData(symbol);

  marketDataCache.set(symbol, {
    cachedAt: Date.now(),
    data
  });

  return data;
}

async function getMarketDataSafe(symbol, options = {}) {
  try {
    return await getMarketDataCached(symbol, options);
  } catch (error) {
    const cached = marketDataCache.get(symbol);

    console.warn(
      `[strategyEngine] Market data unavailable for ${symbol}: ${error.message}`
    );

    return cached?.data || {};
  }
}

async function getCandles(symbol, timeframe) {
  return getLatestCandles(symbol, timeframe, 200);
}

async function fetchKlinesWithRetry(
  symbol,
  timeframe,
  limit,
  maxAttempts = 3,
  { requireNonEmpty = false } = {}
) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const candles = await fetchKlines(symbol, timeframe, limit);
      const list = Array.isArray(candles) ? candles : [];

      if (requireNonEmpty && list.length === 0 && attempt < maxAttempts) {
        await delay(300 * attempt);
        continue;
      }

      return list;
    } catch (error) {
      lastError = error;

      if (attempt < maxAttempts) {
        await delay(300 * attempt);
      }
    }
  }

  if (lastError) {
    throw lastError;
  }

  return [];
}

async function getMtfCandlesParallel(symbol) {
  const entries = await Promise.all(
    MTF_TIMEFRAMES.map(async (timeframe) => [
      timeframe,
      await getCandles(symbol, timeframe)
    ])
  );

  return Object.fromEntries(entries);
}

async function ensureFreshDailyCandles(
  symbol,
  dailyCandles,
  {
    requireCurrentDayCandle = true,
    bypassCooldown = false,
    maxAttempts = 1
  } = {}
) {
  const currentDailyOpenTime = getCurrentDailyOpenTime();
  const latestStoredTime =
    Array.isArray(dailyCandles) && dailyCandles.length > 0
      ? Number(dailyCandles[dailyCandles.length - 1]?.open_time || 0)
      : 0;

  const missingHistory =
    !Array.isArray(dailyCandles) || dailyCandles.length < 8;
  const missingCurrentDay =
    requireCurrentDayCandle && latestStoredTime < currentDailyOpenTime;

  if (!missingHistory && !missingCurrentDay) {
    return dailyCandles;
  }

  const nowMs = Date.now();
  const nextAllowedAt = dailyRefreshCooldownBySymbol.get(symbol) || 0;

  if (!bypassCooldown && !missingHistory && nowMs < nextAllowedAt) {
    return dailyCandles;
  }

  dailyRefreshCooldownBySymbol.set(
    symbol,
    nowMs + DAILY_REFRESH_COOLDOWN_MS
  );

  try {
    const limit = missingHistory ? 200 : 5;
    const fallbackDaily = await fetchKlinesWithRetry(
      symbol,
      'D',
      limit,
      maxAttempts,
      { requireNonEmpty: true }
    );

    if (fallbackDaily.length > 0) {
      await saveKlines(symbol, 'D', fallbackDaily);
      const updated = await getCandles(symbol, 'D');
      const updatedLatestTime =
        Array.isArray(updated) && updated.length > 0
          ? Number(updated[updated.length - 1]?.open_time || 0)
          : 0;

      if (updatedLatestTime >= currentDailyOpenTime) {
        dailyRefreshCooldownBySymbol.delete(symbol);
      }

      return updated;
    }
  } catch (error) {
    console.warn(
      `[strategyEngine] Daily fallback fetch failed for ${symbol}: ${error.message}`
    );
  }

  return dailyCandles;
}

async function ensureFreshMtfCandles(
  symbol,
  mtfCandles,
  { skipFreshBucketGraceMs = 0, maxAttempts = 1 } = {}
) {
  const nowMs = Date.now();
  const refreshed = { ...mtfCandles };
  const staleTimeframes = [];

  for (const timeframe of MTF_TIMEFRAMES) {
    const tfMs = BYBIT_TF_MS[timeframe];
    if (!tfMs) {
      continue;
    }

    const currentBucketOpen = Math.floor(nowMs / tfMs) * tfMs;
    const candles = refreshed[timeframe];
    const latestOpen =
      Array.isArray(candles) && candles.length > 0
        ? Number(candles[candles.length - 1]?.open_time || 0)
        : 0;

    const missingHistory = !Array.isArray(candles) || candles.length < 27;
    const inFreshBucketGrace =
      skipFreshBucketGraceMs > 0 &&
      nowMs - currentBucketOpen < skipFreshBucketGraceMs;

    if (
      missingHistory ||
      (latestOpen < currentBucketOpen && !inFreshBucketGrace)
    ) {
      const cooldownKey = `${symbol}:${timeframe}`;
      const nextAllowedAt = mtfRefreshCooldownByKey.get(cooldownKey) || 0;

      if (missingHistory || nowMs >= nextAllowedAt) {
        mtfRefreshCooldownByKey.set(
          cooldownKey,
          nowMs + MTF_REFRESH_COOLDOWN_MS
        );
        staleTimeframes.push({
          timeframe,
          currentBucketOpen,
          limit: missingHistory ? 120 : 5
        });
      }
    }
  }

  if (staleTimeframes.length === 0) {
    return refreshed;
  }

  await Promise.all(
    staleTimeframes.map(
      async ({ timeframe, currentBucketOpen, limit }) => {
        try {
          const fresh = await fetchKlinesWithRetry(
            symbol,
            timeframe,
            limit,
            maxAttempts,
            { requireNonEmpty: maxAttempts > 1 }
          );

          if (Array.isArray(fresh) && fresh.length > 0) {
            await saveKlines(symbol, timeframe, fresh);
            const updated = await getCandles(symbol, timeframe);
            refreshed[timeframe] = updated;

            const updatedOpen =
              Array.isArray(updated) && updated.length > 0
                ? Number(updated[updated.length - 1]?.open_time || 0)
                : 0;

            if (updatedOpen >= currentBucketOpen) {
              mtfRefreshCooldownByKey.delete(`${symbol}:${timeframe}`);
            }
          }
        } catch (error) {
          console.warn(
            `[strategyEngine] Stale MTF refresh failed for ${symbol} ${timeframe}: ${error.message}`
          );
        }
      }
    )
  );

  return refreshed;
}

async function getDailyRoot(
  symbol,
  { requireCurrentDayCandle = false } = {}
) {
  let [dailyCandles, marketDataResult] = await Promise.all([
    getCandles(symbol, 'D'),
    getMarketDataSafe(symbol)
  ]);

  dailyCandles = await ensureFreshDailyCandles(symbol, dailyCandles, {
    requireCurrentDayCandle,
    bypassCooldown: requireCurrentDayCandle,
    maxAttempts: 2
  });

  if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
    if (ROOT_DEBUG_SYMBOLS.has(symbol)) {
      console.log('[root-debug] insufficient daily candles', {
        symbol,
        candleCount: Array.isArray(dailyCandles)
          ? dailyCandles.length
          : 0
      });
    }

    return null;
  }

  const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
  const dailyCandleTime =
    Number(latestDailyCandle?.open_time || 0) || null;

  const fallbackPrice = Number(
    latestDailyCandle?.close || latestDailyCandle?.open || 0
  );

  const root = detectDailyRootSignal(dailyCandles, {
    symbol,
    lastPrice:
      Number(marketDataResult?.lastPrice || 0) || fallbackPrice
  });

  if (ROOT_DEBUG_SYMBOLS.has(symbol)) {
    console.log('[root-debug] root scan result', {
      symbol,
      dailyCandleTime,
      rootMatched: Boolean(root),
      reason: root?.reason || null,
      marketDataAvailable: Boolean(marketDataResult?.lastPrice)
    });
  }

  return {
    root: root
      ? {
          ...root,
          symbol,
          dailyCandleTime
        }
      : null,
    dailyCandleTime,
    dailyCandles,
    marketData: marketDataResult
  };
}

async function getPersistedRootsForCurrentDailyCandles(symbolList) {
  if (!Array.isArray(symbolList) || symbolList.length === 0) {
    return new Map();
  }

  try {
    const result = await query(
      `
      SELECT s.symbol,
             s.daily_candle_time,
             s.reason
      FROM signals s
      JOIN (
        SELECT symbol,
               MAX(open_time) AS daily_candle_time
        FROM klines
        WHERE timeframe = 'D'
          AND symbol = ANY($1::text[])
        GROUP BY symbol
      ) latest
        ON latest.symbol = s.symbol
       AND latest.daily_candle_time = s.daily_candle_time
      WHERE s.timeframe = 'D'
      `,
      [symbolList]
    );

    return new Map(
      result.rows.map((row) => [
        row.symbol,
        {
          symbol: row.symbol,
          dailyCandleTime: Number(row.daily_candle_time) || null,
          reason: row.reason || 'Previously recorded 1D root'
        }
      ])
    );
  } catch (error) {
    console.warn(
      '[strategyEngine] Could not restore current-day roots:',
      error.message
    );

    return new Map();
  }
}

function formatTrailingStopSummary() {
  const maEnabled =
    typeof config.TRAILING_STOP_MA_ENABLED === 'boolean'
      ? config.TRAILING_STOP_MA_ENABLED
      : String(config.TRAILING_STOP_MA_ENABLED ?? 'true')
          .trim()
          .toLowerCase() !== 'false';
  const maPeriod = Math.max(1, Number(config.TRAILING_STOP_MA_PERIOD || 14));
  const maType =
    String(config.TRAILING_STOP_MA_TYPE || 'SMA').trim().toUpperCase() || 'SMA';

  if (
    TRAILING_STOP_TF === 'D' &&
    maEnabled &&
    maPeriod === 14 &&
    maType === 'SMA'
  ) {
    return 'higher_lows or close below 14MA';
  }

  const maClause = maEnabled ? ` or close below ${maPeriod}${maType}` : '';
  return `higher_lows${maClause} (${TRAILING_STOP_TF})`;
}

function alertData(signal, marketData) {
  return {
    symbol: signal.symbol,
    time: new Date().toISOString(),
    decision: signal.decision,
    reason: signal.reason,
    customScore: signal.customScore,
    customScoreLabel: signal.customScoreLabel,
    tvScore: signal.tvScore,
    tvScorePercent: signal.tvScorePercent,
    tvScoreLabel: signal.tvScoreLabel,
    tvScoreAvailable: signal.tvScoreAvailable,
    mtfStatus: signal.mtfStatus,
    mtfValues: signal.mtfValues,
    latestFlippedBullishTimeframe:
      signal.latestFlippedBullishTimeframe ||
      signal.mtfLatestFlippedBullish ||
      null,
    mtfLatestFlippedBullish:
      signal.mtfLatestFlippedBullish ||
      signal.latestFlippedBullishTimeframe ||
      null,
    mtfLatestFlipCandleTime: signal.mtfLatestFlipCandleTime,
    mtfLatestFlipOpenPrice:
      Number(signal.mtfLatestFlipOpenPrice || 0) > 0
        ? Number(signal.mtfLatestFlipOpenPrice)
        : null,
    price: Number(signal.price || marketData.lastPrice || 0),
    volume24h: Number(marketData.volume24hUsd || 0),
    spreadPct: Number(marketData.spreadPct || 0),
    liquidity: signal.liquidity?.valid ? 'valid' : 'invalid',
    trailingStop: formatTrailingStopSummary(),
    takeProfit: `${Number(config.DEFAULT_TP_PERCENT || 3)}%`,
    action: signal.decision === 'accept' ? 'open' : 'monitor'
  };
}

function shouldEmitMtfAlignmentAlert(signal, rootDiscovered = false) {
  if (!signal?.symbol) {
    return false;
  }

  const aligned =
    signal.mtfAligned === true && signal.mtfStatus === 'bullish';

  if (!aligned) {
    return false;
  }

  if (rootDiscovered) {
    return true;
  }

  const hasFlipTf = Boolean(
    signal.latestFlippedBullishTimeframe || signal.mtfLatestFlippedBullish
  );
  const hasFlipTime = Number(signal.mtfLatestFlipCandleTime) > 0;
  const hasOptionalOpenPrice =
    signal.mtfLatestFlipOpenPrice === undefined ||
    signal.mtfLatestFlipOpenPrice === null ||
    Number(signal.mtfLatestFlipOpenPrice) > 0;

  return (
    signal.mtfAlignmentFlip === true &&
    hasFlipTf &&
    hasFlipTime &&
    hasOptionalOpenPrice
  );
}

async function maybeSendAlignmentAlert(
  signal,
  marketData,
  rootDiscovered = false
) {
  if (!isAlignmentConfirmationAlertEnabled()) {
    return false;
  }

  if (!shouldEmitMtfAlignmentAlert(signal, rootDiscovered)) {
    return false;
  }

  const key = persistentNotificationKey(ALIGNMENT_PREFIX, signal);

  if (await notificationWasSent(key)) {
    return false;
  }

  const result = await sendTelegramBlock(
    formatMtfAlignmentAlert(alertData(signal, marketData)),
    key
  );

  if (!result) {
    return false;
  }

  await markNotificationSent(
    key,
    signal.symbol,
    signal.dailyCandleTime,
    signal.reason
  );

  return true;
}

function buildMarketGateSnapshot(marketData) {
  return {
    volume24hUsd: Number(marketData?.volume24hUsd || 0),
    spreadPct: Number(marketData?.spreadPct ?? 0.02),
    topOfBookDepthUsd: Number(marketData?.topOfBookDepthUsd || 0)
  };
}

function queueTradeCandidate(
  signal,
  marketData,
  { isFreshTrigger = false } = {}
) {
  const key = dailySignalKey(signal);
  const market = buildMarketGateSnapshot(marketData);
  const eligibility = shouldOpenTrade(signal, market);

  if (!eligibility.open) {
    tradeCandidates.delete(key);
    return;
  }

  const triggerCandleTime = Number(signal.mtfLatestFlipCandleTime || 0);
  const previous = tradeCandidates.get(key);
  const preserveFreshTrigger =
    isFreshTrigger === true ||
    (previous?.isFreshTrigger === true &&
