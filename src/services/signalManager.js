const config = require('../config');
const { getMtfState, setMtfState } = require('../db');
const { evaluateMtfAlignment, REQUIRED_MTF_TFS } = require('./mtfAlignment');
const { sma } = require('./ma');
const { macdSeries, macdHistogram } = require('./macd');
const { calculateCustomRating } = require('./customRatingEngine');
const { getTradingViewRating } = require('./tradingviewRating');
const { evaluateAdx } = require('./adx');
const { fetchOpenInterestHistory, fetchTicker } = require('./bybitRest');
const {
  checkLiquidity,
  getAccountEquity,
  calculateTargetPositionNotional,
  isLiquidityCheckEnabled: guardIsLiquidityCheckEnabled,
  CONFIG: liquidityConfig
} = require('./liquidityGuard');

const OI_CACHE_TTL_MS = 60 * 1000;
const oiCacheBySymbol = new Map();

function normalizeTfToken(rawTf, fallback = '240') {
  const raw = String(rawTf ?? '').trim().toUpperCase();
  if (!raw) return fallback;
  if (raw === 'D' || raw === '1D' || raw === '24H') return 'D';
  if (raw === '5M') return '5';
  if (raw === '15M') return '15';
  if (raw === '1H' || raw === '60M') return '60';
  if (raw === '4H' || raw === '240M') return '240';
  return raw;
}

function getAdxGateTf() {
  return normalizeTfToken(
    config.ADX_TREND_GATE_TF ?? process.env.ADX_TREND_GATE_TF,
    '240'
  );
}

function getAdxTriggerTf() {
  return normalizeTfToken(
    config.ADX_TRIGGER_TF ?? process.env.ADX_TRIGGER_TF,
    '15'
  );
}

const HOUR_MS = 60 * 60 * 1000;
const OI_OPENING_GRACE_MS = 5 * 60 * 1000;

async function evaluateOpenInterestSafe(
  symbol,
  candles1h = [],
  currentPrice = 0,
  options = {}
) {
  const now = Date.now();
  const currentHourOpenMs = Math.floor(now / HOUR_MS) * HOUR_MS;
  const forceRefresh = options.forceRefresh === true;
  const cached = oiCacheBySymbol.get(symbol);

  if (
    !forceRefresh &&
    cached &&
    cached.timestamp >= currentHourOpenMs &&
    now - cached.timestamp < OI_CACHE_TTL_MS
  ) {
    return cached.data;
  }

  try {
    const passedLiveOi = Number(options.liveOpenInterest || 0);
    const shouldFetchTicker =
      !(passedLiveOi > 0) && typeof fetchTicker === 'function';

    const [history, liveTicker] = await Promise.all([
      typeof fetchOpenInterestHistory === 'function'
        ? fetchOpenInterestHistory(symbol, '1h', 5, {
            priority: options.priority === true
          })
        : Promise.resolve([]),
      shouldFetchTicker
        ? fetchTicker(symbol, { priority: options.priority === true }).catch(
            () => null
          )
        : Promise.resolve(null)
    ]);

    if (!Array.isArray(history) || history.length < 2) {
      return {
        available: false,
        interval: '1h',
        oiChangePct: null,
        priceChangePct: null,
        bullish: false,
        status: 'unavailable'
      };
    }

    const latestHist = history[history.length - 1];
    const prevHist = history[history.length - 2];
    const latestHistOi = Number(latestHist?.openInterest || 0);
    const prevHistOi = Number(prevHist?.openInterest || 0);
    const liveOi =
      passedLiveOi > 0
        ? passedLiveOi
        : Number(liveTicker?.openInterest || 0);

    const inOpeningGrace = now - currentHourOpenMs < OI_OPENING_GRACE_MS;
    const latestHistIsCurrentHour =
      Number(latestHist?.timestamp || 0) >= currentHourOpenMs;

    let latestOi = latestHistOi;
    let prevOi = prevHistOi;
    let oiReference = 'snapshot_1h';

    if (liveOi > 0 && latestHistOi > 0) {
      const liveVsLatestPct = ((liveOi - latestHistOi) / latestHistOi) * 100;
      const usePrevHourOiBaseline =
        inOpeningGrace && liveVsLatestPct <= 0 && prevHistOi > 0;

      latestOi = liveOi;
      prevOi = usePrevHourOiBaseline ? prevHistOi : latestHistOi;
      oiReference = usePrevHourOiBaseline
        ? 'live_vs_prev_1h'
        : latestHistIsCurrentHour
          ? 'live_vs_1h_open'
          : 'live_vs_prev_snapshot';
    }

    if (!(prevOi > 0) || !Number.isFinite(latestOi)) {
      return {
        available: false,
        interval: '1h',
        oiChangePct: null,
        priceChangePct: null,
        bullish: false,
        status: 'invalid_oi'
      };
    }

    const sorted1h = sortCandlesAsc(candles1h);
    const closed1h = sorted1h.filter(
      (c) => getCandleTimestamp(c) + HOUR_MS <= now
    );
    const prev1hCandle =
      closed1h.length > 0
        ? closed1h[closed1h.length - 1]
        : sorted1h.length >= 2
          ? sorted1h[sorted1h.length - 2]
          : null;
    const prevClose = Number(prev1hCandle?.close || 0);
    const prevOpen = Number(prev1hCandle?.open || 0);
    const latestPrice =
      Number(currentPrice || 0) > 0
        ? Number(currentPrice)
        : Number(sorted1h[sorted1h.length - 1]?.close || 0);

    const oiChangePct = ((latestOi - prevOi) / prevOi) * 100;
    const livePriceChangePct =
      prevClose > 0 && latestPrice > 0
        ? ((latestPrice - prevClose) / prevClose) * 100
        : null;

    // Match price window to OI baseline: during opening 5m (or before the new
    // hourly snapshot arrives), compare against previous 1h open so strong coins
    // aren't falsely rejected right at the top of the hour.
    const usePrevOpenRef =
      ((oiReference === 'live_vs_prev_1h' ||
        oiReference === 'live_vs_prev_snapshot') &&
        prevOpen > 0 &&
        latestPrice > 0) ||
      (inOpeningGrace &&
        (livePriceChangePct === null || livePriceChangePct <= 0) &&
        prevOpen > 0 &&
        latestPrice > 0);
    const priceChangePct = usePrevOpenRef
      ? ((latestPrice - prevOpen) / prevOpen) * 100
      : livePriceChangePct;

    const oiIncreasing = oiChangePct > 0;
    const priceIncreasing = priceChangePct !== null && priceChangePct > 0;

    let status = 'mixed';
    if (priceIncreasing && oiIncreasing) status = 'new_longs';
    else if (priceIncreasing && !oiIncreasing) status = 'short_cover';
    else if (!priceIncreasing && oiIncreasing) status = 'new_shorts';
    else if (priceChangePct !== null) status = 'long_exit';

    const data = {
      available: true,
      interval: '1h',
      latestOi,
      prevOi,
      oiChangePct: Number(oiChangePct.toFixed(2)),
      priceChangePct:
        priceChangePct !== null ? Number(priceChangePct.toFixed(2)) : null,
      oiReference,
      priceReference: usePrevOpenRef ? 'prev_1h_open' : 'prev_1h_close',
      oiIncreasing,
      priceIncreasing,
      bullish: priceIncreasing && oiIncreasing,
      status
    };

    oiCacheBySymbol.set(symbol, { timestamp: now, data });
    return data;
  } catch (error) {
    console.warn(
      `[signalManager] Open interest check failed for ${symbol}: ${error.message}`
    );
    return {
      available: false,
      interval: '1h',
      oiChangePct: null,
      priceChangePct: null,
      bullish: false,
      status: 'error'
    };
  }
}

function isLiquidityCheckEnabled() {
  if (typeof guardIsLiquidityCheckEnabled === 'function') {
    return guardIsLiquidityCheckEnabled();
  }
  const raw =
    process.env.LIQUIDITY_CHECK_ENABLED !== undefined
      ? process.env.LIQUIDITY_CHECK_ENABLED
      : config.LIQUIDITY_CHECK_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  if (typeof raw === 'boolean') {
    return raw;
  }
  return !['false', '0', 'no', 'off'].includes(String(raw).trim().toLowerCase());
}

const DEBUG_SYMBOLS = new Set([
  'TRUSTUSDT',
  'TRUTHUSDT',
  'INITUSDT',
  'RIVERUSDT'
]);

const lastMtfSnapshots = new Map();
const tvRatingCacheBySymbol = new Map();
const loggedSessionCapKeys = new Set();

const EQUITY_CACHE_TTL_MS = Math.max(
  500,
  Number(config.ACCOUNT_EQUITY_CACHE_TTL_MS || 3000)
);

const TV_RATING_CACHE_TTL_MS = Math.max(
  5000,
  Number(config.TV_RATING_CACHE_TTL_MS || 60000)
);

const EQUITY_FAIL_COOLDOWN_MS = Math.max(
  5000,
  Number(config.ACCOUNT_EQUITY_FAIL_COOLDOWN_MS || 30000)
);

let cachedEquity = {
  totalEquityUsd: null,
  source: null,
  fetchedAt: 0,
  failedAt: 0,
  inFlight: null
};

function getFallbackEquityUsd() {
  const candidates = [
    process.env.FALLBACK_ACCOUNT_EQUITY_USD,
    config.FALLBACK_ACCOUNT_EQUITY_USD,
    config.DEFAULT_ACCOUNT_EQUITY_USD,
    liquidityConfig?.fallbackEquityUsd,
    1000
  ];

  for (const raw of candidates) {
    const num = Number(raw);
    if (Number.isFinite(num) && num > 0) {
      return num;
    }
  }

  return 1000;
}

function getMaxConsecutiveRootSignals1d() {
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

async function getCachedAccountEquity() {
  const now = Date.now();

  if (
    Number.isFinite(cachedEquity.totalEquityUsd) &&
    cachedEquity.totalEquityUsd > 0 &&
    now - cachedEquity.fetchedAt < EQUITY_CACHE_TTL_MS
  ) {
    return {
      totalEquityUsd: cachedEquity.totalEquityUsd,
      source: cachedEquity.source || 'live'
    };
  }

  if (
    cachedEquity.failedAt > 0 &&
    now - cachedEquity.failedAt < EQUITY_FAIL_COOLDOWN_MS
  ) {
    return {
      totalEquityUsd: getFallbackEquityUsd(),
      source: 'fallback'
    };
  }

  if (cachedEquity.inFlight) {
    return cachedEquity.inFlight;
  }

  cachedEquity.inFlight = (async () => {
    try {
      const res = await getAccountEquity();
      const equity = Number(res?.totalEquityUsd);

      if (Number.isFinite(equity) && equity > 0) {
        const source = res?.source === 'fallback' ? 'fallback' : 'live';
        cachedEquity.totalEquityUsd = equity;
        cachedEquity.source = source;
        cachedEquity.fetchedAt = Date.now();
        cachedEquity.failedAt = 0;
        return { totalEquityUsd: equity, source };
      }

      cachedEquity.failedAt = Date.now();
      return { totalEquityUsd: getFallbackEquityUsd(), source: 'fallback' };
    } catch (error) {
      cachedEquity.failedAt = Date.now();
      console.warn(
        `[signalManager] Live equity unavailable, using fallback equity: ${error.message}`
      );
      return { totalEquityUsd: getFallbackEquityUsd(), source: 'fallback' };
    } finally {
      cachedEquity.inFlight = null;
    }
  })();

  return cachedEquity.inFlight;
}

function getCandleTimestamp(candle) {
  return Number(
    candle?.open_time ??
      candle?.start ??
      candle?.t ??
      candle?.timestamp ??
      0
  );
}

function sortCandlesAsc(candles = []) {
  if (!Array.isArray(candles)) return [];

  const sorted = [...candles].sort(
    (a, b) =>
      getCandleTimestamp(a) -
      getCandleTimestamp(b)
  );

  const deduped = [];
  const indexByTs = new Map();

  for (const candle of sorted) {
    const ts = getCandleTimestamp(candle);

    if (ts > 0 && indexByTs.has(ts)) {
      deduped[indexByTs.get(ts)] = candle;
    } else {
      if (ts > 0) {
        indexByTs.set(ts, deduped.length);
      }
      deduped.push(candle);
    }
  }

  return deduped;
}

function getCurrentPrice(ticker, latestDailyCandle) {
  const tickerPrice = Number(
    ticker?.lastPrice ||
      ticker?.last ||
      0
  );

  if (tickerPrice > 0) return tickerPrice;

  return Number(
    latestDailyCandle?.close ||
      latestDailyCandle?.open ||
      0
  );
}

function withLiveCloseOnLatestCandle(orderedDaily = [], ticker = {}) {
  if (!Array.isArray(orderedDaily) || orderedDaily.length === 0) {
    return [];
  }

  const latest = orderedDaily[orderedDaily.length - 1];
  const livePrice = getCurrentPrice(ticker, latest);

  if (!(livePrice > 0)) {
    return orderedDaily;
  }

  const next = [...orderedDaily];
  next[next.length - 1] = {
    ...latest,
    close: livePrice
  };

  return next;
}

function detectStrictBullishDailyFlip(daily = [], ticker = {}) {
  const orderedDaily = sortCandlesAsc(daily);

  if (orderedDaily.length < 27) {
    return false;
  }

  const seriesInput = withLiveCloseOnLatestCandle(
    orderedDaily,
    ticker
  );

  const { histogram } = macdSeries(seriesInput, {
    useOpenForLastCandle: false
  });

  if (histogram.length < 2) {
    return false;
  }

  const prev = histogram[histogram.length - 2];
  const curr = histogram[histogram.length - 1];

  return (
    Number.isFinite(prev) &&
    Number.isFinite(curr) &&
    prev < 0 &&
    curr > 0
  );
}

function evaluateDailyRootCriteria(daily = [], ticker = {}) {
  const symbol = String(ticker?.symbol || '')
    .trim()
    .toUpperCase();

  const debugSymbol = DEBUG_SYMBOLS.has(symbol);
  const orderedDaily = sortCandlesAsc(daily);

  if (orderedDaily.length < 8) {
    if (debugSymbol) {
      console.log(
        `[root-debug] criteria ${JSON.stringify({
          symbol,
          matched: false,
          reason:
            `Insufficient daily candles: received ${orderedDaily.length}; ` +
            'need at least 8'
        })}`
      );
    }

    return null;
  }

  const latest = orderedDaily[orderedDaily.length - 1];
  const currentOpen = Number(latest?.open || 0);
  const currentPrice = getCurrentPrice(ticker, latest);

  const recentCloses = orderedDaily
    .slice(-8, -1)
    .map((candle) =>
      Number(candle.close || 0)
    );

  const ma7 =
    recentCloses.length >= 7
      ? sma(recentCloses, 7)
      : null;

  const openAndPriceAboveMa7 =
    ma7 !== null &&
    Number.isFinite(ma7) &&
    currentOpen > 0 &&
    currentPrice > 0 &&
    currentOpen > ma7 &&
    currentPrice > ma7;

  const positiveFlip =
    detectStrictBullishDailyFlip(orderedDaily, ticker);

  if (debugSymbol) {
    const criteriaReasons = [];
    let previousHistogram = null;
    let currentHistogram = null;
    let macdReason;

    if (openAndPriceAboveMa7) {
      criteriaReasons.push(
        'MA7 criterion passed: daily open and current price are both above MA7'
      );
    } else if (
      ma7 === null ||
      !Number.isFinite(ma7)
    ) {
      criteriaReasons.push(
        'MA7 criterion failed: MA7 could not be calculated'
      );
    } else {
      if (!(currentOpen > 0)) {
        criteriaReasons.push(
          'MA7 criterion failed: current daily open is invalid or zero'
        );
      } else if (currentOpen <= ma7) {
        criteriaReasons.push(
          `MA7 criterion failed: daily open ${currentOpen} is not above MA7 ${ma7}`
        );
      }

      if (!(currentPrice > 0)) {
        criteriaReasons.push(
          'MA7 criterion failed: current price is invalid or zero'
        );
      } else if (currentPrice <= ma7) {
        criteriaReasons.push(
          `MA7 criterion failed: current price ${currentPrice} is not above MA7 ${ma7}`
        );
      }
    }

    if (orderedDaily.length < 27) {
      macdReason =
        `MACD flip criterion failed: received ${orderedDaily.length} ` +
        'daily candles; need at least 27';
    } else {
      const seriesInput = withLiveCloseOnLatestCandle(
        orderedDaily,
        ticker
      );

      const { histogram = [] } = macdSeries(seriesInput, {
        useOpenForLastCandle: false
      });

      if (histogram.length >= 2) {
        previousHistogram =
          histogram[histogram.length - 2];
        currentHistogram =
          histogram[histogram.length - 1];
      }

      if (positiveFlip) {
        macdReason =
          'MACD flip criterion passed: previous histogram < 0 and current histogram > 0';
      } else if (histogram.length < 2) {
        macdReason =
          'MACD flip criterion failed: fewer than 2 histogram values were produced';
      } else if (
        !Number.isFinite(previousHistogram) ||
        !Number.isFinite(currentHistogram)
      ) {
        macdReason =
          'MACD flip criterion failed: histogram values are not finite';
      } else {
        macdReason =
          `MACD flip criterion failed: expected previous < 0 and current > 0; ` +
          `got previous=${previousHistogram}, current=${currentHistogram}`;
      }
    }

    criteriaReasons.push(macdReason);

    console.log(
      `[root-debug] criteria ${JSON.stringify({
        symbol,
        candleTime: getCandleTimestamp(latest),
        candlesReceived: orderedDaily.length,
        latestOpen: currentOpen,
        latestClose: Number(latest?.close || 0),
        tickerLastPrice: Number(
          ticker?.lastPrice ||
            ticker?.last ||
            0
        ),
        evaluatedCurrentPrice: currentPrice,
        previousSevenDailyCloses: recentCloses,
        ma7,
        openAboveMa7:
          ma7 !== null &&
          Number.isFinite(ma7) &&
          currentOpen > ma7,
        priceAboveMa7:
          ma7 !== null &&
          Number.isFinite(ma7) &&
          currentPrice > ma7,
        openAndPriceAboveMa7,
        previousHistogram,
        currentHistogram,
        positiveFlip,
        matched:
          openAndPriceAboveMa7 ||
          positiveFlip,
        reason: criteriaReasons.join('; ')
      })}`
    );
  }

  if (!openAndPriceAboveMa7 && !positiveFlip) {
    return null;
  }

  let reason =
    '1D histogram flipped positive after prior closed candle was negative';

  if (openAndPriceAboveMa7 && positiveFlip) {
    reason =
      '1D open and current price above 7MA with positive hist flip';
  } else if (openAndPriceAboveMa7) {
    reason =
      '1D open and current price above 7MA';
  }

  return {
    symbol: ticker.symbol || null,
    dailyCandleTime:
      getCandleTimestamp(latest) ||
      null,
    currentOpen,
    currentPrice,
    ma7,
    openAndPriceAboveMa7,
    positiveFlip,
    reason
  };
}

function detectDailyRootSignal(
  daily = [],
  ticker = {}
) {
  return evaluateDailyRootCriteria(
    daily,
    ticker
  );
}

async function evaluateLiquiditySafe(
  symbol,
  currentPrice,
  ticker
) {
  let totalEquityUsd = getFallbackEquityUsd();
  let equitySource = 'fallback';

  try {
    const equityRes = await getCachedAccountEquity();
    const numericEquity = Number(equityRes?.totalEquityUsd);

    if (Number.isFinite(numericEquity) && numericEquity > 0) {
      totalEquityUsd = numericEquity;
      equitySource = equityRes?.source === 'live' ? 'live' : 'fallback';
    }
  } catch (error) {
    console.warn(
      `[signalManager] Equity lookup failed for ${symbol}, using fallback $${totalEquityUsd}: ${error.message}`
    );
  }

  if (!isLiquidityCheckEnabled()) {
    return {
      valid: true,
      reason: 'liquidity_check_disabled',
      equitySource,
      equityUsd: totalEquityUsd
    };
  }

  try {
    const riskPct =
      Number(liquidityConfig?.riskPercentage) > 0
        ? Number(liquidityConfig.riskPercentage)
        : 0.01;
    const slPct =
      Number(liquidityConfig?.stopLossPercentage) > 0
        ? Number(liquidityConfig.stopLossPercentage)
        : 0.015;
    const targetPositionUsd =
      typeof calculateTargetPositionNotional === 'function'
        ? calculateTargetPositionNotional(totalEquityUsd, {
            leverage: config.DEFAULT_LEVERAGE,
            maxOpenTrades: config.MAX_OPEN_TRADES,
            stopLossPercentage: slPct,
            riskPercentage: riskPct
          }).rawPositionNotional
        : (totalEquityUsd * riskPct) / slPct;

    const checked = checkLiquidity(
      {
        symbol,
        lastPrice: currentPrice,
        volume24hUsd: Number(
          ticker?.volume24hUsd ||
            ticker?.turnover24h ||
            0
        ),
        spreadPct: Number(
          ticker?.spreadPct ||
            0
        ),
        topOfBookDepthUsd: Number(
          ticker?.topOfBookDepthUsd ||
            0
        )
      },
      targetPositionUsd
    );

    return {
      ...checked,
      equitySource,
      equityUsd: totalEquityUsd
    };
  } catch (error) {
    console.warn(
      `[signalManager] Liquidity check failed for ${symbol}: ${error.message}`
    );
    return {
      valid: false,
      reason: 'liquidity_check_error',
      equitySource,
      equityUsd: totalEquityUsd
    };
  }
}

function normalizeTvRating(raw) {
  const numericScore =
    Number(raw?.score);

  const numericPercent =
    Number(raw?.percent);

  const available =
    raw?.available === true &&
    Number.isFinite(numericScore);

  if (!available) {
    return null;
  }

  return {
    available: true,
    score: numericScore,
    percent:
      Number.isFinite(numericPercent)
        ? numericPercent
        : null,
    label:
      raw.label ||
      'unrated'
  };
}

async function getTvRatingSafe(
  symbol,
  dailyCandleTime = null,
  options = {}
) {
  const now = Date.now();
  const prewarmed = normalizeTvRating(options?.prewarmedTvRating);
  if (prewarmed) {
    tvRatingCacheBySymbol.set(symbol, {
      dailyCandleTime,
      rating: prewarmed,
      fetchedAt: now
    });
    return prewarmed;
  }

  const cached =
    tvRatingCacheBySymbol.get(symbol);

  if (
    cached &&
    cached.rating &&
    cached.dailyCandleTime ===
      dailyCandleTime &&
    now - cached.fetchedAt <
      TV_RATING_CACHE_TTL_MS
  ) {
    return cached.rating;
  }

  const maxWaitMs = Number(options?.maxWaitMs || 0);
  let timer = null;

  try {
    const fetchPromise = Promise.resolve()
      .then(() => getTradingViewRating(symbol))
      .then((raw) => normalizeTvRating(raw));

    const valid =
      maxWaitMs > 0
        ? await Promise.race([
            fetchPromise,
            new Promise((resolve) => {
              timer = setTimeout(() => resolve(undefined), maxWaitMs);
              timer.unref?.();
            })
          ])
        : await fetchPromise;

    if (valid) {
      tvRatingCacheBySymbol.set(symbol, {
        dailyCandleTime,
        rating: valid,
        fetchedAt: Date.now()
      });

      return valid;
    }

    if (valid === undefined) {
      // Timed out waiting on TradingView queue; keep cached rating if present
      // and let the background request finish warming the cache.
      fetchPromise
        .then((lateValid) => {
          if (lateValid) {
            tvRatingCacheBySymbol.set(symbol, {
              dailyCandleTime,
              rating: lateValid,
              fetchedAt: Date.now()
            });
          }
        })
        .catch(() => {});
    }

    if (cached?.rating) {
      return cached.rating;
    }

    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A'
    };
  } catch (error) {
    console.warn(
      `[signalManager] TradingView rating lookup skipped for ${symbol}: ${error.message}`
    );

    if (cached?.rating) {
      return cached.rating;
    }

    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A'
    };
  } finally {
    if (timer) {
      clearTimeout(timer);
    }
  }
}

async function evaluateSignal(
  symbol,
  candlesByTf = {},
  ticker = {},
  options = {}
) {
  const daily = sortCandlesAsc(
    Array.isArray(candlesByTf.D)
      ? candlesByTf.D
      : []
  );

  if (daily.length < 8) {
    return null;
  }

  const latestDailyCandle =
    daily[daily.length - 1];

  const dailyCandleTime =
    getCandleTimestamp(
      latestDailyCandle
    ) || null;

  const detectedRoot =
    evaluateDailyRootCriteria(daily, {
      ...ticker,
      symbol
    });

  const monitoringSameDailyRoot =
    options.monitorActiveRoot === true &&
    Number(
      options.activeRootDailyCandleTime ||
        0
    ) ===
      Number(dailyCandleTime || 0);

  if (
    !detectedRoot &&
    !monitoringSameDailyRoot
  ) {
    const existingSnapshot = lastMtfSnapshots.get(symbol);
    if (
      existingSnapshot &&
      Number(existingSnapshot.dailyCandleTime || 0) !==
        Number(dailyCandleTime || 0)
    ) {
      lastMtfSnapshots.delete(symbol);
    }
    return null;
  }

  const recentCloses = daily
    .slice(-8, -1)
    .map((candle) =>
      Number(candle.close || 0)
    );

  const rootCriteria = detectedRoot || {
    symbol,
    dailyCandleTime,
    currentOpen:
      Number(
        latestDailyCandle?.open ||
          0
      ),
    currentPrice:
      getCurrentPrice(
        ticker,
        latestDailyCandle
      ),
    ma7:
      recentCloses.length >= 7
        ? sma(recentCloses, 7)
        : null,
    openAndPriceAboveMa7: false,
    positiveFlip: false,
    reason:
      options.activeRootReason ||
      'Active 1D root; monitoring MTF alignment'
  };

  const {
    currentPrice,
    ma7,
    openAndPriceAboveMa7,
    positiveFlip,
    reason
  } = rootCriteria;

  const liveDailySeries = withLiveCloseOnLatestCandle(
    daily,
    {
      ...ticker,
      symbol
    }
  );

  const currentDailyHistogram =
    macdHistogram(liveDailySeries, {
      useOpenForLastCandle: false
    });

  const dailyHistogramDirection =
    currentDailyHistogram > 0
      ? 'bullish'
      : currentDailyHistogram < 0
        ? 'negative'
        : 'neutral';

  const cachedSnapshot =
    lastMtfSnapshots.get(symbol) || null;

  const previousSnapshot =
    cachedSnapshot?.dailyCandleTime ===
      dailyCandleTime
      ? cachedSnapshot
      : null;

  const mtfInput = {};
  for (const tf of REQUIRED_MTF_TFS) {
    mtfInput[tf] = sortCandlesAsc(candlesByTf[tf] || []);
  }

  const mtf = evaluateMtfAlignment(
    mtfInput,
    previousSnapshot,
    {
      tfArrivalSeq: options.tfArrivalSeq || {},
      mtfTimeframes: REQUIRED_MTF_TFS
    }
  );

  lastMtfSnapshots.set(symbol, {
    dailyCandleTime,
    aligned: mtf.aligned,
    values: { ...mtf.values },
    candleTimes: { ...mtf.candleTimes },
    emittedFlipKeys: [...(mtf.emittedFlipKeys || [])]
  });

  const adxGateTf = getAdxGateTf();
  const adxTriggerTf = getAdxTriggerTf();
  const adxGate = evaluateAdx(candlesByTf[adxGateTf] || [], adxGateTf, {
    period: 14,
    minAdx: 18,
    currentPrice,
    includeLive: true
  });
  const adxTrigger = evaluateAdx(
    candlesByTf[adxTriggerTf] || [],
    adxTriggerTf,
    {
      period: 14,
      minAdx: 18,
      currentPrice,
      includeLive: true
    }
  );
  const adx = {
    trendGate: adxGate,
    trigger: adxTrigger,
    passed: adxGate.passGate === true && adxTrigger.passTrigger === true
  };

  const [liquidity, tvRating, previousState, openInterest] = await Promise.all([
    evaluateLiquiditySafe(symbol, currentPrice, ticker),
    getTvRatingSafe(symbol, dailyCandleTime, {
      prewarmedTvRating: options.prewarmedTvRating || null,
      maxWaitMs: Number(options.tvMaxWaitMs || 0)
    }),
    getMtfState(symbol, 'D'),
    mtf.aligned
      ? evaluateOpenInterestSafe(symbol, candlesByTf['60'] || [], currentPrice, {
          forceRefresh: mtf.alignmentFlip === true,
          liveOpenInterest: ticker?.openInterest,
          priority: true
        })
      : Promise.resolve(null)
  ]);

  const customRating = calculateCustomRating({
    macdFlip: positiveFlip,
    openAboveMa7: openAndPriceAboveMa7,
    mtfStatus: mtf.status,
    liquidityValid: liquidity.valid,
    marketTrend: mtf.aligned ? 'strong' : 'mixed',
    priceBelow14Ma: false
  });

  const numericTvScore = Number(tvRating?.score);
  const numericTvPercent = Number(tvRating?.percent);
  const tvAvailable =
    tvRating?.available === true && Number.isFinite(numericTvScore);

  const latestFlippedTf = mtf.latestFlippedBullishTimeframe || null;
  const latestFlipTime = mtf.latestFlipCandleTime || null;
  const latestFlipOpenPrice =
    Number(mtf.latestFlipOpenPrice) > 0
      ? Number(mtf.latestFlipOpenPrice)
      : null;

  const maxTradeOpensPerRootSession = getMaxConsecutiveRootSignals1d();
  const rawSessionCount = Number(options.sessionTradeOpenCount);
  const sessionTradeOpenCount =
    Number.isFinite(rawSessionCount) && rawSessionCount >= 0
      ? Math.trunc(rawSessionCount)
      : 0;
  const isNewStrictMtfFlip =
    mtf.alignmentFlip === true &&
    Boolean(latestFlippedTf) &&
    Number(latestFlipTime) > 0;
  const sessionTradeCapReached =
    maxTradeOpensPerRootSession > 0 &&
    sessionTradeOpenCount >= maxTradeOpensPerRootSession;
  const requiresNewMtfFlip = sessionTradeOpenCount > 0;
  const blockedAwaitingNewFlip =
    !sessionTradeCapReached && requiresNewMtfFlip && !isNewStrictMtfFlip;
  const tradeBlockReason = sessionTradeCapReached
    ? `trade-open count ${sessionTradeOpenCount} reached MAX_CONSECUTIVE_ROOT_SIGNALS_1D=${maxTradeOpensPerRootSession} for active 1D root session`
    : blockedAwaitingNewFlip
      ? 'awaiting a new MTF MACD histogram flip from previous closed red to current open positive'
      : null;

  if (
    sessionTradeCapReached &&
    mtf.aligned &&
    liquidity.valid &&
    isNewStrictMtfFlip
  ) {
    const logKey = `${symbol}:${dailyCandleTime}:${sessionTradeOpenCount}`;
    if (!loggedSessionCapKeys.has(logKey)) {
      if (loggedSessionCapKeys.size > 5000) {
        loggedSessionCapKeys.clear();
      }
      loggedSessionCapKeys.add(logKey);
      console.log(
        `[signalManager] Trade entry blocked for ${symbol}: ${tradeBlockReason}`
      );
    }
  }

  const decision =
    mtf.aligned &&
    liquidity.valid &&
    !sessionTradeCapReached &&
    !blockedAwaitingNewFlip
      ? 'accept'
      : 'monitor';

  const signal = {
    symbol,
    timeframe: 'D',
    dailyCandleTime,
    decision,
    reason,

    dailyHistogram: currentDailyHistogram,
    dailyHistogramDirection,
    macdFlip: positiveFlip,
    openAboveMa7: openAndPriceAboveMa7,
    priceAboveMa7:
      ma7 !== null && Number.isFinite(ma7) ? currentPrice > ma7 : false,

    sessionTradeOpenCount,
    maxTradeOpensPerRootSession,
    maxConsecutiveRootSignals1d: maxTradeOpensPerRootSession,
    sessionTradeCapReached,
    requiresNewMtfFlip,
    isNewStrictMtfFlip,
    tradeBlockReason,

    customScore: customRating.score,
    customScoreLabel: customRating.label,

    tvScore: tvAvailable ? numericTvScore : null,
    tvScorePercent:
      tvAvailable && Number.isFinite(numericTvPercent)
        ? numericTvPercent
        : null,
    tvScoreLabel: tvAvailable ? tvRating.label || 'unrated' : 'N/A',
    tvScoreAvailable: tvAvailable,

    mtfStatus: mtf.status,
    mtfValues: mtf.values,
    mtfPreviousValues: mtf.previousValues,
    mtfHistogramValues: mtf.histogramValues,
    mtfPreviousHistogramValues: mtf.previousHistogramValues,
    mtfAligned: mtf.aligned,
    mtfAlignmentFlip: mtf.alignmentFlip,
    mtfFlippedBullish: mtf.flippedBullish,
    mtfCompletingFlips: mtf.completingFlips,
    mtfFlipCandleTimes: mtf.flipCandleTimes,
    mtfFlipCandleOpenPrices: mtf.flipCandleOpenPrices || {},
    latestFlippedBullishTimeframe: latestFlippedTf,
    mtfLatestFlippedBullish: latestFlippedTf,
    mtfLatestFlipCandleTime: latestFlipTime,
    mtfLatestFlipOpenPrice: latestFlipOpenPrice,

    status: decision === 'accept' ? 'new' : 'monitor',
    price: currentPrice,
    liquidity,
    adx,
    openInterest,

    mtfTransition:
      previousState?.state && previousState.state !== mtf.status
        ? `${previousState.state}->${mtf.status}`
        : 'stable'
  };

  await setMtfState(
    symbol,
    'D',
    mtf.status
  );

  return signal;
}

module.exports = {
  evaluateSignal,
  detectDailyRootSignal,
  getMaxConsecutiveRootSignals1d
};
