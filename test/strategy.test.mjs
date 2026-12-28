// Deterministic unit tests for the Senja Crypto Desk strategy + order
// construction. Mocks only: no network, no keys, no live orders.
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  PERP_SYMBOLS, CAPS, GROSS_CAP_MIXED, NET_CAP, QTY_INCREMENTS,
  signalFor, fundingShift, targetWeights, riskScale, floorToIncrement,
  incrementFromError, realisedVol, rsi, bindPreimage,
} from '../bot/strategy.mjs';
import { orderForDelta } from '../bot/bot.mjs';
import { computeBindNonce, toLowerBase32 } from '../bot/bind.mjs';

const series = (n, fn) => Array.from({ length: n }, (_, i) => fn(i));
const uptrend = series(160, (i) => 100 * Math.exp(i * 0.0016));
const downtrend = series(160, (i) => 100 * Math.exp(-i * 0.0016));
const flat = series(160, (i) => 100 + Math.sin(i / 9) * 0.15);
const wild = series(160, (i) => 100 * Math.exp(i * 0.0016 + Math.sin(i * 1.7) * 0.02));

test('signal follows trend sign and ignores flat noise', () => {
  assert.ok(signalFor(uptrend) > 0.25, `up ${signalFor(uptrend)}`);
  assert.ok(signalFor(downtrend) < -0.25, `down ${signalFor(downtrend)}`);
  assert.ok(Math.abs(signalFor(flat)) < 0.12, `flat ${signalFor(flat)}`);
  assert.equal(signalFor([1, 2, 3]), 0);
});

test('volatility scaling shrinks the same trend when jumpy', () => {
  assert.ok(realisedVol(wild) > realisedVol(uptrend) * 3);
  assert.ok(Math.abs(signalFor(wild)) < Math.abs(signalFor(uptrend)));
});

test('rsi extremes read correctly', () => {
  assert.ok(rsi(uptrend) > 70);
  assert.ok(rsi(downtrend) < 30);
});

test('funding shift opposes the paying side and clamps', () => {
  assert.ok(fundingShift(0.0001) < -0.12);
  assert.ok(fundingShift(-0.0001) > 0.12);
  assert.equal(fundingShift(0.01), -0.34);
  assert.equal(fundingShift(undefined), 0);
  assert.equal(fundingShift(NaN), 0);
});

test('target weights respect per-symbol, gross and net caps', () => {
  const closes = { BTC: uptrend, ETH: uptrend, SOL: downtrend, XRP: uptrend, DOGE: downtrend };
  const targets = targetWeights(closes, {});
  let gross = 0;
  let net = 0;
  for (const [symbol, w] of targets) {
    assert.ok(Math.abs(w) <= CAPS[symbol] + 1e-9, `${symbol} ${w}`);
    gross += Math.abs(w);
    net += w;
  }
  assert.ok(gross <= GROSS_CAP_MIXED + 1e-9, `gross ${gross}`);
  assert.ok(Math.abs(net) <= NET_CAP + 1e-9, `net ${net}`);
  assert.ok(targets.get('BTC-PERP.HYPERLIQUID') > 0);
  assert.ok(targets.get('SOL-PERP.HYPERLIQUID') < 0);
});

test('one-way book gets the tighter gross cap', () => {
  const closes = { BTC: uptrend, ETH: uptrend, SOL: uptrend, XRP: uptrend, DOGE: uptrend };
  const targets = targetWeights(closes, {});
  const gross = [...targets.values()].reduce((a, w) => a + Math.abs(w), 0);
  assert.ok(gross <= 0.46 + 1e-9, `gross ${gross}`);
});

test('expensive funding moves a strong long partly to spot', () => {
  const closes = { BTC: uptrend, ETH: flat, SOL: flat, XRP: flat, DOGE: flat };
  const cheap = targetWeights(closes, { 'BTC-PERP.HYPERLIQUID': 0 });
  const pricey = targetWeights(closes, { 'BTC-PERP.HYPERLIQUID': 0.0003 });
  assert.equal(cheap.get('BTC-USD'), 0);
  assert.ok(pricey.get('BTC-USD') > 0, `spot ${pricey.get('BTC-USD')}`);
  assert.ok(pricey.get('BTC-PERP.HYPERLIQUID') < cheap.get('BTC-PERP.HYPERLIQUID'));
});

test('cooldown base is flat and scale multiplies through', () => {
  const closes = { BTC: uptrend, ETH: uptrend, SOL: flat, XRP: flat, DOGE: flat };
  const cooled = targetWeights(closes, {}, { cooldownBases: new Set(['BTC']) });
  assert.equal(cooled.get('BTC-PERP.HYPERLIQUID'), 0);
  const half = targetWeights(closes, {}, { scale: 0.5 });
  const full = targetWeights(closes, {}, { scale: 1 });
  assert.ok(Math.abs(half.get('ETH-PERP.HYPERLIQUID') * 2 - full.get('ETH-PERP.HYPERLIQUID')) < 1e-9);
});

test('risk scale brakes on drawdown, intraday loss and the clock', () => {
  const base = { equity: 100000, peakEquity: 100000, dayStartEquity: 100000, hoursLeft: 100 };
  assert.equal(riskScale(base), 1);
  assert.equal(riskScale({ ...base, equity: 98500, dayStartEquity: 98500 }), 0.65);
  assert.equal(riskScale({ ...base, equity: 97000, dayStartEquity: 97000 }), 0.35);
  assert.equal(riskScale({ ...base, equity: 95500, dayStartEquity: 95500 }), 0);
  assert.equal(riskScale({ ...base, equity: 99300, peakEquity: 99300 }), 0.5);
  assert.equal(riskScale({ ...base, equity: 98700, peakEquity: 98700 }), 0);
  assert.equal(riskScale({ ...base, hoursLeft: 12 }), 0.65);
  assert.equal(riskScale({ ...base, hoursLeft: 3 }), 0.4);
  assert.equal(riskScale({ ...base, hoursLeft: 0.5 }), 0);
});

test('qty floors to venue increments, SOL perp included', () => {
  assert.equal(floorToIncrement(1.234, QTY_INCREMENTS['SOL-PERP.HYPERLIQUID']), '1.23');
  assert.equal(floorToIncrement(0.009, 0.01), '0');
  assert.equal(floorToIncrement(123.9, 1), '123');
  assert.equal(floorToIncrement(0, 0.01), '0');
  assert.equal(incrementFromError('qty must be a multiple of increment 0.01'), 0.01);
  assert.equal(incrementFromError('insufficient margin'), null);
});

test('order construction: open by notional, reduce by qty, close exact', () => {
  const equity = 100000;
  const open = orderForDelta({
    symbol: 'BTC-PERP.HYPERLIQUID', deltaUsd: 50000, price: 90000,
    heldQty: 0, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(open.side, 'buy');
  assert.equal(open.notional, '20000.00'); // capped at 20% of equity
  const short = orderForDelta({
    symbol: 'ETH-PERP.HYPERLIQUID', deltaUsd: -8000, price: 3000,
    heldQty: 0, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(short.side, 'sell');
  const reduce = orderForDelta({
    symbol: 'SOL-PERP.HYPERLIQUID', deltaUsd: -3000, price: 140,
    heldQty: 50, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(reduce.side, 'sell');
  assert.ok(Number(reduce.qty) <= 50 && Math.abs(Number(reduce.qty) * 100 % 1) < 1e-9);
  const close = orderForDelta({
    symbol: 'DOGE-PERP.HYPERLIQUID', deltaUsd: -4000, price: 0.15,
    heldQty: 26666.5, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(close.qty, '26666.5');
  const dust = orderForDelta({
    symbol: 'BTC-PERP.HYPERLIQUID', deltaUsd: 100, price: 90000,
    heldQty: 0, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(dust, null);
  const spotSell = orderForDelta({
    symbol: 'BTC-USD', deltaUsd: -9000, price: 90000,
    heldQty: 0.2, equity, increments: QTY_INCREMENTS,
  });
  assert.equal(spotSell.side, 'sell');
  assert.ok(Number(spotSell.qty) <= 0.2);
});

test('bind nonce format and determinism', () => {
  const nonce = computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt_x');
  assert.match(nonce, /^mf1:[a-z2-7]{40}$/);
  assert.equal(nonce, computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt_x'));
  assert.notEqual(nonce, computeBindNonce('predicted-crypto-week-02', 'acct-1', 'agt_y'));
  assert.equal(toLowerBase32(Buffer.from([0xff, 0xff])), '777q');
  assert.equal(
    bindPreimage('s', 'a', 'g'),
    'makefun predicted bind v1\ns\na\ng');
});

test('all perp symbols have caps and increments', () => {
  for (const symbol of PERP_SYMBOLS) {
    assert.ok(CAPS[symbol] > 0 && CAPS[symbol] <= 0.25);
    assert.ok(QTY_INCREMENTS[symbol] > 0);
  }
});
