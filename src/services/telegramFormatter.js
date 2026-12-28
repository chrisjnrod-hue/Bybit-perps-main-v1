function formatTimeframe(tf) {
  const labels = {
    '5': '5m',
    '15': '15m',
    '60': '1h',
    '240': '4h',
    D: '1D'
  };

  return labels[String(tf)] || `${tf}m`;
}

function formatMtfValues(mtfValues = {}) {
  return Object.entries(mtfValues)
    .map(([tf, status]) => {
      const mark =
        status === 'bullish'
          ? 'OK'
          : status === 'neutral'
            ? '-'
            : 'X';

      return `${formatTimeframe(tf)}: ${mark}`;
    })
    .join(' | ');
}

function hasValidTvScore(signal) {
  return (
    signal?.tvScoreAvailable === true &&
    signal?.tvScore !== null &&
    signal?.tvScore !== undefined &&
    Number.isFinite(Number(signal.tvScore))
  );
}

function dedupeSummarySignals(signals) {
  const bySymbol = new Map();

  for (const signal of signals || []) {
    const symbol = String(signal?.symbol || '')
      .trim()
      .toUpperCase();

    if (!symbol) {
      continue;
    }

    const existing = bySymbol.get(symbol);
    if (!existing || (!hasValidTvScore(existing) && hasValidTvScore(signal))) {
      bySymbol.set(symbol, {
        ...signal,
        symbol
      });
    }
  }

  return [...bySymbol.values()].sort((a, b) =>
    a.symbol.localeCompare(b.symbol)
  );
}

function formatTvRating(signal) {
  if (!hasValidTvScore(signal)) {
    return 'N/A (unavailable)';
  }

  const raw = Number(signal.tvScore).toFixed(2);
  const percent =
    signal.tvScorePercent !== null &&
    signal.tvScorePercent !== undefined &&
    Number.isFinite(Number(signal.tvScorePercent))
      ? `, ${Number(signal.tvScorePercent).toFixed(1)}%`
      : '';

  return `${raw} / 1${percent} (${signal.tvScoreLabel || 'unrated'})`;
}

function formatAdxSnapshot(snapshot, label = 'Gate', passKey = 'passGate') {
  const tfLabel = snapshot?.timeframe ? formatTimeframe(snapshot.timeframe) : '';
  const prefix = tfLabel ? `ADX ${tfLabel} (${label}):` : `ADX (${label}):`;

  if (!snapshot || snapshot.available !== true || !Number.isFinite(Number(snapshot.adx))) {
    return `${prefix} N/A`;
  }

  const adx = Number(snapshot.adx).toFixed(1);
  const prevAdx = Number.isFinite(Number(snapshot.prevAdx))
    ? Number(snapshot.prevAdx).toFixed(1)
    : null;
  const dir = snapshot.rising ? 'UP' : 'DOWN';
  const plusDi = Number.isFinite(Number(snapshot.plusDi))
    ? Number(snapshot.plusDi).toFixed(1)
    : 'N/A';
  const minusDi = Number.isFinite(Number(snapshot.minusDi))
    ? Number(snapshot.minusDi).toFixed(1)
    : 'N/A';
  const diCmp = snapshot.bullishDi ? '>' : '<=';
  const status = snapshot[passKey] ? 'PASS' : 'FAIL';
  const trendPart =
    prevAdx !== null ? `${prevAdx} -> ${adx} (${dir})` : `${adx} (${dir})`;

  return `${prefix} ${status} | ${trendPart} | +DI ${plusDi} ${diCmp} -DI ${minusDi}`;
}

function formatOpenInterestLine(oi) {
  if (!oi || oi.available !== true) {
    return 'OI 1h: N/A';
  }

  const rawOiPct = Number(oi.oiChangePct);
  const rawPricePct = Number(oi.priceChangePct);
  const oiPct = Number.isFinite(rawOiPct)
    ? `${rawOiPct >= 0 ? '+' : ''}${rawOiPct.toFixed(2)}%`
    : 'N/A';
  const pricePct = Number.isFinite(rawPricePct)
    ? `${rawPricePct >= 0 ? '+' : ''}${rawPricePct.toFixed(2)}%`
    : 'N/A';

  const statusLabels = {
    new_longs: 'New Longs',
    short_cover: 'Short Cover',
    new_shorts: 'New Shorts',
    long_exit: 'Long Exit'
  };
  const status = oi.bullish ? 'PASS' : 'FAIL';
  const label = statusLabels[oi.status] || (oi.bullish ? 'New Longs' : 'Mixed');

  return `OI 1h: ${status} | OI ${oiPct} | Price ${pricePct} (${label})`;
}

function formatSummaryTelegram(signals) {
  const entries = dedupeSummarySignals(signals);

  return [
    `Valid 1D signals: ${entries.length}`,
    'A-Z list:',
    ...entries.map((entry) => `${entry.symbol}: ${formatTvRating(entry)}`)
  ].join('\n');
}

function formatSummaryTelegramChunks(signals, maxLength = 3500) {
  const entries = dedupeSummarySignals(signals);

  const baseTitle = `Valid 1D signals: ${entries.length}`;
  const listHeading = 'A-Z list:';
  const headerReserve = baseTitle.length + 16 + 1 + listHeading.length;

  const lineGroups = [];
  let lines = [];
  let currentLength = headerReserve;

  for (const entry of entries) {
    const line = `${entry.symbol}: ${formatTvRating(entry)}`;

    if (lines.length && currentLength + line.length + 1 > maxLength) {
      lineGroups.push(lines);
      lines = [];
      currentLength = headerReserve;
    }

    lines.push(line);
    currentLength += line.length + 1;
  }

  if (lines.length || lineGroups.length === 0) {
    lineGroups.push(lines);
  }

  const totalParts = lineGroups.length;
  return lineGroups.map((group, idx) => {
    const title =
      totalParts > 1
        ? `${baseTitle} (Part ${idx + 1}/${totalParts})`
        : baseTitle;
    return `${title}\n${listHeading}\n${group.join('\n')}`;
  });
}

function formatIsoTime(raw) {
  const number = Number(raw);

  if (!Number.isFinite(number) || number <= 0) {
    return 'N/A';
  }

  const milliseconds = number < 1e12 ? number * 1000 : number;

  const date = new Date(milliseconds);

  return Number.isNaN(date.getTime()) ? 'N/A' : date.toISOString();
}

function formatPriceValue(raw) {
  const number = Number(raw);
  return Number.isFinite(number) && number > 0 ? String(number) : null;
}

function formatMtfAlignmentAlert(signal) {
  const tfString = formatMtfValues(signal.mtfValues || {});
  const rawFlipTf =
    signal?.latestFlippedBullishTimeframe ||
    signal?.mtfLatestFlippedBullish ||
    null;
  const latestFlipTf = rawFlipTf ? formatTimeframe(rawFlipTf) : 'none';

  const lines = [
    `MTF Alignment Alert: ${signal.symbol}`,
    `Time: ${signal.time || new Date().toISOString()}`,
    `1D Trigger: ${signal.reason || 'n/a'}`,
    `Decision: ${signal.decision || 'monitor'}`,
    `Latest bullish TF flip: ${latestFlipTf}`,
    `Flip candle open time: ${formatIsoTime(
      signal.mtfLatestFlipCandleTime
    )}`,
    `TradingView technical rating: ${formatTvRating(signal)}`,
    `Custom score: ${signal.customScore ?? 'N/A'} (${signal.customScoreLabel || 'unrated'})`,
    `MTF status: ${signal.mtfStatus || 'neutral'} [${tfString}]`
  ];

  if (signal.adx) {
    lines.push(formatAdxSnapshot(signal.adx.trendGate, 'Gate', 'passGate'));
    lines.push(formatAdxSnapshot(signal.adx.trigger, 'Trigger', 'passTrigger'));
  }

  if (signal.openInterest) {
    lines.push(formatOpenInterestLine(signal.openInterest));
  }

  lines.push(
    `Price: ${signal.price ?? 'N/A'}`,
    `Volume 24h: ${signal.volume24h ?? 'N/A'}`,
    `Spread: ${signal.spreadPct ?? 'N/A'}`,
    `Liquidity: ${signal.liquidity ?? 'N/A'}`,
    `Stop: ${signal.trailingStop || 'higher_lows or close below 14MA'}`,
    `TP: ${signal.takeProfit || '3%'}`,
    `Action: ${
      signal.action || (signal.decision === 'accept' ? 'open' : 'monitor')
    }`
  );

  return lines.join('\n');
}

function formatRecommendationTelegram(item) {
  const tfString = formatMtfValues(item.mtfValues || {});

  const tvRating = hasValidTvScore(item)
    ? `${Number(item.tvScore).toFixed(2)} / 1 (${item.tvScoreLabel || 'unrated'})`
    : 'N/A (unavailable)';

  const lines = [
    `Recommended Trade: ${item.symbol}`,
    `Action: ${item.action}`,
    `TradingView technical rating: ${tvRating}`,
    `Custom score: ${item.customScore} (${item.customScoreLabel || 'unrated'})`,
    `MTF Status: ${item.mtfStatus} [${tfString}]`
  ];

  const adxData = item.adx || item.plan?.adx || null;
  if (adxData) {
    lines.push(formatAdxSnapshot(adxData.trendGate, 'Gate', 'passGate'));
    lines.push(formatAdxSnapshot(adxData.trigger, 'Trigger', 'passTrigger'));
  }

  const oiData = item.openInterest || item.plan?.openInterest || null;
  if (oiData) {
    lines.push(formatOpenInterestLine(oiData));
  }

  lines.push(`Liquidity: ${item.liquidity}`, `Reason: ${item.reason}`);

  const plan = item.plan;
  if (plan && typeof plan === 'object') {
    if (plan.network) {
      lines.push(`Network: ${plan.network}`);
    }
    if (Number.isFinite(Number(plan.price)) && Number(plan.price) > 0) {
      lines.push(`Entry: ${plan.price}`);
    }
    if (Number.isFinite(Number(plan.stopLoss)) && Number(plan.stopLoss) > 0) {
      lines.push(`SL: ${plan.stopLoss}`);
    }
    if (
      Number.isFinite(Number(plan.takeProfit)) &&
      Number(plan.takeProfit) > 0
    ) {
      lines.push(`TP: ${plan.takeProfit}`);
    }
    if (Number.isFinite(Number(plan.qty)) && Number(plan.qty) > 0) {
      lines.push(`Qty: ${plan.qty}`);
    }
    if (
      Number.isFinite(Number(plan.notionalSizeUsd)) &&
      Number(plan.notionalSizeUsd) > 0
    ) {
      lines.push(`Notional: $${Number(plan.notionalSizeUsd).toFixed(2)}`);
    }
    if (Number.isFinite(Number(plan.leverage)) && Number(plan.leverage) > 0) {
      lines.push(`Leverage: ${plan.leverage}x`);
    }
  }

  return lines.join('\n');
}

function formatTrailingStopAlert(payload = {}) {
  const symbol = String(payload.symbol || 'UNKNOWN').toUpperCase();
  const side = String(payload.side || 'long').toLowerCase();
  const entryPrice = Number(payload.entryPrice || 0);
  const previousStop = Number(payload.previousStop || 0);
  const newStop = Number(payload.newStop || 0);

  const isBreakEven =
    typeof payload.isBreakEven === 'boolean'
      ? payload.isBreakEven
      : entryPrice > 0 &&
        previousStop > 0 &&
        newStop > 0 &&
        (side === 'short'
          ? previousStop > entryPrice && newStop <= entryPrice
          : previousStop < entryPrice && newStop >= entryPrice);

  const header = isBreakEven
    ? `Break-Even Stop Moved: ${symbol}`
    : `Trailing Stop Updated: ${symbol}`;

  const lines = [header, `Side: ${side}`];

  if (payload.network) {
    lines.push(`Network: ${payload.network}`);
  }
  const entryStr = formatPriceValue(entryPrice);
  if (entryStr) {
    lines.push(`Entry: ${entryStr}`);
  }
  const prevStr = formatPriceValue(previousStop);
  if (prevStr) {
    lines.push(`Previous SL: ${prevStr}`);
  }
  const nextStr = formatPriceValue(newStop);
  if (nextStr) {
    lines.push(`New SL: ${nextStr}`);
  }
  const currentStr = formatPriceValue(payload.currentPrice);
  if (currentStr) {
    lines.push(`Current Price: ${currentStr}`);
  }
  lines.push(`Time: ${payload.time || new Date().toISOString()}`);

  return lines.join('\n');
}

function formatTradeExitReason(reason) {
  const raw = String(reason || 'closed').trim();
  const labels = {
    take_profit_hit: 'Take Profit Hit',
    stop_loss_hit: 'Stop Loss Hit',
    close_below_14ma: 'Close Below 14MA',
    close_above_14ma: 'Close Above 14MA',
    exchange_position_closed: 'Exchange Position Closed (SL/TP/Manual)'
  };

  return labels[raw] ? `${labels[raw]} (${raw})` : raw;
}

function formatPnlLine(payload = {}) {
  const rawUsd = payload.pnlUsd;
  const rawPct = payload.pnlPercent;
  const hasUsd =
    rawUsd !== undefined &&
    rawUsd !== null &&
    rawUsd !== '' &&
    Number.isFinite(Number(rawUsd));
  const hasPct =
    rawPct !== undefined &&
    rawPct !== null &&
    rawPct !== '' &&
    Number.isFinite(Number(rawPct));

  const entry = Number(payload.entryPrice || 0);
  const exit = Number(payload.exitPrice || 0);
  const qty = Number(payload.qty || 0);
  const isShort = String(payload.side || 'long').toLowerCase() === 'short';

  let usd = hasUsd ? Number(rawUsd) : null;
  let pct = hasPct ? Number(rawPct) : null;
  let estimated = payload.pnlEstimated === true;

  if (entry > 0 && exit > 0) {
    if (pct === null) {
      pct = isShort
        ? ((entry - exit) / entry) * 100
        : ((exit - entry) / entry) * 100;
      estimated = true;
    }
    if (usd === null && qty > 0) {
      usd = isShort ? (entry - exit) * qty : (exit - entry) * qty;
      estimated = true;
    }
  }

  if (usd === null && pct === null) {
    return 'P/L: N/A';
  }

  const refVal = usd !== null ? usd : pct;
  const tag = refVal > 0 ? 'PROFIT' : refVal < 0 ? 'LOSS' : 'BREAKEVEN';
  const parts = [];

  if (usd !== null) {
    parts.push(`${usd >= 0 ? '+' : '-'}$${Math.abs(usd).toFixed(2)}`);
  }
  if (pct !== null) {
    parts.push(`${pct >= 0 ? '+' : ''}${pct.toFixed(2)}%`);
  }

  const suffix = estimated ? ' (est.)' : '';
  return `P/L: ${parts.join(' | ')} [${tag}]${suffix}`;
}

function formatTradeClosedAlert(payload = {}) {
  const symbol = String(payload.symbol || 'UNKNOWN').toUpperCase();
  const side = String(payload.side || 'long').toLowerCase();

  const lines = [
    `Trade Closed: ${symbol}`,
    `Side: ${side}`
  ];

  if (payload.network) {
    lines.push(`Network: ${payload.network}`);
  }
  lines.push(`Reason: ${formatTradeExitReason(payload.reason)}`);

  const entryStr = formatPriceValue(payload.entryPrice);
  if (entryStr) {
    lines.push(`Entry: ${entryStr}`);
  }
  const exitStr = formatPriceValue(payload.exitPrice);
  if (exitStr) {
    lines.push(`Exit Price: ${exitStr}`);
  }
  lines.push(formatPnlLine(payload));
  const slStr = formatPriceValue(payload.stopLoss);
  if (slStr) {
    lines.push(`SL at Close: ${slStr}`);
  }
  const tpStr = formatPriceValue(payload.takeProfit);
  if (tpStr) {
    lines.push(`TP at Close: ${tpStr}`);
  }
  if (payload.qty !== undefined && payload.qty !== null && String(payload.qty) !== '') {
    lines.push(`Qty: ${payload.qty}`);
  }
  if (payload.orderId) {
    lines.push(`Order ID: ${payload.orderId}`);
  }
  lines.push(`Time: ${payload.time || new Date().toISOString()}`);

  return lines.join('\n');
}

function formatTradeErrorAlert(payload = {}) {
  const symbol = String(payload.symbol || 'UNKNOWN').toUpperCase();
  const severity = String(payload.severity || 'error').toLowerCase();
  const prefix =
    severity === 'critical'
      ? 'CRITICAL Trade Alert'
      : severity === 'skip'
        ? 'Trade Skipped'
        : severity === 'warn'
          ? 'Trade Warning'
          : 'Trade Error';

  const lines = [`${prefix}: ${symbol}`];

  if (payload.stage) {
    lines.push(`Stage: ${payload.stage}`);
  }
  if (payload.side) {
    lines.push(`Side: ${String(payload.side).toLowerCase()}`);
  }
  if (payload.network) {
    lines.push(`Network: ${payload.network}`);
  }
  lines.push(`Detail: ${payload.message || 'Unknown error'}`);

  const entryStr = formatPriceValue(payload.entryPrice);
  if (entryStr) {
    lines.push(`Entry: ${entryStr}`);
  }
  const slStr = formatPriceValue(payload.stopLoss);
  if (slStr) {
    lines.push(`SL: ${slStr}`);
  }
  const tpStr = formatPriceValue(payload.takeProfit);
  if (tpStr) {
    lines.push(`TP: ${tpStr}`);
  }
  if (payload.orderId) {
    lines.push(`Order ID: ${payload.orderId}`);
  }
  lines.push(`Time: ${payload.time || new Date().toISOString()}`);

  return lines.join('\n');
}

module.exports = {
  formatSummaryTelegram,
  formatSummaryTelegramChunks,
  formatMtfAlignmentAlert,
  formatRecommendationTelegram,
  formatTrailingStopAlert,
  formatTradeClosedAlert,
  formatTradeErrorAlert
};
