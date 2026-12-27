// Sharpe desk entry: risk-adjusted momentum + inverse-volatility weighting
// + volatility targeting + defensive cash.
//
// Pure and deterministic: all state comes from `view`. No network, no
// filesystem, no randomness, no clock, no timers. Node standard library only
// (in fact, no dependencies at all).
//
// Signal idea, in one paragraph: an asset only earns capital while its
// medium-term trend is up (price above its moving average and positive
// lookback return) and its return per unit of realised volatility is
// positive. Capital is spread across the strongest few such assets with
// inverse-volatility (risk-parity style) weights tilted toward the stronger
// signals, capped per name. Total exposure is scaled down when realised
// portfolio volatility exceeds the target or when few assets are in an
// uptrend (breadth), so the book automatically de-risks into cash during
// broad sell-offs and re-risks when trends repair. Rebalancing is weekly
// with a no-trade band to keep the 5bps/trade cost drag small.

export const params = {
  lookback: 63, // trading days for the main momentum/trend window (~3 months)
  rebalanceEvery: 5, // ticks between scheduled rebalances (~weekly)
  volTarget: 0.07, // annualised portfolio volatility target (7%)
  maxWeight: 0.35, // hard cap on any single position, fraction of equity
  cashBuffer: 0.02, // minimum cash kept aside, fraction of equity
  minTrade: 0.03, // no-trade band, fraction of equity
};

const TRADING_DAYS = 252;
const MAX_POSITIONS = 5; // hold at most this many names
const ASSUMED_CORRELATION = 0.5; // for the portfolio-vol estimate
const EMERGENCY_DROP = -0.06; // 5-day held-book return that forces a de-risk

// ---------------------------------------------------------------------------
// Input normalisation. The harness view shape is treated defensively: maps or
// arrays, numbers or {qty}/{price}/{close} wrappers, missing/NaN fields.
// Anything unusable is dropped rather than throwing.
// ---------------------------------------------------------------------------

function finiteNumber(value) {
  const n = typeof value === 'number' ? value : Number(value);
  return Number.isFinite(n) ? n : null;
}

function pickNumber(value, keys) {
  const direct = finiteNumber(value);
  if (direct !== null) return direct;
  if (value && typeof value === 'object') {
    for (const key of keys) {
      const n = finiteNumber(value[key]);
      if (n !== null) return n;
    }
  }
  return null;
}

function symbolOf(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const s = entry.symbol ?? entry.ticker ?? entry.name ?? entry.id;
  return typeof s === 'string' && s.length > 0 ? s : null;
}

// Normalise a map-or-array collection into a Map<symbol, number>.
function toSymbolMap(collection, valueKeys) {
  const out = new Map();
  if (!collection) return out;
  if (Array.isArray(collection)) {
    for (const entry of collection) {
      const symbol = symbolOf(entry);
      if (!symbol) continue;
      const n = pickNumber(entry, valueKeys);
      if (n !== null) out.set(symbol, n);
    }
    return out;
  }
  if (typeof collection === 'object') {
    for (const [symbol, value] of Object.entries(collection)) {
      const n = pickNumber(value, valueKeys);
      if (n !== null) out.set(symbol, n);
    }
  }
  return out;
}

function cleanSeries(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    const n = pickNumber(item, ['close', 'price', 'last', 'value']);
    if (n !== null && n > 0) out.push(n);
  }
  return out;
}

// History may be {SYM: [closes]}, or an array of per-tick snapshots
// ({prices: {SYM: px}}, {closes: {...}} or a bare {SYM: px} map).
function toHistoryMap(history) {
  const out = new Map();
  if (!history) return out;
  if (Array.isArray(history)) {
    for (const snapshot of history) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      const inner =
        snapshot.prices ?? snapshot.closes ?? snapshot.close ?? snapshot;
      const map = toSymbolMap(inner, ['close', 'price', 'last', 'value']);
      for (const [symbol, price] of map) {
        if (price <= 0) continue;
        if (!out.has(symbol)) out.set(symbol, []);
        out.get(symbol).push(price);
      }
    }
    return out;
  }
  if (typeof history === 'object') {
    for (const [symbol, raw] of Object.entries(history)) {
      const series = cleanSeries(raw);
      if (series.length > 0) out.set(symbol, series);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Small statistics helpers (all deterministic, no external data).
// ---------------------------------------------------------------------------

function clamp(x, lo, hi) {
  return Math.min(hi, Math.max(lo, x));
}

function logReturns(series) {
  const out = [];
  for (let i = 1; i < series.length; i++) {
    out.push(Math.log(series[i] / series[i - 1]));
  }
  return out;
}

function stdev(values) {
  if (values.length < 2) return 0;
  let mean = 0;
  for (const v of values) mean += v;
  mean /= values.length;
  let acc = 0;
  for (const v of values) acc += (v - mean) * (v - mean);
  return Math.sqrt(acc / (values.length - 1));
}

function sma(series, window) {
  const n = Math.min(window, series.length);
  if (n === 0) return null;
  let acc = 0;
  for (let i = series.length - n; i < series.length; i++) acc += series[i];
  return acc / n;
}

// Log return over the last `window` steps, or null if not enough data.
function windowReturn(series, window) {
  if (series.length < 2) return null;
  const steps = Math.min(window, series.length - 1);
  if (steps < 1) return null;
  return Math.log(series[series.length - 1] / series[series.length - 1 - steps]);
}

// ---------------------------------------------------------------------------
// Per-asset analysis: trend, risk-adjusted momentum, realised volatility.
// ---------------------------------------------------------------------------

function analyse(series, lookback) {
  const price = series[series.length - 1];
  const returns = logReturns(series);
  const volWindow = returns.slice(-Math.min(lookback, returns.length));
  let dailyVol = stdev(volWindow);
  if (!(dailyVol > 0)) dailyVol = 0.01; // flat/short tape: assume 1%/day
  dailyVol = clamp(dailyVol, 0.002, 0.08);
  const annVol = clamp(dailyVol * Math.sqrt(TRADING_DAYS), 0.03, 1.25);

  // Risk-adjusted momentum ("t-stat" of the trend): return divided by the
  // volatility expected over the same window. Rewards steady trends and
  // penalises jumpy ones, which is what a Sharpe-scored book wants.
  const zScore = (window) => {
    const r = windowReturn(series, window);
    if (r === null) return null;
    const steps = Math.min(window, series.length - 1);
    return clamp(r / (dailyVol * Math.sqrt(steps)), -3, 3);
  };

  const zMain = zScore(lookback);
  const zFast = zScore(Math.max(10, Math.round(lookback / 3)));
  const retMain = windowReturn(series, lookback);
  const retFast = windowReturn(series, Math.max(10, Math.round(lookback / 3)));

  let score = null;
  if (zMain !== null && zFast !== null) score = 0.65 * zMain + 0.35 * zFast;
  else if (zMain !== null) score = zMain;
  else if (zFast !== null) score = zFast;

  const trendAverage = sma(series, Math.min(50, series.length));
  const fastAverage = sma(series, Math.min(20, series.length));
  const inUptrend =
    trendAverage !== null &&
    (price > trendAverage ||
      (fastAverage !== null && price > fastAverage && (retFast ?? 0) > 0));

  const eligible =
    score !== null &&
    score > 0.1 &&
    (retMain === null || retMain > 0) &&
    inUptrend &&
    series.length >= 12;

  return { price, annVol, dailyVol, score, retMain, retFast, eligible };
}

// Cap weights at maxWeight, redistributing the excess to uncapped names.
function capWeights(weights, maxWeight) {
  const capped = new Map(weights);
  for (let pass = 0; pass < 10; pass++) {
    let excess = 0;
    let uncappedTotal = 0;
    for (const [symbol, w] of capped) {
      if (w > maxWeight) {
        excess += w - maxWeight;
        capped.set(symbol, maxWeight);
      } else {
        uncappedTotal += w;
      }
    }
    if (excess <= 1e-12 || uncappedTotal <= 0) break;
    for (const [symbol, w] of capped) {
      if (w < maxWeight) capped.set(symbol, w + excess * (w / uncappedTotal));
    }
  }
  return capped;
}

function floorQty(qty) {
  return Math.floor(qty * 1e6) / 1e6;
}

// ---------------------------------------------------------------------------
// Main decision function.
// ---------------------------------------------------------------------------

export function decide(view) {
  try {
    return decideInner(view && typeof view === 'object' ? view : {});
  } catch {
    return []; // never throw into the harness; holding still beats crashing
  }
}

function decideInner(view) {
  const prices = toSymbolMap(view.prices, ['price', 'close', 'last', 'value']);
  const positions = toSymbolMap(view.positions, [
    'qty',
    'quantity',
    'shares',
    'amount',
    'value',
  ]);
  const history = toHistoryMap(view.history);
  const tick = Math.max(0, Math.floor(finiteNumber(view.tick) ?? 0));
  let cash = pickNumber(view.cash, ['available', 'balance', 'amount']) ?? 0;
  if (cash < 0) cash = 0;

  // Symbols we can actually trade: a positive current price is required.
  const symbols = [...prices.keys()]
    .filter((s) => prices.get(s) > 0)
    .sort();
  if (symbols.length === 0) return [];

  // Equity from cash + marked positions (only symbols with a live price).
  let equity = cash;
  const heldValue = new Map();
  for (const symbol of symbols) {
    const qty = positions.get(symbol) ?? 0;
    const value = qty > 0 ? qty * prices.get(symbol) : 0;
    heldValue.set(symbol, value);
    equity += value;
  }
  if (!(equity > 0)) return [];

  // Build each series: history closes, plus the current price if the history
  // does not already end at it.
  const analysis = new Map();
  for (const symbol of symbols) {
    const series = [...(history.get(symbol) ?? [])];
    const price = prices.get(symbol);
    if (series.length === 0 || series[series.length - 1] !== price) {
      series.push(price);
    }
    analysis.set(symbol, { series, ...analyse(series, params.lookback) });
  }

  // Scheduled weekly rebalance, plus an emergency de-risk if the held book
  // has dropped hard over the last five ticks (crash guard between
  // rebalances; still bound by the same target-weight machinery).
  const scheduled = tick % Math.max(1, params.rebalanceEvery) === 0;
  let emergency = false;
  if (!scheduled) {
    let heldTotal = 0;
    let weightedDrop = 0;
    for (const symbol of symbols) {
      const value = heldValue.get(symbol);
      if (value <= 0) continue;
      const drop = windowReturn(analysis.get(symbol).series, 5);
      if (drop === null) continue;
      heldTotal += value;
      weightedDrop += value * drop;
    }
    emergency = heldTotal > 0 && weightedDrop / heldTotal < EMERGENCY_DROP;
    if (!emergency) return [];
  }

  // Rank eligible assets by risk-adjusted momentum; keep the strongest few.
  const eligible = symbols
    .filter((s) => analysis.get(s).eligible)
    .sort((a, b) => {
      const diff = analysis.get(b).score - analysis.get(a).score;
      return diff !== 0 ? diff : a < b ? -1 : 1;
    })
    .slice(0, MAX_POSITIONS);

  // Target weights: inverse-volatility base, tilted by signal strength.
  let targetWeights = new Map();
  if (eligible.length > 0) {
    let rawTotal = 0;
    const raw = new Map();
    for (const symbol of eligible) {
      const a = analysis.get(symbol);
      const tilt = Math.sqrt(Math.max(a.score, 0.05));
      const w = tilt / a.annVol;
      raw.set(symbol, w);
      rawTotal += w;
    }
    for (const [symbol, w] of raw) targetWeights.set(symbol, w / rawTotal);
    targetWeights = capWeights(targetWeights, params.maxWeight);

    // Gross exposure: volatility targeting + trend-breadth scaling.
    let sumWV = 0;
    let sumWV2 = 0;
    for (const [symbol, w] of targetWeights) {
      const wv = w * analysis.get(symbol).annVol;
      sumWV += wv;
      sumWV2 += wv * wv;
    }
    const portVol = Math.sqrt(
      (1 - ASSUMED_CORRELATION) * sumWV2 +
        ASSUMED_CORRELATION * sumWV * sumWV,
    );
    const volScale =
      portVol > 0 ? clamp(params.volTarget / portVol, 0.15, 1) : 1;
    const breadth = eligible.length / symbols.length;
    const breadthScale = 0.55 + 0.45 * breadth;
    let gross = (1 - params.cashBuffer) * Math.min(volScale, 1) * breadthScale;
    if (emergency) gross *= 0.5; // halve exposure into a fast crash
    gross = clamp(gross, 0, 1 - params.cashBuffer);

    // Rescale to the gross target, respecting the per-name cap again (the
    // cap can bind when few names are eligible: leftover stays in cash).
    const scaled = new Map();
    for (const [symbol, w] of targetWeights) {
      scaled.set(symbol, Math.min(w * gross, params.maxWeight));
    }
    targetWeights = scaled;
  }

  // Translate target weights into orders with a no-trade band.
  const band = params.minTrade * equity;
  const sells = [];
  const buys = [];
  let sellProceeds = 0;

  for (const symbol of symbols) {
    const price = prices.get(symbol);
    const current = heldValue.get(symbol);
    const target = (targetWeights.get(symbol) ?? 0) * equity;
    const delta = target - current;
    if (delta < -band || (target === 0 && current > band)) {
      const heldQty = Math.max(0, positions.get(symbol) ?? 0);
      const qty = floorQty(Math.min(heldQty, -delta / price));
      if (qty > 0 && qty * price >= 1) {
        sells.push({ side: 'sell', symbol, qty });
        sellProceeds += qty * price;
      }
    } else if (delta > band) {
      buys.push({ symbol, price, value: delta });
    }
  }

  // Buys are funded by cash plus estimated sell proceeds (net of the 5bps
  // cost), keeping a small reserve so the book never overdraws cash.
  const available = cash + sellProceeds * 0.9995 - 0.002 * equity;
  const totalBuyValue = buys.reduce((acc, b) => acc + b.value, 0);
  const buyScale =
    totalBuyValue > 0 ? clamp(available / totalBuyValue, 0, 1) : 0;

  const orders = [...sells];
  for (const buy of buys) {
    const value = buy.value * buyScale;
    if (value < band * 0.5) continue;
    const qty = floorQty(value / buy.price);
    if (qty > 0 && qty * buy.price >= 1) {
      orders.push({ side: 'buy', symbol: buy.symbol, qty });
    }
  }
  return orders;
}
