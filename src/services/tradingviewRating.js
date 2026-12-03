const config = require('../config');

const ratingCache = new Map();
let lastRequestAt = 0;
let queueTail = Promise.resolve();
let blockedUntil = 0;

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

  return [
    ...new Set([
      `BYBIT:${baseSymbol}.P`,
      `BYBIT:${baseSymbol}`,
      `BINANCE:${baseSymbol}.P`,
      `BINANCE:${baseSymbol}`
    ])
  ];
}

function enqueueThrottledRequest(taskFn) {
  const minIntervalMs = Math.max(
    100,
    Number(config.TRADINGVIEW_MIN_REQUEST_INTERVAL_MS || 350)
  );

  const run = async () => {
    const now = Date.now();
    if (now < blockedUntil) {
      throw new Error('HTTP 403 backoff active');
    }

    const waitMs = Math.max(0, lastRequestAt + minIntervalMs - now);
    if (waitMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }

    lastRequestAt = Date.now();
    return taskFn();
  };

  const next = queueTail.then(run, run);
  queueTail = next.catch(() => {});
  return next;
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
  const backoffMs = Math.max(
    10000,
    Number(config.TRADINGVIEW_403_BACKOFF_MS || 5 * 60 * 1000)
  );

  return enqueueThrottledRequest(async () => {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const response = await fetch(endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Origin': 'https://www.tradingview.com',
          'Referer': 'https://www.tradingview.com/',
          'User-Agent':
            'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36'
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

      if (response.status === 403) {
        blockedUntil = Date.now() + backoffMs;
        throw new Error('HTTP 403');
      }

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
  });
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

  if (Date.now() < blockedUntil) {
    return {
      available: false,
      score: null,
      percent: null,
      label: 'N/A',
      source: 'TradingView'
    };
  }

  const intervalSuffix = mapIntervalSuffix(
    config.TRADINGVIEW_RATING_INTERVAL || '1D'
  );
  const tickers = buildTickerCandidates(cleanSymbol);

  try {
    let score = await queryTradingViewScanner(tickers, intervalSuffix);

    if (score === null && Date.now() >= blockedUntil) {
      await new Promise((resolve) => setTimeout(resolve, 150));
      score = await queryTradingViewScanner(tickers, intervalSuffix);
    }

    if (score === null) {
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

    ratingCache.set(cleanSymbol, {
      timestamp: Date.now(),
      rating
    });

    return rating;
  } catch (error) {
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
