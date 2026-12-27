# Sharpe desk entry — notes

## Signal

Risk-adjusted momentum with a trend gate, inverse-volatility weighting,
volatility targeting, and defensive cash. Everything is derived from the
`view` passed to `decide(view)`; symbols are read from the view rather than
hardcoded, and there is no external data, network, filesystem, randomness,
or clock use. The function is deterministic and never throws on malformed
input.

For each asset in the universe:

1. **Trend gate** — the asset is only eligible while price is above its
   50-day moving average (or above its 20-day average with a positive
   fast-window return, which allows earlier re-entry after a crash), its
   lookback return is positive, and at least 12 closes of history exist.
2. **Risk-adjusted momentum score** — log return over the lookback divided
   by realised daily volatility scaled to the same window (a t-statistic of
   the trend), blended 65/35 with the same statistic over a window one
   third as long. Steady trends score higher than jumpy ones with the same
   raw return.
3. **Selection** — the five highest-scoring eligible assets are held. If
   nothing is eligible, the book sits in cash.

## Portfolio construction

- **Weights**: inverse realised volatility (risk-parity style) tilted by
  the square root of the momentum score, so each position contributes
  roughly comparable risk and stronger signals get somewhat more capital.
  A hard per-name cap is applied with iterative redistribution.
- **Gross exposure**: scaled so estimated portfolio volatility (assuming
  0.5 average pairwise correlation) meets the volatility target, and
  scaled further by trend breadth — the fraction of the universe in an
  uptrend. In a broad sell-off few assets pass the gate and realised vol
  spikes, so exposure falls automatically and cash rises; when trends
  repair, exposure rebuilds. No leverage: gross exposure never exceeds
  `1 - cashBuffer`.
- **Crash guard**: between scheduled rebalances, if the held book's
  five-day return drops below -6%, an emergency rebalance halves gross
  exposure instead of waiting for the weekly slot.
- **Cost control**: weekly rebalancing plus a no-trade band means small
  weight drift is ignored, keeping turnover (and the 5bps/trade drag)
  contained. Sells are emitted before buys, buy size is limited to cash
  plus estimated sell proceeds, sell quantity never exceeds the held
  quantity, and quantities are floored to 6 decimals.

## Parameters

| Parameter        | Value | Meaning                                             |
| ---------------- | ----- | --------------------------------------------------- |
| `lookback`       | 63    | Main momentum/trend window, trading days (~3 mo)    |
| `rebalanceEvery` | 5     | Ticks between scheduled rebalances (~weekly)        |
| `volTarget`      | 0.07  | Annualised portfolio volatility target (7%)         |
| `maxWeight`      | 0.35  | Per-name cap, fraction of equity                    |
| `cashBuffer`     | 0.02  | Minimum cash kept aside, fraction of equity         |
| `minTrade`       | 0.03  | No-trade band, fraction of equity                   |

Parameters were chosen on a local synthetic simulator (factor model over
an 8-asset universe; bull, crash-and-recovery, sideways, leadership
rotation, stagflation, and volatility-spike regimes; 16–24 seeds each;
$100k equity, 5bps/trade, 252 ticks). One-at-a-time sweeps showed a broad
plateau rather than a sharp peak: lookback 42–84, rebalance every 3–10
ticks, and maxWeight 0.35–0.5 all performed similarly, while a lower
volatility target (7% vs 10–18%) and a wider no-trade band (3% vs 0.5–1%)
consistently improved median Sharpe and cut drawdown and turnover. The
chosen values sit inside that plateau, deliberately not at the single
best grid point, to avoid overfitting the simulator. On the simulator the
final strategy's median Sharpe across regimes/seeds was ~0.78 with median
max drawdown ~3.7%, versus ~0.39 / 12.1% for equal-weight buy-and-hold and
~0.44 / 17.1% for holding the broad equity asset alone. These are
synthetic-tape numbers for relative comparison only, not a prediction for
the sealed tape.

## Why this should improve Sharpe

Sharpe rewards return per unit of daily equity volatility, so the design
attacks the denominator as much as the numerator:

- The trend gate and breadth scaling keep the book out of (or lightly in)
  assets in persistent downtrends, removing the long left tail of
  drawdown days that dominates realised volatility in crash regimes.
- Scoring by return-per-unit-volatility instead of raw return, and
  weighting by inverse volatility, stops the highest-volatility asset
  from dominating daily equity swings.
- Volatility targeting cuts gross exposure exactly when realised vol is
  high — historically when forward returns are worst — and restores it in
  calm uptrends.
- Cash is the defensive asset: when nothing trends up, earning zero with
  zero volatility beats holding a falling, volatile book.
- The no-trade band and weekly cadence limit the steady bleed of trading
  costs, which subtracts directly from the numerator every day it occurs.

## Biggest risk

Whipsaw in a choppy, sideways tape. If trends repeatedly start and fail
just after each weekly rebalance, the strategy buys strength that
immediately reverses, pays costs on the round trip, and can underperform
simply holding cash or a static allocation; the simulator's sideways
regime is indeed its weakest. Secondary risks: a crash faster than the
weekly cadence plus the -6% five-day guard can react to (gap risk is
borne in full), a V-shaped recovery where the trend gate re-enters late,
and correlation converging to 1 in a crisis so the 0.5-correlation
portfolio-vol estimate understates true risk until realised vol catches
up. The volatility target and per-name cap bound, but do not eliminate,
these outcomes.
