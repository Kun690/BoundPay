import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout } from 'node:timers/promises';
import { parseEther } from 'viem';
import { account, modes, readJson } from '../src/config.mjs';
import { defaultModel, modelInfo } from '../src/model.mjs';
import { sourceTransfer } from '../src/reports.mjs';
import { summaryAcceptance } from '../src/chain/acceptance.mjs';
import { audit, json, mined, openCase, read, tokenAbi, transferLines } from '../src/chain/case.mjs';
import { assess, invoiceTerms } from '../src/chain/invoices.mjs';
import { JobBook } from '../src/chain/jobs.mjs';
import { localLab, sepolia } from '../src/chain/network.mjs';
import { authorization, buyReport, serveCase } from '../src/chain/shop.mjs';

const publicRun = process.argv.includes('--sepolia');
const model = process.env.OLLAMA_MODEL || defaultModel;
const origin = 'http://127.0.0.1:' + Number(process.env.CASE_PORT || 4779);
const root = '.boundpay/sepolia';
mkdirSync('.boundpay', { recursive: true });
const dir = publicRun ? '.boundpay/acceptance-sepolia' : mkdtempSync('.boundpay/acceptance-local-');
mkdirSync(dir, { recursive: true });
const mainDir = join(dir, 'main');
const controlDir = join(dir, 'revocation');
mkdirSync(mainDir, { recursive: true });
mkdirSync(controlDir, { recursive: true });

function save(file, value) {
  const temp = file + '.tmp';
  writeFileSync(temp, json(value) + '\n', { mode: 0o600 });
  renameSync(temp, file);
  return readJson(file);
}
async function step(workspace, label, fn) {
  const file = join(workspace, label + '.json');
  return existsSync(file) ? readJson(file) : save(file, await fn());
}
function cli(workspace, ...args) {
  return JSON.parse(execFileSync(process.execPath, ['src/chain/cli.mjs', ...args], {
    encoding: 'utf8', env: { ...process.env, CASE_DIR: workspace, CASE_ORIGIN: origin },
  }));
}
async function publicLabs() {
  const net = sepolia();
  const addresses = readJson(join(root, 'public.json'));
  assert.equal(await net.rpc.getChainId(), 84532);
  const [eth, funds] = await Promise.all([
    net.rpc.getBalance({ address: addresses.principal }),
    net.rpc.readContract({ address: modes.sepolia.asset, abi: tokenAbi, functionName: 'balanceOf', args: [addresses.payer] }),
  ]);
  const mainFunded = existsSync(join(mainDir, 'deposit.json'));
  const controlFunded = existsSync(join(controlDir, 'deposit.json'));
  const needed = (mainFunded ? 0n : 6000n) + (controlFunded ? 0n : 1000n);
  if (eth === 0n || funds < needed) {
    throw Error('Base Sepolia funding pending. Principal ' + addresses.principal + ': ' +
      eth + ' wei. Payer ' + addresses.payer + ': ' + funds + ' micro-USDC, required ' + needed);
  }
  const inventory = await modelInfo(model);
  const policyFile = join(controlDir, 'summary-only.json');
  save(policyFile, { initial: 1000, hardLimit: 1000, perCall: 1000, afterSummary: 0, allowedProducts: 1 });
  const labs = [];
  for (const [workspace, policy] of [[mainDir], [controlDir, policyFile]]) {
    if (!existsSync(join(workspace, 'manifest.json'))) {
      const subject = process.env.CASE_SUBJECT || sourceTransfer.transaction;
      cli(workspace, 'deploy', subject, ...(policy ? [policy] : []));
    }
    const manifest = readJson(join(workspace, 'manifest.json'));
    assert.equal(manifest.origin, origin);
    assert.equal(manifest.version, 2);
    const funding = await step(workspace, 'funded', () => cli(workspace, 'fund'));
    labs.push({
      ...net, manifest, funding, c: await openCase(net.rpc, manifest),
      owner: account(root, 'principal'), merchant: account(root, 'merchant'), agent: account(root, 'agent'),
    });
  }
  return { labs, inventory };
}
async function withShop(lab, archivePath, fn, afterSettlement) {
  const server = await serveCase(lab.c, lab.wallet(lab.merchant), lab.merchant, { archivePath, afterSettlement });
  try { return await fn(); }
  finally { server.close(); await once(server, 'close'); }
}
const merchantBalance = c => c.rpc.readContract({
  address: c.token, abi: tokenAbi, functionName: 'balanceOf', args: [c.merchant],
});
async function waitFinality(lab, number) {
  if (lab.provider) await lab.provider.request({ method: 'hardhat_mine', params: ['0x50'] });
  const deadline = Date.now() + 60 * 60 * 1000;
  let announced = false;
  for (;;) {
    const final = await lab.rpc.getBlock({ blockTag: 'finalized' });
    if (final.number >= BigInt(number)) return { number: String(final.number), hash: final.hash };
    if (Date.now() >= deadline) throw Error('Finality pending at block ' + number + '. Rerun the same command to resume.');
    if (!announced) {
      console.log('Waiting for finality at block', number);
      announced = true;
    }
    await setTimeout(10000);
  }
}
async function confirmSnapshot(lab, state) {
  const final = await waitFinality(lab, state.block);
  const canonical = await lab.rpc.getBlock({ blockNumber: BigInt(state.block) });
  assert.equal(canonical.hash, state.blockHash, 'The recorded snapshot changed before finality');
  return final;
}
async function primary(lab, inventory, revocationLab) {
  const { c, rpc, agent } = lab;
  const archivePath = join(mainDir, 'merchant.sqlite');
  const jobs = new JobBook(join(mainDir, 'orders.sqlite'));
  try {
    const initial = await step(mainDir, 'initial', async () => ({
      state: await audit(c), merchantBalance: String(await merchantBalance(c)),
    }));
    const blocked = await step(mainDir, 'blocked', async () => {
      let dropped = 0;
      await withShop(lab, archivePath, async () => {
        await assert.rejects(jobs.purchase(c, agent, 'triage', 'Buy the transfer summary for this case.', model));
      }, () => { dropped++; return true; });
      const [dispute] = await jobs.disputes(c);
      const state = await audit(c);
      const balance = String(await merchantBalance(c));
      assert.equal(dropped, 3);
      assert.equal(dispute.state, 'awaiting_delivery');
      assert.equal(state.spent, '1000');
      assert.equal(state.available, '0');
      assert.equal(dispute.payment.transaction, state.tasks[0].payment.transaction);
      assert.equal(BigInt(initial.state.tokenBalance) - BigInt(state.tokenBalance), 1000n);
      assert.equal(BigInt(balance) - BigInt(initial.merchantBalance), 1000n);
      return { state, dispute, merchantBalance: balance, dropped, decision: await jobs.decide(c, 'triage', 'Buy the transfer summary for this case.', model) };
    });
    const recovery = await step(mainDir, 'recovered', async () => {
      const delivery = await withShop(lab, archivePath, () => jobs.recover(c, 0, agent));
      const state = await audit(c);
      const balance = String(await merchantBalance(c));
      const [closed] = jobs.fulfillments(c);
      assert.equal(closed.state, 'delivered');
      assert.equal(delivery.payment.transaction, blocked.dispute.payment.transaction);
      assert.equal(state.spent, blocked.state.spent);
      assert.equal(state.tokenBalance, blocked.state.tokenBalance);
      assert.equal(balance, blocked.merchantBalance);
      return { delivery, state, merchantBalance: balance, opened: closed.opened, closed: closed.closed };
    });
    // The separate control case can settle while the main case awaits finality.
    if (revocationLab) await revokeAuthorization(revocationLab);
    const accepted = await step(mainDir, 'accepted', async () => {
      const paymentFinalizedAt = await waitFinality(lab, recovery.delivery.payment.block);
      const args = await summaryAcceptance(c, recovery.delivery);
      let tx;
      if (publicRun) {
        const deliveryFile = join(mainDir, 'summary.json');
        save(deliveryFile, recovery.delivery);
        tx = cli(mainDir, 'accept-summary', deliveryFile).transaction;
      } else {
        tx = await lab.policy('acceptSummary', args);
      }
      const receipt = await mined(rpc, tx);
      const state = await audit(c, receipt.blockNumber);
      assert.equal(state.available, '5000');
      return { state, transaction: tx, gasUsed: String(receipt.gasUsed), effectiveGasPrice: String(receipt.effectiveGasPrice), paymentFinalizedAt };
    });
    const complete = await step(mainDir, 'complete', async () => {
      const detail = await withShop(lab, archivePath, () => jobs.purchase(
        c, agent, 'detail', 'Buy the detailed audit including individual transfer logs for this case.', model,
      ));
      assert.equal(detail.data.report, 'transfer_audit');
      const state = await audit(c);
      assert.equal(state.spent, '6000');
      assert.equal(BigInt(await merchantBalance(c)) - BigInt(initial.merchantBalance), 6000n);
      const finalizedAt = await confirmSnapshot(lab, state);
      const settlementGas = [];
      for (const task of state.tasks) {
        const receipt = await rpc.getTransactionReceipt({ hash: task.payment.transaction });
        settlementGas.push({ product: task.product, gasUsed: String(receipt.gasUsed), effectiveGasPrice: String(receipt.effectiveGasPrice) });
      }
      return { state, detail, finalizedAt, settlementGas };
    });
    return { manifest: lab.manifest, funding: lab.funding, model: inventory, initial, blocked, recovery, accepted, complete };
  } finally { jobs.db.close(); }
}
async function revokeAuthorization(lab) {
  const { c, agent, rpc } = lab;
  return step(controlDir, 'revocation-mined', async () => {
    const before = await step(controlDir, 'before', async () => {
      const balance = String(await merchantBalance(c));
      const state = await audit(c);
      assert.ok(BigInt(state.spendableNow) >= c.fees[0]);
      assert.equal(state.revoked, false);
      return { balance, state };
    });
    let proof = existsSync(join(controlDir, 'authorization.json')) ? readJson(join(controlDir, 'authorization.json')) : null;
    const revokeJournal = join(controlDir, 'revocation.json');
    if (!proof || (!existsSync(revokeJournal) && BigInt(proof.validBefore) <= (await rpc.getBlock()).timestamp + 25n)) {
      const { authorization: fields, signature } = await authorization(c, 0, agent);
      const at = await rpc.getBlock();
      const digest = await read(rpc, c.wallet, 'paymentDigest', [0, BigInt(fields.validBefore)], at.number);
      const tokenArgs = [c.wallet, c.merchant, c.fees[0], 0n, BigInt(fields.validBefore), c.nonces[0], signature];
      await rpc.simulateContract({
        address: c.token, abi: tokenAbi, functionName: 'transferWithAuthorization', args: tokenArgs, account: lab.merchant,
      });
      assert.equal(await read(rpc, c.wallet, 'isValidSignature', [digest, signature], at.number), '0x1626ba7e');
      proof = save(join(controlDir, 'authorization.json'), { digest, signature, validBefore: fields.validBefore, validatedAt: String(at.number) });
    }
    const tx = publicRun ? cli(controlDir, 'revoke').transaction : await lab.policy('revoke');
    const receipt = await mined(rpc, tx);
    const state = await audit(c, receipt.blockNumber);
    const block = await rpc.getBlock({ blockNumber: receipt.blockNumber });
    assert.ok(block.timestamp < BigInt(proof.validBefore), 'authorization expired before revocation');
    const decision = await read(rpc, c.wallet, 'isValidSignature', [proof.digest, proof.signature], block.number);
    assert.equal(decision, '0xffffffff');
    assert.equal(state.revoked, true);
    assert.equal(state.spent, '0');
    assert.equal(state.tokenBalance, before.state.tokenBalance);
    const balance = String(await merchantBalance(c));
    assert.equal(balance, before.balance);
    return { manifest: lab.manifest, funding: lab.funding, transaction: tx, gasUsed: String(receipt.gasUsed), before, after: state,
      signatureCheckBefore: '0x1626ba7e', signatureCheckAfter: decision, validBefore: proof.validBefore, validatedAt: proof.validatedAt,
      merchantBalance: balance };
  });
}
async function revocation(lab) {
  return step(controlDir, 'revocation-proof', async () => {
    const mined = await revokeAuthorization(lab);
    return { ...mined, finalizedAt: await confirmSnapshot(lab, mined.after) };
  });
}
async function comparisons(lab, run) {
  const legacy = await localLab(origin);
  await withShop(legacy, join(dir, 'legacy-delivery.sqlite'), () => buyReport(legacy.c, 0, legacy.agent));
  const legacyState = await audit(legacy.c);
  assert.equal(legacyState.available, '5000');
  const { c, owner, agent } = lab;
  const start = performance.now();
  const receipt = await c.rpc.getTransactionReceipt({ hash: c.subject });
  const [canonical, finalized] = await Promise.all([
    c.rpc.getBlock({ blockNumber: receipt.blockNumber }), c.rpc.getBlock({ blockTag: 'finalized' }),
  ]);
  assert.equal(canonical.hash, receipt.blockHash);
  assert.ok(finalized.number >= receipt.blockNumber);
  const transfers = transferLines(c, receipt);
  const rpcElapsedMs = Number((performance.now() - start).toFixed(3));
  const invoices = ['12.50', '7.00', '15.00'].map((amountUSDC, i) => {
    const invoice = invoiceTerms(c, {
      reference: 'V2-' + (i + 1), transaction: c.subject, chainId: c.chainId, token: c.token,
      payer: owner.address, payee: agent.address, amountUSDC, allowDetailed: true,
    });
    const lines = transfers.filter(t => t.from === invoice.payer && t.to === invoice.payee && t.amountMicroUSDC === invoice.amountMicroUSDC);
    const purchased = assess(invoice, run.complete.detail.data);
    assert.equal(purchased.status, lines.length === 1 ? 'candidate' : 'no_matching_line');
    if (lines.length === 1) assert.equal(purchased.logIndex, lines[0].logIndex);
    return { reference: invoice.reference, amountUSDC, directRpcLogIndexes: lines.map(t => t.logIndex), purchased };
  });
  return { legacyState, invoices, rpcElapsedMs, directServiceFeeMicroUSDC: '0', paidServiceFeeMicroUSDC: run.complete.state.spent,
    ownerAcceptanceTransactions: 1, manualRecoveryCommands: 1 };
}

const { labs: [main, control], inventory } = publicRun ? await publicLabs() : {
  inventory: await modelInfo(model),
  labs: [
    await localLab(origin, {}, { version: 2, batchAmounts: [12500000n, 7000000n] }),
    await localLab(origin, { hardLimit: 1000n, afterSummary: 0n, allowedProducts: 1 }, { version: 2, fundAmount: 1000n }),
  ],
};
const workflow = {
  network: publicRun ? 'Base Sepolia' : 'Local Hardhat EVM',
  main: await primary(main, inventory, publicRun ? control : undefined),
  revocation: await revocation(control),
};
if (!publicRun) workflow.comparison = await comparisons(main, workflow.main);
const output = join(dir, 'run.json');
save(output, workflow);
console.log(output);
