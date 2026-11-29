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

const MARKET_DATA_CACHE_TTL_MS = Number(
  config.MARKET_DATA_CACHE_TTL_MS || 500
);
const EVALUATION_DEBOUNCE_MS = Number(
  config.EVALUATION_DEBOUNCE_MS || 300
);
const FAST_EVALUATION_DEBOUNCE_MS = Math.max(
  20,
  Number(
    config.FAST_EVALUATION_DEBOUNCE_MS ||
      Math.min(EVALUATION_DEBOUNCE_MS, 75)
  )
);
const TRADE_RANKING_WINDOW_MS = Number(
  config.TRADE_RANKING_WINDOW_MS || 1000
);
const FAST_TRADE_WINDOW_MS = Math.max(
  0,
  Number(
    config.FAST_TRADE_WINDOW_MS ||
      Math.min(TRADE_RANKING_WINDOW_MS, 150)
  )
);
const ALIGNMENT_FLUSH_WINDOW_MS = Math.max(
  50,
  Number(config.ALIGNMENT_FLUSH_WINDOW_MS || FAST_TRADE_WINDOW_MS + 50)
);
const BOUNDARY_SETTLE_BUFFER_MS = 1500;
const ROOT_SCAN_CONCURRENCY = Math.max(
  1,
  Number(config.ROOT_SCAN_CONCURRENCY || 10)
);
const EVAL_CONCURRENCY = Math.max(
  1,
  Number(config.EVAL_CONCURRENCY || 8)
);

let bootstrapped = false;
let startupReady = false;
let seedingHistory = false;
let batchScanRunning = false;
let boundaryScanRunning = false;
let cleanupRunning = false;
let lastCleanupAt = 0;
let tradeQueueTimer = null;
let alignmentQueueTimer = null;
let dispatchFlushChain = Promise.resolve();

const symbols = new Set();
const marketDataCache = new Map();
const pendingEvaluations = new Map();
const deferredSymbols = new Set();
const bufferedKlines = new Map();
const tradeCandidates = new Map();
const pendingAlignmentAlerts = new Map();
const activeRoots = new Map();
const evaluatingSymbols = new Set();
const pendingReevalSymbols = new Set();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  const list = Array.isArray(items) ? items : [];
  if (list.length === 0) return [];

  const limit = Math.max(1, Math.min(concurrency, list.length));
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) return;
      results[idx] = await workerFn(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, runWorker));
  return results;
}

function isBoundaryScanEnabled() {
  if (typeof config.ENABLE_BOUNDARY_SCAN === 'boolean') {
    return config.ENABLE_BOUNDARY_SCAN;
  }

  return String(config.ENABLE_BOUNDARY_SCAN || '')
    .trim()
    .toLowerCase() === 'true';
}

function hasLiveAccountConfig() {
  return Boolean(
    config.BYBIT_API_KEY &&
      config.BYBIT_API_SECRET &&
      String(config.BYBIT_API_KEY).trim() &&
      String(config.BYBIT_API_SECRET).trim()
  );
}

function isLiveTradingEnabled() {
  return config.ENABLE_OPEN_TRADES === true && hasLiveAccountConfig();
}

function isSimulatedTradeModeEnabled() {
  if (typeof config.SIMULATED_TRADES_ENABLED === 'boolean') {
    return config.SIMULATED_TRADES_ENABLED;
  }

  if (typeof config.SIMULATED_TRADES_ENABLED !== 'undefined') {
    return String(config.SIMULATED_TRADES_ENABLED)
      .trim()
      .toLowerCase() === 'true';
  }

  // Default to simulated mode whenever live order execution is not active
  return !isLiveTradingEnabled();
}

function canProcessTradeRecommendations() {
  return isLiveTradingEnabled() || isSimulatedTradeModeEnabled();
}

function dailySignalKey(signal) {
  return `${signal.symbol}:${Number(signal.dailyCandleTime || 0)}`;
}

function persistentNotificationKey(type, signal) {
  if (type === ALIGNMENT_PREFIX) {
    const flipTf = signal.mtfLatestFlippedBullish || 'none';
    const flipTime = Number(signal.mtfLatestFlipCandleTime || 0);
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

async function sendTelegramBlock(text, dedupeKey) {
  if (!text) return null;

  return sendTelegramMessage(text, {
    dedupeKey,
    ttlMs: Number(config.TELEGRAM_DEDUPE_TTL_MS || 60000)
  });
}

async function getMarketDataCached(symbol) {
  const cached = marketDataCache.get(symbol);

  if (
    cached &&
    Date.now() - cached.cachedAt < MARKET_DATA_CACHE_TTL_MS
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
  const dailyCandleTime =
    Number(latestDailyCandle?.open_time || 0) || null;

  const root = detectDailyRootSignal(dailyCandles, {
    symbol,
    lastPrice: marketData.lastPrice
  });

  return {
    root: root ? { ...root, symbol } : null,
    dailyCandleTime,
    dailyCandles,
    marketData
  };
}

async function getPersistedRootsForCurrentDailyCandles(symbolList) {
  if (!Array.isArray(symbolList) || symbolList.length === 0) {
    return new Map();
  }

  try {
    const result = await query(
      `
      SELECT s.symbol, s.daily_candle_time, s.reason
      FROM signals s
      JOIN (
        SELECT symbol, MAX(open_time) AS daily_candle_time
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
  const simulated = !isLiveTradingEnabled();

  return {
    symbol: signal.symbol,
    time: new Date().toISOString(),
    decision: signal.decision,
    mode: simulated ? 'simulated' : 'live',
    simulated,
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
    action:
      signal.decision === 'accept'
        ? simulated
          ? 'simulate'
          : 'open'
        : 'monitor'
  };
}

function shouldEmitMtfAlignmentAlert(
  signal,
  rootDiscovered = false
) {
  if (!signal?.symbol) return false;

  const aligned =
    signal.mtfAligned === true &&
    signal.mtfStatus === 'bullish';

  if (!aligned) return false;

  if (rootDiscovered) return true;

  return (
    signal.mtfAlignmentFlip === true &&
    Boolean(signal.mtfLatestFlippedBullish) &&
    Number(signal.mtfLatestFlipCandleTime) > 0 &&
    Number(signal.mtfLatestFlipOpenPrice) > 0
  );
}

function scheduleOrderedDispatch(windowMs = FAST_TRADE_WINDOW_MS) {
  if (batchScanRunning) return;

  if (!tradeQueueTimer) {
    tradeQueueTimer = setTimeout(() => {
      tradeQueueTimer = null;
      dispatchFlushChain = dispatchFlushChain
        .then(() => flushOrderedAlerts())
        .catch((err) => {
          console.error(
            '[strategyEngine] Ordered alert flush failed:',
            err.message
          );
        });
    }, Math.max(0, Number(windowMs || 0)));
  }

  // Backup timer ensures alignment alerts never stall if no trade candidate was queued
  if (!alignmentQueueTimer) {
    alignmentQueueTimer = setTimeout(() => {
      alignmentQueueTimer = null;
      if (tradeQueueTimer) return;
      dispatchFlushChain = dispatchFlushChain
        .then(() => flushOrderedAlerts())
        .catch((err) => {
          console.error(
            '[strategyEngine] Alignment fallback flush failed:',
            err.message
          );
        });
    }, ALIGNMENT_FLUSH_WINDOW_MS);
  }
}

function clearDispatchTimers() {
  if (tradeQueueTimer) {
    clearTimeout(tradeQueueTimer);
    tradeQueueTimer = null;
  }
  if (alignmentQueueTimer) {
    clearTimeout(alignmentQueueTimer);
    alignmentQueueTimer = null;
  }
}

function queueAlignmentAlert(
  signal,
  marketData,
  rootDiscovered = false
) {
  if (!shouldEmitMtfAlignmentAlert(signal, rootDiscovered)) {
    return;
  }

  const key = persistentNotificationKey(ALIGNMENT_PREFIX, signal);

  pendingAlignmentAlerts.set(key, {
    key,
    signal,
    marketData,
    rootDiscovered
  });

  scheduleOrderedDispatch(
    signal.mtfAlignmentFlip === true
      ? FAST_TRADE_WINDOW_MS
      : TRADE_RANKING_WINDOW_MS
  );
}

function queueTradeCandidate(signal, marketData) {
  if (!canProcessTradeRecommendations()) return;

  const market = {
    volume24hUsd: Number(marketData?.volume24hUsd || 0),
    spreadPct: Number(marketData?.spreadPct ?? 0.02),
    topOfBookDepthUsd: Number(marketData?.topOfBookDepthUsd || 0)
  };

  const eligibility = shouldOpenTrade(signal, market);
  if (!eligibility.open) return;

  const key = dailySignalKey(signal);
  tradeCandidates.set(key, {
    signal,
    marketData,
    market
  });

  scheduleOrderedDispatch(
    signal.mtfAlignmentFlip === true
      ? FAST_TRADE_WINDOW_MS
      : TRADE_RANKING_WINDOW_MS
  );
}

async function flushTradeCandidateQueue() {
  if (tradeCandidates.size === 0) return;

  const candidates = rankTradeCandidates([...tradeCandidates.values()]);
  tradeCandidates.clear();

  const liveMode = isLiveTradingEnabled();
  const simulatedMode = !liveMode && isSimulatedTradeModeEnabled();

  for (const candidate of candidates) {
    const { signal, market } = candidate;
    const key = persistentNotificationKey(RECOMMENDATION_PREFIX, signal);

    try {
      const [alreadySent, openCount] = await Promise.all([
        notificationWasSent(key),
        countOpenTrades()
      ]);

      if (alreadySent) {
        continue;
      }

      if (openCount >= Number(config.MAX_OPEN_TRADES || 3)) {
        break;
      }

      const eligibility = shouldOpenTrade(signal, market);
      if (!eligibility.open) continue;

      const plan = buildTradePlan(signal, market);
      const taggedPlan = {
        ...plan,
        mode: liveMode ? 'live' : 'simulated',
        simulated: simulatedMode
      };

      const savedTrade = await ensureTradeFromSignal(signal, taggedPlan);
      if (!savedTrade && liveMode) continue;

      const result = await sendTelegramBlock(
        formatRecommendationTelegram({
          symbol: signal.symbol,
          action: liveMode ? 'open' : 'simulate',
          mode: liveMode ? 'live' : 'simulated',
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
          plan: taggedPlan
        }),
        key
      );

      if (result) {
        void markNotificationSent(
          key,
          signal.symbol,
          signal.dailyCandleTime,
          signal.reason
        ).catch((err) => {
          console.error(
            `Trade notification mark failed for ${signal.symbol}:`,
            err.message
          );
        });
      }
    } catch (error) {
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

async function flushAlignmentAlerts() {
  if (pendingAlignmentAlerts.size === 0) return;

  const items = [...pendingAlignmentAlerts.values()];
  pendingAlignmentAlerts.clear();

  for (const item of items) {
    const { key, signal, marketData, rootDiscovered } = item;

    try {
      if (!shouldEmitMtfAlignmentAlert(signal, rootDiscovered)) {
        continue;
      }

      if (await notificationWasSent(key)) {
        continue;
      }

      const result = await sendTelegramBlock(
        formatMtfAlignmentAlert(alertData(signal, marketData)),
        key
      );

      if (result) {
        void markNotificationSent(
          key,
          signal.symbol,
          signal.dailyCandleTime,
          signal.reason
        ).catch((err) => {
          console.warn(
            `[strategyEngine] Failed to mark alignment notification sent for ${signal.symbol}:`,
            err.message
          );
        });
      }
    } catch (error) {
      console.error(
        `MTF alignment alert failed for ${signal.symbol}:`,
        error.message
      );
    }

    if (config.TELEGRAM_SEND_DELAY_MS > 0) {
      await delay(config.TELEGRAM_SEND_DELAY_MS);
    }
  }
}

async function flushOrderedAlerts() {
  clearDispatchTimers();
  // 2. Recommended / simulated blocks second
  await flushTradeCandidateQueue();
  // 3. MTF alignment alert blocks third
  await flushAlignmentAlerts();
}

async function evaluateSymbol(
  symbol,
  {
    sendAlerts = true,
    discoveredRoot = null
  } = {}
) {
  if (evaluatingSymbols.has(symbol)) {
    pendingReevalSymbols.add(symbol);
    return null;
  }

  evaluatingSymbols.add(symbol);

  try {
    const allTimeframes = ['D', ...MTF_TIMEFRAMES];
    const [loadedCandles, marketData] = await Promise.all([
      Promise.all(allTimeframes.map((tf) => getCandles(symbol, tf))),
      getMarketDataCached(symbol)
    ]);

    const dailyCandles = loadedCandles[0];
    if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
      return null;
    }

    const mtfCandles = Object.fromEntries(
      MTF_TIMEFRAMES.map((tf, index) => [tf, loadedCandles[index + 1]])
    );

    const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
    const dailyCandleTime =
      Number(latestDailyCandle?.open_time || 0) || null;

    const detectedRoot = detectDailyRootSignal(dailyCandles, {
      symbol,
      lastPrice: marketData.lastPrice
    });

    let activeRoot = activeRoots.get(symbol);

    if (
      activeRoot &&
      activeRoot.dailyCandleTime !== dailyCandleTime
    ) {
      activeRoots.delete(symbol);
      marketDataCache.delete(symbol);
      activeRoot = null;
    }

    const suppliedRootMatchesDailyCandle =
      discoveredRoot &&
      Number(discoveredRoot.dailyCandleTime || 0) ===
        Number(dailyCandleTime || 0);

    let rootDiscovered = false;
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
      rootDiscovered = discoveredRoot.newlyDiscovered === true;
    }

    if (!candidateRoot && detectedRoot) {
      candidateRoot = {
        dailyCandleTime,
        root: { ...detectedRoot, symbol }
      };

      activeRoots.set(symbol, candidateRoot);
      rootDiscovered = true;
    }

    if (!candidateRoot) {
      return null;
    }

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

    void recordSignal(signal).catch((err) => {
      console.warn(
        `[strategyEngine] Failed to record signal for ${symbol}:`,
        err.message
      );
    });

    if (sendAlerts) {
      // Stage trade candidates first and alignment alerts second so flushOrderedAlerts
      // always emits recommended/simulated blocks before MTF alignment blocks.
      if (canProcessTradeRecommendations()) {
        queueTradeCandidate(signal, marketData);
      }

      queueAlignmentAlert(signal, marketData, rootDiscovered);
    }

    return {
      root: candidateRoot.root,
      signal,
      marketData
    };
  } finally {
    evaluatingSymbols.delete(symbol);

    if (pendingReevalSymbols.has(symbol)) {
      pendingReevalSymbols.delete(symbol);
      scheduleSymbolEvaluation(symbol, { fast: true });
    }
  }
}

function normalizeWsCandle(msg) {
  const candle = msg?.data?.[0] || msg?.data;
  if (!candle) return null;

  return {
    open_time: Number(
      candle.start || candle.t || candle.open_time || 0
    ),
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

    scheduleSymbolEvaluation(details.symbol, {
      fast: activeRoots.has(details.symbol)
    });

    if (details.timeframe === 'D') {
      await syncOpenTradesFromMarket();
    }
  } catch (error) {
    console.error(
      `Failed to store WS candle for ${details.symbol}:`,
      error
    );
  }
}

function scheduleSymbolEvaluation(symbol, { fast = false } = {}) {
  if (!symbol) return;

  const oldTimer = pendingEvaluations.get(symbol);
  if (oldTimer) clearTimeout(oldTimer);

  const debounceMs =
    fast || activeRoots.has(symbol)
      ? FAST_EVALUATION_DEBOUNCE_MS
      : EVALUATION_DEBOUNCE_MS;

  const timer = setTimeout(() => {
    pendingEvaluations.delete(symbol);
    void processSymbol(symbol);
  }, debounceMs);

  pendingEvaluations.set(symbol, timer);
}

async function processSymbol(symbol) {
  if (!startupReady) {
    deferredSymbols.add(symbol);
    return;
  }

  try {
    await evaluateSymbol(symbol);
  } catch (error) {
    console.error(`Signal evaluation failed for ${symbol}:`, error);
  }
}

function handleMarketUpdate(symbol) {
  if (!symbol) return;

  marketDataCache.delete(symbol);
  scheduleSymbolEvaluation(symbol, { fast: true });
}

async function discoverSymbols() {
  const instruments = await fetchAllSymbols();

  await mapWithConcurrency(
    instruments || [],
    ROOT_SCAN_CONCURRENCY,
    async (instrument) => {
      const symbol = String(instrument?.symbol || '')
        .trim()
        .toUpperCase();

      if (!symbol) return;

      await upsertSymbol(
        symbol,
        instrument.base || symbol.replace(/USDT(\.P)?$/i, ''),
        instrument.quote || 'USDT',
        'active'
      );

      symbols.add(symbol);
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
  const concurrency = Math.max(1, Number(config.SEED_CONCURRENCY || 8));

  await mapWithConcurrency(symbolList, concurrency, async (symbol) => {
    try {
      const candles = await fetchKlines(symbol, 'D', limit);
      if (Array.isArray(candles) && candles.length > 0) {
        await saveKlines(symbol, 'D', candles);
      }
    } catch (error) {
      console.error(
        `History seed failed for ${symbol} D:`,
        error.message
      );
    }
  });

  const intradayTimeframes = TIMEFRAMES.filter((tf) => tf !== 'D');

  await mapWithConcurrency(symbolList, concurrency, async (symbol) => {
    await Promise.all(
      intradayTimeframes.map(async (timeframe) => {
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
  });
}

function rootSummaryKey(root) {
  return persistentNotificationKey(ROOT_SUMMARY_PREFIX, root);
}

async function sendRootSummary(roots, scanType) {
  const summaryRoots = (roots || []).map((root) => ({
    ...root,
    summaryKey: rootSummaryKey(root)
  }));

  if (scanType === 'startup') {
    if (summaryRoots.length === 0) return [];

    const chunks = formatSummaryTelegramChunks(summaryRoots);
    const batchKey = `${scanType}:${Date.now()}`;
    let allChunksSent = true;

    for (let index = 0; index < chunks.length; index++) {
      const result = await sendTelegramBlock(
        chunks[index],
        `${batchKey}:chunk:${index}`
      );

      if (!result) allChunksSent = false;

      if (config.TELEGRAM_SEND_DELAY_MS > 0) {
        await delay(config.TELEGRAM_SEND_DELAY_MS);
      }
    }

    if (!allChunksSent) return [];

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

  const sentChecks = await Promise.all(
    summaryRoots.map((root) => notificationWasSent(root.summaryKey))
  );
  const unseenRoots = summaryRoots.filter((_, idx) => !sentChecks[idx]);

  if (unseenRoots.length === 0) {
    const hourlyBucket = new Date().toISOString().slice(0, 13);

    await sendTelegramBlock(
      'No new signals at this time interval.',
      `no-new-root:${scanType}:${hourlyBucket}`
    );

    return [];
  }

  const chunks = formatSummaryTelegramChunks(unseenRoots);
  const batchKey = `${scanType}:${unseenRoots
    .map((root) => root.summaryKey)
    .join('|')}`;
  let allChunksSent = true;

  for (let index = 0; index < chunks.length; index++) {
    const result = await sendTelegramBlock(
      chunks[index],
      `${batchKey}:chunk:${index}`
    );

    if (!result) allChunksSent = false;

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
        root.dailyCandleTime,
        root.reason
      )
    )
  );

  return unseenRoots;
}

async function collectCurrentRoots(symbolList) {
  const roots = [];
  let checked = 0;
  let macdFlipMatches = 0;
  let maMatches = 0;
  let errors = 0;

  const [persistedRoots, scanEntries] = await Promise.all([
    getPersistedRootsForCurrentDailyCandles(symbolList),
    mapWithConcurrency(symbolList, ROOT_SCAN_CONCURRENCY, async (symbol) => {
      try {
        const result = await getDailyRoot(symbol);
        return { symbol, result, error: null };
      } catch (error) {
        return { symbol, result: null, error };
      }
    })
  ]);

  for (const entry of scanEntries) {
    const { symbol, result, error } = entry;
    checked += 1;

    if (error) {
      errors += 1;
      console.error(
        `[strategyEngine] Root scan failed for ${symbol}:`,
        error.message
      );
      continue;
    }

    if (!result) continue;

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

    if (!rootToMonitor) continue;

    const alreadyKnown =
      Boolean(activeMatchesDailyCandle) ||
      Boolean(persistedMatchesDailyCandle);

    roots.push({
      symbol,
      dailyCandleTime: result.dailyCandleTime,
      reason: rootToMonitor.reason,
      root: rootToMonitor,
      currentCriteriaMatched: Boolean(currentRoot),
      newlyDiscovered: Boolean(currentRoot) && !alreadyKnown
    });
  }

  console.log(
    `[strategyEngine] Root scan checked=${checked}, ` +
      `currentMatches=${macdFlipMatches + maMatches > 0 ? 'see unique roots' : 0}, ` +
      `MACD-flip=${macdFlipMatches}, above-7MA=${maMatches}, errors=${errors}.`
  );

  return roots;
}

async function dispatchRoots(roots) {
  await mapWithConcurrency(roots, EVAL_CONCURRENCY, async (root) => {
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
  });
}

function currentCriteriaRoots(roots) {
  return (roots || []).filter((root) => root.currentCriteriaMatched);
}

async function runInitialScan(symbolList) {
  batchScanRunning = true;

  try {
    const roots = await collectCurrentRoots(symbolList);

    // 1. Summary block first
    await sendRootSummary(currentCriteriaRoots(roots), 'startup');

    // Stage trade candidates and alignment alerts across all scanned roots
    await dispatchRoots(roots);

    // 2. Recommended / simulated blocks second, 3. MTF alignment alert blocks third
    await flushOrderedAlerts();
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

    // 1. Summary block first
    await sendRootSummary(currentCriteriaRoots(roots), 'boundary');

    // Stage trade candidates and alignment alerts across all scanned roots
    await dispatchRoots(roots);

    // 2. Recommended / simulated blocks second, 3. MTF alignment alert blocks third
    await flushOrderedAlerts();
  } catch (error) {
    console.error('Boundary scan failed:', error);
  } finally {
    batchScanRunning = false;
    boundaryScanRunning = false;
    await drainDeferredSymbols();
  }
}

async function drainDeferredSymbols() {
  if (!startupReady || deferredSymbols.size === 0) {
    return;
  }

  const pending = [...deferredSymbols];
  deferredSymbols.clear();

  await mapWithConcurrency(pending, EVAL_CONCURRENCY, async (symbol) => {
    await processSymbol(symbol);
  });

  if (!batchScanRunning) {
    await flushOrderedAlerts();
  }
}

function resolveBoundaryScanTimeframe() {
  const configuredMs = Number(
    config.BOUNDARY_SCAN_INTERVAL_MS || 15 * 60 * 1000
  );

  const exact = Object.entries(BYBIT_TF_MS).find(
    ([, ms]) => ms === configuredMs
  );

  if (exact) return exact[0];

  const sorted = Object.entries(BYBIT_TF_MS).sort(
    (a, b) => a[1] - b[1]
  );

  for (const [timeframe, ms] of sorted) {
    if (configuredMs <= ms) return timeframe;
  }

  return '15';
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

  await mapWithConcurrency(trades, EVAL_CONCURRENCY, async (trade) => {
    try {
      const [marketData, dailyCandles] = await Promise.all([
        getMarketDataCached(trade.symbol),
        getCandles(trade.symbol, 'D')
      ]);

      const currentPrice = Number(marketData.lastPrice || 0);

      if (currentPrice > 0) {
        await updateTradeFromMarket(
          trade.symbol,
          currentPrice,
          dailyCandles
        );
      }
    } catch (error) {
      console.error(
        `Open-trade sync failed for ${trade.symbol}:`,
        error.message
      );
    }
  });
}

async function replayBufferedKlines() {
  const buffered = [...bufferedKlines.values()];
  bufferedKlines.clear();

  await mapWithConcurrency(buffered, EVAL_CONCURRENCY, async (item) => {
    await saveKline(item.symbol, item.timeframe, item.candle);
  });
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

  startupReady = true;
  void drainDeferredSymbols();

  await performDailyCleanup();
  await runInitialScan(symbolList);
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
