const { macdSeries } = require('./macd');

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

function getCurrentAndPreviousHistogram(candles) {
  if (!Array.isArray(candles) || candles.length < 27) {
    return {
      currentHistogram: null,
      previousHistogram: null
    };
  }

  // histogram[length - 2] = prior closed candle MACD histogram
  // histogram[length - 1] = active candle MACD histogram evaluated at open price
  const { histogram } = macdSeries(candles, {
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

    // Strict flip: prior closed MACD histogram < 0 and active candle at open > 0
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

  // Only consider strict flips on the current/active candle of each timeframe.
  // If we have a previous snapshot, prioritize timeframes that were not already
  // bullish in the prior snapshot so pre-existing bullish TFs don't mask the
  // completing TF(s).
  const strictCandidates = flippedBullish
    .filter((timeframe) => values[timeframe] === 'bullish')
    .map((timeframe) => ({
      timeframe,
      candleTime: flipCandleTimes[timeframe],
      openPrice: flipOpenPrices[timeframe],
      flipKey: `${timeframe}:${flipCandleTimes[timeframe]}`,
      wasNotBullishInPrevSnapshot:
        !prevSnapshotValues || prevSnapshotValues[timeframe] !== 'bullish'
    }))
    .sort((a, b) => {
      if ((b.candleTime || 0) !== (a.candleTime || 0)) {
        return (b.candleTime || 0) - (a.candleTime || 0);
      }
      return (TF_ORDER[b.timeframe] || 0) - (TF_ORDER[a.timeframe] || 0);
    });

  // Isolate the latest candle timestamp among strict current-candle flips.
  // Supports single or multiple timeframes flipping simultaneously on that latest candle.
  const newlyTransitioned = strictCandidates.filter(
    (item) => item.wasNotBullishInPrevSnapshot
  );
  const candidatePool =
    newlyTransitioned.length > 0 ? newlyTransitioned : strictCandidates;

  const latestFlipTimestamp =
    candidatePool.length > 0
      ? Math.max(...candidatePool.map((item) => item.candleTime || 0))
      : null;

  const latestCandleCompletingFlips =
    latestFlipTimestamp !== null
      ? candidatePool.filter((item) => item.candleTime === latestFlipTimestamp)
      : [];

  const unseenCompletingFlips = latestCandleCompletingFlips.filter(
    (item) => !seenFlipKeys.has(item.flipKey)
  );

  // Trigger alignmentFlip only when alignment completes (false -> true)
  // via at least one unseen strict flip on the latest candle.
  const alignmentFlip =
    aligned &&
    !wasPreviouslyAligned &&
    unseenCompletingFlips.length > 0;

  const reportedFlips =
    unseenCompletingFlips.length > 0
      ? unseenCompletingFlips
      : latestCandleCompletingFlips;

  const completingFlips = reportedFlips.map((item) => item.timeframe);
  const latestFlippedBullish = reportedFlips[0] || null;

  // Only mark flip keys as emitted once they actually complete alignment.
  // Intermediate flips while aligned === false are NOT recorded here so they
  // cannot block the completion trigger when the final TF aligns.
  const nextEmittedFlipKeys = new Set(seenFlipKeys);
  if (alignmentFlip) {
    for (const item of unseenCompletingFlips) {
      nextEmittedFlipKeys.add(item.flipKey);
    }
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
