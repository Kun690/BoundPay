import {readFileSync,writeFileSync} from 'node:fs';
import assert from 'node:assert/strict';
import {artifacts} from '../src/chain/compile.mjs';
const path=new URL('../contracts/compiled.json',import.meta.url);
const build=JSON.stringify(artifacts(),null,2)+'\n';
if(process.argv.includes('--check')) assert.equal(readFileSync(path,'utf8'),build,'Contract artifacts differ from source');
else writeFileSync(path,build);
console.log('Compiled TaskWallet, TaskWalletV2 and LabDollar with the pinned Solidity compiler');
