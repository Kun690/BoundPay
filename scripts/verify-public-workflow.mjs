// Verify the Base Sepolia workflow and follow-up transactions without signing keys.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeFunctionData, hexToBigInt, recoverAddress, size, sliceHex, toHex } from 'viem';
import { summaryAcceptance } from '../src/chain/acceptance.mjs';
import { openCase, read, tokenAbi, walletAbi } from '../src/chain/case.mjs';
import { sepolia } from '../src/chain/network.mjs';
import { verifyDelivery } from '../src/chain/shop.mjs';

const load = (name) => JSON.parse(readFileSync(new URL('../evidence/v2/base-sepolia/' + name, import.meta.url)));
const { main, revocation } = load('acceptance-run.json');
const { experiments, exceptions } = load('invoice-budget.json');
const coverage = load('stage-three-coverage.json');
const { rpc } = sepolia();
assert.equal(coverage.chainId, 84532);
assert.equal(await rpc.getChainId(), 84532);
const [anchor, latestFinal] = await Promise.all([
  rpc.getBlock({ blockNumber: BigInt(coverage.finalizedBlock) }), rpc.getBlock({ blockTag: 'finalized' }),
]);
assert.equal(anchor.hash, coverage.finalizedHash);
assert.ok(anchor.number <= latestFinal.number);

async function canonical(number, hash) {
  const block = await rpc.getBlock({ blockNumber: BigInt(number) });
  assert.equal(block.hash, hash);
  assert.ok(block.number <= anchor.number);
  return block;
}
async function receipt(hash, status, saved) {
  const found = await rpc.getTransactionReceipt({ hash });
  assert.equal(found.status, status);
  await canonical(found.blockNumber, found.blockHash);
  if (saved) {
    assert.equal(String(found.blockNumber), saved.block);
    assert.equal(found.blockHash, saved.blockHash);
    assert.equal(found.status, saved.status);
  }
  return found;
}
const balance = (c, blockNumber) => rpc.readContract({
  address: c.token, abi: tokenAbi, functionName: 'balanceOf', args: [c.wallet], blockNumber,
});
async function verifyState(c, state) {
  const block = await canonical(state.block, state.blockHash);
  const budget = await read(rpc, c.wallet, 'budget', [], block.number);
  assert.deepEqual(budget.map(String), [state.currentLimit, state.spent, state.available]);
  assert.equal(String(await balance(c, block.number)), state.tokenBalance);
}
async function authorizationStatus(c, index, signature, until, block) {
  const height = await rpc.getBlock({ blockNumber: block });
  const deadline = BigInt(until);
  assert.equal(size(signature), 98);
  assert.equal(sliceHex(signature, 0, 1), toHex(index, { size: 1 }));
  assert.equal(hexToBigInt(sliceHex(signature, 1, 33)), deadline);
  assert.ok(height.timestamp < deadline && deadline <= c.expires);
  const digest = await read(rpc, c.wallet, 'paymentDigest', [index, deadline], block);
  assert.equal(await recoverAddress({ hash: digest, signature: sliceHex(signature, 33) }), c.agent);
  return { digest, code: await read(rpc, c.wallet, 'isValidSignature', [digest, signature], block) };
}

const primary = await openCase(rpc, main.manifest);
for (const stage of [main.initial, main.blocked, main.recovery, main.accepted, main.complete])
  await verifyState(primary, stage.state);
const [summary, detail, accepted] = await Promise.all([
  verifyDelivery(primary, 0, main.recovery.delivery),
  verifyDelivery(primary, 1, main.complete.detail),
  receipt(main.accepted.transaction, 'success'),
]);
await canonical(summary.block, summary.blockHash);
await canonical(detail.block, detail.blockHash);
assert.equal(main.blocked.dropped, 3);
assert.equal(main.blocked.dispute.payment.transaction, summary.transaction);
assert.equal(main.blocked.state.spent, '1000');
assert.equal(main.recovery.state.spent, '1000');
assert.equal(main.recovery.state.available, '0');
assert.equal(main.accepted.state.available, '5000');
assert.equal(main.complete.state.spent, '6000');
assert.equal(await read(rpc, primary.wallet, 'acceptedTransaction', [], accepted.blockNumber), summary.transaction);
assert.equal(await read(rpc, primary.wallet, 'acceptedContent', [], accepted.blockNumber), main.recovery.delivery.task.content);
assert.ok(BigInt(detail.block) > accepted.blockNumber);
for (const state of [coverage.recovery.before, coverage.recovery.after]) {
  const block = await canonical(state.block, state.blockHash);
  assert.deepEqual((await read(rpc, primary.wallet, 'budget', [], block.number)).map(String), state.budget);
  assert.equal(String(await balance(primary, block.number)), state.balance);
}
assert.equal(coverage.recovery.originalPayment, summary.transaction);
assert.deepEqual(coverage.recovery.before.budget, coverage.recovery.after.budget);
assert.equal(coverage.recovery.before.balance, coverage.recovery.after.balance);

const revoked = await openCase(rpc, revocation.manifest);
const revokeReceipt = await receipt(revocation.transaction, 'success');
const proof = coverage.revocationAuthorization;
const old = await authorizationStatus(revoked, 0, proof.signature, proof.validBefore, BigInt(proof.validatedAt));
const removed = await authorizationStatus(revoked, 0, proof.signature, proof.validBefore, revokeReceipt.blockNumber);
assert.deepEqual([old.digest, removed.digest], [proof.digest, proof.digest]);
assert.deepEqual([old.code, removed.code], ['0x1626ba7e', '0xffffffff']);
assert.equal(await read(rpc, revoked.wallet, 'revoked', [], revokeReceipt.blockNumber), true);
assert.equal((await read(rpc, revoked.wallet, 'budget', [], revokeReceipt.blockNumber))[1], 0n);
console.log('Lost replies, original receipt recovery, acceptance and live revocation confirmed.');

const low = await openCase(rpc, experiments.low.manifest);
const { topUp, rejectedDetail, repeatAcceptance } = coverage.transactions;
const funded = await receipt(topUp.hash, 'success', topUp);
const rejected = await receipt(rejectedDetail.hash, 'reverted', rejectedDetail);
assert.ok(funded.blockNumber < rejected.blockNumber);
assert.equal(rejected.logs.length, 0);
const fundingTx = await rpc.getTransaction({ hash: topUp.hash });
const sent = decodeFunctionData({ abi: tokenAbi, data: fundingTx.input });
assert.equal(fundingTx.to.toLowerCase(), low.token.toLowerCase());
assert.equal(fundingTx.from.toLowerCase(), low.merchant.toLowerCase());
assert.equal(sent.functionName, 'transfer');
assert.deepEqual(sent.args, [low.wallet, 1000n]);
const tx = await rpc.getTransaction({ hash: rejectedDetail.hash });
assert.equal(tx.to.toLowerCase(), low.token.toLowerCase());
assert.equal(tx.from.toLowerCase(), low.merchant.toLowerCase());
const attempted = decodeFunctionData({ abi: tokenAbi, data: tx.input });
assert.equal(attempted.functionName, 'transferWithAuthorization');
const [from, to, fee, start, until, nonce, signature] = attempted.args;
assert.deepEqual([from, to, fee, start, nonce], [low.wallet, low.merchant, low.fees[1], 0n, low.nonces[1]]);
const block = rejected.blockNumber;
assert.equal(await read(rpc, low.wallet, 'acceptedTransaction', [], block), experiments.low.summary.payment.transaction);
assert.equal(await read(rpc, low.wallet, 'reviewLimit', [], block), low.hardLimit);
assert.equal(await read(rpc, low.wallet, 'revoked', [], block), false);
assert.equal(await read(rpc, low.wallet, 'paid', [1], block), false);
assert.ok(fee <= low.perCall);
assert.ok(await balance(low, block) >= fee);
assert.equal(await balance(low, block), await balance(low, funded.blockNumber));
const budget = await read(rpc, low.wallet, 'budget', [], block);
assert.deepEqual(budget, [5007n, 1000n, 4007n]);
assert.equal((await authorizationStatus(low, 1, signature, until, block)).code, '0xffffffff');
console.log('After acceptance, sufficient token balance could not bypass the hard fee limit.');

const high = await openCase(rpc, experiments.high.manifest);
const repeated = await receipt(repeatAcceptance.hash, 'success', repeatAcceptance);
const repeatedTx = await rpc.getTransaction({ hash: repeated.transactionHash });
const params = await summaryAcceptance(high, experiments.high.summary);
const originalApproval = decodeFunctionData({ abi: walletAbi(), data: repeatedTx.input });
assert.equal(repeatedTx.to.toLowerCase(), high.wallet.toLowerCase());
assert.equal(repeatedTx.from.toLowerCase(), high.owner.toLowerCase());
assert.equal(originalApproval.functionName, 'acceptSummary');
assert.deepEqual(originalApproval.args, params);
assert.equal(repeated.logs.length, 0);
assert.deepEqual(await read(rpc, high.wallet, 'budget', [], repeated.blockNumber), [6000n, 6000n, 0n]);
const review = { address: high.wallet, abi: walletAbi(), functionName: 'acceptSummary',
  args: params, blockNumber: BigInt(experiments.high.summary.payment.block) };
await rpc.simulateContract({ ...review, account: high.owner });
await assert.rejects(rpc.simulateContract({ ...review, account: high.agent }), /Unauthorized/);
await assert.rejects(rpc.simulateContract({ ...review, args: [...params.slice(0, 3), '0x'], account: high.owner }),
  /InvalidSummaryReceipt/);
const conflict = await openCase(rpc, exceptions.conflict.manifest);
await assert.rejects(summaryAcceptance(conflict, exceptions.conflict.delivery), /summary_source_evidence_mismatch/);
console.log('Repeat acceptance, caller restriction, signature validation and source-data checks confirmed.');
console.log('Verified at finalized Base Sepolia block', String(anchor.number));
