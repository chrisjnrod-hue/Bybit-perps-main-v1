const config = require('../config');
const { macdSeries, macdHistogram } = require('./macd');

const DEFAULT_MTF_TFS = ['5', '15', '60', '240'];
const ALLOWED_MTF_TFS = new Set(DEFAULT_MTF_TFS);

function resolveRequiredMtfTfs() {
  const configured = Array.isArray(config.MTF_TFS)
    ? config.MTF_TFS.map((tf) => String(tf).trim()).filter((tf) =>
        ALLOWED_MTF_TFS.has(tf)
      )
    : [];
  const unique = [...new Set(configured)];
  return unique.length > 0 ? unique : [...DEFAULT_MTF_TFS];
}

const REQUIRED_MTF_TFS = resolveRequiredMtfTfs();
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

function findMostRecentBullishFlip(candles, currentHistogram, previousHistogram) {
  if (!Array.isArray(candles) || candles.length < 27) {
    return null;
  }

  // Current active candle flipped positive at open price
  if (
    previousHistogram !== null &&
    previousHistogram < 0 &&
    currentHistogram !== null &&
    currentHistogram > 0
  ) {
    const last = getLastCandle(candles);
    const open = Number(last?.open ?? 0);
    return {
      candleTime: getCandleTimestamp(last),
      openPrice: Number.isFinite(open) && open > 0 ? open : null
    };
  }

  // Otherwise scan closed candles backward for the most recent negative->positive flip
  const closedCandles = candles.slice(0, -1);
  const { histogram = [] } = macdSeries(closedCandles, {
    useOpenForLastCandle: false
  });

  for (let i = histogram.length - 1; i >= 1; i -= 1) {
    const prev = histogram[i - 1];
    const curr = histogram[i];
    if (
      Number.isFinite(prev) &&
      Number.isFinite(curr) &&
      prev <= 0 &&
      curr > 0
    ) {
      const candle = closedCandles[i];
      const open = Number(candle?.open ?? 0);
      return {
        candleTime: getCandleTimestamp(candle),
        openPrice: Number.isFinite(open) && open > 0 ? open : null
      };
    }
  }

  return null;
}

function sortFlipCandidates(candidates, tfArrivalSeq = {}) {
  return [...candidates].sort((a, b) => {
    if ((b.candleTime || 0) !== (a.candleTime || 0)) {
      return (b.candleTime || 0) - (a.candleTime || 0);
    }

    const seqA = Number(tfArrivalSeq[a.timeframe] || 0);
    const seqB = Number(tfArrivalSeq[b.timeframe] || 0);
    if (seqB !== seqA) {
      return seqB - seqA;
    }

    return (TF_ORDER[b.timeframe] || 0) - (TF_ORDER[a.timeframe] || 0);
  });
}

function evaluateMtfAlignment(
  candlesByTf = {},
  previousSnapshot = null,
  options = {}
) {
  const tfArrivalSeq = options?.tfArrivalSeq || {};
  const sortedCandlesByTf = {};
  const values = {};
  const previousValues = {};
  const histogramValues = {};
  const previousHistogramValues = {};
  const candleTimes = {};
  const openPrices = {};
  const strictFlipByTf = {};
  const flippedBullish = [];
  const flipCandleTimes = {};
  const flipCandleOpenPrices = {};

  const seenFlipKeys = new Set(
    Array.isArray(previousSnapshot?.emittedFlipKeys)
      ? previousSnapshot.emittedFlipKeys
      : []
  );

  for (const timeframe of REQUIRED_MTF_TFS) {
    const candles = sortCandlesAsc(candlesByTf[timeframe]);
    sortedCandlesByTf[timeframe] = candles;

    // Active candle: calculate MACD strictly at its open price.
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
    openPrices[timeframe] = activeOpenPrice;

    // Strict flip rule: prior closed candle had negative MACD histogram (< 0),
    // and current candle at open price flipped positive (> 0).
    const strictCandleFlip =
      previousHistogram !== null &&
      previousHistogram < 0 &&
      currentHistogram !== null &&
      currentHistogram > 0 &&
      currentDirection === 'bullish' &&
      lastCandleTime !== null &&
      activeOpenPrice !== null;

    strictFlipByTf[timeframe] = strictCandleFlip;

    if (strictCandleFlip) {
      flippedBullish.push(timeframe);
      flipCandleTimes[timeframe] = lastCandleTime;
      flipCandleOpenPrices[timeframe] = activeOpenPrice;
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

  let latestFlippedBullish = null;
  let alignmentFlip = false;

  const findUnseenStrictFlip = () => {
    const freshStrictCandidates = sortFlipCandidates(
      flippedBullish
        .map((tf) => ({
          timeframe: tf,
          candleTime: flipCandleTimes[tf],
          openPrice: flipCandleOpenPrices[tf] ?? null,
          strictCandleFlip: true,
          flipKey: `${tf}:${flipCandleTimes[tf]}`
        }))
        .filter(
          (item) =>
            item.candleTime !== null && !seenFlipKeys.has(item.flipKey)
        ),
      tfArrivalSeq
    );

    return freshStrictCandidates[0] || null;
  };

  if (aligned) {
    if (previousSnapshot && !wasPreviouslyAligned) {
      // Monitored root: isolate strictly the TF(s) that just transitioned
      // from non-bullish to bullish to complete alignment.
      const newlyBullishTfs = REQUIRED_MTF_TFS.filter(
        (tf) =>
          previousSnapshot.values?.[tf] !== 'bullish' &&
          values[tf] === 'bullish'
      );

      if (newlyBullishTfs.length > 0) {
        const transitioningCandidates = sortFlipCandidates(
          newlyBullishTfs
            .filter((tf) => candleTimes[tf] !== null)
            .map((tf) => ({
              timeframe: tf,
              candleTime: candleTimes[tf],
              openPrice: openPrices[tf] ?? null,
              strictCandleFlip: strictFlipByTf[tf],
              flipKey: `${tf}:${candleTimes[tf]}`
            })),
          tfArrivalSeq
        );

        const lastTransitioning = transitioningCandidates[0];
        if (
          lastTransitioning?.strictCandleFlip &&
          !seenFlipKeys.has(lastTransitioning.flipKey)
        ) {
          latestFlippedBullish = lastTransitioning;
          alignmentFlip = true;
        }
      }

      if (!latestFlippedBullish) {
        const fallbackFresh = findUnseenStrictFlip();
        if (fallbackFresh) {
          latestFlippedBullish = fallbackFresh;
          alignmentFlip = true;
        }
      }
    } else if (previousSnapshot && wasPreviouslyAligned) {
      // Already aligned on prior scan boundary: detect fresh unseen flip
      // (prior closed candle red < 0, current candle open positive > 0).
      const freshFlip = findUnseenStrictFlip();
      if (freshFlip) {
        latestFlippedBullish = freshFlip;
        alignmentFlip = true;
      }
    } else if (!previousSnapshot) {
      // Initial 1D root discovery: show accurate last TF to flip bullish
      // (preferring current strict flip, otherwise most recent historical flip).
      const strictCandidates = sortFlipCandidates(
        flippedBullish.map((tf) => ({
          timeframe: tf,
          candleTime: flipCandleTimes[tf],
          openPrice: flipCandleOpenPrices[tf] ?? null,
          flipKey: `${tf}:${flipCandleTimes[tf]}`
        })),
        tfArrivalSeq
      );

      if (strictCandidates.length > 0) {
        latestFlippedBullish = strictCandidates[0];
        alignmentFlip = !seenFlipKeys.has(latestFlippedBullish.flipKey);
      } else {
        const historicalCandidates = sortFlipCandidates(
          REQUIRED_MTF_TFS.map((tf) => {
            const flipInfo = findMostRecentBullishFlip(
              sortedCandlesByTf[tf],
              histogramValues[tf],
              previousHistogramValues[tf]
            );
            return flipInfo?.candleTime
              ? {
                  timeframe: tf,
                  candleTime: flipInfo.candleTime,
                  openPrice: flipInfo.openPrice ?? null,
                  flipKey: `${tf}:${flipInfo.candleTime}`
                }
              : null;
          }).filter(Boolean),
          tfArrivalSeq
        );

        latestFlippedBullish = historicalCandidates[0] || null;
      }
    }
  }

  const completingFlips = latestFlippedBullish
    ? [latestFlippedBullish.timeframe]
    : [];

  const nextEmittedFlipKeys = new Set(seenFlipKeys);
  if (alignmentFlip && latestFlippedBullish?.flipKey) {
    nextEmittedFlipKeys.add(latestFlippedBullish.flipKey);
    // Mark all other strict flips that were already active in this same
    // alignment event so a second alert does not fire minutes later while
    // MTF remains continuously aligned.
    for (const tf of flippedBullish) {
      const candleTime = flipCandleTimes[tf];
      if (candleTime !== null) {
        nextEmittedFlipKeys.add(`${tf}:${candleTime}`);
      }
    }
  }

  return {
    status,
    values,
    previousValues,
    histogramValues,
    previousHistogramValues,
    candleTimes,
    aligned,
    alignmentFlip,
    flippedBullish,
    completingFlips,
    flipCandleTimes,
    flipCandleOpenPrices,
    latestFlippedBullishTimeframe:
      latestFlippedBullish?.timeframe || null,
    latestFlipCandleTime:
      latestFlippedBullish?.candleTime || null,
    latestFlipOpenPrice:
      latestFlippedBullish?.openPrice ?? null,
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
