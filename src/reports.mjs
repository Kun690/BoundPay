import { readFileSync } from 'node:fs';

// A captured Base Sepolia USDC transfer is the subject of both paid reports.
// source-transfer.json can be independently verified against its chain receipt.
export const sourceTransfer = JSON.parse(readFileSync(new URL('../evidence/source-transfer.json', import.meta.url), 'utf8'));
const summary = {
  report: 'USDC transfer summary',
  subjectTransaction: sourceTransfer.transaction,
  network: 'Base Sepolia',
  token: 'test USDC',
  transferredUSDC: (Number(sourceTransfer.amount) / 1e6).toFixed(3),
  from: sourceTransfer.payer,
  to: sourceTransfer.merchant,
  block: sourceTransfer.block,
  source: 'Recorded chain receipt. Reproduce with node src/verify-source.mjs.',
  scope: 'This report covers the recorded transaction only.'
};
export const reports = {
  transfer_summary: summary,
  transfer_audit: {
    ...summary,
    report: 'USDC transfer audit',
    tokenContract: sourceTransfer.asset,
    authorizationNonce: sourceTransfer.authorizationNonce,
    blockHash: sourceTransfer.blockHash,
    checks: ['Successful transaction receipt', 'USDC Transfer matches sender, recipient and amount',
      'AuthorizationUsed matches payer and unique authorization nonce'],
    attribution: 'Identifying the human principal requires a separate signed delegation mandate.'
  }
};
