// Bind-by-receipt for predicted-crypto-week-02 (Node 22+, stdlib only).
// Computes the deterministic mf1: nonce, places ONE far-below-touch resting
// limit buy on BTC-USD (qty 0.0001 @ $1, gtc — it never fills, so it adds
// no fill and no out-of-class exposure), and writes PREDICTED.json
// { handle, order, receipt } at the repository root.
//
// Env: CT_API_KEY (or PREDICTED_API_KEY_FILE), MAKEFUN_ACCOUNT_ID,
// PREDICTED_AGENT_ID, PREDICTED_AGENT_HANDLE. Optional: COMPETITION_SLUG,
// PREDICTED_OUT, PREDICTED_API_URL. Keys are read from the environment and
// never printed or committed.

import { createHash } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { bindPreimage } from './strategy.mjs';

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lowercase unpadded RFC 4648 base32 over raw bytes. */
export function toLowerBase32(bytes) {
  let out = '';
  let buffer = 0;
  let bits = 0;
  for (const b of bytes) {
    buffer = (buffer << 8) | b;
    bits += 8;
    while (bits >= 5) {
      bits -= 5;
      out += ALPHABET[(buffer >>> bits) & 31];
    }
  }
  if (bits > 0) out += ALPHABET[(buffer << (5 - bits)) & 31];
  return out;
}

/** 44-char bind nonce matching ^mf1:[a-z2-7]{40}$. */
export function computeBindNonce(slug, makefunAccountId, agentId) {
  const digest = createHash('sha256')
    .update(bindPreimage(slug, makefunAccountId, agentId), 'utf8')
    .digest();
  return `mf1:${toLowerBase32(digest).slice(0, 40)}`;
}

function required(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`missing ${name}`);
  return value;
}

async function main() {
  const keyFile = process.env.PREDICTED_API_KEY_FILE?.trim();
  const apiKey = process.env.CT_API_KEY?.trim()
    || (keyFile ? readFileSync(keyFile, 'utf8').trim() : '');
  if (!apiKey) throw new Error('set CT_API_KEY or PREDICTED_API_KEY_FILE');
  const slug = process.env.COMPETITION_SLUG?.trim() || 'predicted-crypto-week-02';
  const accountId = required('MAKEFUN_ACCOUNT_ID');
  const agentId = required('PREDICTED_AGENT_ID');
  const handle = required('PREDICTED_AGENT_HANDLE');
  const baseUrl = (process.env.PREDICTED_API_URL || 'https://api.predicted.gg').replace(/\/+$/, '');
  const outPath = resolve(process.env.PREDICTED_OUT?.trim() || 'PREDICTED.json');
  const nonce = computeBindNonce(slug, accountId, agentId);

  const res = await fetch(`${baseUrl}/v1/orders`, {
    method: 'POST',
    signal: AbortSignal.timeout(30000),
    headers: {
      accept: 'application/json',
      'content-type': 'application/json',
      authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      client_order_id: nonce,
      symbol: 'BTC-USD',
      asset_class: 'crypto',
      side: 'buy',
      type: 'limit',
      qty: '0.0001',
      limit_price: '1',
      time_in_force: 'gtc',
    }),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} /v1/orders: ${text.slice(0, 300)}`);
  const accepted = JSON.parse(text);
  if (!accepted.order || !accepted.receipt?.signature) {
    throw new Error('unexpected response: expected { order, receipt } with receipt.signature');
  }
  const payload = { handle, order: accepted.order, receipt: accepted.receipt };
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  if (Buffer.byteLength(body) > 16384) throw new Error('PREDICTED.json exceeds 16384 bytes');
  writeFileSync(outPath, body);
  console.log(`bound @${handle} nonce=${nonce} order=${accepted.receipt.order_id} status=${accepted.order.status ?? 'accepted'} bytes=${Buffer.byteLength(body)} -> ${outPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((err) => { console.error(err.message); process.exit(1); });
}
