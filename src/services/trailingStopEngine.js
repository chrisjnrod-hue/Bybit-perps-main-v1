const { ema } = require('./macd');

function normalizeSide(side = 'long') {
  const s = String(side || 'long').trim().toLowerCase();
  if (s === 'short' || s === 'sell') return 'short';
  return 'long';
}

function normalizeMaType(maType = 'SMA') {
  const raw = String(maType || 'SMA').trim().toUpperCase();
  return raw === 'EMA' ? 'EMA' : 'SMA';
}

function getLowerLow(candles, lookback = 3) {
  if (!Array.isArray(candles) || candles.length === 0) return null;

  const safeLookback = Math.max(1, Number(lookback) || 3);
  const lows = candles
    .slice(-safeLookback)
    .map((c) => Number(c?.low))
    .filter((v) => Number.isFinite(v) && v > 0);

  return lows.length ? Math.min(...lows) : null;
}

function getHigherHigh(candles, lookback = 3) {
  if (!Array.isArray(candles) || candles.length === 0) return null;

  const safeLookback = Math.max(1, Number(lookback) || 3);
  const highs = candles
    .slice(-safeLookback)
    .map((c) => Number(c?.high))
    .filter((v) => Number.isFinite(v) && v > 0);

  return highs.length ? Math.max(...highs) : null;
}

function getMa(candles, period = 14, maType = 'SMA') {
  const safePeriod = Math.max(1, Math.trunc(Number(period) || 14));
  if (!Array.isArray(candles) || candles.length < safePeriod) return null;

  const type = normalizeMaType(maType);

  if (type === 'EMA') {
    const closes = candles
      .map((c) => Number(c?.close))
      .filter((v) => Number.isFinite(v) && v > 0);

    if (closes.length < safePeriod) return null;

    const val = Number(ema(closes, safePeriod));
    return Number.isFinite(val) && val > 0 ? val : null;
  }

  const closes = candles
    .slice(-safePeriod)
    .map((c) => Number(c?.close))
    .filter((v) => Number.isFinite(v) && v > 0);

  if (closes.length < safePeriod) return null;

  const sum = closes.reduce((acc, v) => acc + v, 0);
  return sum / closes.length;
}

function get14Ma(candles) {
  return getMa(candles, 14, 'SMA');
}

function isBreakEvenEnabled(breakEvenMode, breakEvenActive) {
  if (breakEvenActive === true) return true;
  const mode = String(breakEvenMode || 'off').trim().toLowerCase();
  return ['on', 'active', 'true', '1', 'yes', 'trailing'].includes(mode);
}

function evaluateTrailingStop({
  symbol,
  side = 'long',
  entryPrice,
  stopLoss,
  takeProfit = null,
  currentPrice,
  candles = [],
  trailingLookback = 3,
  hardMaPeriod = 14,
  maEnabled = true,
  maType = 'SMA',
  useCandleCloseForMa = true,
  breakEvenMode = 'off',
  breakEvenActive = false,
  breakEvenTrailing = false,
  breakEvenTriggerPercent = 1,
  breakEvenPercent = 0.5
}) {
  const price = Number(currentPrice || 0);
  const entry = Number(entryPrice || 0);
  const currentStop = Number(stopLoss || 0);
  const tp = Number(takeProfit || 0);
  const normalizedSide = normalizeSide(side);
  const safeMaPeriod = Math.max(1, Math.trunc(Number(hardMaPeriod) || 14));
  const normalizedMaType = normalizeMaType(maType);

  if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(entry) || entry <= 0) {
    return {
      stopLoss: currentStop || stopLoss,
      stopUpdated: false,
      shouldExit: false,
      reason: 'missing_market_data'
    };
  }

  let nextStop =
    Number.isFinite(currentStop) && currentStop > 0 ? currentStop : entry;
  let stopUpdated = false;

  // Evaluate configured MA against the last CLOSED candle close by default
  const maSourceCandles =
    useCandleCloseForMa && Array.isArray(candles) && candles.length >= 2
      ? candles.slice(0, -1)
      : useCandleCloseForMa
        ? []
        : candles;
  const maValue = maEnabled
    ? getMa(maSourceCandles, safeMaPeriod, normalizedMaType)
    : null;
  const maCheckPrice = useCandleCloseForMa
    ? maSourceCandles.length > 0
      ? Number(maSourceCandles[maSourceCandles.length - 1]?.close || 0)
      : null
    : price;

  const beEnabled = isBreakEvenEnabled(breakEvenMode, breakEvenActive);
  const beTriggerPct = Math.max(0, Number(breakEvenTriggerPercent || 0));
  const beOffsetPct = Math.max(0, Number(breakEvenPercent || 0));
  const beModeTrailing =
    breakEvenTrailing === true ||
    String(breakEvenMode || '').trim().toLowerCase() === 'trailing';

  const belowReason =
    safeMaPeriod === 14 && normalizedMaType === 'SMA'
      ? 'close_below_14ma'
      : `close_below_${safeMaPeriod}${normalizedMaType.toLowerCase()}`;
  const aboveReason =
    safeMaPeriod === 14 && normalizedMaType === 'SMA'
      ? 'close_above_14ma'
      : `close_above_${safeMaPeriod}${normalizedMaType.toLowerCase()}`;

  if (normalizedSide === 'long') {
    if (Number.isFinite(tp) && tp > 0 && price >= tp) {
      return {
        stopLoss: nextStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'take_profit_hit'
      };
    }

    if (Number.isFinite(currentStop) && currentStop > 0 && price <= currentStop) {
      return {
        stopLoss: currentStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'stop_loss_hit'
      };
    }

    if (beEnabled && price >= entry * (1 + beTriggerPct / 100)) {
      const beStop = entry * (1 + beOffsetPct / 100);
      if (Number.isFinite(beStop) && beStop > nextStop && beStop < price) {
        nextStop = beStop;
        stopUpdated = true;
      }
    }

    const canTrail = !beEnabled || beModeTrailing || price <= entry * (1 + beTriggerPct / 100);
    if (canTrail) {
      const lowerLow = getLowerLow(candles, trailingLookback);
      const higherLowTrigger = lowerLow !== null ? lowerLow : entry;
      const potentialTrailing = higherLowTrigger * 0.998;

      if (
        price > entry &&
        Number.isFinite(potentialTrailing) &&
        potentialTrailing > nextStop &&
        potentialTrailing < price
      ) {
        nextStop = potentialTrailing;
        stopUpdated = true;
      }
    }

    if (
      maEnabled &&
      maValue !== null &&
      Number.isFinite(maCheckPrice) &&
      maCheckPrice > 0 &&
      maCheckPrice < maValue
    ) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: belowReason
      };
    }
  }

  if (normalizedSide === 'short') {
    if (Number.isFinite(tp) && tp > 0 && price <= tp) {
      return {
        stopLoss: nextStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'take_profit_hit'
      };
    }

    if (Number.isFinite(currentStop) && currentStop > 0 && price >= currentStop) {
      return {
        stopLoss: currentStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'stop_loss_hit'
      };
    }

    if (beEnabled && price <= entry * (1 - beTriggerPct / 100)) {
      const beStop = entry * (1 - beOffsetPct / 100);
      if (Number.isFinite(beStop) && beStop < nextStop && beStop > price) {
        nextStop = beStop;
        stopUpdated = true;
      }
    }

    const canTrail = !beEnabled || beModeTrailing || price >= entry * (1 - beTriggerPct / 100);
    if (canTrail) {
      const higherHigh = getHigherHigh(candles, trailingLookback);
      const triggerHigh = higherHigh !== null ? higherHigh : entry;
      const potentialTrailing = triggerHigh * 1.002;

      if (
        price < entry &&
        Number.isFinite(potentialTrailing) &&
        potentialTrailing < nextStop &&
        potentialTrailing > price
      ) {
        nextStop = potentialTrailing;
        stopUpdated = true;
      }
    }

    if (
      maEnabled &&
      maValue !== null &&
      Number.isFinite(maCheckPrice) &&
      maCheckPrice > 0 &&
      maCheckPrice > maValue
    ) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: aboveReason
      };
    }
  }

  return {
    stopLoss: nextStop,
    stopUpdated,
    shouldExit: false,
    reason: 'trail'
  };
}

module.exports = {
  getLowerLow,
  getHigherHigh,
  getMa,
  get14Ma,
  evaluateTrailingStop
};
