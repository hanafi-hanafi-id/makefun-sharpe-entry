import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decide, params } from './strategy.mjs';

const SYMBOLS = ['SPY', 'QQQ', 'IWM', 'TLT', 'GLD', 'USO', 'EEM', 'BTC'];

// Deterministic synthetic series: geometric drift + a fixed wiggle so the
// realised volatility is non-zero but the path is fully reproducible.
function series(start, dailyDrift, days, wiggle = 0.004) {
  const out = [];
  let price = start;
  for (let i = 0; i < days; i++) {
    price *= Math.exp(dailyDrift + wiggle * Math.sin(i * 1.7));
    out.push(price);
  }
  return out;
}

function viewFromHistories(histories, { cash = 100000, positions = {}, tick = 0 } = {}) {
  const prices = {};
  for (const [symbol, hist] of Object.entries(histories)) {
    prices[symbol] = hist[hist.length - 1];
  }
  return { cash, positions, prices, history: histories, tick };
}

function assertValidOrders(orders, view) {
  assert.ok(Array.isArray(orders));
  let buyCost = 0;
  let sellProceeds = 0;
  for (const order of orders) {
    assert.ok(order.side === 'buy' || order.side === 'sell');
    assert.ok(SYMBOLS.includes(order.symbol));
    assert.ok(Number.isFinite(order.qty) && order.qty > 0);
    const price = view.prices[order.symbol];
    if (order.side === 'sell') {
      const held = view.positions[order.symbol] ?? 0;
      assert.ok(order.qty <= held + 1e-9, `sell ${order.qty} > held ${held}`);
      sellProceeds += order.qty * price;
    } else {
      buyCost += order.qty * price;
    }
  }
  // Buys must be fundable from cash plus sell proceeds (no leverage).
  assert.ok(buyCost <= view.cash + sellProceeds + 1e-6);
}

test('params expose the required fields with sane values', () => {
  for (const key of [
    'lookback',
    'rebalanceEvery',
    'volTarget',
    'maxWeight',
    'cashBuffer',
    'minTrade',
  ]) {
    assert.ok(Number.isFinite(params[key]), `params.${key}`);
  }
  assert.ok(params.maxWeight > 0 && params.maxWeight <= 1);
  assert.ok(params.cashBuffer >= 0 && params.cashBuffer < 1);
});

test('flat tape: no crash, valid orders, no sells of unowned assets', () => {
  const histories = {};
  for (const symbol of SYMBOLS) histories[symbol] = series(100, 0, 120, 0);
  const view = viewFromHistories(histories);
  const orders = decide(view);
  assertValidOrders(orders, view);
  assert.equal(orders.filter((o) => o.side === 'sell').length, 0);
});

test('steady uptrend: deploys capital into the trending assets', () => {
  const histories = {};
  SYMBOLS.forEach((symbol, i) => {
    histories[symbol] = series(100, 0.0004 + i * 0.00012, 160);
  });
  const view = viewFromHistories(histories);
  const orders = decide(view);
  assertValidOrders(orders, view);
  const buys = orders.filter((o) => o.side === 'buy');
  assert.ok(buys.length >= 1 && buys.length <= 5);
  const invested = buys.reduce((acc, o) => acc + o.qty * view.prices[o.symbol], 0);
  assert.ok(invested > 30000, `invested ${invested}`);
  // Per-name cap respected.
  for (const buy of buys) {
    assert.ok(buy.qty * view.prices[buy.symbol] <= params.maxWeight * 100000 + 1);
  }
});

test('crash tape: goes defensive, sells held losers, buys nothing falling', () => {
  const histories = {};
  for (const symbol of SYMBOLS) histories[symbol] = series(200, -0.004, 160);
  const positions = { SPY: 100, QQQ: 50 };
  const view = viewFromHistories(histories, { cash: 20000, positions });
  const orders = decide(view);
  assertValidOrders(orders, view);
  assert.equal(orders.filter((o) => o.side === 'buy').length, 0);
  const sells = orders.filter((o) => o.side === 'sell');
  assert.ok(sells.length >= 1, 'expected defensive sells');
  for (const sell of sells) assert.ok(sell.symbol in positions);
});

test('never sells a position that is not owned', () => {
  const histories = {};
  SYMBOLS.forEach((symbol, i) => {
    histories[symbol] = series(100, i % 2 === 0 ? 0.001 : -0.002, 160);
  });
  const view = viewFromHistories(histories, { positions: {} });
  const orders = decide(view);
  assertValidOrders(orders, view);
  assert.equal(orders.filter((o) => o.side === 'sell').length, 0);
});

test('off-cycle tick holds still unless the held book is crashing', () => {
  const histories = {};
  for (const symbol of SYMBOLS) histories[symbol] = series(100, 0.001, 160);
  const calm = viewFromHistories(histories, {
    cash: 0,
    positions: { SPY: 500 },
    tick: 1,
  });
  assert.deepEqual(decide(calm), []);
});

test('deterministic: same view, same orders', () => {
  const histories = {};
  SYMBOLS.forEach((symbol, i) => {
    histories[symbol] = series(100, 0.0003 * (i - 2), 160);
  });
  const view = viewFromHistories(histories, { positions: { GLD: 25 } });
  assert.deepEqual(decide(view), decide(view));
});

test('garbage input never throws', () => {
  for (const view of [
    undefined,
    null,
    {},
    { cash: 'x', positions: null, prices: null, history: null, tick: 'y' },
    { cash: -5, positions: { SPY: -3 }, prices: { SPY: NaN }, history: { SPY: [1, 'a', -2] }, tick: -1 },
    { cash: 1000, positions: [{ symbol: 'SPY', qty: 2 }], prices: [{ symbol: 'SPY', price: 10 }], history: [], tick: 0 },
  ]) {
    const orders = decide(view);
    assert.ok(Array.isArray(orders));
    for (const order of orders) {
      assert.ok(Number.isFinite(order.qty) && order.qty > 0);
    }
  }
});
