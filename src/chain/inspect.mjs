import { readFileSync } from 'node:fs';
import { sepolia } from './network.mjs';
import { openCase, audit, json, products } from './case.mjs';
import { verifyDelivery } from './shop.mjs';
import { formatUnits } from 'viem';
const manifest = JSON.parse(readFileSync(process.argv[2], 'utf8'));
if (manifest.chainId !== 84532) throw Error('Provide a Base Sepolia case manifest');
const c = await openCase(sepolia().rpc, manifest);
const options = process.argv.slice(3);
const table = options.includes('--table');
if (table) options.splice(options.indexOf('--table'), 1);
const receiptAt = options.indexOf('--receipt');
if (receiptAt >= 0) {
  const file = options[receiptAt + 1];
  if (!file) throw Error('Provide a saved delivery after --receipt');
  const record = JSON.parse(readFileSync(file, 'utf8'));
  const delivery = record.recovered ?? record;
  const index = products.indexOf(delivery.data?.report);
  if (index < 0) throw Error('Unrecognized report');
  const verified = await verifyDelivery(c, index, delivery);
  console.error('Verified merchant signature, report hash, token transfer and task nonce:', verified.transaction);
  options.splice(receiptAt, 2);
}
if (options.length > 1 || (options.length && !/^[0-9]+$/.test(options[0]))) {
  throw Error('Use MANIFEST [BLOCK] [--table] [--receipt FILE]');
}
const state = await audit(c, options.length ? BigInt(options[0]) : undefined);
if (!table) {
  console.log(json(state));
} else {
  const usdc = value => formatUnits(BigInt(value), 6);
  console.log('Base Sepolia    Case wallet', state.wallet, '    Block', state.block);
  console.log('Source transfer', state.subject);
  console.log('Owner', state.principal, '    Revoked', state.revoked);
  console.log('Budget (test USDC)    Ceiling', usdc(state.hardLimit), '    Spent', usdc(state.spent), '    Available under policy', usdc(state.available));
  console.log('Wallet balance', usdc(state.tokenBalance), '    Funded spending capacity', usdc(state.spendableNow));
  console.table(state.tasks.map(t => ({ product: t.product, fee: usdc(t.fee), paid: t.paid, transaction: t.payment?.transaction ?? '' })));
  console.table(state.lifecycle.map(e => ({ block: e.block, event: e.event, newReviewLimit: e.fields.current === undefined ? '' : usdc(e.fields.current), transaction: e.transaction })));
}
