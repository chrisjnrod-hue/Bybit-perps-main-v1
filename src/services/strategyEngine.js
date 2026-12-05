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
  updateTradeFromMarket
} = require('./openTradeTracker');

const { sendTelegramMessage } = require('./telegram');

const {
  formatSummaryTelegramChunks,
  formatMtfAlignmentAlert,
  formatRecommendationTelegram
} = require('./telegramFormatter');

const { buildMarketData } = require('./marketData');
const { setupKeepAlive } = require('./keepalive');

const TIMEFRAMES = ['5', '15', '60', '240', 'D'];
const MTF_TIMEFRAMES = ['5', '15', '60', '240'];

const BYBIT_TF_MS = {
  '5': 5 * 60 * 1000,
  '15': 15 * 60 * 1000,
  '60': 60 * 60 * 1000,
  '240': 4 * 60 * 60 * 1000,
  D: 24 * 60 * 60 * 1000
};

const ROOT_SUMMARY_PREFIX = 'root-summary';
const ALIGNMENT_PREFIX = 'mtf-alignment';
const RECOMMENDATION_PREFIX = 'recommendation';

const MARKET_DATA_CACHE_TTL_MS = Math.max(
  250,
  Number(config.MARKET_DATA_CACHE_TTL_MS || 1000)
);
const GOOD_MARKET_DATA_MAX_AGE_MS = Math.max(
  MARKET_DATA_CACHE_TTL_MS,
  Number(config.GOOD_MARKET_DATA_MAX_AGE_MS || 5 * 60 * 1000)
);
const EVALUATION_DEBOUNCE_MS = Math.max(
  25,
  Number(config.EVALUATION_DEBOUNCE_MS || 75)
);
const TRADE_RANKING_WINDOW_MS = Math.max(
  100,
  Number(config.TRADE_RANKING_WINDOW_MS || 250)
);
const BOUNDARY_SETTLE_BUFFER_MS = 1500;

const SCAN_CONCURRENCY = Math.max(
  1,
  Number(config.SCAN_CONCURRENCY || 20)
);
const EVAL_CONCURRENCY = Math.max(
  1,
  Number(config.EVAL_CONCURRENCY || 16)
);
const UPSERT_CONCURRENCY = Math.max(
  1,
  Number(config.UPSERT_CONCURRENCY || 25)
);

let bootstrapped = false;
let startupReady = false;
let seedingHistory = false;
let batchScanRunning = false;
let boundaryScanRunning = false;
let cleanupRunning = false;
let lastCleanupAt = 0;
let tradeQueueTimer = null;

const symbols = new Set();
const marketDataCache = new Map();
const lastGoodMarketData = new Map();
const pendingEvaluations = new Map();
const deferredSymbols = new Set();
const bufferedKlines = new Map();
const tradeCandidates = new Map();
const activeRoots = new Map();
const evaluatingSymbols = new Set();
const reevaluateSymbols = new Set();
const inFlightSummaryKeys = new Set();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function normalizeEpochMs(raw) {
  const num = Number(raw || 0);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

function normalizeCandleTimestamp(candle) {
  if (!candle) return null;
  return normalizeEpochMs(
    candle.open_time ??
      candle.start ??
      candle.t ??
      candle.timestamp
  );
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const limit = Math.max(1, Math.min(concurrency, items.length));
  const results = new Array(items.length);
  let cursor = 0;

  async function worker() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = await workerFn(items[index], index);
      } catch (error) {
        results[index] = null;
      }
    }
  }

  await Promise.all(Array.from({ length: limit }, () => worker()));
  return results;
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

function hasLiveAccountConfig() {
  return Boolean(
    config.BYBIT_API_KEY &&
      config.BYBIT_API_SECRET &&
      String(config.BYBIT_API_KEY).trim() &&
      String(config.BYBIT_API_SECRET).trim()
  );
}

function isSimulatedTradeAlertsEnabled() {
  if (typeof config.ENABLE_SIMULATED_TRADE_ALERTS === 'boolean') {
    return config.ENABLE_SIMULATED_TRADE_ALERTS;
  }

  const raw = String(config.ENABLE_SIMULATED_TRADE_ALERTS ?? '')
    .trim()
    .toLowerCase();
  if (raw === 'false' || raw === '0' || raw === 'no') {
    return false;
  }

  return true;
}

function dailySignalKey(signal) {
  const cleanSymbol = String(signal.symbol || '').trim().toUpperCase();
  const ts = Number(normalizeEpochMs(signal.dailyCandleTime) || 0);
  return `${cleanSymbol}:${ts}`;
}

function persistentNotificationKey(type, signal) {
  if (type === ALIGNMENT_PREFIX) {
    const flipTf = signal.mtfLatestFlippedBullish || 'none';
    const flipTime = Number(normalizeEpochMs(signal.mtfLatestFlipCandleTime) || 0);
    const flipOpenPrice = Number(signal.mtfLatestFlipOpenPrice || 0);

    return [
      type,
      dailySignalKey(signal),
      flipTf,
      flipTime,
      flipOpenPrice
    ].join(':');
  }

  return `${type}:${dailySignalKey(signal)}`;
}

async function isAlreadySent(key) {
  if (!key) return false;
  if (inFlightSummaryKeys.has(key)) return true;
  return notificationWasSent(key);
}

async function sendTelegramBlock(text, dedupeKey) {
  if (!text) return null;

  return sendTelegramMessage(text, {
    dedupeKey,
    ttlMs: Number(config.TELEGRAM_DEDUPE_TTL_MS || 60000)
  });
}

function mergeMarketDataWithFallback(symbol, raw) {
  const now = Date.now();
  const prevGood = lastGoodMarketData.get(symbol);
  const hasFreshGood =
    prevGood && now - prevGood.updatedAt <= GOOD_MARKET_DATA_MAX_AGE_MS;

  const rawPrice = Number(raw?.lastPrice || raw?.last || 0);
  const rawVolume = Number(raw?.volume24hUsd ?? raw?.turnover24h ?? 0);
  const rawSpread = Number(raw?.spreadPct ?? 0);
  const rawDepth = Number(raw?.topOfBookDepthUsd ?? 0);

  const lastPrice =
    Number.isFinite(rawPrice) && rawPrice > 0
      ? rawPrice
      : hasFreshGood && Number(prevGood.data.lastPrice) > 0
        ? Number(prevGood.data.lastPrice)
        : 0;

  const volume24hUsd =
    Number.isFinite(rawVolume) && rawVolume > 0
      ? rawVolume
      : hasFreshGood && Number(prevGood.data.volume24hUsd) > 0
        ? Number(prevGood.data.volume24hUsd)
        : 0;

  const spreadPct =
    Number.isFinite(rawSpread) && rawSpread > 0
      ? rawSpread
      : hasFreshGood && Number(prevGood.data.spreadPct) > 0
        ? Number(prevGood.data.spreadPct)
        : 0;

  const topOfBookDepthUsd =
    Number.isFinite(rawDepth) && rawDepth > 0
      ? rawDepth
      : hasFreshGood && Number(prevGood.data.topOfBookDepthUsd) > 0
        ? Number(prevGood.data.topOfBookDepthUsd)
        : 0;

  const merged = {
    ...(hasFreshGood ? prevGood.data : {}),
    ...(raw && typeof raw === 'object' ? raw : {}),
    lastPrice,
    volume24hUsd,
    spreadPct,
    topOfBookDepthUsd
  };

  if (lastPrice > 0 && (volume24hUsd > 0 || spreadPct > 0 || topOfBookDepthUsd > 0)) {
    lastGoodMarketData.set(symbol, {
      updatedAt: now,
      data: merged
    });
  }

  return merged;
}

async function getMarketDataCached(symbol) {
  const cached = marketDataCache.get(symbol);

  if (
    cached &&
    Date.now() - cached.cachedAt < MARKET_DATA_CACHE_TTL_MS
  ) {
    return mergeMarketDataWithFallback(symbol, cached.data);
  }

  const raw = await buildMarketData(symbol);
  const merged = mergeMarketDataWithFallback(symbol, raw);

  if (Number(merged?.volume24hUsd || 0) > 0 || Number(merged?.lastPrice || 0) > 0) {
    marketDataCache.set(symbol, {
      cachedAt: Date.now(),
      data: merged
    });
  } else {
    marketDataCache.delete(symbol);
  }

  return merged;
}

async function getCandles(symbol, timeframe) {
  return getLatestCandles(symbol, timeframe, 200);
}

async function getDailyRoot(symbol) {
  const [dailyCandles, marketData] = await Promise.all([
    getCandles(symbol, 'D'),
    getMarketDataCached(symbol)
  ]);

  if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
    return null;
  }

  const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
  const dailyCandleTime = normalizeCandleTimestamp(latestDailyCandle);

  const root = detectDailyRootSignal(dailyCandles, {
    symbol,
    lastPrice: marketData?.lastPrice
  });

  return {
    root: root
      ? {
          ...root,
          symbol,
          dailyCandleTime:
            normalizeEpochMs(root.dailyCandleTime) || dailyCandleTime
        }
      : null,
    dailyCandleTime,
    dailyCandles,
    marketData
  };
}

/*
 * Restore roots already recorded for the currently stored daily candle.
 * This only restores monitoring state; it does not filter which symbols
 * are scanned for current 1D criteria.
 */
async function getPersistedRootsForCurrentDailyCandles(symbolList) {
  if (!Array.isArray(symbolList) || symbolList.length === 0) {
    return new Map();
  }

  try {
    const result = await query(
      `
      SELECT DISTINCT ON (s.symbol)
        s.symbol,
        s.daily_candle_time,
        s.reason,
        latest.latest_daily_open_time
      FROM signals s
      JOIN (
        SELECT symbol, MAX(open_time) AS latest_daily_open_time
        FROM klines
        WHERE timeframe = 'D'
          AND symbol = ANY($1::text[])
        GROUP BY symbol
      ) latest
        ON latest.symbol = s.symbol
      WHERE s.timeframe = 'D'
      ORDER BY s.symbol, s.daily_candle_time DESC
      `,
      [symbolList]
    );

    const restored = new Map();
    for (const row of result.rows) {
      const signalTs = normalizeEpochMs(row.daily_candle_time);
      const latestTs = normalizeEpochMs(row.latest_daily_open_time);
      if (signalTs !== null && latestTs !== null && signalTs === latestTs) {
        restored.set(row.symbol, {
          symbol: row.symbol,
          dailyCandleTime: signalTs,
          reason: row.reason || 'Previously recorded 1D root'
        });
      }
    }

    return restored;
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
    mtfLatestFlippedBullish: signal.mtfLatestFlippedBullish,
    mtfLatestFlipCandleTime: signal.mtfLatestFlipCandleTime,
    mtfLatestFlipOpenPrice: signal.mtfLatestFlipOpenPrice,
    price: Number(signal.price || marketData.lastPrice || 0),
    volume24h: Number(marketData.volume24hUsd || 0),
    spreadPct: Number(marketData.spreadPct || 0),
    liquidity: signal.liquidity?.valid ? 'valid' : 'invalid',
    trailingStop: 'higher_lows or close below 14MA',
    takeProfit: `${Number(config.DEFAULT_TP_PERCENT || 3)}%`,
    action: signal.decision === 'accept' ? 'open' : 'monitor'
  };
}

function shouldEmitMtfAlignmentAlert(signal) {
  if (!signal?.symbol) return false;

  const aligned =
    signal.mtfAligned === true &&
    signal.mtfStatus === 'bullish';

  if (!aligned) return false;

  // Strict MTF alignment alert:
  // All MTF TFs must be bullish, and the single last TF/candle to flip
  // must have closed negative on the previous MACD candle and flipped
  // positive at open price on the current candle.
  return (
    signal.mtfAlignmentFlip === true &&
    Boolean(signal.mtfLatestFlippedBullish) &&
    Number(signal.mtfLatestFlipCandleTime) > 0 &&
    Number(signal.mtfLatestFlipOpenPrice) > 0
  );
}

async function maybeSendAlignmentAlert(signal, marketData) {
  if (!shouldEmitMtfAlignmentAlert(signal)) {
    if (signal?.mtfAligned === true || signal?.mtfStatus === 'bullish') {
      console.log(
        `[strategyEngine][MTF_Diag] ${signal.symbol} aligned without alert emission: ` +
          `status=${signal.mtfStatus}, alignmentFlip=${signal.mtfAlignmentFlip}, ` +
          `latestFlippedTf=${signal.mtfLatestFlippedBullish || 'none'}, ` +
          `flipTime=${signal.mtfLatestFlipCandleTime || 0}, ` +
          `flipOpen=${signal.mtfLatestFlipOpenPrice || 0}`
      );
    }
    return false;
  }

  const key = persistentNotificationKey(ALIGNMENT_PREFIX, signal);

  if (await isAlreadySent(key)) {
    return false;
  }

  inFlightSummaryKeys.add(key);

  try {
    const result = await sendTelegramBlock(
      formatMtfAlignmentAlert(alertData(signal, marketData)),
      key
    );

    if (!result) return false;

    await markNotificationSent(
      key,
      signal.symbol,
      normalizeEpochMs(signal.dailyCandleTime),
      signal.reason
    );

    return true;
  } finally {
    inFlightSummaryKeys.delete(key);
  }
}

function queueTradeCandidate(signal, marketData) {
  const market = {
    volume24hUsd: Number(marketData?.volume24hUsd || 0),
    spreadPct: Number(marketData?.spreadPct ?? 0.02),
    topOfBookDepthUsd: Number(marketData?.topOfBookDepthUsd || 0)
  };

  const eligibility = shouldOpenTrade(signal, market);
  if (!eligibility.open) {
    if (signal?.decision === 'accept' || signal?.mtfAligned === true) {
      console.log(
        `[strategyEngine] Candidate ${signal.symbol} filtered at queue stage: ${eligibility.reason || 'not eligible'}.`
      );
    }
    return;
  }

  const key = dailySignalKey(signal);
  tradeCandidates.set(key, {
    signal,
    marketData,
    market
  });

  if (tradeQueueTimer) return;

  tradeQueueTimer = setTimeout(() => {
    tradeQueueTimer = null;
    void flushTradeCandidateQueue();
  }, TRADE_RANKING_WINDOW_MS);
}

async function flushTradeCandidateQueue() {
  const candidates = rankTradeCandidates([...tradeCandidates.values()]);
  tradeCandidates.clear();

  const liveMode = hasLiveAccountConfig();
  const simulatedMode = !liveMode && isSimulatedTradeAlertsEnabled();

  if (!liveMode && !simulatedMode) {
    return;
  }

  for (const candidate of candidates) {
    const { signal, market } = candidate;
    const key = persistentNotificationKey(RECOMMENDATION_PREFIX, signal);

    try {
      if (await isAlreadySent(key)) {
        continue;
      }

      const openCount = await countOpenTrades();
      const maxOpenTrades = Number(config.MAX_OPEN_TRADES || 3);
      if (openCount >= maxOpenTrades) {
        console.log(
          `[strategyEngine] Trade candidate queue stopped: open trades (${openCount}) >= MAX_OPEN_TRADES (${maxOpenTrades}).`
        );
        break;
      }

      const eligibility = shouldOpenTrade(signal, market);
      if (!eligibility.open) {
        console.log(
          `[strategyEngine] Trade candidate ${signal.symbol} not eligible: ${eligibility.reason || 'criteria not met'}.`
        );
        continue;
      }

      const plan = buildTradePlan(signal, market);
      let savedTrade = null;

      if (liveMode) {
        savedTrade = await ensureTradeFromSignal(signal, plan);
        if (!savedTrade) continue;
      }

      inFlightSummaryKeys.add(key);

      try {
        const result = await sendTelegramBlock(
          formatRecommendationTelegram({
            symbol: signal.symbol,
            action: liveMode ? 'open' : 'simulated',
            simulated: simulatedMode,
            tvScore: signal.tvScore,
            tvScoreAvailable: signal.tvScoreAvailable,
            tvScorePercent: signal.tvScorePercent,
            tvScoreLabel: signal.tvScoreLabel,
            customScore: signal.customScore,
            customScoreLabel: signal.customScoreLabel,
            mtfStatus: signal.mtfStatus,
            mtfValues: signal.mtfValues,
            liquidity: signal.liquidity?.valid ? 'valid' : 'invalid',
            reason: signal.reason,
            plan
          }),
          key
        );

        if (result) {
          await markNotificationSent(
            key,
            signal.symbol,
            normalizeEpochMs(signal.dailyCandleTime),
            signal.reason
          );
        }
      } finally {
        inFlightSummaryKeys.delete(key);
      }
    } catch (error) {
      inFlightSummaryKeys.delete(key);
      console.error(
        `Trade candidate processing failed for ${signal.symbol}:`,
        error.message
      );
    }

    if (config.TELEGRAM_SEND_DELAY_MS > 0) {
      await delay(config.TELEGRAM_SEND_DELAY_MS);
    }
  }
}

async function evaluateSymbol(
  symbol,
  { sendAlerts = true, discoveredRoot = null } = {}
) {
  if (evaluatingSymbols.has(symbol)) {
    reevaluateSymbols.add(symbol);
    return null;
  }

  evaluatingSymbols.add(symbol);

  try {
    // Fetch all timeframes and market data in parallel for minimum latency.
    const [dailyCandles, marketData, ...mtfResults] = await Promise.all([
      getCandles(symbol, 'D'),
      getMarketDataCached(symbol),
      ...MTF_TIMEFRAMES.map((tf) => getCandles(symbol, tf))
    ]);

    if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
      return null;
    }

    const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
    const dailyCandleTime = normalizeCandleTimestamp(latestDailyCandle);

    const detectedRoot = detectDailyRootSignal(dailyCandles, {
      symbol,
      lastPrice: marketData?.lastPrice
    });

    let activeRoot = activeRoots.get(symbol);

    // A root is valid only for the daily candle on which it was found.
    if (
      activeRoot &&
      normalizeEpochMs(activeRoot.dailyCandleTime) !== dailyCandleTime
    ) {
      activeRoots.delete(symbol);
      marketDataCache.delete(symbol);
      activeRoot = null;
    }

    const discoveredRootTime = normalizeEpochMs(
      discoveredRoot?.dailyCandleTime
    );
    const suppliedRootMatchesDailyCandle =
      discoveredRoot &&
      discoveredRootTime !== null &&
      discoveredRootTime === dailyCandleTime;

    let candidateRoot = activeRoot;

    if (!candidateRoot && suppliedRootMatchesDailyCandle) {
      candidateRoot = {
        dailyCandleTime,
        root: discoveredRoot.root || {
          symbol,
          dailyCandleTime,
          reason: discoveredRoot.reason
        }
      };

      activeRoots.set(symbol, candidateRoot);
    }

    if (!candidateRoot && detectedRoot) {
      candidateRoot = {
        dailyCandleTime,
        root: {
          ...detectedRoot,
          symbol,
          dailyCandleTime:
            normalizeEpochMs(detectedRoot.dailyCandleTime) || dailyCandleTime
        }
      };

      activeRoots.set(symbol, candidateRoot);
    }

    if (!candidateRoot) {
      return null;
    }

    const mtfCandles = {};
    MTF_TIMEFRAMES.forEach((timeframe, idx) => {
      mtfCandles[timeframe] = mtfResults[idx] || [];
    });

    let signal = null;

    try {
      signal = await evaluateSignal(
        symbol,
        {
          ...mtfCandles,
          D: dailyCandles
        },
        marketData,
        {
          monitorActiveRoot: true,
          activeRootDailyCandleTime: candidateRoot.dailyCandleTime,
          activeRootReason: candidateRoot.root.reason
        }
      );
    } catch (error) {
      console.error(
        `Signal evaluation failed for ${symbol}:`,
        error.message
      );
      return null;
    }

    if (!signal) return null;

    if (sendAlerts) {
      await maybeSendAlignmentAlert(signal, marketData);

      if (hasLiveAccountConfig() || isSimulatedTradeAlertsEnabled()) {
        queueTradeCandidate(signal, marketData);
      }
    }

    return {
      root: candidateRoot.root,
      signal,
      marketData
    };
  } finally {
    evaluatingSymbols.delete(symbol);

    if (reevaluateSymbols.has(symbol)) {
      reevaluateSymbols.delete(symbol);
      scheduleSymbolEvaluation(symbol);
    }
  }
}

function normalizeWsCandle(msg) {
  const candle = msg?.data?.[0] || msg?.data;
  if (!candle) return null;

  const openTime = normalizeCandleTimestamp(candle);

  return {
    open_time: openTime || 0,
    open: Number(candle.open || candle.o || 0),
    high: Number(candle.high || candle.h || 0),
    low: Number(candle.low || candle.l || 0),
    close: Number(candle.close || candle.c || 0),
    volume: Number(candle.volume || candle.v || 0)
  };
}

function parseKlineTopic(topic) {
  const parts = String(topic || '').split('.');
  if (parts.length < 3 || parts[0] !== 'kline') return null;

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

  const candle = normalizeWsCandle(msg);
  if (!candle?.open_time) return;

  const bufferKey = `${details.symbol}:${details.timeframe}`;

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

    return;
  }

  try {
    await saveKline(details.symbol, details.timeframe, candle);

    scheduleSymbolEvaluation(details.symbol);

    if (details.timeframe === 'D') {
      void syncOpenTradesFromMarket();
    }
  } catch (error) {
    console.error(
      `Failed to store WS candle for ${details.symbol}:`,
      error
    );
  }
}

function scheduleSymbolEvaluation(symbol) {
  if (!symbol) return;

  const oldTimer = pendingEvaluations.get(symbol);
  if (oldTimer) clearTimeout(oldTimer);

  const timer = setTimeout(() => {
    pendingEvaluations.delete(symbol);
    void processSymbol(symbol);
  }, EVALUATION_DEBOUNCE_MS);

  pendingEvaluations.set(symbol, timer);
}

async function processSymbol(symbol) {
  if (!startupReady || batchScanRunning) {
    deferredSymbols.add(symbol);
    return;
  }

  try {
    await evaluateSymbol(symbol);
  } catch (error) {
    console.error(
      `Signal evaluation failed for ${symbol}:`,
      error
    );
  }
}

function handleMarketUpdate(symbol) {
  if (!symbol) return;

  marketDataCache.delete(symbol);
  scheduleSymbolEvaluation(symbol);
}

/*
 * fetchAllSymbols() provides the complete Bybit active linear USDT perpetual
 * universe without any secondary symbol filters.
 */
async function discoverSymbols() {
  const instruments = await fetchAllSymbols();

  const normalized = [];
  const seen = new Set();

  for (const instrument of instruments) {
    const symbol = String(instrument?.symbol || '')
      .trim()
      .toUpperCase();

    if (!symbol || seen.has(symbol)) continue;
    seen.add(symbol);
    normalized.push({
      symbol,
      base: instrument.base || symbol.replace(/USDT(\.P)?$/i, ''),
      quote: instrument.quote || 'USDT'
    });
  }

  await mapWithConcurrency(
    normalized,
    UPSERT_CONCURRENCY,
    async (item) => {
      await upsertSymbol(item.symbol, item.base, item.quote, 'active');
      symbols.add(item.symbol);
    }
  );

  if (symbols.size === 0) {
    throw new Error(
      'No eligible symbols returned by fetchAllSymbols().'
    );
  }

  console.log(
    `[strategyEngine] Loaded ${symbols.size} eligible symbols for scanning.`
  );

  return [...symbols];
}

async function seedHistoricalCandles(symbolList) {
  const requestedLimit = Number(config.SEED_KLINES_LIMIT || 120);
  const limit = Math.max(27, Math.min(200, requestedLimit));
  const concurrency = Math.max(
    1,
    Number(config.SEED_CONCURRENCY || 8)
  );

  await mapWithConcurrency(
    symbolList,
    concurrency,
    async (symbol) => {
      await Promise.all(
        TIMEFRAMES.map(async (timeframe) => {
          try {
            const candles = await fetchKlines(symbol, timeframe, limit);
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
    }
  );
}

function rootSummaryKey(root) {
  return persistentNotificationKey(ROOT_SUMMARY_PREFIX, root);
}

async function sendSummaryChunksAndMark(unseenRoots, scanType, batchKey) {
  const chunks = formatSummaryTelegramChunks(unseenRoots);
  if (!Array.isArray(chunks) || chunks.length === 0) {
    console.warn(
      `[strategyEngine] formatSummaryTelegramChunks returned 0 chunks for ${unseenRoots.length} root(s) (${scanType}).`
    );
    return [];
  }

  let allChunksSent = true;

  for (let index = 0; index < chunks.length; index++) {
    const result = await sendTelegramBlock(
      chunks[index],
      `${batchKey}:chunk:${index}`
    );

    if (!result) {
      allChunksSent = false;
      console.warn(
        `[strategyEngine] Summary chunk ${index + 1}/${chunks.length} failed/suppressed (${scanType}).`
      );
    }

    if (config.TELEGRAM_SEND_DELAY_MS > 0) {
      await delay(config.TELEGRAM_SEND_DELAY_MS);
    }
  }

  if (!allChunksSent) return [];

  await Promise.all(
    unseenRoots.map((root) =>
      markNotificationSent(
        root.summaryKey,
        root.symbol,
        normalizeEpochMs(root.dailyCandleTime),
        root.reason
      )
    )
  );

  return unseenRoots;
}

async function sendRootSummary(roots, scanType) {
  const dedupedByKey = new Map();

  for (const root of roots || []) {
    const key = rootSummaryKey(root);

    if (!dedupedByKey.has(key)) {
      dedupedByKey.set(key, {
        ...root,
        summaryKey: key
      });
    }
  }

  const summaryRoots = [...dedupedByKey.values()];

  if (scanType === 'startup') {
    if (summaryRoots.length === 0) {
      console.log(
        '[strategyEngine] Startup summary skipped: 0 current-criteria 1D roots matched.'
      );
      return [];
    }

    const unseenStartupRoots = [];

    for (const root of summaryRoots) {
      if (!(await isAlreadySent(root.summaryKey))) {
        unseenStartupRoots.push(root);
        inFlightSummaryKeys.add(root.summaryKey);
      }
    }

    if (unseenStartupRoots.length === 0) {
      console.log(
        `[strategyEngine] Startup summary skipped: all ${summaryRoots.length} root(s) were already notified for this daily candle.`
      );
      return [];
    }

    console.log(
      `[strategyEngine] Sending startup summary for ${unseenStartupRoots.length} unseen root(s)...`
    );

    try {
      const batchKey = `${scanType}:${Date.now()}`;

      return await sendSummaryChunksAndMark(
        unseenStartupRoots,
        scanType,
        batchKey
      );
    } finally {
      for (const root of unseenStartupRoots) {
        inFlightSummaryKeys.delete(root.summaryKey);
      }
    }
  }

  if (scanType === 'boundary') {
    const newlyDiscoveredRoots =
      summaryRoots.filter(root =>
        root.newlyDiscovered === true
      );

    if (newlyDiscoveredRoots.length === 0) {
      console.log(
        '[strategyEngine] Boundary root summary skipped: no newly discovered 1D roots.'
      );
      return [];
    }

    const unseenRoots = [];

    for (const root of newlyDiscoveredRoots) {
      if (!(await isAlreadySent(root.summaryKey))) {
        unseenRoots.push(root);
        inFlightSummaryKeys.add(root.summaryKey);
      }
    }

    if (unseenRoots.length === 0) {
      console.log(
        '[strategyEngine] Boundary root summary skipped: all newly discovered roots were already notified.'
      );
      return [];
    }

    try {
      const batchKey =
        `${scanType}:${unseenRoots
          .map(root => root.summaryKey)
          .join('|')}`;

      return await sendSummaryChunksAndMark(
        unseenRoots,
        scanType,
        batchKey
      );
    } finally {
      for (const root of unseenRoots) {
        inFlightSummaryKeys.delete(root.summaryKey);
      }
    }
  }

  const unseenRoots = [];

  for (const root of summaryRoots) {
    if (!(await isAlreadySent(root.summaryKey))) {
      unseenRoots.push(root);
      inFlightSummaryKeys.add(root.summaryKey);
    }
  }

  if (unseenRoots.length === 0) {
    return [];
  }

  try {
    const batchKey =
      `${scanType}:${unseenRoots
        .map(root => root.summaryKey)
        .join('|')}`;

    return await sendSummaryChunksAndMark(
      unseenRoots,
      scanType,
      batchKey
    );
  } finally {
    for (const root of unseenRoots) {
      inFlightSummaryKeys.delete(root.summaryKey);
    }
  }
}

/*
 * Check every discovered symbol in parallel for the current 1D root criteria:
 * - positiveFlip, OR
 * - openAndPriceAboveMa7.
 *
 * No symbol filters are applied here; every symbol in symbolList is scanned.
 */
async function collectCurrentRoots(symbolList) {
  let checked = 0;
  let macdFlipMatches = 0;
  let maMatches = 0;
  let errors = 0;

  const persistedRoots =
    await getPersistedRootsForCurrentDailyCandles(symbolList);

  const scanned = await mapWithConcurrency(
    symbolList,
    SCAN_CONCURRENCY,
    async (symbol) => {
      checked += 1;

      try {
        const result = await getDailyRoot(symbol);
        if (!result) return null;

        const activeRoot = activeRoots.get(symbol);

        if (
          activeRoot &&
          normalizeEpochMs(activeRoot.dailyCandleTime) !==
            result.dailyCandleTime
        ) {
          activeRoots.delete(symbol);
        }

        const currentRoot = result.root;
        const persistedRoot = persistedRoots.get(symbol);

        const persistedMatchesDailyCandle =
          persistedRoot &&
          normalizeEpochMs(persistedRoot.dailyCandleTime) !== null &&
          normalizeEpochMs(persistedRoot.dailyCandleTime) ===
            result.dailyCandleTime;

        const activeMatchesDailyCandle =
          activeRoot &&
          normalizeEpochMs(activeRoot.dailyCandleTime) !== null &&
          normalizeEpochMs(activeRoot.dailyCandleTime) ===
            result.dailyCandleTime;

        if (currentRoot) {
          if (currentRoot.positiveFlip) macdFlipMatches += 1;
          if (currentRoot.openAndPriceAboveMa7) maMatches += 1;
        }

        const rootToMonitor =
          (activeMatchesDailyCandle && activeRoot.root) ||
          currentRoot ||
          (persistedMatchesDailyCandle
            ? {
                symbol,
                dailyCandleTime: result.dailyCandleTime,
                reason: persistedRoot.reason
              }
            : null);

        if (!rootToMonitor) return null;

        const alreadyKnown =
          Boolean(activeMatchesDailyCandle) ||
          Boolean(persistedMatchesDailyCandle);

        return {
          symbol,
          dailyCandleTime: result.dailyCandleTime,
          reason: rootToMonitor.reason,
          root: rootToMonitor,
          currentCriteriaMatched: Boolean(currentRoot),
          newlyDiscovered: Boolean(currentRoot) && !alreadyKnown
        };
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
      `uniqueRoots=${roots.length}, ` +
      `MACD-flip=${macdFlipMatches}, above-7MA=${maMatches}, errors=${errors}.`
  );

  return roots;
}

async function dispatchRoots(roots) {
  await mapWithConcurrency(
    roots,
    EVAL_CONCURRENCY,
    async (root) => {
      try {
        await evaluateSymbol(root.symbol, {
          discoveredRoot: root
        });
      } catch (error) {
        console.error(
          `MTF evaluation failed for ${root.symbol}:`,
          error.message
        );
      }
    }
  );
}

function currentCriteriaRoots(roots) {
  return (roots || []).filter((root) => root.currentCriteriaMatched);
}

async function runInitialScan(symbolList) {
  batchScanRunning = true;

  try {
    const roots = await collectCurrentRoots(symbolList);
    const matched = currentCriteriaRoots(roots);

    console.log(
      `[strategyEngine] Initial scan summary candidates=${matched.length} ` +
      `(totalActiveRoots=${roots.length}, ` +
      `liveAccount=${hasLiveAccountConfig()}, ` +
      `simulatedAlerts=${isSimulatedTradeAlertsEnabled()}).`
    );

    // Send the complete startup root block before MTF evaluation/alerts.
    await sendRootSummary(matched, 'startup');
    await dispatchRoots(roots);
  } finally {
    batchScanRunning = false;
  }
}

async function runBoundaryScan() {
  if (boundaryScanRunning) return;

  boundaryScanRunning = true;
  batchScanRunning = true;

  try {
    marketDataCache.clear();

    const roots = await collectCurrentRoots([...symbols]);
    const newlyDiscoveredRoots = currentCriteriaRoots(roots).filter(
      root => root.newlyDiscovered === true
    );

    // Boundary root updates are separate from instant MTF alerts.
    await sendRootSummary(newlyDiscoveredRoots, 'boundary');
    await dispatchRoots(roots);
  } catch (error) {
    console.error('Boundary scan failed:', error);
  } finally {
    batchScanRunning = false;
    boundaryScanRunning = false;
    await drainDeferredSymbols();
  }
}

async function drainDeferredSymbols() {
  if (
    !startupReady ||
    batchScanRunning ||
    deferredSymbols.size === 0
  ) {
    return;
  }

  const pending = [...deferredSymbols];
  deferredSymbols.clear();

  await mapWithConcurrency(
    pending,
    EVAL_CONCURRENCY,
    async (symbol) => {
      await processSymbol(symbol);
    }
  );
}

function resolveBoundaryScanIntervalMs() {
  const configuredMs = Number(
    config.BOUNDARY_SCAN_INTERVAL_MS ||
    15 * 60 * 1000
  );

  return Math.max(
    1000,
    Number.isFinite(configuredMs)
      ? configuredMs
      : 15 * 60 * 1000
  );
}

function nextWallClockBoundaryDelayMs() {
  const intervalMs = resolveBoundaryScanIntervalMs();
  const now = Date.now();
  const remainder = now % intervalMs;

  if (remainder === 0) {
    return intervalMs + BOUNDARY_SETTLE_BUFFER_MS;
  }

  return Math.max(
    250,
    intervalMs - remainder + BOUNDARY_SETTLE_BUFFER_MS
  );
}

function scheduleNextBoundary() {
  const timer = setTimeout(async () => {
    await runBoundaryScan();
    scheduleNextBoundary();
  }, nextWallClockBoundaryDelayMs());

  timer.unref?.();
}

function nextWallClockBoundaryDelayMs(timeframe = '15') {
  const intervalMs =
    BYBIT_TF_MS[String(timeframe)] || BYBIT_TF_MS['15'];

  const now = Date.now();
  const remainder = now % intervalMs;

  if (remainder === 0) {
    return intervalMs + BOUNDARY_SETTLE_BUFFER_MS;
  }

  const nextBoundary = now + (intervalMs - remainder);

  return Math.max(
    250,
    nextBoundary - now + BOUNDARY_SETTLE_BUFFER_MS
  );
}

function scheduleNextBoundary() {
  const timeframe = resolveBoundaryScanTimeframe();

  const timer = setTimeout(async () => {
    await runBoundaryScan();
    scheduleNextBoundary();
  }, nextWallClockBoundaryDelayMs(timeframe));

  timer.unref?.();
}

async function performDailyCleanup() {
  if (cleanupRunning) return;

  const interval = Number(
    config.DAILY_CLEANUP_INTERVAL_MS || 24 * 60 * 60 * 1000
  );

  if (Date.now() - lastCleanupAt < interval) return;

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
  const trades = await listOpenTrades();
  const tradesBySymbol = new Map();

  for (const trade of trades) {
    if (!trade?.symbol) continue;
    const list = tradesBySymbol.get(trade.symbol) || [];
    list.push(trade);
    tradesBySymbol.set(trade.symbol, list);
  }

  await mapWithConcurrency(
    [...tradesBySymbol.entries()],
    EVAL_CONCURRENCY,
    async ([symbol, symbolTrades]) => {
      try {
        const [marketData, dailyCandles] = await Promise.all([
          getMarketDataCached(symbol),
          getCandles(symbol, 'D')
        ]);

        const currentPrice = Number(marketData.lastPrice || 0);

        if (currentPrice > 0) {
          await updateTradeFromMarket(
            symbol,
            currentPrice,
            dailyCandles,
            symbolTrades
          );
        }
      } catch (error) {
        console.error(
          `Open-trade sync failed for ${symbol}:`,
          error.message
        );
      }
    }
  );
}

async function replayBufferedKlines() {
  const buffered = [...bufferedKlines.values()];
  bufferedKlines.clear();

  await mapWithConcurrency(
    buffered,
    UPSERT_CONCURRENCY,
    async (item) => {
      await saveKline(item.symbol, item.timeframe, item.candle);
    }
  );
}

async function waitForWebSocketSnapshots(timeoutMs) {
  const wait = Math.max(0, Number(timeoutMs || 0));
  if (wait > 0) await delay(wait);
}

async function bootstrapStrategy() {
  if (bootstrapped) return;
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

  if (isBoundaryScanEnabled()) {
    scheduleNextBoundary();
  }
}

module.exports = {
  bootstrapStrategy,
  performDailyCleanup,
  evaluateAndDispatchSymbol: evaluateSymbol,
  syncOpenTradesFromMarket,
  runBoundaryScan
};
