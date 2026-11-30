import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { HTTPFacilitatorClient, encodePaymentRequiredHeader, decodePaymentSignatureHeader, encodePaymentResponseHeader } from '@x402/core/http';
import { catalog } from './config.mjs';
import { authentic, now } from './signatures.mjs';
import { offer } from './payment.mjs';
import { listen, reply, requireThat, Refusal } from './transport.mjs';

export async function merchant(c, dir) {
  const live = c.mode === 'sepolia';
  const facilitator = live ? new HTTPFacilitatorClient({ url: 'https://x402.org/facilitator', timeoutMs: 40000 }) : null;
  const ledger = live ? null : new DatabaseSync(join(dir, 'merchant', 'simulated.sqlite'));
  ledger?.exec('CREATE TABLE IF NOT EXISTS used(nonce TEXT PRIMARY KEY, expires INTEGER)');
  const server = await listen(c.origin, async (req, res) => {
    const tool = Object.keys(catalog).find(key => catalog[key].path === req.url);
    requireThat(req.method === 'GET' && tool, 'unknown_route', 404);
    const challenge = offer(c, tool);
    const ask = challenge.accepts[0];
    const header = req.headers['payment-signature'];
    if (!header) return reply(res, 402, challenge, { 'payment-required': encodePaymentRequiredHeader(challenge) });
    let payload;
    try { payload = decodePaymentSignatureHeader(header); } catch { throw new Refusal('malformed_payment', 402); }
    const auth = payload.payload?.authorization;
    requireThat(payload.x402Version === 2 && isDeepStrictEqual(payload.accepted, ask) && auth &&
      auth.value === ask.amount && auth.to.toLowerCase() === c.merchant.toLowerCase() &&
      Number(auth.validAfter) < now() && Number(auth.validBefore) > now() &&
      await authentic(auth.from, c, 'TransferWithAuthorization', { message: auth, signature: payload.payload.signature }),
      'invalid_payment', 402);
    let receipt;
    if (live) {
      const verified = await facilitator.verify(payload, ask);
      requireThat(verified.isValid, verified.invalidReason || 'verification_failed', 402);
      receipt = await facilitator.settle(payload, ask);
      requireThat(receipt.success, receipt.errorReason || 'settlement_failed', 402);
    } else {
      ledger.prepare('DELETE FROM used WHERE expires <= ?').run(now());
      const added = ledger.prepare('INSERT OR IGNORE INTO used VALUES(?,?)').run(auth.nonce, Number(auth.validBefore));
      requireThat(added.changes === 1, 'authorization_already_used', 402);
      receipt = { success: true, payer: auth.from, network: ask.network, transaction: 'simulated-' + auth.nonce.slice(2) };
    }
    reply(res, 200, catalog[tool].data, { 'payment-response': encodePaymentResponseHeader(receipt) });
  });
  server.on('close', () => ledger?.close());
  return server;
}
