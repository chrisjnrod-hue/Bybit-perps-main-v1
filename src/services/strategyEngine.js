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

const MARKET_DATA_CACHE_TTL_MS = 1000;
const EVALUATION_DEBOUNCE_MS = 200;
const IMMEDIATE_EVALUATION_DEBOUNCE_MS = 25;
const LIVE_ROOT_BATCH_WINDOW_MS = 1500;
const TRADE_RANKING_WINDOW_MS = 1000;
const BOUNDARY_SETTLE_BUFFER_MS = 1500;
const DAILY_OPEN_SETTLE_BUFFER_MS = 2000;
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
let cleanupRunning = false;
let tradeSyncRunning = false;
let lastCleanupAt = 0;
let lastDailyOpenBoundaryAt = 0;
let tradeQueueTimer = null;
let liveRootQueueTimer = null;
let activeBatchScanPromise = Promise.resolve();

const symbols = new Set();
const marketDataCache = new Map();
const pendingEvaluations = new Map();
const deferredSymbols = new Set();
const bufferedKlines = new Map();
const tradeCandidates = new Map();
const pendingLiveRoots = new Map();
const activeRoots = new Map();
const evaluatingSymbols = new Set();
const recheckAfterEvalSymbols = new Set();
const lastKlineOpenTimeByKey = new Map();

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function mapWithConcurrency(items, concurrency, workerFn) {
  if (!Array.isArray(items) || items.length === 0) {
    return [];
  }

  const limit = Math.max(
    1,
    Math.min(
      Number(concurrency) || 1,
      items.length
    )
  );

  const results =
    new Array(items.length);

  let cursor = 0;

  async function runWorker() {
    while (true) {
      const index = cursor++;

      if (index >= items.length) {
        return;
      }

      results[index] =
        await workerFn(
          items[index],
          index
        );
    }
  }

  await Promise.all(
    Array.from(
      { length: limit },
      () => runWorker()
    )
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
  if (
    typeof config.ENABLE_BOUNDARY_SCAN ===
    'boolean'
  ) {
    return config.ENABLE_BOUNDARY_SCAN;
  }

  return String(
    config.ENABLE_BOUNDARY_SCAN ||
      ''
  )
    .trim()
    .toLowerCase() === 'true';
}

function isDailyOpenScanEnabled() {
  if (
    typeof config.ENABLE_DAILY_OPEN_SCAN ===
    'boolean'
  ) {
    return config.ENABLE_DAILY_OPEN_SCAN;
  }

  const raw = String(
    config.ENABLE_DAILY_OPEN_SCAN ??
      'true'
  )
    .trim()
    .toLowerCase();

  return raw !== 'false' && raw !== '0';
}

function getCurrentDailyOpenTime(nowMs = Date.now()) {
  return (
    Math.floor(nowMs / BYBIT_TF_MS.D) *
    BYBIT_TF_MS.D
  );
}

function hasLiveAccountConfig() {
  return Boolean(
    config.BYBIT_API_KEY &&
      config.BYBIT_API_SECRET &&
      String(
        config.BYBIT_API_KEY
      ).trim() &&
      String(
        config.BYBIT_API_SECRET
      ).trim()
  );
}

function dailySignalKey(signal) {
  return `${signal.symbol}:${Number(
    signal.dailyCandleTime || 0
  )}`;
}

function persistentNotificationKey(
  type,
  signal
) {
  if (
    type === ALIGNMENT_PREFIX
  ) {
    const flipTf =
      signal.mtfLatestFlippedBullish ||
      'none';

    const flipTime =
      Number(
        signal.mtfLatestFlipCandleTime ||
          0
      );

    const flipOpenPrice =
      Number(
        signal.mtfLatestFlipOpenPrice ||
          0
      );

    return [
      type,
      dailySignalKey(signal),
      flipTf,
      flipTime,
      flipOpenPrice
    ].join(':');
  }

  return `${type}:${dailySignalKey(
    signal
  )}`;
}

function normalizeRootTriggerTag(root) {
  const payload =
    root?.root &&
    typeof root.root ===
      'object'
      ? root.root
      : root;

  const hasFlip =
    payload?.positiveFlip ===
    true;

  const hasMa =
    payload?.openAndPriceAboveMa7 ===
    true;

  if (
    hasFlip ||
    hasMa
  ) {
    return `flip=${
      hasFlip ? 1 : 0
    }:ma=${
      hasMa ? 1 : 0
    }`;
  }

  const normalizedReason =
    String(
      payload?.reason ||
        root?.reason ||
        'root'
    )
      .trim()
      .toLowerCase()
      .replace(
        /\s+/g,
        '_'
      );

  return `reason=${
    normalizedReason ||
    'root'
  }`;
}

function rootSummaryKey(root) {
  const triggerTag =
    normalizeRootTriggerTag(
      root
    );

  return `${persistentNotificationKey(
    ROOT_SUMMARY_PREFIX,
    root
  )}:${triggerTag}`;
}

async function sendTelegramBlock(
  text,
  dedupeKey
) {
  if (!text) {
    return null;
  }

  return sendTelegramMessage(
    text,
    {
      dedupeKey,
      ttlMs:
        Number(
          config.TELEGRAM_DEDUPE_TTL_MS ||
            60000
        )
    }
  );
}

async function getMarketDataCached(
  symbol
) {
  const cached =
    marketDataCache.get(
      symbol
    );

  if (
    cached &&
    Date.now() -
      cached.cachedAt <
      MARKET_DATA_CACHE_TTL_MS
  ) {
    return cached.data;
  }

  const data =
    await buildMarketData(
      symbol
    );

  marketDataCache.set(
    symbol,
    {
      cachedAt:
        Date.now(),
      data
    }
  );

  return data;
}

async function getCandles(
  symbol,
  timeframe
) {
  return getLatestCandles(
    symbol,
    timeframe,
    200
  );
}

async function fetchKlinesWithRetry(
  symbol,
  timeframe,
  limit,
  maxAttempts = 3
) {
  let lastError = null;

  for (
    let attempt = 1;
    attempt <= maxAttempts;
    attempt += 1
  ) {
    try {
      const candles =
        await fetchKlines(
          symbol,
          timeframe,
          limit
        );

      return Array.isArray(candles)
        ? candles
        : [];
    } catch (error) {
      lastError = error;

      if (attempt < maxAttempts) {
        await delay(300 * attempt);
      }
    }
  }

  throw (
    lastError ||
    new Error(
      `fetchKlines failed for ${symbol} ${timeframe}`
    )
  );
}

async function getMtfCandlesParallel(
  symbol
) {
  const entries =
    await Promise.all(
      MTF_TIMEFRAMES.map(
        async (
          timeframe
        ) => [
          timeframe,
          await getCandles(
            symbol,
            timeframe
          )
        ]
      )
    );

  return Object.fromEntries(
    entries
  );
}

async function getDailyRoot(
  symbol,
  { requireCurrentDayCandle = false } = {}
) {
  let [
    dailyCandles,
    marketDataResult
  ] =
    await Promise.all([
      getCandles(
        symbol,
        'D'
      ),
      getMarketDataCached(
        symbol
      ).catch(
        (error) => {
          console.warn(
            `[strategyEngine] Market data unavailable for ${symbol}: ${error.message}`
          );

          return {};
        }
      )
    ]);

  const currentDailyOpenTime =
    getCurrentDailyOpenTime();

  const latestStoredTime =
    Array.isArray(dailyCandles) &&
    dailyCandles.length > 0
      ? Number(
          dailyCandles[
            dailyCandles.length - 1
          ]?.open_time || 0
        )
      : 0;

  const missingHistory =
    !Array.isArray(dailyCandles) ||
    dailyCandles.length < 8;

  const missingCurrentDay =
    requireCurrentDayCandle &&
    latestStoredTime < currentDailyOpenTime;

  if (missingHistory || missingCurrentDay) {
    try {
      const fallbackDaily =
        await fetchKlinesWithRetry(
          symbol,
          'D',
          200,
          2
        );

      if (fallbackDaily.length > 0) {
        await saveKlines(
          symbol,
          'D',
          fallbackDaily
        );

        dailyCandles =
          await getCandles(
            symbol,
            'D'
          );
      }
    } catch (error) {
      console.warn(
        `[strategyEngine] Daily fallback fetch failed for ${symbol}: ${error.message}`
      );
    }
  }

  if (
    !Array.isArray(
      dailyCandles
    ) ||
    dailyCandles.length <
      8
  ) {
    if (
      ROOT_DEBUG_SYMBOLS.has(
        symbol
      )
    ) {
      console.log(
        '[root-debug] insufficient daily candles',
        {
          symbol,
          candleCount:
            Array.isArray(
              dailyCandles
            )
              ? dailyCandles.length
              : 0
        }
      );
    }

    return null;
  }

  const latestDailyCandle =
    dailyCandles[
      dailyCandles.length -
        1
    ];

  const dailyCandleTime =
    Number(
      latestDailyCandle?.open_time ||
        0
    ) ||
    null;

  const fallbackPrice =
    Number(
      latestDailyCandle?.close ||
        latestDailyCandle?.open ||
        0
    );

  const root =
    detectDailyRootSignal(
      dailyCandles,
      {
        symbol,
        lastPrice:
          Number(
            marketDataResult?.lastPrice ||
              0
          ) ||
          fallbackPrice
      }
    );

  if (
    ROOT_DEBUG_SYMBOLS.has(
      symbol
    )
  ) {
    console.log(
      '[root-debug] root scan result',
      {
        symbol,
        dailyCandleTime,
        rootMatched:
          Boolean(
            root
          ),
        reason:
          root?.reason ||
          null,
        marketDataAvailable:
          Boolean(
            marketDataResult?.lastPrice
          )
      }
    );
  }

  return {
    root:
      root
        ? {
            ...root,
            symbol,
            dailyCandleTime
          }
        : null,
    dailyCandleTime,
    dailyCandles,
    marketData:
      marketDataResult
  };
}

async function getPersistedRootsForCurrentDailyCandles(
  symbolList
) {
  if (
    !Array.isArray(
      symbolList
    ) ||
    symbolList.length ===
      0
  ) {
    return new Map();
  }

  try {
    const result =
      await query(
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
          ON latest.symbol =
             s.symbol
         AND latest.daily_candle_time =
             s.daily_candle_time
        WHERE s.timeframe =
          'D'
        `,
        [
          symbolList
        ]
      );

    return new Map(
      result.rows.map(
        (row) => [
          row.symbol,
          {
            symbol:
              row.symbol,
            dailyCandleTime:
              Number(
                row.daily_candle_time
              ) ||
              null,
            reason:
              row.reason ||
              'Previously recorded 1D root'
          }
        ]
      )
    );
  } catch (error) {
    console.warn(
      '[strategyEngine] Could not restore current-day roots:',
      error.message
    );

    return new Map();
  }
}

function alertData(
  signal,
  marketData
) {
  return {
    symbol:
      signal.symbol,
    time:
      new Date()
        .toISOString(),
    decision:
      signal.decision,
    reason:
      signal.reason,
    customScore:
      signal.customScore,
    customScoreLabel:
      signal.customScoreLabel,
    tvScore:
      signal.tvScore,
    tvScorePercent:
      signal.tvScorePercent,
    tvScoreLabel:
      signal.tvScoreLabel,
    tvScoreAvailable:
      signal.tvScoreAvailable,
    mtfStatus:
      signal.mtfStatus,
    mtfValues:
      signal.mtfValues,
    mtfLatestFlippedBullish:
      signal.mtfLatestFlippedBullish,
    mtfLatestFlipCandleTime:
      signal.mtfLatestFlipCandleTime,
    mtfLatestFlipOpenPrice:
      signal.mtfLatestFlipOpenPrice,
    price:
      Number(
        signal.price ||
          marketData.lastPrice ||
          0
      ),
    volume24h:
      Number(
        marketData.volume24hUsd ||
          0
      ),
    spreadPct:
      Number(
        marketData.spreadPct ||
          0
      ),
    liquidity:
      signal.liquidity?.valid
        ? 'valid'
        : 'invalid',
    trailingStop:
      'higher_lows or close below 14MA',
    takeProfit:
      `${Number(
        config.DEFAULT_TP_PERCENT ||
          3
      )}%`,
    action:
      signal.decision ===
      'accept'
        ? 'open'
        : 'monitor'
  };
}

function shouldEmitMtfAlignmentAlert(
  signal,
  rootDiscovered =
    false
) {
  if (
    !signal?.symbol
  ) {
    return false;
  }

  const aligned =
    signal.mtfAligned ===
      true &&
    signal.mtfStatus ===
      'bullish';

  if (
    !aligned
  ) {
    return false;
  }

  if (
    rootDiscovered
  ) {
    return true;
  }

  return (
    signal.mtfAlignmentFlip ===
      true &&
    Boolean(
      signal.mtfLatestFlippedBullish
    ) &&
    Number(
      signal.mtfLatestFlipCandleTime
    ) > 0 &&
    Number(
      signal.mtfLatestFlipOpenPrice
    ) > 0
  );
}

async function maybeSendAlignmentAlert(
  signal,
  marketData,
  rootDiscovered =
    false
) {
  if (
    !shouldEmitMtfAlignmentAlert(
      signal,
      rootDiscovered
    )
  ) {
    return false;
  }

  const key =
    persistentNotificationKey(
      ALIGNMENT_PREFIX,
      signal
    );

  if (
    await notificationWasSent(
      key
    )
  ) {
    return false;
  }

  const result =
    await sendTelegramBlock(
      formatMtfAlignmentAlert(
        alertData(
          signal,
          marketData
        )
      ),
      key
    );

  if (
    !result
  ) {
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

function queueTradeCandidate(
  signal,
  marketData
) {
  const market =
    {
      volume24hUsd:
        Number(
          marketData?.volume24hUsd ||
            0
        ),
      spreadPct:
        Number(
          marketData?.spreadPct ??
            0.02
        ),
      topOfBookDepthUsd:
        Number(
          marketData?.topOfBookDepthUsd ||
            0
        )
    };

  const eligibility =
    shouldOpenTrade(
      signal,
      market
    );

  if (
    !eligibility.open
  ) {
    return;
  }

  const key =
    dailySignalKey(
      signal
    );

  tradeCandidates.set(
    key,
    {
      signal,
      marketData,
      market
    }
  );

  if (
    tradeQueueTimer
  ) {
    return;
  }

  tradeQueueTimer =
    setTimeout(
      () => {
        tradeQueueTimer =
          null;
        void flushTradeCandidateQueue();
      },
      TRADE_RANKING_WINDOW_MS
    );
}

async function flushTradeCandidateQueue() {
  const ranked =
    rankTradeCandidates(
      [
        ...tradeCandidates.values()
      ]
    );

  tradeCandidates.clear();

  if (
    ranked.length ===
    0
  ) {
    return;
  }

  const maxOpenTrades =
    Number(
      config.MAX_OPEN_TRADES ||
        3
    );

  const currentOpenTrades =
    await countOpenTrades();

  const availableSlots =
    Math.max(
      0,
      maxOpenTrades -
        currentOpenTrades
    );

  if (
    availableSlots <=
    0
  ) {
    return;
  }

  const keyed =
    ranked.map(
      (candidate) =>
        ({
          ...candidate,
          key:
            persistentNotificationKey(
              RECOMMENDATION_PREFIX,
              candidate.signal
            )
        })
    );

  const sentFlags =
    await Promise.all(
      keyed.map(
        (item) =>
          notificationWasSent(
            item.key
          )
      )
    );

  const eligibleBatch =
    keyed
      .filter(
        (item, idx) => {
          if (
            sentFlags[
              idx
            ]
          ) {
            return false;
          }

          return shouldOpenTrade(
            item.signal,
            item.market
          ).open;
        }
      )
      .slice(
        0,
        availableSlots
      );

  if (
    eligibleBatch.length ===
    0
  ) {
    return;
  }

  const tradeConcurrency =
    Number(
      config.TRADE_CONCURRENCY ||
        DEFAULT_TRADE_CONCURRENCY
    );

  await mapWithConcurrency(
    eligibleBatch,
    tradeConcurrency,
    async ({
      signal,
      market,
      key
    }) => {
      try {
        const plan =
          buildTradePlan(
            signal,
            market
          );

        const savedTrade =
          await ensureTradeFromSignal(
            signal,
            plan
          );

        if (
          !savedTrade
        ) {
          return;
        }

        const result =
          await sendTelegramBlock(
            formatRecommendationTelegram(
              {
                symbol:
                  signal.symbol,
                action:
                  'open',
                tvScore:
                  signal.tvScore,
                tvScoreAvailable:
                  signal.tvScoreAvailable,
                tvScorePercent:
                  signal.tvScorePercent,
                tvScoreLabel:
                  signal.tvScoreLabel,
                customScore:
                  signal.customScore,
                customScoreLabel:
                  signal.customScoreLabel,
                mtfStatus:
                  signal.mtfStatus,
                mtfValues:
                  signal.mtfValues,
                liquidity:
                  signal.liquidity?.valid
                    ? 'valid'
                    : 'invalid',
                reason:
                  signal.reason,
                plan
              }
            ),
            key
          );

        if (
          result
        ) {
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
}

function queueLiveRootSummary(root) {
  if (!root?.symbol) {
    return;
  }

  const summaryItem = {
    symbol: root.symbol,
    dailyCandleTime:
      root.dailyCandleTime,
    reason: root.reason,
    root,
    currentCriteriaMatched: true,
    newlyDiscovered: true
  };

  const summaryKey =
    rootSummaryKey(summaryItem);

  if (
    pendingLiveRoots.has(summaryKey)
  ) {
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
  if (batchScanRunning) {
    return;
  }

  const candidates = [
    ...pendingLiveRoots.values()
  ];

  pendingLiveRoots.clear();

  if (candidates.length === 0) {
    return;
  }

  const unseenFlags =
    await Promise.all(
      candidates.map((item) =>
        notificationWasSent(
          item.summaryKey
        )
      )
    );

  const unseenRoots =
    candidates.filter(
      (_, idx) => !unseenFlags[idx]
    );

  if (unseenRoots.length === 0) {
    return;
  }

  const chunks =
    formatSummaryTelegramChunks(
      unseenRoots
    );

  const batchKey =
    `live-root:${Date.now()}:${unseenRoots
      .map((root) => root.symbol)
      .join(',')}`;

  const allChunksSent =
    await sendSummaryChunksSequential(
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
    sendAlerts =
      true,
    discoveredRoot =
      null
  } = {}
) {
  if (
    evaluatingSymbols.has(
      symbol
    )
  ) {
    if (sendAlerts && startupReady) {
      recheckAfterEvalSymbols.add(
        symbol
      );
    }

    return null;
  }

  evaluatingSymbols.add(
    symbol
  );

  try {
    const [
      dailyCandles,
      marketData
    ] =
      await Promise.all([
        getCandles(
          symbol,
          'D'
        ),
        getMarketDataCached(
          symbol
        )
      ]);

    if (
      !Array.isArray(
        dailyCandles
      ) ||
      dailyCandles.length <
        8
    ) {
      return null;
    }

    const latestDailyCandle =
      dailyCandles[
        dailyCandles.length -
          1
      ];

    const dailyCandleTime =
      Number(
        latestDailyCandle?.open_time ||
          0
      ) ||
      null;

    const detectedRoot =
      detectDailyRootSignal(
        dailyCandles,
        {
          symbol,
          lastPrice:
            marketData.lastPrice
        }
      );

    let activeRoot =
      activeRoots.get(
        symbol
      );

    if (
      activeRoot &&
      activeRoot.dailyCandleTime !==
        dailyCandleTime
    ) {
      activeRoots.delete(
        symbol
      );

      activeRoot =
        null;
    }

    let rootDiscovered =
      false;

    let candidateRoot =
      null;

    if (
      detectedRoot
    ) {
      const normalizedRoot =
        {
          ...detectedRoot,
          symbol,
          dailyCandleTime
        };

      candidateRoot =
        {
          dailyCandleTime,
          root:
            normalizedRoot
        };

      activeRoots.set(
        symbol,
        candidateRoot
      );

      rootDiscovered =
        discoveredRoot?.newlyDiscovered ===
          true ||
        !activeRoot;
    } else if (
      discoveredRoot &&
      Number(
        discoveredRoot.dailyCandleTime ||
          0
      ) ===
        Number(
          dailyCandleTime ||
            0
        )
    ) {
      candidateRoot =
        {
          dailyCandleTime,
          root:
            discoveredRoot.root ||
            {
              symbol,
              dailyCandleTime,
              reason:
                discoveredRoot.reason
            }
        };

      activeRoots.set(
        symbol,
        candidateRoot
      );

      rootDiscovered =
        discoveredRoot.newlyDiscovered ===
        true;
    } else if (
      activeRoot
    ) {
      candidateRoot =
        activeRoot;
    }

    if (
      !candidateRoot
    ) {
      return null;
    }

    const mtfCandles =
      await getMtfCandlesParallel(
        symbol
      );

    let signal =
      null;

    try {
      signal =
        await evaluateSignal(
          symbol,
          {
            ...mtfCandles,
            D:
              dailyCandles
          },
          marketData,
          {
            monitorActiveRoot:
              true,
            activeRootDailyCandleTime:
              candidateRoot.dailyCandleTime,
            activeRootReason:
              candidateRoot.root.reason
          }
        );
    } catch (error) {
      console.error(
        `Signal evaluation failed for ${symbol}:`,
        error.message
      );

      return null;
    }

    if (
      !signal
    ) {
      return null;
    }

    await recordSignal(
      signal
    );

    if (
      sendAlerts
    ) {
      if (
        startupReady &&
        !batchScanRunning &&
        detectedRoot
      ) {
        queueLiveRootSummary(
          candidateRoot.root
        );
      }

      await maybeSendAlignmentAlert(
        signal,
        marketData,
        rootDiscovered
      );

      if (
        hasLiveAccountConfig()
      ) {
        queueTradeCandidate(
          signal,
          marketData
        );
      }
    }

    return {
      root:
        candidateRoot.root,
      signal,
      marketData
    };
  } finally {
    evaluatingSymbols.delete(
      symbol
    );

    if (
      recheckAfterEvalSymbols.has(
        symbol
      )
    ) {
      recheckAfterEvalSymbols.delete(
        symbol
      );

      scheduleSymbolEvaluation(
        symbol,
        { immediate: true }
      );
    }
  }
}

function normalizeWsCandle(
  msg
) {
  const candle =
    msg?.data?.[0] ||
    msg?.data;

  if (
    !candle
  ) {
    return null;
  }

  return {
    open_time:
      Number(
        candle.start ||
          candle.t ||
          candle.open_time ||
          0
      ),
    open:
      Number(
        candle.open ||
          candle.o ||
          0
      ),
    high:
      Number(
        candle.high ||
          candle.h ||
          0
      ),
    low:
      Number(
        candle.low ||
          candle.l ||
          0
      ),
    close:
      Number(
        candle.close ||
          candle.c ||
          0
      ),
    volume:
      Number(
        candle.volume ||
          candle.v ||
          0
      )
  };
}

function parseKlineTopic(
  topic
) {
  const parts =
    String(topic || '')
      .split('.');

  if (
    parts.length <
      3 ||
    parts[0] !==
      'kline'
  ) {
    return null;
  }

  return {
    timeframe:
      parts[1],
    symbol:
      parts
        .slice(2)
        .join('.')
  };
}

async function handleKline(
  msg
) {
  const details =
    parseKlineTopic(
      msg?.topic
    );

  if (
    !details ||
    !TIMEFRAMES.includes(
      details.timeframe
    )
  ) {
    return;
  }

  const candle =
    normalizeWsCandle(
      msg
    );

  if (
    !candle?.open_time
  ) {
    return;
  }

  const bufferKey =
    `${details.symbol}:${details.timeframe}`;

  const previousOpenTime =
    lastKlineOpenTimeByKey.get(
      bufferKey
    ) || 0;

  const isNewCandleOpen =
    candle.open_time > previousOpenTime;

  if (isNewCandleOpen) {
    lastKlineOpenTimeByKey.set(
      bufferKey,
      candle.open_time
    );
  }

  if (
    seedingHistory
  ) {
    const previous =
      bufferedKlines.get(
        bufferKey
      );

    if (
      !previous ||
      candle.open_time >=
        previous.candle.open_time
    ) {
      bufferedKlines.set(
        bufferKey,
        {
          symbol:
            details.symbol,
          timeframe:
            details.timeframe,
          candle
        }
      );
    }

    return;
  }

  try {
    await saveKline(
      details.symbol,
      details.timeframe,
      candle
    );

    scheduleSymbolEvaluation(
      details.symbol,
      {
        immediate:
          isNewCandleOpen ||
          details.timeframe === 'D'
      }
    );

    const syncIntraday =
      config.SYNC_TRADES_ON_INTRADAY_KLINE ===
        true ||
      String(
        config.SYNC_TRADES_ON_INTRADAY_KLINE ||
          ''
      )
        .toLowerCase() ===
        'true';

    if (
      details.timeframe ===
        'D' ||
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
  { immediate = false } = {}
) {
  if (
    !symbol
  ) {
    return;
  }

  const existing =
    pendingEvaluations.get(
      symbol
    );

  if (existing) {
    if (!immediate || existing.immediate) {
      return;
    }

    clearTimeout(
      existing.timer
    );

    pendingEvaluations.delete(
      symbol
    );
  }

  const delayMs = immediate
    ? IMMEDIATE_EVALUATION_DEBOUNCE_MS
    : EVALUATION_DEBOUNCE_MS;

  const timer =
    setTimeout(
      () => {
        pendingEvaluations.delete(
          symbol
        );

        void processSymbol(
          symbol
        );
      },
      delayMs
    );

  pendingEvaluations.set(
    symbol,
    {
      timer,
      immediate
    }
  );
}

async function processSymbol(
  symbol
) {
  if (
    !startupReady ||
    batchScanRunning
  ) {
    deferredSymbols.add(
      symbol
    );

    return;
  }

  try {
    await evaluateSymbol(
      symbol
    );
  } catch (error) {
    console.error(
      `Signal evaluation failed for ${symbol}:`,
      error
    );
  }
}

function handleMarketUpdate(
  symbol
) {
  if (
    !symbol
  ) {
    return;
  }

  marketDataCache.delete(
    symbol
  );

  scheduleSymbolEvaluation(
    symbol
  );
}

async function discoverSymbols() {
  const instruments =
    await fetchAllSymbols();

  const normalized =
    [];

  for (
    const instrument of instruments
  ) {
    const symbol =
      String(
        instrument?.symbol ||
          ''
      )
        .trim()
        .toUpperCase();

    if (
      !symbol
    ) {
      continue;
    }

    symbols.add(
      symbol
    );

    normalized.push(
      {
        symbol,
        base:
          instrument.base ||
          symbol.replace(
            /USDT(\.P)?$/i,
            ''
          ),
        quote:
          instrument.quote ||
          'USDT'
      }
    );
  }

  for (
    const debugSymbol of
    ROOT_DEBUG_SYMBOLS
  ) {
    console.log(
      '[root-debug] discovery',
      {
        symbol:
          debugSymbol,
        discovered:
          symbols.has(
            debugSymbol
          )
      }
    );
  }

  if (
    symbols.size ===
    0
  ) {
    throw new Error(
      'No eligible symbols returned by fetchAllSymbols().'
    );
  }

  const concurrency =
    Number(
      config.SCAN_CONCURRENCY ||
        DEFAULT_SCAN_CONCURRENCY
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
    `[strategyEngine] Loaded ${symbols.size} eligible symbols for scanning.`
  );

  return [
    ...symbols
  ];
}

async function seedHistoricalCandles(
  symbolList
) {
  const requestedLimit =
    Number(
      config.SEED_KLINES_LIMIT ||
        120
    );

  const limit =
    Math.max(
      120,
      Math.min(
        200,
        requestedLimit
      )
    );

  const concurrency =
    Math.max(
      1,
      Number(
        config.SEED_CONCURRENCY ||
          DEFAULT_SEED_CONCURRENCY
      )
    );

  await mapWithConcurrency(
    symbolList,
    concurrency,
    async (symbol) => {
      await Promise.all(
        TIMEFRAMES.map(
          async (
            timeframe
          ) => {
            try {
              const candles =
                await fetchKlinesWithRetry(
                  symbol,
                  timeframe,
                  limit,
                  3
                );

              if (
                Array.isArray(
                  candles
                ) &&
                candles.length >
                  0
              ) {
                await saveKlines(
                  symbol,
                  timeframe,
                  candles
                );
              }
            } catch (error) {
              console.error(
                `History seed failed for ${symbol} ${timeframe}:`,
                error.message
              );
            }
          }
        )
      );
    }
  );
}

async function sendSummaryChunksSequential(
  chunks,
  batchKey
) {
  if (!Array.isArray(chunks) || chunks.length === 0) {
    return true;
  }

  for (
    let index = 0;
    index < chunks.length;
    index += 1
  ) {
    const chunk = chunks[index];
    const dedupeKey = `${batchKey}:chunk:${index}`;
    let delivered = false;

    for (
      let attempt = 1;
      attempt <= 4;
      attempt += 1
    ) {
      try {
        const sent =
          await sendTelegramBlock(
            chunk,
            dedupeKey
          );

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
  scanType
) {
  const summaryRoots =
    (roots || []).map(
      (root) => ({
        ...root,
        summaryKey:
          rootSummaryKey(
            root
          )
      })
    );

  for (
    const debugSymbol of
    ROOT_DEBUG_SYMBOLS
  ) {
    console.log(
      '[root-debug] summary membership',
      {
        scanType,
        symbol:
          debugSymbol,
        included:
          summaryRoots.some(
            (root) =>
              root.symbol ===
              debugSymbol
          )
      }
    );
  }

  if (
    scanType ===
    'startup'
  ) {
    if (
      summaryRoots.length ===
      0
    ) {
      return [];
    }

    const chunks =
      formatSummaryTelegramChunks(
        summaryRoots
      );

    const batchKey =
      `${scanType}:${Date.now()}`;

    const allChunksSent =
      await sendSummaryChunksSequential(
        chunks,
        batchKey
      );

    if (
      !allChunksSent
    ) {
      return [];
    }

    await Promise.all(
      summaryRoots.map(
        (root) =>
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

  const unseenFlags =
    await Promise.all(
      summaryRoots.map(
        (root) =>
          notificationWasSent(
            root.summaryKey
          )
      )
    );

  const unseenRoots =
    summaryRoots.filter(
      (_, idx) =>
        !unseenFlags[
          idx
        ]
    );

  if (
    unseenRoots.length ===
    0
  ) {
    if (scanType === 'boundary') {
      const hourlyBucket =
        new Date()
          .toISOString()
          .slice(
            0,
            13
          );

      await sendTelegramBlock(
        'No new signals at this time interval.',
        `no-new-root:${scanType}:${hourlyBucket}`
      );
    }

    return [];
  }

  const chunks =
    formatSummaryTelegramChunks(
      unseenRoots
    );

  const batchKey =
    `${scanType}:${unseenRoots
      .map(
        (root) =>
          root.summaryKey
      )
      .join('|')}`;

  const allChunksSent =
    await sendSummaryChunksSequential(
      chunks,
      batchKey
    );

  if (
    !allChunksSent
  ) {
    return [];
  }

  await Promise.all(
    unseenRoots.map(
      (root) =>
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

async function collectCurrentRoots(
  symbolList,
  { requireCurrentDayCandle = false } = {}
) {
  let checked =
    0;

  let macdFlipMatches =
    0;

  let maMatches =
    0;

  let errors =
    0;

  const persistedRoots =
    await getPersistedRootsForCurrentDailyCandles(
      symbolList
    );

  for (
    const debugSymbol of
    ROOT_DEBUG_SYMBOLS
  ) {
    console.log(
      '[root-debug] collect roots',
      {
        symbol:
          debugSymbol,
        includedInList:
          symbolList.includes(
            debugSymbol
          )
      }
    );
  }

  const concurrency =
    Number(
      config.SCAN_CONCURRENCY ||
        DEFAULT_SCAN_CONCURRENCY
    );

  const scanned =
    await mapWithConcurrency(
      symbolList,
      concurrency,
      async (symbol) => {
        checked +=
          1;

        try {
          const result =
            await getDailyRoot(
              symbol,
              { requireCurrentDayCandle }
            );

          if (
            !result
          ) {
            if (
              ROOT_DEBUG_SYMBOLS.has(
                symbol
              )
            ) {
              console.log(
                '[root-debug] no root result',
                {
                  symbol
                }
              );
            }

            return null;
          }

          const activeRoot =
            activeRoots.get(
              symbol
            );

          if (
            activeRoot &&
            activeRoot.dailyCandleTime !==
              result.dailyCandleTime
          ) {
            activeRoots.delete(
              symbol
            );
          }

          const currentRoot =
            result.root;

          const persistedRoot =
            persistedRoots.get(
              symbol
            );

          const persistedMatchesDailyCandle =
            persistedRoot &&
            Number(
              persistedRoot.dailyCandleTime ||
                0
            ) ===
              Number(
                result.dailyCandleTime ||
                  0
              );

          const activeMatchesDailyCandle =
            activeRoot &&
            Number(
              activeRoot.dailyCandleTime ||
                0
            ) ===
              Number(
                result.dailyCandleTime ||
                  0
              );

          if (
            currentRoot
          ) {
            if (
              currentRoot.positiveFlip
            ) {
              macdFlipMatches +=
                1;
            }

            if (
              currentRoot.openAndPriceAboveMa7
            ) {
              maMatches +=
                1;
            }

            activeRoots.set(
              symbol,
              {
                dailyCandleTime:
                  result.dailyCandleTime,
                root:
                  currentRoot
              }
            );

            if (
              ROOT_DEBUG_SYMBOLS.has(
                symbol
              )
            ) {
              console.log(
                '[root-debug] included in collected roots',
                {
                  symbol,
                  reason:
                    currentRoot.reason,
                  positiveFlip:
                    currentRoot.positiveFlip,
                  openAndPriceAboveMa7:
                    currentRoot.openAndPriceAboveMa7
                }
              );
            }
          } else if (
            persistedMatchesDailyCandle &&
            !activeMatchesDailyCandle
          ) {
            activeRoots.set(
              symbol,
              {
                dailyCandleTime:
                  result.dailyCandleTime,
                root:
                  {
                    symbol,
                    dailyCandleTime:
                      result.dailyCandleTime,
                    reason:
                      persistedRoot.reason
                  }
              }
            );
          }

          const rootToMonitor =
            currentRoot ||
            (
              activeMatchesDailyCandle &&
              activeRoot.root
            ) ||
            (
              persistedMatchesDailyCandle
                ? {
                    symbol,
                    dailyCandleTime:
                      result.dailyCandleTime,
                    reason:
                      persistedRoot.reason
                  }
                : null
            );

          if (
            !rootToMonitor
          ) {
            return null;
          }

          return {
            symbol,
            dailyCandleTime:
              result.dailyCandleTime,
            reason:
              rootToMonitor.reason,
            root:
              rootToMonitor,
            currentCriteriaMatched:
              Boolean(
                currentRoot
              ),
            newlyDiscovered:
              Boolean(
                currentRoot
              )
          };
        } catch (error) {
          errors +=
            1;

          console.error(
            `[strategyEngine] Root scan failed for ${symbol}:`,
            error.message
          );

          return null;
        }
      }
    );

  const roots =
    scanned.filter(
      Boolean
    );

  console.log(
    `[strategyEngine] Root scan checked=${checked}, ` +
      `validRoots=${roots.length}, ` +
      `MACD-flip=${macdFlipMatches}, ` +
      `above-7MA=${maMatches}, errors=${errors}.`
  );

  for (
    const debugSymbol of
    ROOT_DEBUG_SYMBOLS
  ) {
    console.log(
      '[root-debug] current summary membership',
      {
        symbol:
          debugSymbol,
        included:
          roots.some(
            (root) =>
              root.symbol ===
              debugSymbol &&
              root.currentCriteriaMatched
          )
      }
    );
  }

  return roots;
}

async function dispatchRoots(
  roots
) {
  const concurrency =
    Number(
      config.DISPATCH_CONCURRENCY ||
        DEFAULT_DISPATCH_CONCURRENCY
    );

  await mapWithConcurrency(
    roots,
    concurrency,
    async (root) => {
      try {
        await evaluateSymbol(
          root.symbol,
          {
            discoveredRoot:
              root
          }
        );
      } catch (error) {
        console.error(
          `MTF evaluation failed for ${root.symbol}:`,
          error.message
        );
      }
    }
  );
}

function currentCriteriaRoots(
  roots
) {
  return (
    roots ||
    []
  ).filter(
    (root) =>
      root.currentCriteriaMatched
  );
}

async function runInitialScan(
  symbolList
) {
  return runExclusiveBatchScan(async () => {
    const roots =
      await collectCurrentRoots(
        symbolList,
        { requireCurrentDayCandle: true }
      );

    const summary =
      currentCriteriaRoots(
        roots
      );

    for (
      const symbol of
      ROOT_DEBUG_SYMBOLS
    ) {
      console.log(
        '[root-debug] startup summary membership',
        {
          symbol,
          included:
            summary.some(
              (root) =>
                root.symbol ===
                symbol
            )
        }
      );
    }

    await Promise.all([
      sendRootSummary(
        summary,
        'startup'
      ),
      dispatchRoots(
        roots
      )
    ]);
  });
}

async function runDailyOpenBoundaryScan() {
  if (
    dailyOpenScanRunning
  ) {
    return;
  }

  dailyOpenScanRunning =
    true;

  try {
    await runExclusiveBatchScan(async () => {
      lastDailyOpenBoundaryAt =
        Date.now();

      marketDataCache.clear();
      pendingLiveRoots.clear();

      const roots =
        await collectCurrentRoots(
          [
            ...symbols
          ],
          { requireCurrentDayCandle: true }
        );

      const summary =
        currentCriteriaRoots(
          roots
        );

      for (
        const symbol of
        ROOT_DEBUG_SYMBOLS
      ) {
        console.log(
          '[root-debug] daily-open summary membership',
          {
            symbol,
            included:
              summary.some(
                (root) =>
                  root.symbol ===
                  symbol
              )
          }
        );
      }

      await Promise.all([
        sendRootSummary(
          summary,
          'daily-open'
        ),
        dispatchRoots(
          roots
        )
      ]);
    });
  } catch (error) {
    console.error(
      '1D open boundary scan failed:',
      error
    );
  } finally {
    dailyOpenScanRunning =
      false;
  }
}

async function runBoundaryScan() {
  if (
    boundaryScanRunning
  ) {
    return;
  }

  if (
    isDailyOpenScanEnabled() &&
    Date.now() -
      lastDailyOpenBoundaryAt <
      60 * 1000
  ) {
    return;
  }

  boundaryScanRunning =
    true;

  try {
    await runExclusiveBatchScan(async () => {
      marketDataCache.clear();

      const roots =
        await collectCurrentRoots(
          [
            ...symbols
          ],
          { requireCurrentDayCandle: true }
        );

      const summary =
        currentCriteriaRoots(
          roots
        );

      for (
        const symbol of
        ROOT_DEBUG_SYMBOLS
      ) {
        console.log(
          '[root-debug] boundary summary membership',
          {
            symbol,
            included:
              summary.some(
                (root) =>
                  root.symbol ===
                  symbol
              )
          }
        );
      }

      await Promise.all([
        sendRootSummary(
          summary,
          'boundary'
        ),
        dispatchRoots(
          roots
        )
      ]);
    });
  } catch (error) {
    console.error(
      'Boundary scan failed:',
      error
    );
  } finally {
    boundaryScanRunning =
      false;
  }
}

async function drainDeferredSymbols() {
  if (
    !startupReady ||
    batchScanRunning ||
    deferredSymbols.size ===
      0
  ) {
    return;
  }

  const pending =
    [
      ...deferredSymbols
    ];

  deferredSymbols.clear();

  await mapWithConcurrency(
    pending,
    Number(
      config.DISPATCH_CONCURRENCY ||
        DEFAULT_DISPATCH_CONCURRENCY
    ),
    async (symbol) => {
      await processSymbol(
        symbol
      );
    }
  );
}

function resolveBoundaryScanTimeframe() {
  const configuredMs =
    Number(
      config.BOUNDARY_SCAN_INTERVAL_MS ||
        15 *
          60 *
          1000
    );

  const exact =
    Object.entries(
      BYBIT_TF_MS
    ).find(
      ([, ms]) =>
        ms ===
        configuredMs
    );

  if (
    exact
  ) {
    return exact[0];
  }

  const sorted =
    Object.entries(
      BYBIT_TF_MS
    ).sort(
      (a, b) =>
        a[1] -
        b[1]
    );

  for (
    const [
      timeframe,
      ms
    ] of sorted
  ) {
    if (
      configuredMs <=
      ms
    ) {
      return timeframe;
    }
  }

  return '15';
}

function nextWallClockBoundaryDelayMs(
  timeframe =
    '15',
  settleBufferMs = BOUNDARY_SETTLE_BUFFER_MS
) {
  const intervalMs =
    BYBIT_TF_MS[
      String(
        timeframe
      )
    ] ||
    BYBIT_TF_MS[
      '15'
    ];

  const now =
    Date.now();

  const remainder =
    now %
    intervalMs;

  if (
    remainder ===
    0
  ) {
    return (
      intervalMs +
      settleBufferMs
    );
  }

  const nextBoundary =
    now +
    (
      intervalMs -
      remainder
    );

  return Math.max(
    250,
    nextBoundary -
      now +
      settleBufferMs
  );
}

function scheduleNextBoundary() {
  const timeframe =
    resolveBoundaryScanTimeframe();

  const timer =
    setTimeout(
      async () => {
        await runBoundaryScan();
        scheduleNextBoundary();
      },
      nextWallClockBoundaryDelayMs(
        timeframe,
        BOUNDARY_SETTLE_BUFFER_MS
      )
    );

  timer.unref?.();
}

function scheduleNextDailyOpenBoundary() {
  const settleBuffer =
    Math.max(
      500,
      Number(
        config.DAILY_OPEN_SETTLE_BUFFER_MS ||
          DAILY_OPEN_SETTLE_BUFFER_MS
      )
    );

  const timer =
    setTimeout(
      async () => {
        await runDailyOpenBoundaryScan();
        scheduleNextDailyOpenBoundary();
      },
      nextWallClockBoundaryDelayMs(
        'D',
        settleBuffer
      )
    );

  timer.unref?.();
}

async function performDailyCleanup() {
  if (
    cleanupRunning
  ) {
    return;
  }

  const interval =
    Number(
      config.DAILY_CLEANUP_INTERVAL_MS ||
        24 *
          60 *
          60 *
          1000
    );

  if (
    Date.now() -
      lastCleanupAt <
    interval
  ) {
    return;
  }

  cleanupRunning =
    true;

  try {
    await purgeStaleCache();

    if (
      typeof bybitWs.cleanupCache ===
      'function'
    ) {
      bybitWs.cleanupCache(
        interval
      );
    }

    lastCleanupAt =
      Date.now();
  } catch (error) {
    console.error(
      'Daily cache cleanup failed:',
      error
    );
  } finally {
    cleanupRunning =
      false;
  }
}

async function syncOpenTradesFromMarket() {
  if (
    tradeSyncRunning
  ) {
    return;
  }

  tradeSyncRunning =
    true;

  try {
    const trades =
      await listOpenTrades();

    await mapWithConcurrency(
      trades,
      Number(
        config.DISPATCH_CONCURRENCY ||
          DEFAULT_DISPATCH_CONCURRENCY
      ),
      async (trade) => {
        try {
          const [
            marketData,
            dailyCandles
          ] =
            await Promise.all([
              getMarketDataCached(
                trade.symbol
              ),
              getCandles(
                trade.symbol,
                'D'
              )
            ]);

          const currentPrice =
            Number(
              marketData.lastPrice ||
                0
            );

          if (
            currentPrice >
            0
          ) {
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
  } finally {
    tradeSyncRunning =
      false;
  }
}

async function replayBufferedKlines() {
  const buffered =
    [
      ...bufferedKlines.values()
    ];

  bufferedKlines.clear();

  await mapWithConcurrency(
    buffered,
    Number(
      config.SCAN_CONCURRENCY ||
        DEFAULT_SCAN_CONCURRENCY
    ),
    async (item) => {
      await saveKline(
        item.symbol,
        item.timeframe,
        item.candle
      );
    }
  );
}

async function waitForWebSocketSnapshots(
  timeoutMs
) {
  const wait =
    Math.max(
      0,
      Number(
        timeoutMs ||
          0
      )
    );

  if (
    wait >
    0
  ) {
    await delay(
      wait
    );
  }
}

async function bootstrapStrategy() {
  if (
    bootstrapped
  ) {
    return;
  }

  bootstrapped =
    true;

  setupKeepAlive();

  if (
    !config.USE_WS
  ) {
    throw new Error(
      'This strategyEngine requires USE_WS=true for live operation.'
    );
  }

  const symbolList =
    await discoverSymbols();

  bybitWs.on(
    'kline',
    handleKline
  );

  bybitWs.on(
    'market',
    handleMarketUpdate
  );

  bybitWs.connect();

  bybitWs.subscribe(
    symbolList,
    TIMEFRAMES
  );

  seedingHistory =
    true;

  try {
    await seedHistoricalCandles(
      symbolList
    );
  } finally {
    seedingHistory =
      false;
  }

  await replayBufferedKlines();

  await waitForWebSocketSnapshots(
    config.WS_INITIAL_SCAN_TIMEOUT
  );

  await performDailyCleanup();

  await runInitialScan(
    symbolList
  );

  startupReady =
    true;

  await drainDeferredSymbols();

  const cleanupInterval =
    Number(
      config.DAILY_CLEANUP_INTERVAL_MS ||
        24 *
          60 *
          60 *
          1000
    );

  if (
    cleanupInterval >
    0
  ) {
    const cleanupTimer =
      setInterval(
        () =>
          void performDailyCleanup(),
        cleanupInterval
      );

    cleanupTimer.unref?.();
  }

  if (
    isDailyOpenScanEnabled()
  ) {
    scheduleNextDailyOpenBoundary();
  }

  if (
    isBoundaryScanEnabled()
  ) {
    scheduleNextBoundary();
  }
}

module.exports = {
  bootstrapStrategy,
  performDailyCleanup,
  evaluateAndDispatchSymbol:
    evaluateSymbol,
  syncOpenTradesFromMarket,
  runBoundaryScan,
  runDailyOpenBoundaryScan
};
