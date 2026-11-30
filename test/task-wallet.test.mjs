import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { toFunctionSelector } from 'viem';
const contractError = (name) => new RegExp(name + '|' + toFunctionSelector(name + '()'), 'i');
import { createServer } from 'node:net';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JobBook } from '../src/chain/jobs.mjs';
import { localLab } from '../src/chain/network.mjs';
import { authorization, buyReport, serveCase, verifyDelivery } from '../src/chain/shop.mjs';
import { audit, findPayment, mined, read, tokenAbi, walletAbi } from '../src/chain/case.mjs';

test('task wallet, paid API and settlement recovery', async (t) => {
  const probe = createServer();
  probe.listen(0, '127.0.0.1');
  await once(probe, 'listening');
  const origin = 'http://127.0.0.1:' + probe.address().port;
  probe.close();
  await once(probe, 'close');
  const lab = await localLab(origin);
  const { c, agent, merchant, rpc, wallet } = lab;
  const a = await authorization(c, 0, agent);
  const settle = (args) =>
    rpc.simulateContract({
      address: c.token,
      abi: tokenAbi,
      functionName: 'transferWithAuthorization',
      args,
      account: merchant,
    });
  const args = [
    c.wallet,
    c.merchant,
    1000n,
    0n,
    BigInt(a.authorization.validBefore),
    a.authorization.nonce,
    a.signature,
  ];
  await t.test('on-chain intent and signer binding', async () => {
    await settle(args);
    for (const [index, val] of [
      [1, agent.address],
      [2, 1001n],
      [5, c.nonces[1]],
    ]) {
      const changed = [...args];
      changed[index] = val;
      await assert.rejects(settle(changed), /wallet declined/);
    }
    const wrong = await authorization(c, 0, merchant);
    await assert.rejects(settle([...args.slice(0, 6), wrong.signature]), /wallet declined/);
    await assert.rejects(
      rpc.simulateContract({
        address: c.wallet,
        abi: walletAbi(),
        functionName: 'review',
        args: [6000n],
        account: merchant,
      }),
      contractError('Unauthorized'),
    );
    await assert.rejects(
      rpc.simulateContract({
        address: c.wallet,
        abi: walletAbi(),
        functionName: 'withdraw',
        args: [1n],
        account: merchant,
      }),
      contractError('Unauthorized'),
    );
  });
  let lost = true;
  let server = await serveCase(c, wallet(merchant), merchant, {
    afterSettlement() {
      if (lost) {
        lost = false;
        return true;
      }
      return false;
    },
  });
  const stop = async () => {
    server.close();
    await once(server, 'close');
  };
  try {
    await t.test('unearned stage and unauthenticated delivery are declined', async () => {
      await assert.rejects(buyReport(c, 1, agent), /onchain_policy_declined:stage_budget/);
      await assert.rejects(buyReport(c, 0, merchant), /invalid_delivery_proof/);
    });
    let tx;
    await t.test('reply lost after settlement; recovery survives full HTTP server restart', async () => {
      await assert.rejects(buyReport(c, 0, agent, { attempts: 1 }));
      tx = (await findPayment(c, 0)).transaction;
      await stop();
      server = await serveCase(c, wallet(merchant), merchant);
      const r = await buyReport(c, 0, agent);
      assert.equal(r.payment.transaction, tx);
      assert.equal(r.payment.recovered, true);
      assert.equal(r.data.transferredUSDC, '12.5');
      assert.equal((await audit(c)).available, '5000');
    });
    await t.test('an auditor can verify a saved receipt and detect changed report content', async () => {
      const saved = await buyReport(c, 0, agent);
      assert.equal((await verifyDelivery(c, 0, saved)).transaction, tx);
      const changed = { ...saved, data: { ...saved.data, transferredUSDC: '25' } };
      await assert.rejects(verifyDelivery(c, 0, changed), /wrong_delivery/);
      const historical = await audit(c, BigInt(saved.payment.block));
      assert.equal(historical.spent, '1000');
      assert.equal(historical.tasks[1].paid, false);
    });
    await t.test('order identity survives buyer restart and cannot switch task or prompt', async (t) => {
      const temp = mkdtempSync(join(tmpdir(), 'boundpay-orders-'));
      const file = join(temp, 'orders.sqlite');
      const original = globalThis.fetch;
      let selections = 0;
      t.mock.method(globalThis, 'fetch', (url, options) => {
        if (!String(url).endsWith('/api/chat')) return original(url, options);
        const { tools } = JSON.parse(options.body);
        const message = { role: 'assistant', content: 'Transfer summary.' };
        if (tools) {
          selections++;
          message.tool_calls = [{ function: { name: 'transfer_summary', arguments: {} } }];
        }
        return Promise.resolve(Response.json({ done: true, done_reason: 'stop', model: 'test-model', message }));
      });
      let book = new JobBook(file);
      try {
        const order = [c, agent, 'order-7', 'Buy the transfer summary.', 'test-model'];
        assert.equal((await book.purchase(...order)).payment.transaction, tx);
        book.db.close();
        book = new JobBook(file);
        assert.equal((await book.purchase(...order)).payment.transaction, tx);
        await assert.rejects(book.purchase(c, agent, 'order-7', 'Buy the audit.'), /order_id_bound/);
        await assert.rejects(book.purchase(c, agent, 'other', 'Buy a report on 0x' + '1'.repeat(64)), /transaction_outside_case/);
        assert.equal(selections, 1);
        assert.equal(book.history(c).filter(e => e.state === 'retrieved').length, 2);
      } finally {
        book.db.close();
        rmSync(temp, { recursive: true, force: true });
      }
    });
    await t.test('a truncated HTTP body retries with the original task nonce', async () => {
      await stop();
      let truncate = true;
      server = await serveCase(c, wallet(merchant), merchant, {
        afterSettlement() {
          if (truncate) {
            truncate = false;
            return 'partial';
          }
          return false;
        },
      });
      const delivery = await buyReport(c, 0, agent);
      assert.equal(delivery.attempts, 2);
      assert.equal(delivery.payment.transaction, tx);
    });
    await t.test('a transient quote outage recovers the existing paid task', async (t) => {
      const fetchOriginal = globalThis.fetch;
      let unavailable = true;
      t.mock.method(globalThis, 'fetch', (url, options) => {
        if (unavailable && !options.headers['payment-signature']) {
          unavailable = false;
          return Promise.resolve(new Response(null, { status: 503 }));
        }
        return fetchOriginal(url, options);
      });
      const delivered = await buyReport(c, 0, agent);
      assert.equal(delivered.attempts, 2);
      assert.equal(delivered.payment.transaction, tx);
    });
    await t.test('live owner budget revision checked on already signed payment', async () => {
      const b = await authorization(c, 1, agent);
      const auditArgs = [
        c.wallet,
        c.merchant,
        5000n,
        0n,
        BigInt(b.authorization.validBefore),
        b.authorization.nonce,
        b.signature,
      ];
      await settle(auditArgs);
      await mined(rpc, await lab.policy('review', [2000n]));
      await assert.rejects(settle(auditArgs), /wallet declined/);
      await assert.rejects(buyReport(c, 1, agent), /onchain_policy_declined:owner_review_limit/);
      await assert.rejects(
        rpc.simulateContract({
          address: c.wallet,
          abi: walletAbi(),
          functionName: 'review',
          args: [6001n],
          account: lab.owner,
        }),
        contractError('InvalidTerms'),
      );
      await mined(rpc, await lab.policy('review', [6000n]));
    });
    await t.test('expiry is enforced by the token at execution time', async () => {
      const signed = await authorization(c, 1, agent);
      await lab.provider.request({method:'evm_setNextBlockTimestamp',params:[Number(signed.authorization.validBefore)+1]});
      await lab.provider.request({method:'evm_mine',params:[]});
      await assert.rejects(
        settle([
          c.wallet,
          c.merchant,
          5000n,
          0n,
          BigInt(signed.authorization.validBefore),
          signed.authorization.nonce,
          signed.signature,
        ]),
        /invalid authorization/,
      );
      assert.equal(await read(rpc, c.wallet, 'paid', [1]), false);
    });
    await t.test('three concurrent retries settle the same deliverable once', async () => {
      const all = await Promise.all([1, 2, 3].map(() => buyReport(c, 1, agent)));
      assert.equal(new Set(all.map((r) => r.payment.transaction)).size, 1);
      const balance = await rpc.readContract({
        address: c.token,
        abi: tokenAbi,
        functionName: 'balanceOf',
        args: [merchant.address],
      });
      assert.equal(balance, 6000n);
    });
    await t.test('revoked case retains access to paid task receipts', async () => {
      await mined(rpc, await lab.policy('revoke'));
      assert.equal((await buyReport(c, 0, agent)).payment.transaction, tx);
      assert.equal((await audit(c)).available, '0');
    });
  } finally {
    await stop();
  }
  await t.test('unfunded allowance is visible and produces a recoverable funding error', async () => {
    const other = await localLab(origin);
    await mined(other.rpc, await other.policy('withdraw', [10000n]));
    const state = await audit(other.c);
    assert.equal(state.available, '1000');
    assert.equal(state.tokenBalance, '0');
    assert.equal(state.spendableNow, '0');
    const shop = await serveCase(other.c, other.wallet(other.merchant), other.merchant);
    try {
      await assert.rejects(buyReport(other.c, 0, other.agent), /case_token_balance_too_low/);
      assert.equal(await read(other.rpc, other.c.wallet, 'paid', [0]), false);
    } finally {
      shop.close();
      await once(shop, 'close');
    }
  });
  await t.test('a summary-only case rejects an audit even with sufficient funds', async () => {
    const other = await localLab(origin, {allowedProducts:1, initial:6000n});
    const grant = await authorization(other.c, 1, other.agent);
    const a = grant.authorization;
    await assert.rejects(other.rpc.simulateContract({
      address:other.c.token, abi:tokenAbi, functionName:'transferWithAuthorization',
      args:[a.from,a.to,BigInt(a.value),0n,BigInt(a.validBefore),a.nonce,grant.signature],
      account:other.merchant
    }), /wallet declined/);
    assert.equal((await audit(other.c)).available,'6000');
  });
  await t.test('revocation blocks an outstanding signature before settlement', async () => {
    const other = await localLab(origin);
    const signed = await authorization(other.c, 0, other.agent);
    await mined(other.rpc, await other.policy('revoke'));
    await assert.rejects(
      other.rpc.simulateContract({
        address: other.c.token,
        abi: tokenAbi,
        functionName: 'transferWithAuthorization',
        args: [
          other.c.wallet,
          other.c.merchant,
          1000n,
          0n,
          BigInt(signed.authorization.validBefore),
          signed.authorization.nonce,
          signed.signature,
        ],
        account: other.merchant,
      }),
      /wallet declined/,
    );
    assert.equal(await read(other.rpc, other.c.wallet, 'paid', [0]), false);
  });
});
