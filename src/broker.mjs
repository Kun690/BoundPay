import { account, catalog, modes } from './config.mjs';
import { authentic, now } from './signatures.mjs';
import { Ledger } from './ledger.mjs';
import { getQuote, buy, chainEvidence } from './payment.mjs';
import { body, listen, reply, requireThat, Refusal } from './transport.mjs';

const digest = s => typeof s === 'string' && /^0x[0-9a-f]{64}$/i.test(s) ? s : null;
export async function broker(c, dir) {
  const payer = account(dir, 'payer');
  requireThat(payer.address === c.payer && modes[c.mode]?.chainId === c.chainId &&
    modes[c.mode].asset === c.asset && modes[c.mode].name === c.name, 'configuration_mismatch');
  const ledger = new Ledger(dir);
  const server = await listen(c.broker, async (req, res) => {
    requireThat(req.method === 'POST', 'unknown_route', 404);
    const envelope = await body(req);
    const m = envelope?.message || {};
    try {
      requireThat(digest(m.id), 'invalid_mandate_id', 400);
      if (req.url === '/mandates') {
        requireThat(await authentic(c.principal, c, 'Mandate', envelope), 'invalid_principal_signature');
        requireThat(['principal','payer','agent','merchant','asset','origin'].every(f => m[f] === c[f]), 'wrong_binding');
        requireThat([m.perTx,m.budget,m.expires].every(n => Number.isSafeInteger(n) && n > 0) &&
          typeof m.tools === 'string' && m.tools.split(',').every(k => Object.hasOwn(catalog, k)), 'invalid_terms');
        ledger.enroll(envelope);
        return reply(res, 201, { id: m.id });
      }
      if (req.url === '/revoke') {
        requireThat(await authentic(c.principal, c, 'Revoke', envelope), 'invalid_principal_signature');
        ledger.revoke(envelope);
        return reply(res, 200, { id: m.id, revoked: true });
      }
      requireThat(req.url === '/call', 'unknown_route', 404);
      const mandate = ledger.read(m.id);
      requireThat(digest(m.requestId) && await authentic(mandate.agent, c, 'Call', envelope), 'invalid_agent_signature');
      requireThat(!mandate.revoked, 'revoked');
      requireThat(mandate.expires > now(), 'expired');
      requireThat(Object.hasOwn(catalog, m.tool) && mandate.tools.split(',').includes(m.tool), 'tool_outside_scope');
      const quote = await getQuote(c, m.tool);
      // Re-check mutable state inside the same transaction that consumes budget.
      const reservation = ledger.reserve(envelope, Number(quote.accepted.amount), quote.accepted.maxTimeoutSeconds);
      let tx = null;
      try {
        const result = await buy(c, payer, quote, reservation);
        tx = result.receipt.transaction;
        const evidence = c.mode === 'sepolia'
          ? await chainEvidence(c, tx, reservation.authorizationNonce, quote.accepted.amount) : null;
        const state = evidence ? 'confirmed' : 'simulated';
        ledger.finish(m.id, m.requestId, state, tx);
        return reply(res, 200, { id: m.id, requestId: m.requestId, state, ...result, evidence });
      } catch (err) {
        // An authorization may already have reached settlement. Never refund on timeout.
        ledger.finish(m.id, m.requestId, 'unresolved', tx);
        console.error('Reserved payment unresolved:', err.shortMessage || err.message);
        return reply(res, 502, { error: 'settlement_unresolved', requestId: m.requestId, transaction: tx });
      }
    } catch (err) {
      ledger.log('refused', digest(m.id), digest(m.requestId), err instanceof Refusal ? err.message : 'upstream_error');
      throw err;
    }
  });
  server.on('close', () => ledger.close());
  return server;
}
