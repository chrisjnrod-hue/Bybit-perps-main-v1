const TF_MS = {
  '1': 60 * 1000,
  '3': 3 * 60 * 1000,
  '5': 5 * 60 * 1000,
  '15': 15 * 60 * 1000,
  '30': 30 * 60 * 1000,
  '60': 60 * 60 * 1000,
  '120': 2 * 60 * 60 * 1000,
  '240': 4 * 60 * 60 * 1000,
  '360': 6 * 60 * 60 * 1000,
  '720': 12 * 60 * 60 * 1000,
  D: 24 * 60 * 60 * 1000,
  W: 7 * 24 * 60 * 60 * 1000
};

function normalizeTf(tf) {
  const raw = String(tf || '').trim().toUpperCase();
  if (!raw) return '';
  if (raw === 'D' || raw === '1D' || raw === '24H') return 'D';
  if (raw === 'W' || raw === '1W') return 'W';
  if (/^\d+M$/i.test(raw)) return String(parseInt(raw, 10));
  if (/^\d+H$/i.test(raw)) return String(parseInt(raw, 10) * 60);
  return raw;
}

function getCandleTimeMs(candle) {
  const raw = Number(candle?.open_time ?? candle?.start ?? candle?.time ?? 0);
  if (!Number.isFinite(raw) || raw <= 0) return 0;
  return raw < 1e12 ? raw * 1000 : raw;
}

function sortCandlesAsc(candles = []) {
  return [...(Array.isArray(candles) ? candles : [])]
    .filter(
      (c) =>
        c &&
        Number.isFinite(Number(c.high)) &&
        Number.isFinite(Number(c.low)) &&
        Number.isFinite(Number(c.close)) &&
        Number(c.close) > 0
    )
    .sort((a, b) => getCandleTimeMs(a) - getCandleTimeMs(b));
}

function getClosedCandles(candles = [], timeframe = '', nowMs = Date.now()) {
  const sorted = sortCandlesAsc(candles);
  const tfKey = normalizeTf(timeframe);
  const tfMs = TF_MS[tfKey] || 0;

  if (!tfMs || sorted.length === 0) {
    return sorted;
  }

  return sorted.filter((candle) => {
    const openMs = getCandleTimeMs(candle);
    return openMs > 0 ? openMs + tfMs <= nowMs : true;
  });
}

function round2(value) {
  const num = Number(value);
  return Number.isFinite(num) ? Number(num.toFixed(2)) : null;
}

/**
 * Computes Wilder's smoothed ADX(period), +DI, -DI, and previous ADX.
 * Requires at least (period * 2 + 1) closed candles for a full two-bar slope.
 */
function calculateAdxSeries(candles = [], period = 14) {
  const p = Math.max(2, Math.trunc(Number(period) || 14));
  const sorted = sortCandlesAsc(candles);

  if (sorted.length < p * 2 + 1) {
    return [];
  }

  const trList = [];
  const plusDmList = [];
  const minusDmList = [];

  for (let i = 1; i < sorted.length; i += 1) {
    const curr = sorted[i];
    const prev = sorted[i - 1];

    const high = Number(curr.high);
    const low = Number(curr.low);
    const prevHigh = Number(prev.high);
    const prevLow = Number(prev.low);
    const prevClose = Number(prev.close);

    const upMove = high - prevHigh;
    const downMove = prevLow - low;

    const plusDm = upMove > downMove && upMove > 0 ? upMove : 0;
    const minusDm = downMove > upMove && downMove > 0 ? downMove : 0;
    const tr = Math.max(
      high - low,
      Math.abs(high - prevClose),
      Math.abs(low - prevClose)
    );

    trList.push(tr);
    plusDmList.push(plusDm);
    minusDmList.push(minusDm);
  }

  if (trList.length < p * 2) {
    return [];
  }

  let smoothTr = 0;
  let smoothPlusDm = 0;
  let smoothMinusDm = 0;

  for (let i = 0; i < p; i += 1) {
    smoothTr += trList[i];
    smoothPlusDm += plusDmList[i];
    smoothMinusDm += minusDmList[i];
  }

  const dxValues = [];
  const snapshots = [];

  const pushDx = (idx) => {
    const plusDi = smoothTr > 0 ? (100 * smoothPlusDm) / smoothTr : 0;
    const minusDi = smoothTr > 0 ? (100 * smoothMinusDm) / smoothTr : 0;
    const diSum = plusDi + minusDi;
    const dx = diSum > 0 ? (100 * Math.abs(plusDi - minusDi)) / diSum : 0;
    dxValues.push(dx);
    snapshots.push({
      candleTime: getCandleTimeMs(sorted[idx + 1]),
      plusDi,
      minusDi,
      dx
    });
  };

  pushDx(p - 1);

  for (let i = p; i < trList.length; i += 1) {
    smoothTr = smoothTr - smoothTr / p + trList[i];
    smoothPlusDm = smoothPlusDm - smoothPlusDm / p + plusDmList[i];
    smoothMinusDm = smoothMinusDm - smoothMinusDm / p + minusDmList[i];
    pushDx(i);
  }

  if (dxValues.length < p) {
    return [];
  }

  let adx = 0;
  for (let i = 0; i < p; i += 1) {
    adx += dxValues[i];
  }
  adx /= p;

  const series = [
    {
      candleTime: snapshots[p - 1].candleTime,
      adx,
      plusDi: snapshots[p - 1].plusDi,
      minusDi: snapshots[p - 1].minusDi
    }
  ];

  for (let i = p; i < dxValues.length; i += 1) {
    adx = (adx * (p - 1) + dxValues[i]) / p;
    series.push({
      candleTime: snapshots[i].candleTime,
      adx,
      plusDi: snapshots[i].plusDi,
      minusDi: snapshots[i].minusDi
    });
  }

  return series;
}

function applyLivePriceToLastCandle(
  candles = [],
  timeframe = '',
  currentPrice = 0,
  nowMs = Date.now()
) {
  const sorted = sortCandlesAsc(candles);
  const livePrice = Number(currentPrice);
  if (sorted.length === 0 || !Number.isFinite(livePrice) || livePrice <= 0) {
    return sorted;
  }

  const last = sorted[sorted.length - 1];
  const tfKey = normalizeTf(timeframe);
  const tfMs = TF_MS[tfKey] || 0;
  const openMs = getCandleTimeMs(last);

  // Only mutate the latest candle if it is still forming (or has no timestamp)
  const isForming = openMs === 0 || !tfMs || openMs + tfMs > nowMs;
  if (!isForming) {
    return sorted;
  }

  const next = [...sorted];
  next[next.length - 1] = {
    ...last,
    high: Math.max(Number(last.high || livePrice), livePrice),
    low: Math.min(Number(last.low || livePrice), livePrice),
    close: livePrice
  };
  return next;
}

function evaluateAdx(candles = [], timeframe = '240', options = {}) {
  const period = Math.max(2, Math.trunc(Number(options.period) || 14));
  const minAdx = Number.isFinite(Number(options.minAdx))
    ? Number(options.minAdx)
    : 18;
  const nowMs = Number(options.nowMs) > 0 ? Number(options.nowMs) : Date.now();
  const tf = normalizeTf(timeframe) || '240';
  const includeLive = options.includeLive !== false;

  const inputCandles = includeLive
    ? applyLivePriceToLastCandle(candles, tf, options.currentPrice, nowMs)
    : (() => {
        const closed = getClosedCandles(candles, tf, nowMs);
        return closed.length >= period * 2 + 1 ? closed : candles;
      })();

  const series = calculateAdxSeries(inputCandles, period);

  if (series.length < 2) {
    return {
      available: false,
      timeframe: tf,
      period,
      isLive: includeLive,
      adx: null,
      prevAdx: null,
      plusDi: null,
      minusDi: null,
      rising: false,
      bullishDi: false,
      passGate: false,
      passTrigger: false,
      reason: 'insufficient_candles'
    };
  }

  const latest = series[series.length - 1];
  const prev = series[series.length - 2];

  const adxVal = round2(latest.adx);
  const prevAdxVal = round2(prev.adx);
  const plusDiVal = round2(latest.plusDi);
  const minusDiVal = round2(latest.minusDi);

  const rising = latest.adx > prev.adx;
  const bullishDi = latest.plusDi > latest.minusDi;
  const passGate = bullishDi && (latest.adx >= minAdx || rising);
  const passTrigger = bullishDi && rising;

  return {
    available: true,
    timeframe: tf,
    period,
    isLive: includeLive,
    adx: adxVal,
    prevAdx: prevAdxVal,
    plusDi: plusDiVal,
    minusDi: minusDiVal,
    rising,
    bullishDi,
    passGate,
    passTrigger,
    candleTime: latest.candleTime,
    reason: !bullishDi
      ? 'negative_di'
      : latest.adx >= minAdx
        ? rising
          ? 'strong_rising'
          : 'strong'
        : rising
          ? 'rising'
          : 'weak_falling'
  };
}

module.exports = {
  calculateAdxSeries,
  evaluateAdx,
  getClosedCandles,
  applyLivePriceToLastCandle
};
