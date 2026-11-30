// Reconcile and export finalized Base Sepolia payments without signing keys.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { formatUnits } from 'viem';
import { audit, json, openCase } from '../src/chain/case.mjs';
import { InvoiceLedger, reconcileInvoice } from '../src/chain/invoices.mjs';
import { sepolia } from '../src/chain/network.mjs';
import { financeReport } from '../src/finance.mjs';

const { values } = parseArgs({ options: { out: { type: 'string' } } });
const load = (name) => JSON.parse(readFileSync(new URL('../evidence/v2/base-sepolia/' + name, import.meta.url)));
const { main, revocation } = load('acceptance-run.json');
const { experiments, exceptions } = load('invoice-budget.json');
const { rpc } = sepolia();
assert.equal(await rpc.getChainId(), 84532);
const finalized = await rpc.getBlock({ blockTag: 'finalized' });

async function snapshot(c, paymentBlock, blockHash) {
  const height = BigInt(paymentBlock);
  assert.ok(height <= finalized.number);
  const observed = await audit(c, height);
  assert.equal(observed.blockHash, blockHash);
  return observed;
}

const candidates = [
  { ...experiments.high, deliveries: [experiments.high.summary, experiments.high.detail], expected: 'matched' },
  { ...exceptions.conflict, deliveries: [exceptions.conflict.delivery], expected: 'source_evidence_mismatch' },
  { ...exceptions.ambiguous, deliveries: [exceptions.ambiguous.delivery], expected: 'ambiguous_payment' },
];
const ledger = new InvoiceLedger(':memory:');
const runs = [];
try {
  for (const { manifest, invoice, deliveries, expected } of candidates) {
    const c = await openCase(rpc, manifest);
    for (const delivery of deliveries) {
      ledger.db.prepare('INSERT INTO evidence VALUES (?,?,?)')
        .run(c.intent, delivery.data.report, json({ ...delivery, state: 'delivered' }));
    }
    const jobs = {
      decide: async (_c, _id, _prompt, _model, scope) => {
        assert.deepEqual(scope, ['transfer_audit']);
        return { tool: scope[0] };
      },
      purchase() { throw Error('Reconciliation must reuse the recorded delivery'); },
    };
    const result = await reconcileInvoice(c, jobs, ledger, undefined, invoice);
    assert.equal(result.status, expected);
    const last = deliveries.at(-1).payment;
    const state = await snapshot(c, last.block, last.blockHash);
    const run = { manifest, invoice, result, state, evidence: await ledger.evidence(c, invoice.reference) };
    if (expected === 'matched') {
      assert.equal(result.logIndex, experiments.high.review.decision.verifiedFinding.logIndex);
      run.duplicate = await reconcileInvoice(c, jobs, ledger, undefined, { ...invoice, reference: invoice.reference + '-COPY' });
      assert.equal(run.duplicate.status, 'already_allocated');
      run.extra = await reconcileInvoice(c, jobs, ledger, undefined, {
        ...invoice, reference: invoice.reference + '-SHORT',
        amountUSDC: formatUnits(BigInt(result.amountMicroUSDC) + 10000n, 6),
      });
      assert.equal(run.extra.status, 'underpaid');
      assert.equal(run.extra.differenceMicroUSDC, '-10000');
    } else if (expected === 'ambiguous_payment') {
      assert.equal(result.candidateCount, 2);
    }
    runs.push(run);
  }
} finally {
  ledger.close();
}

const [mainCase, revokedCase] = await Promise.all([
  openCase(rpc, main.manifest), openCase(rpc, revocation.manifest),
]);
const [blocked, recovered, revoked] = await Promise.all([
  snapshot(mainCase, main.blocked.state.block, main.blocked.state.blockHash),
  snapshot(mainCase, main.recovery.state.block, main.recovery.state.blockHash),
  snapshot(revokedCase, revocation.after.block, revocation.after.blockHash),
]);
assert.equal(revoked.revoked, true);
assert.equal(revoked.spent, '0');
assert.equal(blocked.tokenBalance, recovered.tokenBalance);
assert.equal(blocked.spent, '1000');
assert.equal(recovered.spent, blocked.spent);
const before = { ...blocked, fulfillment: [main.blocked.dispute] };
const after = { ...recovered, fulfillment: [{ ...main.blocked.dispute, delivery: main.recovery.delivery }] };
const invoices = { environment: 'Base Sepolia finalized receipts', model: { name: 'Recorded-delivery replay' }, runs };
const policy = { manifest: revocation.manifest, initial: revoked, unlocked: revoked, final: revoked, model: main.model, network: 84532 };
const versions = [['before-recovery', before], ['after-recovery', after]];
const result = {};
for (const [name, state] of versions) {
  const report = await financeReport(invoices, policy, { caseAudits: [state] });
  assert.equal(report.settlementCount, 5);
  assert.equal(report.spentMicroUSDC, '9000');
  const delivery = report.cases.at(-1).payments[0];
  assert.equal(delivery.transaction, main.recovery.delivery.payment.transaction);
  const pending = report.cases.flatMap(c => c.payments).filter(p => p.deliveryStatus === 'awaiting_delivery');
  assert.equal(pending.length, name === 'before-recovery' ? 1 : 0);
  const [matched, duplicate, shortage] = report.cases[0].actions;
  assert.equal(matched.expectedSource, 'invoice');
  assert.equal(matched.receivedUSDC, matched.expectedUSDC);
  assert.equal(duplicate.firstUseMicroUSDC, '0');
  assert.equal(shortage.differenceMicroUSDC, '-10000');
  result[name] = {
    settlementCount: report.settlementCount, spentMicroUSDC: report.spentMicroUSDC,
    pending: pending.length, originalPayment: delivery.transaction,
    matched: matched.status, duplicate: duplicate.status, realShortfall: shortage.differenceMicroUSDC,
  };
}

if (values.out) {
  const temp = mkdtempSync(join(tmpdir(), 'boundpay-public-finance-'));
  const write = (name, value) => {
    const file = join(temp, name + '.json');
    writeFileSync(file, json(value) + '\n');
    return file;
  };
  try {
    const invoiceFile = write('finalized-invoices', invoices);
    const policyFile = write('finalized-policy', policy);
    const exporter = fileURLToPath(new URL('./export-receipts.mjs', import.meta.url));
    for (const [name, state] of versions) {
      execFileSync(process.execPath, [exporter, '--invoices', invoiceFile, '--policy', policyFile,
        '--case', write(name, state), '--out', resolve(values.out, name)]);
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
}
console.log(JSON.stringify(result, null, 2));
