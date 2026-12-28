require('dotenv').config();

const parseList = (value, fallback = []) => {
  const source =
    value === undefined || value === null || value === ''
      ? fallback
      : String(value);

  if (Array.isArray(source)) {
    return source.map(String).map((s) => s.trim()).filter(Boolean);
  }

  return String(source)
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);
};

function envBool(name, defaultValue = false) {
  const raw = process.env[name];
  if (typeof raw === 'undefined' || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }

  const value = String(raw).trim().toLowerCase();
  return value === '1' || value === 'true' || value === 'yes' || value === 'on';
}

function envInt(name, defaultValue) {
  const raw = process.env[name];
  if (typeof raw === 'undefined' || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }

  const value = Number(raw);
  return Number.isFinite(value) ? Math.trunc(value) : defaultValue;
}

function envFloat(name, defaultValue) {
  const raw = process.env[name];
  if (typeof raw === 'undefined' || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }

  const value = Number(raw);
  return Number.isFinite(value) ? value : defaultValue;
}

function envString(name, defaultValue) {
  const raw = process.env[name];
  if (typeof raw === 'undefined' || raw === null || String(raw).trim() === '') {
    return defaultValue;
  }
  return String(raw).trim();
}

function normalizeTimeframe(tf, fallback = 'D') {
  const raw = String(tf ?? '').trim().toUpperCase();
  if (!raw) return fallback;

  const aliases = {
    '5': '5',
    '5M': '5',
    '15': '15',
    '15M': '15',
    '60': '60',
    '1H': '60',
    '60M': '60',
    '240': '240',
    '4H': '240',
    '240M': '240',
    D: 'D',
    '1D': 'D',
    '24H': 'D'
  };

  return aliases[raw] || fallback;
}

function normalizeMtfList(value, fallback = ['5', '15', '60', '240']) {
  const allowed = new Set(['5', '15', '60', '240']);
  const parsed = parseList(value, fallback)
    .map((tf) => normalizeTimeframe(tf, ''))
    .filter((tf) => allowed.has(tf));

  const unique = [...new Set(parsed)];
  return unique.length > 0 ? unique : [...fallback];
}

function normalizeMaType(value, fallback = 'SMA') {
  const raw = String(value ?? '').trim().toUpperCase();
  if (raw === 'EMA' || raw === 'SMA') return raw;
  return fallback;
}

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_BOUNDARY_SCAN_INTERVAL_MS = 15 * 60 * 1000;

const resolvedMinTvScore =
  typeof process.env.MIN_TV_SCORE !== 'undefined' &&
  String(process.env.MIN_TV_SCORE).trim() !== ''
    ? envFloat('MIN_TV_SCORE', 0.49)
    : envFloat('MIN_TV_RATING', 0.49);

const resolvedDefaultEquity = envFloat('DEFAULT_ACCOUNT_EQUITY_USD', 10000);
const resolvedTvCacheMs =
  typeof process.env.TRADINGVIEW_RATING_CACHE_MS !== 'undefined' &&
  String(process.env.TRADINGVIEW_RATING_CACHE_MS).trim() !== ''
    ? envInt('TRADINGVIEW_RATING_CACHE_MS', 60000)
    : envInt('TV_RATING_CACHE_TTL_MS', 60000);

module.exports = {
  // Bybit Endpoints & Auth
  BYBIT_REST_BASE: envString('BYBIT_REST_BASE', 'https://api.bybit.com'),
  BYBIT_REST_BASES: parseList(process.env.BYBIT_REST_BASES, [
    'https://api.bybit.com'
  ]),
  BYBIT_API_URL: envString('BYBIT_API_URL', ''),
  BYBIT_ORDER_BASE: envString('BYBIT_ORDER_BASE', ''),
  BYBIT_WS_PUBLIC: envString(
    'BYBIT_WS_PUBLIC',
    'wss://stream.bybit.com/v5/public/linear'
  ),
  BYBIT_API_KEY: process.env.BYBIT_API_KEY || '',
  BYBIT_API_SECRET: process.env.BYBIT_API_SECRET || '',
  MAINNET: envBool('MAINNET', true),
  BYBIT_USE_TESTNET: envBool('BYBIT_USE_TESTNET', false),
  BYBIT_USE_DEMO: envBool('BYBIT_USE_DEMO', false),
  BYBIT_POSITION_IDX: envString('BYBIT_POSITION_IDX', ''),

  // Database
  DATABASE_URL: process.env.DATABASE_URL || '',
  DB_SSL: envBool('DB_SSL', false),
  DB_POOL_MAX: envInt('DB_POOL_MAX', 5),
  DB_IDLE_TIMEOUT_MS: envInt('DB_IDLE_TIMEOUT_MS', 10000),
  DB_CONNECTION_TIMEOUT_MS: envInt('DB_CONNECTION_TIMEOUT_MS', 10000),

  // Scanning, WebSockets & Timing
  USE_WS: envBool('USE_WS', true),
  ENABLE_BOUNDARY_SCAN: envBool('ENABLE_BOUNDARY_SCAN', true),
  ENABLE_DAILY_OPEN_SCAN: envBool('ENABLE_DAILY_OPEN_SCAN', true),
  ENABLE_MTF_5M_SCAN: envBool('ENABLE_MTF_5M_SCAN', true),
  BOUNDARY_SCAN_ALIGN_TO_CANDLE: envBool(
    'BOUNDARY_SCAN_ALIGN_TO_CANDLE',
    false
  ),
  BOUNDARY_SCAN_INTERVAL_MS: envInt(
    'BOUNDARY_SCAN_INTERVAL_MS',
    DEFAULT_BOUNDARY_SCAN_INTERVAL_MS
  ),
  BOUNDARY_SETTLE_BUFFER_MS: envInt('BOUNDARY_SETTLE_BUFFER_MS', 1500),
  MTF_5M_SETTLE_BUFFER_MS: envInt('MTF_5M_SETTLE_BUFFER_MS', 1200),
  DAILY_OPEN_SETTLE_BUFFER_MS: envInt('DAILY_OPEN_SETTLE_BUFFER_MS', 1000),
  DAILY_OPEN_RETRY_DELAY_MS: envInt('DAILY_OPEN_RETRY_DELAY_MS', 2500),
  DAILY_OPEN_HANDOFF_MS: envInt('DAILY_OPEN_HANDOFF_MS', 15000),
  DAILY_DB_WRITE_INTERVAL_MS: envInt('DAILY_DB_WRITE_INTERVAL_MS', 5000),
  EVALUATION_DEBOUNCE_MS: envInt('EVALUATION_DEBOUNCE_MS', 150),
  IMMEDIATE_EVALUATION_DEBOUNCE_MS: envInt(
    'IMMEDIATE_EVALUATION_DEBOUNCE_MS',
    75
  ),
  NON_ROOT_MARKET_DEBOUNCE_MS: envInt('NON_ROOT_MARKET_DEBOUNCE_MS', 600),
  TRADE_RANKING_WINDOW_MS: envInt('TRADE_RANKING_WINDOW_MS', 250),
  LIVE_MTF_FRESH_GRACE_MS: envInt('LIVE_MTF_FRESH_GRACE_MS', 1200),
  MTF_REFRESH_COOLDOWN_MS: envInt('MTF_REFRESH_COOLDOWN_MS', 3000),
  DAILY_REFRESH_COOLDOWN_MS: envInt('DAILY_REFRESH_COOLDOWN_MS', 3000),
  TV_PREWARM_WAIT_MS: envInt('TV_PREWARM_WAIT_MS', 4000),
  TV_SUMMARY_WAIT_MS: envInt('TV_SUMMARY_WAIT_MS', 15000),
  SCAN_CONCURRENCY: envInt('SCAN_CONCURRENCY', 12),
  DISPATCH_CONCURRENCY: envInt('DISPATCH_CONCURRENCY', 6),
  TRADE_CONCURRENCY: envInt('TRADE_CONCURRENCY', 4),

  // Symbols & Timeframes
  WATCH_SYMBOLS: parseList(process.env.WATCH_SYMBOLS, []),
  STARTUP_SCAN_MAX_SYMBOLS: envInt('STARTUP_SCAN_MAX_SYMBOLS', 50000),
  SYMBOL_FILTER: envString('SYMBOL_FILTER', '^[A-Z0-9]+USDT(\\.P)?$'),
  MTF_TFS: normalizeMtfList(process.env.MTF_TFS, ['5', '15', '60', '240']),

  // Bybit REST / WS / Market Cache Tuning
  BYBIT_FETCH_RATE_LIMIT_MS: envInt('BYBIT_FETCH_RATE_LIMIT_MS', 250),
  BYBIT_REST_TIMEOUT_MS: envInt('BYBIT_REST_TIMEOUT_MS', 7000),
  BYBIT_HTTP_TIMEOUT_MS: envInt('BYBIT_HTTP_TIMEOUT_MS', 10000),
  SEED_KLINES_LIMIT: envInt('SEED_KLINES_LIMIT', 120),
  SEED_CONCURRENCY: envInt('SEED_CONCURRENCY', 1),
  WS_SUBSCRIBE_CHUNK: envInt('WS_SUBSCRIBE_CHUNK', 30),
  WS_RECONNECT_DELAY_MS: envInt('WS_RECONNECT_DELAY_MS', 800),
  WS_RECONNECT_BACKOFF_FACTOR: envFloat('WS_RECONNECT_BACKOFF_FACTOR', 2),
  WS_RECONNECT_MAX_MS: envInt('WS_RECONNECT_MAX_MS', 24000),
  WS_MAX_RECONNECT_ATTEMPTS: envInt('WS_MAX_RECONNECT_ATTEMPTS', 8),
  WS_INITIAL_SCAN_TIMEOUT: envInt('WS_INITIAL_SCAN_TIMEOUT', 8000),
  MARKET_REST_FALLBACK_COOLDOWN_MS: envInt(
    'MARKET_REST_FALLBACK_COOLDOWN_MS',
    5000
  ),
  GOOD_MARKET_SNAPSHOT_MAX_AGE_MS: envInt(
    'GOOD_MARKET_SNAPSHOT_MAX_AGE_MS',
    5 * 60 * 1000
  ),
  ACCOUNT_EQUITY_CACHE_TTL_MS: envInt('ACCOUNT_EQUITY_CACHE_TTL_MS', 3000),
  ACCOUNT_EQUITY_FAIL_COOLDOWN_MS: envInt(
    'ACCOUNT_EQUITY_FAIL_COOLDOWN_MS',
    30000
  ),

  // Risk, Equity, Liquidity & Execution
  ENABLE_OPEN_TRADES: envBool('ENABLE_OPEN_TRADES', false),
  LIQUIDITY_CHECK_ENABLED: envBool('LIQUIDITY_CHECK_ENABLED', true),
  DEFAULT_ACCOUNT_EQUITY_USD: resolvedDefaultEquity,
  FALLBACK_ACCOUNT_EQUITY_USD: envFloat(
    'FALLBACK_ACCOUNT_EQUITY_USD',
    resolvedDefaultEquity
  ),
  TARGET_POSITION_FRAC: envFloat('TARGET_POSITION_FRAC', 0.01),
  AUTO_BALANCE_POSITION_SIZE: envBool('AUTO_BALANCE_POSITION_SIZE', false),
  MAX_OPEN_TRADES: envInt('MAX_OPEN_TRADES', 3),
  DEFAULT_LEVERAGE: envFloat('DEFAULT_LEVERAGE', 3),
  MAX_ALLOWED_SPREAD_PCT: envFloat('MAX_ALLOWED_SPREAD_PCT', 0.12),
  DEFAULT_TP_PERCENT: envFloat('DEFAULT_TP_PERCENT', 3),
  DEFAULT_SL_PERCENT: envFloat('DEFAULT_SL_PERCENT', 1.5),
  SPREAD_PERCENT: envFloat('SPREAD_PERCENT', 0.05),
  SLIPPAGE_PERCENT: envFloat('SLIPPAGE_PERCENT', 0.1),

  // Break-Even & Trailing Stop / MA Exit
  BREAK_EVEN_MODE: envString('BREAK_EVEN_MODE', 'off'),
  BREAK_EVEN_ACTIVE: envBool('BREAK_EVEN_ACTIVE', false),
  BREAK_EVEN_TRAILING: envBool('BREAK_EVEN_TRAILING', false),
  BREAK_EVEN_TRIGGER_PERCENT: envFloat('BREAK_EVEN_TRIGGER_PERCENT', 1),
  BREAK_EVEN_PERCENT: envFloat('BREAK_EVEN_PERCENT', 0.5),
  TRAILING_LOOKBACK: envInt('TRAILING_LOOKBACK', 3),
  TRAILING_STOP_TIMEFRAME: normalizeTimeframe(
    process.env.TRAILING_STOP_TIMEFRAME || process.env.TRAILING_STOP_TF,
    'D'
  ),
  TRAILING_STOP_MA_ENABLED: envBool('TRAILING_STOP_MA_ENABLED', true),
  TRAILING_STOP_MA_PERIOD: Math.max(1, envInt('TRAILING_STOP_MA_PERIOD', 14)),
  TRAILING_STOP_MA_TYPE: normalizeMaType(
    process.env.TRAILING_STOP_MA_TYPE,
    'SMA'
  ),
  TRAILING_STOP_MA_USE_CANDLE_CLOSE: envBool(
    'TRAILING_STOP_MA_USE_CANDLE_CLOSE',
    true
  ),
  SYNC_TRADES_ON_INTRADAY_KLINE: envBool(
    'SYNC_TRADES_ON_INTRADAY_KLINE',
    false
  ),
  POSITION_RECONCILE_INTERVAL_MS: envInt(
    'POSITION_RECONCILE_INTERVAL_MS',
    15000
  ),
  TRADE_SYNC_INTERVAL_MS: envInt('TRADE_SYNC_INTERVAL_MS', 60000),
  CLOSE_LEAST_PROFITABLE_ENABLED: envBool(
    'CLOSE_LEAST_PROFITABLE_ENABLED',
    false
  ),
  CLOSE_LEAST_PROFITABLE_MINS_BEFORE_BOUNDARY: envInt(
    'CLOSE_LEAST_PROFITABLE_MINS_BEFORE_BOUNDARY',
    5
  ),
  SWAP_WEAKEST_TRADE_WHEN_FULL: envBool(
    'SWAP_WEAKEST_TRADE_WHEN_FULL',
    false
  ),

  // Scoring & Trade Filters
  MIN_TV_RATING: resolvedMinTvScore,
  MIN_TV_SCORE: resolvedMinTvScore,
  MIN_CUSTOM_SCORE: envFloat('MIN_CUSTOM_SCORE', 65),
  MAX_CONSECUTIVE_ROOT_SIGNALS_1D: envInt(
    'MAX_CONSECUTIVE_ROOT_SIGNALS_1D',
    2
  ),

  // ADX 2-Layer Filter (Trend Gate + Expansion Trigger)
  ENABLE_ADX: envBool('ENABLE_ADX', false),
  ADX_TREND_GATE_TF: normalizeTimeframe(process.env.ADX_TREND_GATE_TF, '240'),
  ADX_TRIGGER_TF: normalizeTimeframe(process.env.ADX_TRIGGER_TF, '15'),

  // Open Interest 1h Filter (Price increasing + OI increasing = new longs)
  ENABLE_OI_FILTER: envBool('ENABLE_OI_FILTER', false),

  // Entry Lag, Drift & Fresh-Flip Guards
  MAX_ENTRY_DELAY_SECONDS: Math.max(
    0,
    envInt('MAX_ENTRY_DELAY_SECONDS', 60)
  ),
  MAX_FLIP_DRIFT_PERCENT: Math.max(
    0,
    envFloat('MAX_FLIP_DRIFT_PERCENT', 0.8)
  ),
  REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY: envBool(
    'REQUIRE_FRESH_FLIP_FOR_FIRST_ENTRY',
    true
  ),
  UNCONFIRMED_CANDLE_GRACE_MS: Math.max(
    0,
    envInt('UNCONFIRMED_CANDLE_GRACE_MS', 1500)
  ),

  // TradingView Rating Endpoint & Cache
  TRADINGVIEW_RATING_ENABLED: envBool('TRADINGVIEW_RATING_ENABLED', true),
  TRADINGVIEW_RATING_ENDPOINT: envString('TRADINGVIEW_RATING_ENDPOINT', ''),
  TRADINGVIEW_RATING_INTERVAL: envString('TRADINGVIEW_RATING_INTERVAL', '1D'),
  TRADINGVIEW_RATING_TIMEOUT_MS: envInt('TRADINGVIEW_RATING_TIMEOUT_MS', 5000),
  TRADINGVIEW_RATING_CACHE_MS: resolvedTvCacheMs,
  TV_RATING_CACHE_TTL_MS: resolvedTvCacheMs,
  TRADINGVIEW_UNAVAILABLE_CACHE_MS: envInt(
    'TRADINGVIEW_UNAVAILABLE_CACHE_MS',
    5000
  ),
  TRADINGVIEW_MIN_REQUEST_INTERVAL_MS: envInt(
    'TRADINGVIEW_MIN_REQUEST_INTERVAL_MS',
    220
  ),
  TRADINGVIEW_403_BACKOFF_MS: envInt(
    'TRADINGVIEW_403_BACKOFF_MS',
    5 * 60 * 1000
  ),
  TRADINGVIEW_BATCH_CHUNK_SIZE: envInt('TRADINGVIEW_BATCH_CHUNK_SIZE', 20),
  TRADINGVIEW_MAX_CONCURRENCY: Math.max(
    1,
    envInt('TRADINGVIEW_MAX_CONCURRENCY', 1)
  ),
  TRADINGVIEW_STALE_CACHE_MS: envInt(
    'TRADINGVIEW_STALE_CACHE_MS',
    15 * 60 * 1000
  ),

  // Telegram & Alert Gates
  TELEGRAM_BOT_TOKEN: process.env.TELEGRAM_BOT_TOKEN || '',
  TELEGRAM_CHAT_ID: process.env.TELEGRAM_CHAT_ID || '',
  TELEGRAM_SEND_DELAY_MS: envInt('TELEGRAM_SEND_DELAY_MS', 250),
  TELEGRAM_PUSH_FULL: envBool('TELEGRAM_PUSH_FULL', false),
  TELEGRAM_DEDUPE_TTL_MS: envInt('TELEGRAM_DEDUPE_TTL_MS', 60 * 1000),
  ALIGNMENT_CONFIRMATION_ALERT: envBool('ALIGNMENT_CONFIRMATION_ALERT', true),
  ALIGNMENT_ALERT_REQUIRE_ACCEPT: envBool(
    'ALIGNMENT_ALERT_REQUIRE_ACCEPT',
    false
  ),
  ALIGNMENT_ALERT_REQUIRE_LIQUIDITY: envBool(
    'ALIGNMENT_ALERT_REQUIRE_LIQUIDITY',
    false
  ),
  ALIGNMENT_ALERT_REQUIRE_MIN_TV_SCORE: envBool(
    'ALIGNMENT_ALERT_REQUIRE_MIN_TV_SCORE',
    false
  ),

  // Server, Keepalive & Retention
  PORT: envInt('PORT', 3000),
  LOG_LEVEL: envString('LOG_LEVEL', 'info'),
  ENABLE_KEEPALIVE_PING: envBool('ENABLE_KEEPALIVE_PING', true),
  KEEPALIVE_URL: envString('KEEPALIVE_URL', ''),
  KEEPALIVE_INTERVAL_MS: envInt('KEEPALIVE_INTERVAL_MS', 5 * 60 * 1000),
  DAILY_CLEANUP_INTERVAL_MS: envInt('DAILY_CLEANUP_INTERVAL_MS', DAY_MS),
  SIGNALS_RETENTION_MS: envInt('SIGNALS_RETENTION_MS', 30 * DAY_MS),
  MTF_EVENTS_RETENTION_MS: envInt('MTF_EVENTS_RETENTION_MS', 7 * DAY_MS),
  SCAN_RUNS_RETENTION_MS: envInt('SCAN_RUNS_RETENTION_MS', 30 * DAY_MS)
};
