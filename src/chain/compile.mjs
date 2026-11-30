import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import solc from 'solc';
const resolve = createRequire(import.meta.url).resolve;
let cache;
export function artifacts() {
  if (cache) return cache;
  const sources = {};
  for (const file of ['TaskWallet.sol', 'TaskWalletV2.sol', 'test/LabDollar.sol']) {
    sources[file] = {
      content: readFileSync(new URL('../../contracts/' + file, import.meta.url), 'utf8'),
    };
  }
  const options = {
    optimizer: { enabled: true, runs: 200 },
    viaIR: true,
    evmVersion: 'cancun',
    outputSelection: { '*': { '*': ['abi', 'evm.bytecode.object'] } },
  };
  const out = JSON.parse(
    solc.compile(JSON.stringify({ language: 'Solidity', sources, settings: options }), {
      import(path) {
        if (!path.startsWith('@openzeppelin/contracts/')) return { error: 'Unexpected import' };
        return { contents: readFileSync(resolve(path), 'utf8') };
      },
    }),
  );
  const errors = out.errors?.filter((e) => e.severity === 'error') || [];
  if (errors.length) throw Error(errors.map((e) => e.formattedMessage).join('\n'));
  const result = {};
  for (const [file, name] of [
    ['TaskWallet.sol', 'TaskWallet'],
    ['TaskWalletV2.sol', 'TaskWalletV2'],
    ['test/LabDollar.sol', 'LabDollar'],
  ]) {
    const artifact = out.contracts[file][name];
    result[name] = { abi: artifact.abi, bytecode: '0x' + artifact.evm.bytecode.object };
  }
  cache = result;
  return cache;
}
