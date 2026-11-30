import { existsSync, mkdirSync, linkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  keccak256,
  parseEther,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { sepolia, caseTerms } from './network.mjs';
import { audit, hashText, json, mined, openCase, products, report, tokenAbi, walletAbi, walletArtifact } from './case.mjs';
import { invoiceBudgetLimits, invoiceReviewTerms, invoiceSummaryAcceptance, summaryAcceptance } from './acceptance.mjs';
import { JobBook } from './jobs.mjs';
import { InvoiceLedger, reconcileInvoice } from './invoices.mjs';
import { serveCases, restoreDelivery } from './shop.mjs';
import { DeliveryArchive } from './deliveries.mjs';
import { modes, readJson } from '../config.mjs';
import { sourceTransfer } from '../reports.mjs';
import { signed, nonce } from '../signatures.mjs';

const [command, ...args] = process.argv.slice(2);
const dir = process.env.CASE_DIR || '.boundpay/case-sepolia';
const manifestFile = join(dir, 'manifest.json');
const planFile = join(dir, 'plan.json');
const root = '.boundpay/sepolia';
const config = readJson(join(root, 'public.json'));
const net = sepolia();
function role(name) {
  const path = process.env['CASE_' + name.toUpperCase() + '_KEY_FILE'] || join(root, name, 'key.json');
  const signer = privateKeyToAccount(readJson(path).key);
  if (getAddress(signer.address) !== getAddress(config[name]))
    throw Error('Unexpected ' + name + ' key');
  return signer;
}
// Publish a complete checkpoint exclusively, including across two local invocations.
function createOnce(file, value) {
  const temp = file + '.' + randomUUID();
  writeFileSync(temp, json(value), { mode: 0o600, flag: 'wx' });
  try {
    linkSync(temp, file);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  } finally {
    unlinkSync(temp);
  }
  return readJson(file);
}
async function onceTx(label, signer, build) {
  const file = join(dir, label + '.json');
  if (!existsSync(file)) {
    const client = net.wallet(signer);
    const tx = await client.prepareTransactionRequest(await build());
    if (tx.gas * tx.maxFeePerGas > parseEther('0.001'))
      throw Error('Gas estimate above case deployment allowance');
    const raw = await signer.signTransaction({ ...tx, chainId: 84532 });
    createOnce(file, { raw, hash: keccak256(raw), nonce: tx.nonce });
  }
  const journal = readJson(file);
  if (!(await net.rpc.getTransaction({ hash: journal.hash }).catch(() => null))) {
    try {
      await net.rpc.sendRawTransaction({ serializedTransaction: journal.raw });
    } catch (e) {
      if (!(await net.rpc.getTransaction({ hash: journal.hash }).catch(() => null))) throw e;
    }
  }
  return mined(net.rpc, journal.hash);
}
async function deploy() {
  if (args.length > 3) throw Error('Use deploy [SUBJECT_HASH] [POLICY.json] [INVOICE.json]');
  const owner = role('principal');
  const subject = args[0] || sourceTransfer.transaction;
  const origin = new URL(process.env.CASE_ORIGIN || 'http://127.0.0.1:4702').origin;
  const policy=args[1] ? readJson(args[1]) : {};
  const fields=['hardLimit','perCall','initial','afterSummary','allowedProducts'];
  if(!policy || Array.isArray(policy) || typeof policy!=='object' ||
    Object.entries(policy).some(([k,v])=>!fields.includes(k)||!Number.isSafeInteger(v)||v<0))
    throw Error('Invalid policy file: expected nonnegative integer micro-USDC limits and product mask');
  const invoice = args[2] ? invoiceReviewTerms({
    chainId: 84532, subject, token: modes.sepolia.asset,
  }, readJson(args[2])) : undefined;
  if (invoice && (policy.allowedProducts ?? 3) !== 3)
    throw Error('Invoice review requires a two-product wallet');
  const clock = (await net.rpc.getBlock()).timestamp;
  const fees = [1000n, 5000n];
  const terms = caseTerms(config.agent, config.merchant, modes.sepolia.asset, 84532,
    subject, origin, clock + 7n * 86400n);
  Object.assign(terms, policy);
  Object.assign(terms, invoiceBudgetLimits(terms, invoice, fees[0]));
  const plan = createOnce(planFile, { subject, origin, policy, invoice, version: 2 });
  const version = plan.version ?? 1;
  if (plan.subject !== subject || plan.origin !== origin || fields.some(k=>plan.policy?.[k]!==policy[k]) ||
    json(plan.invoice) !== json(invoice))
    throw Error('A different case requires its own CASE_DIR');
  // Reject unsupported subjects before spending deployment gas.
  await report({ rpc: net.rpc, token: modes.sepolia.asset, subject, chainId: 84532 }, 0);
  const r = await onceTx('deploy', owner, async () => {
    return { data: encodeDeployData({ ...walletArtifact(version), args: [terms, fees] }) };
  });
  if (!r.contractAddress) throw Error('Missing deployment address');
  return createOnce(manifestFile, {
    chainId: 84532,
    wallet: getAddress(r.contractAddress),
    origin,
    startBlock: String(r.blockNumber),
    deployment: r.transactionHash,
    ...(invoice && { invoiceTermsHash: hashText(json(invoice)) }),
    ...(version === 2 ? { version } : {}),
  });
}
async function main() {
  if (command === 'disputes' && args[0] === '--offline') {
    const jobs = new JobBook(join(dir, 'orders.sqlite'));
    try { return jobs.fulfillments(readJson(manifestFile)); } finally { jobs.db.close(); }
  }
  if ((await net.rpc.getChainId()) !== 84532) throw Error('Expected Base Sepolia');
  if (command === 'deploy') {
    mkdirSync(dir, { recursive: true });
    return deploy();
  }
  const manifest = readJson(manifestFile);
  const c = await openCase(net.rpc, manifest);
  if (
    c.owner !== config.principal ||
    c.token.toLowerCase() !== modes.sepolia.asset.toLowerCase() ||
    c.agent !== config.agent ||
    c.merchant !== config.merchant
  )
    throw Error('Case identity mismatch');
  if (command === 'fund') {
    const owner = role('principal');
    const transfer = await onceTx('deposit', owner, async () => {
      const payer = role('payer');
      const a = {
        from: payer.address,
        to: c.wallet,
        value: String(c.hardLimit),
        validAfter: '0',
        validBefore: String(c.expires),
        nonce: nonce(),
      };
      const { signature } = await signed(
        payer,
        { chainId: 84532, asset: c.token, name: c.name },
        'TransferWithAuthorization',
        a,
      );
      return {
        to: c.token,
        data: encodeFunctionData({
          abi: tokenAbi,
          functionName: 'transferWithAuthorization',
          args: [a.from, a.to, c.hardLimit, 0n, c.expires, a.nonce, signature],
        }),
      };
    });
    // Gas for this case's merchant-side settlement relay; separate from delegated USDC.
    const relay = await onceTx('relay-gas', owner, async () => ({
      to: c.merchant,
      value: parseEther('0.00005'),
    }));
    return { deposit: transfer.transactionHash, relayGas: relay.transactionHash };
  }
  if (command === 'restore-delivery') {
    const saved = readJson(args[0]);
    const archive = new DeliveryArchive(process.env.CASE_DELIVERY_DB || join(dir, 'deliveries.sqlite'));
    try { return await restoreDelivery(c, saved, archive); } finally { archive.close(); }
  }
  if (command === 'accept-summary') {
    if (args.length !== 1) throw Error('Use accept-summary DELIVERY.json');
    const delivery = readJson(args[0]);
    const invoice = existsSync(planFile) ? readJson(planFile).invoice : undefined;
    if (manifest.invoiceTermsHash && (!invoice || hashText(json(invoice)) !== manifest.invoiceTermsHash))
      throw Error('Invoice terms differ from the deployment manifest');
    const { params, decision } = invoice
      ? await invoiceSummaryAcceptance(c, delivery, invoice)
      : { params: await summaryAcceptance(c, delivery) };
    if (!params) {
      const state = await audit(c);
      return { decision, alreadyAccepted: state.lifecycle.some(e => e.event === 'SummaryAccepted'),
        spent: state.spent, available: state.available };
    }
    const receipt = await onceTx('summary-acceptance', role('principal'), async () => ({
      to: c.wallet,
      data: encodeFunctionData({ abi: walletAbi(c.version), functionName: 'acceptSummary', args: params }),
    }));
    const state = await audit(c, receipt.blockNumber);
    if (!state.lifecycle.some(e => e.event === 'SummaryAccepted' && e.fields.payment === params[1] && e.fields.content === params[2]))
      throw Error('Acceptance does not match this delivery');
    return { transaction: receipt.transactionHash, payment: params[1], content: params[2],
      ...(decision && { decision, spent: state.spent, available: state.available }) };
  }
  if (command === 'serve') {
    const merchant = role('merchant');
    const additional = await Promise.all(args.map(file => openCase(net.rpc, readJson(file))));
    await serveCases([c, ...additional], net.wallet(merchant), merchant, {
      archivePath: process.env.CASE_DELIVERY_DB || join(dir, 'deliveries.sqlite'),
      host: process.env.CASE_LISTEN_HOST,
      port: process.env.CASE_LISTEN_PORT,
    });
    return { listening: c.origin, cases: [c, ...additional].map(item => item.wallet) };
  }
  if (['review', 'revoke', 'withdraw'].includes(command)) {
    const owner = role('principal');
    const method = command;
    if (method === 'revoke') {
      const receipt = await onceTx('revocation', owner, async () => ({
        to: c.wallet, data: encodeFunctionData({ abi: walletAbi(c.version), functionName: 'revoke' }),
      }));
      return { transaction: receipt.transactionHash };
    }
    if (method !== 'revoke' && (args.length !== 1 || !/^[0-9]+$/.test(args[0]))) {
      throw Error('Expected an integer amount in micro-USDC');
    }
    const params = [BigInt(args[0])];
    const { request } = await net.rpc.simulateContract({
      address: c.wallet,
      abi: walletAbi(),
      functionName: method,
      args: params,
      account: owner,
    });
    return {
      transaction: (await mined(net.rpc, await net.wallet(owner).writeContract(request)))
        .transactionHash,
    };
  }
  if (['invoices', 'invoice-evidence', 'check-invoice'].includes(command)) {
    const ledger = new InvoiceLedger(process.env.CASE_INVOICE_DB || '.boundpay/invoices.sqlite');
    try {
      if (command === 'invoices') return ledger.list(c.owner);
      if (command === 'invoice-evidence') return await ledger.evidence(c, args[0]);
      if (args.length !== 1) throw Error('Use check-invoice INVOICE.json');
      const jobs = new JobBook(join(dir, 'orders.sqlite'));
      try {
        return await reconcileInvoice(c, jobs, ledger, role('agent'), readJson(args[0]), process.env.OLLAMA_MODEL);
      } finally { jobs.db.close(); }
    } finally { ledger.close(); }
  }
  const jobs = new JobBook(join(dir, 'orders.sqlite'));
  try {
    if (command === 'audit') return { ...(await audit(c)), localHistory: jobs.history(c), fulfillment: jobs.fulfillments(c) };
    if (command === 'disputes') return await jobs.disputes(c);
    if (command === 'recover') return await jobs.recover(c, products.indexOf(args[0]), role('agent'));
    if (command === 'buy')
      return await jobs.purchase(
        c,
        role('agent'),
        args[0],
        args.slice(1).join(' '),
        process.env.OLLAMA_MODEL,
      );
    throw Error('Use deploy, fund, serve, check-invoice FILE, invoices, buy, disputes, recover, accept-summary, review, revoke, withdraw or audit');
  } finally {
    jobs.db.close();
  }
}
try {
  console.log(json(await main()));
} catch (e) {
  console.error(e.shortMessage || e.message);
  process.exitCode = 1;
}
