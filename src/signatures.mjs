import { randomBytes } from 'node:crypto';
import { verifyTypedData } from 'viem';

export const nonce = () => '0x' + randomBytes(32).toString('hex');
export const now = () => Math.floor(Date.now() / 1000);
const fields = entries => Object.entries(entries).map(([name, type]) => ({ name, type }));
const schemas = {
  Mandate: fields({ id: 'bytes32', principal: 'address', agent: 'address', payer: 'address', merchant: 'address',
    asset: 'address', origin: 'string', tools: 'string', perTx: 'uint64', budget: 'uint64', expires: 'uint64' }),
  Call: fields({ id: 'bytes32', requestId: 'bytes32', tool: 'string' }),
  Revoke: fields({ id: 'bytes32' }),
  TransferWithAuthorization: fields({ from: 'address', to: 'address', value: 'uint256', validAfter: 'uint256',
    validBefore: 'uint256', nonce: 'bytes32' })
};

export function typed(config, type, message) {
  const domain = type === 'TransferWithAuthorization'
    ? { name: config.name, version: '2', chainId: config.chainId, verifyingContract: config.asset }
    : { name: 'BoundPay Delegation', version: '1', chainId: config.chainId, verifyingContract: config.payer };
  return { domain, types: { [type]: schemas[type] }, primaryType: type, message };
}
export async function signed(account, config, type, message) {
  const signature = await account.signTypedData(typed(config, type, message));
  return { message, signature };
}
export async function authentic(address, config, type, envelope) {
  try {
    const { message, signature } = envelope;
    // Reject unsigned extra fields as well as missing fields.
    if (Object.keys(message).length !== schemas[type].length ||
        !schemas[type].every(f => Object.hasOwn(message, f.name))) return false;
    return await verifyTypedData({ ...typed(config, type, message), address, signature });
  } catch { return false; }
}
export function mandate(config, options = {}) {
  const { principal, agent, payer, merchant, asset, origin } = config;
  return { id: nonce(), principal, agent, payer, merchant, asset, origin, tools: 'transfer_summary,transfer_audit',
    perTx: 2000, budget: 2000, expires: now() + 1800, ...options };
}
