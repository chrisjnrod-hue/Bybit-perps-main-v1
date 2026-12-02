const macdModule = require('./macd');

const REQUIRED_MTF_TFS = ['5', '15', '60', '240'];
const TF_ORDER = {
  '5': 1,
  '15': 2,
  '60': 3,
  '240': 4
};
const HISTOGRAM_EPSILON = 1e-9;
const MIN_MACD_CANDLES = 27;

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

function computeMacdSeries(candles, options = {}) {
  const fn =
    macdModule?.macdSeries ||
    macdModule?.calculateMacdSeries ||
    macdModule?.computeMacdSeries;

  if (typeof fn === 'function') {
    return fn(candles, options) || {};
  }

  return { histogram: [] };
}

function getCurrentAndPreviousHistogram(candles) {
  if (!Array.isArray(candles) || candles.length < MIN_MACD_CANDLES) {
    return {
      currentHistogram: null,
      previousHistogram: null
    };
  }

  // histogram[length - 2] = prior closed candle MACD histogram
  // histogram[length - 1] = active candle MACD histogram at open price
  const { histogram } = computeMacdSeries(candles, {
    useOpenForLastCandle: true
  });

  if (!Array.isArray(histogram) || histogram.length < 2) {
    return {
      currentHistogram: null,
      previousHistogram: null
    };
  }

  const prev = Number(histogram[histogram.length - 2]);
  const curr = Number(histogram[histogram.length - 1]);

  return {
    previousHistogram: Number.isFinite(prev) ? prev : null,
    currentHistogram: Number.isFinite(curr) ? curr : null
  };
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
  if (histogram > HISTOGRAM_EPSILON) return 'bullish';
  if (histogram < -HISTOGRAM_EPSILON) return 'negative';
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

  const prevSnapshotValues = previousSnapshot?.values || null;

  for (const timeframe of REQUIRED_MTF_TFS) {
    const candles = sortCandlesAsc(candlesByTf[timeframe]);

    const { currentHistogram, previousHistogram } =
      getCurrentAndPreviousHistogram(candles);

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

    // Guard against sub-epsilon floating-point noise around zero:
    // prior closed MACD < -EPSILON and current candle at open > +EPSILON.
    const strictCandleFlip =
      previousHistogram !== null &&
      previousHistogram < -HISTOGRAM_EPSILON &&
      currentHistogram !== null &&
      currentHistogram > HISTOGRAM_EPSILON &&
      currentDirection === 'bullish' &&
      lastCandleTime !== null &&
      lastCandleTime > 0 &&
      activeOpenPrice !== null &&
      activeOpenPrice > 0;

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

  const newlyBullishFlips = prevSnapshotValues
    ? flippedBullish.filter((tf) => prevSnapshotValues[tf] !== 'bullish')
    : flippedBullish;

  const baseFlipTfs =
    newlyBullishFlips.length > 0 ? newlyBullishFlips : flippedBullish;

  const allStrictCandidates = baseFlipTfs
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

  const unseenCandidates = allStrictCandidates.filter(
    (item) => !seenFlipKeys.has(item.flipKey)
  );

  const activeCandidates =
    unseenCandidates.length > 0 ? unseenCandidates : allStrictCandidates;

  const completingFlips = activeCandidates.map((item) => item.timeframe);
  const latestFlippedBullish = activeCandidates[0] || null;

  const alignmentFlip =
    aligned &&
    !wasPreviouslyAligned &&
    unseenCandidates.length > 0;

  const nextEmittedFlipKeys = new Set(seenFlipKeys);
  for (const item of allStrictCandidates) {
    nextEmittedFlipKeys.add(item.flipKey);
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
  REQUIRED_MTF_TFS,
  TF_ORDER,
  HISTOGRAM_EPSILON,
  sortCandlesAsc,
  getCurrentAndPreviousHistogram,
  directionFromHistogram
};
