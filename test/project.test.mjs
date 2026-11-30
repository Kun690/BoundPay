import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, mkdirSync, writeFileSync, existsSync } from 'node:fs';
import { runRecords } from '../src/run-records.mjs';
import { tmpdir } from 'node:os';
import { join, resolve, dirname } from 'node:path';
import { createServer } from 'node:net';
import { encodePaymentRequiredHeader, decodePaymentRequiredHeader } from '@x402/core/http';
import { initialize, account } from '../src/config.mjs';
import { broker } from '../src/broker.mjs';
import { merchant } from '../src/merchant.mjs';
import { Ledger } from '../src/ledger.mjs';
import { callTool, runAgent } from '../src/agent.mjs';
import { issue, revoke } from '../src/admin.mjs';
import { now, nonce, mandate, signed } from '../src/signatures.mjs';
import { offer, finalizedNonce, chainEvidence } from '../src/payment.mjs';
import { encodeEventTopics, encodeAbiParameters, parseAbi } from 'viem';
import { modes } from '../src/config.mjs';
import { reconcile } from '../src/reconcile.mjs';
import { post, listen, reply } from '../src/transport.mjs';

const close = server => new Promise(resolve => server.close(resolve));
async function ports() {
  const held = [];
  try {
    for (let i = 0; i < 2; i++) {
      const server = createServer();
      await new Promise((ok, no) => server.once('error', no).listen(0, '127.0.0.1', ok));
      held.push(server);
    }
    return held.map(s => s.address().port);
  } finally { await Promise.all(held.map(close)); }
}

test('BoundPay HTTP policy experiments (offline settlement)', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'boundpay-test-'));
  const c = initialize(dir, 'local', ...await ports());
  const principal = account(dir, 'principal');
  const agent = account(dir, 'agent');
  let api = await merchant(c, dir);
  let gateway = await broker(c, dir);
  const ledger = new Ledger(dir);
  t.after(async () => {
    await close(api); await close(gateway); ledger.close();
    if (dirname(resolve(dir)) === resolve(tmpdir())) rmSync(dir, { recursive: true });
  });
  async function grant(options) {
    const r = await issue(c, principal, options);
    assert.equal(r.status, 201);
    return r.id;
  }
  const count = id => ledger.db.prepare('SELECT COUNT(*) AS n FROM charges WHERE id=?').get(id).n;
  await t.test('unpaid request returns 402 and the advertised exact price', async () => {
    const r = await fetch(c.origin + '/api/transfer_summary');
    assert.equal(r.status, 402);
    assert.deepEqual(decodePaymentRequiredHeader(r.headers.get('payment-required')), offer(c,'transfer_summary'));
    assert.equal((await r.json()).subjectTransaction, undefined);
  });
  await t.test('signed agent request buys a transfer summary through the payment gateway', async () => {
    const id = await grant();
    const r = await callTool(c, agent, id, 'transfer_summary');
    assert.equal(r.state, 'simulated'); assert.equal(r.data.report, 'USDC transfer summary');
    assert.equal(count(id), 1);
  });
  await t.test('valid agent asks for expensive transfer_audit and is refused at the per-call cap', async () => {
    const id = await grant({ budget: 10000 });
    assert.equal((await callTool(c, agent, id, 'transfer_audit')).error, 'per_transaction_limit');
    assert.equal(count(id), 0);
  });
  await t.test('model tool call uses the same signed payment gateway', async sub => {
    const id = await grant();
    const realFetch = globalThis.fetch;
    sub.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url) !== (process.env.OLLAMA_URL || 'http://127.0.0.1:11435') + '/api/chat') return realFetch(url, options);
      const input = JSON.parse(options.body);
      if (!input.tools) {
        assert.equal(JSON.parse(input.messages.at(-1).content).data.report, 'USDC transfer summary');
        return Response.json({ done: true, message: { role: 'assistant', content: 'The recorded transfer moved 0.001 test USDC.' } });
      }
      assert.deepEqual(input.tools.map(t => t.function.name), ['transfer_summary','transfer_audit']);
      return Response.json({ done: true, message: { role: 'assistant', tool_calls: [{ function: { name: 'transfer_summary', arguments: {} } }] } });
    });
    const output = await runAgent(c, agent, id, 'Buy the transfer summary', 'fixture-model');
    assert.equal(output.state, 'simulated');
    assert.equal(output.answer, 'The recorded transfer moved 0.001 test USDC.');
    assert.equal(count(id), 1);
  });
  await t.test('invalid, incomplete or unavailable model output creates no charge', async sub => {
    const id = await grant();
    const realFetch = globalThis.fetch;
    let response;
    sub.mock.method(globalThis, 'fetch', async (url, options) => {
      if (String(url).endsWith('/api/chat')) return response;
      return realFetch(url, options);
    });
    const valid = { function: { name: 'transfer_summary', arguments: {} } };
    for (const calls of [[valid, valid], [{ function: { name: 'transfer', arguments: {} } }],
      [{ function: { name: 'transfer_summary', arguments: { recipient: c.agent } } }]]) {
      response = Response.json({ done: true, message: { role: 'assistant', tool_calls: calls } });
      await assert.rejects(runAgent(c, agent, id, 'buy data', 'fixture-model'), /invalid_model_tool/);
    }
    response = Response.json({ done: true, done_reason: 'length', message: { role: 'assistant', tool_calls: [valid] } });
    await assert.rejects(runAgent(c, agent, id, 'buy data', 'fixture-model'), /Incomplete/);
    response = new Response('offline', { status: 503 });
    await assert.rejects(runAgent(c, agent, id, 'buy data', 'fixture-model'), /HTTP 503/);
    assert.equal(count(id), 0);
  });
  await t.test('model explanation failure preserves the completed payment without retrying it', async sub => {
    const id = await grant();
    const realFetch = globalThis.fetch;
    sub.mock.method(globalThis, 'fetch', async (url, options) => {
      if (!String(url).endsWith('/api/chat')) return realFetch(url, options);
      if (!JSON.parse(options.body).tools) throw Error('model disconnected');
      return Response.json({ done: true, message: { role: 'assistant', tool_calls: [
        { function: { name: 'transfer_summary', arguments: {} } }
      ] } });
    });
    const output = await runAgent(c, agent, id, 'buy data', 'fixture-model');
    assert.equal(output.state, 'simulated');
    assert.match(output.answerError, /model disconnected/);
    assert.equal(count(id), 1);
  });
  await t.test('two payments reach the exact cumulative cap, third is refused', async () => {
    const id = await grant({ perTx: 1000, budget: 2000 });
    for (let i = 0; i < 2; i++) assert.equal((await callTool(c, agent, id, 'transfer_summary')).status, 200);
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'cumulative_limit');
    assert.equal(count(id), 2);
  });
  await t.test('standing grant expires at its signed second', async sub => {
    const end = now() + 60;
    const id = await grant({ expires: end });
    sub.mock.method(Date, 'now', () => end * 1000);
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'expired');
    assert.equal(count(id), 0);
  });
  await t.test('principal revocation survives a broker restart and duplicate enrolment', async () => {
    const envelope = await signed(principal,c,'Mandate',mandate(c));
    const id = (await post(c.broker + '/mandates', envelope)).id;
    assert.equal((await revoke(c, principal, id)).status, 200);
    await close(gateway); gateway = await broker(c, dir);
    assert.equal((await post(c.broker + '/mandates', envelope)).status, 409);
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'revoked');
    assert.equal(count(id), 0);
  });
  await t.test('agent key cannot widen the tool scope or revoke as principal', async () => {
    const id = await grant({ tools: 'transfer_summary', perTx: 10000, budget: 10000 });
    assert.equal((await callTool(c, agent, id, 'transfer_audit')).error, 'tool_outside_scope');
    assert.equal((await revoke(c, agent, id)).error, 'invalid_principal_signature');
    assert.equal(count(id), 0);
  });
  await t.test('a different test identity cannot use the grant', async () => {
    const id = await grant();
    assert.equal((await callTool(c, principal, id, 'transfer_summary')).error, 'invalid_agent_signature');
    assert.equal(count(id), 0);
  });
  await t.test('altered mandate, other domain and untrusted issuer fail enrolment', async () => {
    const valid = await signed(principal, c, 'Mandate', mandate(c));
    valid.message.budget++;
    const other = await signed(principal, { ...c, chainId: 84532 }, 'Mandate', mandate(c));
    const invalid = await signed(agent, c, 'Mandate', mandate(c));
    for (const input of [valid, other, invalid]) {
      assert.equal((await post(c.broker + '/mandates', input)).error, 'invalid_principal_signature');
    }
  });
  await t.test('replayed request id consumes budget only once', async () => {
    const id = await grant(); const request = nonce();
    assert.equal((await callTool(c, agent, id, 'transfer_summary', request)).status, 200);
    assert.equal((await callTool(c, agent, id, 'transfer_summary', request)).error, 'duplicate_request');
    assert.equal(count(id), 1);
  });
  await t.test('eight concurrent valid requests share the remaining single-call allowance', async () => {
    const id = await grant({ budget: 1000 });
    const results = await Promise.all(Array.from({ length: 8 }, () => callTool(c, agent, id, 'transfer_summary')));
    assert.equal(results.filter(r => r.status === 200).length, 1);
    assert.equal(results.filter(r => r.error === 'cumulative_limit').length, 7);
    assert.equal(count(id), 1);
  });
  await t.test('changed quote is rejected before reservation', async () => {
    await close(api);
    const challenge = offer(c, 'transfer_summary');
    challenge.accepts[0].payTo = c.agent;
    api = await listen(c.origin, (req, res) => reply(res, 402, challenge,
      { 'payment-required': encodePaymentRequiredHeader(challenge) }));
    const id = await grant();
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'untrusted_quote');
    assert.equal(count(id), 0);
  });
  await t.test('lost settlement response retains its reservation across restart', async () => {
    await close(api);
    const challenge = offer(c, 'transfer_summary');
    api = await listen(c.origin, (req, res) => req.headers['payment-signature'] ? reply(res, 503, {})
      : reply(res, 402, challenge, { 'payment-required': encodePaymentRequiredHeader(challenge) }));
    const id = await grant({ budget: 1000 });
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'settlement_unresolved');
    await close(gateway); gateway = await broker(c, dir);
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'cumulative_limit');
    assert.equal(ledger.db.prepare('SELECT state FROM charges WHERE id=?').get(id).state, 'unresolved');
  });
  await t.test('expired unused nonce restores exactly one allowance; late replies and replay cannot change it', async () => {
    const id = await grant({ budget: 1000 });
    const first = await callTool(c, agent, id, 'transfer_summary');
    assert.equal(first.error, 'settlement_unresolved');
    const row = ledger.db.prepare('SELECT * FROM charges WHERE request=?').get(first.requestId);
    assert(row.validBefore > now() && row.validBefore <= now()+180);
    const live = { ...c, mode: 'sepolia' };
    let used = false;
    let timestamp = BigInt(row.validBefore-1);
    const rpc = { getChainId: async () => 84532,
      getBlock: async options => { assert.equal(options.blockTag,'finalized'); return { number: 11n, hash: nonce(), timestamp }; },
      readContract: async options => {
        assert.equal(options.blockNumber,11n); assert.deepEqual(options.args,[c.payer,row.nonce]); return used;
      } };
    const apply = () => reconcile(live, ledger, row.request, undefined, { observe: (cfg,n) => finalizedNonce(cfg,n,rpc) });
    assert.equal((await apply()).reason, 'authorization_still_valid');
    timestamp++; used = true;
    assert.equal((await apply()).reason, 'nonce_consumed_need_receipt');
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error, 'cumulative_limit');
    used = false; // Alternative chain fixture with the same deadline and an unused nonce.
    assert.equal((await apply()).state,'released');
    assert.equal(ledger.finish(id,row.request,'unresolved',null),false);
    assert.equal((await apply()).state,'released');
    assert.equal((await callTool(c, agent, id, 'transfer_summary', row.request)).error,'duplicate_request');
    await close(api); api = await merchant(c, dir);
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).state,'simulated');
    assert.equal((await callTool(c, agent, id, 'transfer_summary')).error,'cumulative_limit');
    assert.equal(ledger.audit().events.filter(e => e.kind==='released' && e.id===id).length,1);
  });
  await t.test('legacy pending rows wait for mandate expiry; RPC failure preserves reservation', async () => {
    const id = await grant({budget:1000});
    const intent = await signed(agent,c,'Call',{id,requestId:nonce(),tool:'transfer_summary'});
    ledger.reserve(intent,1000,180);
    const request = intent.message.requestId;
    ledger.db.prepare('UPDATE charges SET validBefore=NULL WHERE request=?').run(request);
    const cfg = { ...c, mode:'sepolia' };
    await assert.rejects(reconcile({...cfg,payer:c.agent},ledger,request), /wrong_binding/);
    await assert.rejects(reconcile(cfg,ledger,request,null,{observe:async()=>{throw Error('RPC offline');}}),/RPC offline/);
    const deadline = ledger.read(id).expires;
    const result = await reconcile(cfg,ledger,request,null,{observe:async()=>({used:false,timestamp:deadline-1})});
    assert.equal(result.reason,'authorization_still_valid'); assert.equal(result.validBefore,deadline);
    assert.equal((await callTool(c,agent,id,'transfer_summary')).error,'cumulative_limit');
  });
  await t.test('receipt attribution accepts matching token events and holds ambiguous batched payments', async () => {
    const cfg = {...c,...modes.sepolia,mode:'sepolia'}, tx = nonce(), paymentNonce = nonce();
    const abi = parseAbi(['event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)',
      'event Transfer(address indexed from,address indexed to,uint256 value)']);
    const authorization = { address:cfg.asset,topics:encodeEventTopics({abi,eventName:'AuthorizationUsed',args:{authorizer:c.payer,nonce:paymentNonce}}),data:'0x' };
    const transfer = { address:cfg.asset,topics:encodeEventTopics({abi,eventName:'Transfer',args:{from:c.payer,to:c.merchant}}),
      data:encodeAbiParameters([{type:'uint256'}],[1000n]) };
    const logs = [authorization,transfer];
    const rpc = {getChainId:async()=>84532,waitForTransactionReceipt:async()=>({status:'success',blockNumber:1n,blockHash:tx,logs})};
    assert.equal((await chainEvidence(cfg,tx,paymentNonce,'1000',rpc)).authorizationNonce,paymentNonce);
    await assert.rejects(chainEvidence(cfg,tx,nonce(),'1000',rpc),/chain_receipt_mismatch/);
    logs.push({...transfer,data:encodeAbiParameters([{type:'uint256'}],[5000n])});
    await assert.rejects(chainEvidence(cfg,tx,paymentNonce,'1000',rpc),/chain_receipt_mismatch/);
  });
  await t.test('ten identical purchases require ten per-purchase grants or one task grant', async () => {
    let taskSpend = 0, individualSpend = 0;
    const task = await grant({perTx:1000,budget:10000});
    for (let i=0;i<10;i++) {
      const one = await grant({perTx:1000,budget:1000});
      assert.equal((await callTool(c,agent,one,'transfer_summary')).state,'simulated');
      assert.equal((await callTool(c,agent,task,'transfer_summary')).state,'simulated');
      individualSpend += ledger.db.prepare('SELECT amount FROM charges WHERE id=?').get(one).amount;
    }
    taskSpend = ledger.db.prepare('SELECT SUM(amount) AS amount FROM charges WHERE id=?').get(task).amount;
    assert.equal(individualSpend,10000); assert.equal(taskSpend,individualSpend);
    assert.equal((await callTool(c,agent,task,'transfer_summary')).error,'cumulative_limit');
  });
  await t.test('decision and access records distinguish settlement, refusal and audit reads', () => {
    const { events } = ledger.audit();
    for (const kind of ['issued','authorized','simulated','refused','revoked','unresolved','audit_read'])
      assert(events.some(e => e.kind === kind));
    assert.equal(events.at(-1).kind, 'audit_read');
  });
  await t.test('operator reads are audited and retention prunes only old run records', () => {
    const folder = join(dir,'paired-Test123'); mkdirSync(folder);
    const record = join(folder,'comparison.json'), key = join(folder,'key.json');
    writeFileSync(record,'{"test":true}'); writeFileSync(key,'fixture');
    assert.equal(runRecords(dir,'read','paired-Test123/comparison.json'),'{"test":true}');
    assert.throws(()=>runRecords(dir,'read','paired-Test123/key.json'),/Unknown/);
    assert.deepEqual(runRecords(dir,'prune').removed,[]);
    utimesSync(record,1,1); utimesSync(key,1,1);
    assert.deepEqual(runRecords(dir,'prune').removed,['paired-Test123/comparison.json']);
    assert(existsSync(key));
    assert(runRecords(dir,'audit').some(e=>e.action==='read' && e.path==='paired-Test123/comparison.json'));
  });
  await t.test('retention removes expired operational records after the grace period', async sub => {
    const id = await grant({ expires: now() + 60 });
    const future = (ledger.read(id).expires + 7 * 86400 + 2) * 1000;
    sub.mock.method(Date, 'now', () => future);
    ledger.prune();
    assert.throws(() => ledger.read(id), /unknown_mandate/);
    assert(ledger.audit().events.some(e => e.kind === 'pruned'));
  });
});
