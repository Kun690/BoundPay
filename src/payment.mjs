import { isDeepStrictEqual } from 'node:util';
import { createPublicClient, http, parseAbi, parseEventLogs, isAddressEqual } from 'viem';
import { baseSepolia } from 'viem/chains';
import { decodePaymentRequiredHeader, decodePaymentResponseHeader, encodePaymentSignatureHeader } from '@x402/core/http';
import { catalog, modes } from './config.mjs';
import { signed } from './signatures.mjs';
import { requireThat } from './transport.mjs';

export function offer(c, tool) {
  const item = catalog[tool];
  return { x402Version: 2, resource: { url: c.origin + item.path, description: 'Base Sepolia transaction report ' + tool, mimeType: 'application/json' },
    accepts: [{ scheme: 'exact', network: 'eip155:' + c.chainId, asset: c.asset, amount: item.amount,
      payTo: c.merchant, maxTimeoutSeconds: 180, extra: { name: c.name, version: '2' } }] };
}

export async function getQuote(c, tool) {
  const expected = offer(c, tool);
  const r = await fetch(expected.resource.url, { redirect: 'error', signal: AbortSignal.timeout(5000) });
  requireThat(r.status === 402, 'missing_payment_challenge');
  const challenge = decodePaymentRequiredHeader(r.headers.get('payment-required'));
  requireThat(challenge.x402Version === 2 && challenge.resource?.url === expected.resource.url &&
    isDeepStrictEqual(challenge.accepts, expected.accepts), 'untrusted_quote');
  return { resource: expected.resource, accepted: expected.accepts[0] };
}

export async function buy(c, signer, quote, reservation) {
  const { accepted, resource } = quote;
  const authorization = { from: signer.address, to: accepted.payTo, value: accepted.amount, validAfter: '0',
    validBefore: String(reservation.validBefore), nonce: reservation.authorizationNonce };
  const { signature } = await signed(signer, c, 'TransferWithAuthorization', authorization);
  const payload = { x402Version: 2, resource, accepted, payload: { authorization, signature } };
  const r = await fetch(resource.url, { redirect: 'error', signal: AbortSignal.timeout(95000),
    headers: { 'payment-signature': encodePaymentSignatureHeader(payload) } });
  requireThat(r.status === 200, 'merchant_http_' + r.status, 502);
  const receipt = decodePaymentResponseHeader(r.headers.get('payment-response'));
  requireThat(receipt.success === true && receipt.network === accepted.network &&
    isAddressEqual(receipt.payer, signer.address), 'receipt_mismatch', 502);
  return { receipt, data: await r.json() };
}

const tokenAbi = parseAbi([
  'event Transfer(address indexed from, address indexed to, uint256 value)',
  'event AuthorizationUsed(address indexed authorizer, bytes32 indexed nonce)',
  'function authorizationState(address authorizer, bytes32 nonce) view returns (bool)',
  'function balanceOf(address account) view returns (uint256)'
]);
export function rpcClient() {
  return createPublicClient({ chain: baseSepolia, transport: http(process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org', { timeout: 12000 }) });
}
export async function finalizedNonce(c, nonce, rpc = rpcClient()) {
  requireThat(c.mode === 'sepolia' && await rpc.getChainId() === 84532, 'wrong_rpc_chain');
  const block = await rpc.getBlock({ blockTag: 'finalized' });
  requireThat(block.number != null && block.hash && block.timestamp > 0n, 'missing_finalized_block');
  const used = await rpc.readContract({ address: modes.sepolia.asset, abi: tokenAbi, functionName: 'authorizationState',
    args: [c.payer, nonce], blockNumber: block.number });
  requireThat(typeof used === 'boolean', 'missing_nonce_state');
  return { network: 'eip155:84532', asset: modes.sepolia.asset, payer: c.payer, nonce, used,
    block: String(block.number), blockHash: block.hash, timestamp: Number(block.timestamp) };
}
export async function balance(c) {
  const rpc = rpcClient();
  requireThat(await rpc.getChainId() === 84532, 'wrong_rpc_chain');
  return String(await rpc.readContract({ address: modes.sepolia.asset, abi: tokenAbi, functionName: 'balanceOf', args: [c.payer] }));
}
export async function chainEvidence(c, tx, nonce, amount, rpc = rpcClient()) {
  requireThat(c.mode === 'sepolia' && await rpc.getChainId() === 84532, 'wrong_rpc_chain');
  const r = await rpc.waitForTransactionReceipt({ hash: tx, timeout: 45000 });
  const tokenLogs = r.logs.filter(l => isAddressEqual(l.address, modes.sepolia.asset));
  const events = parseEventLogs({ abi: tokenAbi, logs: tokenLogs });
  const match = events.some(e => e.eventName === 'Transfer' && isAddressEqual(e.args.from, c.payer) &&
    isAddressEqual(e.args.to, c.merchant) && e.args.value === BigInt(amount));
  const used = events.some(e => e.eventName === 'AuthorizationUsed' && isAddressEqual(e.args.authorizer, c.payer) && e.args.nonce === nonce);
  // A batched receipt can include unrelated transfers. Accept simple attribution only.
  const payerTransfers = events.filter(e => e.eventName === 'Transfer' && isAddressEqual(e.args.from, c.payer));
  const payerUses = events.filter(e => e.eventName === 'AuthorizationUsed' && isAddressEqual(e.args.authorizer, c.payer));
  requireThat(r.status === 'success' && match && used && payerTransfers.length === 1 && payerUses.length === 1, 'chain_receipt_mismatch');
  return { transaction: tx, network: 'eip155:84532', block: String(r.blockNumber), blockHash: r.blockHash,
    asset: modes.sepolia.asset, payer: c.payer, merchant: c.merchant, amount, authorizationNonce: nonce };
}
