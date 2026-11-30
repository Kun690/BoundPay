import { isDeepStrictEqual } from 'node:util';
import { isAddressEqual } from 'viem';
import { requireThat } from '../transport.mjs';
import { report, transferLines } from './case.mjs';
import { assess, invoiceTerms } from './invoices.mjs';
import { verifyDelivery } from './shop.mjs';

async function verifiedSummary(c, delivery) {
  requireThat(c.version === 2, 'summary_acceptance_requires_v2');
  requireThat(
    delivery?.data?.chainId === c.chainId && isAddressEqual(delivery.data.tokenContract, c.token),
    'wrong_delivery',
  );
  const [payment, source] = await Promise.all([
    verifyDelivery(c, 0, delivery),
    c.rpc.getTransactionReceipt({ hash: c.subject }),
  ]);
  const [canonical, sourceBlock, finalized] = await Promise.all([
    c.rpc.getBlock({ blockNumber: BigInt(payment.block) }),
    c.rpc.getBlock({ blockNumber: source.blockNumber }),
    c.rpc.getBlock({ blockTag: 'finalized' }),
  ]);
  requireThat(canonical.hash === payment.blockHash, 'settlement_block_mismatch', 409);
  requireThat(sourceBlock.hash === source.blockHash, 'source_block_mismatch', 409);
  requireThat(finalized.number >= source.blockNumber, 'source_awaiting_finality', 409);
  requireThat(finalized.number >= canonical.number, 'settlement_awaiting_finality', 409);
  const observed = await report(c, 0, source);
  requireThat(isDeepStrictEqual(observed, delivery.data), 'summary_source_evidence_mismatch', 409);
  const params = [delivery.task.task, payment.transaction, delivery.task.content, delivery.attestation];
  return { params, observed, source };
}

export async function summaryAcceptance(c, delivery) {
  return (await verifiedSummary(c, delivery)).params;
}

export function invoiceReviewTerms(c, input) {
  const invoice = invoiceTerms(c, input);
  const { requireSignedDetail = false, maxReportFeeBps } = input;
  requireThat(typeof requireSignedDetail === 'boolean' && (!requireSignedDetail || invoice.allowDetailed),
    'invalid_signed_detail_policy');
  requireThat(maxReportFeeBps === undefined ||
    (Number.isInteger(maxReportFeeBps) && maxReportFeeBps >= 0 && maxReportFeeBps <= 10000),
    'invalid_report_fee_bps');
  return { ...invoice, requireSignedDetail, ...(maxReportFeeBps !== undefined && { maxReportFeeBps }) };
}

function feeCeiling(invoice, hardLimit) {
  const proportional = BigInt(invoice.amountMicroUSDC) * BigInt(invoice.maxReportFeeBps) / 10000n;
  return proportional < hardLimit ? proportional : BigInt(hardLimit);
}

// Bound the deployed wallet as well as the owner's decision to accept the report.
export function invoiceBudgetLimits(terms, invoice, summaryFee) {
  if (invoice?.maxReportFeeBps === undefined) return {};
  const hardLimit = feeCeiling(invoice, terms.hardLimit);
  requireThat(hardLimit >= summaryFee, 'summary_exceeds_invoice_fee_budget');
  return { hardLimit, initial: terms.initial < hardLimit ? BigInt(terms.initial) : hardLimit };
}

export async function invoiceSummaryAcceptance(c, delivery, invoice) {
  requireThat(c.allowedProducts === 3 && invoice.chainId === c.chainId &&
    invoice.transaction === c.subject.toLowerCase() && isAddressEqual(invoice.token, c.token),
    'invoice_outside_case');
  const { params, observed, source } = await verifiedSummary(c, delivery);
  const summary = assess(invoice, observed);
  const full = summary.status === 'line_items_required'
    ? assess(invoice, { ...observed, transfers: transferLines(c, source) })
    : summary;
  const common = { reference: invoice.reference, sourceBlock: observed.block,
    sourceBlockHash: observed.blockHash, summary, verifiedFinding: full };
  if (full.status !== 'candidate')
    return { decision: { ...common, outcome: 'hold', reason: full.status } };
  if (summary.status === 'candidate')
    return { decision: { ...common, outcome: 'hold', reason: 'signed_summary_identifies_payment' } };
  if (!invoice.allowDetailed || !invoice.requireSignedDetail)
    return { decision: { ...common, outcome: 'hold', reason: 'chain_receipt_identifies_payment' } };
  if (invoice.maxReportFeeBps !== undefined) {
    const ceiling = feeCeiling(invoice, c.hardLimit);
    const [summaryFee, detailFee] = c.fees;
    common.feeBudget = { maxReportFeeBps: invoice.maxReportFeeBps,
      matchedMicroUSDC: invoice.amountMicroUSDC, ceilingMicroUSDC: String(ceiling),
      summaryFeeMicroUSDC: String(summaryFee), detailFeeMicroUSDC: String(detailFee),
      remainingAfterSummaryMicroUSDC: String(ceiling > summaryFee ? ceiling - summaryFee : 0n) };
    if (summaryFee + detailFee > ceiling)
      return { decision: { ...common, outcome: 'hold', reason: 'detail_exceeds_invoice_fee_budget' } };
  }
  return { params, decision: { ...common, outcome: 'accept', reason: 'signed_detail_required' } };
}
