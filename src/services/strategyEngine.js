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
  closeLeastProfitableTrade
} = require('./openTradeTracker');

const { REQUIRED_MTF_TFS } = require('./mtfAlignment');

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

const MTF_TIMEFRAMES =
  Array.isArray(REQUIRED_MTF_TFS) && REQUIRED_MTF_TFS.length > 0
    ? [...REQUIRED_MTF_TFS]
    : ['5', '15', '60', '240'];
const TIMEFRAMES = [...new Set([...MTF_TIMEFRAMES, 'D'])];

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
  D: 24 * 60 * 60 * 1000
};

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
  Number(config.DAILY_OPEN_SETTLE_BUFFER_MS ?? 2000)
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
  Number(config.TV_SUMMARY_WAIT_MS ?? 30000)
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
let cleanupRunning = false;
let tradeSyncRunning = false;
let tradeFlushRunning = false;
let tradeFlushPending = false;
let lastCleanupAt = 0;
let lastDailyOpenBoundaryAt = 0;
let lastScheduledBoundarySlotMs = 0;
let lastScheduledPreBoundaryCloseSlotMs = 0;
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
const sessionTradeOpenCountByKey = new Map();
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

function getCurrentDailyOpenTime(nowMs = Date.now()) {
  return Math.floor(nowMs / BYBIT_TF_MS.D) * BYBIT_TF_MS.D;
}

function normalizeTrailingTimeframe(tf = 'D', fallback = 'D') {
  const raw = String(tf || '').trim().toUpperCase();
  const aliases = {
    '5': '5',
    '5M': '5',
    '15': '15',
    '15M': '15',
    '60': '60',
    '1H': '60',
    '240': '240',
    '4H': '240',
    D: 'D',
    '1D': 'D',
    '24H': 'D'
  };

  if (aliases[raw]) {
    return aliases[raw];
  }

  const fbRaw = String(fallback || 'D').trim().toUpperCase();
  return aliases[fbRaw] || 'D';
}

function getTrailingTimeframes() {
  const trailingTf = normalizeTrailingTimeframe(
    config.TRAILING_STOP_TF || 'D',
    'D'
  );
  const maTf = normalizeTrailingTimeframe(
    config.TRAILING_MA_TF || trailingTf,
    trailingTf
  );
  return { trailingTf, maTf };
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
  { timeoutMs = TV_PREWARM_WAIT_MS } = {}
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

  let timer = null;
  try {
    const batchPromise = Promise.resolve()
      .then(() => getTradingViewRatingsBatch(uniqueSymbols))
      .then((res) => (res instanceof Map ? res : new Map()))
      .catch((error) => {
        console.warn(
          '[strategyEngine] TradingView batch prewarm skipped:',
          error.message
        );
        return new Map();
      });

    if (!(timeoutMs > 0)) {
      return await batchPromise;
    }

    const timeoutSymbol = Symbol('tv-prewarm-timeout');
    const timeoutPromise = new Promise((resolve) => {
      timer = setTimeout(() => resolve(timeoutSymbol), timeoutMs);
      timer.unref?.();
    });

    const outcome = await Promise.race([batchPromise, timeoutPromise]);
    if (outcome !== timeoutSymbol) {
      return outcome;
    }

    // Preserve every rating already fetched into cache instead of dropping them all
    const partial =
      typeof getCachedTradingViewRatings === 'function'
        ? getCachedTradingViewRatings(uniqueSymbols)
        : new Map();
    console.warn(
      `[strategyEngine] TradingView batch prewarm hit ${timeoutMs}ms budget ` +
        `(using ${partial.size}/${uniqueSymbols.length} cached rating(s) for summary).`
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

    return root;
  });
}

function dailySignalKey(signal) {
  return `${signal.symbol}:${Number(signal.dailyCandleTime || 0)}`;
}

function getMaxTradeOpensPerRootSession() {
  const raw = config.MAX_CONSECUTIVE_ROOT_SIGNALS_1D;
  if (raw === undefined || raw === null || raw === '') {
    return 2;
  }

  const configured = Number(raw);
  if (!Number.isFinite(configured)) {
    return 2;
  }

  return Math.max(0, Math.trunc(configured));
}

function getRecommendationEventKey(signal) {
  const base = `${RECOMMENDATION_PREFIX}:${dailySignalKey(signal)}`;
  const flipTf =
    signal?.latestFlippedBullishTimeframe ||
    signal?.mtfLatestFlippedBullish ||
    null;
  const flipTime = Number(signal?.mtfLatestFlipCandleTime || 0);

  if (flipTf && Number.isFinite(flipTime) && flipTime > 0) {
    return `${base}:${flipTf}:${flipTime}`;
  }

  return `${base}:initial:0`;
}

async function loadSessionTradeOpenCount(symbol, dailyCandleTime) {
  const cleanSymbol = String(symbol || '').trim();
  const dayTime = Number(dailyCandleTime || 0);
  const sessionKey = `${cleanSymbol}:${dayTime}`;

  if (!cleanSymbol || !Number.isFinite(dayTime) || dayTime <= 0) {
    return 0;
  }

  if (sessionTradeOpenCountByKey.has(sessionKey)) {
    return sessionTradeOpenCountByKey.get(sessionKey);
  }

  const exactLegacyKey = `${RECOMMENDATION_PREFIX}:${sessionKey}`;
  const eventKeyPrefix = `${exactLegacyKey}:%`;

  try {
    const result = await query(
      `
      SELECT COUNT(*)::int AS count
      FROM scan_runs
      WHERE symbol = $1
        AND timeframe = 'D'
        AND daily_candle_time = $2
        AND (run_key = $3 OR run_key LIKE $4)
      `,
      [cleanSymbol, dayTime, exactLegacyKey, eventKeyPrefix]
    );
    const count = Math.max(0, Number(result?.rows?.[0]?.count || 0));
    sessionTradeOpenCountByKey.set(sessionKey, count);
    return count;
  } catch (error) {
    console.warn(
      `[strategyEngine] Could not load session trade-open count for ${sessionKey}: ${error.message}`
    );
    return sessionTradeOpenCountByKey.get(sessionKey) || 0;
  }
}

function incrementSessionTradeOpenCount(symbol, dailyCandleTime) {
  const cleanSymbol = String(symbol || '').trim();
  const dayTime = Number(dailyCandleTime || 0);
  const sessionKey = `${cleanSymbol}:${dayTime}`;
  if (!cleanSymbol || !Number.isFinite(dayTime) || dayTime <= 0) {
    return 0;
  }

  const next = (sessionTradeOpenCountByKey.get(sessionKey) || 0) + 1;
  sessionTradeOpenCountByKey.set(sessionKey, next);
  return next;
}

function clearOldSessionTradeCounts(symbol, newDailyOpenTime) {
  const prefix = `${String(symbol || '').trim()}:`;
  const cutoff = Number(newDailyOpenTime || 0);

  for (const key of sessionTradeOpenCountByKey.keys()) {
    if (!key.startsWith(prefix)) continue;
    const dayTime = Number(key.slice(prefix.length));
    if (Number.isFinite(dayTime) && dayTime < cutoff) {
      sessionTradeOpenCountByKey.delete(key);
    }
  }
}

function persistentNotificationKey(type, signal) {
  if (type === ALIGNMENT_PREFIX) {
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

  if (type === RECOMMENDATION_PREFIX) {
    return getRecommendationEventKey(signal);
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
    trailingStop: 'higher_lows or close below 14MA',
    takeProfit: `${Number(config.DEFAULT_TP_PERCENT || 3)}%`,
    action: signal.decision === 'accept' ? 'open' : 'monitor'
  };
}

function isAlignmentConfirmationAlertEnabled() {
  if (typeof config.ALIGNMENT_CONFIRMATION_ALERT === 'boolean') {
    return config.ALIGNMENT_CONFIRMATION_ALERT;
  }

  const raw = String(config.ALIGNMENT_CONFIRMATION_ALERT ?? 'true')
    .trim()
    .toLowerCase();

  return raw !== 'false' && raw !== '0' && raw !== 'off' && raw !== 'no';
}

function shouldEmitMtfAlignmentAlert(signal, rootDiscovered = false) {
  if (!isAlignmentConfirmationAlertEnabled()) {
    return false;
  }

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

function queueTradeCandidate(signal, marketData) {
  const key = dailySignalKey(signal);
  const market = buildMarketGateSnapshot(marketData);
  const eligibility = shouldOpenTrade(signal, market);

  if (!eligibility.open) {
    tradeCandidates.delete(key);
    return;
  }

  tradeCandidates.set(key, {
    signal,
    marketData,
    market
  });

  if (tradeQueueTimer) {
    return;
  }

  if (TRADE_RANKING_WINDOW_MS <= 0) {
    void flushTradeCandidateQueue();
    return;
  }

  tradeQueueTimer = setTimeout(() => {
    tradeQueueTimer = null;
    void flushTradeCandidateQueue();
  }, TRADE_RANKING_WINDOW_MS);
}

async function flushTradeCandidateQueue() {
  if (tradeFlushRunning) {
    tradeFlushPending = true;
    return;
  }

  tradeFlushRunning = true;

  try {
    do {
      tradeFlushPending = false;

      if (!shouldQueueTrades()) {
        tradeCandidates.clear();
        continue;
      }

      const ranked = rankTradeCandidates([...tradeCandidates.values()]);
      tradeCandidates.clear();

      if (ranked.length === 0) {
        continue;
      }

      const maxOpenTrades = Number(config.MAX_OPEN_TRADES || 3);
      const openTrades = await listOpenTrades();
      const openSymbols = new Set(
        (Array.isArray(openTrades) ? openTrades : []).map((trade) => trade.symbol)
      );
      const availableSlots = Math.max(
        0,
        maxOpenTrades - openSymbols.size
      );

      if (availableSlots <= 0) {
        continue;
      }

      const maxTradeOpensPerRootSession = getMaxTradeOpensPerRootSession();

      const keyed = ranked.map((candidate) => ({
        ...candidate,
        key: persistentNotificationKey(
          RECOMMENDATION_PREFIX,
          candidate.signal
        )
      }));

      const [sentFlags, sessionCounts] = await Promise.all([
        Promise.all(keyed.map((item) => notificationWasSent(item.key))),
        Promise.all(
          keyed.map((item) =>
            loadSessionTradeOpenCount(
              item.signal.symbol,
              item.signal.dailyCandleTime
            )
          )
        )
      ]);

      const eligibleBatch = keyed
        .filter((item, idx) => {
          if (sentFlags[idx]) {
            return false;
          }

          if (openSymbols.has(item.signal.symbol)) {
            return false;
          }

          const currentSessionCount = sessionCounts[idx];
          if (
            maxTradeOpensPerRootSession > 0 &&
            currentSessionCount >= maxTradeOpensPerRootSession
          ) {
            return false;
          }

          const hasNewStrictFlip =
            item.signal.mtfAlignmentFlip === true &&
            Boolean(
              item.signal.latestFlippedBullishTimeframe ||
                item.signal.mtfLatestFlippedBullish
            ) &&
            Number(item.signal.mtfLatestFlipCandleTime) > 0;

          if (currentSessionCount > 0 && !hasNewStrictFlip) {
            return false;
          }

          return shouldOpenTrade(item.signal, item.market).open;
        })
        .slice(0, availableSlots);

      if (eligibleBatch.length === 0) {
        continue;
      }

      const tradeConcurrency = Number(
        config.TRADE_CONCURRENCY || DEFAULT_TRADE_CONCURRENCY
      );

      await mapWithConcurrency(
        eligibleBatch,
        tradeConcurrency,
        async ({ signal, market, key }) => {
          try {
            const currentSessionCount = await loadSessionTradeOpenCount(
              signal.symbol,
              signal.dailyCandleTime
            );
            if (
              maxTradeOpensPerRootSession > 0 &&
              currentSessionCount >= maxTradeOpensPerRootSession
            ) {
              return;
            }

            const plan = buildTradePlan(signal, market);
            const savedTrade = await ensureTradeFromSignal(
              signal,
              plan
            );

            if (!savedTrade) {
              return;
            }

            const filledPrice = Number(savedTrade?.entry_price || 0);
            const filledStopLoss = Number(savedTrade?.stop_loss || 0);
            const filledTakeProfit = Number(savedTrade?.take_profit || 0);
            const filledQty = Number(savedTrade?._qty || 0);
            const filledNotional = Number(savedTrade?._notionalSizeUsd || 0);

            const displayPlan = {
              ...plan,
              ...(filledPrice > 0 ? { price: filledPrice } : {}),
              ...(filledStopLoss > 0 ? { stopLoss: filledStopLoss } : {}),
              ...(filledTakeProfit > 0 ? { takeProfit: filledTakeProfit } : {}),
              ...(filledQty > 0 ? { qty: filledQty } : {}),
              ...(filledNotional > 0
                ? { notionalSizeUsd: Number(filledNotional.toFixed(2)) }
                : {}),
              ...(savedTrade?._network ? { network: savedTrade._network } : {}),
              ...(savedTrade?._orderId ? { orderId: savedTrade._orderId } : {})
            };

            await sendTelegramBlock(
              formatRecommendationTelegram({
                symbol: signal.symbol,
                action: 'open',
                tvScore: signal.tvScore,
                tvScoreAvailable: signal.tvScoreAvailable,
                tvScorePercent: signal.tvScorePercent,
                tvScoreLabel: signal.tvScoreLabel,
                customScore: signal.customScore,
                customScoreLabel: signal.customScoreLabel,
                mtfStatus: signal.mtfStatus,
                mtfValues: signal.mtfValues,
                liquidity: signal.liquidity?.valid
                  ? 'valid'
                  : 'invalid',
                reason: signal.reason,
                plan: displayPlan
              }),
              key
            );

            await markNotificationSent(
              key,
              signal.symbol,
              signal.dailyCandleTime,
              signal.reason
            );
            incrementSessionTradeOpenCount(
              signal.symbol,
              signal.dailyCandleTime
            );
          } catch (error) {
            console.error(
              `Trade candidate processing failed for ${signal.symbol}:`,
              error.message
            );
          }
        }
      );
    } while (tradeFlushPending);
  } finally {
    tradeFlushRunning = false;
  }
}

function queueLiveRootSummary(root) {
  if (!root?.symbol || isBoundaryScanEnabled()) {
    return;
  }

  const summaryItem = {
    symbol: root.symbol,
    dailyCandleTime: root.dailyCandleTime,
    reason: root.reason,
    root,
    currentCriteriaMatched: true,
    newlyDiscovered: true
  };

  const summaryKey = rootSummaryKey(summaryItem);

  if (pendingLiveRoots.has(summaryKey)) {
    return;
  }

  pendingLiveRoots.set(summaryKey, {
    ...summaryItem,
    summaryKey
  });

  if (liveRootQueueTimer) {
    return;
  }

  liveRootQueueTimer = setTimeout(() => {
    liveRootQueueTimer = null;
    void flushLiveRootSummaryQueue();
  }, LIVE_ROOT_BATCH_WINDOW_MS);
}

async function flushLiveRootSummaryQueue() {
  if (batchScanRunning || isBoundaryScanEnabled()) {
    pendingLiveRoots.clear();
    return;
  }

  const candidates = [...pendingLiveRoots.values()];
  pendingLiveRoots.clear();

  if (candidates.length === 0) {
    return;
  }

  const unseenFlags = await Promise.all(
    candidates.map((item) => notificationWasSent(item.summaryKey))
  );

  const unseenRoots = candidates.filter((_, idx) => !unseenFlags[idx]);

  if (unseenRoots.length === 0) {
    return;
  }

  const tvRatingsBySymbol = await prewarmTradingViewRatings(unseenRoots, {
    timeoutMs: TV_SUMMARY_WAIT_MS
  });
  const enrichedRoots = attachTvRatingsToRoots(unseenRoots, tvRatingsBySymbol);

  const chunks = formatSummaryTelegramChunks(enrichedRoots);
  const batchKey = `live-root:${Date.now()}:${unseenRoots
    .map((root) => root.symbol)
    .join(',')}`;

  const allChunksSent = await sendSummaryChunksSequential(
    chunks,
    batchKey
  );

  if (!allChunksSent) {
    return;
  }

  await Promise.all(
    unseenRoots.map((root) =>
      markNotificationSent(
        root.summaryKey,
        root.symbol,
        root.dailyCandleTime,
        root.reason
      )
    )
  );
}

async function evaluateSymbol(
  symbol,
  {
    sendAlerts = true,
    discoveredRoot = null,
    prewarmedTvRating = null,
    skipFreshBucketGraceMs = 0,
    mtfMaxAttempts = 1
  } = {}
) {
  if (evaluatingSymbols.has(symbol)) {
    if (sendAlerts && startupReady) {
      if (discoveredRoot) {
        pendingDiscoveredRootBySymbol.set(
          symbol,
          mergeDiscoveredRoots(
            pendingDiscoveredRootBySymbol.get(symbol),
            discoveredRoot
          )
        );
      }

      const prevOpts = recheckOptionsBySymbol.get(symbol);
      recheckOptionsBySymbol.set(symbol, {
        skipFreshBucketGraceMs:
          prevOpts !== undefined
            ? Math.min(prevOpts.skipFreshBucketGraceMs, skipFreshBucketGraceMs)
            : skipFreshBucketGraceMs,
        mtfMaxAttempts: Math.max(prevOpts?.mtfMaxAttempts || 1, mtfMaxAttempts)
      });

      recheckAfterEvalSymbols.add(symbol);
    }

    return null;
  }

  evaluatingSymbols.add(symbol);

  try {
    let [dailyCandles, marketData] = await Promise.all([
      getCandles(symbol, 'D'),
      getMarketDataSafe(symbol)
    ]);

    dailyCandles = await ensureFreshDailyCandles(symbol, dailyCandles, {
      requireCurrentDayCandle: true
    });

    if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
      return null;
    }

    const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
    const dailyCandleTime =
      Number(latestDailyCandle?.open_time || 0) || null;

    const fallbackPrice = Number(
      latestDailyCandle?.close || latestDailyCandle?.open || 0
    );

    const detectedRoot = detectDailyRootSignal(dailyCandles, {
      symbol,
      lastPrice: Number(marketData?.lastPrice || 0) || fallbackPrice
    });

    let activeRoot = activeRoots.get(symbol);

    if (
      activeRoot &&
      activeRoot.dailyCandleTime !== dailyCandleTime
    ) {
      activeRoots.delete(symbol);
      activeRoot = null;
    }

    let rootDiscovered = false;
    let candidateRoot = null;

    if (detectedRoot) {
      const normalizedRoot = {
        ...detectedRoot,
        symbol,
        dailyCandleTime
      };

      candidateRoot = {
        dailyCandleTime,
        root: normalizedRoot
      };

      activeRoots.set(symbol, candidateRoot);

      rootDiscovered = discoveredRoot
        ? discoveredRoot.newlyDiscovered === true
        : !activeRoot;
    } else if (
      discoveredRoot &&
      Number(discoveredRoot.dailyCandleTime || 0) ===
        Number(dailyCandleTime || 0)
    ) {
      candidateRoot = {
        dailyCandleTime,
        root: discoveredRoot.root || {
          symbol,
          dailyCandleTime,
          reason: discoveredRoot.reason
        }
      };

      activeRoots.set(symbol, candidateRoot);

      rootDiscovered = discoveredRoot.newlyDiscovered === true;
    } else if (activeRoot) {
      candidateRoot = activeRoot;
    }

    if (!candidateRoot) {
      return null;
    }

    const mtfCandles = await ensureFreshMtfCandles(
      symbol,
      await getMtfCandlesParallel(symbol),
      { skipFreshBucketGraceMs, maxAttempts: mtfMaxAttempts }
    );

    const evalMarketData = await getMarketDataSafe(symbol, {
      maxAgeMs: MARKET_DATA_CACHE_TTL_MS
    });
    const effectiveMarketData =
      evalMarketData && Number(evalMarketData.lastPrice || 0) > 0
        ? evalMarketData
        : marketData;

    let signal = null;

    try {
      const sessionTradeOpenCount = await loadSessionTradeOpenCount(
        symbol,
        candidateRoot.dailyCandleTime
      );

      signal = await evaluateSignal(
        symbol,
        {
          ...mtfCandles,
          D: dailyCandles
        },
        effectiveMarketData,
        {
          monitorActiveRoot: true,
          activeRootDailyCandleTime: candidateRoot.dailyCandleTime,
          activeRootReason: candidateRoot.root.reason,
          sessionTradeOpenCount,
          tfArrivalSeq: {
            ...(lastKlineOpenSeqBySymbol.get(symbol) || {})
          }
        }
      );
    } catch (error) {
      console.error(
        `Signal evaluation failed for ${symbol}:`,
        error.message
      );

      return null;
    }

    if (!signal) {
      return null;
    }

    if (
      signal.tvScoreAvailable !== true &&
      prewarmedTvRating?.available === true &&
      Number.isFinite(Number(prewarmedTvRating.score))
    ) {
      signal = {
        ...signal,
        tvScore: Number(prewarmedTvRating.score),
        tvScorePercent: Number.isFinite(Number(prewarmedTvRating.percent))
          ? Number(prewarmedTvRating.percent)
          : null,
        tvScoreLabel: prewarmedTvRating.label || 'unrated',
        tvScoreAvailable: true
      };
    }

    await recordSignal(signal);

    if (sendAlerts) {
      if (
        startupReady &&
        !batchScanRunning &&
        detectedRoot &&
        !isBoundaryScanEnabled()
      ) {
        queueLiveRootSummary(candidateRoot.root);
      }

      let tradeMarketData = effectiveMarketData;

      if (shouldQueueTrades()) {
        if (
          signal.sessionTradeCapReached !== true &&
          (signal.decision === 'accept' || signal.mtfAligned === true)
        ) {
          const freshTradeMarket = await getMarketDataSafe(symbol, {
            maxAgeMs: LIVE_TRADE_MARKET_FRESHNESS_MS
          });

          if (
            freshTradeMarket &&
            Number(freshTradeMarket.lastPrice || 0) > 0
          ) {
            tradeMarketData = freshTradeMarket;
          }
        }

        queueTradeCandidate(signal, tradeMarketData);
      }

      await maybeSendAlignmentAlert(
        signal,
        tradeMarketData,
        rootDiscovered
      );
    }

    return {
      root: candidateRoot.root,
      signal,
      marketData: effectiveMarketData
    };
  } finally {
    evaluatingSymbols.delete(symbol);

    if (recheckAfterEvalSymbols.has(symbol)) {
      recheckAfterEvalSymbols.delete(symbol);
      const pendingDiscoveredRoot =
        pendingDiscoveredRootBySymbol.get(symbol) || null;
      pendingDiscoveredRootBySymbol.delete(symbol);
      const recheckOpts = recheckOptionsBySymbol.get(symbol) || {};
      recheckOptionsBySymbol.delete(symbol);

      scheduleSymbolEvaluation(symbol, {
        immediate: true,
        delayOverrideMs: 0,
        discoveredRoot: pendingDiscoveredRoot,
        skipFreshBucketGraceMs: recheckOpts.skipFreshBucketGraceMs ?? 0,
        mtfMaxAttempts: recheckOpts.mtfMaxAttempts ?? 1
      });
    }
  }
}

function normalizeWsCandlesWithMeta(msg) {
  const rawList = Array.isArray(msg?.data)
    ? msg.data
    : msg?.data
      ? [msg.data]
      : [];

  return rawList
    .filter(Boolean)
    .map((candle) => ({
      candle: {
        open_time: Number(
          candle.start || candle.t || candle.open_time || 0
        ),
        open: Number(candle.open || candle.o || 0),
        high: Number(candle.high || candle.h || 0),
        low: Number(candle.low || candle.l || 0),
        close: Number(candle.close || candle.c || 0),
        volume: Number(candle.volume || candle.v || 0)
      },
      confirmed:
        candle.confirm === true ||
        String(candle.confirm || '').toLowerCase() === 'true'
    }))
    .filter(
      ({ candle }) => Number.isFinite(candle.open_time) && candle.open_time > 0
    )
    .sort((a, b) => a.candle.open_time - b.candle.open_time);
}

function normalizeWsCandles(msg) {
  return normalizeWsCandlesWithMeta(msg).map((entry) => entry.candle);
}

function normalizeWsCandle(msg) {
  const candles = normalizeWsCandles(msg);
  return candles.length > 0 ? candles[candles.length - 1] : null;
}

function parseKlineTopic(topic) {
  const parts = String(topic || '').split('.');

  if (parts.length < 3 || parts[0] !== 'kline') {
    return null;
  }

  return {
    timeframe: parts[1],
    symbol: parts.slice(2).join('.')
  };
}

async function handleKline(msg) {
  const details = parseKlineTopic(msg?.topic);

  if (!details || !TIMEFRAMES.includes(details.timeframe)) {
    return;
  }

  const parsedEntries = normalizeWsCandlesWithMeta(msg);

  if (parsedEntries.length === 0) {
    return;
  }

  const candles = parsedEntries.map((entry) => entry.candle);
  const hasConfirmedCandle = parsedEntries.some((entry) => entry.confirmed);

  const bufferKey = `${details.symbol}:${details.timeframe}`;
  const isDailyTf = details.timeframe === 'D';
  const isActiveRoot = activeRoots.has(details.symbol);
  const previousSeenEntry = lastSeenCandleByKey.get(bufferKey) || null;
  let hasNewCandleOpen = false;
  let latestOpenTime = 0;

  mtfRefreshCooldownByKey.delete(bufferKey);

  if (isDailyTf) {
    dailyRefreshCooldownBySymbol.delete(details.symbol);
  }

  for (const entry of parsedEntries) {
    const { candle, confirmed } = entry;

    if (candle.open_time > latestOpenTime) {
      latestOpenTime = candle.open_time;
    }

    const previousOpenTime = lastKlineOpenTimeByKey.get(bufferKey) || 0;
    if (candle.open_time > previousOpenTime) {
      hasNewCandleOpen = true;
      lastKlineOpenTimeByKey.set(bufferKey, candle.open_time);
      const seqMap = lastKlineOpenSeqBySymbol.get(details.symbol) || {};
      seqMap[details.timeframe] = ++klineArrivalSeq;
      lastKlineOpenSeqBySymbol.set(details.symbol, seqMap);
    }

    const prevSeen = lastSeenCandleByKey.get(bufferKey);
    if (!prevSeen || candle.open_time >= prevSeen.candle.open_time) {
      lastSeenCandleByKey.set(bufferKey, {
        candle,
        confirmed:
          prevSeen && prevSeen.candle.open_time === candle.open_time
            ? prevSeen.confirmed || confirmed
            : confirmed
      });
    }

    if (seedingHistory) {
      const previous = bufferedKlines.get(bufferKey);

      if (
        !previous ||
        candle.open_time >= previous.candle.open_time
      ) {
        bufferedKlines.set(bufferKey, {
          symbol: details.symbol,
          timeframe: details.timeframe,
          candle
        });
      }
    }
  }

  if (isDailyTf && hasNewCandleOpen) {
    clearOldSessionTradeCounts(details.symbol, latestOpenTime);
    const existingActive = activeRoots.get(details.symbol);
    if (
      existingActive &&
      Number(existingActive.dailyCandleTime || 0) < latestOpenTime
    ) {
      activeRoots.delete(details.symbol);
    }
  }

  if (seedingHistory) {
    return;
  }

  const nowMs = Date.now();
  const isNewDailyOpen = isDailyTf && hasNewCandleOpen;
  const lastDailyWriteAt = lastDailyDbWriteAtBySymbol.get(details.symbol) || 0;
  const shouldWriteDailyIntrabar =
    isDailyTf && nowMs - lastDailyWriteAt >= DAILY_DB_WRITE_INTERVAL_MS;
  const shouldPersistKline =
    hasNewCandleOpen ||
    hasConfirmedCandle ||
    candles.length > 1 ||
    shouldWriteDailyIntrabar;

  if (!shouldPersistKline) {
    if (isActiveRoot) {
      marketDataCache.delete(details.symbol);
    }

    const syncIntraday =
      config.SYNC_TRADES_ON_INTRADAY_KLINE === true ||
      String(config.SYNC_TRADES_ON_INTRADAY_KLINE || '')
        .toLowerCase() === 'true';

    if (syncIntraday) {
      void syncOpenTradesFromMarket();
    }

    return;
  }

  try {
    let candlesToSave = candles;

    if (
      !isDailyTf &&
      isActiveRoot &&
      hasNewCandleOpen &&
      previousSeenEntry &&
      !previousSeenEntry.confirmed &&
      previousSeenEntry.candle.open_time < candles[0].open_time
    ) {
      candlesToSave = [previousSeenEntry.candle, ...candles];
    }

    if (candlesToSave.length === 1) {
      await saveKline(details.symbol, details.timeframe, candlesToSave[0]);
    } else {
      await saveKlines(details.symbol, details.timeframe, candlesToSave);
    }

    if (isDailyTf) {
      lastDailyDbWriteAtBySymbol.set(details.symbol, nowMs);
    }

    if (hasNewCandleOpen || isDailyTf || isActiveRoot) {
      marketDataCache.delete(details.symbol);
    }

    if (isNewDailyOpen) {
      const inDailyOpenHandoff =
        isDailyOpenScanEnabled() &&
        nowMs - getCurrentDailyOpenTime(nowMs) < DAILY_OPEN_HANDOFF_MS;

      if (!inDailyOpenHandoff) {
        scheduleSymbolEvaluation(details.symbol, {
          immediate: true,
          delayOverrideMs: 0
        });
      }
    } else if (!isDailyTf) {
      if (hasNewCandleOpen && isActiveRoot) {
        scheduleSymbolEvaluation(details.symbol, {
          immediate: true,
          delayOverrideMs: 0,
          skipFreshBucketGraceMs: LIVE_MTF_FRESH_GRACE_MS
        });
      }
    } else if (!isBoundaryScanEnabled()) {
      scheduleSymbolEvaluation(details.symbol, {
        immediate: false,
        delayOverrideMs: NON_ROOT_MARKET_DEBOUNCE_MS
      });
    }

    const { trailingTf, maTf } = getTrailingTimeframes();
    const isTrailingOrMaTfEvent =
      (hasNewCandleOpen || hasConfirmedCandle) &&
      (details.timeframe === trailingTf || details.timeframe === maTf);
    const syncIntraday =
      config.SYNC_TRADES_ON_INTRADAY_KLINE === true ||
      String(config.SYNC_TRADES_ON_INTRADAY_KLINE || '')
        .toLowerCase() === 'true';

    if (isDailyTf || isTrailingOrMaTfEvent || syncIntraday) {
      void syncOpenTradesFromMarket();
    }
  } catch (error) {
    console.error(
      `Failed to store WS candle for ${details.symbol}:`,
      error
    );
  }
}

function scheduleSymbolEvaluation(
  symbol,
  {
    immediate = false,
    delayOverrideMs = null,
    discoveredRoot = null,
    skipFreshBucketGraceMs = 0,
    mtfMaxAttempts = 1
  } = {}
) {
  if (!symbol) {
    return;
  }

  const delayMs =
    delayOverrideMs !== null
      ? Math.max(0, Number(delayOverrideMs) || 0)
      : immediate
        ? IMMEDIATE_EVALUATION_DEBOUNCE_MS
        : EVALUATION_DEBOUNCE_MS;

  const existing = pendingEvaluations.get(symbol);
  const mergedDiscoveredRoot = mergeDiscoveredRoots(
    existing?.discoveredRoot || null,
    discoveredRoot
  );

  if (existing) {
    existing.discoveredRoot = mergedDiscoveredRoot;
    existing.skipFreshBucketGraceMs = Math.min(
      existing.skipFreshBucketGraceMs ?? skipFreshBucketGraceMs,
      skipFreshBucketGraceMs
    );
    existing.mtfMaxAttempts = Math.max(
      existing.mtfMaxAttempts || 1,
      mtfMaxAttempts
    );

    const shouldPreempt =
      (immediate && !existing.immediate) ||
      (delayMs === 0 && (existing.delayMs ?? delayMs) > 0);

    if (!shouldPreempt) {
      return;
    }

    clearTimeout(existing.timer);
    pendingEvaluations.delete(symbol);
  }

  const timer = setTimeout(() => {
    const entry = pendingEvaluations.get(symbol);
    pendingEvaluations.delete(symbol);
    void processSymbol(symbol, entry?.discoveredRoot || null, {
      skipFreshBucketGraceMs: entry?.skipFreshBucketGraceMs ?? 0,
      mtfMaxAttempts: entry?.mtfMaxAttempts ?? 1
    });
  }, delayMs);

  pendingEvaluations.set(symbol, {
    timer,
    immediate,
    delayMs,
    discoveredRoot: mergedDiscoveredRoot,
    skipFreshBucketGraceMs,
    mtfMaxAttempts
  });
}

async function processSymbol(symbol, discoveredRoot = null, options = {}) {
  if (!startupReady) {
    deferredSymbols.set(
      symbol,
      mergeDiscoveredRoots(
        deferredSymbols.get(symbol) || null,
        discoveredRoot
      )
    );
    return;
  }

  try {
    await evaluateSymbol(symbol, {
      ...(discoveredRoot ? { discoveredRoot } : {}),
      skipFreshBucketGraceMs: options.skipFreshBucketGraceMs ?? 0,
      mtfMaxAttempts: options.mtfMaxAttempts ?? 1
    });
  } catch (error) {
    console.error(
      `Signal evaluation failed for ${symbol}:`,
      error
    );
  }
}

function handleMarketUpdate(symbol) {
  if (!symbol) {
    return;
  }

  marketDataCache.delete(symbol);

  if (isBoundaryScanEnabled() || activeRoots.has(symbol)) {
    return;
  }

  scheduleSymbolEvaluation(symbol, {
    delayOverrideMs: NON_ROOT_MARKET_DEBOUNCE_MS
  });
}

function getWatchSymbolsAllowlist() {
  const raw = config.WATCH_SYMBOLS;
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string' && raw.trim()
      ? raw.split(',')
      : [];

  return new Set(
    list
      .map((s) => String(s || '').trim().toUpperCase())
      .filter(Boolean)
  );
}

function compileSymbolFilterRegex() {
  const fallback = '^[A-Z0-9]+USDT(\\.P)?$';
  const raw = String(config.SYMBOL_FILTER || fallback).trim();
  try {
    return new RegExp(raw || fallback);
  } catch (err) {
    console.warn(
      `[strategyEngine] Invalid SYMBOL_FILTER regex "${raw}" (${err.message}); using default.`
    );
    return new RegExp(fallback);
  }
}

async function discoverSymbols() {
  const instruments = await fetchAllSymbols();
  const watchAllowlist = getWatchSymbolsAllowlist();
  const symbolFilterRegex = compileSymbolFilterRegex();
  const rawMaxSymbols = Number(config.STARTUP_SCAN_MAX_SYMBOLS ?? 50000);
  const maxSymbols =
    Number.isFinite(rawMaxSymbols) && rawMaxSymbols > 0
      ? Math.trunc(rawMaxSymbols)
      : 50000;

  const normalized = [];

  for (const instrument of instruments) {
    const symbol = String(instrument?.symbol || '')
      .trim()
      .toUpperCase();

    if (!symbol) {
      continue;
    }

    if (!symbolFilterRegex.test(symbol)) {
      continue;
    }

    if (watchAllowlist.size > 0 && !watchAllowlist.has(symbol)) {
      continue;
    }

    if (normalized.length >= maxSymbols) {
      break;
    }

    symbols.add(symbol);

    normalized.push({
      symbol,
      base:
        instrument.base || symbol.replace(/USDT(\.P)?$/i, ''),
      quote: instrument.quote || 'USDT'
    });
  }

  if (watchAllowlist.size > 0) {
    const missing = [...watchAllowlist].filter((s) => !symbols.has(s));
    if (missing.length > 0) {
      console.warn(
        `[strategyEngine] WATCH_SYMBOLS not found in eligible instruments: ${missing.join(', ')}`
      );
    }
  }

  for (const debugSymbol of ROOT_DEBUG_SYMBOLS) {
    console.log('[root-debug] discovery', {
      symbol: debugSymbol,
      discovered: symbols.has(debugSymbol)
    });
  }

  if (symbols.size === 0) {
    throw new Error(
      'No eligible symbols returned by fetchAllSymbols().'
    );
  }

  const concurrency = Number(
    config.SCAN_CONCURRENCY || DEFAULT_SCAN_CONCURRENCY
  );

  await mapWithConcurrency(
    normalized,
    concurrency,
    async (item) => {
      await upsertSymbol(
        item.symbol,
        item.base,
        item.quote,
        'active'
      );
    }
  );

  console.log(
    `[strategyEngine] Loaded ${symbols.size} eligible symbols for scanning` +
      `${watchAllowlist.size > 0 ? ` (WATCH_SYMBOLS=${watchAllowlist.size})` : ''}` +
      `${normalized.length >= maxSymbols ? ` (capped at STARTUP_SCAN_MAX_SYMBOLS=${maxSymbols})` : ''}.`
  );

  return [...symbols];
}

async function seedHistoricalCandles(symbolList) {
  const requestedLimit = Number(config.SEED_KLINES_LIMIT || 120);
  const limit = Math.max(120, Math.min(200, requestedLimit));
  const concurrency = Math.max(
    1,
    Number(config.SEED_CONCURRENCY || DEFAULT_SEED_CONCURRENCY)
  );

  await mapWithConcurrency(symbolList, concurrency, async (symbol) => {
    await Promise.all(
      TIMEFRAMES.map(async (timeframe) => {
        try {
          const candles = await fetchKlinesWithRetry(
            symbol,
            timeframe,
            limit,
            3
          );

          if (Array.isArray(candles) && candles.length > 0) {
            await saveKlines(symbol, timeframe, candles);
          }
        } catch (error) {
          console.error(
            `History seed failed for ${symbol} ${timeframe}:`,
            error.message
          );
        }
      })
    );
  });
}

async function sendSummaryChunksSequential(chunks, batchKey) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return true;
  }

  for (let index = 0; index < chunks.length; index += 1) {
    const chunk = chunks[index];
    const dedupeKey = `${batchKey}:chunk:${index}`;
    let delivered = false;

    for (let attempt = 1; attempt <= 4; attempt += 1) {
      try {
        const sent = await sendTelegramBlock(chunk, dedupeKey);

        if (sent) {
          delivered = true;
          break;
        }
      } catch (error) {
        console.error(
          `[strategyEngine] Root summary chunk ${index + 1}/${chunks.length} failed (attempt ${attempt}/4):`,
          error.message
        );
      }

      if (attempt < 4) {
        await delay(600 * attempt);
      }
    }

    if (!delivered) {
      console.error(
        `[strategyEngine] Root summary chunk ${index + 1}/${chunks.length} was not delivered.`
      );
      return false;
    }

    if (index < chunks.length - 1) {
      await delay(SUMMARY_CHUNK_INTERVAL_MS);
    }
  }

  return true;
}

async function sendRootSummary(
  roots,
  scanType,
  { scanStartedAt = Date.now() } = {}
) {
  const summaryRoots = (roots || []).map((root) => ({
    ...root,
    summaryKey: rootSummaryKey(root)
  }));

  for (const debugSymbol of ROOT_DEBUG_SYMBOLS) {
    console.log('[root-debug] summary membership', {
      scanType,
      symbol: debugSymbol,
      included: summaryRoots.some(
        (root) => root.symbol === debugSymbol
      )
    });
  }

  if (scanType === 'startup') {
    if (summaryRoots.length === 0) {
      return [];
    }

    const chunks = formatSummaryTelegramChunks(summaryRoots);
    const batchKey = `${scanType}:${Date.now()}`;

    const allChunksSent = await sendSummaryChunksSequential(
      chunks,
      batchKey
    );

    if (!allChunksSent) {
      return [];
    }

    await Promise.all(
      summaryRoots.map((root) =>
        markNotificationSent(
          root.summaryKey,
          root.symbol,
          root.dailyCandleTime,
          root.reason
        )
      )
    );

    return summaryRoots;
  }

  const unseenFlags = await Promise.all(
    summaryRoots.map((root) => notificationWasSent(root.summaryKey))
  );

  const unseenRoots = summaryRoots.filter(
    (_, idx) => !unseenFlags[idx]
  );

  if (unseenRoots.length === 0) {
    if (scanType === 'boundary') {
      const bucketTs =
        Number.isFinite(Number(scanStartedAt)) && Number(scanStartedAt) > 0
          ? Number(scanStartedAt)
          : Date.now();
      const intervalBucket = Math.floor(
        bucketTs / getBoundaryScanIntervalMs()
      );

      await sendTelegramBlock(
        'No new signals at this time interval.',
        `no-new-root:${scanType}:${intervalBucket}`
      );
    }

    return [];
  }

  const chunks = formatSummaryTelegramChunks(unseenRoots);
  const batchKey = `${scanType}:${unseenRoots
    .map((root) => root.summaryKey)
    .join('|')}`;

  const allChunksSent = await sendSummaryChunksSequential(
    chunks,
    batchKey
  );

  if (!allChunksSent) {
    return [];
  }

  await Promise.all(
    unseenRoots.map((root) =>
      markNotificationSent(
        root.summaryKey,
        root.symbol,
        root.dailyCandleTime,
        root.reason
      )
    )
  );

  return unseenRoots;
}

function prioritizeSymbolsForRootScan(symbolList, persistedRoots) {
  const currentDailyOpen = getCurrentDailyOpenTime();
  const activeOrPersisted = [];
  const wsFreshDaily = [];
  const remaining = [];

  for (const symbol of symbolList) {
    if (activeRoots.has(symbol) || persistedRoots.has(symbol)) {
      activeOrPersisted.push(symbol);
    } else if (
      (lastKlineOpenTimeByKey.get(`${symbol}:D`) || 0) >=
      currentDailyOpen
    ) {
      wsFreshDaily.push(symbol);
    } else {
      remaining.push(symbol);
    }
  }

  return [...activeOrPersisted, ...wsFreshDaily, ...remaining];
}

async function collectCurrentRoots(
  symbolList,
  { requireCurrentDayCandle = false, onRootFound = null, onStaleDaily = null } = {}
) {
  let checked = 0;
  let macdFlipMatches = 0;
  let maMatches = 0;
  let errors = 0;

  const currentDailyOpenTime = getCurrentDailyOpenTime();
  const persistedRoots =
    await getPersistedRootsForCurrentDailyCandles(symbolList);

  const orderedSymbols = prioritizeSymbolsForRootScan(
    symbolList,
    persistedRoots
  );

  for (const debugSymbol of ROOT_DEBUG_SYMBOLS) {
    console.log('[root-debug] collect roots', {
      symbol: debugSymbol,
      includedInList: symbolList.includes(debugSymbol)
    });
  }

  const concurrency = Number(
    config.SCAN_CONCURRENCY || DEFAULT_SCAN_CONCURRENCY
  );

  const scanned = await mapWithConcurrency(
    orderedSymbols,
    concurrency,
    async (symbol) => {
      checked += 1;

      try {
        const result = await getDailyRoot(symbol, {
          requireCurrentDayCandle
        });

        if (!result) {
          if (typeof onStaleDaily === 'function' && requireCurrentDayCandle) {
            onStaleDaily(symbol);
          }

          if (ROOT_DEBUG_SYMBOLS.has(symbol)) {
            console.log('[root-debug] no root result', { symbol });
          }

          return null;
        }

        if (
          typeof onStaleDaily === 'function' &&
          requireCurrentDayCandle &&
          Number(result.dailyCandleTime || 0) < currentDailyOpenTime
        ) {
          onStaleDaily(symbol);
        }

        const activeRoot = activeRoots.get(symbol);

        if (
          activeRoot &&
          activeRoot.dailyCandleTime !== result.dailyCandleTime
        ) {
          activeRoots.delete(symbol);
        }

        const currentRoot = result.root;
        const persistedRoot = persistedRoots.get(symbol);

        const persistedMatchesDailyCandle =
          persistedRoot &&
          Number(persistedRoot.dailyCandleTime || 0) ===
            Number(result.dailyCandleTime || 0);

        const activeMatchesDailyCandle =
          activeRoot &&
          Number(activeRoot.dailyCandleTime || 0) ===
            Number(result.dailyCandleTime || 0);

        if (currentRoot) {
          if (currentRoot.positiveFlip) {
            macdFlipMatches += 1;
          }

          if (currentRoot.openAndPriceAboveMa7) {
            maMatches += 1;
          }

          activeRoots.set(symbol, {
            dailyCandleTime: result.dailyCandleTime,
            root: currentRoot
          });

          if (ROOT_DEBUG_SYMBOLS.has(symbol)) {
            console.log('[root-debug] included in collected roots', {
              symbol,
              reason: currentRoot.reason,
              positiveFlip: currentRoot.positiveFlip,
              openAndPriceAboveMa7: currentRoot.openAndPriceAboveMa7
            });
          }
        } else if (
          persistedMatchesDailyCandle &&
          !activeMatchesDailyCandle
        ) {
          activeRoots.set(symbol, {
            dailyCandleTime: result.dailyCandleTime,
            root: {
              symbol,
              dailyCandleTime: result.dailyCandleTime,
              reason: persistedRoot.reason
            }
          });
        }

        const rootToMonitor =
          currentRoot ||
          (activeMatchesDailyCandle && activeRoot.root) ||
          (persistedMatchesDailyCandle
            ? {
                symbol,
                dailyCandleTime: result.dailyCandleTime,
                reason: persistedRoot.reason
              }
            : null);

        if (!rootToMonitor) {
          return null;
        }

        const rootItem = {
          symbol,
          dailyCandleTime: result.dailyCandleTime,
          reason: rootToMonitor.reason,
          root: rootToMonitor,
          currentCriteriaMatched: Boolean(currentRoot),
          newlyDiscovered:
            Boolean(currentRoot) &&
            !activeMatchesDailyCandle &&
            !persistedMatchesDailyCandle
        };

        if (typeof onRootFound === 'function') {
          onRootFound(rootItem);
        }

        return rootItem;
      } catch (error) {
        errors += 1;

        console.error(
          `[strategyEngine] Root scan failed for ${symbol}:`,
          error.message
        );

        return null;
      }
    }
  );

  const roots = scanned.filter(Boolean);

  console.log(
    `[strategyEngine] Root scan checked=${checked}, ` +
      `validRoots=${roots.length}, ` +
      `MACD-flip=${macdFlipMatches}, ` +
      `above-7MA=${maMatches}, errors=${errors}.`
  );

  for (const debugSymbol of ROOT_DEBUG_SYMBOLS) {
    console.log('[root-debug] current summary membership', {
      symbol: debugSymbol,
      included: roots.some(
        (root) =>
          root.symbol === debugSymbol && root.currentCriteriaMatched
      )
    });
  }

  return roots;
}

function createStreamingRootDispatcher() {
  const concurrency = Math.max(
    1,
    Number(config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY)
  );
  const queue = [];
  const tasks = [];
  const prewarmBuffer = [];
  let prewarmTimer = null;
  let active = 0;

  function flushPrewarmBuffer() {
    if (prewarmTimer) {
      clearTimeout(prewarmTimer);
      prewarmTimer = null;
    }

    if (prewarmBuffer.length === 0) {
      return;
    }

    const batch = prewarmBuffer.splice(0, prewarmBuffer.length);
    prewarmTradingViewRatings(batch);
  }

  function schedulePrewarm(root) {
    if (typeof getTradingViewRatingsBatch !== 'function' || !root?.symbol) {
      return;
    }

    prewarmBuffer.push(root);

    if (prewarmTimer) {
      return;
    }

    prewarmTimer = setTimeout(flushPrewarmBuffer, 50);
    prewarmTimer.unref?.();
  }

  function pump() {
    while (active < concurrency && queue.length > 0) {
      const { root, resolve } = queue.shift();
      active += 1;

      evaluateSymbol(root.symbol, {
        discoveredRoot: root
      })
        .catch((error) => {
          console.error(
            `MTF evaluation failed for ${root.symbol}:`,
            error.message
          );
        })
        .finally(() => {
          active -= 1;
          resolve();
          pump();
        });
    }
  }

  return {
    enqueue(root) {
      schedulePrewarm(root);
      tasks.push(
        new Promise((resolve) => {
          queue.push({ root, resolve });
        })
      );
      pump();
    },
    waitAll() {
      flushPrewarmBuffer();
      return Promise.all(tasks);
    }
  };
}

async function dispatchRoots(
  roots,
  { skipPrewarm = false, tvRatingsBySymbol = null } = {}
) {
  if (!Array.isArray(roots) || roots.length === 0) {
    return;
  }

  const prewarmedMap =
    tvRatingsBySymbol instanceof Map
      ? tvRatingsBySymbol
      : skipPrewarm
        ? new Map()
        : await prewarmTradingViewRatings(roots);

  const concurrency = Number(
    config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY
  );

  await mapWithConcurrency(roots, concurrency, async (root) => {
    try {
      await evaluateSymbol(root.symbol, {
        discoveredRoot: root,
        prewarmedTvRating: prewarmedMap.get(root.symbol) || null
      });
    } catch (error) {
      console.error(
        `MTF evaluation failed for ${root.symbol}:`,
        error.message
      );
    }
  });
}

function currentCriteriaRoots(roots) {
  return (roots || []).filter((root) => root.currentCriteriaMatched);
}

async function filterUnseenSummaryRoots(summary) {
  if (!Array.isArray(summary) || summary.length === 0) {
    return [];
  }

  const keyed = summary.map((root) => ({
    ...root,
    summaryKey: rootSummaryKey(root)
  }));

  const sentFlags = await Promise.all(
    keyed.map((root) => notificationWasSent(root.summaryKey))
  );

  return keyed.filter((_, idx) => !sentFlags[idx]);
}

async function sendSummaryWithTvAndDispatch(
  roots,
  summary,
  scanType,
  { scanStartedAt } = {}
) {
  let tvRatingsBySymbol = new Map();

  const tvSummaryTargets =
    scanType === 'startup'
      ? summary
      : await filterUnseenSummaryRoots(summary);

  if (tvSummaryTargets.length > 0) {
    tvRatingsBySymbol = await prewarmTradingViewRatings(tvSummaryTargets, {
      timeoutMs: TV_SUMMARY_WAIT_MS
    });
    const targetSymbols = new Set(
      tvSummaryTargets.map((root) =>
        String(root?.symbol || '').trim().toUpperCase()
      )
    );
    const extraRoots = (roots || []).filter(
      (root) =>
        root?.symbol &&
        !targetSymbols.has(String(root.symbol).trim().toUpperCase())
    );
    if (extraRoots.length > 0) {
      void prewarmTradingViewRatings(extraRoots, {
        timeoutMs: TV_PREWARM_WAIT_MS
      });
    }
    await sendRootSummary(
      attachTvRatingsToRoots(summary, tvRatingsBySymbol),
      scanType,
      { scanStartedAt }
    );
  } else {
    [, tvRatingsBySymbol] = await Promise.all([
      sendRootSummary(summary, scanType, { scanStartedAt }),
      prewarmTradingViewRatings(roots)
    ]);
  }

  await dispatchRoots(roots, {
    skipPrewarm: true,
    tvRatingsBySymbol
  });
}

async function runInitialScan(symbolList) {
  return runExclusiveBatchScan(async () => {
    const scanStartedAt = Date.now();
    const roots = await collectCurrentRoots(symbolList, {
      requireCurrentDayCandle: true
    });

    const summary = currentCriteriaRoots(roots);

    for (const symbol of ROOT_DEBUG_SYMBOLS) {
      console.log('[root-debug] startup summary membership', {
        symbol,
        included: summary.some((root) => root.symbol === symbol)
      });
    }

    await sendSummaryWithTvAndDispatch(roots, summary, 'startup', {
      scanStartedAt
    });
  });
}

async function runDailyOpenBoundaryScan({ scheduledBoundaryMs = null } = {}) {
  if (dailyOpenScanRunning) {
    return;
  }

  dailyOpenScanRunning = true;

  try {
    await runExclusiveBatchScan(async () => {
      const scanStartedAt =
        Number.isFinite(Number(scheduledBoundaryMs)) &&
        Number(scheduledBoundaryMs) > 0
          ? Number(scheduledBoundaryMs)
          : Date.now();
      const scanDailyOpenTime = getCurrentDailyOpenTime(scanStartedAt);
      lastDailyOpenBoundaryAt = Date.now();

      marketDataCache.clear();
      pendingLiveRoots.clear();
      dailyRefreshCooldownBySymbol.clear();

      const staleDailySymbols = new Set();
      const roots = await collectCurrentRoots([...symbols], {
        requireCurrentDayCandle: true,
        onStaleDaily: (symbol) => staleDailySymbols.add(symbol)
      });

      const freshRoots = roots.filter(
        (root) => Number(root.dailyCandleTime || 0) >= scanDailyOpenTime
      );
      const summary = currentCriteriaRoots(freshRoots);

      for (const symbol of ROOT_DEBUG_SYMBOLS) {
        console.log('[root-debug] daily-open summary membership', {
          symbol,
          included: summary.some((root) => root.symbol === symbol)
        });
      }

      await sendSummaryWithTvAndDispatch(freshRoots, summary, 'daily-open', {
        scanStartedAt
      });

      console.log(
        `[strategyEngine] Daily-open scan completed in ${Date.now() - lastDailyOpenBoundaryAt}ms ` +
          `(freshRoots=${freshRoots.length}, staleDaily=${staleDailySymbols.size}).`
      );

      if (staleDailySymbols.size > 0) {
        console.warn(
          `[strategyEngine] Daily-open retry for ${staleDailySymbols.size} symbol(s) awaiting new 1D candle.`
        );
        await delay(DAILY_OPEN_RETRY_DELAY_MS);
        for (const sym of staleDailySymbols) {
          dailyRefreshCooldownBySymbol.delete(sym);
        }

        const stillStaleSymbols = new Set();
        const retryRoots = await collectCurrentRoots([...staleDailySymbols], {
          requireCurrentDayCandle: true,
          onStaleDaily: (symbol) => stillStaleSymbols.add(symbol)
        });

        const freshRetryRoots = retryRoots.filter(
          (root) => Number(root.dailyCandleTime || 0) >= scanDailyOpenTime
        );

        if (freshRetryRoots.length > 0) {
          const retrySummary = currentCriteriaRoots(freshRetryRoots);
          await sendSummaryWithTvAndDispatch(
            freshRetryRoots,
            retrySummary,
            'daily-open',
            { scanStartedAt }
          );
        }

        if (stillStaleSymbols.size > 0) {
          console.warn(
            `[strategyEngine] Daily-open retry finished with ${stillStaleSymbols.size} symbol(s) still awaiting new 1D candle.`
          );
        }
      }
    });
  } catch (error) {
    console.error('1D open boundary scan failed:', error);
  } finally {
    dailyOpenScanRunning = false;
  }
}

async function runBoundaryScan({ scheduledBoundaryMs = null } = {}) {
  if (boundaryScanRunning) {
    console.warn(
      '[strategyEngine] Boundary scan skipped because previous boundary scan is still running.'
    );
    return;
  }

  const slotMs =
    Number.isFinite(Number(scheduledBoundaryMs)) &&
    Number(scheduledBoundaryMs) > 0
      ? Number(scheduledBoundaryMs)
      : Date.now();

  if (
    isDailyOpenScanEnabled() &&
    (isTimestampOnDailyOpenSlot(slotMs) ||
      Date.now() - lastDailyOpenBoundaryAt < 45 * 1000)
  ) {
    return;
  }

  boundaryScanRunning = true;

  try {
    await runExclusiveBatchScan(async () => {
      const scanStartedAt = slotMs;
      const runStartWall = Date.now();
      marketDataCache.clear();
      pendingLiveRoots.clear();

      const roots = await collectCurrentRoots([...symbols], {
        requireCurrentDayCandle: true
      });

      const summary = currentCriteriaRoots(roots);

      for (const symbol of ROOT_DEBUG_SYMBOLS) {
        console.log('[root-debug] boundary summary membership', {
          symbol,
          included: summary.some((root) => root.symbol === symbol)
        });
      }

      await sendSummaryWithTvAndDispatch(roots, summary, 'boundary', {
        scanStartedAt
      });

      console.log(
        `[strategyEngine] Boundary scan (${new Date(scanStartedAt).toISOString()}) ` +
          `completed in ${Date.now() - runStartWall}ms (roots=${roots.length}).`
      );
    });
  } catch (error) {
    console.error('Boundary scan failed:', error);
  } finally {
    boundaryScanRunning = false;
  }
}

async function runMtf5mAlignmentScan({ scheduledSlotMs = null } = {}) {
  // Runs in parallel with boundary scans so no 5m MTF alignment alert is missed.
  // Still skips initial startup scan (!startupReady) and daily-open (00:00 UTC) scans.
  if (!startupReady || mtf5mScanRunning || dailyOpenScanRunning) {
    return;
  }

  const slotMs =
    Number.isFinite(Number(scheduledSlotMs)) &&
    Number(scheduledSlotMs) > 0
      ? Number(scheduledSlotMs)
      : Date.now();

  if (isTimestampOnDailyOpenSlot(slotMs)) {
    return;
  }

  const activeEntries = [...activeRoots.entries()];

  if (activeEntries.length === 0) {
    return;
  }

  mtf5mScanRunning = true;
  const runStartWall = Date.now();

  try {
    // Non-blocking warm-up so TradingView requests deduplicate in-flight
    // without stalling fast MTF alignment checks. Skip while a boundary scan
    // is already prewarming TradingView for its summary batch.
    if (!boundaryScanRunning) {
      void prewarmTradingViewRatings(
        activeEntries.map(([symbol]) => symbol),
        { timeoutMs: TV_PREWARM_WAIT_MS }
      );
    }

    const concurrency = Math.max(
      1,
      Number(config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY)
    );

    await mapWithConcurrency(
      activeEntries,
      concurrency,
      async ([symbol, entry]) => {
        if (dailyOpenScanRunning) {
          return;
        }
        try {
          await evaluateSymbol(symbol, {
            discoveredRoot: entry?.root
              ? {
                  symbol,
                  dailyCandleTime: entry.dailyCandleTime,
                  reason: entry.root.reason,
                  root: entry.root,
                  currentCriteriaMatched: false,
                  newlyDiscovered: false
                }
              : null,
            skipFreshBucketGraceMs: 0,
            mtfMaxAttempts: 2
          });
        } catch (error) {
          console.error(
            `[strategyEngine] 5m MTF alignment check failed for ${symbol}:`,
            error.message
          );
        }
      }
    );

    console.log(
      `[strategyEngine] 5m MTF alignment scan (${new Date(slotMs).toISOString()}) ` +
        `checked ${activeEntries.length} active root(s) in ${Date.now() - runStartWall}ms.`
    );
  } finally {
    mtf5mScanRunning = false;
  }
}

async function drainDeferredSymbols() {
  if (!startupReady || deferredSymbols.size === 0) {
    return;
  }

  const pending = [...deferredSymbols.entries()];
  deferredSymbols.clear();

  await mapWithConcurrency(
    pending,
    Number(
      config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY
    ),
    async ([symbol, discoveredRoot]) => {
      await processSymbol(symbol, discoveredRoot);
    }
  );
}

function resolveBoundaryScanTimeframe() {
  const configuredMs = Number(
    config.BOUNDARY_SCAN_INTERVAL_MS || 15 * 60 * 1000
  );

  const exact = Object.entries(BYBIT_TF_MS).find(
    ([, ms]) => ms === configuredMs
  );

  if (exact) {
    return exact[0];
  }

  const sorted = Object.entries(BYBIT_TF_MS).sort((a, b) => a[1] - b[1]);

  for (const [timeframe, ms] of sorted) {
    if (configuredMs <= ms) {
      return timeframe;
    }
  }

  return '15';
}

function nextWallClockBoundaryDelayMs(
  timeframe = '15',
  settleBufferMs = BOUNDARY_SETTLE_BUFFER_MS
) {
  const intervalMs = BYBIT_TF_MS[String(timeframe)] || BYBIT_TF_MS['15'];
  return nextIntervalBoundaryDelayMs(intervalMs, settleBufferMs);
}

function shouldAlignBoundaryToCandle() {
  if (typeof config.BOUNDARY_SCAN_ALIGN_TO_CANDLE === 'boolean') {
    return config.BOUNDARY_SCAN_ALIGN_TO_CANDLE;
  }

  return (
    String(config.BOUNDARY_SCAN_ALIGN_TO_CANDLE || '')
      .trim()
      .toLowerCase() === 'true'
  );
}

function getBoundaryScanIntervalMs() {
  const configuredMs = Number(
    config.BOUNDARY_SCAN_INTERVAL_MS || 15 * 60 * 1000
  );

  return Number.isFinite(configuredMs) && configuredMs >= 60 * 1000
    ? configuredMs
    : 15 * 60 * 1000;
}

function getEffectiveBoundaryIntervalMs() {
  return shouldAlignBoundaryToCandle()
    ? BYBIT_TF_MS[resolveBoundaryScanTimeframe()] || getBoundaryScanIntervalMs()
    : getBoundaryScanIntervalMs();
}

function isTimestampOnDailyOpenSlot(tsMs) {
  if (!isDailyOpenScanEnabled()) {
    return false;
  }

  const remainder = tsMs % BYBIT_TF_MS.D;
  return remainder < 20 * 1000 || BYBIT_TF_MS.D - remainder < 20 * 1000;
}

function isTimestampOnBoundarySlot(tsMs) {
  if (!isBoundaryScanEnabled()) {
    return false;
  }

  const intervalMs = Math.max(60 * 1000, getEffectiveBoundaryIntervalMs());
  const remainder = tsMs % intervalMs;
  return remainder < 20 * 1000 || intervalMs - remainder < 20 * 1000;
}

function nextSlotTimeMs(intervalMs, lastSlotMs = 0, nowMs = Date.now()) {
  const safeIntervalMs = Math.max(
    60 * 1000,
    Number(intervalMs) || 15 * 60 * 1000
  );
  const currentBucketEnd =
    (Math.floor(nowMs / safeIntervalMs) + 1) * safeIntervalMs;

  if (lastSlotMs >= currentBucketEnd) {
    return lastSlotMs + safeIntervalMs;
  }

  return currentBucketEnd;
}

function nextIntervalBoundaryDelayMs(
  intervalMs,
  settleBufferMs = BOUNDARY_SETTLE_BUFFER_MS
) {
  const nextBoundary = nextSlotTimeMs(intervalMs);
  return Math.max(250, nextBoundary - Date.now() + settleBufferMs);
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

function getCloseLeastProfitableMinsBeforeBoundary() {
  const raw = Number(config.CLOSE_LEAST_PROFITABLE_MINS_BEFORE_BOUNDARY ?? 5);
  return Number.isFinite(raw) && raw > 0 ? raw : 0;
}

async function runPreBoundaryCloseLeastProfitable(targetBoundaryMs) {
  if (!isCloseLeastProfitableEnabled()) {
    return null;
  }

  try {
    const priceMap = new Map();
    const trades = await listOpenTrades();
    for (const trade of Array.isArray(trades) ? trades : []) {
      const cached = marketDataCache.get(trade.symbol)?.data;
      const price = Number(cached?.lastPrice || 0);
      if (price > 0) {
        priceMap.set(trade.symbol, price);
      }
    }

    const result = await closeLeastProfitableTrade({
      reason: 'close_least_profitable_pre_boundary',
      priceMap
    });

    if (result?.closed) {
      console.log(
        `[strategyEngine] Pre-boundary close completed before ${new Date(targetBoundaryMs).toISOString()}: ` +
          `${result.symbol} (${result.pnlPct}%)`
      );
    }

    return result;
  } catch (error) {
    console.error(
      '[strategyEngine] Pre-boundary closeLeastProfitableTrade failed:',
      error.message
    );
    return null;
  }
}

function scheduleNextBoundary() {
  const intervalMs = getEffectiveBoundaryIntervalMs();
  const targetBoundaryMs = nextSlotTimeMs(
    intervalMs,
    lastScheduledBoundarySlotMs
  );
  lastScheduledBoundarySlotMs = targetBoundaryMs;

  if (isCloseLeastProfitableEnabled()) {
    const minsBefore = getCloseLeastProfitableMinsBeforeBoundary();
    const leadMs = Math.round(minsBefore * 60 * 1000);
    if (
      leadMs > 0 &&
      leadMs < intervalMs &&
      lastScheduledPreBoundaryCloseSlotMs !== targetBoundaryMs
    ) {
      const closeDelayMs = targetBoundaryMs - leadMs - Date.now();
      if (closeDelayMs > 0) {
        lastScheduledPreBoundaryCloseSlotMs = targetBoundaryMs;
        const closeTimer = setTimeout(() => {
          void runPreBoundaryCloseLeastProfitable(targetBoundaryMs);
        }, closeDelayMs);
        closeTimer.unref?.();
      }
    }
  }

  const delayMs = Math.max(
    250,
    targetBoundaryMs + BOUNDARY_SETTLE_BUFFER_MS - Date.now()
  );

  const timer = setTimeout(() => {
    scheduleNextBoundary();
    void runBoundaryScan({ scheduledBoundaryMs: targetBoundaryMs }).catch(
      (error) => {
        console.error('Scheduled boundary scan error:', error);
      }
    );
  }, delayMs);

  timer.unref?.();
}

function scheduleNextDailyOpenBoundary() {
  const settleBuffer = Math.max(
    1000,
    Number(
      config.DAILY_OPEN_SETTLE_BUFFER_MS ??
        DAILY_OPEN_SETTLE_BUFFER_MS
    )
  );
  const targetBoundaryMs = nextSlotTimeMs(
    BYBIT_TF_MS.D,
    lastScheduledDailyOpenSlotMs
  );
  lastScheduledDailyOpenSlotMs = targetBoundaryMs;

  const delayMs = Math.max(
    250,
    targetBoundaryMs + settleBuffer - Date.now()
  );

  const timer = setTimeout(() => {
    scheduleNextDailyOpenBoundary();
    void runDailyOpenBoundaryScan({
      scheduledBoundaryMs: targetBoundaryMs
    }).catch((error) => {
      console.error('Scheduled 1D open boundary scan error:', error);
    });
  }, delayMs);

  timer.unref?.();
}

function scheduleNextMtf5mScan() {
  const targetSlotMs = nextSlotTimeMs(
    BYBIT_TF_MS['5'],
    lastScheduledMtf5mSlotMs
  );
  lastScheduledMtf5mSlotMs = targetSlotMs;

  const delayMs = Math.max(
    250,
    targetSlotMs + MTF_5M_SETTLE_BUFFER_MS - Date.now()
  );

  const timer = setTimeout(() => {
    scheduleNextMtf5mScan();
    void runMtf5mAlignmentScan({ scheduledSlotMs: targetSlotMs }).catch(
      (error) => {
        console.error('Scheduled 5m MTF alignment scan error:', error);
      }
    );
  }, delayMs);

  timer.unref?.();
}

async function performDailyCleanup() {
  if (cleanupRunning) {
    return;
  }

  const interval = Number(
    config.DAILY_CLEANUP_INTERVAL_MS || 24 * 60 * 60 * 1000
  );

  if (Date.now() - lastCleanupAt < interval) {
    return;
  }

  cleanupRunning = true;

  try {
    await purgeStaleCache();

    if (typeof bybitWs.cleanupCache === 'function') {
      bybitWs.cleanupCache(interval);
    }

    lastCleanupAt = Date.now();
  } catch (error) {
    console.error('Daily cache cleanup failed:', error);
  } finally {
    cleanupRunning = false;
  }
}

async function syncOpenTradesFromMarket() {
  if (tradeSyncRunning) {
    return;
  }

  tradeSyncRunning = true;

  try {
    const trades = await listOpenTrades();
    const { trailingTf, maTf } = getTrailingTimeframes();
    const sameTf = maTf === trailingTf;

    await mapWithConcurrency(
      trades,
      Number(
        config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY
      ),
      async (trade) => {
        try {
          const [marketData, trailingCandles, separateMaCandles] =
            await Promise.all([
              getMarketDataSafe(trade.symbol),
              getCandles(trade.symbol, trailingTf),
              sameTf
                ? Promise.resolve(null)
                : getCandles(trade.symbol, maTf)
            ]);

          const currentPrice = Number(marketData.lastPrice || 0);

          if (currentPrice > 0) {
            await updateTradeFromMarket(
              trade.symbol,
              currentPrice,
              trailingCandles,
              {
                maCandles: sameTf ? trailingCandles : separateMaCandles,
                trailingTimeframe: trailingTf,
                maTimeframe: maTf
              }
            );
          }
        } catch (error) {
          console.error(
            `Open-trade sync failed for ${trade.symbol}:`,
            error.message
          );
        }
      }
    );
  } finally {
    tradeSyncRunning = false;
  }
}

async function replayBufferedKlines() {
  const buffered = [...bufferedKlines.values()];
  bufferedKlines.clear();

  await mapWithConcurrency(
    buffered,
    Number(config.SCAN_CONCURRENCY || DEFAULT_SCAN_CONCURRENCY),
    async (item) => {
      await saveKline(item.symbol, item.timeframe, item.candle);
    }
  );
}

async function waitForWebSocketSnapshots(timeoutMs) {
  const wait = Math.max(0, Number(timeoutMs || 0));

  if (wait > 0) {
    await delay(wait);
  }
}

async function bootstrapStrategy() {
  if (bootstrapped) {
    return;
  }

  bootstrapped = true;
  setupKeepAlive();

  if (!config.USE_WS) {
    throw new Error(
      'This strategyEngine requires USE_WS=true for live operation.'
    );
  }

  const symbolList = await discoverSymbols();

  bybitWs.on('kline', handleKline);
  bybitWs.on('market', handleMarketUpdate);
  bybitWs.connect();
  bybitWs.subscribe(symbolList, TIMEFRAMES);

  seedingHistory = true;

  try {
    await seedHistoricalCandles(symbolList);
  } finally {
    seedingHistory = false;
  }

  await replayBufferedKlines();
  await waitForWebSocketSnapshots(config.WS_INITIAL_SCAN_TIMEOUT);
  await performDailyCleanup();
  await runInitialScan(symbolList);

  startupReady = true;
  await drainDeferredSymbols();

  const cleanupInterval = Number(
    config.DAILY_CLEANUP_INTERVAL_MS || 24 * 60 * 60 * 1000
  );

  if (cleanupInterval > 0) {
    const cleanupTimer = setInterval(
      () => void performDailyCleanup(),
      cleanupInterval
    );

    cleanupTimer.unref?.();
  }

  const tradeSyncInterval = Number(
    config.TRADE_SYNC_INTERVAL_MS ?? 60000
  );

  if (Number.isFinite(tradeSyncInterval) && tradeSyncInterval > 0) {
    const tradeSyncTimer = setInterval(
      () => void syncOpenTradesFromMarket(),
      tradeSyncInterval
    );

    tradeSyncTimer.unref?.();
  }

  if (isDailyOpenScanEnabled()) {
    scheduleNextDailyOpenBoundary();
  }

  if (isBoundaryScanEnabled()) {
    scheduleNextBoundary();
  }

  if (isMtf5mScanEnabled()) {
    scheduleNextMtf5mScan();
  }
}

module.exports = {
  bootstrapStrategy,
  performDailyCleanup,
  evaluateAndDispatchSymbol: evaluateSymbol,
  syncOpenTradesFromMarket,
  runBoundaryScan,
  runDailyOpenBoundaryScan,
  runMtf5mAlignmentScan
};
