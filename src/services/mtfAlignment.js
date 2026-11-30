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

  for (const timeframe of REQUIRED_MTF_TFS) {
    const candles = sortCandlesAsc(candlesByTf[timeframe]);

    // Active candle: calculate MACD strictly at its open price.
    const currentHistogram = getHistogram(candles, {
      useOpenForLastCandle: true
    });

    // Previous candle: exclude the active candle and calculate strictly
    // from prior closed candle values.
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

    // Strict condition: prior MACD candle closed negative (< 0),
    // current candle flipped positive (> 0) at open price only.
    const strictCandleFlip =
      previousHistogram !== null &&
      previousHistogram < 0 &&
      currentHistogram !== null &&
      currentHistogram > 0 &&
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

  // All 4 MTF timeframes must currently be bullish.
  const aligned = bullishCount === REQUIRED_MTF_TFS.length;

  const wasPreviouslyAligned =
    previousSnapshot?.aligned === true;

  let status = 'mixed';

  if (aligned) {
    status = 'bullish';
  } else if (negativeCount === REQUIRED_MTF_TFS.length) {
    status = 'negative';
  } else if (neutralCount === REQUIRED_MTF_TFS.length) {
    status = 'neutral';
  }

  /*
   * Strict MTF alignment completion rule:
   * - All MTF timeframes are bullish (other TFs may already be bullish or
   *   have flipped earlier with prior closed negative MACD).
   * - Isolate ONLY the single last timeframe & candle that flipped positive
   *   (prev closed MACD < 0 -> current open MACD > 0).
   */
  const strictFlipCandidates = flippedBullish
    .filter((timeframe) => values[timeframe] === 'bullish')
    .map((timeframe) => ({
      timeframe,
      candleTime: flipCandleTimes[timeframe],
      openPrice: flipOpenPrices[timeframe]
    }))
    .sort((a, b) => {
      if ((b.candleTime || 0) !== (a.candleTime || 0)) {
        return (b.candleTime || 0) - (a.candleTime || 0);
      }

      return (
        (TF_ORDER[b.timeframe] || 0) -
        (TF_ORDER[a.timeframe] || 0)
      );
    });

  const latestFlippedBullish = strictFlipCandidates[0] || null;
  const completingFlips = latestFlippedBullish
    ? [latestFlippedBullish.timeframe]
    : [];

  /*
   * Trigger alignmentFlip ONLY when:
   * 1. All 4 MTF timeframes are bullish (`aligned === true`);
   * 2. It was not already aligned on the prior snapshot;
   * 3. The last timeframe/candle to flip satisfied prev closed MACD < 0
   *    and current open MACD > 0.
   */
  const alignmentFlip =
    aligned &&
    !wasPreviouslyAligned &&
    latestFlippedBullish !== null;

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
    bullish: bullishCount,
    negative: negativeCount,
    neutral: neutralCount
  };
}

module.exports = {
  evaluateMtfAlignment,
  REQUIRED_MTF_TFS
};
