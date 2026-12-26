/**
 * liquidityGuard.js
 * Unified Bybit V5 Market Scanner, Microstructure Analyzer, & Dynamic Position Sizer
 * Requires Node.js v18+ (built-in fetch & crypto)
 */

const crypto = require('crypto');

// Load external config if available, otherwise fall back to safe defaults
let userConfig = {};
try {
  userConfig = require('../config');
} catch (_) {
  // config.js not found; using built-in defaults below
}

function getHttpTimeoutMs() {
  const configured = Number(
    process.env.BYBIT_HTTP_TIMEOUT_MS ??
      userConfig.BYBIT_HTTP_TIMEOUT_MS ??
      userConfig.BYBIT_REST_TIMEOUT_MS ??
      10000
  );
  return Number.isFinite(configured) && configured >= 1000 ? configured : 10000;
}

function getAccountEquityCacheTtlMs() {
  const configured = Number(
    process.env.ACCOUNT_EQUITY_CACHE_TTL_MS ??
      userConfig.ACCOUNT_EQUITY_CACHE_TTL_MS ??
      3000
  );
  return Number.isFinite(configured) && configured >= 0 ? configured : 3000;
}

async function fetchWithTimeout(url, options = {}, timeoutMs = getHttpTimeoutMs()) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();

  try {
    return await fetch(url, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === 'AbortError') {
      throw new Error(`HTTP request timed out after ${timeoutMs}ms: ${url}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

function resolveBybitBaseUrl(cfg = userConfig) {
  const explicitOrderBase = String(
    process.env.BYBIT_ORDER_BASE || cfg.BYBIT_ORDER_BASE || ''
  ).trim();

  if (explicitOrderBase) {
    return explicitOrderBase.replace(/\/+$/, '');
  }

  const rawMainnet =
    process.env.MAINNET !== undefined ? process.env.MAINNET : cfg.MAINNET;
  const rawTestnet =
    process.env.BYBIT_USE_TESTNET !== undefined
      ? process.env.BYBIT_USE_TESTNET
      : cfg.BYBIT_USE_TESTNET;

  const mainnetDisabled =
    rawMainnet === false ||
    String(rawMainnet ?? 'true').trim().toLowerCase() === 'false' ||
    String(rawMainnet ?? 'true').trim() === '0';

  const testnetExplicit =
    rawTestnet === true ||
    String(rawTestnet || '').trim().toLowerCase() === 'true' ||
    String(rawTestnet || '').trim() === '1';

  const rawDemo =
    process.env.BYBIT_USE_DEMO !== undefined
      ? process.env.BYBIT_USE_DEMO
      : cfg.BYBIT_USE_DEMO;
  const demoExplicit =
    rawDemo === true ||
    String(rawDemo || '').trim().toLowerCase() === 'true' ||
    String(rawDemo || '').trim() === '1';

  if (demoExplicit) {
    return 'https://api-demo.bybit.com';
  }

  const useTestnet = mainnetDisabled || testnetExplicit;

  if (useTestnet) {
    return 'https://api-testnet.bybit.com';
  }

  const fallbackMainnetUrl = String(
    process.env.BYBIT_API_URL ||
      cfg.BYBIT_API_URL ||
      process.env.BYBIT_REST_BASE ||
      cfg.BYBIT_REST_BASE ||
      'https://api.bybit.com'
  ).trim();

  return fallbackMainnetUrl.replace(/\/+$/, '');
}

function detectNetworkName(baseUrl = '') {
  const url = String(baseUrl || '');
  if (/api-demo|demo\.bybit/i.test(url)) return 'demo';
  if (/testnet/i.test(url)) return 'testnet';
  return 'mainnet';
}

function resolveBybitNetwork(cfg = userConfig) {
  const baseUrl = resolveBybitBaseUrl(cfg);
  const network = detectNetworkName(baseUrl);
  return {
    baseUrl,
    network,
    isDemo: network === 'demo',
    isMainnet: network === 'mainnet',
    isTestnet: network === 'testnet'
  };
}

const resolvedEnv = resolveBybitNetwork(userConfig);

const CONFIG = {
  baseUrl: resolvedEnv.baseUrl,
  network: resolvedEnv.network,
  isDemo: resolvedEnv.isDemo,
  isMainnet: resolvedEnv.isMainnet,
  apiKey: process.env.BYBIT_API_KEY || userConfig.BYBIT_API_KEY || '',
  apiSecret:
    process.env.BYBIT_API_SECRET || userConfig.BYBIT_API_SECRET || '',
  fallbackEquityUsd: Number(
    process.env.FALLBACK_ACCOUNT_EQUITY_USD ??
      userConfig.FALLBACK_ACCOUNT_EQUITY_USD ??
      userConfig.DEFAULT_ACCOUNT_EQUITY_USD ??
      1000
  ),
  accountType: userConfig.accountType || 'UNIFIED',
  category: userConfig.category || 'linear',

  // Risk & Sizing Parameters
  riskPercentage: Number(
    userConfig.riskPercentage ?? userConfig.TARGET_POSITION_FRAC ?? 0.01
  ), // 1% account risk per trade
  stopLossPercentage: Number(
    userConfig.stopLossPercentage ??
      (Number.isFinite(Number(userConfig.DEFAULT_SL_PERCENT))
        ? Number(userConfig.DEFAULT_SL_PERCENT) / 100
        : 0.015)
  ), // 1.5% stop loss
  takeProfitPercentage: Number(
    userConfig.takeProfitPercentage ??
      (Number.isFinite(Number(userConfig.DEFAULT_TP_PERCENT))
        ? Number(userConfig.DEFAULT_TP_PERCENT) / 100
        : 0.1)
  ), // take profit
  maxNumberOfOpenTrades: Number(
    userConfig.maxNumberOfOpenTrades ?? userConfig.MAX_OPEN_TRADES ?? 3
  ),
  defaultLeverage: Math.max(
    1,
    Number(process.env.DEFAULT_LEVERAGE ?? userConfig.DEFAULT_LEVERAGE ?? 1)
  ),
  autoBalanceFeeBuffer: 0.95, // Reserve 5% margin headroom for fees & rounding across all slots
  minNotional: Number(userConfig.minNotional ?? 5.0), // Bybit linear minimum ($5 USDT)

  // Liquidity & Microstructure Thresholds
  maxAllowedSpreadPct: Number(
    userConfig.MAX_ALLOWED_SPREAD_PCT ??
      (userConfig.maxAllowedSpread ? userConfig.maxAllowedSpread * 100 : 0.12)
  ), // 0.12% max spread
  maxSlippagePct: Number(
    process.env.SLIPPAGE_PERCENT ?? userConfig.SLIPPAGE_PERCENT ?? 0.1
  ), // 0.1% max expected slippage
  depthBandPct: Number(userConfig.depthBandPct ?? 0.005), // Measure order book within 0.5% of mid-price
  maxDepthImpact: Number(userConfig.maxDepthImpact ?? 0.1), // Cap order at 10% of available book depth
  scanIntervalMs: Number(userConfig.scanIntervalMs ?? 60000) // Auto-scan every 60 seconds when run directly
};

function isLiquidityCheckEnabled() {
  const raw =
    process.env.LIQUIDITY_CHECK_ENABLED !== undefined
      ? process.env.LIQUIDITY_CHECK_ENABLED
      : userConfig.LIQUIDITY_CHECK_ENABLED;

  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return true;
  }

  if (typeof raw === 'boolean') {
    return raw;
  }

  const normalized = String(raw).trim().toLowerCase();
  return !['false', '0', 'no', 'off'].includes(normalized);
}

function isAutoBalanceEnabled() {
  const raw =
    process.env.AUTO_BALANCE_POSITION_SIZE !== undefined
      ? process.env.AUTO_BALANCE_POSITION_SIZE
      : userConfig.AUTO_BALANCE_POSITION_SIZE;

  if (typeof raw === 'boolean') {
    return raw;
  }

  return ['1', 'true', 'yes', 'on'].includes(
    String(raw ?? '').trim().toLowerCase()
  );
}

function calculateTargetPositionNotional(totalEquityUsd, options = {}) {
  const equity = Number(totalEquityUsd);
  if (!Number.isFinite(equity) || equity <= 0) {
    return {
      sizingMode: isAutoBalanceEnabled() ? 'auto_balance' : 'risk_fraction',
      rawPositionNotional: 0,
      riskAmountUsd: 0,
      effectiveRiskFraction: 0,
      slotMarginUsd: 0,
      leverageUsed: 1,
      maxOpenTradesUsed: 1
    };
  }

  const maxOpenTradesRaw = Number(
    options.maxOpenTrades ??
      process.env.MAX_OPEN_TRADES ??
      CONFIG.maxNumberOfOpenTrades ??
      3
  );
  const maxOpenTradesUsed =
    Number.isFinite(maxOpenTradesRaw) && maxOpenTradesRaw >= 1
      ? Math.trunc(maxOpenTradesRaw)
      : 1;

  const leverageRaw = Number(
    options.leverage ??
      process.env.DEFAULT_LEVERAGE ??
      CONFIG.defaultLeverage ??
      1
  );
  const leverageUsed =
    Number.isFinite(leverageRaw) && leverageRaw >= 1 ? leverageRaw : 1;

  const slRaw = Number(
    options.stopLossPercentage ?? CONFIG.stopLossPercentage ?? 0.015
  );
  const slPct = Number.isFinite(slRaw) && slRaw > 0 ? slRaw : 0.015;

  if (isAutoBalanceEnabled()) {
    const slotMarginUsd =
      (equity / maxOpenTradesUsed) * CONFIG.autoBalanceFeeBuffer;
    const rawPositionNotional = slotMarginUsd * leverageUsed;
    const riskAmountUsd = rawPositionNotional * slPct;
    const effectiveRiskFraction = riskAmountUsd / equity;

    return {
      sizingMode: 'auto_balance',
      rawPositionNotional,
      riskAmountUsd,
      effectiveRiskFraction,
      slotMarginUsd,
      leverageUsed,
      maxOpenTradesUsed
    };
  }

  const riskFractionRaw = Number(
    options.riskPercentage ?? CONFIG.riskPercentage ?? 0.01
  );
  const riskFraction =
    Number.isFinite(riskFractionRaw) && riskFractionRaw > 0
      ? riskFractionRaw
      : 0.01;
  const riskAmountUsd = equity * riskFraction;
  const rawPositionNotional = riskAmountUsd / slPct;

  return {
    sizingMode: 'risk_fraction',
    rawPositionNotional,
    riskAmountUsd,
    effectiveRiskFraction: riskFraction,
    slotMarginUsd: rawPositionNotional / leverageUsed,
    leverageUsed,
    maxOpenTradesUsed
  };
}

// Runtime state tracker & short-TTL equity cache
let currentOpenTrades = 0;
const equityCache = new Map();
const equityInFlight = new Map();

function setCurrentOpenTrades(value) {
  currentOpenTrades = Number(value || 0);
}

function getCurrentOpenTrades() {
  return currentOpenTrades;
}

function getActiveBaseUrl() {
  return resolveBybitBaseUrl(userConfig);
}

function getEquityCacheKey(baseUrl, accountType, apiKey) {
  const keyTag = apiKey
    ? crypto.createHash('sha256').update(apiKey).digest('hex').slice(0, 12)
    : 'fallback';
  return `${baseUrl}:${accountType}:${keyTag}`;
}

function invalidateAccountEquityCache() {
  equityCache.clear();
}

/**
 * Generates HMAC SHA256 signature for Bybit V5 Private Endpoints
 */
function signRequest(timestamp, apiKey, secret, queryString) {
  const signString = `${timestamp}${apiKey}5000${queryString}`;
  return crypto.createHmac('sha256', secret).update(signString).digest('hex');
}

/**
 * 1. Fetches live total equity and USDT balances from Bybit Unified Account,
 * cached briefly (default 3s) with in-flight request deduplication.
 * Falls back to configured fallbackEquityUsd when API keys are omitted.
 */
async function getAccountEquity(accountType = CONFIG.accountType, options = {}) {
  const apiKey = process.env.BYBIT_API_KEY || userConfig.BYBIT_API_KEY || CONFIG.apiKey;
  const apiSecret =
    process.env.BYBIT_API_SECRET || userConfig.BYBIT_API_SECRET || CONFIG.apiSecret;
  const baseUrl = getActiveBaseUrl();
  const forceRefresh = options?.forceRefresh === true;
  const ttlMs = getAccountEquityCacheTtlMs();
  const cacheKey = getEquityCacheKey(baseUrl, accountType, apiKey && apiSecret ? apiKey : '');

  const resolveFallbackEquity = () => {
    const configured = Number(CONFIG.fallbackEquityUsd);
    const safeEquity = Number.isFinite(configured) && configured > 0 ? configured : 1000;
    return {
      totalEquityUsd: safeEquity,
      walletBalanceUsd: safeEquity,
      availableBalanceUsd: safeEquity,
      source: 'fallback',
      network: detectNetworkName(baseUrl)
    };
  };

  if (!apiKey || !apiSecret) {
    return resolveFallbackEquity();
  }

  if (!forceRefresh && ttlMs > 0) {
    const cached = equityCache.get(cacheKey);
    if (cached && Date.now() < cached.expiresAt) {
      return cached.value;
    }
  }

  if (!forceRefresh && equityInFlight.has(cacheKey)) {
    return equityInFlight.get(cacheKey);
  }

  const allowFallback = options?.allowFallback !== false;

  const fetchPromise = (async () => {
    try {
    const timestamp = Date.now().toString();
    const recvWindow = '5000';
    const queryString = `accountType=${accountType}`;
    const signature = signRequest(timestamp, apiKey, apiSecret, queryString);

    const response = await fetchWithTimeout(
      `${baseUrl}/v5/account/wallet-balance?${queryString}`,
      {
        method: 'GET',
        headers: {
          'X-BAPI-API-KEY': apiKey,
          'X-BAPI-SIGN': signature,
          'X-BAPI-TIMESTAMP': timestamp,
          'X-BAPI-RECV-WINDOW': recvWindow,
          'Content-Type': 'application/json'
        }
      }
    );

    if (!response.ok) {
      throw new Error(`HTTP error fetching wallet balance: ${response.status}`);
    }

    const data = await response.json();
    if (data.retCode !== 0) {
      throw new Error(`Bybit Balance API Error (${data.retCode}): ${data.retMsg}`);
    }

    const accountInfo = data.result?.list?.[0];
    if (!accountInfo) {
      throw new Error(`No wallet data found for accountType: ${accountType}`);
    }

    const usdtCoin = accountInfo.coin?.find((c) => c.coin === 'USDT') || {};
    const totalEquity = Number(accountInfo.totalEquity || usdtCoin.equity || 0);

    const result = {
      totalEquityUsd: totalEquity,
      walletBalanceUsd: Number(usdtCoin.walletBalance || totalEquity),
      availableBalanceUsd: Number(usdtCoin.availableToWithdraw || totalEquity),
      source: 'bybit',
      network: detectNetworkName(baseUrl)
    };

    if (ttlMs > 0 && Number.isFinite(result.totalEquityUsd) && result.totalEquityUsd > 0) {
      equityCache.set(cacheKey, {
        value: result,
        expiresAt: Date.now() + ttlMs
      });
    }

    return result;
    } catch (error) {
      if (allowFallback) {
        console.warn(
          `[liquidityGuard] Live wallet balance unavailable, using fallback equity: ${error.message}`
        );
        return resolveFallbackEquity();
      }
      throw error;
    }
  })();

  equityInFlight.set(cacheKey, fetchPromise);

  try {
    return await fetchPromise;
  } finally {
    if (equityInFlight.get(cacheKey) === fetchPromise) {
      equityInFlight.delete(cacheKey);
    }
  }
}

/**
 * 2. Level-1 Quick Check (Used by the market-wide scanner)
 * Uses a direct notional threshold in USD.
 */
function checkLiquidity(symbolInfo = {}, targetPositionUsd = 0) {
  const volume24hUsd = Number(symbolInfo.volume24hUsd || 0);
  const spreadPct = Number(symbolInfo.spreadPct);
  const topOfBookDepthUsd = Number(symbolInfo.topOfBookDepthUsd || 0);

  if (!Number.isFinite(targetPositionUsd) || targetPositionUsd <= 0) {
    return { valid: false, reason: 'invalid_target_position' };
  }

  if (!isLiquidityCheckEnabled()) {
    return { valid: true, reason: 'liquidity_check_disabled' };
  }

  if (!Number.isFinite(spreadPct) || spreadPct < 0 || spreadPct > CONFIG.maxAllowedSpreadPct) {
    return { valid: false, reason: 'spread_too_high' };
  }

  if (!Number.isFinite(volume24hUsd) || volume24hUsd < targetPositionUsd * 2) {
    return { valid: false, reason: 'insufficient_24h_volume' };
  }

  if (!Number.isFinite(topOfBookDepthUsd) || topOfBookDepthUsd < targetPositionUsd) {
    return { valid: false, reason: 'insufficient_top_depth' };
  }

  return { valid: true, reason: 'liquid' };
}

/**
 * 3. Market-Wide Scanner: Fetches equity once and screens all USDT pairs
 */
async function scanLiquidSymbols(
  category = CONFIG.category,
  preFetchedEquityUsd = null
) {
  const baseUrl = getActiveBaseUrl();
  const equityUsd =
    preFetchedEquityUsd ?? (await getAccountEquity()).totalEquityUsd;

  if (!Number.isFinite(equityUsd) || equityUsd <= 0) {
    throw new Error(
      'Account equity is $0 or invalid. Cannot calculate dynamic position sizing.'
    );
  }

  if (
    !Number.isFinite(CONFIG.riskPercentage) ||
    CONFIG.riskPercentage <= 0 ||
    !Number.isFinite(CONFIG.stopLossPercentage) ||
    CONFIG.stopLossPercentage <= 0
  ) {
    throw new Error(
      'Risk percentage and stop-loss percentage must be greater than zero.'
    );
  }

  const riskAmountUsd = equityUsd * CONFIG.riskPercentage;
  const targetPositionUsd = riskAmountUsd / CONFIG.stopLossPercentage;

  const response = await fetchWithTimeout(
    `${baseUrl}/v5/market/tickers?category=${encodeURIComponent(category)}`
  );

  if (!response.ok) {
    throw new Error(`HTTP error fetching tickers: ${response.status}`);
  }

  const data = await response.json();
  if (data.retCode !== 0) {
    throw new Error(`Bybit Tickers API Error (${data.retCode}): ${data.retMsg}`);
  }

  const tickers = data.result?.list || [];
  const liquidSymbols = [];

  for (const ticker of tickers) {
    if (!ticker.symbol?.endsWith('USDT')) continue;

    const bidPrice = Number(ticker.bid1Price || 0);
    const askPrice = Number(ticker.ask1Price || 0);
    const bidSize = Number(ticker.bid1Size || 0);
    const askSize = Number(ticker.ask1Size || 0);
    const volume24hUsd = Number(ticker.turnover24h || 0);

    if (bidPrice <= 0 || askPrice <= 0) continue;

    const spreadPct = ((askPrice - bidPrice) / bidPrice) * 100;
    const topOfBookDepthUsd = Math.min(
      bidPrice * bidSize,
      askPrice * askSize
    );

    const symbolInfo = {
      symbol: ticker.symbol,
      lastPrice: Number(ticker.lastPrice || askPrice),
      volume24hUsd,
      spreadPct,
      topOfBookDepthUsd
    };

    const status = checkLiquidity(symbolInfo, targetPositionUsd);

    if (status.valid) {
      liquidSymbols.push({
        ...symbolInfo,
        targetPositionUsd: Number(targetPositionUsd.toFixed(2)),
        ...status
      });
    }
  }

  liquidSymbols.sort((a, b) => b.volume24hUsd - a.volume24hUsd);

  return {
    accountEquityUsd: equityUsd,
    rawTargetNotionalUsd: Number(targetPositionUsd.toFixed(2)),
    liquidSymbols
  };
}

/**
 * 4. Deep 50-Level Order Book Analyzer (Used right before trade execution)
 */
async function analyzeOrderBook(
  symbol,
  side = 'Buy',
  thresholdPct = CONFIG.depthBandPct
) {
  const baseUrl = getActiveBaseUrl();
  const normalizedSide =
    String(side || 'Buy').toLowerCase() === 'sell' ||
    String(side || 'Buy').toLowerCase() === 'short'
      ? 'Sell'
      : 'Buy';

  const endpoint = `/v5/market/orderbook?category=${encodeURIComponent(
    CONFIG.category
  )}&symbol=${encodeURIComponent(symbol)}&limit=50`;
  const response = await fetchWithTimeout(`${baseUrl}${endpoint}`);

  if (!response.ok) {
    throw new Error(`HTTP error fetching orderbook: ${response.status}`);
  }

  const data = await response.json();
  if (data.retCode !== 0) {
    throw new Error(`Bybit Orderbook API Error (${data.retCode}): ${data.retMsg}`);
  }

  const bids = data.result?.b || [];
  const asks = data.result?.a || [];

  if (bids.length === 0 || asks.length === 0) {
    throw new Error(`Empty order book returned for ${symbol}`);
  }

  const bestBid = parseFloat(bids[0][0]);
  const bestAsk = parseFloat(asks[0][0]);
  const midPrice = (bestBid + bestAsk) / 2;
  const spreadPct = ((bestAsk - bestBid) / bestBid) * 100;

  let targetDepthValueUsd = 0;

  if (normalizedSide === 'Buy') {
    for (const [priceStr, sizeStr] of asks) {
      const price = parseFloat(priceStr);
      const size = parseFloat(sizeStr);
      if (price <= midPrice * (1 + thresholdPct)) {
        targetDepthValueUsd += price * size;
      } else {
        break;
      }
    }
  } else {
    for (const [priceStr, sizeStr] of bids) {
      const price = parseFloat(priceStr);
      const size = parseFloat(sizeStr);
      if (price >= midPrice * (1 - thresholdPct)) {
        targetDepthValueUsd += price * size;
      } else {
        break;
      }
    }
  }

  return {
    bestBid,
    bestAsk,
    midPrice,
    spreadPct,
    targetDepthValueUsd,
    bids,
    asks
  };
}

function estimateBookSlippagePct(levels = [], targetNotionalUsd = 0, referencePrice = 0, side = 'Buy') {
  if (!Array.isArray(levels) || levels.length === 0 || !(targetNotionalUsd > 0) || !(referencePrice > 0)) {
    return { vwapPrice: referencePrice, slippagePct: 0, filledUsd: 0 };
  }

  let remainingUsd = targetNotionalUsd;
  let totalQty = 0;
  let totalUsd = 0;

  for (const [priceStr, sizeStr] of levels) {
    const price = parseFloat(priceStr);
    const size = parseFloat(sizeStr);
    if (!Number.isFinite(price) || price <= 0 || !Number.isFinite(size) || size <= 0) {
      continue;
    }

    const levelUsd = price * size;
    const takeUsd = Math.min(remainingUsd, levelUsd);
    totalQty += takeUsd / price;
    totalUsd += takeUsd;
    remainingUsd -= takeUsd;

    if (remainingUsd <= 1e-6) {
      break;
    }
  }

  if (!(totalQty > 0) || !(totalUsd > 0)) {
    return { vwapPrice: referencePrice, slippagePct: 0, filledUsd: 0 };
  }

  const vwapPrice = totalUsd / totalQty;
  const rawSlippage =
    side === 'Buy'
      ? ((vwapPrice - referencePrice) / referencePrice) * 100
      : ((referencePrice - vwapPrice) / referencePrice) * 100;

  return {
    vwapPrice,
    slippagePct: Math.max(0, rawSlippage),
    filledUsd: totalUsd,
    unfilledUsd: Math.max(0, remainingUsd)
  };
}

/**
 * 5. Core Pre-Trade Evaluator: Parallelizes Equity Scaling + 50-Level Depth Guards
 */
async function evaluateAndSizeTrade(symbol, side = 'Buy', options = {}) {
  const activeOpenTrades =
    options.currentOpenTrades !== undefined
      ? Number(options.currentOpenTrades || 0)
      : currentOpenTrades;

  if (activeOpenTrades >= CONFIG.maxNumberOfOpenTrades) {
    return {
      execute: false,
      reason: 'MAX_TRADES_REACHED',
      details: `${activeOpenTrades}/${CONFIG.maxNumberOfOpenTrades} open trades`
    };
  }

  const normalizedSide =
    String(side || 'Buy').toLowerCase() === 'sell' ||
    String(side || 'Buy').toLowerCase() === 'short'
      ? 'Sell'
      : 'Buy';

  try {
    const liquidityCheckEnabled = isLiquidityCheckEnabled();

    // Run cached/deduplicated equity lookup and 50-level order-book fetch in parallel
    const [{ totalEquityUsd, network }, book] = await Promise.all([
      getAccountEquity(CONFIG.accountType, {
        forceRefresh: options.forceRefreshEquity === true
      }),
      liquidityCheckEnabled
        ? analyzeOrderBook(symbol, normalizedSide)
        : analyzeOrderBook(symbol, normalizedSide).catch(() => null)
    ]);

    if (!Number.isFinite(totalEquityUsd) || totalEquityUsd <= 0) {
      return {
        execute: false,
        reason: 'INVALID_ACCOUNT_EQUITY',
        details: `equity=${totalEquityUsd}`
      };
    }

    const sizingCalc = calculateTargetPositionNotional(totalEquityUsd, {
      leverage: options.leverage,
      maxOpenTrades: options.maxOpenTrades,
      stopLossPercentage: options.stopLossPercentage,
      riskPercentage: options.riskPercentage
    });
    const rawPositionNotional = sizingCalc.rawPositionNotional;

    // Guard A: Spread Check (skipped when LIQUIDITY_CHECK_ENABLED=false)
    if (
      liquidityCheckEnabled &&
      (!Number.isFinite(book?.spreadPct) ||
        book.spreadPct < 0 ||
        book.spreadPct > CONFIG.maxAllowedSpreadPct)
    ) {
      return {
        execute: false,
        reason: 'EXCESSIVE_SPREAD',
        spreadPct: Number.isFinite(book?.spreadPct)
          ? Number(book.spreadPct.toFixed(4))
          : null
      };
    }

    // Guard B: Adaptive Order Book Impact Cap (skipped when LIQUIDITY_CHECK_ENABLED=false)
    const maxSafeNotional =
      liquidityCheckEnabled && book
        ? book.targetDepthValueUsd * CONFIG.maxDepthImpact
        : rawPositionNotional;
    const finalPositionNotional = liquidityCheckEnabled
      ? Math.min(rawPositionNotional, maxSafeNotional)
      : rawPositionNotional;

    // Guard C: Bybit Minimum Notional Enforcement
    if (!Number.isFinite(finalPositionNotional) || finalPositionNotional < CONFIG.minNotional) {
      return {
        execute: false,
        reason: 'BELOW_MIN_NOTIONAL',
        calculatedNotional: Number.isFinite(finalPositionNotional)
          ? Number(finalPositionNotional.toFixed(2))
          : 0,
        minRequired: CONFIG.minNotional
      };
    }

    const referencePrice = book
      ? normalizedSide === 'Buy'
        ? book.bestAsk
        : book.bestBid
      : Number(options.referencePrice || options.price || 0);

    // Guard D: Expected Execution Slippage Check (skipped when LIQUIDITY_CHECK_ENABLED=false)
    const maxSlippagePct = Number(
      process.env.SLIPPAGE_PERCENT ?? userConfig.SLIPPAGE_PERCENT ?? CONFIG.maxSlippagePct
    );
    const levels = book
      ? normalizedSide === 'Buy'
        ? book.asks
        : book.bids
      : [];
    const slippageEstimate =
      liquidityCheckEnabled && book
        ? estimateBookSlippagePct(
            levels,
            finalPositionNotional,
            referencePrice,
            normalizedSide
          )
        : { vwapPrice: referencePrice, slippagePct: 0, filledUsd: finalPositionNotional, unfilledUsd: 0 };
    if (
      liquidityCheckEnabled &&
      Number.isFinite(maxSlippagePct) &&
      maxSlippagePct > 0 &&
      (slippageEstimate.unfilledUsd > 0.01 ||
        slippageEstimate.slippagePct > maxSlippagePct)
    ) {
      return {
        execute: false,
        reason: 'EXCESSIVE_SLIPPAGE',
        expectedSlippagePct: Number(slippageEstimate.slippagePct.toFixed(4)),
        maxSlippagePct
      };
    }

    return {
      execute: true,
      symbol,
      side: normalizedSide,
      network,
      accountEquityUsd: Number(totalEquityUsd.toFixed(2)),
      notionalSizeUsd: Number(finalPositionNotional.toFixed(2)),
      sizingMode: sizingCalc.sizingMode,
      effectiveRiskFraction: Number(sizingCalc.effectiveRiskFraction.toFixed(6)),
      slotMarginUsd: Number(
        (finalPositionNotional / sizingCalc.leverageUsed).toFixed(2)
      ),
      leverageUsed: sizingCalc.leverageUsed,
      referencePrice,
      estimatedVwapPrice: Number(slippageEstimate.vwapPrice || referencePrice),
      expectedSlippagePct: Number(slippageEstimate.slippagePct.toFixed(4)),
      estimatedQty:
        referencePrice > 0 ? finalPositionNotional / referencePrice : 0,
      scaledDownForDepth:
        liquidityCheckEnabled && finalPositionNotional < rawPositionNotional,
      liquidityCheckEnabled,
      spreadPct: Number.isFinite(book?.spreadPct)
        ? Number(book.spreadPct.toFixed(4))
        : null,
      targetDepthValueUsd: Number.isFinite(book?.targetDepthValueUsd)
        ? Number(book.targetDepthValueUsd.toFixed(2))
        : null,
      reason: liquidityCheckEnabled ? 'OK' : 'OK_LIQUIDITY_CHECK_DISABLED'
    };
  } catch (error) {
    console.error(`evaluateAndSizeTrade failed for ${symbol}:`, error.message);
    return {
      execute: false,
      reason: 'EVALUATION_ERROR',
      details: error.message
    };
  }
}

module.exports = {
  CONFIG,
  resolveBybitBaseUrl,
  resolveBybitNetwork,
  getAccountEquity,
  invalidateAccountEquityCache,
  checkLiquidity,
  scanLiquidSymbols,
  analyzeOrderBook,
  evaluateAndSizeTrade,
  setCurrentOpenTrades,
  getCurrentOpenTrades,
  isLiquidityCheckEnabled,
  isAutoBalanceEnabled,
  calculateTargetPositionNotional
};
