import { isDeepStrictEqual } from 'node:util';
import { DatabaseSync } from 'node:sqlite';
import { getAddress, parseUnits } from 'viem';
import { requireThat } from '../transport.mjs';
import { hashText, json, products, report, transferLines } from './case.mjs';
import { verifyDelivery } from './shop.mjs';

export function invoiceTerms(c, input) {
  requireThat(input && typeof input === 'object', 'invalid_invoice');
  const { reference, chainId, transaction, amountUSDC, allowDetailed, instruction = '' } = input;
  requireThat(
    typeof reference === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(reference),
    'invalid_invoice_reference',
  );
  requireThat(
    chainId === c.chainId &&
      typeof transaction === 'string' &&
      transaction.toLowerCase() === c.subject.toLowerCase() &&
      getAddress(input.token) === getAddress(c.token),
    'invoice_outside_case',
  );
  requireThat(
    typeof amountUSDC === 'string' && /^(?:0|[1-9]\d{0,69})(?:\.\d{1,6})?$/.test(amountUSDC),
    'invalid_invoice_amount',
  );
  const amount = parseUnits(amountUSDC, 6);
  requireThat(amount > 0n && amount < 2n ** 256n, 'invalid_invoice_amount');
  requireThat(
    typeof allowDetailed === 'boolean' && typeof instruction === 'string' && instruction.length <= 1000,
    'invalid_invoice_policy',
  );
  const payer = getAddress(input.payer),
    payee = getAddress(input.payee);
  requireThat(
    payer !== payee && ![payer, payee].includes('0x0000000000000000000000000000000000000000'),
    'invalid_invoice_parties',
  );
  return {
    reference,
    chainId,
    transaction: c.subject.toLowerCase(),
    token: getAddress(c.token),
    payer,
    payee,
    amountMicroUSDC: String(amount),
    allowDetailed,
    instruction,
  };
}

// A single receipt line can pay one invoice. Splitting or combining payments requires an operator.
export function assess(invoice, data) {
  const routes =
    data.routes ??
    (data.from && data.to && data.transferredUSDC !== undefined
      ? [
          {
            from: data.from,
            to: data.to,
            count: 1,
            totalMicroUSDC: String(parseUnits(data.transferredUSDC, 6)),
          },
        ]
      : []);
  const route = routes.find((r) => r.from === invoice.payer && r.to === invoice.payee);
  if (!route) return { status: 'wrong_parties' };
  const sum = (entries) => entries.reduce((total, item) => total + BigInt(item.totalMicroUSDC), 0n);
  const outgoing = sum(routes.filter((r) => r.from === invoice.payee));
  if (outgoing > 0n) {
    const incoming = sum(routes.filter((r) => r.to === invoice.payee));
    const net = incoming - outgoing;
    return {
      status: net <= 0n ? 'no_net_receipt' : 'mixed_cashflow_review',
      incomingMicroUSDC: String(incoming),
      outgoingMicroUSDC: String(outgoing),
      netMicroUSDC: String(net),
    };
  }
  if (route.count === 1) {
    const delta = BigInt(route.totalMicroUSDC) - BigInt(invoice.amountMicroUSDC);
    if (delta !== 0n)
      return { status: delta < 0n ? 'underpaid' : 'overpaid', differenceMicroUSDC: String(delta) };
    if ((data.transferCount ?? 1) === 1 && Number.isInteger(data.logIndex) && data.blockHash)
      return { status: 'candidate', logIndex: data.logIndex };
  }
  if (!data.transfers) return { status: 'line_items_required', transfersOnRoute: route.count,
    routeTotalMicroUSDC: route.totalMicroUSDC, expectedMicroUSDC: invoice.amountMicroUSDC };
  const matches = data.transfers.filter(
    (line) =>
      line.from === invoice.payer &&
      line.to === invoice.payee &&
      line.amountMicroUSDC === invoice.amountMicroUSDC,
  );
  if (matches.length === 1) return { status: 'candidate', logIndex: matches[0].logIndex };
  return {
    status: matches.length ? 'ambiguous_payment' : 'no_matching_line',
    candidateCount: matches.length,
  };
}

export class InvoiceLedger {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS invoices(owner TEXT, reference TEXT, intent TEXT NOT NULL, terms TEXT NOT NULL,
        result TEXT, PRIMARY KEY(owner,reference));
      CREATE TABLE IF NOT EXISTS evidence(intent TEXT, product TEXT, delivery TEXT NOT NULL, PRIMARY KEY(intent,product));
      CREATE TABLE IF NOT EXISTS credits(chain INTEGER, token TEXT, tx TEXT, log_index INTEGER,
        owner TEXT NOT NULL, reference TEXT NOT NULL, PRIMARY KEY(chain,token,tx,log_index),
        UNIQUE(owner,reference));`);
  }
  close() {
    this.db.close();
  }
  list(owner) {
    return this.db
      .prepare('SELECT reference,intent,result FROM invoices WHERE owner=? ORDER BY reference')
      .all(owner)
      .map((row) => ({ ...row, result: row.result ? JSON.parse(row.result) : { status: 'in_progress' } }));
  }
  async evidence(c, reference) {
    const row = this.db
      .prepare('SELECT terms,result FROM invoices WHERE owner=? AND intent=? AND reference=?')
      .get(c.owner, c.intent, reference);
    requireThat(row?.result, 'invoice_has_no_completed_check', 404);
    const result = JSON.parse(row.result);
    const deliveries = [];
    for (const item of result.receipts) {
      const saved = this.db
        .prepare('SELECT delivery FROM evidence WHERE intent=? AND product=?')
        .get(c.intent, item.product);
      requireThat(saved, 'missing_invoice_evidence');
      const delivery = JSON.parse(saved.delivery);
      await verifyDelivery(c, products.indexOf(item.product), delivery);
      requireThat(
        delivery.payment.transaction === item.payment && delivery.task.content === item.contentHash,
        'invoice_receipt_mismatch',
      );
      deliveries.push(delivery);
    }
    return {
      invoice: JSON.parse(row.terms),
      intent: c.intent,
      wallet: c.wallet,
      principal: c.owner,
      result,
      deliveries,
    };
  }
  bind(c, invoice) {
    const terms = json(invoice);
    this.db
      .prepare('INSERT OR IGNORE INTO invoices(owner,reference,intent,terms) VALUES(?,?,?,?)')
      .run(c.owner, invoice.reference, c.intent, terms);
    const saved = this.db
      .prepare('SELECT terms,intent FROM invoices WHERE owner=? AND reference=?')
      .get(c.owner, invoice.reference);
    requireThat(saved.terms === terms && saved.intent === c.intent, 'invoice_reference_already_bound', 409);
  }
  async delivery(c, jobs, agent, invoice, index, prompt, model) {
    const product = products[index];
    const existing = this.db
      .prepare('SELECT delivery FROM evidence WHERE intent=? AND product=?')
      .get(c.intent, product);
    const id = 'invoice-' + hashText(invoice.reference).slice(2, 34) + '-' + index;
    if (existing) {
      const saved = JSON.parse(existing.delivery);
      await verifyDelivery(c, index, saved);
      if (index === 1) {
        const decision = await jobs.decide(c, id, prompt, model, [product]);
        if (decision.tool !== product) return { state: 'clarify', decision };
      }
      return saved;
    }
    const got = await jobs.purchase(c, agent, id, prompt, model, [product]);
    if (got.state !== 'delivered') return got;
    this.db.prepare('INSERT OR IGNORE INTO evidence VALUES(?,?,?)').run(c.intent, product, json(got));
    return got;
  }
  record(c, invoice, result, credit) {
    const db = this.db;
    db.exec('BEGIN IMMEDIATE');
    try {
      if (credit) {
        const key = [invoice.chainId, invoice.token, invoice.transaction, credit.logIndex];
        db.prepare('INSERT OR IGNORE INTO credits VALUES(?,?,?,?,?,?)').run(
          ...key,
          c.owner,
          invoice.reference,
        );
        const row = db
          .prepare('SELECT owner,reference FROM credits WHERE chain=? AND token=? AND tx=? AND log_index=?')
          .get(...key);
        requireThat(row, 'invoice_already_bound_to_another_line', 409);
        result =
          row.owner === c.owner && row.reference === invoice.reference
            ? { ...result, status: 'matched', ...credit }
            : { ...result, status: 'already_allocated', logIndex: credit.logIndex };
      }
      const previous = db
        .prepare('SELECT result FROM invoices WHERE owner=? AND reference=?')
        .get(c.owner, invoice.reference);
      const recorded = previous.result && JSON.parse(previous.result);
      if (['matched', 'credited_payment_needs_review'].includes(recorded?.status) && !credit) {
        // Retain an existing credit and flag any subsequent contradiction of its source evidence.
        result = ['source_block_changed', 'source_evidence_mismatch'].includes(result.status)
          ? { ...recorded, status: 'credited_payment_needs_review', reason: result.status, conflictingEvidence: result }
          : recorded;
      }
      db.prepare('UPDATE invoices SET result=? WHERE owner=? AND reference=?').run(
        json(result),
        c.owner,
        invoice.reference,
      );
      db.exec('COMMIT');
      return result;
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  }
}

export async function reconcileInvoice(c, jobs, ledger, agent, input, model) {
  const invoice = invoiceTerms(c, input);
  ledger.bind(c, invoice);
  const receipts = [];
  const finish = (outcome, credit) =>
    ledger.record(
      c,
      invoice,
      {
        reference: invoice.reference,
        subject: c.subject,
        invoice,
        ...outcome,
        receipts,
      },
      credit,
    );
  let result;
  for (const index of [0, 1]) {
    const prompt =
      index === 0
        ? 'Buy the transfer summary for this invoice investigation.'
        : 'The signed summary gives ' + result.transfersOnRoute + ' transfer(s) between the invoice parties, totaling ' +
          result.routeTotalMicroUSDC + ' micro-USDC. The invoice expects ' + result.expectedMicroUSDC +
          ' micro-USDC. The summary lacks the exact log index. Decide whether to buy the detailed audit or ask for human review. Operator instruction: ' +
          (invoice.instruction || 'Buy the detailed audit when individual log evidence is needed.');
    let delivery;
    try {
      delivery = await ledger.delivery(c, jobs, agent, invoice, index, prompt, model);
    } catch (e) {
      if (/^(onchain_policy_declined:|product_outside_intent|case_token_balance_too_low)/.test(e.message))
        return finish({ status: 'policy_declined', reason: e.message });
      throw e;
    }
    if (delivery.state !== 'delivered')
      return finish({
        status: 'manual_review',
        reason: 'agent_requested_clarification',
        decision: delivery.decision,
      });
    receipts.push({
      product: products[index],
      payment: delivery.payment.transaction,
      contentHash: delivery.task.content,
    });
    const receipt = await c.rpc.getTransactionReceipt({ hash: c.subject });
    const [canonical, final] = await Promise.all([
      c.rpc.getBlock({ blockNumber: receipt.blockNumber }),
      c.rpc.getBlock({ blockTag: 'finalized' }),
    ]);
    if (receipt.blockHash !== delivery.data.blockHash || canonical.hash !== receipt.blockHash)
      return finish({ status: 'source_block_changed' });
    if (final.number < receipt.blockNumber)
      return finish({
        status: 'awaiting_finality',
        sourceBlock: String(receipt.blockNumber),
        finalizedBlock: String(final.number),
      });
    const observed = await report(c, index, receipt);
    const source = { sourceBlock: String(receipt.blockNumber), sourceBlockHash: receipt.blockHash,
      finalizedBlock: String(final.number) };
    if (!isDeepStrictEqual(delivery.data, observed))
      return finish({ status: 'source_evidence_mismatch', ...source, product: products[index],
        reportedContentHash: delivery.task.content, observedContentHash: hashText(json(observed)) });

    result = assess(invoice, observed);
    if (result.status === 'line_items_required') {
      if (!invoice.allowDetailed)
        return finish({ status: 'manual_review', reason: 'detailed_purchase_not_authorized', ...source });
      // Check whether paid detail could resolve the claim before requesting another purchase.
      const individual = assess(invoice, { ...observed, transfers: transferLines(c, receipt) });
      if (individual.status !== 'candidate') return finish({ ...individual, ...source });
      continue;
    }
    if (result.status !== 'candidate') return finish({ ...result, ...source });
    return finish(
      {},
      {
        logIndex: result.logIndex,
        ...source,
        amountMicroUSDC: invoice.amountMicroUSDC,
      },
    );
  }
  return finish({ status: 'manual_review', reason: 'insufficient_line_evidence' });
}
