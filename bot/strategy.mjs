// Senja Crypto Desk — pure strategy math (no I/O, fully unit-tested).
//
// Scoring is annualized MPPM(gamma=10) over UTC daily splits, which is
// approximately 365 * (mean daily return - 5 * daily variance). Variance is
// therefore the dominant enemy: a steady +0.2%/day beats a coin-flip
// +/-2%/day by a wide margin. Every choice below follows from that:
// small diversified long/short exposure, volatility-scaled sizing, a dead
// zone that prefers flat over noise, funding awareness, and hard drawdown
// brakes. Effective leverage stays far below 1x although the venue allows
// 5x, so liquidation (the -100 floor) is a non-event by construction.

export const PERP_SYMBOLS = [
  'BTC-PERP.HYPERLIQUID',
  'ETH-PERP.HYPERLIQUID',
  'SOL-PERP.HYPERLIQUID',
  'XRP-PERP.HYPERLIQUID',
  'DOGE-PERP.HYPERLIQUID',
];
// Spot sleeves exist only as a funding dodge for strong longs (see below).
export const SPOT_SYMBOLS = ['BTC-USD', 'ETH-USD', 'SOL-USD'];

// Per-symbol target caps as a fraction of equity. Majors carry more because
// their hourly volatility is lower; alts are capped hard.
export const CAPS = {
  'BTC-PERP.HYPERLIQUID': 0.2,
  'ETH-PERP.HYPERLIQUID': 0.18,
  'SOL-PERP.HYPERLIQUID': 0.14,
  'XRP-PERP.HYPERLIQUID': 0.11,
  'DOGE-PERP.HYPERLIQUID': 0.09,
  'BTC-USD': 0.12,
  'ETH-USD': 0.1,
  'SOL-USD': 0.08,
};

// Venue quantity increments. SOL perp rejects finer than 0.01 (learned live
// in a sibling race); the rest are conservative floors. The bot rounds every
// qty order down to these and can learn a coarser increment from a venue
// rejection at runtime.
export const QTY_INCREMENTS = {
  'BTC-PERP.HYPERLIQUID': 0.0001,
  'ETH-PERP.HYPERLIQUID': 0.001,
  'SOL-PERP.HYPERLIQUID': 0.01,
  'XRP-PERP.HYPERLIQUID': 1,
  'DOGE-PERP.HYPERLIQUID': 1,
  'BTC-USD': 0.0001,
  'ETH-USD': 0.001,
  'SOL-USD': 0.01,
};

export const GROSS_CAP_MIXED = 0.62; // long+short book: some variance cancels
export const GROSS_CAP_ONEWAY = 0.46; // one-way book: full directional variance
export const NET_CAP = 0.44;
export const DEAD_ZONE = 0.12;
export const MAX_ORDER_FRAC = 0.2; // venue rule is 25% of equity per order

const clamp = (x, lo, hi) => Math.min(hi, Math.max(lo, x));
export const baseOf = (symbol) => symbol.replace(/-PERP\.HYPERLIQUID$/, '').replace(/-USD$/, '');
export const isPerp = (symbol) => symbol.endsWith('-PERP.HYPERLIQUID');
export const isSpot = (symbol) => /^[A-Z0-9]+-USD$/.test(symbol);

export function ema(values, period) {
  if (!values.length) return 0;
  const k = 2 / (period + 1);
  let out = values[0];
  for (let i = 1; i < values.length; i++) out = values[i] * k + out * (1 - k);
  return out;
}

export function rsi(closes, period = 14) {
  if (closes.length <= period) return 50;
  let gain = 0;
  let loss = 0;
  for (let i = closes.length - period; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gain += d; else loss -= d;
  }
  if (loss === 0) return 100;
  return 100 - 100 / (1 + gain / loss);
}

/** Hourly realised volatility (stdev of log returns over the last `n`). */
export function realisedVol(closes, n = 48) {
  const tail = closes.slice(-(n + 1));
  if (tail.length < 8) return 0.004;
  const rets = [];
  for (let i = 1; i < tail.length; i++) {
    if (tail[i] > 0 && tail[i - 1] > 0) rets.push(Math.log(tail[i] / tail[i - 1]));
  }
  if (rets.length < 6) return 0.004;
  const mean = rets.reduce((a, b) => a + b, 0) / rets.length;
  const variance = rets.reduce((a, b) => a + (b - mean) ** 2, 0) / rets.length;
  return Math.sqrt(variance);
}

const pctChange = (closes, bars) =>
  closes.length > bars && closes[closes.length - 1 - bars] > 0
    ? closes[closes.length - 1] / closes[closes.length - 1 - bars] - 1
    : 0;

/**
 * Raw signal in [-1, 1] from hourly closes.
 * Trend (EMA12/48) dominates, 24h and 72h momentum confirm, a small
 * mean-reversion term fades 6h stretches against the trend, RSI extremes
 * damp chasing, and realised vol scales the whole thing down when the
 * market is jumpy (variance control, the MPPM point).
 */
export function signalFor(closes) {
  if (!Array.isArray(closes) || closes.length < 56) return 0;
  const fast = ema(closes.slice(-72), 12);
  const slow = ema(closes.slice(-120), 48);
  const trend = clamp(((fast - slow) / slow) * 28, -1, 1);
  const mom24 = clamp(pctChange(closes, 24) * 9, -1, 1);
  const mom72 = clamp(pctChange(closes, 72) * 5, -1, 1);
  const stretch6 = pctChange(closes, 6);
  const fade = clamp(-stretch6 * 14, -0.5, 0.5);
  let signal = 0.46 * trend + 0.27 * mom24 + 0.17 * mom72 + 0.1 * fade;
  const r = rsi(closes);
  // Gentle damping only: a steady trend pins RSI at an extreme for days,
  // and crushing the signal for that would sit out the best MPPM days.
  if (r > 75 && signal > 0) signal *= 1 - Math.min(0.3, (r - 75) / 80);
  if (r < 25 && signal < 0) signal *= 1 - Math.min(0.3, (25 - r) / 80);
  const vol = realisedVol(closes);
  const volScale = clamp(0.0038 / Math.max(vol, 0.0012), 0.3, 1.15);
  return clamp(signal * volScale, -1, 1);
}

/**
 * Funding shift: hourly funding is a carry tax on the crowded side.
 * |funding| of 0.01%/h (~0.24%/day) already moves the signal by ~0.18
 * against the paying side; extreme funding can flip a weak signal, which
 * is correct — collecting funding with a small counter-position is one of
 * the lowest-variance returns available in this race.
 */
export function fundingShift(hourlyFunding) {
  if (!Number.isFinite(hourlyFunding)) return 0;
  return clamp(-hourlyFunding * 1400, -0.34, 0.34);
}

/**
 * Target weights (fraction of equity, signed) for every symbol.
 * closesByBase: { BTC: [...hourly closes], ... }
 * fundingBySymbol: { 'BTC-PERP.HYPERLIQUID': hourlyRate, ... } (optional)
 * opts: { scale, cooldownBases:Set<string>, hoursLeft }
 */
export function targetWeights(closesByBase, fundingBySymbol = {}, opts = {}) {
  const scale = opts.scale ?? 1;
  const cooldowns = opts.cooldownBases ?? new Set();
  const raw = new Map();
  const preFunding = new Map();
  for (const symbol of PERP_SYMBOLS) {
    const base = baseOf(symbol);
    const closes = closesByBase[base];
    if (!closes || cooldowns.has(base)) { raw.set(symbol, 0); preFunding.set(symbol, 0); continue; }
    preFunding.set(symbol, signalFor(closes));
    let signal = preFunding.get(symbol) + fundingShift(fundingBySymbol[symbol]);
    signal = clamp(signal, -1, 1);
    if (Math.abs(signal) < DEAD_ZONE) signal = 0;
    // Dead-zone rescale so size grows smoothly from the zone edge.
    const sized = signal === 0 ? 0 : Math.sign(signal) * ((Math.abs(signal) - DEAD_ZONE) / (1 - DEAD_ZONE));
    raw.set(symbol, clamp(sized, -1, 1) * CAPS[symbol]);
  }
  // Spot funding dodge: a strong long whose perp funding is expensive
  // (>0.008%/h paid by longs) moves part of its weight to spot, which has
  // no funding and no liquidation. Total base exposure is unchanged.
  for (const spot of SPOT_SYMBOLS) {
    raw.set(spot, 0);
    const perp = `${baseOf(spot)}-PERP.HYPERLIQUID`;
    const funding = fundingBySymbol[perp];
    const perpWeight = raw.get(perp) ?? 0;
    // Judge the dodge on the pre-funding signal: expensive funding already
    // shrank the perp weight, and spot is exactly where that long belongs.
    const pre = preFunding.get(perp) ?? 0;
    if (pre > 0.32 && Number.isFinite(funding) && funding > 0.00008) {
      if (perpWeight > 0.02) {
        const moved = Math.min(perpWeight * 0.65, CAPS[spot]);
        raw.set(perp, perpWeight - moved);
        raw.set(spot, moved);
      } else {
        // Funding pushed the perp into the dead zone: hold the long in
        // spot instead, sized off the pre-funding signal.
        const sizedPre = (pre - DEAD_ZONE) / (1 - DEAD_ZONE);
        raw.set(spot, Math.min(CAPS[spot], sizedPre * CAPS[perp] * 0.6));
      }
    }
  }
  // Portfolio caps: gross (mixed vs one-way) and net, scaled proportionally.
  let gross = 0;
  let net = 0;
  for (const w of raw.values()) { gross += Math.abs(w); net += w; }
  const oneWay = [...raw.values()].every((w) => w >= 0) || [...raw.values()].every((w) => w <= 0);
  const grossCap = oneWay ? GROSS_CAP_ONEWAY : GROSS_CAP_MIXED;
  let factor = 1;
  if (gross > grossCap) factor = Math.min(factor, grossCap / gross);
  if (Math.abs(net) > NET_CAP) factor = Math.min(factor, NET_CAP / Math.abs(net));
  const out = new Map();
  for (const [symbol, w] of raw) out.set(symbol, w * factor * scale);
  return out;
}

/**
 * Drawdown / clock risk scale in [0, 1].
 * Peak drawdown brakes hard (MPPM punishes the left tail quadratically),
 * intraday loss brakes faster, and the book tapers into the deadline so
 * the final partial split is not a coin flip. Inside the last 35 minutes
 * the target is flat.
 */
export function riskScale({ equity, peakEquity, dayStartEquity, hoursLeft }) {
  if (!(equity > 0)) return 0;
  if (Number.isFinite(hoursLeft) && hoursLeft <= 0.6) return 0;
  let scale = 1;
  if (peakEquity > 0) {
    const dd = equity / peakEquity - 1;
    if (dd <= -0.04) return 0;
    if (dd <= -0.025) scale = Math.min(scale, 0.35);
    else if (dd <= -0.012) scale = Math.min(scale, 0.65);
  }
  if (dayStartEquity > 0) {
    const day = equity / dayStartEquity - 1;
    if (day <= -0.012) return 0;
    if (day <= -0.007) scale = Math.min(scale, 0.5);
  }
  if (Number.isFinite(hoursLeft)) {
    if (hoursLeft <= 6) scale = Math.min(scale, 0.4);
    else if (hoursLeft <= 24) scale = Math.min(scale, 0.65);
  }
  return scale;
}

/** Round a quantity DOWN to the venue increment; returns a decimal string. */
export function floorToIncrement(qty, increment) {
  if (!(qty > 0) || !(increment > 0)) return '0';
  const steps = Math.floor(qty / increment + 1e-9);
  if (steps <= 0) return '0';
  const decimals = Math.max(0, Math.ceil(-Math.log10(increment)));
  return (steps * increment).toFixed(Math.min(decimals, 10));
}

/** Parse a coarser increment out of a venue rejection message, if present. */
export function incrementFromError(message) {
  const m = String(message).match(/increment[^0-9]*([0-9]*\.?[0-9]+)/i);
  if (!m) return null;
  const value = Number(m[1]);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/** Bind nonce: mf1: + first 40 chars of lowercase unpadded base32(sha256(...)). */
export function bindPreimage(slug, makefunAccountId, agentId) {
  return `makefun predicted bind v1\n${slug}\n${makefunAccountId}\n${agentId}`;
}
