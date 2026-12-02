const config = require('../config');
const macdModule = require('./macd');
const { evaluateMtfAlignment, REQUIRED_MTF_TFS } = require('./mtfAlignment');
const { getTradingViewRating } = require('./tradingviewRating');

const HISTOGRAM_EPSILON = 1e-9;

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

function calculateSma(values, period) {
  if (!Array.isArray(values) || period <= 0 || values.length < period) {
    return null;
  }

  const slice = values.slice(-period);
  let sum = 0;

  for (const val of slice) {
    const num = Number(val);
    if (!Number.isFinite(num)) return null;
    sum += num;
  }

  return sum / period;
}

function detectDailyRootSignal(dailyCandles, { symbol = '', lastPrice = null } = {}) {
  const sorted = sortCandlesAsc(dailyCandles);
  if (sorted.length < 8) return null;

  const priorCandle = sorted[sorted.length - 2];
  const currentCandle = sorted[sorted.length - 1];

  const dailyCandleTime = getCandleTimestamp(currentCandle);
  const openPrice = Number(currentCandle?.open ?? 0);
  const referencePrice =
    Number(lastPrice) > 0
      ? Number(lastPrice)
      : Number(currentCandle?.close ?? openPrice ?? 0);

  const priorClose = Number(priorCandle?.close ?? 0);
  const priorOpen = Number(priorCandle?.open ?? 0);
  const priorWasRed =
    Number.isFinite(priorClose) &&
    Number.isFinite(priorOpen) &&
    priorClose < priorOpen;

  const closesThroughPrior = sorted
    .slice(0, -1)
    .map((c) => Number(c.close))
    .filter(Number.isFinite);
  const closesThroughCurrent = [
    ...closesThroughPrior,
    Number.isFinite(referencePrice) && referencePrice > 0
      ? referencePrice
      : Number(currentCandle?.close)
  ].filter(Number.isFinite);

  const ma7Prior = calculateSma(closesThroughPrior, 7);
  const ma7Current = calculateSma(closesThroughCurrent, 7);

  const openAndPriceAboveMa7 =
    ma7Current !== null &&
    openPrice > 0 &&
    referencePrice > 0 &&
    openPrice > ma7Current &&
    referencePrice > ma7Current;

  let positiveFlip = false;
  if (sorted.length >= 27) {
    const { histogram } = computeMacdSeries(sorted, {
      useOpenForLastCandle: true
    });

    if (Array.isArray(histogram) && histogram.length >= 2) {
      const prevHist = Number(histogram[histogram.length - 2]);
      const currHist = Number(histogram[histogram.length - 1]);

      positiveFlip =
        Number.isFinite(prevHist) &&
        Number.isFinite(currHist) &&
        prevHist < -HISTOGRAM_EPSILON &&
        currHist > HISTOGRAM_EPSILON &&
        (priorWasRed || prevHist < 0);
    }
  }

  if (!positiveFlip && !openAndPriceAboveMa7) {
    return null;
  }

  const reasons = [];
  if (positiveFlip) {
    reasons.push('1D MACD histogram flipped positive at open');
  }
  if (openAndPriceAboveMa7) {
    reasons.push('1D open and price above 7MA');
  }

  return {
    symbol,
    timeframe: 'D',
    dailyCandleTime,
    positiveFlip,
    openAndPriceAboveMa7,
    ma7Current,
    ma7Prior,
    openPrice,
    currentPrice: referencePrice,
    reason: reasons.join(' + ')
  };
}

function evaluateLiquidity(marketData = {}) {
  const minVolume24hUsd = Number(config.MIN_VOLUME_24H_USD || 0);
  const maxSpreadPct = Number(config.MAX_SPREAD_PCT || 100);
  const minDepthUsd = Number(config.MIN_TOP_OF_BOOK_DEPTH_USD || 0);

  const volume24hUsd = Number(marketData.volume24hUsd || 0);
  const spreadPct = Number(marketData.spreadPct ?? 0);
  const depthUsd = Number(marketData.topOfBookDepthUsd || 0);

  const volumeOk = minVolume24hUsd <= 0 || volume24hUsd >= minVolume24hUsd;
  const spreadOk = maxSpreadPct <= 0 || spreadPct <= maxSpreadPct;
  const depthOk = minDepthUsd <= 0 || depthUsd >= minDepthUsd;

  return {
    valid: volumeOk && spreadOk && depthOk,
    volumeOk,
    spreadOk,
    depthOk
  };
}

async function resolveTradingViewScore(symbol) {
  if (typeof getTradingViewRating !== 'function') {
    return {
      tvScore: null,
      tvScorePercent: null,
      tvScoreLabel: 'N/A',
      tvScoreAvailable: false
    };
  }

  try {
    const rating = await getTradingViewRating(symbol);
    if (!rating || typeof rating !== 'object') {
      return {
        tvScore: null,
        tvScorePercent: null,
        tvScoreLabel: 'N/A',
        tvScoreAvailable: false
      };
    }

    const available = Boolean(rating.available);
    const score = Number.isFinite(Number(rating.score))
      ? Number(rating.score)
      : null;
    const percent = Number.isFinite(Number(rating.percent))
      ? Number(rating.percent)
      : score !== null
      ? Number((((score + 1) / 2) * 100).toFixed(1))
      : null;

    return {
      tvScore: score,
      tvScorePercent: percent,
      tvScoreLabel: rating.label || (available ? 'Neutral' : 'N/A'),
      tvScoreAvailable: available
    };
  } catch (_) {
    return {
      tvScore: null,
      tvScorePercent: null,
      tvScoreLabel: 'N/A',
      tvScoreAvailable: false
    };
  }
}

function computeCustomScore({ mtf, dailyRoot, liquidity }) {
  const mtfRatio =
    REQUIRED_MTF_TFS.length > 0
      ? Number(mtf.bullish || 0) / REQUIRED_MTF_TFS.length
      : 0;

  let score = Math.round(mtfRatio * 60);
  if (dailyRoot) score += 20;
  if (dailyRoot?.positiveFlip) score += 10;
  if (dailyRoot?.openAndPriceAboveMa7) score += 10;
  if (!liquidity?.valid) score = Math.max(0, score - 25);

  let label = 'Weak';
  if (score >= 85) label = 'Strong';
  else if (score >= 65) label = 'Moderate';
  else if (score >= 40) label = 'Developing';

  return {
    customScore: score,
    customScoreLabel: label
  };
}

async function evaluateSignal(
  symbol,
  candlesByTf = {},
  marketData = {},
  options = {}
) {
  const {
    monitorActiveRoot = false,
    activeRootDailyCandleTime = null,
    activeRootReason = null,
    previousMtfSnapshot = null
  } = options;

  const dailyCandles = sortCandlesAsc(candlesByTf.D);
  const latestDailyCandle =
    dailyCandles.length > 0 ? dailyCandles[dailyCandles.length - 1] : null;

  const dailyCandleTime =
    Number(activeRootDailyCandleTime || 0) ||
    getCandleTimestamp(latestDailyCandle) ||
    null;

  const currentPrice = Number(
    marketData?.lastPrice ||
      latestDailyCandle?.close ||
      latestDailyCandle?.open ||
      0
  );

  const detectedDailyRoot = detectDailyRootSignal(dailyCandles, {
    symbol,
    lastPrice: currentPrice
  });

  const hasActiveRoot = Boolean(
    detectedDailyRoot || (monitorActiveRoot && dailyCandleTime)
  );

  const mtf = evaluateMtfAlignment(candlesByTf, previousMtfSnapshot);
  const liquidity = evaluateLiquidity(marketData);
  const tv = await resolveTradingViewScore(symbol);
  const { customScore, customScoreLabel } = computeCustomScore({
    mtf,
    dailyRoot: detectedDailyRoot,
    liquidity
  });

  const canAccept =
    hasActiveRoot &&
    mtf.aligned === true &&
    mtf.status === 'bullish' &&
    liquidity.valid === true;

  const decision = canAccept ? 'accept' : 'monitor';

  const reason =
    detectedDailyRoot?.reason ||
    activeRootReason ||
    (mtf.aligned
      ? 'MTF aligned bullish'
      : `Monitoring MTF (${mtf.bullish}/${REQUIRED_MTF_TFS.length} bullish)`);

  return {
    symbol,
    timeframe: 'D',
    dailyCandleTime,
    price: currentPrice > 0 ? currentPrice : null,
    decision,
    reason,
    hasActiveRoot,
    dailyRoot: detectedDailyRoot,
    customScore,
    customScoreLabel,
    tvScore: tv.tvScore,
    tvScorePercent: tv.tvScorePercent,
    tvScoreLabel: tv.tvScoreLabel,
    tvScoreAvailable: tv.tvScoreAvailable,
    mtfStatus: mtf.status,
    mtfValues: mtf.values,
    mtfAligned: mtf.aligned,
    mtfAlignmentFlip: mtf.alignmentFlip,
    mtfFlippedBullish: mtf.flippedBullish,
    mtfCompletingFlips: mtf.completingFlips,
    mtfLatestFlippedBullish: mtf.latestFlippedBullishTimeframe,
    mtfLatestFlipCandleTime: mtf.latestFlipCandleTime,
    mtfLatestFlipOpenPrice: mtf.latestFlipOpenPrice,
    liquidity
  };
}

module.exports = {
  evaluateSignal,
  detectDailyRootSignal,
  evaluateMtfAlignment,
  REQUIRED_MTF_TFS
};
