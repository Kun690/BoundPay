// All writes use the in-process provider. The upstream Base RPC supplies historical state only.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { network } from 'hardhat';
import { custom, keccak256 } from 'viem';
import { hardhat } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { clients, caseTerms, deployCase } from '../src/chain/network.mjs';
import { modes, readJson } from '../src/config.mjs';
import { JobBook } from '../src/chain/jobs.mjs';
import { InvoiceLedger, reconcileInvoice } from '../src/chain/invoices.mjs';
import { modelInfo, defaultModel } from '../src/model.mjs';
import { audit, json, mined, openCase, tokenAbi } from '../src/chain/case.mjs';
import { serveCase, buyReport } from '../src/chain/shop.mjs';
import { sourceTransfer } from '../src/reports.mjs';

const invoiceMode = process.argv.includes('--invoice');
const invoice = invoiceMode ? readJson('evidence/sample-invoice.json') : null;
const forkBlock = Number(process.env.CASE_FORK_BLOCK || (invoiceMode ? 61681851 : 61678887));
const url = process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org';
const { provider } = await network.create({
  network: 'lab',
  override: { forking: { url, blockNumber: forkBlock } },
});
const net = clients(hardhat, custom(provider));
assert.equal(await net.rpc.getChainId(), 31337);
const key = () => privateKeyToAccount(generatePrivateKey());
const owner = key(),
  merchant = key(),
  agent = key();
const token = modes.sepolia.asset;
const origin = 'http://127.0.0.1:' + Number(process.env.CASE_PORT || 4712);
// Use the project's documented faucet-funded address on this disposable fork.
const fixture = sourceTransfer.payer;
await provider.request({ method: 'hardhat_impersonateAccount', params: [fixture] });
for (const who of [owner.address, merchant.address, fixture]) {
  await provider.request({ method: 'hardhat_setBalance', params: [who, '0x1000000000000000000'] });
}
const topup = (to, fee) =>
  net
    .wallet(fixture)
    .writeContract({ address: token, abi: tokenAbi, functionName: 'transfer', args: [to, fee] });
const sample = invoiceMode ? invoice.transaction : await topup(agent.address, 1000n);
if (!invoiceMode) await mined(net.rpc, sample);
const at = (await net.rpc.getBlock()).timestamp;
const terms = caseTerms(agent.address, merchant.address, token, 31337, sample, origin, at + 3600n);
const manifest = await deployCase(net, owner, terms, [1000n, 5000n], origin);
await mined(net.rpc, await topup(manifest.wallet, 6000n));
await provider.request({ method: 'hardhat_stopImpersonatingAccount', params: [fixture] });
const c = await openCase(net.rpc, manifest);
mkdirSync('.boundpay', { recursive: true });
const dir = mkdtempSync(join('.boundpay', invoiceMode ? 'invoice-fork-' : 'base-fork-'));
let drop = true;
const server = await serveCase(c, net.wallet(merchant), merchant, {
  archivePath: join(dir, 'deliveries.sqlite'),
  afterSettlement() {
    if (drop) {
      drop = false;
      return true;
    }
    return false;
  },
});
try {
  if (invoiceMode) {
    const jobs = new JobBook(join(dir, 'orders.sqlite'));
    const ledger = new InvoiceLedger(join(dir, 'invoices.sqlite'));
    try {
      const model = process.env.OLLAMA_MODEL || defaultModel;
      const inventory = await modelInfo(model);
      const result = await reconcileInvoice(c, jobs, ledger, agent, { ...invoice, chainId: 31337 }, model);
      assert.equal(result.status, 'no_net_receipt');
      assert.equal(result.netMicroUSDC, '0');
      const packet = await ledger.evidence(c, invoice.reference);
      const state = await audit(c);
      assert.equal(state.spent, '1000');
      assert.equal(packet.deliveries[0].data.transferCount, 8);
      assert.equal(packet.deliveries[0].attempts, 2);
      const record = {
        environment: 'Local EVM fork of Base Sepolia; only the source transaction is public',
        forkBlock,
        publicSource: invoice.transaction,
        sampleInvoice: invoice,
        model: inventory,
        manifest,
        packet,
        state,
      };
      writeFileSync(join(dir, 'proof.json'), JSON.stringify(record, null, 2) + '\n');
      console.log(
        'Eight public USDC transfer events; net payee receipt',
        result.netMicroUSDC,
        'micro-USDC. Fork proof:',
        dir,
      );
    } finally {
      jobs.db.close();
      ledger.close();
    }
  } else {
    const bought = await buyReport(c, 0, agent);
    assert.equal(bought.attempts, 2);
    assert.equal(bought.payment.recovered, true);
    const next = await buyReport(c, 1, agent);
    const state = await audit(c);
    assert.equal(state.spent, '6000');
    const upstreamBlock = await net.rpc.getBlock({ blockNumber: BigInt(forkBlock) });
    const evidence = {
      environment: 'local fork of public Base Sepolia state, chain ID 31337',
      forkBlock,
      upstreamBlockHash: upstreamBlock.hash,
      token,
      proxyRuntimeHash: keccak256(await net.rpc.getCode({ address: token })),
      testFundingAddress: fixture,
      manifest,
      summary: bought,
      audit: next,
      state,
    };
    writeFileSync(join(dir, 'proof.json'), json(evidence) + '\n');
    console.log('Real Base Sepolia USDC bytecode accepted both case-wallet signatures on fork. Proof:', dir);
  }
} finally {
  server.close();
  await once(server, 'close');
}
