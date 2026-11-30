import { parseAbi, parseEventLogs, keccak256, stringToHex, isAddressEqual, formatUnits } from 'viem';
import { iterateLogs } from 'viem/actions';
import { artifacts } from './artifacts.mjs';
import { requireThat } from '../transport.mjs';

export const json = (value) =>
  JSON.stringify(value, (_, v) => (typeof v === 'bigint' ? v.toString() : v));
export const hashText = (text) => keccak256(stringToHex(text));
export const products = ['transfer_summary', 'transfer_audit'];
export const zeroHash = '0x' + '0'.repeat(64);
export const tokenAbi = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function name() view returns (string)',
  'function transfer(address,uint256) returns (bool)',
  'function transferWithAuthorization(address,address,uint256,uint256,uint256,bytes32,bytes)',
  'event AuthorizationUsed(address indexed authorizer,bytes32 indexed nonce)',
  'event Transfer(address indexed from,address indexed to,uint256 value)',
]);
export const walletArtifact = (version = 1) => {
  requireThat(version === 1 || version === 2, 'unsupported_wallet_version');
  return version === 2 ? artifacts().TaskWalletV2 : artifacts().TaskWallet;
};
export const walletAbi = (version = 2) => walletArtifact(version).abi;
export const read = (rpc, address, name, args = [], blockNumber) =>
  rpc.readContract({ address, abi: walletAbi(), functionName: name, args, blockNumber });
export async function mined(rpc, hash) {
  const receipt = await rpc.waitForTransactionReceipt({ hash, timeout: 90000 });
  if (receipt.status !== 'success') throw Error('Transaction reverted: ' + hash);
  return receipt;
}
export async function openCase(rpc, manifest) {
  const { wallet, origin, startBlock } = manifest;
  const version = manifest.version ?? 1;
  walletArtifact(version);
  const chainId = await rpc.getChainId();
  requireThat(
    chainId === manifest.chainId && new URL(origin).origin === origin,
    'case_network_or_origin',
  );
  if (version === 2)
    requireThat(await read(rpc, wallet, 'walletVersion') === 2n, 'case_wallet_version_mismatch');
  const [
    agent,
    merchant,
    token,
    sourceChain,
    subject,
    service,
    expires,
    hardLimit,
    perCall,
    initial,
    afterSummary,
    allowedProducts,
  ] = await read(rpc, wallet, 'terms');
  requireThat(sourceChain === BigInt(chainId) && service === hashText(origin), 'case_scope_mismatch');
  const [owner, intent, fees, nonces, name] = await Promise.all([
    read(rpc, wallet, 'owner'),
    read(rpc, wallet, 'intent'),
    Promise.all([0, 1].map((i) => read(rpc, wallet, 'fees', [i]))),
    Promise.all([0, 1].map((i) => read(rpc, wallet, 'nonces', [i]))),
    rpc.readContract({ address: token, abi: tokenAbi, functionName: 'name' }),
  ]);
  return {
    rpc,
    version,
    wallet,
    owner,
    intent,
    agent,
    merchant,
    token,
    subject,
    origin,
    expires,
    hardLimit,
    perCall,
    initial,
    afterSummary,
    allowedProducts,
    startBlock: BigInt(startBlock),
    chainId,
    fees,
    nonces,
    name,
  };
}
function events(receipt, token, eventName) {
  return parseEventLogs({
    abi: tokenAbi,
    eventName,
    logs: receipt.logs.filter((e) => isAddressEqual(e.address, token)),
  });
}
export function transferLines(c, receipt) {
  requireThat(receipt.status === 'success', 'subject_transaction_failed', 422);
  const lines = events(receipt, c.token, 'Transfer').map(({ args, logIndex }) => ({
    from: args.from, to: args.to, amountMicroUSDC: String(args.value), logIndex,
  })).sort((a, b) => a.logIndex - b.logIndex);
  requireThat(lines.length > 0, 'subject_has_no_authorized_token_transfer', 422);
  return lines;
}

export async function report(c, i, receipt) {
  receipt ??= await c.rpc.getTransactionReceipt({ hash: c.subject });
  const lines = transferLines(c, receipt);
  const routes = new Map();
  for (const line of lines) {
    const key = line.from + '/' + line.to;
    const route = routes.get(key) ?? { from: line.from, to: line.to, count: 0, total: 0n };
    route.count++;
    route.total += BigInt(line.amountMicroUSDC);
    routes.set(key, route);
  }
  const base = {
    version: 2, report: products[i], subjectTransaction: c.subject, chainId: c.chainId,
    tokenContract: c.token, block: String(receipt.blockNumber), blockHash: receipt.blockHash,
    transferCount: lines.length,
    routes: [...routes.values()].map(({ from, to, count, total }) => ({ from, to, count, totalMicroUSDC: String(total) })),
  };
  if (lines.length === 1) Object.assign(base, {
    from: lines[0].from, to: lines[0].to, transferredUSDC: formatUnits(BigInt(lines[0].amountMicroUSDC), 6),
    logIndex: lines[0].logIndex,
  });
  if (i === 0) return base;
  const [tx, block] = await Promise.all([
    c.rpc.getTransaction({ hash: c.subject }), c.rpc.getBlock({ blockHash: receipt.blockHash }),
  ]);
  return {
    ...base, transfers: lines, timestamp: String(block.timestamp),
    execution: { submitter: tx.from, calledContract: tx.to, gasUsed: String(receipt.gasUsed) },
    checks: ['Successful transaction receipt', 'Transfer events scoped to the authorized USDC contract and ordered by log index'],
  };
}
export async function proof(c, i, tx) {
  const r = await c.rpc.getTransactionReceipt({ hash: tx });
  const moved = events(r, c.token, 'Transfer').filter((e) => isAddressEqual(e.args.from, c.wallet));
  const used = events(r, c.token, 'AuthorizationUsed').filter((e) =>
    isAddressEqual(e.args.authorizer, c.wallet),
  );
  requireThat(
    r.status === 'success' &&
      moved.length === 1 &&
      isAddressEqual(moved[0].args.to, c.merchant) &&
      moved[0].args.value === c.fees[i] &&
      used.length === 1 &&
      used[0].args.nonce === c.nonces[i],
    'task_receipt_mismatch',
    502,
  );
  return { transaction: tx, block: String(r.blockNumber), blockHash: r.blockHash };
}
export async function findPayment(c, i, atBlock) {
  const end = atBlock ?? await c.rpc.getBlockNumber({ cacheTime: 0 });
  if (!(await read(c.rpc, c.wallet, 'paid', [i], end))) return null;
  for await (const { logs } of iterateLogs(c.rpc, {
    address: c.token, event: tokenAbi.find(e => e.name === 'AuthorizationUsed'),
    args: { authorizer: c.wallet, nonce: c.nonces[i] },
    fromBlock: c.startBlock, toBlock: end, blockRange: 200n,
  })) {
    if (logs.length) return proof(c, i, logs[0].transactionHash);
  }
  throw Error('Payment used; receipt index pending');
}
export async function policyDecline(c, i) {
  const block = await c.rpc.getBlock();
  const at = (method, args = []) => read(c.rpc, c.wallet, method, args, block.number);
  if (await at('revoked')) return 'revoked';
  if (block.timestamp >= c.expires) return 'expired';
  if (!(c.allowedProducts & (1 << i))) return 'product_outside_intent';
  if (await at('paid', [i])) return 'payment_already_used';
  if (c.fees[i] > c.perCall) return 'per_call_limit';
  const [, spent, available] = await at('budget');
  const projected = spent + c.fees[i];
  if (projected > c.hardLimit) return 'lifetime_limit';
  if (projected > await at('reviewLimit')) return 'owner_review_limit';
  if (i === 1 && c.version === 2 && c.allowedProducts === 3 &&
      await at('acceptedTransaction') === zeroHash) return 'summary_acceptance_required';
  if (c.fees[i] > available) return 'stage_budget';
  return 'signature_or_deadline';
}
export async function audit(c, blockNumber) {
  const block = await c.rpc.getBlock(blockNumber === undefined ? { blockTag: 'latest' } : { blockNumber });
  requireThat(block.number >= c.startBlock, 'snapshot_before_authorization');
  const at = (method, args = []) => read(c.rpc, c.wallet, method, args, block.number);
  const [[limit, spent, available], balance] = await Promise.all([
    at('budget'),
    c.rpc.readContract({ address: c.token, abi: tokenAbi, functionName: 'balanceOf', args: [c.wallet], blockNumber: block.number }),
  ]);
  const tasks = await Promise.all(
    products.map(async (product, i) => {
      const paid = await at('paid', [i]);
      return {
        product,
        nonce: c.nonces[i],
        fee: String(c.fees[i]),
        paid,
        payment: paid ? await findPayment(c, i, block.number) : null,
      };
    }),
  );
  const lifecycle = [];
  for await (const { logs } of iterateLogs(c.rpc, {
    address: c.wallet, fromBlock: c.startBlock, toBlock: block.number, blockRange: 200n,
  })) {
    for (const e of parseEventLogs({ abi: walletAbi(), logs })) {
      lifecycle.push({
        event: e.eventName,
        block: String(e.blockNumber),
        transaction: e.transactionHash,
        fields: JSON.parse(json(e.args)),
      });
    }
  }
  return {
    network: c.chainId,
    ...(c.version === 2 ? { walletVersion: c.version } : {}),
    wallet: c.wallet,
    principal: c.owner,
    agent: c.agent,
    merchant: c.merchant,
    token: c.token,
    intent: c.intent,
    subject: c.subject,
    block: String(block.number),
    blockHash: block.hash,
    unit: 'micro-USDC',
    initial: String(c.initial),
    afterSummary: String(c.afterSummary),
    productsInScope: products.filter((_,i)=>c.allowedProducts & (1 << i)),
    hardLimit: String(c.hardLimit),
    perCall: String(c.perCall),
    expires: String(c.expires),
    revoked: await at('revoked'),
    reviewLimit: String(await at('reviewLimit')),
    currentLimit: String(limit),
    spent: String(spent),
    available: String(available),
    tokenBalance: String(balance),
    spendableNow: String(balance < available ? balance : available),
    lifecycle,
    tasks,
  };
}
