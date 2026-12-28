const config = require('../config');
const {
  CONFIG: liquidityConfig,
  resolveBybitNetwork,
  isLiquidityCheckEnabled: guardIsLiquidityCheckEnabled
} = require('./liquidityGuard');

function isLiquidityCheckEnabled() {
  if (typeof guardIsLiquidityCheckEnabled === 'function') {
    return guardIsLiquidityCheckEnabled();
  }
  const raw =
    config.LIQUIDITY_CHECK_ENABLED !== undefined
      ? config.LIQUIDITY_CHECK_ENABLED
      : process.env.LIQUIDITY_CHECK_ENABLED;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  if (typeof raw === 'boolean') return raw;
  return !['false', '0', 'no', 'off'].includes(
    String(raw).trim().toLowerCase()
  );
}

function isAdxEnabled() {
  const raw =
    config.ENABLE_ADX !== undefined
      ? config.ENABLE_ADX
      : process.env.ENABLE_ADX;
  if (typeof raw === 'boolean') return raw;
  return ['1', 'true', 'yes', 'on'].includes(
    String(raw ?? '').trim().toLowerCase()
  );
}

function isOiFilterEnabled() {
  const raw =
    config.ENABLE_OI_FILTER !== undefined
      ? config.ENABLE_OI_FILTER
      : process.env.ENABLE_OI_FILTER;
  if (typeof raw === 'boolean') return raw;
  return ['1', 'true', 'yes', 'on'].includes(
    String(raw ?? '').trim().toLowerCase()
  );
}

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

function getMaxEntryDelaySeconds() {
  const raw =
    config.MAX_ENTRY_DELAY_SECONDS !== undefined
      ? config.MAX_ENTRY_DELAY_SECONDS
      : process.env.MAX_ENTRY_DELAY_SECONDS;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 60;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 60;
}

function getMaxFlipDriftPercent() {
  const raw =
    config.MAX_FLIP_DRIFT_PERCENT !== undefined
      ? config.MAX_FLIP_DRIFT_PERCENT
      : process.env.MAX_FLIP_DRIFT_PERCENT;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return 0.8;
  }
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : 0.8;
}

function isRequireFreshFlipForFirstEntry() {
  const raw =
    config.REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY !== undefined
      ? config.REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY
      : process.env.REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY;
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }
  if (typeof raw === 'boolean') return raw;
  return !['0', 'false', 'no', 'off'].includes(
    String(raw).trim().toLowerCase()
  );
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

  const flipTf =
    signal.latestFlippedBullishTimeframe ||
    signal.mtfLatestFlippedBullish ||
    null;
  const rawFlipTime = Number(signal.mtfLatestFlipCandleTime || 0);
  const flipTimeMs =
    rawFlipTime > 0
      ? rawFlipTime < 1e12
        ? rawFlipTime * 1000
        : rawFlipTime
      : 0;
  const hasStrictFlip =
    signal.isNewStrictMtfFlip === true ||
    (signal.mtfAlignmentFlip === true && Boolean(flipTf) && flipTimeMs > 0);

  if (isRequireFreshFlipForFirstEntry() && !hasStrictFlip) {
    return {
      open: false,
      reason: 'fresh MTF flip candle required for entry'
    };
  }

  const maxEntryDelaySec = getMaxEntryDelaySeconds();
  if (maxEntryDelaySec > 0 && flipTimeMs > 0) {
    const ageMs = Date.now() - flipTimeMs;
    if (ageMs > maxEntryDelaySec * 1000) {
      return {
        open: false,
        reason: `stale flip entry (${(ageMs / 1000).toFixed(1)}s > max ${maxEntryDelaySec}s)`
      };
    }
  }

  const maxFlipDriftPct = getMaxFlipDriftPercent();
  const flipOpenPrice = Number(signal.mtfLatestFlipOpenPrice || 0);
  const currentPrice = Number(market?.lastPrice || signal?.price || 0);
  if (maxFlipDriftPct > 0 && flipOpenPrice > 0 && currentPrice > 0) {
    const side = normalizeTradeSide(signal?.side || 'long');
    const driftPct =
      side === 'short'
        ? ((flipOpenPrice - currentPrice) / flipOpenPrice) * 100
        : ((currentPrice - flipOpenPrice) / flipOpenPrice) * 100;
    if (driftPct > maxFlipDriftPct) {
      return {
        open: false,
        reason: `price drifted ${driftPct.toFixed(2)}% from flip open ${flipOpenPrice} (max ${maxFlipDriftPct}%)`
      };
    }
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

  if (isAdxEnabled()) {
    const gate = signal.adx?.trendGate;
    const trigger = signal.adx?.trigger;

    if (!gate || gate.available !== true) {
      return {
        open: false,
        reason: `ADX trend gate (${gate?.timeframe || config.ADX_TREND_GATE_TF || '240'}) unavailable`
      };
    }

    if (!gate.passGate) {
      return {
        open: false,
        reason: `ADX trend gate failed (${gate.timeframe}: ADX ${gate.adx}, +DI ${gate.plusDi} vs -DI ${gate.minusDi})`
      };
    }

    if (!trigger || trigger.available !== true) {
      return {
        open: false,
        reason: `ADX expansion trigger (${trigger?.timeframe || config.ADX_TRIGGER_TF || '15'}) unavailable`
      };
    }

    if (!trigger.passTrigger) {
      return {
        open: false,
        reason: `ADX trigger failed (${trigger.timeframe}: ${trigger.prevAdx}→${trigger.adx}, +DI ${trigger.plusDi} vs -DI ${trigger.minusDi})`
      };
    }
  }

  if (isOiFilterEnabled()) {
    const oi = signal.openInterest;
    if (!oi || oi.available !== true) {
      return {
        open: false,
        reason: '1h Open Interest data unavailable'
      };
    }

    if (oi.bullish !== true) {
      return {
        open: false,
        reason: `1h OI filter failed (OI ${Number(oi.oiChangePct).toFixed(2)}%, price ${Number(oi.priceChangePct).toFixed(2)}%, status=${oi.status})`
      };
    }
  }

  if (isLiquidityCheckEnabled()) {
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
  }

  return {
    open: true,
    reason: 'meets TradingView, custom-score, and configured filter requirements'
  };
}

function rankTradeCandidates(candidates = []) {
  return [...candidates].sort((a, b) => {
    const aOi = a?.signal?.openInterest?.bullish === true ? 1 : 0;
    const bOi = b?.signal?.openInterest?.bullish === true ? 1 : 0;
    if (isOiFilterEnabled() && bOi !== aOi) {
      return bOi - aOi;
    }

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
    adx: signal.adx || null,
    openInterest: signal.openInterest || null,
    mtfLatestFlipCandleTime: Number(signal.mtfLatestFlipCandleTime || 0) || null,
    mtfLatestFlipOpenPrice: Number(signal.mtfLatestFlipOpenPrice || 0) || null,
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
