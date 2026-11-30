import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { reports } from './reports.mjs';

export const catalog = {
  transfer_summary: { path: '/api/transfer_summary', amount: '1000', data: reports.transfer_summary },
  transfer_audit: { path: '/api/transfer_audit', amount: '5000', data: reports.transfer_audit }
};
export const modes = {
  local: { chainId: 31337, asset: '0x0000000000000000000000000000000000000001', name: 'Lab USDC' },
  sepolia: { chainId: 84532, asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e', name: 'USDC' }
};

export function writeJson(file, data, flag = 'w') {
  writeFileSync(file, JSON.stringify(data, null, 2) + '\n', { mode: 0o600, flag });
}
export function readJson(file) { return JSON.parse(readFileSync(file, 'utf8')); }
export function account(dir, role) { return privateKeyToAccount(readJson(join(dir, role, 'key.json')).key); }

// Resuming a partially created workspace preserves every existing wallet.
export function initialize(dir, mode, merchantPort = 4402, brokerPort = 4403) {
  if (!Object.hasOwn(modes, mode)) throw Error('Choose local or sepolia');
  const configFile = join(dir, 'public.json');
  if (existsSync(configFile)) {
    const config = readJson(configFile);
    if (config.mode !== mode) throw Error('Workspace mode mismatch');
    return config;
  }
  const addresses = {};
  for (const role of ['principal', 'agent', 'payer', 'merchant']) {
    const roleDir = join(dir, role);
    mkdirSync(roleDir, { recursive: true, mode: 0o700 });
    const file = join(roleDir, 'key.json');
    if (!existsSync(file)) writeJson(file, { key: generatePrivateKey() }, 'wx');
    addresses[role] = account(dir, role).address;
  }
  const config = { mode, ...modes[mode], ...addresses, origin: 'http://127.0.0.1:' + merchantPort,
    broker: 'http://127.0.0.1:' + brokerPort };
  writeJson(configFile, config, 'wx');
  return config;
}
