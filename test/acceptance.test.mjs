import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { toFunctionSelector } from 'viem';
import { localLab } from '../src/chain/network.mjs';
import { audit, hashText, json, mined, tokenAbi, walletAbi } from '../src/chain/case.mjs';
import { buyReport, offer, recoverReport, serveCase, verifyDelivery } from '../src/chain/shop.mjs';
import { InvoiceLedger, reconcileInvoice } from '../src/chain/invoices.mjs';
import { JobBook } from '../src/chain/jobs.mjs';
import { invoiceBudgetLimits, invoiceReviewTerms, invoiceSummaryAcceptance, summaryAcceptance } from '../src/chain/acceptance.mjs';

async function testOrigin() {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const origin = 'http://127.0.0.1:' + probe.address().port;
  probe.close();
  await once(probe, 'close');
  return origin;
}

const invoiceFor = (lab, overrides = {}) => ({
  reference: 'INV-104', chainId: lab.c.chainId, transaction: lab.c.subject, token: lab.c.token,
  payer: lab.owner.address, payee: lab.agent.address, amountUSDC: '12.50', allowDetailed: true,
  ...overrides,
});

test('a paid dispute survives restart and the owner accepts the recovered summary once', async (t) => {
  const lab = await localLab(await testOrigin(), {}, { version: 2 });
  const { c, agent, merchant, rpc } = lab;
  const dir = mkdtempSync(join(tmpdir(), 'boundpay-acceptance-'));
  const archivePath = join(dir, 'merchant.sqlite');
  const file = join(dir, 'orders.sqlite');
  const simulate = (account, args) => rpc.simulateContract({
    account, address: c.wallet, abi: walletAbi(), functionName: 'acceptSummary', args,
  });
  const fetchOriginal = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', (url, options) => {
    if (!String(url).endsWith('/api/chat')) return fetchOriginal(url, options);
    return Promise.resolve(Response.json({ done: true, message: { role: 'assistant', tool_calls: [
      { function: { name: 'transfer_summary', arguments: {} } },
    ] } }));
  });
  let drops = 0;
  let shop = await serveCase(c, lab.wallet(merchant), merchant, {
    archivePath, afterSettlement() { drops++; return true; },
  });
  let jobs = new JobBook(file);
  try {
    await assert.rejects(recoverReport(c, 0, agent), /no_confirmed_payment/);
    await assert.rejects(recoverReport(c, 0, merchant), /invalid_delivery_proof/);
    await assert.rejects(jobs.purchase(c, agent, 'triage', 'Buy the summary.'));
    assert.equal(drops, 3);
    const [dispute] = await jobs.disputes(c);
    assert.equal(dispute.state, 'awaiting_delivery');
    assert.equal(dispute.attempts, 3);
    const before = await audit(c);
    assert.equal(before.available, '0');
    assert.equal(before.spent, '1000');
    assert.equal(before.tokenBalance, '9000');
    const offline = { ...c, rpc: { ...rpc, getBlockNumber: async () => { throw Error('RPC offline'); } } };
    const pending = await jobs.recover(offline, 1, agent).catch(() => jobs.fulfillments(c));
    assert.equal(pending.find(d => d.product === 'transfer_audit').state, 'checking');
    await assert.rejects(buyReport(c, 1, agent), /summary_acceptance_required/);
    shop.close();
    await once(shop, 'close');
    jobs.db.close();
    jobs = new JobBook(file);
    shop = await serveCase(c, lab.wallet(merchant), merchant, { archivePath });
    const other = new JobBook(file);
    let delivery;
    try {
      const recovered = await Promise.all([jobs.recover(c, 0, agent), other.recover(c, 0, agent)]);
      delivery = recovered[0];
      assert.deepEqual(recovered[0], recovered[1]);
    } finally { other.db.close(); }
    assert.equal(delivery.payment.transaction, dispute.payment.transaction);
    const closed = jobs.fulfillments(c).find(d => d.product === 'transfer_summary');
    assert.equal(closed.state, 'delivered');
    assert.ok(closed.closed >= closed.opened);
    assert.equal((await audit(c)).spent, '1000');
    assert.equal((await audit(c)).tokenBalance, '9000');
    assert.equal((await fetch(offer(c, 0).resource.url + '/receipt')).status, 403);
    await assert.rejects(summaryAcceptance(c, { ...delivery, data: { ...delivery.data, transferCount: 99 } }), /wrong_delivery/);
    await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
    const source = await rpc.getTransactionReceipt({ hash: c.subject });
    const sourceChanged = { ...c, rpc: { ...rpc, async getBlock(options) {
      const block = await rpc.getBlock(options);
      return options.blockNumber === source.blockNumber ? { ...block, hash: hashText('another block') } : block;
    } } };
    await assert.rejects(summaryAcceptance(sourceChanged, delivery), /source_block_mismatch/);
    const notFinal = { ...c, rpc: { ...rpc, getBlock: options => rpc.getBlock(options.blockTag === 'finalized'
      ? { blockNumber: source.blockNumber - 1n } : options) } };
    await assert.rejects(summaryAcceptance(notFinal, delivery), /source_awaiting_finality/);

    const data = { ...delivery.data, transferredUSDC: '15',
      routes: [{ ...delivery.data.routes[0], totalMicroUSDC: '15000000' }] };
    const task = { ...delivery.task, content: hashText(json(data)) };
    const attestation = await merchant.signTypedData({
      domain: { name: 'BoundPay Delivery', version: '1', chainId: c.chainId, verifyingContract: c.wallet },
      primaryType: 'TaskReceipt', message: task,
      types: { TaskReceipt: ['task', 'transaction', 'content'].map(name => ({ name, type: 'bytes32' })) },
    });
    const incorrect = { ...delivery, data, task, attestation };
    assert.equal((await verifyDelivery(c, 0, incorrect)).transaction, delivery.payment.transaction);
    await assert.rejects(summaryAcceptance(c, incorrect), /summary_source_evidence_mismatch/);
    await t.test('a signed exception cannot enter the invoice ledger without matching chain evidence', async () => {
      const ledger = new InvoiceLedger(':memory:');
      try {
        ledger.db.prepare('INSERT INTO evidence VALUES(?,?,?)').run(c.intent, 'transfer_summary',
          json({ ...incorrect, state: 'delivered' }));
        const input = invoiceFor(lab);
        const reconcile = () => reconcileInvoice(c, jobs, ledger, agent, input);
        const result = await reconcile();
        assert.equal(result.status, 'source_evidence_mismatch');
        assert.equal(result.differenceMicroUSDC, undefined);
        assert.equal(result.reportedContentHash, incorrect.task.content);
        assert.equal(result.observedContentHash, delivery.task.content);
        assert.deepEqual(await reconcile(), result);
        assert.equal(ledger.list(c.owner)[0].result.status, 'source_evidence_mismatch');
        assert.equal(ledger.db.prepare('SELECT COUNT(*) AS n FROM credits').get().n, 0);
      } finally { ledger.close(); }
    });


    const invoice = invoiceReviewTerms(c, invoiceFor(lab, { requireSignedDetail: true }));
    const enough = await invoiceSummaryAcceptance(c, delivery, invoice);
    assert.equal(enough.params, undefined);
    assert.equal(enough.decision.reason, 'signed_summary_identifies_payment');
    const short = await invoiceSummaryAcceptance(c, delivery, { ...invoice, amountMicroUSDC: '15000000' });
    assert.equal(short.params, undefined);
    assert.equal(short.decision.reason, 'underpaid');
    await assert.rejects(buyReport(c, 1, agent), /summary_acceptance_required/);
    assert.equal((await audit(c)).available, '0');
    const args = await summaryAcceptance(c, delivery);
    const invalidReceipt = new RegExp(toFunctionSelector('InvalidSummaryReceipt()'), 'i');
    await assert.rejects(simulate(lab.owner, [...args.slice(0, 3), '0x' + '00'.repeat(65)]), invalidReceipt);
    await assert.rejects(simulate(agent, args), new RegExp(toFunctionSelector('Unauthorized()'), 'i'));
    await mined(rpc, await lab.policy('acceptSummary', args));
    assert.equal((await audit(c)).available, '5000');
    await mined(rpc, await lab.policy('acceptSummary', args));
    const detailed = await buyReport(c, 1, agent);
    assert.equal(detailed.data.report, 'transfer_audit');
    const after = await audit(c);
    assert.equal(after.spent, '6000');
    assert.equal(after.lifecycle.filter(e => e.event === 'SummaryAccepted').length, 1);
    assert.equal(await rpc.readContract({ address: c.token, abi: tokenAbi, functionName: 'balanceOf', args: [merchant.address] }), 6000n);
  } finally {
    jobs.db.close();
    shop.close();
    await once(shop, 'close');
    rmSync(dir, { recursive: true, force: true });
  }
});

test('invoice review unlocks only a preauthorized signed detail for a uniquely identified batch line', async () => {
  const lab = await localLab(await testOrigin(), {}, { version: 2, batchAmounts: [12500000n, 7000000n, 7000000n] });
  const { c, agent, merchant, rpc } = lab;
  const shop = await serveCase(c, lab.wallet(merchant), merchant);
  try {
    const delivery = await buyReport(c, 0, agent);
    await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
    const review = (overrides) => invoiceSummaryAcceptance(c, delivery, invoiceReviewTerms(c, invoiceFor(lab, overrides)));
    const unique = await review({});
    assert.equal(unique.params, undefined);
    assert.equal(unique.decision.reason, 'chain_receipt_identifies_payment');
    assert.equal(unique.decision.verifiedFinding.logIndex, 0);

    const repeated = await review({ amountUSDC: '7', requireSignedDetail: true });
    assert.equal(repeated.params, undefined);
    assert.equal(repeated.decision.reason, 'ambiguous_payment');
    assert.equal(repeated.decision.verifiedFinding.candidateCount, 2);
    const unmatched = await review({ amountUSDC: '15', requireSignedDetail: true });
    assert.equal(unmatched.params, undefined);
    assert.equal(unmatched.decision.reason, 'no_matching_line');
    assert.throws(() => invoiceReviewTerms(c, invoiceFor(lab, { allowDetailed: false, requireSignedDetail: true })),
      /invalid_signed_detail_policy/);
    await assert.rejects(buyReport(c, 1, agent), /summary_acceptance_required/);
    const held = await audit(c);
    assert.equal(held.available, '0');
    assert.equal(held.spent, '1000');

    const approved = await review({ requireSignedDetail: true });
    assert.equal(approved.decision.reason, 'signed_detail_required');
    await mined(rpc, await lab.policy('acceptSummary', approved.params));
    assert.equal((await audit(c)).available, '5000');
    await buyReport(c, 1, agent);
    assert.equal((await audit(c)).spent, '6000');
  } finally {
    shop.close();
    await once(shop, 'close');
  }
});


test('invoice-proportional fee budget constrains the owner review and actual token settlement', async () => {
  const terms = { hardLimit: 6000n, initial: 1000n };
  const fees = [1000n, 5000n];
  const budgetFor = (amountMicroUSDC) => invoiceBudgetLimits(terms,
    { maxReportFeeBps: 5, amountMicroUSDC }, fees[0]);
  assert.throws(() => budgetFor('1999999'), /summary_exceeds_invoice_fee_budget/);
  assert.equal(budgetFor('2000000').hardLimit, 1000n);
  assert.equal(budgetFor('11999999').hardLimit, 5999n);
  assert.deepEqual(invoiceBudgetLimits(terms, undefined, fees[0]), {});
  for (const [amountUSDC, micro, expectedLimit] of [['7', '7000000', 3500n], ['12.50', '12500000', 6000n]]) {
    const lab = await localLab(await testOrigin(), budgetFor(micro), {
      version: 2, batchAmounts: [7000000n, 12500000n],
    });
    const { c, agent, merchant, rpc } = lab;
    const shop = await serveCase(c, lab.wallet(merchant), merchant);
    try {
      const input = invoiceFor(lab, { amountUSDC, requireSignedDetail: true, maxReportFeeBps: 5 });
      for (const invalid of [-1, 0.5, 10001, '5'])
        assert.throws(() => invoiceReviewTerms(c, { ...input, maxReportFeeBps: invalid }), /invalid_report_fee_bps/);
      const summary = await buyReport(c, 0, agent);
      await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
      const review = await invoiceSummaryAcceptance(c, summary, invoiceReviewTerms(c, input));
      assert.equal(c.hardLimit, expectedLimit);
      assert.equal(review.decision.feeBudget.remainingAfterSummaryMicroUSDC, String(expectedLimit - fees[0]));
      assert.equal((await audit(c)).available, '0');
      if (amountUSDC === '7') {
        assert.equal(review.params, undefined);
        assert.equal(review.decision.reason, 'detail_exceeds_invoice_fee_budget');
        // Even a separate owner acceptance cannot expand the contract's lifetime limit.
        await mined(rpc, await lab.policy('acceptSummary', await summaryAcceptance(c, summary)));
        assert.equal((await audit(c)).available, '2500');
        await assert.rejects(buyReport(c, 1, agent), /lifetime_limit/);
        assert.equal((await audit(c)).spent, '1000');
      } else {
        assert.equal(review.decision.reason, 'signed_detail_required');
        await mined(rpc, await lab.policy('acceptSummary', review.params));
        assert.equal((await audit(c)).available, '5000');
        await buyReport(c, 1, agent);
        assert.equal((await audit(c)).spent, '6000');
      }
    } finally {
      shop.close();
      await once(shop, 'close');
    }
  }
});
