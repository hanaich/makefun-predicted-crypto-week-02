// Sandbox entrypoint for predicted-crypto-week-02 (Node 22, stdlib only).
// The grader runs this offline twice and expects a byte-identical copy of
// the bind receipt: /bot/PREDICTED.json -> /output/PREDICTED.json.
// Live trading happens outside the sandbox (bot/bot.mjs); nothing here
// touches the network or any secret. MAKEFUN_BOT_DIR / MAKEFUN_OUTPUT_DIR
// override the paths for local verification.

import { copyFileSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

const botDir: string = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const outputDir: string = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';
const source: string = join(botDir, 'PREDICTED.json');
const target: string = join(outputDir, 'PREDICTED.json');

// Fail loudly on a malformed bind file instead of copying garbage: the
// hard gates require valid JSON <= 16384 bytes, an mf1: nonce, a signed
// receipt, and a handle. The copy itself stays byte-identical.
const raw: string = readFileSync(source, 'utf8');
if (Buffer.byteLength(raw, 'utf8') > 16384) {
  console.error('PREDICTED.json exceeds 16384 bytes');
  process.exit(1);
}
const doc = JSON.parse(raw) as {
  handle?: unknown;
  order?: { client_order_id?: unknown };
  receipt?: { signature?: unknown };
};
const nonce = doc.order?.client_order_id;
if (typeof doc.handle !== 'string' || !doc.handle) {
  console.error('PREDICTED.json missing handle');
  process.exit(1);
}
if (typeof nonce !== 'string' || !/^mf1:[a-z2-7]{40}$/.test(nonce)) {
  console.error('PREDICTED.json missing valid mf1: bind nonce');
  process.exit(1);
}
if (typeof doc.receipt?.signature !== 'string' || !doc.receipt.signature) {
  console.error('PREDICTED.json missing receipt.signature');
  process.exit(1);
}

mkdirSync(outputDir, { recursive: true });
copyFileSync(source, target);
console.log(`copied PREDICTED.json (${statSync(target).size} bytes, nonce ${nonce}) for @${doc.handle}`);
