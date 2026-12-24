const TF_MS = {
  '5': 5 * 60 * 1000,
  '15': 15 * 60 * 1000,
  '60': 60 * 60 * 1000,
  '240': 4 * 60 * 60 * 1000,
  D: 24 * 60 * 60 * 1000
};

function normalizeSide(side = 'long') {
  const s = String(side || 'long').trim().toLowerCase();
  if (s === 'short' || s === 'sell') return 'short';
  return 'long';
}

function normalizeTimeframe(tf = 'D', fallback = 'D') {
  const raw = String(tf || '').trim().toUpperCase();
  const aliases = {
    '5': '5',
    '5M': '5',
    '15': '15',
    '15M': '15',
    '60': '60',
    '1H': '60',
    '240': '240',
    '4H': '240',
    D: 'D',
    '1D': 'D',
    '24H': 'D'
  };

  if (aliases[raw]) {
    return aliases[raw];
  }

  const fbRaw = String(fallback || 'D').trim().toUpperCase();
  return aliases[fbRaw] || 'D';
}

function normalizeMaExitMode(mode = 'close') {
  const raw = String(mode || 'close').trim().toLowerCase();
  if (raw === 'price' || raw === 'live' || raw === 'intrabar') {
    return 'price';
  }
  return 'close';
}

function toEpochMs(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) && ms > 0 ? ms : null;
  }
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    return num < 1e12 ? num * 1000 : num;
  }
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function getClosedCandles(candles = [], timeframe = 'D', nowMs = Date.now()) {
  if (!Array.isArray(candles) || candles.length === 0) {
    return [];
  }

  const normalizedTf = normalizeTimeframe(timeframe);
  const tfMs = TF_MS[normalizedTf];
  const hasTimestamps = candles.some(
    (c) => Number.isFinite(Number(c?.open_time)) && Number(c.open_time) > 0
  );

  // Preserve backward compatibility for fixtures without open_time
  if (!hasTimestamps || !tfMs) {
    return candles;
  }

  return candles.filter((c) => {
    const openTime = Number(c?.open_time || 0);
    return Number.isFinite(openTime) && openTime > 0 && openTime + tfMs <= nowMs;
  });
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

function normalizeBreakEvenMode(mode = 'off') {
  const raw = String(mode || 'off').trim().toLowerCase();
  if (raw === 'active' || raw === 'on' || raw === 'fixed' || raw === 'static') {
    return 'active';
  }
  if (raw === 'trailing' || raw === 'trail') {
    return 'trailing';
  }
  if (raw === 'both' || raw === 'auto') {
    return 'both';
  }
  return 'off';
}

function evaluateTrailingStop({
  symbol,
  side = 'long',
  entryPrice,
  stopLoss,
  takeProfit = null,
  currentPrice,
  candles = [],
  trailingCandles = null,
  maCandles = null,
  trailingTimeframe = 'D',
  maTimeframe = trailingTimeframe,
  trailingLookback = 3,
  hardMaPeriod = 14,
  maExitMode = 'close',
  breakEvenMode = 'off',
  breakEvenActive = false,
  breakEvenTrailing = false,
  breakEvenTriggerPercent = 1,
  breakEvenPercent = 0.5,
  openedAt = null,
  nowMs = Date.now()
}) {
  const price = Number(currentPrice || 0);
  const entry = Number(entryPrice || 0);
  const currentStop = Number(stopLoss || 0);
  const tp = Number(takeProfit || 0);
  const normalizedSide = normalizeSide(side);
  const safeMaPeriod = Math.max(1, Math.trunc(Number(hardMaPeriod) || 14));
  const normalizedTrailingTf = normalizeTimeframe(trailingTimeframe, 'D');
  const normalizedMaTf = normalizeTimeframe(maTimeframe, normalizedTrailingTf);
  const exitMode = normalizeMaExitMode(maExitMode);
  const openedAtMs = toEpochMs(openedAt);

  const beMode = normalizeBreakEvenMode(breakEvenMode);
  const beActiveEnabled =
    beMode === 'active' || beMode === 'both' || breakEvenActive === true;
  const beTrailingEnabled =
    beMode === 'trailing' || beMode === 'both' || breakEvenTrailing === true;
  const rawBeTrigger = Number(breakEvenTriggerPercent);
  const beTriggerPct =
    Number.isFinite(rawBeTrigger) && rawBeTrigger >= 0 ? rawBeTrigger : 1;
  const rawBeOffset = Number(breakEvenPercent);
  const beOffsetPct =
    Number.isFinite(rawBeOffset) && rawBeOffset >= 0 ? rawBeOffset : 0.5;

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
  let breakEvenTriggered = false;
  let stopReason = null;

  const rawTrailingCandles = Array.isArray(trailingCandles)
    ? trailingCandles
    : candles;
  const closedTrailingCandles = getClosedCandles(
    rawTrailingCandles,
    normalizedTrailingTf,
    nowMs
  );
  const swingCandles =
    closedTrailingCandles.length > 0
      ? closedTrailingCandles
      : rawTrailingCandles;

  const rawMaCandles = Array.isArray(maCandles) ? maCandles : candles;
  const closedMaCandles = getClosedCandles(rawMaCandles, normalizedMaTf, nowMs);
  const maSourceCandles =
    exitMode === 'close' ? closedMaCandles : rawMaCandles;
  const maValue = getMa(maSourceCandles, safeMaPeriod);
  const lastClosedMaCandle =
    closedMaCandles.length > 0
      ? closedMaCandles[closedMaCandles.length - 1]
      : null;
  const maTfMs = TF_MS[normalizedMaTf] || 0;
  const closedCandleAfterEntry =
    !openedAtMs ||
    !lastClosedMaCandle ||
    !(Number(lastClosedMaCandle.open_time) > 0 && maTfMs > 0) ||
    Number(lastClosedMaCandle.open_time) + maTfMs > openedAtMs;

  if (normalizedSide === 'long') {
    if (Number.isFinite(tp) && tp > 0 && price >= tp) {
      return {
        stopLoss: nextStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'take_profit_hit',
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        breakEvenTriggered: false
      };
    }

    if (Number.isFinite(currentStop) && currentStop > 0 && price <= currentStop) {
      return {
        stopLoss: currentStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'stop_loss_hit',
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        breakEvenTriggered: false
      };
    }

    const profitPct = ((price - entry) / entry) * 100;
    if ((beActiveEnabled || beTrailingEnabled) && profitPct >= beTriggerPct) {
      const beStop = entry * (1 + beOffsetPct / 100);
      if (Number.isFinite(beStop) && beStop > nextStop && beStop < price) {
        nextStop = beStop;
        stopUpdated = true;
        breakEvenTriggered = true;
        stopReason = 'break_even';
      }

      if (beTrailingEnabled && beTriggerPct > 0) {
        const beTrailStop = Math.max(beStop, price * (1 - beTriggerPct / 100));
        if (
          Number.isFinite(beTrailStop) &&
          beTrailStop > nextStop &&
          beTrailStop < price
        ) {
          nextStop = beTrailStop;
          stopUpdated = true;
          breakEvenTriggered = true;
          stopReason = 'break_even_trailing';
        }
      }
    }

    const lowerLow = getLowerLow(swingCandles, trailingLookback);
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
      stopReason = 'trailing_stop';
    }

    const maExitTriggered =
      maValue !== null &&
      (exitMode === 'close'
        ? Boolean(
            lastClosedMaCandle &&
              closedCandleAfterEntry &&
              Number(lastClosedMaCandle.close) < maValue
          )
        : price < maValue);

    if (maExitTriggered) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: `close_below_${safeMaPeriod}ma`,
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        maValue,
        breakEvenTriggered
      };
    }
  }

  if (normalizedSide === 'short') {
    if (Number.isFinite(tp) && tp > 0 && price <= tp) {
      return {
        stopLoss: nextStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'take_profit_hit',
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        breakEvenTriggered: false
      };
    }

    if (Number.isFinite(currentStop) && currentStop > 0 && price >= currentStop) {
      return {
        stopLoss: currentStop,
        stopUpdated: false,
        shouldExit: true,
        reason: 'stop_loss_hit',
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        breakEvenTriggered: false
      };
    }

    const profitPct = ((entry - price) / entry) * 100;
    if ((beActiveEnabled || beTrailingEnabled) && profitPct >= beTriggerPct) {
      const beStop = entry * (1 - beOffsetPct / 100);
      if (Number.isFinite(beStop) && beStop < nextStop && beStop > price) {
        nextStop = beStop;
        stopUpdated = true;
        breakEvenTriggered = true;
        stopReason = 'break_even';
      }

      if (beTrailingEnabled && beTriggerPct > 0) {
        const beTrailStop = Math.min(beStop, price * (1 + beTriggerPct / 100));
        if (
          Number.isFinite(beTrailStop) &&
          beTrailStop < nextStop &&
          beTrailStop > price
        ) {
          nextStop = beTrailStop;
          stopUpdated = true;
          breakEvenTriggered = true;
          stopReason = 'break_even_trailing';
        }
      }
    }

    const higherHigh = getHigherHigh(swingCandles, trailingLookback);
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
      stopReason = 'trailing_stop';
    }

    const maExitTriggered =
      maValue !== null &&
      (exitMode === 'close'
        ? Boolean(
            lastClosedMaCandle &&
              closedCandleAfterEntry &&
              Number(lastClosedMaCandle.close) > maValue
          )
        : price > maValue);

    if (maExitTriggered) {
      return {
        stopLoss: maValue,
        stopUpdated: false,
        shouldExit: true,
        reason: `close_above_${safeMaPeriod}ma`,
        trailingTimeframe: normalizedTrailingTf,
        maTimeframe: normalizedMaTf,
        maPeriod: safeMaPeriod,
        maExitMode: exitMode,
        maValue,
        breakEvenTriggered
      };
    }
  }

  return {
    stopLoss: nextStop,
    stopUpdated,
    shouldExit: false,
    reason: stopReason || 'trail',
    trailingTimeframe: normalizedTrailingTf,
    maTimeframe: normalizedMaTf,
    maPeriod: safeMaPeriod,
    maExitMode: exitMode,
    maValue,
    breakEvenTriggered,
    breakEvenMode: beMode
  };
}

module.exports = {
  normalizeTimeframe,
  normalizeBreakEvenMode,
  getClosedCandles,
  getLowerLow,
  getHigherHigh,
  getMa,
  get14Ma,
  evaluateTrailingStop
};
