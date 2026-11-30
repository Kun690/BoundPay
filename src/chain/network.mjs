import { createPublicClient, createWalletClient, custom, http, getContractAddress } from 'viem';
import { baseSepolia, hardhat } from 'viem/chains';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { artifacts } from './artifacts.mjs';
import { hashText, mined, openCase, tokenAbi, walletAbi, walletArtifact } from './case.mjs';
export function clients(chain, transport) {
  const rpc = createPublicClient({ chain, transport, pollingInterval: 250, cacheTime: 0 });
  return { rpc, wallet: (account) => createWalletClient({ account, chain, transport }) };
}
export function sepolia() {
  return clients(
    baseSepolia,
    http(process.env.BASE_SEPOLIA_RPC || 'https://sepolia.base.org', { timeout: 15000 }),
  );
}
export async function deployCase(net, owner, terms, fees, origin, onBroadcast, version = 1) {
  const client = net.wallet(owner);
  const nonce = await net.rpc.getTransactionCount({ address: owner.address, blockTag: 'pending' });
  const wallet = getContractAddress({ from: owner.address, nonce: BigInt(nonce) });
  const hash = await client.deployContract({ ...walletArtifact(version), args: [terms, fees], nonce });
  onBroadcast?.({ wallet, hash });
  const r = await mined(net.rpc, hash);
  return {
    wallet: r.contractAddress,
    origin,
    chainId: await net.rpc.getChainId(),
    startBlock: String(r.blockNumber),
    deployment: hash,
    ...(version === 2 ? { version } : {}),
  };
}
export function caseTerms(agent, merchant, token, chainId, subjectTx, origin, expires) {
  return {
    agent,
    merchant,
    token,
    sourceChain: BigInt(chainId),
    subjectTx,
    service: hashText(origin),
    expires,
    hardLimit: 6000n,
    perCall: 5000n,
    initial: 1000n,
    afterSummary: 5000n,
    allowedProducts: 3,
  };
}
export async function localLab(origin, overrides = {}, { batchAmounts, version = 1, fundAmount = 10000n } = {}) {
  const { network } = await import('hardhat');
  const { provider } = await network.create('lab');
  const net = clients(hardhat, custom(provider));
  const fresh = () => privateKeyToAccount(generatePrivateKey());
  const owner = fresh(),
    agent = fresh(),
    merchant = fresh();
  for (const address of [owner.address, merchant.address])
    await provider.request({method:'hardhat_setBalance',params:[address,'0x1000000000000000000']});
  const admin = net.wallet(owner);
  const token = (await mined(net.rpc, await admin.deployContract(artifacts().LabDollar)))
    .contractAddress;
  const transfer = (to, amount) =>
    admin.writeContract({ address: token, abi: tokenAbi, functionName: 'transfer', args: [to, amount] });
  const subject = batchAmounts
    ? await admin.writeContract({ address: token, abi: artifacts().LabDollar.abi,
        functionName: 'batchTransfer', args: [agent.address, batchAmounts] })
    : await transfer(agent.address, 12500000n);
  await mined(net.rpc, subject);
  const clock = (await net.rpc.getBlock()).timestamp;
  const terms = {
    ...caseTerms(agent.address, merchant.address, token, 31337, subject, origin, clock + 3600n),
    ...overrides,
  };
  const manifest = await deployCase(net, owner, terms, [1000n, 5000n], origin, undefined, version);
  await mined(net.rpc, await transfer(manifest.wallet, fundAmount));
  return {
    ...net,
    provider,
    owner,
    agent,
    merchant,
    terms,
    manifest,
    c: await openCase(net.rpc, manifest),
    policy: (functionName, args = []) =>
      admin.writeContract({ address: manifest.wallet, abi: walletAbi(), functionName, args }),
  };
}
