import { mkdirSync, mkdtempSync } from 'node:fs';
import { once } from 'node:events';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { localLab } from './network.mjs';
import { audit, mined } from './case.mjs';
import { serveCase } from './shop.mjs';
import { JobBook } from './jobs.mjs';
import { defaultModel, modelInfo } from '../model.mjs';
import { writeJson } from '../config.mjs';

const model = process.env.OLLAMA_MODEL || defaultModel;
const inventory = await modelInfo(model);
mkdirSync('.boundpay', { recursive: true });
const dir = mkdtempSync(join('.boundpay', 'chain-demo-'));
const lab = await localLab('http://127.0.0.1:' + Number(process.env.CASE_PORT || 4702));
const { c, merchant, agent, wallet } = lab;
const jobs = new JobBook(join(dir, 'orders.sqlite'));
let lost = true;
const server = await serveCase(c, wallet(merchant), merchant, {
  afterSettlement() {
    if (lost) {
      lost = false;
      return true;
    }
    return false;
  },
});
try {
  const initial = await audit(c);
  const summary = await jobs.purchase(
    c,
    agent,
    'triage',
    'Buy the transfer summary for this case.',
    model,
  );
  assert.equal(summary.state, 'delivered');
  assert.equal(summary.attempts, 2);
  assert.equal(summary.payment.recovered, true);
  const unlocked = await audit(c);
  assert.equal(unlocked.spent, '1000');
  assert.equal(unlocked.available, '5000');
  await mined(c.rpc, await lab.policy('review', [2000n]));
  await assert.rejects(
    jobs.purchase(c, agent, 'escalate', 'Buy the detailed audit with the token contract.', model),
    /onchain_policy_declined/,
  );
  await mined(c.rpc, await lab.policy('review', [6000n]));
  const detailed = await jobs.purchase(
    c,
    agent,
    'escalate',
    'Buy the detailed audit with the token contract.',
    model,
  );
  assert.equal(detailed.state, 'delivered');
  await mined(c.rpc, await lab.policy('revoke'));
  const retrieved = await jobs.purchase(
    c,
    agent,
    'triage',
    'Buy the transfer summary for this case.',
    model,
  );
  assert.equal(retrieved.payment.transaction, summary.payment.transaction);
  const final = await audit(c);
  assert.equal(final.spent, '6000');
  const result = {
    network: 'ephemeral local Hardhat EVM',
    token: 'Lab USDC (six decimals)',
    model: inventory,
    manifest: lab.manifest,
    initial,
    summary,
    unlocked,
    detailed,
    retrieved,
    final,
    history: jobs.history(c),
  };
  const file = join(dir, 'run.json');
  writeJson(file, result);
  console.log('Qwen selected', summary.decision.tool, 'and', detailed.decision.tool);
  console.log(
    'Lost reply recovered in',
    summary.attempts,
    'attempts; transfer',
    summary.payment.transaction,
  );
  console.log(
    'Initial allowance',
    initial.available,
    'after summary',
    unlocked.available,
    'total spent',
    final.spent,
  );
  console.log(file);
} finally {
  jobs.db.close();
  server.close();
  await once(server, 'close');
}
