const config = require('../config');

const DEFAULT_SYMBOL_FILTER_PATTERN = '^[A-Z0-9]+USDT(\\.P)?$';

function normalizeSymbol(symbol) {
  return String(symbol || '').trim().toUpperCase();
}

function getBaseAsset(symbol) {
  return normalizeSymbol(symbol).replace(/USDT(?:\.P)?$/, '');
}

function compileSymbolFilter() {
  const raw = String(config.SYMBOL_FILTER || DEFAULT_SYMBOL_FILTER_PATTERN).trim();
  try {
    return new RegExp(raw || DEFAULT_SYMBOL_FILTER_PATTERN);
  } catch (err) {
    console.warn(
      `[symbolScanner] Invalid SYMBOL_FILTER regex "${raw}" (${err.message}); using default.`
    );
    return new RegExp(DEFAULT_SYMBOL_FILTER_PATTERN);
  }
}

const symbolFilterRegex = compileSymbolFilter();

const STABLECOIN_BASES = new Set([
  'DAI',
  'FDUSD',
  'GUSD',
  'PYUSD',
  'TUSD',
  'USDC',
  'USDD',
  'USDE',
  'USDP',
  'USDS',
  'USDT',
  'USD1',
  'USTC'
]);

function isStablecoinSymbol(symbol) {
  return STABLECOIN_BASES.has(getBaseAsset(symbol));
}

function filterUsdtPerpetualSymbols(symbols) {
  return (symbols || [])
    .filter((item) => {
      if (!item || !item.symbol) return false;

      const symbol = normalizeSymbol(item.symbol);

      // Apply configured SYMBOL_FILTER regex (defaults to linear USDT perpetuals)
      if (!symbolFilterRegex.test(symbol)) return false;

      const contractType = String(item.contractType || '').trim().toUpperCase();
      if (contractType && contractType !== 'LINEARPERPETUAL') {
        return false;
      }

      // reject inverse or weird suffix patterns
      if (/-[0-9]{2}[A-Z]{3}[0-9]{2}$/.test(symbol)) return false;

      // only stablecoins are excluded
      if (isStablecoinSymbol(symbol)) return false;

      return true;
    })
    .map((item) => normalizeSymbol(item.symbol));
}

module.exports = {
  filterUsdtPerpetualSymbols
};
