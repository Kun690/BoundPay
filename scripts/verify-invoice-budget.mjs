// Read-only replay of the public invoice-budget cases. No signing keys required.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeAbiParameters, decodeFunctionData, hexToBigInt, recoverAddress, size, sliceHex } from 'viem';
import { invoiceBudgetLimits, invoiceReviewTerms, invoiceSummaryAcceptance } from '../src/chain/acceptance.mjs';
import { hashText, json, openCase, read, tokenAbi, walletAbi, walletArtifact } from '../src/chain/case.mjs';
import { InvoiceLedger, reconcileInvoice } from '../src/chain/invoices.mjs';
import { sepolia } from '../src/chain/network.mjs';
import { verifyDelivery } from '../src/chain/shop.mjs';

const evidence = JSON.parse(readFileSync(new URL('../evidence/v2/base-sepolia/invoice-budget.json', import.meta.url)));
assert.equal(evidence.chainId, 84532);
assert.deepEqual(Object.keys(evidence.experiments).sort(), ['high', 'low']);
assert.deepEqual(Object.keys(evidence.exceptions).sort(), ['ambiguous', 'conflict']);
const { rpc } = sepolia();
assert.equal(await rpc.getChainId(), 84532);
const at = BigInt(evidence.finalizedBlock);
const [canonical, final] = await Promise.all([rpc.getBlock({ blockNumber: at }), rpc.getBlock({ blockTag: 'finalized' })]);
assert.equal(canonical.hash, evidence.finalizedHash);
assert.ok(at <= final.number);

async function verifyReceipt(record, status) {
  const receipt = await rpc.getTransactionReceipt({ hash: record.hash });
  assert.equal(record.status, status);
  assert.equal(receipt.status, status);
  assert.equal(receipt.blockHash, record.blockHash);
  assert.equal(receipt.blockNumber, BigInt(record.block));
  assert.ok(receipt.blockNumber <= at);
  const block = await rpc.getBlock({ blockNumber: receipt.blockNumber });
  assert.equal(block.hash, receipt.blockHash);
  return receipt;
}

async function verifyAcceptance(c, record, params) {
  await verifyReceipt(record, 'success');
  const tx = await rpc.getTransaction({ hash: record.hash });
  assert.equal(tx.from.toLowerCase(), c.owner.toLowerCase());
  assert.equal(tx.to.toLowerCase(), c.wallet.toLowerCase());
  const acceptance = decodeFunctionData({ abi: walletAbi(), data: tx.input });
  assert.equal(acceptance.functionName, 'acceptSummary');
  assert.deepEqual(acceptance.args, params);
}

async function verifyDeployment(c, manifest) {
  const [tx, receipt] = await Promise.all([
    rpc.getTransaction({ hash: manifest.deployment }),
    rpc.getTransactionReceipt({ hash: manifest.deployment }),
  ]);
  assert.equal(receipt.status, 'success');
  assert.ok(receipt.blockNumber <= at);
  assert.equal(receipt.blockNumber, BigInt(manifest.startBlock));
  assert.equal(receipt.contractAddress.toLowerCase(), c.wallet.toLowerCase());
  const compiled = walletArtifact(c.version);
  assert.ok(tx.input.startsWith(compiled.bytecode));
  const fields = compiled.abi.find(entry => entry.type === 'constructor').inputs;
  const [terms, fees] = decodeAbiParameters(fields, '0x' + tx.input.slice(compiled.bytecode.length));
  assert.equal(BigInt(terms.hardLimit), c.hardLimit);
  assert.equal(terms.subjectTx, c.subject);
  assert.deepEqual(fees, c.fees);
}

async function checkDetailSignature(c, signature, until, block) {
  assert.equal(size(signature), 98);
  assert.equal(sliceHex(signature, 0, 1), '0x01');
  assert.equal(hexToBigInt(sliceHex(signature, 1, 33)), until);
  assert.ok(until <= c.expires);
  assert.ok((await rpc.getBlock({ blockNumber: block })).timestamp < until);
  const digest = await read(rpc, c.wallet, 'paymentDigest', [1, until], block);
  assert.equal(await recoverAddress({ hash: digest, signature: sliceHex(signature, 33) }), c.agent);
  const result = await read(rpc, c.wallet, 'isValidSignature', [digest, signature], block);
  return { digest, result };
}

for (const [name, item] of Object.entries(evidence.experiments)) {
  const c = await openCase(rpc, item.manifest);
  await verifyDeployment(c, item.manifest);
  assert.equal(c.wallet, item.wallet);
  assert.equal(c.merchant, item.merchant);
  assert.equal(c.token, item.token);
  const terms = invoiceReviewTerms(c, item.invoice);
  assert.equal(hashText(json(terms)), item.manifest.invoiceTermsHash);
  const cap = invoiceBudgetLimits({ hardLimit: 6000n, initial: 1000n }, terms, c.fees[0]).hardLimit;
  assert.equal(c.hardLimit, cap);
  const query = (method, args, block) => read(rpc, c.wallet, method, args, block);
  for (const [step, record] of Object.entries(item.transactions)) {
    const receipt = await verifyReceipt(record, step === 'rejectedDetail' ? 'reverted' : 'success');
    if (step === 'deployment') assert.equal(receipt.contractAddress.toLowerCase(), c.wallet.toLowerCase());
  }
  assert.equal(item.transactions.source.hash, c.subject);
  assert.equal(item.transactions.deployment.hash, item.manifest.deployment);
  assert.equal(item.transactions.summary.hash, item.summary.payment.transaction);
  const checked = await invoiceSummaryAcceptance(c, item.summary, terms);
  assert.deepEqual(checked.decision, item.review.decision);
  const summaryBlock = BigInt(item.summary.payment.block);
  assert.equal((await query('budget', [], summaryBlock))[2], 0n);
  assert.deepEqual((await query('budget', [], at)).map(String), item.closingBudgetMicroUSDC);
  if (name === 'low') {
    assert.equal(checked.params, undefined);
    assert.equal(checked.decision.reason, 'detail_exceeds_invoice_fee_budget');
    const rejected = item.transactions.rejectedDetail;
    const block = BigInt(rejected.block);
    const tx = await rpc.getTransaction({ hash: rejected.hash });
    assert.equal(tx.to.toLowerCase(), c.token.toLowerCase());
    const { functionName, args } = decodeFunctionData({ abi: tokenAbi, data: tx.input });
    assert.equal(functionName, 'transferWithAuthorization');
    const [wallet, receiver, fee, validAfter, until, nonce, signature] = args;
    assert.deepEqual([wallet, receiver, fee, validAfter, nonce], [c.wallet, c.merchant, c.fees[1], 0n, c.nonces[1]]);
    assert.equal((await checkDetailSignature(c, signature, until, block)).result, '0xffffffff');
    await assert.rejects(rpc.simulateContract({ address: c.wallet, abi: walletAbi(), functionName: 'review',
      args: [6000n], account: c.owner, blockNumber: block }), /InvalidTerms/);

    // An owner acceptance isolates the spending cap from the summary gate.
    const control = item.capControl;
    const { task, payment, attestation } = item.summary;
    await verifyAcceptance(c, control.acceptance, [task.task, payment.transaction, task.content, attestation]);
    const controlBlock = BigInt(control.acceptance.block);
    assert.equal(await query('acceptedTransaction', [], controlBlock), payment.transaction);
    assert.equal(await query('revoked', [], controlBlock), false);
    assert.equal(await query('paid', [1], controlBlock), false);
    assert.equal(c.allowedProducts, 3);
    assert.ok(c.fees[1] <= c.perCall);
    const [limit, spent, available] = await query('budget', [], controlBlock);
    assert.equal(limit, cap);
    assert.equal(spent, c.fees[0]);
    assert.ok(available < c.fees[1]);
    assert.equal(String(available), control.availableMicroUSDC);
    const controlUntil = BigInt(control.validBefore);
    assert.deepEqual(await checkDetailSignature(c, control.signature, controlUntil, controlBlock),
      { digest: control.digest, result: '0xffffffff' });
    assert.equal(await query('paid', [1], at), false);
  } else {
    assert.equal(name, 'high');
    assert.equal(checked.decision.reason, 'signed_detail_required');
    const accepted = item.transactions.acceptance;
    assert.equal((await query('budget', [], BigInt(accepted.block)))[2], 5000n);
    await verifyAcceptance(c, accepted, checked.params);
    assert.equal(item.transactions.detail.hash, item.detail.payment.transaction);
    await verifyDelivery(c, 1, item.detail);
    assert.equal(await query('paid', [1], at), true);
  }
  console.log(name, c.wallet, checked.decision.reason, 'spent', item.closingBudgetMicroUSDC[1], 'micro-USDC');
}
for (const [name, item] of Object.entries(evidence.exceptions)) {
  const c = await openCase(rpc, item.manifest);
  await verifyDeployment(c, item.manifest);
  const payment = await verifyDelivery(c, 0, item.delivery);
  assert.ok(BigInt(payment.block) <= at);
  assert.equal((await rpc.getBlock({ blockNumber: BigInt(payment.block) })).hash, payment.blockHash);
  assert.ok(BigInt(item.delivery.data.block) <= at);
  assert.equal((await read(rpc, c.wallet, 'budget', [], at))[1], 1000n);
  assert.equal(await read(rpc, c.wallet, 'paid', [1], at), false);
  const ledger = new InvoiceLedger(':memory:');
  try {
    // Replay through the ordinary invoice path using the verified, archived delivery.
    ledger.db.prepare('INSERT INTO evidence VALUES(?,?,?)').run(c.intent, 'transfer_summary',
      json({ ...item.delivery, state: 'delivered' }));
    const result = await reconcileInvoice(c, {}, ledger, undefined, item.invoice);
    assert.equal(result.status, item.result.status);
    assert.equal(result.status, name === 'conflict' ? 'source_evidence_mismatch' : 'ambiguous_payment');
    if (name === 'conflict') {
      assert.equal(result.observedContentHash, item.result.observedContentHash);
      assert.equal(result.reportedContentHash, item.delivery.task.content);
      assert.notEqual(result.observedContentHash, result.reportedContentHash);
    } else {
      assert.ok(result.candidateCount >= 2);
      assert.equal(result.candidateCount, item.result.candidateCount);
    }
    console.log(name, result.status, 'spent 1000 micro-USDC');
  } finally { ledger.close(); }
}
console.log('Verified at finalized Base Sepolia block', String(at));
