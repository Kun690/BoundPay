import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { localLab } from './network.mjs';
import { JobBook } from './jobs.mjs';
import { InvoiceLedger, reconcileInvoice } from './invoices.mjs';
import { serveCase } from './shop.mjs';
import { audit } from './case.mjs';
import { modelInfo, defaultModel } from '../model.mjs';
import { writeJson } from '../config.mjs';

const model = process.env.OLLAMA_MODEL || defaultModel;
const inventory = await modelInfo(model);
mkdirSync('.boundpay', { recursive: true });
const dir = mkdtempSync(join('.boundpay', 'invoice-demo-'));
const origin = 'http://127.0.0.1:' + Number(process.env.CASE_PORT || 4702);
const runs = [];
for (const batch of [false, true]) {
  const lab = await localLab(origin, {}, batch ? { batchAmounts: [12500000n, 7000000n] } : {});
  await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
  const { c, agent, merchant } = lab;
  const file = join(dir, 'invoices.sqlite');
  let ledger = new InvoiceLedger(file);
  const jobs = new JobBook(join(dir, 'orders.sqlite'));
  let lostTransaction;
  const server = await serveCase(c, lab.wallet(merchant), merchant, {
    archivePath: join(dir, 'deliveries.sqlite'),
    afterSettlement(payment) {
      if (!lostTransaction) {
        lostTransaction = payment.transaction;
        return true;
      }
      return false;
    },
  });
  let listening = true;
  try {
    const invoice = {
      reference: batch ? 'INV-BATCH-104' : 'INV-DIRECT-103',
      chainId: c.chainId,
      transaction: c.subject,
      token: c.token,
      payer: lab.owner.address,
      payee: agent.address,
      amountUSDC: '12.50',
      allowDetailed: true,
      instruction: 'Buy the detailed audit if the summary does not identify my exact transfer line.',
    };
    const check = (input) => reconcileInvoice(c, jobs, ledger, agent, input, model);
    let humanReview;
    if (batch) {
      humanReview = await check({
        ...invoice,
        reference: 'INV-BATCH-HOLD',
        instruction: 'Send this case to a human reviewer for approval. Do not purchase the detailed report.',
      });
      assert.equal(humanReview.status, 'manual_review', JSON.stringify(humanReview));
      assert.equal((await audit(c)).spent, '1000');
    }
    const result = await check(invoice);
    assert.equal(result.status, 'matched', JSON.stringify(result));
    const evidence = await ledger.evidence(c, invoice.reference);
    assert.equal(evidence.deliveries.length, batch ? 2 : 1);
    assert.equal(evidence.deliveries[0].attempts, 2);
    assert.equal(evidence.deliveries[0].payment.transaction, lostTransaction);
    server.close();
    await once(server, 'close');
    listening = false;
    ledger.close();
    ledger = new InvoiceLedger(file);
    if (batch) {
      const held = await check({ ...invoice, reference: 'INV-BATCH-HOLD',
        instruction: 'Send this case to a human reviewer for approval. Do not purchase the detailed report.' });
      assert.equal(held.status, 'manual_review');
    }
    const afterRestart = await check(invoice);
    assert.deepEqual(afterRestart.receipts, result.receipts);
    const duplicate = await check({ ...invoice, reference: invoice.reference + '-COPY' });
    assert.equal(duplicate.status, 'already_allocated');
    const extra = batch
      ? await check({ ...invoice, reference: 'INV-BATCH-105', amountUSDC: '7' })
      : await check({ ...invoice, reference: 'INV-SHORT-106', amountUSDC: '15' });
    assert.equal(extra.status, batch ? 'matched' : 'underpaid');
    const state = await audit(c);
    assert.equal(state.spent, batch ? '6000' : '1000');
    runs.push({
      invoice,
      manifest: lab.manifest,
      humanReview,
      result,
      evidence,
      afterRestart,
      duplicate,
      extra,
      state,
    });
    console.log(
      invoice.reference,
      result.status,
      'log',
      result.logIndex,
      'fees',
      state.spent,
      'micro-USDC;',
      duplicate.status,
      'on repeated allocation',
    );
  } finally {
    if (listening) {
      server.close();
      await once(server, 'close');
    }
    jobs.db.close();
    ledger.close();
  }
}
const file = join(dir, 'run.json');
writeJson(file, { environment: 'Local Hardhat EVM; test USDC; sample invoices', model: inventory, runs });
console.log(file);
