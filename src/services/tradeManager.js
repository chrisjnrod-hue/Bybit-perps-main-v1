const config = require('../config');
const {
  CONFIG: liquidityConfig,
  resolveBybitNetwork
} = require('./liquidityGuard');

function getMinimumTvScore() {
  // MIN_TV_SCORE is the native TradingView -1..1 rating threshold.
  // MIN_TV_RATING is kept as a backwards-compatible fallback.
  return Number(config.MIN_TV_SCORE ?? config.MIN_TV_RATING ?? 0.6);
}

function getMinimumCustomScore() {
  return Number(config.MIN_CUSTOM_SCORE ?? 65);
}

function getMaxAllowedSpreadPct() {
  const configured = Number(
    config.MAX_ALLOWED_SPREAD_PCT ?? liquidityConfig?.maxAllowedSpreadPct ?? 0.12
  );
  return Number.isFinite(configured) && configured > 0 ? configured : 0.12;
}

function normalizeTradeSide(side = 'long') {
  const s = String(side || 'long').trim().toLowerCase();
  if (s === 'short' || s === 'sell') return 'short';
  return 'long';
}

function toBybitSide(side = 'long') {
  return normalizeTradeSide(side) === 'short' ? 'Sell' : 'Buy';
}

function shouldOpenTrade(signal, market) {
  if (!signal || signal.decision !== 'accept') {
    return { open: false, reason: 'signal not accepted' };
  }

  if (
    signal.tvScoreAvailable !== true ||
    signal.tvScore === null ||
    signal.tvScore === undefined ||
    !Number.isFinite(Number(signal.tvScore))
  ) {
    return {
      open: false,
      reason: 'TradingView technical rating unavailable'
    };
  }

  const tvScore = Number(signal.tvScore);
  const customScore = Number(signal.customScore);
  const minTvScore = getMinimumTvScore();
  const minCustomScore = getMinimumCustomScore();

  if (tvScore < minTvScore) {
    return {
      open: false,
      reason: `TradingView score ${tvScore.toFixed(2)} is below minimum ${minTvScore}`
    };
  }

  if (!Number.isFinite(customScore) || customScore < minCustomScore) {
    return {
      open: false,
      reason: `Custom score ${Number.isFinite(customScore) ? customScore : 'N/A'} is below minimum ${minCustomScore}`
    };
  }

  const volume24hUsd = Number(market?.volume24hUsd || 0);
  const spreadPct = Number(market?.spreadPct);
  const topOfBookDepthUsd = Number(market?.topOfBookDepthUsd || 0);
  const maxSpreadPct = getMaxAllowedSpreadPct();

  if (!Number.isFinite(volume24hUsd) || volume24hUsd <= 0) {
    return { open: false, reason: 'no volume' };
  }

  if (!Number.isFinite(spreadPct) || spreadPct < 0 || spreadPct > maxSpreadPct) {
    return {
      open: false,
      reason: `spread ${Number.isFinite(spreadPct) ? spreadPct.toFixed(4) : 'N/A'}% exceeds max ${maxSpreadPct}%`
    };
  }

  if (!Number.isFinite(topOfBookDepthUsd) || topOfBookDepthUsd <= 0) {
    return { open: false, reason: 'depth too low' };
  }

  return {
    open: true,
    reason: 'meets TradingView, custom-score, and risk requirements'
  };
}

function rankTradeCandidates(candidates = []) {
  return [...candidates].sort((a, b) => {
    const aTv = Number(a?.signal?.tvScore);
    const bTv = Number(b?.signal?.tvScore);
    const tvDifference =
      (Number.isFinite(bTv) ? bTv : -Infinity) -
      (Number.isFinite(aTv) ? aTv : -Infinity);

    if (tvDifference !== 0) return tvDifference;

    const aCustom = Number(a?.signal?.customScore);
    const bCustom = Number(b?.signal?.customScore);
    const customDifference =
      (Number.isFinite(bCustom) ? bCustom : -Infinity) -
      (Number.isFinite(aCustom) ? aCustom : -Infinity);

    if (customDifference !== 0) return customDifference;

    return String(a?.signal?.symbol || '').localeCompare(
      String(b?.signal?.symbol || '')
    );
  });
}

function buildTradePlan(signal, market, sizing = null) {
  const rawPrice = Number(signal?.price || market?.lastPrice || 0);
  const price = Number.isFinite(rawPrice) && rawPrice > 0 ? rawPrice : 0;
  const rawSpread = Number(market?.spreadPct);
  const spreadPct = Number.isFinite(rawSpread) && rawSpread >= 0 ? rawSpread : 0;
  const side = normalizeTradeSide(signal?.side || 'long');
  const bybitSide = toBybitSide(side);

  const rawSlPct = Number(config.DEFAULT_SL_PERCENT || 1.5);
  const rawTpPct = Number(config.DEFAULT_TP_PERCENT || 3);
  const rawSlippagePct = Number(config.SLIPPAGE_PERCENT ?? 0.1);
  const slPercent = Number.isFinite(rawSlPct) && rawSlPct > 0 ? rawSlPct : 1.5;
  const tpPercent = Number.isFinite(rawTpPct) && rawTpPct > 0 ? rawTpPct : 3;
  const slippagePercent =
    Number.isFinite(rawSlippagePct) && rawSlippagePct >= 0
      ? rawSlippagePct
      : 0.1;
  const leverage = Math.max(1, Number(config.DEFAULT_LEVERAGE || 1));

  // Worst-case acceptable fill price based on configured SLIPPAGE_PERCENT
  const maxSlippagePrice =
    price > 0
      ? side === 'short'
        ? Number((price * (1 - slippagePercent / 100)).toFixed(8))
        : Number((price * (1 + slippagePercent / 100)).toFixed(8))
      : 0;

  // Compute actual SL/TP price levels (not dollar distances)
  const stopLossPrice =
    price > 0
      ? side === 'short'
        ? price * (1 + slPercent / 100)
        : price * (1 - slPercent / 100)
      : 0;

  const takeProfitPrice =
    price > 0
      ? side === 'short'
        ? price * (1 - tpPercent / 100)
        : price * (1 + tpPercent / 100)
      : 0;

  const envInfo = resolveBybitNetwork(config);
  const notionalSizeUsd = Number(sizing?.notionalSizeUsd || 0);
  const estimatedQty =
    Number(sizing?.estimatedQty || 0) ||
    (price > 0 && notionalSizeUsd > 0 ? notionalSizeUsd / price : 0);

  return {
    symbol: signal.symbol,
    side,
    bybitSide,
    price,
    slippagePercent,
    maxSlippagePrice,
    stopLoss: Number(stopLossPrice.toFixed(8)),
    takeProfit: Number(takeProfitPrice.toFixed(8)),
    stopLossDistance: Number(((price * slPercent) / 100).toFixed(8)),
    takeProfitDistance: Number(((price * tpPercent) / 100).toFixed(8)),
    slPercent,
    tpPercent,
    leverage,
    notionalSizeUsd: notionalSizeUsd > 0 ? Number(notionalSizeUsd.toFixed(2)) : null,
    qty: estimatedQty > 0 ? estimatedQty : null,
    scaledDownForDepth: Boolean(sizing?.scaledDownForDepth),
    spreadPct,
    volume24hUsd: Number(market?.volume24hUsd || 0),
    topOfBookDepthUsd: Number(market?.topOfBookDepthUsd || 0),
    tvScore: Number(signal.tvScore),
    customScore: Number(signal.customScore),
    network: envInfo.network,
    orderBaseUrl: envInfo.baseUrl
  };
}

module.exports = {
  shouldOpenTrade,
  rankTradeCandidates,
  buildTradePlan,
  normalizeTradeSide,
  toBybitSide
};
