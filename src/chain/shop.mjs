import { isDeepStrictEqual } from 'node:util';
import { concatHex, toHex, hashTypedData, verifyTypedData, isAddressEqual } from 'viem';
import {
  encodePaymentRequiredHeader,
  decodePaymentRequiredHeader,
  encodePaymentSignatureHeader,
  decodePaymentSignatureHeader,
  encodePaymentResponseHeader,
  decodePaymentResponseHeader,
} from '@x402/core/http';
import { listen, reply, requireThat } from '../transport.mjs';
import { typed } from '../signatures.mjs';
import { DeliveryArchive } from './deliveries.mjs';
import { findPayment, hashText, json, mined, policyDecline, products, proof, read, report, tokenAbi } from './case.mjs';

const accessTypes = {
  Delivery: [
    { name: 'task', type: 'bytes32' },
    { name: 'until', type: 'uint256' },
  ],
};
const receiptTypes = {
  TaskReceipt: [
    { name: 'task', type: 'bytes32' },
    { name: 'transaction', type: 'bytes32' },
    { name: 'content', type: 'bytes32' },
  ],
};
const domain = (c) => ({
  name: 'BoundPay Delivery',
  version: '1',
  chainId: c.chainId,
  verifyingContract: c.wallet,
});
function access(c, i, until) {
  return {
    domain: domain(c),
    types: accessTypes,
    primaryType: 'Delivery',
    message: { task: c.nonces[i], until },
  };
}
async function accessHeaders(c, i, agent) {
  const until = Math.floor(Date.now() / 1000) + 120;
  return {
    'x-delivery-until': String(until),
    'x-delivery-proof': await agent.signTypedData(access(c, i, until)),
  };
}
function taskReceipt(c, i, tx, data) {
  return {
    domain: domain(c),
    types: receiptTypes,
    primaryType: 'TaskReceipt',
    message: { task: c.nonces[i], transaction: tx, content: hashText(json(data)) },
  };
}
export function offer(c, i) {
  return {
    x402Version: 2,
    resource: { url: c.origin + '/cases/' + c.wallet + '/' + products[i], mimeType: 'application/json' },
    accepts: [
      {
        scheme: 'exact',
        network: 'eip155:' + c.chainId,
        asset: c.token,
        amount: String(c.fees[i]),
        payTo: c.merchant,
        maxTimeoutSeconds: 180,
        extra: { name: c.name, version: '2' },
      },
    ],
  };
}
export async function authorization(c, i, agent) {
  const block = await c.rpc.getBlock({ blockTag: 'latest' });
  const until = block.timestamp + 175n < c.expires ? block.timestamp + 175n : c.expires;
  const auth = {
    from: c.wallet,
    to: c.merchant,
    value: String(c.fees[i]),
    validAfter: '0',
    validBefore: String(until),
    nonce: c.nonces[i],
  };
  const data = typed(
    { chainId: c.chainId, asset: c.token, name: c.name },
    'TransferWithAuthorization',
    auth,
  );
  const signature = concatHex([
    toHex(i, { size: 1 }),
    toHex(until, { size: 32 }),
    await agent.signTypedData(data),
  ]);
  return { authorization: auth, signature };
}
export function serveCase(c, relayer, merchant, options) {
  return serveCases([c], relayer, merchant, options);
}

async function deliver(c, i, data, payment, archive, merchant, res, fault) {
  const signed = await archive.attest(c.nonces[i], payment.transaction, async () => {
    const fields = taskReceipt(c, i, payment.transaction, data);
    return { task: fields.message, attestation: await merchant.signTypedData(fields) };
  });
  const failure = fault?.(payment);
  if (failure === 'partial') {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1024' });
    res.write('{"data":', () => res.destroy());
    return;
  }
  if (failure) return res.destroy();
  const receipt = {
    success: true, transaction: payment.transaction, network: 'eip155:' + c.chainId, payer: c.wallet,
  };
  reply(res, 200, { data, payment, ...signed }, { 'payment-response': encodePaymentResponseHeader(receipt) });
}

export async function serveCases(cases, relayer, merchant, { afterSettlement, host, port, archivePath = ':memory:' } = {}) {
  requireThat(cases.length > 0, 'empty_merchant_catalog');
  const first = cases[0];
  const routes = new Map();
  for (const c of cases) {
    requireThat(isAddressEqual(merchant.address, c.merchant), 'wrong_merchant');
    requireThat(c.origin === first.origin && c.chainId === first.chainId && isAddressEqual(c.token, first.token),
      'incompatible_merchant_case');
    for (const [i] of products.entries()) {
      const path = new URL(offer(c, i).resource.url).pathname;
      requireThat(!routes.has(path), 'duplicate_merchant_case');
      routes.set(path, { c, i });
      routes.set(path + '/receipt', { c, i, receiptOnly: true });
    }
  }
  let tail = Promise.resolve();
  const archive = new DeliveryArchive(archivePath);
  const server = await listen(first.origin, async (req, res) => {
    const route = routes.get(req.url);
    requireThat(req.method === 'GET' && route, 'unknown_resource', 404);
    const { c, i, receiptOnly } = route;
    const quote = offer(c, i);
    if (!receiptOnly && !req.headers['payment-signature'])
      return reply(res, 402, quote, { 'payment-required': encodePaymentRequiredHeader(quote) });
    const until = Number(req.headers['x-delivery-until']);
    const clock = Math.floor(Date.now() / 1000);
    requireThat(
      Number.isSafeInteger(until) &&
        until >= clock &&
        until <= clock + 180 &&
        (await verifyTypedData({
          ...access(c, i, until),
          address: c.agent,
          signature: req.headers['x-delivery-proof'],
        }).catch(() => false)),
      'invalid_delivery_proof',
      403,
    );
    if (receiptOnly) {
      const prior = await findPayment(c, i);
      requireThat(prior, 'no_confirmed_payment', 409);
      const data = await archive.prepare(c.nonces[i], () => {
        requireThat(false, 'paid_delivery_needs_archive_restore', 409);
      });
      return deliver(c, i, data, { ...prior, recovered: true }, archive, merchant, res);
    }
    let payload;
    try {
      payload = decodePaymentSignatureHeader(req.headers['payment-signature']);
    } catch {
      requireThat(false, 'invalid_payment_header', 400);
    }
    requireThat(
      payload.x402Version === 2 &&
        isDeepStrictEqual(payload.accepted, quote.accepts[0]) &&
        isDeepStrictEqual(payload.resource, quote.resource),
      'quote_changed',
      402,
    );
    requireThat(
      payload.payload?.authorization && typeof payload.payload.signature === 'string',
      'invalid_payment_body',
      400,
    );
    const { authorization: a, signature } = payload.payload;
    requireThat(
      a.from === c.wallet &&
        a.to === c.merchant &&
        a.value === String(c.fees[i]) &&
        a.nonce === c.nonces[i] &&
        a.validAfter === '0',
      'wrong_task_payment',
      402,
    );
    // Obtain the immutable, paid-for content before risking a transfer.
    const data = await archive.prepare(c.nonces[i], async () => {
      if ((archivePath !== ':memory:' || c.version === 2) && await findPayment(c, i)) {
        requireThat(false, 'paid_delivery_needs_archive_restore', 409);
      }
      return report(c, i);
    });
    const settle = async () => {
      const prior = await findPayment(c, i);
      if (prior) return { ...prior, recovered: true };
      const sourceBlock = await c.rpc.getBlock({ blockNumber: BigInt(data.block) });
      requireThat(sourceBlock.hash === data.blockHash, 'source_snapshot_changed', 409);
      const digest = hashTypedData(
        typed({ chainId: c.chainId, asset: c.token, name: c.name }, 'TransferWithAuthorization', a),
      );
      if (await read(c.rpc, c.wallet, 'isValidSignature', [digest, signature]) !== '0x1626ba7e') {
        // A different relay may have settled between the first lookup and the signature check.
        const confirmed = await findPayment(c, i);
        if (confirmed) return { ...confirmed, recovered: true };
        requireThat(false, 'onchain_policy_declined:' + await policyDecline(c, i), 403);
      }
      const balance = await c.rpc.readContract({
        address: c.token, abi: tokenAbi, functionName: 'balanceOf', args: [c.wallet],
      });
      if (balance < c.fees[i]) {
        const confirmed = await findPayment(c, i);
        if (confirmed) return { ...confirmed, recovered: true };
        requireThat(false, 'case_token_balance_too_low', 409);
      }
      const { request } = await c.rpc.simulateContract({
        address: c.token,
        abi: tokenAbi,
        functionName: 'transferWithAuthorization',
        args: [a.from, a.to, BigInt(a.value), 0n, BigInt(a.validBefore), a.nonce, signature],
        account: relayer.account,
      });
      const tx = await relayer.writeContract(request);
      await mined(c.rpc, tx);
      return { ...(await proof(c, i, tx)), recovered: false };
    };
    // Serialize local gas nonces. The token also consumes a unique business nonce across processes.
    const job = tail.then(settle);
    tail = job.catch(() => {});
    const payment = await job;
    return deliver(c, i, data, payment, archive, merchant, res, afterSettlement);
  }, { host, port }).catch(error => { archive.close(); throw error; });
  server.once('close', () => archive.close());
  return server;
}
// A reader with the manifest and a saved receipt can verify delivery without a signing key.
export async function verifyDelivery(c, i, result) {
  const settlement = await proof(c, i, result.payment.transaction);
  requireThat(result.payment.block === settlement.block && result.payment.blockHash === settlement.blockHash,
    'settlement_block_mismatch', 502);
  await verifySignedDelivery(c, i, result);
  return settlement;
}

export async function verifySignedDelivery(c, i, result) {
  const fields = taskReceipt(c, i, result.payment.transaction, result.data);
  requireThat(
    isDeepStrictEqual(fields.message, result.task) &&
      (await verifyTypedData({ ...fields, address: c.merchant, signature: result.attestation })) &&
      result.data.subjectTransaction === c.subject &&
      result.data.report === products[i],
    'wrong_delivery',
    502,
  );
}
export async function restoreDelivery(c, saved, archive) {
  const index = products.indexOf(saved.data?.report);
  requireThat(index >= 0, 'unknown_saved_product');
  const payment = await verifyDelivery(c, index, saved);
  const data = await archive.prepare(c.nonces[index], () => saved.data);
  requireThat(isDeepStrictEqual(data, saved.data) && hashText(json(data)) === saved.task.content,
    'stored_product_differs', 409);
  await archive.attest(c.nonces[index], payment.transaction, () => ({ task: saved.task, attestation: saved.attestation }));
  return { restored: products[index], transaction: payment.transaction };
}
// Repeat the same business task even after a crash. A new deadline never changes its token nonce.
export async function buyReport(c, i, agent, { attempts = 3, onAttempt } = {}) {
  const expected = offer(c, i);
  const url = expected.resource.url;
  const get = (headers = {}) =>
    fetch(url, { headers, redirect: 'error', signal: AbortSignal.timeout(90000) });
  requireThat(Number.isSafeInteger(attempts) && attempts > 0, 'invalid_attempt_limit');
  for (let attempt = 1; attempt <= attempts; attempt++) {
    onAttempt?.(attempt);
    let challenge;
    try {
      challenge = await get();
    } catch (error) {
      if (attempt === attempts) throw error;
      continue;
    }
    await challenge.body?.cancel();
    if (challenge.status >= 500 && attempt < attempts) continue;
    requireThat(
      challenge.status === 402 &&
        isDeepStrictEqual(decodePaymentRequiredHeader(challenge.headers.get('payment-required')), expected),
      'untrusted_quote',
    );
    // Refresh the short expiration; the on-chain business nonce stays fixed.
    const payload = {
      x402Version: 2,
      resource: expected.resource,
      accepted: expected.accepts[0],
      payload: await authorization(c, i, agent),
    };
    const headers = {
      'payment-signature': encodePaymentSignatureHeader(payload),
      ...await accessHeaders(c, i, agent),
    };
    let r, result;
    try {
      r = await get(headers);
      result = await r.json();
    } catch (error) {
      if (attempt === attempts) throw error;
      continue;
    }
    if (r.status >= 500 && attempt < attempts) continue;
    if (r.status !== 200) throw Error(result.error || 'payment_pending');
    const receipt = decodePaymentResponseHeader(r.headers.get('payment-response'));
    requireThat(
      receipt.success &&
        receipt.network === expected.accepts[0].network &&
        receipt.payer === c.wallet &&
        receipt.transaction === result.payment.transaction,
      'wrong_receipt',
      502,
    );
    await verifyDelivery(c, i, result);
    return { ...result, attempts: attempt };
  }
}

export async function recoverReport(c, i, agent) {
  requireThat(products[i], 'unknown_saved_product');
  const response = await fetch(offer(c, i).resource.url + '/receipt', {
    headers: await accessHeaders(c, i, agent), redirect: 'error', signal: AbortSignal.timeout(90000),
  });
  const result = await response.json();
  requireThat(response.ok, result.error || 'recovery_failed', response.status);
  await verifyDelivery(c, i, result);
  requireThat(result.payment.recovered === true, 'invalid_recovery_receipt', 502);
  return { ...result, attempts: 1 };
}
