import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { localLab, deployCase } from '../src/chain/network.mjs';
import { audit, mined, openCase, products, tokenAbi } from '../src/chain/case.mjs';
import { buyReport, serveCase, serveCases, verifyDelivery, restoreDelivery } from '../src/chain/shop.mjs';
import { DeliveryArchive } from '../src/chain/deliveries.mjs';
import { assess, InvoiceLedger, invoiceTerms, reconcileInvoice } from '../src/chain/invoices.mjs';

test('invoice checking, durable fulfillment and merchant routing', async (t) => {
  const probe = createServer().listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const origin = 'http://127.0.0.1:' + probe.address().port;
  probe.close();
  await once(probe, 'close');
  const lab = await localLab(origin, {}, { batchAmounts: [12500000n, 7000000n, 7000000n] });
  const { c, agent, merchant } = lab;
  await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
  const dir = mkdtempSync(join(tmpdir(), 'boundpay-invoices-'));
  const file = join(dir, 'ledger.sqlite'),
    archive = join(dir, 'merchant.sqlite');
  const ledger = new InvoiceLedger(file),
    second = new InvoiceLedger(file);
  const invoice = {
    reference: 'AR-101',
    chainId: c.chainId,
    transaction: c.subject,
    token: c.token,
    payer: lab.owner.address,
    payee: agent.address,
    amountUSDC: '12.5',
    allowDetailed: true,
  };
  // Tool selection is deterministic here. The separate demo runs the installed Qwen model.
  const jobs = {
    async decide(ctx, id, prompt, model, scope) { return { tool: scope[0] }; },
    async purchase(ctx, signer, id, prompt, model, scope) {
      return { state: 'delivered', ...(await buyReport(ctx, products.indexOf(scope[0]), signer)) };
    },
  };
  const check = (input, book = ledger, ctx = c) => reconcileInvoice(ctx, jobs, book, agent, input);
  let server = await serveCase(c, lab.wallet(merchant), merchant, { archivePath: archive });
  async function stop() {
    if (!server) return;
    server.close();
    await once(server, 'close');
    server = undefined;
  }
  try {
    await t.test('a concurrent archive commit wins when another worker sees the payment first', async () => {
      const first = new DeliveryArchive(join(dir, 'race.sqlite'));
      const other = new DeliveryArchive(join(dir, 'race.sqlite'));
      try {
        const authoritative = { report: 'saved before settlement' };
        const received = await first.prepare('same-task', async () => {
          await other.prepare('same-task', () => authoritative);
          throw Error('payment already observed');
        });
        assert.deepEqual(received, authoritative);
      } finally {
        first.close();
        other.close();
      }
    });
    await t.test('invalid precision and wrong transaction are rejected before purchase', async () => {
      for (const amountUSDC of ['0', '0.0000001', '1e2', '0.1oops', 12.5]) {
        assert.throws(() => invoiceTerms(c, { ...invoice, amountUSDC }), /invalid_invoice_amount/);
      }
      await assert.rejects(check({ ...invoice, transaction: '0x' + '0'.repeat(64) }), /outside_case/);
      assert.equal((await audit(c)).spent, '0');
    });
    await t.test('summary-only buyer stops on ambiguous batch without spending the audit fee', async () => {
      const result = await check({ ...invoice, reference: 'AR-CAPPED', allowDetailed: false });
      assert.equal(result.status, 'manual_review');
      assert.equal(result.receipts.length, 1);
      assert.equal((await audit(c)).spent, '1000');
    });
    await t.test('the signed policy can deny an escalation authorized by the invoice', async () => {
      await mined(c.rpc, await lab.policy('review', [2000n]));
      const r = await check(invoice);
      assert.equal(r.status, 'policy_declined');
      assert.equal(r.reason, 'onchain_policy_declined:owner_review_limit');
      await mined(c.rpc, await lab.policy('review', [6000n]));
    });
    await t.test('unfinalized source produces no credit and the same invoice resumes', async () => {
      const rpc = {
        ...c.rpc,
        getBlock: (args) =>
          args.blockTag === 'finalized' ? Promise.resolve({ number: 0n }) : c.rpc.getBlock(args),
      };
      assert.equal((await check(invoice, ledger, { ...c, rpc })).status, 'awaiting_finality');
      assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM credits').get().n, 0);
    });
    await t.test(
      'two ledger connections race for the same transfer and one receives the credit',
      async () => {
        const outcomes = await Promise.all([
          check(invoice),
          check({ ...invoice, reference: 'SECOND' }, second),
        ]);
        assert.deepEqual(outcomes.map((r) => r.status).sort(), ['already_allocated', 'matched']);
        assert.equal(ledger.db.prepare('SELECT count(*) AS n FROM credits').get().n, 1);
        assert.equal((await audit(c)).spent, '6000');
        await assert.rejects(check({ ...invoice, amountUSDC: '7' }), /already_bound/);
      },
    );
    await t.test('identical payment lines and a missing amount go to review', async () => {
      assert.equal(
        (await check({ ...invoice, reference: 'TWO', amountUSDC: '7' })).status,
        'ambiguous_payment',
      );
      assert.equal(
        (await check({ ...invoice, reference: 'NONE', amountUSDC: '3' })).status,
        'no_matching_line',
      );
      assert.equal(
        (await check({ ...invoice, reference: 'WRONG', payer: merchant.address })).status,
        'wrong_parties',
      );
      const one = {
        routes: [{ from: invoice.payer, to: invoice.payee, count: 1, totalMicroUSDC: '13000000' }],
      };
      assert.equal(assess(invoiceTerms(c, invoice), one).status, 'overpaid');
      assert.equal(assess(invoiceTerms(c, { ...invoice, amountUSDC: '20' }), one).status, 'underpaid');
    });
    await t.test(
      'a visible incoming transfer cannot settle an invoice when the payee sends the proceeds back',
      () => {
        const terms = invoiceTerms(c, invoice);
        const incoming = {
          from: terms.payer,
          to: terms.payee,
          count: 1,
          totalMicroUSDC: terms.amountMicroUSDC,
        };
        const outgoing = { ...incoming, from: terms.payee, to: terms.payer };
        const returned = assess(terms, { routes: [incoming, outgoing] });
        assert.equal(returned.status, 'no_net_receipt');
        assert.equal(returned.netMicroUSDC, '0');
        const partial = assess(terms, { routes: [incoming, { ...outgoing, totalMicroUSDC: '1' }] });
        assert.equal(partial.status, 'mixed_cashflow_review');
      },
    );
    await t.test('auditing a 401-block history stays within the public provider page limit', async () => {
      await lab.provider.request({ method: 'hardhat_mine', params: ['0x1a0'] });
      const pages = [];
      const rpc = {
        ...c.rpc,
        getLogs: async (query) => {
          assert.ok(query.toBlock - query.fromBlock < 200n);
          pages.push(query.fromBlock);
          return c.rpc.getLogs(query);
        },
      };
      const history = await audit({ ...c, rpc });
      assert.equal(history.spent, '6000');
      assert.ok(pages.length >= 3);
    });
    await t.test('a changed source block prevents allocation', async () => {
      const rpc = {
        ...c.rpc,
        getBlock: async (args) => {
          const b = await c.rpc.getBlock(args);
          return args.blockNumber ? { ...b, hash: '0x' + '0'.repeat(64) } : b;
        },
      };
      const r = await check({ ...invoice, reference: 'CHAIN-CHANGE' }, ledger, { ...c, rpc });
      assert.equal(r.status, 'source_block_changed');
    });
    await t.test(
      'merchant restart replays signed bytes while the source receipt RPC is unavailable',
      async () => {
        const saved = await buyReport(c, 1, agent);
        await stop();
        const rpc = {
          ...c.rpc,
          getTransactionReceipt: (args) => {
            if (args.hash === c.subject) throw Error('source receipt temporarily unavailable');
            return c.rpc.getTransactionReceipt(args);
          },
        };
        server = await serveCase({ ...c, rpc }, lab.wallet(merchant), merchant, { archivePath: archive });
        const replay = await buyReport(c, 1, agent);
        assert.deepEqual(replay.data, saved.data);
        assert.equal(replay.attestation, saved.attestation);
        assert.equal(replay.payment.transaction, saved.payment.transaction);
        await assert.rejects(
          verifyDelivery(c, 1, { ...saved, payment: { ...saved.payment, block: '1' } }),
          /settlement_block_mismatch/,
        );
        await stop();
        server = await serveCase(c, lab.wallet(merchant), merchant, {
          archivePath: join(dir, 'empty.sqlite'),
        });
      await assert.rejects(buyReport(c, 1, agent), /paid_delivery_needs_archive_restore/);
      const recovery = new DeliveryArchive(join(dir, 'empty.sqlite'));
      try {
        await assert.rejects(restoreDelivery(c, { ...saved, data: { ...saved.data, transferCount: 9 } }, recovery), /wrong_delivery/);
        assert.equal((await restoreDelivery(c, saved, recovery)).transaction, saved.payment.transaction);
      } finally { recovery.close(); }
      assert.equal((await buyReport(c, 1, agent)).attestation, saved.attestation);
      await stop();
      },
    );
    await t.test('an operator can export verified invoice receipts with the shop offline', async () => {
      const packet = await ledger.evidence(c, invoice.reference);
      assert.equal(packet.deliveries.length, 2);
      assert.equal(packet.deliveries[1].data.transfers.length, 3);
      assert.equal(ledger.list(c.owner).length >= 5, true);
    });
    await t.test('one merchant routes two cases with independent nonces and budgets', async () => {
      const make = async () => {
        const m = await deployCase(lab, lab.owner, lab.terms, [1000n, 5000n], origin);
        await mined(
          c.rpc,
          await lab.wallet(lab.owner).writeContract({
            address: c.token,
            abi: tokenAbi,
            functionName: 'transfer',
            args: [m.wallet, 1000n],
          }),
        );
        return openCase(c.rpc, m);
      };
      const one = await make(),
        two = await make();
      assert.notEqual(one.nonces[0], two.nonces[0]);
      server = await serveCases([one, two], lab.wallet(merchant), merchant, { archivePath: archive });
      const payments = await Promise.all([buyReport(one, 0, agent), buyReport(two, 0, agent)]);
      assert.notEqual(payments[0].payment.transaction, payments[1].payment.transaction);
      assert.equal((await audit(one)).spent, '1000');
      assert.equal((await audit(two)).spent, '1000');
    });
  } finally {
    await stop();
    ledger.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
