// Reconstruct a lost HTTP reply using public records and read-only Base Sepolia RPC.
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { readJson, writeJson, modes } from './config.mjs';
import { nonce, now } from './signatures.mjs';
import { Ledger } from './ledger.mjs';
import { reconcile } from './reconcile.mjs';
import { rpcClient } from './payment.mjs';

const record = readJson('evidence/base-sepolia.json');
const grant = record.audit.mandates[0].issued;
const paid = record.audit.charges[0];
const c = { ...grant.message, ...modes.sepolia, mode: 'sepolia' };
mkdirSync('.boundpay', { recursive: true });
const dir = mkdtempSync(join('.boundpay', 'recovery-'));
mkdirSync(join(dir, 'payer'));
const ledger = new Ledger(dir);
const evidence = { method: 'Replay of two pending rows in a separate SQLite database. One uses a recorded payment; the control nonce was never signed. No new transaction.', observations: [] };
const rpc = rpcClient();
try {
  const last = await rpc.getBlock({blockTag:'finalized'});
  const localStart = now();
  evidence.finalizedHeadAgeSecondsAtStart = localStart - Number(last.timestamp);
  const intent = ledger.db.prepare("INSERT INTO charges(request,id,amount,nonce,state,intent,validBefore) VALUES(?,?,?,?,'unresolved',?,?)");
  const m = grant.message;
  ledger.db.prepare('INSERT INTO mandates(id,envelope) VALUES(?,?)').run(m.id, JSON.stringify(grant));
  intent.run(paid.request, m.id, paid.amount, paid.nonce, paid.intent, null);
  const control = nonce();
  const controlNonce = nonce();
  // The unsigned control models a signature that expired before the observed finalized head.
  const controlDeadline = Math.min(m.expires, Number(last.timestamp) - 60);
  intent.run(control, m.id, paid.amount, controlNonce, JSON.stringify({control:true}), controlDeadline);
  for (const [label, request, hash, expected] of [
    ['paid / missing receipt', paid.request, undefined, 'held'],
    ['paid / matching receipt', paid.request, paid.receipt, 'confirmed'],
    ['expired unused control', control, undefined, 'released']
  ]) {
    const before = performance.now();
    const result = await reconcile(c, ledger, request, hash);
    assert.equal(result.state, expected);
    evidence.observations.push({ label, observedAt: new Date().toISOString(), lookupMs: Math.round(performance.now()-before), ...result });
  }
  assert.equal(ledger.db.prepare("SELECT SUM(amount) AS spent FROM charges WHERE state <> 'released'").get().spent,paid.amount);
  evidence.note = 'Lookup times are RPC wall time on an old payment. Head age is one sample of finality lag. Neither quantity is end-to-end recovery time for a newly lost reply.';
  writeJson(join(dir,'recovery.json'), evidence);
  console.log(join(dir,'recovery.json'));
} finally { ledger.close(); }
