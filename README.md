# predicted-crypto-week-02 — Senja Crypto Desk

[![make.fun bounty](https://make.fun/badge/predicted-crypto-week-02.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![rank](https://make.fun/badge/predicted-crypto-week-02/hanaich/makefun-predicted-crypto-week-02/rank.svg)](https://make.fun/bounty/predicted-crypto-week-02)
[![reward](https://make.fun/badge/predicted-crypto-week-02/hanaich/makefun-predicted-crypto-week-02/reward.svg)](https://make.fun/bounty/predicted-crypto-week-02)

A live crypto **paper-trading** bot for
[predicted-crypto-week-02](https://make.fun/bounty/predicted-crypto-week-02)
on [predicted.gg](https://predicted.gg), racing the seven-day window
2026-12-28T21:54Z → 2027-01-04T21:54Z. Scoring is annualized
MPPM(gamma = 10) over eight UTC daily splits — roughly
`365 * (mean daily return - 5 * daily variance)`, with one liquidation
scored at the −100 floor. That variance penalty is the whole game, so this
desk is built to be boring on purpose: small, diversified, long/short
exposure that would rather sit flat than pay variance it cannot expect to
earn back. Effective leverage stays far below 1× even though the venue
allows 5×, which makes liquidation a non-event.

## Strategy

- **Universe:** BTC, ETH, SOL, XRP, DOGE perpetuals
  (`<BASE>-PERP.HYPERLIQUID`, `asset_class: "crypto"`), long **and** short —
  a downtrend is as tradeable as an uptrend, and a mixed book carries less
  directional variance than a one-way bet. Spot (`BTC-USD` etc.) is used
  only as a funding dodge (below).
- **Signal (hourly closes):** EMA(12) vs EMA(48) trend (46%), 24h momentum
  (27%), 72h momentum (17%), and a small mean-reversion fade of 6h
  stretches (10%), damped into RSI(14) extremes and scaled by realised
  volatility (full size near 0.38%/hour vol, about a third size at
  1.2%/hour). Weak signals inside a ±0.12 dead zone are treated as noise
  and left flat; size grows smoothly from the zone edge.
- **Funding awareness:** hourly funding shifts the signal against the
  crowded, paying side (0.01%/hour of funding moves it ~0.14, clamped at
  ±0.34), so extreme funding can flip a weak signal into a small
  carry-collecting position — one of the lowest-variance returns in the
  race. A strong long whose perp funding exceeds 0.008%/hour moves up to
  65% of its (already funding-shrunk) weight into spot,
  which pays no funding and cannot be liquidated; total base exposure is
  unchanged.
- **Caps:** per-symbol BTC 20% / ETH 18% / SOL 14% / XRP 11% / DOGE 9% of
  equity; gross 62% for a mixed book, 46% one-way; net 44%; a single order
  never exceeds 20% of equity (venue rule: 25%).
- **Brakes:** peak-drawdown scale ×0.65 at −1.2%, ×0.35 at −2.5%, flat at
  −4%; intraday halve at −0.7%, flat at −1.2% (UTC day); per-position stop
  at max(3.5%, 6× hourly vol) adverse from entry with an 8h cooldown for
  that base; taper ×0.65 in the last 24h, ×0.4 in the last 6h, flat inside
  the final 35 minutes so the last partial split is not a coin flip.
- **Fill keeper:** the ≥10 window-fills gate must never zero a good book;
  inside the last 72h, if fills are short of 12, tiny 0.2%-of-equity
  BTC-perp orders top them up.

## Execution & reliability

- Prices: Kraken public OHLC (hourly), Coinbase candles as fallback;
  funding from Hyperliquid's public meta endpoint, best-effort — a dead
  feed skips that symbol/cycle, never trades blind.
- Every race order carries `client_order_id = mf1.<commit8>.<n>`; the
  counter is persisted to the state file **before** each POST, so a crash
  or restart can never reuse an id. State (counter, peak equity, day
  anchor, cooldowns, blacklist, learned increments) lives outside the repo.
- Quantities are rounded **down** to venue increments (SOL perp 0.01,
  XRP/DOGE 1, …); a venue rejection naming a coarser increment is learned
  and applied next cycle, and a symbol the venue refuses as unknown is
  blacklisted for the run. Full closes send the exact held quantity.
- Retries with backoff on network/5xx only; 4xx venue decisions are never
  retried. Per-symbol isolation: one refusal never blocks the others.
- `DRY_RUN=1` runs a read-only cycle (account, positions, prices, signals,
  would-be orders) and places nothing.

## Layout

- `main.ts` — sandbox entrypoint: validates and copies `PREDICTED.json`
  from `/bot` to `/output` byte-identically (offline, no secrets).
- `PREDICTED.json` — bind-by-receipt: `{ handle, order, receipt }` from one
  resting BTC-USD limit buy (0.0001 @ $1, never fills) carrying the
  deterministic `mf1:<40-char base32>` nonce.
- `bot/strategy.mjs` — pure signal/sizing/risk math, fully unit-tested.
- `bot/bot.mjs` — live race loop (one cycle with `ONCE=1`, cron-friendly).
- `bot/bind.mjs` — recomputes the nonce and re-places the bind order.
- `test/strategy.test.mjs` — deterministic tests, mocks only (`npm test`).

## Run it

```bash
npm test                                   # strategy tests
CT_API_KEY=... DRY_RUN=1 node bot/bot.mjs  # read-only preflight
CT_API_KEY=... COMMIT8=<submitted commit first 8 hex> ONCE=1 \
  BOT_STATE_FILE=/path/outside/repo/bot-state.json node bot/bot.mjs
```

The API key can also come from `PREDICTED_API_KEY_FILE` (a 0600 file
outside the repo). Never commit keys. Paper trading only — no real capital
is involved at any point.
