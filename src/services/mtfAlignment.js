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

    // Any TF with positive open-candle histogram is bullish; multiple TFs
    // flipping on the current open candle all count as bullish.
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

    // Record TFs whose prior closed MACD candle was negative (< 0) and
    // current open-price MACD candle is positive (> 0). Other TFs only need
    // to be bullish for overall MTF alignment.
    const flippedOnCurrentOpen =
      previousHistogram !== null &&
      previousHistogram < 0 &&
      currentHistogram !== null &&
      currentHistogram > 0 &&
      currentDirection === 'bullish' &&
      lastCandleTime !== null &&
      activeOpenPrice !== null;

    if (flippedOnCurrentOpen) {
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

  let status = 'mixed';

  if (aligned) {
    status = 'bullish';
  } else if (negativeCount === REQUIRED_MTF_TFS.length) {
    status = 'negative';
  } else if (neutralCount === REQUIRED_MTF_TFS.length) {
    status = 'neutral';
  }

  // Pick strictly the single last TF & candle to flip (latest candleTime
  // first, then highest TF_ORDER on ties).
  const flipCandidates = flippedBullish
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

  const latestFlippedBullish = flipCandidates[0] || null;
  const completingFlips = latestFlippedBullish
    ? [latestFlippedBullish.timeframe]
    : [];

  const isNewUnseenFlip =
    latestFlippedBullish !== null &&
    !seenFlipKeys.has(latestFlippedBullish.flipKey);

  // Trigger on the last TF/candle to flip once all MTF timeframes are bullish.
  const alignmentFlip = aligned && isNewUnseenFlip;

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
