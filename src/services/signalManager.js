const config = require('../config');
const { getMtfState, setMtfState, recordSignal } = require('../db');
const { evaluateMtfAlignment } = require('./mtfAlignment');
const { sma } = require('./ma');
const { macdSeries, macdHistogram } = require('./macd');
const { calculateCustomRating } = require('./customRatingEngine');
const { getTradingViewRating } = require('./tradingviewRating');
const {
  checkLiquidity,
  getAccountEquity,
  CONFIG: liquidityConfig
} = require('./liquidityGuard');

const MTF_TIMEFRAMES = ['5', '15', '60', '240'];

const lastMtfSnapshots = new Map();
const tvRatingCacheBySymbol = new Map();

const EQUITY_CACHE_TTL_MS = Math.max(
  500,
  Number(config.ACCOUNT_EQUITY_CACHE_TTL_MS || 3000)
);

const TV_RATING_CACHE_TTL_MS = Math.max(
  5000,
  Number(config.TV_RATING_CACHE_TTL_MS || 60000)
);

const TV_UNAVAILABLE_COOLDOWN_MS = Math.max(
  5000,
  Number(config.TV_UNAVAILABLE_COOLDOWN_MS || 30000)
);

let cachedEquity = {
  totalEquityUsd: null,
  fetchedAt: 0,
  inFlight: null
};

function normalizeEpochMs(raw) {
  const num = Number(raw || 0);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

async function getCachedAccountEquity() {
  const now = Date.now();
  if (
    Number.isFinite(cachedEquity.totalEquityUsd) &&
    cachedEquity.totalEquityUsd > 0 &&
    now - cachedEquity.fetchedAt < EQUITY_CACHE_TTL_MS
  ) {
    return { totalEquityUsd: cachedEquity.totalEquityUsd };
  }

  if (cachedEquity.inFlight) {
    return cachedEquity.inFlight;
  }

  cachedEquity.inFlight = (async () => {
    try {
      const res = await getAccountEquity();
      const equity = Number(res?.totalEquityUsd);
      if (Number.isFinite(equity) && equity > 0) {
        cachedEquity.totalEquityUsd = equity;
        cachedEquity.fetchedAt = Date.now();
      }
      return res;
    } finally {
      cachedEquity.inFlight = null;
    }
  })();

  return cachedEquity.inFlight;
}

function getCandleTimestamp(candle) {
  return (
    normalizeEpochMs(
      candle?.open_time ??
        candle?.start ??
        candle?.t ??
        candle?.timestamp
    ) || 0
  );
}

function sortCandlesAsc(candles = []) {
  if (!Array.isArray(candles)) return [];
  return [...candles].sort(
    (a, b) => getCandleTimestamp(a) - getCandleTimestamp(b)
  );
}

function getCurrentPrice(ticker, latestDailyCandle) {
  const tickerPrice = Number(ticker?.lastPrice || ticker?.last || 0);
  if (tickerPrice > 0) return tickerPrice;

  return Number(latestDailyCandle?.close || latestDailyCandle?.open || 0);
}

function detectStrictBullishDailyFlip(daily = []) {
  const orderedDaily = sortCandlesAsc(daily);
  if (orderedDaily.length < 27) return false;

  const { histogram } = macdSeries(orderedDaily, {
    useOpenForLastCandle: true
  });

  if (histogram.length < 2) return false;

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
  const orderedDaily = sortCandlesAsc(daily);
  if (orderedDaily.length < 8) return null;

  const latest = orderedDaily[orderedDaily.length - 1];
  const currentOpen = Number(latest?.open || 0);
  const currentPrice = getCurrentPrice(ticker, latest);

  const recentCloses = orderedDaily
    .slice(-8, -1)
    .map((candle) => Number(candle.close || 0));

  if (recentCloses.length < 7 || currentOpen <= 0 || currentPrice <= 0) {
    return null;
  }

  const ma7 = sma(recentCloses, 7);
  const openAndPriceAboveMa7 = currentOpen > ma7 && currentPrice > ma7;
  const positiveFlip = detectStrictBullishDailyFlip(orderedDaily);

  if (!openAndPriceAboveMa7 && !positiveFlip) return null;

  let reason =
    '1D open-candle histogram flipped positive after prior closed candle was negative';

  if (openAndPriceAboveMa7 && positiveFlip) {
    reason = '1D open and current price above 7MA with positive hist flip';
  } else if (openAndPriceAboveMa7) {
    reason = '1D open and current price above 7MA';
  }

  return {
    symbol: ticker.symbol || null,
    dailyCandleTime: getCandleTimestamp(latest) || null,
    currentOpen,
    currentPrice,
    ma7,
    openAndPriceAboveMa7,
    positiveFlip,
    reason
  };
}

function detectDailyRootSignal(daily = [], ticker = {}) {
  return evaluateDailyRootCriteria(daily, ticker);
}

async function evaluateLiquiditySafe(symbol, currentPrice, ticker) {
  let liquidity = {
    valid: false,
    reason: 'Live account equity unavailable'
  };

  try {
    const { totalEquityUsd } = await getCachedAccountEquity();

    if (Number.isFinite(totalEquityUsd) && totalEquityUsd > 0) {
      const targetPositionUsd =
        (totalEquityUsd * liquidityConfig.riskPercentage) /
        liquidityConfig.stopLossPercentage;

      liquidity = checkLiquidity(
        {
          symbol,
          lastPrice: currentPrice,
          volume24hUsd: Number(
            ticker?.volume24hUsd || ticker?.turnover24h || 0
          ),
          spreadPct: Number(ticker?.spreadPct || 0),
          topOfBookDepthUsd: Number(ticker?.topOfBookDepthUsd || 0)
        },
        targetPositionUsd
      );
    }
  } catch (error) {
    console.warn(
      `[signalManager] Equity/liquidity check skipped for ${symbol}: ${error.message}`
    );
  }

  return liquidity;
}

function normalizeTvRating(raw) {
  const numericScore = Number(raw?.score);
  const numericPercent = Number(raw?.percent);
  const available =
    raw?.available === true && Number.isFinite(numericScore);

  if (!available) {
    return null;
  }

  return {
    available: true,
    score: numericScore,
    percent: Number.isFinite(numericPercent) ? numericPercent : null,
    label: raw.label || 'unrated'
  };
}

function unavailableTvRating(label = 'N/A') {
  return {
    available: false,
    score: null,
    percent: null,
    label
  };
}

async function getTvRatingSafe(symbol, dailyCandleTime = null) {
  const now = Date.now();
  const normalizedCandleTime = normalizeEpochMs(dailyCandleTime);
  const cached = tvRatingCacheBySymbol.get(symbol);

  if (
    cached &&
    cached.rating &&
    cached.dailyCandleTime === normalizedCandleTime &&
    now - cached.fetchedAt < TV_RATING_CACHE_TTL_MS
  ) {
    return cached.rating;
  }

  if (
    cached &&
    cached.unavailableUntil &&
    cached.dailyCandleTime === normalizedCandleTime &&
    now < cached.unavailableUntil
  ) {
    return cached.rating || unavailableTvRating('N/A');
  }

  try {
    const raw = await getTradingViewRating(symbol);
    const valid = normalizeTvRating(raw);

    if (valid) {
      tvRatingCacheBySymbol.set(symbol, {
        dailyCandleTime: normalizedCandleTime,
        rating: valid,
        fetchedAt: now,
        unavailableUntil: 0
      });
      return valid;
    }

    if (cached && cached.rating) {
      console.log(
        `[signalManager][TV_Diag] ${symbol} returned unavailable (${raw?.reason || raw?.label || 'unrated'}); reusing last valid cached rating.`
      );
      return cached.rating;
    }

    const fallback = unavailableTvRating(raw?.label || 'N/A');
    tvRatingCacheBySymbol.set(symbol, {
      dailyCandleTime: normalizedCandleTime,
      rating: fallback,
      fetchedAt: now,
      unavailableUntil: now + TV_UNAVAILABLE_COOLDOWN_MS
    });

    console.log(
      `[signalManager][TV_Diag] ${symbol} unavailable (${raw?.reason || raw?.label || 'no score'}); cooldown ${TV_UNAVAILABLE_COOLDOWN_MS}ms.`
    );

    return fallback;
  } catch (error) {
    console.warn(
      `[signalManager][TV_Diag] TradingView rating lookup failed for ${symbol}: ${error.message}`
    );

    if (cached && cached.rating) {
      return cached.rating;
    }

    const fallback = unavailableTvRating('N/A');
    tvRatingCacheBySymbol.set(symbol, {
      dailyCandleTime: normalizedCandleTime,
      rating: fallback,
      fetchedAt: now,
      unavailableUntil: now + TV_UNAVAILABLE_COOLDOWN_MS
    });

    return fallback;
  }
}

function resolveLatestMtfFlipFallback(mtf) {
  let bestTf = null;
  let bestTime = 0;

  for (const tf of MTF_TIMEFRAMES) {
    const t = Number(mtf.candleTimes?.[tf] || 0);
    if (t >= bestTime) {
      bestTime = t;
      bestTf = tf;
    }
  }

  const openPrice = bestTf
    ? Number(mtf.activeOpenPrices?.[bestTf] || 0)
    : 0;

  if (!bestTf || bestTime <= 0 || openPrice <= 0) {
    return null;
  }

  return {
    latestFlippedBullishTimeframe: bestTf,
    latestFlipCandleTime: bestTime,
    latestFlipOpenPrice: openPrice
  };
}

async function evaluateSignal(
  symbol,
  candlesByTf = {},
  ticker = {},
  options = {}
) {
  const daily = sortCandlesAsc(
    Array.isArray(candlesByTf.D) ? candlesByTf.D : []
  );
  if (daily.length < 8) return null;

  const latestDailyCandle = daily[daily.length - 1];
  const dailyCandleTime = getCandleTimestamp(latestDailyCandle) || null;
  const activeRootCandleTime = normalizeEpochMs(
    options.activeRootDailyCandleTime
  );

  const detectedRoot = evaluateDailyRootCriteria(daily, {
    ...ticker,
    symbol
  });

  const monitoringSameDailyRoot =
    options.monitorActiveRoot === true &&
    activeRootCandleTime !== null &&
    dailyCandleTime !== null &&
    activeRootCandleTime === dailyCandleTime;

  if (!detectedRoot && !monitoringSameDailyRoot) {
    lastMtfSnapshots.delete(symbol);
    return null;
  }

  const recentCloses = daily
    .slice(-8, -1)
    .map((candle) => Number(candle.close || 0));

  const rootCriteria = detectedRoot || {
    symbol,
    dailyCandleTime,
    currentOpen: Number(latestDailyCandle?.open || 0),
    currentPrice: getCurrentPrice(ticker, latestDailyCandle),
    ma7: sma(recentCloses, 7),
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

  const currentDailyHistogram = macdHistogram(daily, {
    useOpenForLastCandle: true
  });

  const dailyHistogramDirection =
    currentDailyHistogram > 0
      ? 'bullish'
      : currentDailyHistogram < 0
        ? 'negative'
        : 'neutral';

  const cachedSnapshot = lastMtfSnapshots.get(symbol) || null;
  const previousSnapshot =
    cachedSnapshot?.dailyCandleTime === dailyCandleTime
      ? cachedSnapshot
      : null;

  const mtf = evaluateMtfAlignment(
    {
      '5': sortCandlesAsc(candlesByTf['5'] || []),
      '15': sortCandlesAsc(candlesByTf['15'] || []),
      '60': sortCandlesAsc(candlesByTf['60'] || []),
      '240': sortCandlesAsc(candlesByTf['240'] || [])
    },
    previousSnapshot
  );

  lastMtfSnapshots.set(symbol, {
    dailyCandleTime,
    aligned: mtf.aligned,
    values: { ...mtf.values },
    candleTimes: { ...mtf.candleTimes },
    activeOpenPrices: { ...mtf.activeOpenPrices },
    emittedFlipKeys: [...(mtf.emittedFlipKeys || [])]
  });

  const [liquidity, tvRating, previousState] = await Promise.all([
    evaluateLiquiditySafe(symbol, currentPrice, ticker),
    getTvRatingSafe(symbol, dailyCandleTime),
    getMtfState(symbol, 'D')
  ]);

  let effectiveAlignmentFlip = Boolean(mtf.alignmentFlip);
  let latestFlippedTf = mtf.latestFlippedBullishTimeframe || null;
  let latestFlipTime = mtf.latestFlipCandleTime || null;
  let latestFlipOpenPrice = mtf.latestFlipOpenPrice || null;

  const transitionedToBullishInDb =
    mtf.aligned === true &&
    mtf.status === 'bullish' &&
    previousState?.state &&
    previousState.state !== 'bullish';

  if (!effectiveAlignmentFlip && transitionedToBullishInDb) {
    const fallbackFlip = resolveLatestMtfFlipFallback(mtf);
    if (fallbackFlip) {
      effectiveAlignmentFlip = true;
      latestFlippedTf = fallbackFlip.latestFlippedBullishTimeframe;
      latestFlipTime = fallbackFlip.latestFlipCandleTime;
      latestFlipOpenPrice = fallbackFlip.latestFlipOpenPrice;
    }
  }

  if (mtf.aligned || effectiveAlignmentFlip) {
    console.log(
      `[signalManager][MTF_Diag] ${symbol} aligned=${mtf.aligned} status=${mtf.status} ` +
        `prevDbState=${previousState?.state || 'none'} rawFlip=${Boolean(mtf.alignmentFlip)} ` +
        `effectiveFlip=${effectiveAlignmentFlip} latestFlipTf=${latestFlippedTf || 'none'} ` +
        `flipTime=${latestFlipTime || 0} flipOpen=${latestFlipOpenPrice || 0}`
    );
  }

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

  const decision =
    mtf.aligned && liquidity.valid ? 'accept' : 'monitor';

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
    priceAboveMa7: currentPrice > ma7,

    customScore: customRating.score,
    customScoreLabel: customRating.label,

    tvScore: tvAvailable ? numericTvScore : null,
    tvScorePercent:
      tvAvailable && Number.isFinite(numericTvPercent)
        ? numericTvPercent
        : null,
    tvScoreLabel: tvAvailable ? tvRating.label || 'unrated' : 'N/A',
    tvScoreAvailable: tvAvailable,
    tvScoreStatus: tvAvailable ? 'available' : 'unavailable',

    mtfStatus: mtf.status,
    mtfValues: mtf.values,
    mtfPreviousValues: mtf.previousValues,
    mtfHistogramValues: mtf.histogramValues,
    mtfPreviousHistogramValues: mtf.previousHistogramValues,
    mtfAligned: mtf.aligned,
    mtfAlignmentFlip: effectiveAlignmentFlip,
    mtfFlippedBullish: mtf.flippedBullish,
    mtfCompletingFlips: mtf.completingFlips,
    mtfFlipCandleTimes: mtf.flipCandleTimes,
    mtfFlipOpenPrices: mtf.flipOpenPrices,
    latestFlippedBullishTimeframe: latestFlippedTf,
    mtfLatestFlippedBullish: latestFlippedTf,
    mtfLatestFlipCandleTime: latestFlipTime,
    mtfLatestFlipOpenPrice: latestFlipOpenPrice,

    status: decision === 'accept' ? 'new' : 'monitor',
    price: currentPrice,
    liquidity,

    mtfTransition:
      previousState?.state && previousState.state !== mtf.status
        ? `${previousState.state}->${mtf.status}`
        : 'stable'
  };

  await Promise.all([
    setMtfState(symbol, 'D', mtf.status),
    recordSignal(signal)
  ]);

  return signal;
}

function pruneSignalCaches(maxAgeMs = 48 * 60 * 60 * 1000) {
  const cutoff = Date.now() - Math.max(60000, Number(maxAgeMs || 0));

  for (const [symbol, snap] of lastMtfSnapshots.entries()) {
    const ts = normalizeEpochMs(snap?.dailyCandleTime);
    if (!ts || ts < cutoff) {
      lastMtfSnapshots.delete(symbol);
    }
  }

  for (const [symbol, entry] of tvRatingCacheBySymbol.entries()) {
    const fetchedAt = Number(entry?.fetchedAt || 0);
    if (!fetchedAt || fetchedAt < cutoff) {
      tvRatingCacheBySymbol.delete(symbol);
    }
  }
}

module.exports = {
  evaluateSignal,
  detectDailyRootSignal,
  pruneSignalCaches
};
