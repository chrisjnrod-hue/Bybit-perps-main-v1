const config = require('../config');
const { getMtfState, setMtfState } = require('../db');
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
const EXTERNAL_LOOKUP_TIMEOUT_MS = Number(
  config.EXTERNAL_LOOKUP_TIMEOUT_MS || 1200
);

function withTimeout(promise, timeoutMs, fallbackValue) {
  if (!timeoutMs || timeoutMs <= 0) return promise;

  let timer = null;
  const timeoutPromise = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallbackValue), timeoutMs);
    timer.unref?.();
  });

  return Promise.race([
    Promise.resolve(promise).catch(() => fallbackValue),
    timeoutPromise
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function getCurrentPrice(ticker, latestDailyCandle) {
  const tickerPrice = Number(ticker?.lastPrice || ticker?.last || 0);
  if (tickerPrice > 0) return tickerPrice;

  return Number(latestDailyCandle?.close || latestDailyCandle?.open || 0);
}

function detectStrictBullishDailyFlip(daily = []) {
  if (!Array.isArray(daily) || daily.length < 27) return false;

  const { histogram } = macdSeries(daily, {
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
  if (!Array.isArray(daily) || daily.length < 8) return null;

  const latest = daily[daily.length - 1];
  const currentOpen = Number(latest?.open || 0);
  const currentPrice = getCurrentPrice(ticker, latest);

  const recentCloses = daily
    .slice(-8, -1)
    .map((candle) => Number(candle.close || 0));

  if (recentCloses.length < 7 || currentOpen <= 0 || currentPrice <= 0) {
    return null;
  }

  const ma7 = sma(recentCloses, 7);
  const openAndPriceAboveMa7 = currentOpen > ma7 && currentPrice > ma7;
  const positiveFlip = detectStrictBullishDailyFlip(daily);

  if (!openAndPriceAboveMa7 && !positiveFlip) return null;

  let reason =
    '1D open-candle histogram flipped positive after prior closed candle was negative';

  if (openAndPriceAboveMa7 && positiveFlip) {
    reason =
      '1D open and current price above 7MA with positive hist flip';
  } else if (openAndPriceAboveMa7) {
    reason = '1D open and current price above 7MA';
  }

  return {
    symbol: ticker.symbol || null,
    dailyCandleTime: Number(latest?.open_time || 0) || null,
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

async function evaluateSignal(
  symbol,
  candlesByTf = {},
  ticker = {},
  options = {}
) {
  const daily = Array.isArray(candlesByTf.D) ? candlesByTf.D : [];
  if (daily.length < 8) return null;

  const latestDailyCandle = daily[daily.length - 1];
  const dailyCandleTime =
    Number(latestDailyCandle?.open_time || 0) || null;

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
      '5': candlesByTf['5'] || [],
      '15': candlesByTf['15'] || [],
      '60': candlesByTf['60'] || [],
      '240': candlesByTf['240'] || []
    },
    previousSnapshot
  );

  lastMtfSnapshots.set(symbol, {
    dailyCandleTime,
    aligned: mtf.aligned,
    values: { ...mtf.values },
    candleTimes: { ...mtf.candleTimes },
    activeOpenPrices: { ...mtf.activeOpenPrices }
  });

  const [equityResult, tvResult, previousState] = await Promise.all([
    withTimeout(getAccountEquity(), EXTERNAL_LOOKUP_TIMEOUT_MS, null),
    withTimeout(getTradingViewRating(symbol), EXTERNAL_LOOKUP_TIMEOUT_MS, {
      available: false,
      score: null,
      percent: null,
      label: 'N/A'
    }),
    withTimeout(getMtfState(symbol, 'D'), EXTERNAL_LOOKUP_TIMEOUT_MS, null)
  ]);

  let liquidity = {
    valid: false,
    reason: 'Live account equity unavailable'
  };

  const totalEquityUsd = Number(equityResult?.totalEquityUsd);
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

  const customRating = calculateCustomRating({
    macdFlip: positiveFlip,
    openAboveMa7: openAndPriceAboveMa7,
    mtfStatus: mtf.status,
    liquidityValid: liquidity.valid,
    marketTrend: mtf.aligned ? 'strong' : 'mixed',
    priceBelow14Ma: false
  });

  const tvRating = tvResult || {
    available: false,
    score: null,
    percent: null,
    label: 'N/A'
  };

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

  void setMtfState(symbol, 'D', mtf.status).catch((err) => {
    console.warn(
      `[signalManager] Failed to persist MTF state for ${symbol}: ${err.message}`
    );
  });

  return signal;
}

module.exports = {
  evaluateSignal,
  detectDailyRootSignal
};
```[cite: 6, 7]
