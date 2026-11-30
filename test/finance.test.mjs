import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { financeReport } from '../src/finance.mjs';

const read = (file) =>
  JSON.parse(readFileSync(new URL('../evidence/commercial/' + file, import.meta.url), 'utf8'));
const invoice = read('invoice-demo-run.json');
const policy = read('chain-demo-run.json');

test('finance receipts count settled fees once across retries, invoice reuse and revocation', async () => {
  const report = await financeReport(invoice, policy);
  assert.equal(report.settlementCount, 5);
  assert.equal(report.spentMicroUSDC, '13000');
  const direct = report.cases.find((c) => c.label === 'INV-DIRECT-103');
  const short = direct.actions.find((a) => a.status === 'underpaid');
  assert.equal(short.firstUseMicroUSDC, '0');
  assert.equal(short.expectedUSDC, '15');
  assert.equal(short.receivedUSDC, '12.5');
  assert.equal(short.differenceMicroUSDC, '-2500000');
  assert.equal(short.logIndex, null);
  assert.deepEqual(short.payments, [direct.payments[0].transaction]);
  assert.notEqual(short.payments[0], direct.subject);
  const recovery = report.cases.find((c) => c.kind === 'policy').recovery;
  assert.equal(recovery.attempts, 2);
  assert.equal(recovery.original, recovery.retrieved);
  assert.equal(recovery.retryExtraMicroUSDC, '0');
});

test('finance export rejects an inconsistent budget or replaced retrieval transaction', async () => {
  const bad = structuredClone(policy);
  bad.final.spent = '7000';
  await assert.rejects(financeReport(invoice, bad), /reconcile/);
  bad.final.spent = policy.final.spent;
  bad.retrieved.payment.transaction = bad.detailed.payment.transaction;
  await assert.rejects(financeReport(invoice, bad), /Settlement hash mismatch/);
});

test('finance export checks the merchant signature and rejects unbacked invoice evidence', async () => {
  const bad = structuredClone(invoice);
  bad.runs[0].evidence.deliveries[0].data.transferredUSDC = '15';
  await assert.rejects(financeReport(bad, policy), /wrong_delivery/);
  const unknown = structuredClone(invoice);
  unknown.runs[0].extra.receipts[0].payment = unknown.runs[0].invoice.transaction;
  await assert.rejects(financeReport(unknown, policy), /Invoice evidence mismatch/);
});

test('missing fulfillment remains a paid expense and other wallets still reconcile', async () => {
  const partial = structuredClone(invoice);
  partial.runs[0].evidence.deliveries = [];
  const report = await financeReport(partial, policy);
  assert.equal(report.settlementCount, 5);
  assert.equal(report.spentMicroUSDC, '13000');
  assert.equal(report.cases[0].payments[0].deliveryStatus, 'awaiting_delivery');
  assert.equal(report.cases[0].actions[0].reportedStatus, 'matched');
  assert.equal(report.cases[0].actions[0].status, 'awaiting_delivery');
  assert.equal(report.cases[1].payments[0].deliveryStatus, 'verified');
});

test('new invoices reconcile the declared receivable against the signed transfer', async () => {
  const fresh = structuredClone(invoice);
  const direct = fresh.runs[0];
  direct.extra.invoice = { ...direct.evidence.invoice, reference: direct.extra.reference, amountMicroUSDC: '15000000' };
  const report = await financeReport(fresh, policy);
  assert.equal(report.cases[0].actions.at(-1).expectedSource, 'invoice');
  direct.extra.differenceMicroUSDC = '-1';
  await assert.rejects(financeReport(fresh, policy), /difference mismatch/);
});

test('finance lists a V2 paid dispute and ties its closure to the matching acceptance', async () => {
  const workflow = JSON.parse(readFileSync(new URL('../evidence/v2/local/acceptance-run.json', import.meta.url), 'utf8'));
  const { main } = workflow;
  const open = { ...main.blocked.state, fulfillment: [main.blocked.dispute] };
  const before = (await financeReport(invoice, policy, { caseAudits: [open] })).cases.at(-1);
  assert.equal(before.spentMicroUSDC, '1000');
  assert.equal(before.payments[0].deliveryStatus, 'awaiting_delivery');
  const after = (await financeReport(invoice, policy, { workflows: [workflow] })).cases.at(-1);
  assert.equal(after.dispute.availableBefore, '0');
  assert.equal(after.dispute.availableAfter, '5000');
  assert.equal(after.dispute.additionalFeeMicroUSDC, '0');
  assert.equal(after.payments[0].transaction, before.payments[0].transaction);
  const bad = structuredClone(workflow);
  bad.main.accepted.transaction = bad.main.recovery.delivery.payment.transaction;
  await assert.rejects(financeReport(invoice, policy, { workflows: [bad] }), /Expected values/);
});
