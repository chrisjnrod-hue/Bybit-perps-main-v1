function normalizeSide(side = 'long') {
  const s = String(side || 'long').trim().toLowerCase();
  if (s === 'short' || s === 'sell') return 'short';
  return 'long';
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

function getMa(candles, period = 14) {
  const safePeriod = Math.max(1, Math.trunc(Number(period) || 14));
  if (!Array.isArray(candles) || candles.length < safePeriod) return null;

  const closes = candles
    .slice(-safePeriod)
    .map((c) => Number(c?.close))
    .filter((v) => Number.isFinite(v) && v > 0);

  if (closes.length < safePeriod) return null;

  const sum = closes.reduce((acc, v) => acc + v, 0);
  return sum / closes.length;
}

function get14Ma(candles) {
  return getMa(candles, 14);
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
  hardMaPeriod = 14
}) {
  const price = Number(currentPrice || 0);
  const entry = Number(entryPrice || 0);
  const currentStop = Number(stopLoss || 0);
  const tp = Number(takeProfit || 0);
  const normalizedSide = normalizeSide(side);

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

  const maValue = getMa(candles, hardMaPeriod);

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

    if (maValue !== null && price < maValue) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: 'close_below_14ma'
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

    if (maValue !== null && price > maValue) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: 'close_above_14ma'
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
