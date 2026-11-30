// Run from the repository root with the original handoff commit available.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { audit, products, report, transferLines } from '../src/chain/case.mjs';
import { DeliveryArchive } from '../src/chain/deliveries.mjs';
import * as current from '../src/chain/invoices.mjs';
import { localLab } from '../src/chain/network.mjs';
import { buyReport, serveCase } from '../src/chain/shop.mjs';

const revision = '603dd7b';
let baselineFiles;
try {
  baselineFiles = execFileSync('git', ['archive', revision, 'src', 'contracts/compiled.json'], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
} catch {
  console.error(`The historical comparison requires Git and handoff commit ${revision}. See evidence/v2/local/invoice-controls.json for the recorded results.`);
  process.exit(1);
}
mkdirSync('.boundpay', { recursive: true });
const dir = mkdtempSync('.boundpay/invoice-comparison-');
async function compare(baseline, scenario) {
  const port = createServer().listen(0, '127.0.0.1');
  await once(port, 'listening');
  const origin = 'http://127.0.0.1:' + port.address().port;
  port.close();
  await once(port, 'close');
  const batch = scenario === 'two_equal_lines';
  const incorrect = scenario === 'incorrect_signed_amount';
  const lab = await localLab(origin, {}, batch ? { batchAmounts: [12500000n, 7000000n, 7000000n] } : {});
  const { c, agent, merchant } = lab;
  const archivePath = join(dir, scenario + '.sqlite');
  if (incorrect) {
    const draft = await report(c, 0);
    draft.transferredUSDC = '10';
    draft.routes[0].totalMicroUSDC = '10000000';
    const archive = new DeliveryArchive(archivePath);
    try { await archive.prepare(c.nonces[0], () => draft); } finally { archive.close(); }
  }
  const server = await serveCase(c, lab.wallet(merchant), merchant, { archivePath });
  try {
    const summary = await buyReport(c, 0, agent);
    await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
    const expectedUSDC = batch ? '7' : incorrect ? '12.50' : '15';
    const input = { reference: 'AR-COMPARE', chainId: c.chainId, transaction: c.subject, token: c.token,
      payer: lab.owner.address, payee: agent.address, amountUSDC: expectedUSDC, allowDetailed: true };
    const jobs = {
      async purchase(ctx, signer, id, prompt, model, scope) {
        return { state: 'delivered', ...await buyReport(ctx, products.indexOf(scope[0]), signer) };
      },
    };
    const outcome = {};
    const snapshot = await lab.provider.request({ method: 'evm_snapshot' });
    for (const [name, code] of [['thirdStage', current], ['handoff', baseline]]) {
      const ledger = new code.InvoiceLedger(':memory:');
      try {
        const result = await code.reconcileInvoice(c, jobs, ledger, agent, input);
        const evidence = await ledger.evidence(c, input.reference);
        assert.equal(evidence.deliveries[0].attestation, summary.attestation);
        assert.equal(result.receipts[0].payment, summary.payment.transaction);
        assert.equal(result.receipts[0].contentHash, summary.task.content);
        outcome[name] = { status: result.status, differenceMicroUSDC: result.differenceMicroUSDC,
          candidateCount: result.candidateCount, spentMicroUSDC: (await audit(c)).spent,
          products: result.receipts.map(r => r.product) };
      } finally { ledger.close(); }
      if (name === 'thirdStage')
        assert.equal(await lab.provider.request({ method: 'evm_revert', params: [snapshot] }), true);
    }
    assert.equal(outcome.thirdStage.spentMicroUSDC, '1000');
    assert.equal(outcome.handoff.spentMicroUSDC, batch ? '6000' : '1000');
    assert.equal(outcome.handoff.status, batch ? 'ambiguous_payment' : 'underpaid');
    const expectedStatus = incorrect ? 'source_evidence_mismatch' : outcome.handoff.status;
    assert.equal(outcome.thirdStage.status, expectedStatus);
    if (scenario === 'genuine_short_payment')
      assert.equal(outcome.thirdStage.differenceMicroUSDC, outcome.handoff.differenceMicroUSDC);
    if (batch) assert.equal(outcome.thirdStage.candidateCount, 2);
    else assert.equal(outcome.handoff.differenceMicroUSDC, '-2500000');
    const source = await c.rpc.getTransactionReceipt({ hash: c.subject });
    return { scenario, invoiceUSDC: input.amountUSDC, subject: c.subject, wallet: c.wallet, merchant: c.merchant,
      sourceLines: transferLines(c, source), reported: summary.data, signedSummary: summary.task,
      summarySignature: summary.attestation, ...outcome };
  } finally { server.close(); await once(server, 'close'); }
}
try {
  execFileSync('tar', ['-xf', '-', '-C', dir], { input: baselineFiles });
  const baseline = await import(pathToFileURL(resolve(dir, 'src/chain/invoices.mjs')).href);
  const results = [];
  for (const scenario of ['incorrect_signed_amount', 'two_equal_lines', 'genuine_short_payment'])
    results.push(await compare(baseline, scenario));
  console.log(JSON.stringify({ baseline: revision, chainId: 31337,
    method: 'Same EVM snapshot, task wallet, signed summary and invoice. Deterministic purchase of requested product.',
    results }, null, 2));
} finally { rmSync(dir, { recursive: true, force: true }); }
