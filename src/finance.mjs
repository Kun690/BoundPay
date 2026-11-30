import assert from 'node:assert/strict';
import { formatUnits, parseUnits } from 'viem';
import { products } from './chain/case.mjs';
import { verifySignedDelivery } from './chain/shop.mjs';
import { assess } from './chain/invoices.mjs';

export const usdc = (value) => formatUnits(BigInt(value), 6);

function snapshot(state) {
  const paid = state.tasks.filter((task) => task.paid);
  assert.deepEqual(
    state.tasks.map((t) => t.product).sort(),
    [...products].sort(),
    'Missing or duplicate product',
  );
  assert.equal(new Set(state.tasks.map((t) => t.nonce)).size, state.tasks.length, 'Repeated task nonce');
  assert.equal(new Set(paid.map((t) => t.payment.transaction)).size, paid.length, 'Repeated fee transaction');
  const total = paid.reduce((sum, t) => {
    assert.match(t.fee, /^[1-9]\d*$/);
    assert.match(t.payment.transaction, /^0x[0-9a-f]{64}$/i);
    return sum + BigInt(t.fee);
  }, 0n);
  assert.equal(String(total), state.spent, 'Settled fees do not reconcile to wallet spend');
  return paid;
}

async function verifiedPayments(manifest, state, deliveries) {
  assert.equal(manifest.chainId, state.network);
  assert.equal(manifest.wallet.toLowerCase(), state.wallet.toLowerCase());
  const paid = snapshot(state);
  const ctx = {
    chainId: state.network,
    wallet: state.wallet,
    merchant: state.merchant,
    subject: state.subject,
    nonces: products.map((product) => state.tasks.find((t) => t.product === product).nonce),
  };
  const payments = new Map();
  for (const delivery of deliveries.filter(Boolean)) {
    const product = delivery.data.report;
    const task = paid.find((t) => t.product === product);
    assert.ok(task, 'No settled task for delivered report');
    assert.equal(delivery.data.chainId, state.network);
    assert.equal(delivery.data.tokenContract.toLowerCase(), state.token.toLowerCase());
    assert.equal(delivery.payment.transaction, task.payment.transaction, 'Settlement hash mismatch');
    assert.equal(delivery.payment.blockHash, task.payment.blockHash);
    assert.equal(delivery.payment.block, task.payment.block);
    await verifySignedDelivery(ctx, products.indexOf(product), delivery);
    assert.ok(Number.isSafeInteger(delivery.attempts) && delivery.attempts > 0);
    assert.equal(typeof delivery.payment.recovered, 'boolean');
    const tx = task.payment.transaction;
    if (payments.has(tx)) {
      assert.equal(payments.get(tx).contentHash, delivery.task.content, 'Recovered content changed');
      continue;
    }
    payments.set(tx, {
      product,
      transaction: tx,
      nonce: task.nonce,
      feeMicroUSDC: task.fee,
      contentHash: delivery.task.content,
      block: task.payment.block,
      blockHash: task.payment.blockHash,
      attempts: delivery.attempts,
      recovered: delivery.payment.recovered,
      merchantSignature: delivery.attestation,
      deliveryStatus: 'verified',
    });
  }
  return paid.map((task) => payments.get(task.payment.transaction) ?? {
    product: task.product, nonce: task.nonce, feeMicroUSDC: task.fee,
    ...task.payment, deliveryStatus: 'awaiting_delivery',
  });
}

async function invoiceCase(run, model) {
  const state = run.state;
  const payments = await verifiedPayments(run.manifest, state, run.evidence.deliveries);
  const seen = new Set();
  const actions = [];
  for (const [event, item] of [
    ['review', run.humanReview],
    ['invoice', run.result],
    ['restart', run.afterRestart],
    ['duplicate', run.duplicate],
    ['additional', run.extra],
  ]) {
    if (!item) continue;
    assert.equal(item.subject, state.subject);
    assert.ok(item.reference && item.status && Array.isArray(item.receipts), 'Missing invoice result');
    let firstUse = 0n;
    for (const ref of item.receipts) {
      const p = payments.find((p) => p.transaction === ref.payment);
      assert.ok(
        p && p.product === ref.product && (p.deliveryStatus === 'awaiting_delivery' || p.contentHash === ref.contentHash),
        'Invoice evidence mismatch',
      );
      if (!seen.has(p.transaction)) firstUse += BigInt(p.feeMicroUSDC);
      seen.add(p.transaction);
    }
    const row = {
      event,
      reference: item.reference,
      status: item.status,
      logIndex: item.logIndex ?? null,
      reason: item.reason ?? null,
      payments: item.receipts.map((r) => r.payment),
      firstUseMicroUSDC: String(firstUse),
    };
    if (item.invoice) {
      const terms = item.invoice;
      assert.equal(terms.reference, item.reference);
      assert.equal(terms.transaction.toLowerCase(), state.subject.toLowerCase());
      assert.equal(terms.chainId, state.network);
      assert.equal(terms.token.toLowerCase(), state.token.toLowerCase());
      row.expectedUSDC = usdc(terms.amountMicroUSDC);
      row.expectedSource = 'invoice';
    } else if (item.reference === run.invoice.reference) {
      row.expectedUSDC = run.invoice.amountUSDC;
      row.expectedSource = 'invoice';
    }
    const missing = payments.some(p => row.payments.includes(p.transaction) && p.deliveryStatus === 'awaiting_delivery');
    if (missing) {
      row.reportedStatus = row.status;
      row.status = 'awaiting_delivery';
      actions.push(row);
      continue;
    }
    if (item.status === 'matched') {
      const data = run.evidence.deliveries
        .filter((d) => row.payments.includes(d.payment.transaction))
        .map((d) => d.data);
      const line = data.flatMap((d) => d.transfers ?? []).find((l) => l.logIndex === item.logIndex);
      const single = data.find((d) => d.transferCount === 1 && d.logIndex === item.logIndex);
      assert.ok(line || single, 'Matched invoice without delivered transfer line');
      row.receivedUSDC = line ? usdc(line.amountMicroUSDC) : single.transferredUSDC;
      assert.equal(
        String(parseUnits(row.receivedUSDC, 6)),
        item.amountMicroUSDC,
        'Allocated amount differs from signed transfer',
      );
      row.expectedSource ??= 'allocation_snapshot';
      row.expectedUSDC ??= usdc(item.amountMicroUSDC);
      if (item.invoice) {
        const judgment = assess(item.invoice, data.at(-1));
        assert.ok(judgment.status === 'candidate' && judgment.logIndex === item.logIndex, 'Invoice parties or line mismatch');
      }
      assert.equal(String(parseUnits(row.expectedUSDC, 6)), item.amountMicroUSDC, 'Invoice amount mismatch');
    }
    if (item.differenceMicroUSDC != null) {
      row.differenceMicroUSDC = item.differenceMicroUSDC;
      const summary = run.evidence.deliveries.find((d) => d.data.report === 'transfer_summary');
      if (item.invoice && summary) {
        const assessed = assess(item.invoice, summary.data);
        assert.equal(assessed.status, item.status, 'Invoice outcome mismatch');
        assert.equal(assessed.differenceMicroUSDC, item.differenceMicroUSDC, 'Invoice difference mismatch');
        row.receivedUSDC = usdc(BigInt(item.invoice.amountMicroUSDC) + BigInt(item.differenceMicroUSDC));
      } else if (summary?.data.transferredUSDC != null && summary.data.transferCount === 1) {
        row.receivedUSDC = summary.data.transferredUSDC;
        const derived = parseUnits(row.receivedUSDC, 6) - BigInt(row.differenceMicroUSDC);
        if (row.expectedUSDC != null) assert.equal(parseUnits(row.expectedUSDC, 6), derived, 'Invoice difference mismatch');
        else {
          row.expectedUSDC = usdc(derived);
          row.expectedSource = 'difference_snapshot';
        }
      }
    }
    actions.push(row);
  }
  assert.ok(payments.every(p => seen.has(p.transaction) || p.deliveryStatus === 'awaiting_delivery'), 'Unreferenced invoice evidence payment');
  return {
    kind: 'invoice',
    label: run.invoice.reference,
    network: state.network,
    principal: state.principal,
    agent: state.agent,
    intent: state.intent,
    merchant: state.merchant,
    wallet: state.wallet,
    subject: state.subject,
    model,
    payments,
    actions,
    spentMicroUSDC: state.spent,
  };
}

async function policyCase(run) {
  const { initial, unlocked, final, summary, detailed, retrieved } = run;
  for (const stage of [initial, unlocked]) {
    assert.equal(stage.wallet, final.wallet);
    assert.equal(stage.intent, final.intent);
    assert.equal(stage.network, final.network);
    assert.equal(stage.subject, final.subject);
    snapshot(stage);
  }
  const payments = await verifiedPayments(run.manifest, final, [summary, detailed, retrieved]);
  const base = {
    kind: 'policy', label: '链上授权与恢复', model: run.model.name, network: final.network,
    wallet: final.wallet, principal: final.principal, agent: final.agent, intent: final.intent,
    merchant: final.merchant, subject: final.subject, payments, spentMicroUSDC: final.spent,
  };
  if (!summary || !detailed || !retrieved) return base;
  const triage = payments.find((p) => p.product === 'transfer_summary');
  assert.equal(initial.spent, '0');
  const unlockedPaid = unlocked.tasks.filter((t) => t.paid);
  assert.equal(unlockedPaid.length, 1);
  assert.equal(unlockedPaid[0].payment.transaction, triage.transaction);
  assert.equal(unlockedPaid[0].nonce, triage.nonce);
  assert.equal(summary.data.report, 'transfer_summary');
  assert.equal(detailed.data.report, 'transfer_audit');
  assert.equal(summary.payment.transaction, triage.transaction);
  assert.equal(unlockedPaid[0].fee, triage.feeMicroUSDC);
  assert.equal(unlocked.spent, triage.feeMicroUSDC);
  assert.equal(retrieved.payment.transaction, triage.transaction, 'Retrieval used another transaction');
  assert.equal(retrieved.data.report, 'transfer_summary');
  assert.equal(retrieved.payment.recovered, true);
  assert.equal(final.revoked, true);
  assert.ok(triage.attempts >= 2 && triage.recovered, 'Missing lost-response recovery evidence');
  return {
    ...base,
    recovery: {
      attempts: triage.attempts,
      original: triage.transaction,
      retrieved: retrieved.payment.transaction,
      initialAvailable: initial.available,
      afterSummaryAvailable: unlocked.available,
      afterSummarySpent: unlocked.spent,
      retryExtraMicroUSDC: String(
        BigInt(unlocked.spent) - BigInt(initial.spent) - BigInt(triage.feeMicroUSDC),
      ),
      revoked: final.revoked,
      decisions: run.history
        .filter((e) => e.state === 'purchase_error')
        .map((e) => ({ order: e.id, detail: e.detail })),
      lifecycle: final.lifecycle,
    },
  };
}

async function settlementCase(state, manifest, deliveries) {
  return {
    kind: 'settlement', label: '任务钱包交付与验收', network: state.network,
    wallet: state.wallet, principal: state.principal, agent: state.agent, merchant: state.merchant,
    subject: state.subject, intent: state.intent, spentMicroUSDC: state.spent,
    payments: await verifiedPayments(manifest, state, deliveries),
    lifecycle: state.lifecycle,
  };
}

async function workflowCase({ main }) {
  const { manifest, blocked, recovery, accepted, complete } = main;
  const state = complete.state;
  for (const stage of [blocked.state, recovery.state, accepted.state]) {
    assert.equal(stage.wallet, state.wallet);
    assert.equal(stage.intent, state.intent);
    assert.equal(stage.network, state.network);
    snapshot(stage);
  }
  const record = await settlementCase(state, manifest, [recovery.delivery, complete.detail]);
  const triage = record.payments.find(p => p.product === 'transfer_summary');
  assert.equal(blocked.dispute.state, 'awaiting_delivery');
  assert.equal(blocked.dispute.nonce, triage.nonce);
  assert.equal(blocked.dispute.payment.transaction, triage.transaction);
  assert.equal(blocked.state.spent, triage.feeMicroUSDC);
  assert.equal(recovery.state.spent, blocked.state.spent);
  assert.equal(recovery.merchantBalance, blocked.merchantBalance);
  assert.equal(recovery.state.tokenBalance, blocked.state.tokenBalance);
  assert.equal(blocked.state.available, '0');
  const event = state.lifecycle.find(e => e.event === 'SummaryAccepted');
  assert.equal(event?.transaction, accepted.transaction);
  assert.deepEqual(event.fields, { task: triage.nonce, payment: triage.transaction, content: triage.contentHash });
  return {
    ...record, model: main.model.name,
    dispute: {
      transaction: triage.transaction, attempts: blocked.dropped, opened: recovery.opened, closed: recovery.closed,
      additionalFeeMicroUSDC: String(BigInt(recovery.state.spent) - BigInt(blocked.state.spent)),
      availableBefore: blocked.state.available, availableAfter: accepted.state.available,
      acceptance: accepted.transaction, gasUsed: accepted.gasUsed, effectiveGasPrice: accepted.effectiveGasPrice,
    },
  };
}

export async function financeReport(invoices, policy, { workflows = [], caseAudits = [] } = {}) {
  assert.ok(Array.isArray(invoices.runs) && invoices.runs.length, 'Expected invoice demo run.json');
  const cases = await Promise.all(invoices.runs.map((run) => invoiceCase(run, invoices.model.name)));
  cases.push(await policyCase(policy));
  for (const workflow of workflows) cases.push(await workflowCase(workflow));
  for (const state of caseAudits) {
    const fulfillment = state.fulfillment ?? [];
    const record = await settlementCase(state, { chainId: state.network, wallet: state.wallet }, fulfillment.map(row => row.delivery));
    record.deliveryChecks = fulfillment.filter(row => !row.delivery).map(row => ({
      product: row.product,
      nonce: row.nonce,
      attempts: row.attempts,
      state: record.payments.some(p => p.nonce === row.nonce)
        ? 'awaiting_delivery' : row.state === 'awaiting_delivery' ? 'checking' : row.state,
    }));
    cases.push(record);
  }
  assert.equal(
    new Set(cases.map((c) => c.network + '/' + c.wallet.toLowerCase())).size,
    cases.length,
    'Repeated case wallet',
  );
  return {
    invoiceEnvironment: invoices.environment,
    policyEnvironment: policy.network,
    cases,
    settlementCount: cases.reduce((n, c) => n + c.payments.length, 0),
    spentMicroUSDC: String(cases.reduce((n, c) => n + BigInt(c.spentMicroUSDC), 0n)),
  };
}
