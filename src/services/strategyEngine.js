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

const { MTF_Diag } = require('./mtfAlignment');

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
const pendingEvaluations = new Map();
const deferredSymbols = new Set();
const bufferedKlines = new Map();
const tradeCandidates = new Map();
const activeRoots = new Map();
const evaluatingSymbols = new Set();
const reevaluateSymbols = new Set();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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

function dailySignalKey(signal) {
  return `${signal.symbol}:${Number(signal.dailyCandleTime || 0)}`;
}

function persistentNotificationKey(type, signal) {
  if (type === ALIGNMENT_PREFIX) {
    const flipTf = signal.mtfLatestFlippedBullish || 'aligned';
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
    lastPrice: marketData?.lastPrice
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

function shouldEmitMtfAlignmentAlert(signal, rootDiscovered = false) {
  if (!signal?.symbol) {
    return { emit: false, condition: null, reason: 'missing_signal' };
  }

  const allMtfBullish =
    signal.mtfAligned === true &&
    signal.mtfStatus === 'bullish';

  if (!allMtfBullish) {
    return {
      emit: false,
      condition: null,
      reason: `mtf_not_all_bullish:${signal.mtfStatus || 'unknown'}`
    };
  }

  // Condition 1: All MTF TFs are bullish upon 1D root discovery.
  if (rootDiscovered) {
    return {
      emit: true,
      condition: '1_root_discovery_all_bullish',
      reason: 'all_mtf_bullish_on_root_discovery'
    };
  }

  // Condition 2: Monitoring after root discovery; require strict flip from
  // previous negative to current positive at candle open price (1 or >1 TF).
  const completingFlips = Array.isArray(signal.mtfCompletingFlips)
    ? signal.mtfCompletingFlips
    : [];

  const hasValidFlipDetails =
    completingFlips.length > 0 &&
    Boolean(signal.mtfLatestFlippedBullish) &&
    Number(signal.mtfLatestFlipCandleTime) > 0 &&
    Number(signal.mtfLatestFlipOpenPrice) > 0;

  if (signal.mtfAlignmentFlip === true && hasValidFlipDetails) {
    return {
      emit: true,
      condition: '2_strict_open_flip_aligned',
      reason: `strict_flip_at_open:${completingFlips.join(',')}`
    };
  }

  return {
    emit: false,
    condition: null,
    reason: 'waiting_for_strict_negative_to_positive_open_flip'
  };
}

async function maybeSendAlignmentAlert(
  signal,
  marketData,
  rootDiscovered = false
) {
  const decision = shouldEmitMtfAlignmentAlert(signal, rootDiscovered);

  if (!decision.emit) {
    MTF_Diag({
      event: 'alignment_alert_skipped',
      symbol: signal?.symbol,
      dailyCandleTime: signal?.dailyCandleTime,
      rootDiscovered,
      reason: decision.reason,
      mtfStatus: signal?.mtfStatus,
      mtfValues: signal?.mtfValues,
      completingFlips: signal?.mtfCompletingFlips || []
    });
    return false;
  }

  const key = persistentNotificationKey(ALIGNMENT_PREFIX, signal);

  if (await notificationWasSent(key)) {
    MTF_Diag({
      event: 'alignment_alert_deduped',
      symbol: signal.symbol,
      dailyCandleTime: signal.dailyCandleTime,
      condition: decision.condition,
      key
    });
    return false;
  }

  const result = await sendTelegramBlock(
    formatMtfAlignmentAlert(alertData(signal, marketData)),
    key
  );

  if (!result) {
    MTF_Diag({
      event: 'alignment_alert_send_failed',
      symbol: signal.symbol,
      dailyCandleTime: signal.dailyCandleTime,
      condition: decision.condition,
      key
    });
    return false;
  }

  await markNotificationSent(
    key,
    signal.symbol,
    signal.dailyCandleTime,
    signal.reason
  );

  MTF_Diag({
    event: 'alignment_alert_sent',
    symbol: signal.symbol,
    dailyCandleTime: signal.dailyCandleTime,
    condition: decision.condition,
    reason: decision.reason,
    completingFlips: signal.mtfCompletingFlips || [],
    latestFlippedBullish: signal.mtfLatestFlippedBullish,
    latestFlipCandleTime: signal.mtfLatestFlipCandleTime,
    latestFlipOpenPrice: signal.mtfLatestFlipOpenPrice,
    key
  });

  return true;
}

function queueTradeCandidate(signal, marketData) {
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

  if (tradeQueueTimer) return;

  tradeQueueTimer = setTimeout(() => {
    tradeQueueTimer = null;
    void flushTradeCandidateQueue();
  }, TRADE_RANKING_WINDOW_MS);
}

async function flushTradeCandidateQueue() {
  const candidates = rankTradeCandidates([...tradeCandidates.values()]);
  tradeCandidates.clear();

  for (const candidate of candidates) {
    const { signal, market } = candidate;
    const key = persistentNotificationKey(RECOMMENDATION_PREFIX, signal);

    try {
      if (await notificationWasSent(key)) {
        continue;
      }

      if (
        (await countOpenTrades()) >=
        Number(config.MAX_OPEN_TRADES || 3)
      ) {
        break;
      }

      const eligibility = shouldOpenTrade(signal, market);
      if (!eligibility.open) continue;

      const plan = buildTradePlan(signal, market);
      const savedTrade = await ensureTradeFromSignal(signal, plan);
      if (!savedTrade) continue;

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
    const [dailyCandles, marketData, ...mtfResults] = await Promise.all([
      getCandles(symbol, 'D'),
      getMarketDataCached(symbol),
      ...MTF_TIMEFRAMES.map((tf) => getCandles(symbol, tf))
    ]);

    if (!Array.isArray(dailyCandles) || dailyCandles.length < 8) {
      return null;
    }

    const latestDailyCandle = dailyCandles[dailyCandles.length - 1];
    const dailyCandleTime =
      Number(latestDailyCandle?.open_time || 0) || null;

    const detectedRoot = detectDailyRootSignal(dailyCandles, {
      symbol,
      lastPrice: marketData?.lastPrice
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
      await maybeSendAlignmentAlert(signal, marketData, rootDiscovered);

      if (hasLiveAccountConfig()) {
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

  const seenFlags = await Promise.all(
    summaryRoots.map((root) => notificationWasSent(root.summaryKey))
  );
  const unseenRoots = summaryRoots.filter((_, idx) => !seenFlags[idx]);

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

        if (!rootToMonitor) return null;

        return {
          symbol,
          dailyCandleTime: result.dailyCandleTime,
          reason: rootToMonitor.reason,
          root: rootToMonitor,
          currentCriteriaMatched: Boolean(currentRoot),
          newlyDiscovered:
            Boolean(currentRoot) && !activeMatchesDailyCandle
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

    await Promise.all([
      sendRootSummary(currentCriteriaRoots(roots), 'startup'),
      dispatchRoots(roots)
    ]);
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

    await Promise.all([
      sendRootSummary(currentCriteriaRoots(roots), 'boundary'),
      dispatchRoots(roots)
    ]);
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

  await mapWithConcurrency(
    trades,
    EVAL_CONCURRENCY,
    async (trade) => {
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
```[cite: 1, 2, 3]
