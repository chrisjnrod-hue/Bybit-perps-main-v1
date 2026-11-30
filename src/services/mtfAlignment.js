const { macdHistogram } = require('./macd');

const REQUIRED_MTF_TFS = ['5', '15', '60', '240'];
const TF_ORDER = {
  '5': 1,
  '15': 2,
  '60': 3,
  '240': 4
};

function normalizeEpochMs(raw) {
  const num = Number(raw || 0);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num < 1e12 ? num * 1000 : num;
}

function getCandleTimestamp(candle) {
  if (!candle) return null;
  return normalizeEpochMs(
    candle.open_time ??
      candle.start ??
      candle.t ??
      candle.timestamp
  );
}

function sortCandlesAsc(candles) {
  if (!Array.isArray(candles)) return [];
  return [...candles].sort(
    (a, b) => (getCandleTimestamp(a) || 0) - (getCandleTimestamp(b) || 0)
  );
}

function getHistogram(candles, options = {}) {
  if (!Array.isArray(candles) || candles.length < 26) {
    return null;
  }

  const value = Number(macdHistogram(candles, options));
  return Number.isFinite(value) ? value : null;
}

function getLastCandle(candles) {
  if (!Array.isArray(candles) || candles.length === 0) return null;
  return candles[candles.length - 1];
}

function getLastCandleTime(candles) {
  const last = getLastCandle(candles);
  return getCandleTimestamp(last);
}

function getLastCandleOpen(candles) {
  const last = getLastCandle(candles);
  if (!last) return null;

  const open = Number(last.open ?? 0);
  return Number.isFinite(open) && open > 0 ? open : null;
}

function directionFromHistogram(histogram) {
  if (histogram === null) return 'neutral';
  if (histogram > 0) return 'bullish';
  if (histogram < 0) return 'negative';
  return 'neutral';
}

function evaluateMtfAlignment(candlesByTf = {}, previousSnapshot = null) {
  const values = {};
  const previousValues = {};
  const histogramValues = {};
  const previousHistogramValues = {};
  const candleTimes = {};
  const activeOpenPrices = {};
  const flippedBullish = [];
  const flipCandleTimes = {};
  const flipOpenPrices = {};

  const seenFlipKeys = new Set(
    Array.isArray(previousSnapshot?.emittedFlipKeys)
      ? previousSnapshot.emittedFlipKeys
      : []
  );

  for (const timeframe of REQUIRED_MTF_TFS) {
    const candles = sortCandlesAsc(candlesByTf[timeframe]);

    // Active candle: calculate MACD with its open price.
    const currentHistogram = getHistogram(candles, {
      useOpenForLastCandle: true
    });

    // Previous candle: exclude the active candle and calculate strictly
    // from historical closed values.
    const previousHistogram =
      candles.length >= 27
        ? getHistogram(candles.slice(0, -1), {
            useOpenForLastCandle: false
          })
        : null;

    const currentDirection = directionFromHistogram(currentHistogram);
    const previousDirection = directionFromHistogram(previousHistogram);
    const lastCandleTime = getLastCandleTime(candles);
    const activeOpenPrice = getLastCandleOpen(candles);

    values[timeframe] = currentDirection;
    previousValues[timeframe] = previousDirection;
    histogramValues[timeframe] = currentHistogram;
    previousHistogramValues[timeframe] = previousHistogram;
    candleTimes[timeframe] = lastCandleTime;
    activeOpenPrices[timeframe] = activeOpenPrice;

    // Strict flip rule: prior MACD candle closed negative (< 0) and
    // current candle at open price flipped positive (> 0).
    const strictCandleFlip =
      previousHistogram !== null &&
      previousHistogram < 0 &&
      currentHistogram !== null &&
      currentHistogram > 0 &&
      currentDirection === 'bullish' &&
      lastCandleTime !== null &&
      activeOpenPrice !== null;

    if (strictCandleFlip) {
      flippedBullish.push(timeframe);
      flipCandleTimes[timeframe] = lastCandleTime;
      flipOpenPrices[timeframe] = activeOpenPrice;
    }
  }

  const bullishCount = REQUIRED_MTF_TFS.filter(
    (timeframe) => values[timeframe] === 'bullish'
  ).length;

  const negativeCount = REQUIRED_MTF_TFS.filter(
    (timeframe) => values[timeframe] === 'negative'
  ).length;

  const neutralCount = REQUIRED_MTF_TFS.filter(
    (timeframe) => values[timeframe] === 'neutral'
  ).length;

  const aligned = bullishCount === REQUIRED_MTF_TFS.length;
  const wasPreviouslyAligned = previousSnapshot?.aligned === true;

  let status = 'mixed';

  if (aligned) {
    status = 'bullish';
  } else if (negativeCount === REQUIRED_MTF_TFS.length) {
    status = 'negative';
  } else if (neutralCount === REQUIRED_MTF_TFS.length) {
    status = 'neutral';
  }

  // Isolate strictly the single latest timeframe & candle that flipped positive.
  const strictFlipCandidates = flippedBullish
    .filter((timeframe) => values[timeframe] === 'bullish')
    .map((timeframe) => ({
      timeframe,
      candleTime: flipCandleTimes[timeframe],
      openPrice: flipOpenPrices[timeframe],
      flipKey: `${timeframe}:${flipCandleTimes[timeframe]}`
    }))
    .sort((a, b) => {
      if ((b.candleTime || 0) !== (a.candleTime || 0)) {
        return (b.candleTime || 0) - (a.candleTime || 0);
      }

      return (TF_ORDER[b.timeframe] || 0) - (TF_ORDER[a.timeframe] || 0);
    });

  const latestFlippedBullish = strictFlipCandidates[0] || null;
  const completingFlips = latestFlippedBullish
    ? [latestFlippedBullish.timeframe]
    : [];

  const isNewUnseenFlip =
    latestFlippedBullish !== null &&
    !seenFlipKeys.has(latestFlippedBullish.flipKey);

  const alignmentFlip =
    aligned &&
    !wasPreviouslyAligned &&
    isNewUnseenFlip;

  const nextEmittedFlipKeys = new Set(seenFlipKeys);
  if (aligned && latestFlippedBullish) {
    nextEmittedFlipKeys.add(latestFlippedBullish.flipKey);
  }

  return {
    status,
    values,
    previousValues,
    histogramValues,
    previousHistogramValues,
    candleTimes,
    activeOpenPrices,
    aligned,
    alignmentFlip,
    flippedBullish,
    completingFlips,
    flipCandleTimes,
    flipOpenPrices,
    latestFlippedBullishTimeframe:
      latestFlippedBullish?.timeframe || null,
    latestFlipCandleTime:
      latestFlippedBullish?.candleTime || null,
    latestFlipOpenPrice:
      latestFlippedBullish?.openPrice || null,
    emittedFlipKeys: [...nextEmittedFlipKeys],
    bullish: bullishCount,
    negative: negativeCount,
    neutral: neutralCount
  };
}

module.exports = {
  evaluateMtfAlignment,
  REQUIRED_MTF_TFS
};
```[cite: 5]

---

### `signalManager.js`

```javascript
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

let cachedEquity = {
  totalEquityUsd: null,
  fetchedAt: 0,
  inFlight: null
};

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

async function getTvRatingSafe(symbol, dailyCandleTime = null) {
  const now = Date.now();
  const cached = tvRatingCacheBySymbol.get(symbol);

  if (
    cached &&
    cached.rating &&
    cached.dailyCandleTime === dailyCandleTime &&
    now - cached.fetchedAt < TV_RATING_CACHE_TTL_MS
  ) {
    return cached.rating;
  }

  try {
    const raw = await getTradingViewRating(symbol);
    const valid = normalizeTvRating(raw);

    if (valid) {
      tvRatingCacheBySymbol.set(symbol, {
        dailyCandleTime,
        rating: valid,
        fetchedAt: now
      });
      return valid;
    }

    if (cached && cached.rating) {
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

    if (cached && cached.rating) {
      return cached.rating;
    }

    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A'
    };
  }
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

  const detectedRoot = evaluateDailyRootCriteria(daily, {
    ...ticker,
    symbol
  });

  const monitoringSameDailyRoot =
    options.monitorActiveRoot === true &&
    Number(options.activeRootDailyCandleTime || 0) ===
      Number(dailyCandleTime || 0);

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
    emittedFlipKeys: [...mtf.emittedFlipKeys]
  });

  const [liquidity, tvRating, previousState] = await Promise.all([
    evaluateLiquiditySafe(symbol, currentPrice, ticker),
    getTvRatingSafe(symbol, dailyCandleTime),
    getMtfState(symbol, 'D')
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

  const decision =
    mtf.aligned && liquidity.valid ? 'accept' : 'monitor';

  const latestFlippedTf = mtf.latestFlippedBullishTimeframe || null;
  const latestFlipTime = mtf.latestFlipCandleTime || null;
  const latestFlipOpenPrice = mtf.latestFlipOpenPrice || null;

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

module.exports = {
  evaluateSignal,
  detectDailyRootSignal
};
```[cite: 6]

To verify the changes after deployment: check logs for an MTF alignment alert to confirm only one completing flip timeframe/candle is reported and `tvScore` displays instead of `N/A` on subsequent MTF alerts.

<ElicitationsGroup message="If you want to inspect related modules next:">
  <Elicitation label="Inspect tradingviewRating.js" query="Can you inspect how tradingviewRating.js fetches and formats ratings when called concurrently?"/>
  <Elicitation label="Inspect telegramFormatter.js" query="Can you check telegramFormatter.js to see how MTF alignment alerts render tvScore and flip fields?"/>
  <Elicitation label="Inspect macd.js" query="Can you inspect macd.js to verify how useOpenForLastCandle calculates the active candle histogram?"/>
</ElicitationsGroup>
