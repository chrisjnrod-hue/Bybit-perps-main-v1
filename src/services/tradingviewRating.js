const config = require('../config');

const ratingCache = new Map();
const fallbackCache = new Map();

function labelForScore(score) {
  if (score >= 0.5) return 'Strong Buy';
  if (score >= 0.1) return 'Buy';
  if (score <= -0.5) return 'Strong Sell';
  if (score <= -0.1) return 'Sell';
  return 'Neutral';
}

function isEnabled(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') {
    return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
  }
  return Boolean(value);
}

function mapIntervalSuffix(interval) {
  const raw = String(interval || '1D').trim().toUpperCase();
  if (raw === '1D' || raw === 'D' || raw === '24H') return '';
  if (raw === '4H' || raw === '240') return '|240';
  if (raw === '1H' || raw === '60') return '|60';
  if (raw === '15M' || raw === '15') return '|15';
  if (raw === '5M' || raw === '5') return '|5';
  return '';
}

function buildTickerCandidates(cleanSymbol) {
  if (cleanSymbol.includes(':')) {
    return [cleanSymbol];
  }

  const baseSymbol = cleanSymbol.endsWith('.P')
    ? cleanSymbol.slice(0, -2)
    : cleanSymbol;

  const candidates = [
    `BYBIT:${baseSymbol}.P`,
    `BYBIT:${baseSymbol}`,
    `BINANCE:${baseSymbol}.P`,
    `BINANCE:${baseSymbol}`,
    `OKX:${baseSymbol}`
  ];

  return [...new Set(candidates)];
}

async function queryTradingViewScanner(tickers, intervalSuffix) {
  const recommendField = `Recommend.All${intervalSuffix}`;
  const endpoint =
    String(config.TRADINGVIEW_RATING_ENDPOINT || '').trim() ||
    'https://scanner.tradingview.com/crypto/scan';
  const timeoutMs = Math.max(
    1000,
    Number(config.TRADINGVIEW_RATING_TIMEOUT_MS || 5000)
  );

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0'
      },
      body: JSON.stringify({
        symbols: {
          tickers,
          query: { types: [] }
        },
        columns: [recommendField]
      }),
      signal: controller.signal
    });

    if (!response.ok) {
      throw new Error(`HTTP ${response.status}`);
    }

    const payload = await response.json();
    const rows = Array.isArray(payload?.data) ? payload.data : [];

    for (const ticker of tickers) {
      const match = rows.find(
        (row) => String(row?.s || '').toUpperCase() === ticker.toUpperCase()
      );
      const val = match?.d?.[0];
      if (typeof val === 'number' && Number.isFinite(val)) {
        return Math.max(-1, Math.min(1, val));
      }
    }

    return null;
  } finally {
    clearTimeout(timeout);
  }
}

function getFallbackRating(cleanSymbol, cacheMs) {
  const fallbackMs = Math.max(
    cacheMs,
    Number(config.TRADINGVIEW_FALLBACK_CACHE_MS || 10 * 60 * 1000)
  );
  const entry = fallbackCache.get(cleanSymbol);

  if (entry && Date.now() - entry.timestamp <= fallbackMs) {
    return entry.rating;
  }

  return null;
}

async function getTradingViewRating(symbol) {
  const cleanSymbol = String(symbol || '').trim().toUpperCase();

  if (!cleanSymbol) {
    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A',
      source: 'TradingView'
    };
  }

  if (!isEnabled(config.TRADINGVIEW_RATING_ENABLED)) {
    return {
      available: false,
      score: null,
      percent: null,
      label: 'Disabled',
      source: 'TradingView'
    };
  }

  const cacheMs = Math.max(
    0,
    Number(config.TRADINGVIEW_RATING_CACHE_MS || 60000)
  );
  const cached = ratingCache.get(cleanSymbol);

  if (cached && Date.now() - cached.timestamp < cacheMs) {
    return cached.rating;
  }

  const intervalSuffix = mapIntervalSuffix(
    config.TRADINGVIEW_RATING_INTERVAL || '1D'
  );
  const tickers = buildTickerCandidates(cleanSymbol);

  try {
    let score = await queryTradingViewScanner(tickers, intervalSuffix);

    if (score === null) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      score = await queryTradingViewScanner(tickers, intervalSuffix);
    }

    if (score === null) {
      const fallback = getFallbackRating(cleanSymbol, cacheMs);
      if (fallback) {
        return fallback;
      }

      console.warn(
        `[tradingviewRating] No Recommend.All data returned for ${tickers.join(', ')}`
      );
      return {
        available: false,
        score: null,
        percent: null,
        label: 'N/A',
        source: 'TradingView'
      };
    }

    const rating = {
      available: true,
      score: Number(score.toFixed(4)),
      percent: Number((((score + 1) / 2) * 100).toFixed(1)),
      label: labelForScore(score),
      source: 'TradingView'
    };

    const now = Date.now();
    ratingCache.set(cleanSymbol, {
      timestamp: now,
      rating
    });
    fallbackCache.set(cleanSymbol, {
      timestamp: now,
      rating
    });

    return rating;
  } catch (error) {
    try {
      await new Promise((resolve) => setTimeout(resolve, 150));
      const retryScore = await queryTradingViewScanner(tickers, intervalSuffix);

      if (retryScore !== null) {
        const rating = {
          available: true,
          score: Number(retryScore.toFixed(4)),
          percent: Number((((retryScore + 1) / 2) * 100).toFixed(1)),
          label: labelForScore(retryScore),
          source: 'TradingView'
        };

        const now = Date.now();
        ratingCache.set(cleanSymbol, {
          timestamp: now,
          rating
        });
        fallbackCache.set(cleanSymbol, {
          timestamp: now,
          rating
        });

        return rating;
      }
    } catch (_) {
      // Fall through to fallback cache or N/A response.
    }

    const fallback = getFallbackRating(cleanSymbol, cacheMs);
    if (fallback) {
      return fallback;
    }

    console.error(
      `[tradingviewRating] Scanner request failed for ${cleanSymbol}:`,
      error.message
    );

    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A',
      source: 'TradingView'
    };
  }
}

module.exports = {
  getTradingViewRating,
  labelForScore
};
