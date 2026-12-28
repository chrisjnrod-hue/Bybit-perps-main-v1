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
  countNotificationsByPrefix,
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

function normalizeTfToken(rawTf) {
  const token = String(rawTf || '').trim();
  if (!token) {
    return '';
  }
  const upper = token.toUpperCase();
  if (upper === 'D' || upper === '1D') {
    return 'D';
  }
  if (upper === 'W' || upper === '1W') {
    return 'W';
  }
  if (/^\d+M$/i.test(token)) {
    return String(parseInt(token, 10));
  }
  if (/^\d+H$/i.test(token)) {
    return String(parseInt(token, 10) * 60);
  }
  return token;
}

const configuredMtfTfs = Array.isArray(config.MTF_TFS)
  ? config.MTF_TFS
  : typeof config.MTF_TFS === 'string'
    ? config.MTF_TFS.split(',')
    : ['5', '15', '60', '240'];

const MTF_TIMEFRAMES = [
  ...new Set(
    configuredMtfTfs
      .map(normalizeTfToken)
      .filter((tf) => tf && tf !== 'D' && BYBIT_TF_MS[tf])
  )
];
if (MTF_TIMEFRAMES.length === 0) {
  MTF_TIMEFRAMES.push('5', '15', '60', '240');
}

const normalizedTrailTf = normalizeTfToken(
  config.TRAILING_STOP_TIMEFRAME || 'D'
);
const TRAILING_STOP_TF = BYBIT_TF_MS[normalizedTrailTf]
  ? normalizedTrailTf
  : 'D';

const normalizedAdxGateTf = normalizeTfToken(
  config.ADX_TREND_GATE_TF || '240'
);
const ADX_TREND_GATE_TF = BYBIT_TF_MS[normalizedAdxGateTf]
  ? normalizedAdxGateTf
  : '240';

const normalizedAdxTriggerTf = normalizeTfToken(
  config.ADX_TRIGGER_TF || '15'
);
const ADX_TRIGGER_TF = BYBIT_TF_MS[normalizedAdxTriggerTf]
  ? normalizedAdxTriggerTf
  : '15';

const TIMEFRAMES = [
  ...new Set([
    ...MTF_TIMEFRAMES,
    TRAILING_STOP_TF,
    ADX_TREND_GATE_TF,
    ADX_TRIGGER_TF,
    'D'
  ])
];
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
const UNCONFIRMED_CANDLE_GRACE_MS = Math.max(
  0,
  Number(config.UNCONFIRMED_CANDLE_GRACE_MS ?? 1500)
);
function isRequireFreshFlipForFirstEntry() {
  return readBoolEnv(
    config.REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY ??
      process.env.REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY,
    true
  );
}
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
const DEFAULT_SCAN_CONCURRENCY = 16;
const DEFAULT_DISPATCH_CONCURRENCY = 8;
const DEFAULT_TRADE_CONCURRENCY = 4;
const DEFAULT_SEED_CONCURRENCY = 4;
const SUMMARY_CHUNK_INTERVAL_MS = Math.max(
  400,
  Number(config.TELEGRAM_SEND_DELAY_MS ?? 250)
);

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
let lastScheduledDailyOpenSlotMs = 0;
let lastScheduledMtf5mSlotMs = 0;
let lastScheduledCloseLeastSlotMs = 0;
let tradeQueueTimer = null;
let liveRootQueueTimer = null;
let klineArrivalSeq = 0;
let mainnetStartDailyOpenTime = 0;
let mainnetGateOpenedLogged = false;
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
const lastEvaluatedMtfBucketBySymbol = new Map();
const unconfirmedClosedCandleByKey = new Map();
const unconfirmedClosedSeenAtByKey = new Map();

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

function isMainnetExecution() {
  if (typeof getExecutionEnv === 'function') {
    const env = getExecutionEnv();
    if (env && typeof env.isMainnet === 'boolean') {
      return env.isMainnet;
    }
  }
  const useTestnet = readBoolEnv(config.BYBIT_USE_TESTNET, false);
  const useDemo = readBoolEnv(config.BYBIT_USE_DEMO, false);
  const mainnet = readBoolEnv(config.MAINNET, true);
  return mainnet && !useTestnet && !useDemo;
}

function isMainnetEntryGateOpen(nowMs = Date.now()) {
  if (!isMainnetExecution() || mainnetStartDailyOpenTime <= 0) {
    return true;
  }

  const currentDailyOpen = getCurrentDailyOpenTime(nowMs);
  if (currentDailyOpen > mainnetStartDailyOpenTime) {
    if (!mainnetGateOpenedLogged) {
      mainnetGateOpenedLogged = true;
      console.log(
        `[strategyEngine] Mainnet live-entry gate opened at new 1D candle boundary (${new Date(currentDailyOpen).toISOString()}).`
      );
    }
    return true;
  }

  return false;
}

function isSwapWeakestEnabled() {
  return readBoolEnv(config.SWAP_WEAKEST_TRADE_WHEN_FULL, false);
}

function shouldQueueTrades() {
  return (
    isOpenTradesEnabled() &&
    hasLiveAccountConfig() &&
    isMainnetEntryGateOpen()
  );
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

function readBoolEnv(value, fallback = true) {
  if (typeof value === 'boolean') {
    return value;
  }
  if (value === undefined || value === null || String(value).trim() === '') {
    return fallback;
  }
  const raw = String(value).trim().toLowerCase();
  if (['true', '1', 'yes', 'on'].includes(raw)) {
    return true;
  }
  if (['false', '0', 'no', 'off'].includes(raw)) {
    return false;
  }
  return fallback;
}

function isAlignmentAlertRequireAccept() {
  return readBoolEnv(
    config.ALIGNMENT_ALERT_REQUIRE_ACCEPT ??
      process.env.ALIGNMENT_ALERT_REQUIRE_ACCEPT,
    false
  );
}

function isAlignmentAlertRequireLiquidity() {
  return readBoolEnv(
    config.ALIGNMENT_ALERT_REQUIRE_LIQUIDITY ??
      process.env.ALIGNMENT_ALERT_REQUIRE_LIQUIDITY,
    false
  );
}

function isAlignmentAlertRequireMinTvScore() {
  return readBoolEnv(
    config.ALIGNMENT_ALERT_REQUIRE_MIN_TV_SCORE ??
      process.env.ALIGNMENT_ALERT_REQUIRE_MIN_TV_SCORE,
    false
  );
}

function isTradingViewRatingEnabled() {
  return readBoolEnv(config.TRADINGVIEW_RATING_ENABLED, true);
}

function getCurrentMtfScanBucket(nowMs = Date.now()) {
  const safeBaseMs = Math.max(60 * 1000, Number(MTF_SCAN_BASE_MS) || 5 * 60 * 1000);
  return Math.floor(nowMs / safeBaseMs);
}

function getMaxRootSignalsPerSymbol() {
  const raw = Number(config.MAX_CONSECUTIVE_ROOT_SIGNALS_1D ?? 1);
  if (!Number.isFinite(raw) || raw <= 0) {
    return 1;
  }
  return Math.max(1, Math.floor(raw));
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
  const mins = Number(
    config.CLOSE_LEAST_PROFITABLE_MINS_BEFORE_BOUNDARY ?? 5
  );
  if (!Number.isFinite(mins) || mins <= 0) {
    return 5 * 60 * 1000;
  }
  return Math.max(30 * 1000, Math.round(mins * 60 * 1000));
}

function formatTrailingStopSummary() {
  const maEnabledRaw = config.TRAILING_STOP_MA_ENABLED;
  const maEnabled =
    typeof maEnabledRaw === 'boolean'
      ? maEnabledRaw
      : String(maEnabledRaw ?? 'true').trim().toLowerCase() !== 'false';

  if (!maEnabled) {
    return 'higher_lows';
  }

  const period = Math.max(
    1,
    Math.floor(Number(config.TRAILING_STOP_MA_PERIOD ?? 14) || 14)
  );
  const maType =
    String(config.TRAILING_STOP_MA_TYPE || 'SMA').trim().toUpperCase() === 'EMA'
      ? 'EMA'
      : 'SMA';

  if (period === 14 && maType === 'SMA' && TRAILING_STOP_TF === 'D') {
    return 'higher_lows or close below 14MA';
  }

  const typeSuffix = maType === 'EMA' ? 'EMA' : 'MA';
  const tfSuffix = TRAILING_STOP_TF === 'D' ? '' : ` (${TRAILING_STOP_TF})`;
  return `higher_lows or close below ${period}${typeSuffix}${tfSuffix}`;
}

async function prewarmTradingViewRatings(
  roots,
  {
    timeoutMs = TV_PREWARM_WAIT_MS,
    ignoreUnavailableCache = false,
    retryMissing = false,
    priority = false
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
  const runBatch = async (targetSymbols, budgetMs, bypassUnavailable) => {
    let timer = null;
    try {
      const batchPromise = Promise.resolve()
        .then(() =>
          getTradingViewRatingsBatch(targetSymbols, {
            ignoreUnavailableCache: bypassUnavailable,
            priority
          })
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
          ? getCachedTradingViewRatings(targetSymbols, { allowStale: true })
          : new Map();
      console.warn(
        `[strategyEngine] TradingView batch prewarm hit ${budgetMs}ms budget ` +
          `(using ${partial.size}/${targetSymbols.length} cached rating(s) for summary).`
      );
      return partial;
    } finally {
      if (timer) {
        clearTimeout(timer);
      }
    }
  };

  try {
    const merged = new Map(
      await runBatch(uniqueSymbols, timeoutMs, ignoreUnavailableCache)
    );

    if (retryMissing) {
      const missing = uniqueSymbols.filter((sym) => {
        const rating = merged.get(sym);
        return !(
          rating?.available === true && Number.isFinite(Number(rating.score))
        );
      });
      const remainingMs = timeoutMs > 0 ? timeoutMs - (Date.now() - startedAt) : 4000;

      if (missing.length > 0 && remainingMs >= 500) {
        const retried = await runBatch(missing, remainingMs, true);
        for (const [sym, rating] of retried.entries()) {
          if (
            rating?.available === true &&
            Number.isFinite(Number(rating.score))
          ) {
            merged.set(sym, rating);
          }
        }
      }
    }

    return merged;
  } catch (error) {
    console.warn(
      '[strategyEngine] TradingView batch prewarm skipped:',
      error.message
    );
    return new Map();
  }
}

function attachTvRatingsToRoots(roots, tvRatingsBySymbol) {
  if (!Array.isArray(roots)) {
    return [];
  }

  const map = tvRatingsBySymbol instanceof Map ? tvRatingsBySymbol : null;
  const cachedFallback =
    typeof getCachedTradingViewRatings === 'function'
      ? getCachedTradingViewRatings(
          roots
            .map((root) => String(root?.symbol || '').trim().toUpperCase())
            .filter(Boolean),
          { allowStale: true }
        )
      : new Map();

  return roots.map((root) => {
    const cleanSymbol = String(root?.symbol || '').trim().toUpperCase();
    if (!cleanSymbol) {
      return root;
    }

    const primaryRating = map
      ? map.get(cleanSymbol) || map.get(root.symbol)
      : null;
    const fallbackRating =
      cachedFallback instanceof Map ? cachedFallback.get(cleanSymbol) : null;
    const rating =
      primaryRating?.available === true &&
      Number.isFinite(Number(primaryRating.score))
        ? primaryRating
        : fallbackRating?.available === true &&
            Number.isFinite(Number(fallbackRating.score))
          ? fallbackRating
          : null;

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
      root?.tvScoreAvailable === true &&
      Number.isFinite(Number(root.tvScore))
    ) {
      return root;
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
  { requireNonEmpty = false, priority = false } = {}
) {
  let lastError = null;

  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    try {
      const candles = await fetchKlines(symbol, timeframe, limit, { priority });
      const list = Array.isArray(candles) ? candles : [];

      if (requireNonEmpty && list.length === 0 && attempt < maxAttempts) {
        await delay(200 * attempt);
        continue;
      }

      return list;
    } catch (error) {
      lastError = error;

      if (attempt < maxAttempts) {
        await delay(200 * attempt);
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
  { skipFreshBucketGraceMs = 0, maxAttempts = 1, priority = false } = {}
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
    const cooldownKey = `${symbol}:${timeframe}`;
    let unconfirmedClosedOpen =
      unconfirmedClosedCandleByKey.get(cooldownKey) || 0;
    if (
      unconfirmedClosedOpen > 0 &&
      currentBucketOpen - unconfirmedClosedOpen > tfMs
    ) {
      unconfirmedClosedCandleByKey.delete(cooldownKey);
      unconfirmedClosedSeenAtByKey.delete(cooldownKey);
      unconfirmedClosedOpen = 0;
    }
    const unconfirmedSeenAt =
      unconfirmedClosedSeenAtByKey.get(cooldownKey) || 0;
    const pastUnconfirmedGrace =
      UNCONFIRMED_CANDLE_GRACE_MS <= 0 ||
      unconfirmedSeenAt <= 0 ||
      nowMs - unconfirmedSeenAt >= UNCONFIRMED_CANDLE_GRACE_MS;
    const needsClosedRefresh =
      unconfirmedClosedOpen > 0 && !inFreshBucketGrace && pastUnconfirmedGrace;

    if (
      missingHistory ||
      needsClosedRefresh ||
      (latestOpen < currentBucketOpen && !inFreshBucketGrace)
    ) {
      const nextAllowedAt = mtfRefreshCooldownByKey.get(cooldownKey) || 0;

      if (missingHistory || nowMs >= nextAllowedAt) {
        mtfRefreshCooldownByKey.set(
          cooldownKey,
          nowMs + MTF_REFRESH_COOLDOWN_MS
        );
        staleTimeframes.push({
          timeframe,
          currentBucketOpen,
          unconfirmedClosedOpen,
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
      async ({ timeframe, currentBucketOpen, unconfirmedClosedOpen, limit }) => {
        try {
          const fresh = await fetchKlinesWithRetry(
            symbol,
            timeframe,
            limit,
            maxAttempts,
            { requireNonEmpty: maxAttempts > 1, priority }
          );

          if (Array.isArray(fresh) && fresh.length > 0) {
            await saveKlines(symbol, timeframe, fresh);
            const updated = await getCandles(symbol, timeframe);
            refreshed[timeframe] = updated;

            const updatedOpen =
              Array.isArray(updated) && updated.length > 0
                ? Number(updated[updated.length - 1]?.open_time || 0)
                : 0;
            const tfKey = `${symbol}:${timeframe}`;

            if (unconfirmedClosedOpen > 0) {
              const hasConfirmedBar = fresh.some(
                (bar) => Number(bar?.open_time || 0) === unconfirmedClosedOpen
              );
              const oldestFreshOpen = fresh.reduce((min, bar) => {
                const t = Number(bar?.open_time || 0);
                return t > 0 && t < min ? t : min;
              }, Infinity);
              const passedBar =
                Number.isFinite(oldestFreshOpen) &&
                oldestFreshOpen > unconfirmedClosedOpen;
              if (
                (hasConfirmedBar || passedBar) &&
                (unconfirmedClosedCandleByKey.get(tfKey) || 0) ===
                  unconfirmedClosedOpen
              ) {
                unconfirmedClosedCandleByKey.delete(tfKey);
                unconfirmedClosedSeenAtByKey.delete(tfKey);
              }
            }

            if (
              updatedOpen >= currentBucketOpen &&
              !unconfirmedClosedCandleByKey.has(tfKey)
            ) {
              mtfRefreshCooldownByKey.delete(tfKey);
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
    adx: signal.adx || null,
    openInterest: signal.openInterest || null,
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

  // Quality gates: apply to both fresh root discoveries and repeat strict-flip alerts.
  // Never block alerts solely because private account equity was unavailable.
  const equityUnavailable =
    signal.liquidity?.valid !== true &&
    /equity unavailable/i.test(String(signal.liquidity?.reason || ''));

  if (
    isAlignmentAlertRequireAccept() &&
    !equityUnavailable &&
    signal.decision !== 'accept'
  ) {
    return false;
  }

  if (
    isAlignmentAlertRequireLiquidity() &&
    !equityUnavailable &&
    signal.liquidity?.valid !== true
  ) {
    return false;
  }

  if (isAlignmentAlertRequireMinTvScore() && isTradingViewRatingEnabled()) {
    const minTvScore = Number(
      config.MIN_TV_SCORE ?? config.MIN_TV_RATING ?? 0.49
    );
    const hasScore =
      signal.tvScoreAvailable === true &&
      signal.tvScore !== null &&
      signal.tvScore !== undefined &&
      Number.isFinite(Number(signal.tvScore));

    if (!hasScore || Number(signal.tvScore) < minTvScore) {
      return false;
    }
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

function queueTradeCandidate(signal, marketData, { isFreshTrigger = false } = {}) {
  const key = dailySignalKey(signal);
  const market = buildMarketGateSnapshot(marketData);
  const eligibility = shouldOpenTrade(signal, market);

  if (!eligibility.open) {
    tradeCandidates.delete(key);
    return;
  }

  const prev = tradeCandidates.get(key);
  tradeCandidates.set(key, {
    signal,
    marketData,
    market,
    isFreshTrigger: Boolean(isFreshTrigger || prev?.isFreshTrigger)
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

      const maxOpenTrades = Math.max(1, Number(config.MAX_OPEN_TRADES || 3));
      const currentOpenTrades = await countOpenTrades();
      let availableSlots = Math.max(0, maxOpenTrades - currentOpenTrades);

      const keyed = ranked.map((candidate) => ({
        ...candidate,
        key: persistentNotificationKey(
          RECOMMENDATION_PREFIX,
          candidate.signal
        )
      }));

      const maxRootSignals = getMaxRootSignalsPerSymbol();
      const [sentFlags, usedCounts] = await Promise.all([
        Promise.all(keyed.map((item) => notificationWasSent(item.key))),
        Promise.all(
          keyed.map((item) =>
            typeof countNotificationsByPrefix === 'function'
              ? countNotificationsByPrefix(
                  RECOMMENDATION_PREFIX,
                  item.signal.symbol,
                  item.signal.dailyCandleTime
                ).catch(() => 0)
              : Promise.resolve(0)
          )
        )
      ]);

      const usedBySymbolKey = new Map();
      const allEligible = [];

      for (let idx = 0; idx < keyed.length; idx += 1) {
        const item = keyed[idx];
        if (sentFlags[idx]) {
          continue;
        }

        const symKey = dailySignalKey(item.signal);
        const alreadyUsed = usedBySymbolKey.has(symKey)
          ? usedBySymbolKey.get(symKey)
          : Number(usedCounts[idx] || 0);

        if (alreadyUsed >= maxRootSignals) {
          continue;
        }

        if (
          (alreadyUsed > 0 || isRequireFreshFlipForFirstEntry()) &&
          item.isFreshTrigger !== true
        ) {
          continue;
        }

        if (!shouldOpenTrade(item.signal, item.market).open) {
          continue;
        }

        usedBySymbolKey.set(symKey, alreadyUsed + 1);
        allEligible.push(item);
      }

      if (allEligible.length === 0) {
        continue;
      }

      let swappedCandidate = null;
      if (availableSlots <= 0) {
        if (!isSwapWeakestEnabled() || typeof closeTradeBySymbol !== 'function') {
          continue;
        }

        const openTrades = await listOpenTrades().catch(() => []);
        if (!Array.isArray(openTrades) || openTrades.length === 0) {
          continue;
        }

        const openSymbols = openTrades
          .map((t) => String(t?.symbol || '').trim().toUpperCase())
          .filter(Boolean);
        const openSymbolsSet = new Set(openSymbols);
        const openTvMap =
          typeof getCachedTradingViewRatings === 'function'
            ? getCachedTradingViewRatings(openSymbols, { allowStale: true })
            : new Map();

        const useVenuePrice =
          typeof canExecuteLiveOrders === 'function' &&
          canExecuteLiveOrders() &&
          typeof getExecutionEnv === 'function' &&
          Boolean(getExecutionEnv()?.isTestnet) &&
          typeof fetchExecutionPrice === 'function';

        const scoredOpen = [];
        for (const trade of openTrades) {
          const sym = String(trade?.symbol || '').trim().toUpperCase();
          const entryPrice = Number(trade?.entry_price || 0);
          if (!sym || !(entryPrice > 0)) {
            continue;
          }

          let currentPrice = 0;
          if (useVenuePrice) {
            currentPrice = Number(await fetchExecutionPrice(sym).catch(() => 0));
          }
          if (!(currentPrice > 0)) {
            const md = await getMarketDataSafe(sym, {
              maxAgeMs: LIVE_TRADE_MARKET_FRESHNESS_MS
            });
            currentPrice = Number(md?.lastPrice || 0);
          }
          if (!(currentPrice > 0)) {
            continue;
          }

          const side = String(trade?.side || 'long').toLowerCase();
          const pnlPct =
            side === 'short'
              ? ((entryPrice - currentPrice) / entryPrice) * 100
              : ((currentPrice - entryPrice) / entryPrice) * 100;
          const cachedTv = openTvMap.get(sym);
          const tvScore = Number.isFinite(Number(cachedTv?.score))
            ? Number(cachedTv.score)
            : null;

          scoredOpen.push({ trade, symbol: sym, currentPrice, pnlPct, tvScore });
        }

        if (scoredOpen.length === 0) {
          continue;
        }

        // Weakest = lowest live P/L %; ties within 0.15% break by lowest TV score.
        scoredOpen.sort((a, b) => {
          if (Math.abs(a.pnlPct - b.pnlPct) > 0.15) {
            return a.pnlPct - b.pnlPct;
          }
          const aTv = a.tvScore ?? -Infinity;
          const bTv = b.tvScore ?? -Infinity;
          return aTv - bTv;
        });

        const weakest = scoredOpen[0];
        const bestCandidate = allEligible.find((item) => {
          const candSym = String(item?.signal?.symbol || '').trim().toUpperCase();
          return candSym && !openSymbolsSet.has(candSym);
        });
        if (!bestCandidate) {
          continue;
        }

        const candidateTv = Number(bestCandidate.signal?.tvScore);
        const isLosingWeakest = weakest.pnlPct < 0;
        const candidateClearlyStronger =
          Number.isFinite(candidateTv) &&
          (weakest.tvScore === null || candidateTv > weakest.tvScore + 0.05);

        if (!isLosingWeakest && !candidateClearlyStronger) {
          continue;
        }

        const closed = await closeTradeBySymbol(
          weakest.symbol,
          'swap_weakest_for_stronger_signal',
          weakest.currentPrice
        );
        if (!closed) {
          continue;
        }

        console.log(
          `[strategyEngine] Swapped weakest trade ${weakest.symbol} ` +
            `(pnlPct=${weakest.pnlPct.toFixed(2)}%, tv=${weakest.tvScore ?? 'N/A'}) ` +
            `for ${bestCandidate.signal.symbol} (tv=${Number.isFinite(candidateTv) ? candidateTv.toFixed(2) : 'N/A'}).`
        );
        swappedCandidate = bestCandidate;
        availableSlots = 1;
      }

      const eligibleBatch = swappedCandidate
        ? [swappedCandidate]
        : allEligible.slice(0, availableSlots);

      if (eligibleBatch.length === 0) {
        continue;
      }

      const tradeConcurrency = Number(
        config.TRADE_CONCURRENCY || DEFAULT_TRADE_CONCURRENCY
      );

      await mapWithConcurrency(
        eligibleBatch,
        tradeConcurrency,
        async ({ signal, market, marketData, key }) => {
          try {
            const plan = buildTradePlan(signal, market);
            const savedTrade = await ensureTradeFromSignal(
              signal,
              plan
            );

            if (!savedTrade || savedTrade._alreadyOpen === true) {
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

            // Only emit an MTF Alignment Alert before Recommended Trade when
            // it satisfies alignment alert rules (never emit flip: none / N/A).
            if (
              isAlignmentConfirmationAlertEnabled() &&
              shouldEmitMtfAlignmentAlert(signal, false)
            ) {
              const alignKey = persistentNotificationKey(
                ALIGNMENT_PREFIX,
                signal
              );
              if (!(await notificationWasSent(alignKey))) {
                const alignResult = await sendTelegramBlock(
                  formatMtfAlignmentAlert(
                    alertData(
                      signal,
                      marketData || {
                        lastPrice: filledPrice || Number(plan?.price || 0),
                        volume24hUsd: market?.volume24hUsd,
                        spreadPct: market?.spreadPct
                      }
                    )
                  ),
                  alignKey
                );
                if (alignResult) {
                  await markNotificationSent(
                    alignKey,
                    signal.symbol,
                    signal.dailyCandleTime,
                    signal.reason
                  );
                }
              }
            }

            const result = await sendTelegramBlock(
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
                adx: signal.adx || null,
                openInterest: signal.openInterest || null,
                plan: displayPlan
              }),
              key
            );

            if (result) {
              await markNotificationSent(
                key,
                signal.symbol,
                signal.dailyCandleTime,
                signal.reason
              );
            }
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
    timeoutMs: TV_SUMMARY_WAIT_MS,
    ignoreUnavailableCache: true,
    retryMissing: true,
    priority: true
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
    mtfMaxAttempts = 1,
    forceRecheck = false
  } = {}
) {
  if (evaluatingSymbols.has(symbol)) {
    // Queue a follow-up recheck for new discoveredRoot, post-grace scan,
    // or explicit live WS candle-open events (forceRecheck).
    const shouldRecheck =
      forceRecheck === true ||
      discoveredRoot?.newlyDiscovered === true ||
      skipFreshBucketGraceMs === 0;
    if (sendAlerts && startupReady && shouldRecheck) {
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
        mtfMaxAttempts: Math.max(prevOpts?.mtfMaxAttempts || 1, mtfMaxAttempts),
        forceRecheck: prevOpts?.forceRecheck === true || forceRecheck === true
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
      {
        skipFreshBucketGraceMs,
        maxAttempts: mtfMaxAttempts,
        priority: true
      }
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

    if (skipFreshBucketGraceMs === 0) {
      lastEvaluatedMtfBucketBySymbol.set(symbol, getCurrentMtfScanBucket());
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

      if (
        shouldQueueTrades() &&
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

      // Send MTF Alignment Alert FIRST so Telegram always shows discovery time
      // before any Recommended Trade block for the opened position.
      await maybeSendAlignmentAlert(
        signal,
        tradeMarketData,
        rootDiscovered
      );

      if (shouldQueueTrades()) {
        const isFreshTrigger =
          rootDiscovered === true || signal.mtfAlignmentFlip === true;
        queueTradeCandidate(signal, tradeMarketData, { isFreshTrigger });
      }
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
        mtfMaxAttempts: recheckOpts.mtfMaxAttempts ?? 1,
        forceRecheck: recheckOpts.forceRecheck === true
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
  const isTrailTf = details.timeframe === TRAILING_STOP_TF;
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

    let savedUnconfirmedClosedOpen = 0;

    if (
      !isDailyTf &&
      isActiveRoot &&
      hasNewCandleOpen &&
      previousSeenEntry &&
      !previousSeenEntry.confirmed &&
      previousSeenEntry.candle.open_time < candles[0].open_time
    ) {
      candlesToSave = [previousSeenEntry.candle, ...candles];
      savedUnconfirmedClosedOpen = Number(previousSeenEntry.candle.open_time || 0);
    }

    if (candlesToSave.length === 1) {
      await saveKline(details.symbol, details.timeframe, candlesToSave[0]);
    } else {
      await saveKlines(details.symbol, details.timeframe, candlesToSave);
    }

    if (!isDailyTf) {
      const confirmedEntry = parsedEntries
        .filter((entry) => entry.confirmed)
        .sort((a, b) => b.candle.open_time - a.candle.open_time)[0];
      if (confirmedEntry) {
        const pendingUnconfirmed =
          unconfirmedClosedCandleByKey.get(bufferKey) || 0;
        if (
          pendingUnconfirmed > 0 &&
          confirmedEntry.candle.open_time >= pendingUnconfirmed
        ) {
          unconfirmedClosedCandleByKey.delete(bufferKey);
          unconfirmedClosedSeenAtByKey.delete(bufferKey);
        }
      } else if (savedUnconfirmedClosedOpen > 0) {
        if (
          unconfirmedClosedCandleByKey.get(bufferKey) !==
          savedUnconfirmedClosedOpen
        ) {
          unconfirmedClosedSeenAtByKey.set(bufferKey, nowMs);
        }
        unconfirmedClosedCandleByKey.set(bufferKey, savedUnconfirmedClosedOpen);
      }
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
          skipFreshBucketGraceMs: LIVE_MTF_FRESH_GRACE_MS,
          forceRecheck: true
        });
      }
    } else if (!isBoundaryScanEnabled()) {
      scheduleSymbolEvaluation(details.symbol, {
        immediate: false,
        delayOverrideMs: NON_ROOT_MARKET_DEBOUNCE_MS
      });
    }

    const syncIntraday =
      config.SYNC_TRADES_ON_INTRADAY_KLINE === true ||
      String(config.SYNC_TRADES_ON_INTRADAY_KLINE || '')
        .toLowerCase() === 'true';

    if (
      isDailyTf ||
      (isTrailTf && (hasNewCandleOpen || hasConfirmedCandle)) ||
      syncIntraday
    ) {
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
    mtfMaxAttempts = 1,
    forceRecheck = false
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
    existing.forceRecheck =
      existing.forceRecheck === true || forceRecheck === true;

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
      mtfMaxAttempts: entry?.mtfMaxAttempts ?? 1,
      forceRecheck: entry?.forceRecheck === true
    });
  }, delayMs);

  pendingEvaluations.set(symbol, {
    timer,
    immediate,
    delayMs,
    discoveredRoot: mergedDiscoveredRoot,
    skipFreshBucketGraceMs,
    mtfMaxAttempts,
    forceRecheck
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
      mtfMaxAttempts: options.mtfMaxAttempts ?? 1,
      forceRecheck: options.forceRecheck === true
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

function parseWatchSymbolAllowlist() {
  const raw = config.WATCH_SYMBOLS;
  const list = Array.isArray(raw)
    ? raw
    : typeof raw === 'string'
      ? raw.split(',')
      : [];

  return new Set(
    list
      .map((item) => String(item || '').trim().toUpperCase())
      .filter(Boolean)
  );
}

async function discoverSymbols() {
  const instruments = await fetchAllSymbols();
  const watchAllowlist = parseWatchSymbolAllowlist();
  const rawMaxSymbols = Number(config.STARTUP_SCAN_MAX_SYMBOLS ?? 50000);
  const maxSymbols =
    Number.isFinite(rawMaxSymbols) && rawMaxSymbols > 0
      ? Math.floor(rawMaxSymbols)
      : 50000;

  const normalized = [];
  const availableSet = new Set();

  for (const instrument of instruments) {
    const symbol = String(instrument?.symbol || '')
      .trim()
      .toUpperCase();

    if (!symbol) {
      continue;
    }

    availableSet.add(symbol);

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
    const missing = [...watchAllowlist].filter(
      (sym) => !availableSet.has(sym)
    );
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
          const tfLimit = timeframe === 'D' ? 200 : limit;
          const candles = await fetchKlinesWithRetry(
            symbol,
            timeframe,
            tfLimit,
            3,
            { requireNonEmpty: true }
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

    for (let attempt = 1; attempt <= 5; attempt += 1) {
      try {
        const sent = await sendTelegramBlock(chunk, dedupeKey);

        if (sent) {
          delivered = true;
          break;
        }
      } catch (error) {
        console.error(
          `[strategyEngine] Root summary chunk ${index + 1}/${chunks.length} failed (attempt ${attempt}/5):`,
          error.message
        );
      }

      if (attempt < 5) {
        await delay(500 * attempt);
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
  { scanStartedAt = Date.now(), alreadyFilteredUnseen = false } = {}
) {
  const summaryRoots = (roots || []).map((root) => ({
    ...root,
    summaryKey: root.summaryKey || rootSummaryKey(root)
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

  const unseenRoots = alreadyFilteredUnseen
    ? summaryRoots
    : await (async () => {
        const unseenFlags = await Promise.all(
          summaryRoots.map((root) => notificationWasSent(root.summaryKey))
        );
        return summaryRoots.filter((_, idx) => !unseenFlags[idx]);
      })();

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

async function sendSummaryWithTvAndDispatch(
  roots,
  summary,
  scanType,
  { scanStartedAt } = {}
) {
  const keyedSummary = (summary || []).map((root) => ({
    ...root,
    summaryKey: root.summaryKey || rootSummaryKey(root)
  }));

  let targetSummary = keyedSummary;
  if (scanType !== 'startup' && keyedSummary.length > 0) {
    const unseenFlags = await Promise.all(
      keyedSummary.map((root) => notificationWasSent(root.summaryKey))
    );
    targetSummary = keyedSummary.filter((_, idx) => !unseenFlags[idx]);
  }

  const rootSymbols = (roots || [])
    .map((root) => String(root?.symbol || '').trim().toUpperCase())
    .filter(Boolean);
  const cachedTvMap =
    typeof getCachedTradingViewRatings === 'function'
      ? getCachedTradingViewRatings(rootSymbols, { allowStale: true })
      : new Map();

  // Dispatch active roots immediately in parallel so summary TV prewarm and
  // chunked Telegram summary messages never stall boundary flip entries.
  const dispatchPromise = dispatchRoots(roots, {
    skipPrewarm: true,
    tvRatingsBySymbol: cachedTvMap
  });

  const summaryPromise = (async () => {
    if (targetSummary.length > 0) {
      const tvRatingsBySymbol = await prewarmTradingViewRatings(targetSummary, {
        timeoutMs: TV_SUMMARY_WAIT_MS,
        ignoreUnavailableCache: true,
        retryMissing: true,
        priority: true
      });
      const enrichedSummary = attachTvRatingsToRoots(
        targetSummary,
        tvRatingsBySymbol
      );
      const missingTvSymbols = enrichedSummary
        .filter((root) => root?.tvScoreAvailable !== true)
        .map((root) => root.symbol)
        .filter(Boolean);
      if (missingTvSymbols.length > 0) {
        const covered = enrichedSummary.length - missingTvSymbols.length;
        console.warn(
          `[strategyEngine] ${scanType} summary tvScore coverage: ` +
            `${covered}/${enrichedSummary.length} ` +
            `(missing: ${missingTvSymbols.join(', ')})`
        );
      }
      const summarySymbols = new Set(
        targetSummary.map((root) =>
          String(root?.symbol || '').trim().toUpperCase()
        )
      );
      const extraRoots = (roots || []).filter(
        (root) =>
          root?.symbol &&
          !summarySymbols.has(String(root.symbol).trim().toUpperCase())
      );
      await sendRootSummary(enrichedSummary, scanType, {
        scanStartedAt,
        alreadyFilteredUnseen: scanType !== 'startup'
      });
      if (extraRoots.length > 0) {
        void prewarmTradingViewRatings(extraRoots, {
          timeoutMs: TV_PREWARM_WAIT_MS,
          priority: false
        });
      }
    } else {
      await sendRootSummary([], scanType, {
        scanStartedAt,
        alreadyFilteredUnseen: scanType !== 'startup'
      });
      void prewarmTradingViewRatings(roots, {
        timeoutMs: TV_PREWARM_WAIT_MS,
        retryMissing: false
      });
    }
  })();

  await Promise.all([summaryPromise, dispatchPromise]);
}

async function runInitialScan(symbolList) {
  return runExclusiveBatchScan(async () => {
    const scanStartedAt = Date.now();
    const staleDailySymbols = new Set();
    let roots = await collectCurrentRoots(symbolList, {
      requireCurrentDayCandle: true,
      onStaleDaily: (symbol) => staleDailySymbols.add(symbol)
    });

    if (staleDailySymbols.size > 0) {
      console.warn(
        `[strategyEngine] Startup scan retrying ${staleDailySymbols.size} symbol(s) awaiting/missing current 1D candle.`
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

      if (retryRoots.length > 0) {
        const mergedBySymbol = new Map(
          roots.map((item) => [item.symbol, item])
        );
        for (const item of retryRoots) {
          mergedBySymbol.set(item.symbol, item);
        }
        roots = [...mergedBySymbol.values()];
      }

      if (stillStaleSymbols.size > 0) {
        const sample = [...stillStaleSymbols].slice(0, 25).join(', ');
        const suffix =
          stillStaleSymbols.size > 25 ? ', ...' : '';
        console.warn(
          `[strategyEngine] Startup retry finished with ${stillStaleSymbols.size} symbol(s) still missing current 1D candle: ${sample}${suffix}`
        );
      }
    }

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

  // At round o'clock, prioritize MTF scan + 1D open scan ahead of boundary scan.
  if (mtf5mScanRunning && slotMs % BYBIT_TF_MS['60'] === 0) {
    const yieldDeadline = Date.now() + 5000;
    while (mtf5mScanRunning && Date.now() < yieldDeadline) {
      await delay(100);
    }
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
  // Always allow MTF alignment scan to run in parallel with boundary and
  // daily-open scans (evaluatingSymbols prevents double-evaluating the same symbol).
  if (!startupReady || mtf5mScanRunning) {
    return;
  }

  const slotMs =
    Number.isFinite(Number(scheduledSlotMs)) &&
    Number(scheduledSlotMs) > 0
      ? Number(scheduledSlotMs)
      : Date.now();

  const currentBucket = getCurrentMtfScanBucket(slotMs);
  const activeEntries = [...activeRoots.entries()].filter(([symbol]) => {
    if (evaluatingSymbols.has(symbol)) {
      return false;
    }
    return lastEvaluatedMtfBucketBySymbol.get(symbol) !== currentBucket;
  });

  if (activeEntries.length === 0) {
    return;
  }

  mtf5mScanRunning = true;
  const runStartWall = Date.now();

  try {
    // Non-blocking warm-up only for symbols still needing evaluation this bucket
    void prewarmTradingViewRatings(
      activeEntries.map(([symbol]) => symbol),
      { timeoutMs: TV_PREWARM_WAIT_MS, retryMissing: false }
    );

    const concurrency = Math.max(
      1,
      Number(config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY)
    );

    await mapWithConcurrency(
      activeEntries,
      concurrency,
      async ([symbol, entry]) => {
        if (evaluatingSymbols.has(symbol)) {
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

function scheduleNextBoundary() {
  const intervalMs = getEffectiveBoundaryIntervalMs();
  const targetBoundaryMs = nextSlotTimeMs(
    intervalMs,
    lastScheduledBoundarySlotMs
  );
  lastScheduledBoundarySlotMs = targetBoundaryMs;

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
    MTF_SCAN_BASE_MS,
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

async function runCloseLeastProfitableBeforeBoundary({
  scheduledBoundaryMs = null
} = {}) {
  if (!isCloseLeastProfitableEnabled() || closeLeastProfitableRunning) {
    return null;
  }

  const slotMs =
    Number.isFinite(Number(scheduledBoundaryMs)) &&
    Number(scheduledBoundaryMs) > 0
      ? Number(scheduledBoundaryMs)
      : Date.now();

  if (lastClosedLeastProfitableSlotMs === slotMs) {
    return null;
  }

  closeLeastProfitableRunning = true;

  try {
    const trades = await listOpenTrades();
    const maxOpenTrades = Math.max(1, Number(config.MAX_OPEN_TRADES || 3));

    if (!Array.isArray(trades) || trades.length < maxOpenTrades) {
      lastClosedLeastProfitableSlotMs = slotMs;
      return null;
    }

    const useTestnetExecPrice =
      typeof canExecuteLiveOrders === 'function' &&
      canExecuteLiveOrders() &&
      typeof getExecutionEnv === 'function' &&
      Boolean(getExecutionEnv()?.isTestnet) &&
      typeof fetchExecutionPrice === 'function';

    const evaluated = [];
    for (const trade of trades) {
      const symbol = String(trade?.symbol || '').trim().toUpperCase();
      const entryPrice = Number(trade?.entry_price || 0);
      if (!symbol || !(entryPrice > 0)) {
        continue;
      }

      let currentPrice = 0;
      if (useTestnetExecPrice) {
        currentPrice = Number(
          await fetchExecutionPrice(symbol).catch(() => 0)
        );
      }
      if (!(currentPrice > 0)) {
        const marketData = await getMarketDataSafe(symbol, {
          maxAgeMs: LIVE_TRADE_MARKET_FRESHNESS_MS
        });
        currentPrice = Number(marketData?.lastPrice || 0);
      }
      if (!(currentPrice > 0)) {
        continue;
      }

      const side = String(trade?.side || 'long').toLowerCase();
      const pnlPct =
        side === 'short'
          ? ((entryPrice - currentPrice) / entryPrice) * 100
          : ((currentPrice - entryPrice) / entryPrice) * 100;

      evaluated.push({ trade, symbol, currentPrice, pnlPct });
    }

    if (evaluated.length === 0) {
      return null;
    }

    evaluated.sort((a, b) => a.pnlPct - b.pnlPct);
    const worst = evaluated[0];
    lastClosedLeastProfitableSlotMs = slotMs;

    if (typeof closeTradeBySymbol !== 'function') {
      console.warn(
        '[strategyEngine] closeTradeBySymbol is unavailable; skipping rotation close.'
      );
      return null;
    }

    const closed = await closeTradeBySymbol(
      worst.symbol,
      'close_least_profitable_before_boundary',
      worst.currentPrice
    );

    console.log(
      `[strategyEngine] Pre-boundary rotation closed ${worst.symbol} ` +
        `(pnlPct=${worst.pnlPct.toFixed(2)}%, price=${worst.currentPrice}).`
    );

    return closed;
  } catch (error) {
    console.error(
      '[strategyEngine] Close least profitable before boundary failed:',
      error.message
    );
    return null;
  } finally {
    closeLeastProfitableRunning = false;
  }
}

function scheduleNextCloseLeastProfitable() {
  const intervalMs = getEffectiveBoundaryIntervalMs();
  const leadMs = Math.min(
    getCloseLeastProfitableLeadMs(),
    Math.max(30 * 1000, intervalMs - 30 * 1000)
  );
  const nowMs = Date.now();
  let targetBoundaryMs = nextSlotTimeMs(
    intervalMs,
    lastScheduledCloseLeastSlotMs,
    nowMs
  );

  if (targetBoundaryMs - leadMs - nowMs < 1000) {
    targetBoundaryMs += intervalMs;
  }

  lastScheduledCloseLeastSlotMs = targetBoundaryMs;
  const delayMs = Math.max(250, targetBoundaryMs - leadMs - nowMs);

  const timer = setTimeout(() => {
    scheduleNextCloseLeastProfitable();
    void runCloseLeastProfitableBeforeBoundary({
      scheduledBoundaryMs: targetBoundaryMs
    });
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

    await mapWithConcurrency(
      trades,
      Number(
        config.DISPATCH_CONCURRENCY || DEFAULT_DISPATCH_CONCURRENCY
      ),
      async (trade) => {
        try {
          const [marketData, trailCandles] = await Promise.all([
            getMarketDataSafe(trade.symbol),
            getCandles(trade.symbol, TRAILING_STOP_TF)
          ]);

          const currentPrice = Number(marketData.lastPrice || 0);

          if (currentPrice > 0) {
            await updateTradeFromMarket(
              trade.symbol,
              currentPrice,
              trailCandles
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

  mainnetStartDailyOpenTime = getCurrentDailyOpenTime(Date.now());
  mainnetGateOpenedLogged = false;
  if (isMainnetExecution() && isOpenTradesEnabled() && hasLiveAccountConfig()) {
    console.log(
      `[strategyEngine] Mainnet live-entry gate active: waiting until next 1D candle open (${new Date(mainnetStartDailyOpenTime + BYBIT_TF_MS.D).toISOString()}) before opening new trades.`
    );
  }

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

    if (isCloseLeastProfitableEnabled()) {
      scheduleNextCloseLeastProfitable();
    }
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
  runMtf5mAlignmentScan,
  runCloseLeastProfitableBeforeBoundary
};
