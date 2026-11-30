// Exercise a dropped delivery on an already funded Base Sepolia case.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { join } from 'node:path';
import { privateKeyToAccount } from 'viem/accounts';
import { readJson, writeJson } from '../src/config.mjs';
import { defaultModel, modelInfo } from '../src/model.mjs';
import { audit, openCase, proof } from '../src/chain/case.mjs';
import { JobBook } from '../src/chain/jobs.mjs';
import { sepolia } from '../src/chain/network.mjs';
import { serveCase } from '../src/chain/shop.mjs';

const dir = process.env.CASE_DIR || '.boundpay/case-sepolia';
const manifest = readJson(join(dir, 'manifest.json'));
const network = sepolia();
assert.equal(manifest.chainId, 84532);
const c = await openCase(network.rpc, manifest);
function role(name) {
  const file = process.env['CASE_' + name.toUpperCase() + '_KEY_FILE'] || join('.boundpay/sepolia', name, 'key.json');
  const signer = privateKeyToAccount(readJson(file).key);
  assert.equal(signer.address, c[name]);
  return signer;
}
const agent = role('agent');
const merchant = role('merchant');
const model = process.env.OLLAMA_MODEL || defaultModel;
const inventory = await modelInfo(model);
const before = await audit(c);
const jobs = new JobBook(join(dir, 'orders.sqlite'));
let droppedTransaction;
const server = await serveCase(c, network.wallet(merchant), merchant, {
  afterSettlement(payment) {
    if (droppedTransaction) return false;
    droppedTransaction = payment.transaction;
    return true;
  },
});
try {
  const result = await jobs.purchase(c, agent, 'public-triage', 'Buy the transfer summary for this case.', model);
  assert.equal(result.state, 'delivered');
  assert.equal(result.decision.tool, 'transfer_summary');
  assert.equal(result.payment.recovered, true);
  assert.equal(result.payment.transaction, droppedTransaction);
  assert.ok(result.attempts >= 2);
  const after = await audit(c);
  const debit = BigInt(after.spent) - BigInt(before.spent);
  assert.equal(debit, before.tasks[0].paid ? 0n : c.fees[0]);
  const verified = await proof(c, 0, droppedTransaction);
  const record = { network: 'Base Sepolia', manifest, model: inventory, before, after, droppedTransaction, recovered: result, verified };
  const file = join(dir, before.tasks[0].paid ? 'public-retrieval.json' : 'public-first-purchase.json');
  writeJson(file, record);
  console.log(JSON.stringify({ file, transaction: verified.transaction, attempts: result.attempts, microUsdcDebited: String(debit) }));
} finally {
  jobs.db.close();
  server.close();
  await once(server, 'close');
}
