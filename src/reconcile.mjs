import { chainEvidence, finalizedNonce } from './payment.mjs';
import { requireThat } from './transport.mjs';

export async function reconcile(c, ledger, request, tx, { observe = finalizedNonce, receipt = chainEvidence } = {}) {
  const charge = ledger.db.prepare('SELECT * FROM charges WHERE request=?').get(request);
  requireThat(charge, 'unknown_request');
  ledger.log('reconcile_read', charge.id, request, 'local operator');
  if (!['reserved', 'unresolved'].includes(charge.state)) return { state: charge.state, transaction: charge.receipt };
  requireThat(c.mode === 'sepolia', 'testnet_proof_required');
  const mandate = ledger.read(charge.id);
  requireThat(mandate.payer === c.payer && mandate.asset === c.asset && mandate.merchant === c.merchant, 'wrong_binding');
  const hash = tx;
  if (hash) {
    const proof = await receipt(c, hash, charge.nonce, String(charge.amount));
    requireThat(ledger.finish(charge.id, request, 'confirmed', hash), 'charge_already_resolved', 409);
    return { state: 'confirmed', proof };
  }
  // Before migration the signed expiry was at most the mandate expiry.
  const validBefore = charge.validBefore ?? mandate.expires;
  const proof = await observe(c, charge.nonce);
  if (proof.used || proof.timestamp < validBefore)
    return { state: 'held', reason: proof.used ? 'nonce_consumed_need_receipt' : 'authorization_still_valid', knownTransaction: charge.receipt, validBefore, proof };
  requireThat(ledger.finish(charge.id, request, 'released', null, JSON.stringify({ validBefore, ...proof })), 'charge_already_resolved', 409);
  return { state: 'released', validBefore, proof };
}
