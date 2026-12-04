const { macdHistogram } = require('./macd');

const REQUIRED_MTF_TFS = ['5', '15', '60', '240'];
const TF_ORDER = {
  '5': 1,
  '15': 2,
  '60': 3,
  '240': 4
};
const HIST_EPSILON = 1e-7;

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

function hasValidCandleActivity(candle) {
  if (!candle) return false;
  const open = Number(candle.open ?? 0);
  const high = Number(candle.high ?? 0);
  const low = Number(candle.low ?? 0);
  const close = Number(candle.close ?? 0);
  const volume = Number(candle.volume ?? candle.v ?? candle.turnover ?? 0);

  if (!Number.isFinite(open) || open <= 0) return false;
  const hasRange =
    Number.isFinite(high) &&
    Number.isFinite(low) &&
    Number.isFinite(close) &&
    (high > low || close !== open);
  const hasVolume = Number.isFinite(volume) && volume > 0;

  return hasVolume || hasRange;
}

function directionFromHistogram(histogram) {
  if (histogram === null) return 'neutral';
  if (histogram > HIST_EPSILON) return 'bullish';
  if (histogram < -HIST_EPSILON) return 'negative';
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
    const lastCandle = getLastCandle(candles);

    const currentHistogram = getHistogram(candles, {
      useOpenForLastCandle: true
    });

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

    const flippedOnCurrentOpen =
      previousHistogram !== null &&
      previousHistogram < -HIST_EPSILON &&
      currentHistogram !== null &&
      currentHistogram > HIST_EPSILON &&
      currentDirection === 'bullish' &&
      lastCandleTime !== null &&
      activeOpenPrice !== null &&
      hasValidCandleActivity(lastCandle);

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

  const alignmentFlip = aligned && isNewUnseenFlip;

  if (aligned && !alignmentFlip) {
    console.log(
      `[mtfAlignment][Diag] aligned=true but alignmentFlip=false: ` +
        `flippedBullish=${JSON.stringify(flippedBullish)}, ` +
        `latestFlip=${latestFlippedBullish ? latestFlippedBullish.flipKey : 'none'}, ` +
        `seenCount=${seenFlipKeys.size}, ` +
        `hists=${JSON.stringify(histogramValues)}, prevHists=${JSON.stringify(previousHistogramValues)}`
    );
  }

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
