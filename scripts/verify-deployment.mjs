import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { decodeAbiParameters, getAddress, keccak256 } from 'viem';
import { audit, openCase, json, walletArtifact } from '../src/chain/case.mjs';
import { sepolia } from '../src/chain/network.mjs';

const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const { rpc } = sepolia();
assert.equal(await rpc.getChainId(), 84532);
assert.equal(manifest.chainId, 84532);
const [tx, receipt, code] = await Promise.all([
  rpc.getTransaction({ hash: manifest.deployment }),
  rpc.getTransactionReceipt({ hash: manifest.deployment }),
  rpc.getCode({ address: manifest.wallet }),
]);
assert.equal(receipt.status, 'success');
assert.equal(tx.to, null);
assert.equal(getAddress(receipt.contractAddress), getAddress(manifest.wallet));
assert.equal(receipt.blockNumber, BigInt(manifest.startBlock));
assert.ok(code && code !== '0x');
const compiled = walletArtifact(manifest.version);
const constructorInputs = compiled.abi.find(x => x.type === 'constructor').inputs;
// The terms and two prices are static ABI words.
const constructorHexLength = (constructorInputs[0].components.length + 2) * 64;
const initCode = tx.input.slice(0, -constructorHexLength);
const initCodeHash = keccak256(initCode);
const historical = JSON.parse(readFileSync(new URL('../evidence/task-wallet-deployment.json', import.meta.url), 'utf8'));
assert.ok(initCode === compiled.bytecode ||
  ((manifest.version ?? 1) === 1 && initCodeHash === historical.initCodeHash), 'Deployed init code differs from compiled TaskWallet');
const [terms, fees] = decodeAbiParameters(constructorInputs, '0x' + tx.input.slice(-constructorHexLength));
const c = await openCase(rpc, manifest);
assert.equal(c.owner, getAddress(tx.from));
assert.equal(c.subject, terms.subjectTx);
assert.deepEqual(c.fees, fees);
const opening = await audit(c, receipt.blockNumber);
assert.ok(opening.lifecycle.some(e => e.event === 'Authorized' && e.transaction === tx.hash));
console.log(json({
  manifest, deployer: c.owner, initCodeHash,
  runtimeCodeHash: keccak256(code), constructorTerms: terms, fees, opening,
}));
