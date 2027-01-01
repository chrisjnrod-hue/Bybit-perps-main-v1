const config = require('../config');
const bybitWs = require('./bybitWs');
const {
  fetchOrderBook,
  fetchTicker,
  fetchFundingRate
} = require('./bybitRest');

const lastGoodSnapshotBySymbol = new Map();
const restFallbackCooldownBySymbol = new Map();

const REST_FALLBACK_COOLDOWN_MS = Math.max(
  1000,
  Number(config.MARKET_REST_FALLBACK_COOLDOWN_MS || 5000)
);
const GOOD_SNAPSHOT_MAX_AGE_MS = Math.max(
  5000,
  Number(config.GOOD_MARKET_SNAPSHOT_MAX_AGE_MS || 5 * 60 * 1000)
);
const GOOD_PRICE_MAX_AGE_MS = Math.max(
  1000,
  Number(config.GOOD_MARKET_PRICE_MAX_AGE_MS || 10 * 1000)
);

function parsePositiveNumber(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : null;
}

function calculateMarketData(symbol, snapshot = {}) {
  const bids = Array.isArray(snapshot.bids) ? snapshot.bids : [];
  const asks = Array.isArray(snapshot.asks) ? snapshot.asks : [];

  const bestBid = bids.length ? Number(bids[0][0] || 0) : 0;
  const bestAsk = asks.length ? Number(asks[0][0] || 0) : 0;

  let bidDepthUsd = 0;
  let askDepthUsd = 0;

  for (const [price, quantity] of bids.slice(0, 10)) {
    bidDepthUsd += Number(price || 0) * Number(quantity || 0);
  }

  for (const [price, quantity] of asks.slice(0, 10)) {
    askDepthUsd += Number(price || 0) * Number(quantity || 0);
  }

  const spreadPct =
    bestBid > 0 && bestAsk > 0
      ? ((bestAsk - bestBid) / bestBid) * 100
      : 0;

  const rawLastPrice = Number(snapshot.lastPrice || snapshot.last || 0);
  const derivedMidPrice =
    bestBid > 0 && bestAsk > 0 ? (bestBid + bestAsk) / 2 : bestBid || bestAsk || 0;
  const lastPrice = rawLastPrice > 0 ? rawLastPrice : derivedMidPrice;

  return {
    symbol,
    lastPrice,
    volume24hUsd: Number(
      snapshot.volume24hUsd ?? snapshot.turnover24h ?? 0
    ),
    spreadPct,
    bestBid,
    bestAsk,
    bidDepthUsd,
    askDepthUsd,
    topOfBookDepthUsd: Math.min(bidDepthUsd, askDepthUsd),
    openInterest: parsePositiveNumber(snapshot.openInterest),
    fundingRate: Number(snapshot.fundingRate || 0),
    fundingTime: snapshot.fundingTime || null
  };
}

function needsRestBackfill(data) {
  if (!data) return true;
  const hasVolume = Number(data.volume24hUsd || 0) > 0;
  const hasSpread = Number(data.spreadPct || 0) > 0;
  const hasPrice = Number(data.lastPrice || 0) > 0;
  return !hasVolume || !hasSpread || !hasPrice;
}

function applyLastGoodFallback(symbol, current) {
  const now = Date.now();
  const prevEntry = lastGoodSnapshotBySymbol.get(symbol);
  const prev =
    prevEntry && now - prevEntry.updatedAt <= GOOD_SNAPSHOT_MAX_AGE_MS
      ? prevEntry.data
      : null;
  const prevPriceValid =
    prevEntry &&
    Number(prevEntry.priceUpdatedAt || 0) > 0 &&
    now - prevEntry.priceUpdatedAt <= GOOD_PRICE_MAX_AGE_MS
      ? Number(prevEntry.data?.lastPrice || 0)
      : 0;

  const currentLastPrice = Number(current?.lastPrice || 0);
  const lastPrice = currentLastPrice > 0 ? currentLastPrice : prevPriceValid;

  const volume24hUsd =
    Number(current?.volume24hUsd || 0) > 0
      ? Number(current.volume24hUsd)
      : Number(prev?.volume24hUsd || 0);

  const spreadPct =
    Number(current?.spreadPct || 0) > 0
      ? Number(current.spreadPct)
      : Number(prev?.spreadPct || 0);

  const bestBid =
    Number(current?.bestBid || 0) > 0
      ? Number(current.bestBid)
      : Number(prev?.bestBid || 0);

  const bestAsk =
    Number(current?.bestAsk || 0) > 0
      ? Number(current.bestAsk)
      : Number(prev?.bestAsk || 0);

  const bidDepthUsd =
    Number(current?.bidDepthUsd || 0) > 0
      ? Number(current.bidDepthUsd)
      : Number(prev?.bidDepthUsd || 0);

  const askDepthUsd =
    Number(current?.askDepthUsd || 0) > 0
      ? Number(current.askDepthUsd)
      : Number(prev?.askDepthUsd || 0);

  const topOfBookDepthUsd =
    Number(current?.topOfBookDepthUsd || 0) > 0
      ? Number(current.topOfBookDepthUsd)
      : Math.min(bidDepthUsd, askDepthUsd);

  const openInterest =
    parsePositiveNumber(current?.openInterest) ??
    parsePositiveNumber(prev?.openInterest);

  const fundingRate =
    Number.isFinite(Number(current?.fundingRate)) &&
    Number(current?.fundingRate) !== 0
      ? Number(current.fundingRate)
      : Number(prev?.fundingRate || 0);

  const merged = {
    ...(prev || {}),
    ...(current || {}),
    symbol,
    lastPrice,
    volume24hUsd,
    spreadPct,
    bestBid,
    bestAsk,
    bidDepthUsd,
    askDepthUsd,
    topOfBookDepthUsd,
    openInterest,
    fundingRate,
    fundingTime: current?.fundingTime ?? prev?.fundingTime ?? null
  };

  if (lastPrice > 0 && (volume24hUsd > 0 || spreadPct > 0)) {
    lastGoodSnapshotBySymbol.set(symbol, {
      updatedAt: now,
      priceUpdatedAt:
        currentLastPrice > 0
          ? now
          : Number(prevEntry?.priceUpdatedAt || 0),
      data: merged
    });
  }

  return merged;
}

async function fetchRestSnapshot(
  symbol,
  { includeFunding = true, priority = false } = {}
) {
  const tasks = [
    fetchOrderBook(symbol, 25, { priority }).catch(() => null),
    fetchTicker(symbol, { priority }).catch(() => null)
  ];

  if (includeFunding) {
    tasks.push(fetchFundingRate(symbol).catch(() => null));
  }

  const [orderBook, ticker, funding] = await Promise.all(tasks);

  return {
    bids: Array.isArray(orderBook?.bids) ? orderBook.bids : [],
    asks: Array.isArray(orderBook?.asks) ? orderBook.asks : [],
    lastPrice: Number(ticker?.lastPrice || ticker?.last || 0),
    volume24hUsd: Number(
      ticker?.turnover24h || ticker?.volume24hUsd || ticker?.volume24h || 0
    ),
    openInterest: parsePositiveNumber(ticker?.openInterest),
    fundingRate: Number(funding?.fundingRate || 0),
    fundingTime: funding?.fundingTime || null
  };
}

async function buildMarketData(symbol, options = {}) {
  const priority = options?.priority === true;
  if (config.USE_WS) {
    const wsSnap =
      typeof bybitWs.getMarketSnapshot === 'function'
        ? bybitWs.getMarketSnapshot(symbol)
        : {};
    let calculated = calculateMarketData(symbol, wsSnap);

    if (needsRestBackfill(calculated)) {
      const now = Date.now();
      const nextAllowedAt = restFallbackCooldownBySymbol.get(symbol) || 0;

      if (now >= nextAllowedAt) {
        restFallbackCooldownBySymbol.set(
          symbol,
          now + REST_FALLBACK_COOLDOWN_MS
        );
        const restSnap = await fetchRestSnapshot(symbol, {
          includeFunding: false,
          priority
        });
        const restCalculated = calculateMarketData(symbol, restSnap);

        calculated = calculateMarketData(symbol, {
          bids:
            calculated.bestBid > 0 && calculated.bestAsk > 0
              ? wsSnap?.bids
              : restSnap.bids,
          asks:
            calculated.bestBid > 0 && calculated.bestAsk > 0
              ? wsSnap?.asks
              : restSnap.asks,
          lastPrice:
            calculated.lastPrice > 0
              ? calculated.lastPrice
              : restCalculated.lastPrice,
          volume24hUsd:
            calculated.volume24hUsd > 0
              ? calculated.volume24hUsd
              : restCalculated.volume24hUsd,
          openInterest:
            calculated.openInterest ?? restCalculated.openInterest,
          fundingRate: calculated.fundingRate || restCalculated.fundingRate,
          fundingTime: calculated.fundingTime || restCalculated.fundingTime
        });
      }
    }

    return applyLastGoodFallback(symbol, calculated);
  }

  // REST market-data fallback is used when WS is disabled.
  const restSnap = await fetchRestSnapshot(symbol, {
    includeFunding: true,
    priority
  });
  return applyLastGoodFallback(symbol, calculateMarketData(symbol, restSnap));
}

function liquidityScoreFromMarketData(
  marketData,
  accountEquityUsd = 10000,
  targetPositionFrac = 0.01
) {
  const targetUsd =
    Number(accountEquityUsd || 0) * Number(targetPositionFrac || 0.01);
  const spreadPct = Number(marketData?.spreadPct || 0);
  const depth = Number(marketData?.topOfBookDepthUsd || 0);
  const volume24h = Number(marketData?.volume24hUsd || 0);

  let score = 100;
  if (spreadPct > Number(config.SPREAD_PERCENT || 0.05)) score -= 35;
  if (depth < targetUsd) score -= 30;
  if (volume24h < targetUsd * 2) score -= 25;

  return Math.max(0, Math.min(100, score));
}

async function evaluateLiquidityGate(
  symbol,
  accountEquityUsd = 10000,
  targetPositionFrac = 0.01
) {
  const marketData = await buildMarketData(symbol);
  const targetUsd =
    Number(accountEquityUsd || 0) * Number(targetPositionFrac || 0.01);

  const valid =
    Number(marketData.spreadPct || 0) <=
      Number(config.SPREAD_PERCENT || 0.05) &&
    Number(marketData.topOfBookDepthUsd || 0) >= targetUsd &&
    Number(marketData.volume24hUsd || 0) >= targetUsd * 2;

  return {
    valid,
    score: liquidityScoreFromMarketData(
      marketData,
      accountEquityUsd,
      targetPositionFrac
    ),
    marketData
  };
}

module.exports = {
  buildMarketData,
  calculateMarketData,
  liquidityScoreFromMarketData,
  evaluateLiquidityGate
};
