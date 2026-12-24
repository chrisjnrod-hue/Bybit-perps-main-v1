const config = require('../config');
const { macdSeries, macdHistogram } = require('./macd');

const DEFAULT_MTF_TFS = ['5', '15', '60', '240'];
const TF_ORDER = {
  '1': 0,
  '3': 0.5,
  '5': 1,
  '15': 2,
  '30': 2.5,
  '60': 3,
  '120': 3.5,
  '240': 4,
  '360': 4.5,
  '720': 4.8,
  D: 5
};

function normalizeMtfTimeframe(tf) {
  const raw = String(tf || '').trim().toUpperCase();
  const aliases = {
    '1': '1',
    '1M': '1',
    '3': '3',
    '3M': '3',
    '5': '5',
    '5M': '5',
    '15': '15',
    '15M': '15',
    '30': '30',
    '30M': '30',
    '60': '60',
    '1H': '60',
    '120': '120',
    '2H': '120',
    '240': '240',
    '4H': '240',
    '360': '360',
    '6H': '360',
    '720': '720',
    '12H': '720',
    D: 'D',
    '1D': 'D',
    '24H': 'D'
  };
  return aliases[raw] || null;
}

function resolveRequiredMtfTfs(rawList) {
  const source = Array.isArray(rawList)
    ? rawList
    : typeof rawList === 'string' && rawList.trim()
      ? rawList.split(',')
      : DEFAULT_MTF_TFS;

  const normalized = [...new Set(source.map(normalizeMtfTimeframe).filter(Boolean))];
  return normalized.length > 0 ? normalized : [...DEFAULT_MTF_TFS];
}

const REQUIRED_MTF_TFS = resolveRequiredMtfTfs(config.MTF_TFS);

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

function isPrevCandleClosedRed(candles) {
  if (!Array.isArray(candles) || candles.length < 2) return false;
  const prev = candles[candles.length - 2];
  const prevOpen = Number(prev?.open ?? 0);
  const prevClose = Number(prev?.close ?? 0);

  return (
    Number.isFinite(prevOpen) &&
    Number.isFinite(prevClose) &&
    prevOpen > 0 &&
    prevClose > 0 &&
    prevClose < prevOpen
  );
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
    return getLastCandleTime(candles);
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
      return getCandleTimestamp(closedCandles[i]);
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
  const activeMtfTfs = Array.isArray(options?.mtfTimeframes) && options.mtfTimeframes.length > 0
    ? resolveRequiredMtfTfs(options.mtfTimeframes)
    : REQUIRED_MTF_TFS;
  const tfArrivalSeq = options?.tfArrivalSeq || {};
  const sortedCandlesByTf = {};
  const values = {};
  const previousValues = {};
  const histogramValues = {};
  const previousHistogramValues = {};
  const candleTimes = {};
  const strictFlipByTf = {};
  const flippedBullish = [];
  const flipCandleTimes = {};

  const seenFlipKeys = new Set(
    Array.isArray(previousSnapshot?.emittedFlipKeys)
      ? previousSnapshot.emittedFlipKeys
      : []
  );

  for (const timeframe of activeMtfTfs) {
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
    const prevClosedRed = isPrevCandleClosedRed(candles);

    values[timeframe] = currentDirection;
    previousValues[timeframe] = previousDirection;
    histogramValues[timeframe] = currentHistogram;
    previousHistogramValues[timeframe] = previousHistogram;
    candleTimes[timeframe] = lastCandleTime;

    // Strict flip rule: prior candle closed red with negative MACD histogram (< 0),
    // and current candle at open price flipped positive (> 0).
    const strictCandleFlip =
      prevClosedRed &&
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
    }
  }

  const bullishCount = activeMtfTfs.filter(
    (timeframe) => values[timeframe] === 'bullish'
  ).length;

  const negativeCount = activeMtfTfs.filter(
    (timeframe) => values[timeframe] === 'negative'
  ).length;

  const neutralCount = activeMtfTfs.filter(
    (timeframe) => values[timeframe] === 'neutral'
  ).length;

  const aligned = bullishCount === activeMtfTfs.length;
  const wasPreviouslyAligned = previousSnapshot?.aligned === true;

  let status = 'mixed';

  if (aligned) {
    status = 'bullish';
  } else if (negativeCount === activeMtfTfs.length) {
    status = 'negative';
  } else if (neutralCount === activeMtfTfs.length) {
    status = 'neutral';
  }

  let latestFlippedBullish = null;
  let alignmentFlip = false;

  if (aligned) {
    if (previousSnapshot && !wasPreviouslyAligned) {
      // Monitored root: isolate strictly the TF(s) that just transitioned
      // from non-bullish to bullish to complete alignment.
      const newlyBullishTfs = activeMtfTfs.filter(
        (tf) =>
          previousSnapshot.values?.[tf] !== 'bullish' &&
          values[tf] === 'bullish'
      );

      if (newlyBullishTfs.length > 0) {
        const transitioningCandidates = sortFlipCandidates(
          newlyBullishTfs.map((tf) => ({
            timeframe: tf,
            candleTime: candleTimes[tf],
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
    } else if (previousSnapshot && wasPreviouslyAligned) {
      // Same active session remained aligned across scans, but an MTF TF
      // closed red with negative histogram between scans and flipped positive
      // again on a new candle open. Emit that unseen strict flip so alerts
      // and session-capped trade-open entries do not miss it.
      const unseenStrictCandidates = sortFlipCandidates(
        flippedBullish
          .map((tf) => ({
            timeframe: tf,
            candleTime: flipCandleTimes[tf],
            strictCandleFlip: true,
            flipKey: `${tf}:${flipCandleTimes[tf]}`
          }))
          .filter((candidate) => !seenFlipKeys.has(candidate.flipKey)),
        tfArrivalSeq
      );

      if (unseenStrictCandidates.length > 0) {
        latestFlippedBullish = unseenStrictCandidates[0];
        alignmentFlip = true;
      }
    } else if (!previousSnapshot) {
      // Initial 1D root discovery: show accurate last TF to flip bullish
      // (preferring current strict flip, otherwise most recent historical flip).
      const strictCandidates = sortFlipCandidates(
        flippedBullish.map((tf) => ({
          timeframe: tf,
          candleTime: flipCandleTimes[tf],
          flipKey: `${tf}:${flipCandleTimes[tf]}`
        })),
        tfArrivalSeq
      );

      if (strictCandidates.length > 0) {
        latestFlippedBullish = strictCandidates[0];
        alignmentFlip = !seenFlipKeys.has(latestFlippedBullish.flipKey);
      } else {
        const historicalCandidates = sortFlipCandidates(
          activeMtfTfs.map((tf) => {
            const flipTime = findMostRecentBullishFlip(
              sortedCandlesByTf[tf],
              histogramValues[tf],
              previousHistogramValues[tf]
            );
            return flipTime
              ? {
                  timeframe: tf,
                  candleTime: flipTime,
                  flipKey: `${tf}:${flipTime}`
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
    latestFlippedBullishTimeframe:
      latestFlippedBullish?.timeframe || null,
    latestFlipCandleTime:
      latestFlippedBullish?.candleTime || null,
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
