import assert from 'node:assert/strict';
import { modes } from './config.mjs';
import { sourceTransfer } from './reports.mjs';
import { chainEvidence } from './payment.mjs';

const c = { ...modes.sepolia, mode: 'sepolia', payer: sourceTransfer.payer, merchant: sourceTransfer.merchant };
const receipt = await chainEvidence(c, sourceTransfer.transaction, sourceTransfer.authorizationNonce, sourceTransfer.amount);
assert.deepEqual(receipt, sourceTransfer);
console.log('Report source verified against Base Sepolia USDC Transfer and AuthorizationUsed events.');
