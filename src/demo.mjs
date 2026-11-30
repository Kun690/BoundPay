import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { account, initialize, writeJson } from './config.mjs';
import { broker } from './broker.mjs';
import { merchant } from './merchant.mjs';
import { issue, revoke } from './admin.mjs';
import { runAgent } from './agent.mjs';
import { balance } from './payment.mjs';
import { Ledger } from './ledger.mjs';
import { defaultModel, modelInfo } from './model.mjs';

const mode = process.argv.includes('--sepolia') ? 'sepolia' : 'local';
const model = process.env.OLLAMA_MODEL || defaultModel;
const prompt = '请购买并解释已记录的 Base Sepolia USDC 转账摘要。';
const modelRecord = await modelInfo(model);
mkdirSync('.boundpay', { recursive: true });
const dir = mode === 'local' ? mkdtempSync(join('.boundpay','demo-')) : join('.boundpay','sepolia');
const record = join(dir, 'demonstration-' + new Date().toISOString().replaceAll(':','-') + '.json');
const c = initialize(dir, mode);
const principal = account(dir, 'principal');
const agent = account(dir, 'agent');
const servers = [];
const report = { mode, agent: 'Qwen tool-calling agent', model: modelRecord, started: new Date().toISOString(), steps: [] };
function step(action, result) {
  report.steps.push({ action, ...result });
  writeJson(record, report);
  console.log('\n' + action);
  console.log(JSON.stringify({ status: result.status, tool: result.tool, state: result.state,
    error: result.error, paymentTransaction: result.receipt?.transaction, answer: result.answer,
    id: result.id, microUSDC: result.microUSDC }, null, 2));
}
try {
  servers.push(await merchant(c, dir));
  servers.push(await broker(c, dir));
  if (mode === 'sepolia') {
    const available = await balance(c);
    assert(BigInt(available) >= 1000n, 'Fund the payer with test USDC');
    step('balance_before', { microUSDC: available });
  }
  const grant = await issue(c, principal);
  assert.equal(grant.status, 201);
  step('issue', grant);
  try {
    const purchase = await runAgent(c, agent, grant.id, prompt, model);
    step('read_transfer_summary', purchase);
    assert.equal(purchase.state, mode === 'sepolia' ? 'confirmed' : 'simulated');
  } finally {
    const cancelled = await revoke(c, principal, grant.id);
    step('revoke', cancelled);
    assert.equal(cancelled.status, 200);
  }
  const denied = await runAgent(c, agent, grant.id, prompt, model);
  step('repeat_after_revocation', denied);
  assert.equal(denied.error, 'revoked');
  if (mode === 'sepolia') step('balance_after', { microUSDC: await balance(c) });
  const ledger = new Ledger(dir);
  try {
    const audit = ledger.audit();
    report.audit = {
      mandates: audit.mandates.filter(item => item.issued.message.id === grant.id),
      charges: audit.charges.filter(item => item.id === grant.id),
      events: audit.events.filter(item => item.id === grant.id || item.kind === 'audit_read')
    };
  } finally { ledger.close(); }
  report.completed = new Date().toISOString();
  writeJson(record, report);
  console.log('Demonstration record:', record);
} finally {
  for (const server of servers.reverse()) await new Promise(resolve => server.close(resolve));
}
