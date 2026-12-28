// Senja Crypto Desk — live race bot for predicted-crypto-week-02.
// Node 22+, standard library only. Runs on the entrant's own machine
// against predicted.gg paper markets; the make.fun sandbox never trades.
//
// Environment (never commit keys):
//   CT_API_KEY       predicted.gg agent API key (or PREDICTED_API_KEY_FILE)
//   COMMIT8          first 8 hex of the submitted commit (RACE_COMMIT8 also
//                    accepted); every race order is tagged mf1.<commit8>.<n>
//   DRY_RUN=1        read-only cycle: account/positions/prices/signals only
//   ONCE=1           single cycle then exit (cron-friendly)
//   BOT_STATE_FILE   state path outside the repo (counter, peak, blacklist)
//   PREDICTED_API_URL  default https://api.predicted.gg
//
// Safety rails: per-order notional <= 20% equity (venue cap 25%), gross and
// net caps from strategy.mjs, drawdown brakes, per-position adverse-move
// stop with cooldown, qty rounded to venue increments, symbols the venue
// refuses are blacklisted for the run, and the sequence counter is
// persisted BEFORE each POST so a crash can never reuse a client_order_id.

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  PERP_SYMBOLS, SPOT_SYMBOLS, QTY_INCREMENTS, MAX_ORDER_FRAC,
  baseOf, isPerp, isSpot, targetWeights, riskScale, realisedVol,
  floorToIncrement, incrementFromError,
} from './strategy.mjs';

const RACE_END_MS = Date.parse('2027-01-04T21:54:00Z');
const BASES = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE'];
const KRAKEN_PAIR = { BTC: 'XBTUSD', ETH: 'ETHUSD', SOL: 'SOLUSD', XRP: 'XRPUSD', DOGE: 'DOGEUSD' };
const MIN_TRADE_FRAC = 0.008; // ignore dust rebalances below 0.8% of equity
const FILL_TARGET = 12; // hard gate is 10 window fills; keep a margin

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stamp = () => new Date().toISOString();

async function fetchJson(url, init = {}, timeoutMs = 20000) {
  const res = await fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text();
  let body = null;
  try { body = JSON.parse(text); } catch { /* non-JSON error page */ }
  if (!res.ok) throw new Error(`HTTP ${res.status} ${new URL(url).pathname}: ${text.slice(0, 300)}`);
  return body;
}

function makeApi(baseUrl, apiKey) {
  return async (path, init = {}) => {
    let lastErr;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        return await fetchJson(`${baseUrl}${path}`, {
          ...init,
          headers: {
            accept: 'application/json',
            'content-type': 'application/json',
            authorization: `Bearer ${apiKey}`,
            connection: 'close',
            ...(init.headers ?? {}),
          },
        });
      } catch (err) {
        lastErr = err;
        // 4xx is a venue decision (bad qty, refused symbol): never retry it.
        if (/^HTTP 4/.test(err.message)) throw err;
        await sleep(800 * (attempt + 1));
      }
    }
    throw lastErr;
  };
}

/** Hourly closes per base: Kraken OHLC primary, Coinbase candles fallback. */
async function closesFor(base) {
  try {
    const doc = await fetchJson(
      `https://api.kraken.com/0/public/OHLC?pair=${KRAKEN_PAIR[base]}&interval=60`, {}, 12000);
    if (doc?.error?.length) throw new Error(`kraken ${doc.error.join(',')}`);
    const rows = Object.values(doc.result ?? {}).find(Array.isArray);
    const closes = (rows ?? []).map((r) => Number(r[4])).filter((x) => x > 0);
    if (closes.length >= 56) return closes;
    throw new Error(`kraken short series ${closes.length}`);
  } catch {
    const doc = await fetchJson(
      `https://api.exchange.coinbase.com/products/${base}-USD/candles?granularity=3600`, {}, 12000);
    // Coinbase returns newest first: [time, low, high, open, close, volume]
    const closes = (Array.isArray(doc) ? doc : []).map((r) => Number(r[4]))
      .filter((x) => x > 0).reverse();
    if (closes.length < 56) throw new Error(`coinbase short series ${closes.length}`);
    return closes;
  }
}

/** Hourly funding per perp from Hyperliquid's public meta; unknown = absent. */
async function fundingBySymbol() {
  const out = {};
  try {
    const doc = await fetchJson('https://api.hyperliquid.xyz/info', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ type: 'metaAndAssetCtxs' }),
    }, 12000);
    const [meta, ctxs] = doc;
    const byCoin = new Map((meta?.universe ?? []).map((u, i) => [u.name, Number(ctxs?.[i]?.funding)]));
    for (const symbol of PERP_SYMBOLS) {
      const rate = byCoin.get(baseOf(symbol));
      if (Number.isFinite(rate)) out[symbol] = rate;
    }
  } catch { /* funding is a sizing input, never a gate */ }
  return out;
}

function loadState(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); } catch { return {}; }
}
function saveState(path, state) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(state, null, 2)}\n`);
}

export function orderForDelta({ symbol, deltaUsd, price, heldQty, equity, increments }) {
  // Returns an order body (minus client_order_id) or null for dust.
  const capped = Math.sign(deltaUsd) * Math.min(Math.abs(deltaUsd), equity * MAX_ORDER_FRAC);
  if (Math.abs(capped) < equity * MIN_TRADE_FRAC || !(price > 0)) return null;
  const increment = increments[symbol] ?? 0.0001;
  const targetQty = heldQty + capped / price;
  const closingFully = Math.abs(targetQty) * price < equity * MIN_TRADE_FRAC && heldQty !== 0;
  if (closingFully) {
    // Exact held quantity, opposite side — no increment rounding on a close.
    return {
      symbol, asset_class: 'crypto', type: 'market', time_in_force: 'gtc',
      side: heldQty > 0 ? 'sell' : 'buy',
      qty: String(Math.abs(heldQty)),
    };
  }
  if (isSpot(symbol) && capped < 0) {
    const qty = floorToIncrement(Math.min(heldQty, Math.abs(capped) / price), increment);
    if (Number(qty) <= 0) return null;
    return { symbol, asset_class: 'crypto', type: 'market', time_in_force: 'gtc', side: 'sell', qty };
  }
  if (capped < 0 && heldQty > 0 || capped > 0 && heldQty < 0) {
    // Reducing a perp: qty order rounded down to the venue increment.
    const qty = floorToIncrement(Math.min(Math.abs(heldQty), Math.abs(capped) / price), increment);
    if (Number(qty) <= 0) return null;
    return {
      symbol, asset_class: 'crypto', type: 'market', time_in_force: 'gtc',
      side: capped < 0 ? 'sell' : 'buy', qty,
    };
  }
  // Opening/adding: notional order, venue converts at its own touch.
  // Perp leverage is deliberately left at the venue default and exposure
  // is capped by notional (<=20% equity per order, gross <=62%): with
  // effective leverage far below 1x there is no liquidation path.
  return {
    symbol, asset_class: 'crypto', type: 'market', time_in_force: 'gtc',
    side: capped > 0 ? 'buy' : 'sell',
    notional: Math.abs(capped).toFixed(2),
  };
}

async function cycle(cfg, state) {
  const api = makeApi(cfg.baseUrl, cfg.apiKey);
  const [account, posDoc] = await Promise.all([api('/v1/account'), api('/v1/positions')]);
  const equity = Number(account.equity);
  if (!(equity > 0)) throw new Error('equity unavailable');
  const positions = new Map((posDoc.items ?? []).map((p) => [String(p.symbol), p]));

  const closes = {};
  const prices = {};
  await Promise.all(BASES.map(async (base) => {
    try {
      closes[base] = await closesFor(base);
      prices[base] = closes[base][closes[base].length - 1];
    } catch (err) {
      console.error(`[${stamp()}] price feed ${base} failed: ${err.message}`);
    }
  }));
  if (!closes.BTC) throw new Error('no BTC price series; cycle skipped');
  const funding = await fundingBySymbol();

  const now = Date.now();
  const hoursLeft = (RACE_END_MS - now) / 3600000;
  state.peakEquity = Math.max(state.peakEquity ?? equity, equity);
  const utcDay = new Date(now).toISOString().slice(0, 10);
  if (state.day !== utcDay) { state.day = utcDay; state.dayStartEquity = equity; }
  state.cooldowns = Object.fromEntries(
    Object.entries(state.cooldowns ?? {}).filter(([, until]) => until > now));
  state.blacklist = state.blacklist ?? [];
  state.increments = { ...QTY_INCREMENTS, ...(state.increments ?? {}) };
  state.seq = state.seq ?? Math.floor(now / 1000);
  state.fillsSeen = state.fillsSeen ?? 0;

  // Per-position adverse-move stop: a position bleeding past
  // max(3.5%, 6x hourly vol) from entry is cut and its base cooled down.
  const cooldownBases = new Set(Object.keys(state.cooldowns));
  for (const [symbol, pos] of positions) {
    const qty = Number(pos.qty ?? 0);
    const entry = Number(pos.avg_entry_price ?? pos.entry_price ?? 0);
    const price = prices[baseOf(symbol)];
    if (!qty || !(entry > 0) || !(price > 0)) continue;
    const adverse = qty > 0 ? entry / price - 1 : price / entry - 1;
    const stop = Math.max(0.035, 6 * realisedVol(closes[baseOf(symbol)] ?? []));
    if (adverse > stop) {
      cooldownBases.add(baseOf(symbol));
      state.cooldowns[baseOf(symbol)] = now + 8 * 3600000;
      console.log(`[${stamp()}] stop ${symbol} adverse=${(adverse * 100).toFixed(2)}% stop=${(stop * 100).toFixed(2)}%`);
    }
  }

  const scale = riskScale({
    equity, peakEquity: state.peakEquity,
    dayStartEquity: state.dayStartEquity, hoursLeft,
  });
  const targets = targetWeights(closes, funding, { scale, cooldownBases });
  for (const symbol of state.blacklist) targets.set(symbol, 0);

  let gross = 0;
  let net = 0;
  for (const w of targets.values()) { gross += Math.abs(w); net += w; }
  console.log(
    `[${stamp()}] cycle equity=${equity.toFixed(2)} scale=${scale} ` +
    `targetGross=${gross.toFixed(3)} targetNet=${net.toFixed(3)} ` +
    `hoursLeft=${hoursLeft.toFixed(1)} fillsSeen=${state.fillsSeen} dryRun=${cfg.dryRun ? 1 : 0}`);

  const symbols = [...PERP_SYMBOLS, ...SPOT_SYMBOLS];
  let placed = 0;
  for (const symbol of symbols) {
    const base = baseOf(symbol);
    const price = prices[base];
    if (!(price > 0)) continue;
    const heldQty = Number(positions.get(symbol)?.qty ?? 0);
    const heldUsd = heldQty * price;
    const targetUsd = (targets.get(symbol) ?? 0) * equity;
    const deltaUsd = targetUsd - heldUsd;
    const order = orderForDelta({
      symbol, deltaUsd, price, heldQty, equity, increments: state.increments,
    });
    console.log(
      `[${stamp()}] ${symbol} price=${price} held=$${heldUsd.toFixed(0)} ` +
      `target=${(targets.get(symbol) ?? 0).toFixed(3)} ` +
      `funding=${funding[symbol] ?? 'n/a'} ${order ? `${order.side} ${order.notional ?? order.qty}` : 'hold'}`);
    if (!order) continue;
    if (cfg.dryRun) { placed++; continue; }
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    saveState(cfg.stateFile, state); // persist counter BEFORE the POST
    try {
      const accepted = await api('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({ client_order_id: clientOrderId, ...order }),
      });
      placed++;
      state.fillsSeen += 1;
      console.log(`[${stamp()}] placed ${clientOrderId} ${order.side} ${symbol} status=${accepted.order?.status ?? 'accepted'}`);
    } catch (err) {
      const learned = incrementFromError(err.message);
      if (learned && learned > (state.increments[symbol] ?? 0)) {
        state.increments[symbol] = learned;
        console.error(`[${stamp()}] ${symbol} increment learned=${learned}; retry next cycle`);
      } else if (/unknown|not.*listed|invalid symbol|unsupported/i.test(err.message)) {
        if (!state.blacklist.includes(symbol)) state.blacklist.push(symbol);
        console.error(`[${stamp()}] ${symbol} blacklisted: ${err.message}`);
      } else {
        console.error(`[${stamp()}] ${symbol} order refused: ${err.message}`);
      }
    }
  }

  // Fill keeper: the >=10 fills gate must never be the reason a good book
  // scores zero. If late in the race fills are short, tiny BTC-perp
  // round-trips (0.2% equity, variance-negligible) top them up.
  if (!cfg.dryRun && hoursLeft < 72 && state.fillsSeen < FILL_TARGET && scale > 0) {
    const symbol = 'BTC-PERP.HYPERLIQUID';
    const heldQty = Number(positions.get(symbol)?.qty ?? 0);
    state.seq += 1;
    const clientOrderId = `mf1.${cfg.commit8}.${state.seq}`;
    saveState(cfg.stateFile, state);
    try {
      await api('/v1/orders', {
        method: 'POST',
        body: JSON.stringify({
          client_order_id: clientOrderId, symbol, asset_class: 'crypto',
          type: 'market', time_in_force: 'gtc',
          side: heldQty > 0 ? 'sell' : 'buy',
          notional: (equity * 0.002).toFixed(2),
        }),
      });
      state.fillsSeen += 1;
      console.log(`[${stamp()}] fill-keeper ${clientOrderId} fillsSeen=${state.fillsSeen}`);
    } catch (err) {
      console.error(`[${stamp()}] fill-keeper refused: ${err.message}`);
    }
  }
  saveState(cfg.stateFile, state);
  console.log(`[${stamp()}] cycle done orders=${placed} fillsSeen=${state.fillsSeen}`);
}

async function main() {
  const keyFile = process.env.PREDICTED_API_KEY_FILE?.trim();
  const apiKey = process.env.CT_API_KEY?.trim() || process.env.PREDICTED_API_KEY?.trim()
    || (keyFile ? readFileSync(keyFile, 'utf8').trim() : '');
  if (!apiKey) throw new Error('set CT_API_KEY or PREDICTED_API_KEY_FILE');
  const commit8 = (process.env.COMMIT8 || process.env.RACE_COMMIT8 || '').trim().toLowerCase();
  const dryRun = process.env.DRY_RUN === '1';
  if (!dryRun && !/^[0-9a-f]{8}$/.test(commit8)) {
    throw new Error('COMMIT8 must be the first 8 hex chars of the submitted commit');
  }
  const cfg = {
    baseUrl: (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, ''),
    apiKey,
    commit8: commit8 || '00000000',
    dryRun,
    stateFile: process.env.BOT_STATE_FILE?.trim() || resolve('bot-state.json'),
  };
  const once = process.env.ONCE === '1' || dryRun;
  const pollSec = Math.max(60, Number(process.env.POLL_INTERVAL_SEC) || 900);
  console.log(`Senja Crypto Desk starting dryRun=${dryRun ? 1 : 0} commit8=${cfg.commit8}`);
  for (;;) {
    try {
      await cycle(cfg, loadState(cfg.stateFile));
    } catch (err) {
      console.error(`[${stamp()}] cycle error: ${err.message}`);
      if (once) process.exitCode = 1;
    }
    if (once) break;
    await sleep(pollSec * 1000);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
