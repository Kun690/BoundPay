import { createHash } from 'node:crypto';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { financeReport, usdc } from '../src/finance.mjs';

const { values } = parseArgs({
  options: {
    invoices: { type: 'string', default: 'evidence/commercial/invoice-demo-run.json' },
    policy: { type: 'string', default: 'evidence/commercial/chain-demo-run.json' },
    workflow: { type: 'string', multiple: true, default: [] },
    case: { type: 'string', multiple: true, default: [] },
    out: { type: 'string', default: '.boundpay/finance' },
  },
});
function input(path) {
  const bytes = readFileSync(path);
  return {
    data: JSON.parse(bytes.toString('utf8')),
    source: { file: basename(path), sha256: createHash('sha256').update(bytes).digest('hex') },
  };
}
const esc = (value) =>
  String(value ?? '—')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
const table = (headers, rows) =>
  '<div class="scroll"><table><thead><tr>' +
  headers.map((s) => '<th scope="col">' + esc(s) + '</th>').join('') +
  '</tr></thead><tbody>' +
  rows.map((row) => '<tr>' + row.map((s) => '<td>' + esc(s) + '</td>').join('') + '</tr>').join('') +
  '</tbody></table></div>';
const status = {
  matched: '已核销',
  underpaid: '少付',
  overpaid: '多付',
  manual_review: '人工复核',
  source_evidence_mismatch: '商户报告与链上流水冲突',
  credited_payment_needs_review: '已核销流水待复核',
  ambiguous_payment: '多笔同额，归属待核',
  no_matching_line: '无匹配流水',
  already_allocated: '已被认领',
  awaiting_delivery: '已付待交付',
};
const amountSource = { invoice: '原始发票', allocation_snapshot: '核销快照', difference_snapshot: '由差额推算' };
const events = {
  review: '首次复核',
  invoice: '发票核对',
  restart: '重启后复查',
  duplicate: '重复认领',
  additional: '后续发票',
};
const product = (p) => (p === 'transfer_summary' ? '摘要' : '详细审计');

function caseCard(c) {
  const invoiceRows = c.actions?.map((a) => [
    a.reference,
    events[a.event],
    status[a.status] ?? a.status,
    a.expectedUSDC,
    amountSource[a.expectedSource],
    a.receivedUSDC,
    a.differenceMicroUSDC == null ? null : usdc(a.differenceMicroUSDC),
    a.logIndex,
    usdc(a.firstUseMicroUSDC),
    a.payments.join('\n'),
  ]);
  const recovery = c.recovery;
  const dispute = c.dispute;
  const detail = invoiceRows
    ? table(
        [
          '单据',
          '操作',
          '结果',
          '应收 USDC',
          '应收来源',
          '实收 USDC',
          '实收 − 应收',
          '流水日志索引',
          '首次引用费用 USDC',
          '引用的服务费交易',
        ],
        invoiceRows,
      )
    : dispute
      ? table(['原付款', '丢失回复数', '补取新增费用 USDC', '验收前可用 USDC', '验收后可用 USDC', '验收交易', '验收 gas'], [
          [dispute.transaction, dispute.attempts, usdc(dispute.additionalFeeMicroUSDC),
            usdc(dispute.availableBefore), usdc(dispute.availableAfter), dispute.acceptance, dispute.gasUsed],
        ])
    : c.deliveryChecks?.length
      ? table(['待核查商品', '任务 nonce', '采购尝试', '状态'], c.deliveryChecks.map(d => [
          product(d.product), d.nonce, d.attempts,
          ({ checking: '待核实', awaiting_delivery: '已付待交付', unsettled: '暂未发现扣款' })[d.state] ?? d.state,
        ]))
    : !recovery ? '' : '<p>摘要交付尝试 ' +
      esc(recovery.attempts) +
      ' 次，摘要阶段累计扣费 ' +
      esc(usdc(recovery.afterSummarySpent)) +
      ' USDC，重试新增费用 ' +
      esc(usdc(recovery.retryExtraMicroUSDC)) +
      ' USDC。撤销后取回的摘要仍对应原付款。</p>' +
      table(
        ['原付款交易', '撤销后取回的交易', '初始可用额度 USDC', '摘要后可用额度 USDC'],
        [
          [
            recovery.original,
            recovery.retrieved,
            usdc(recovery.initialAvailable),
            usdc(recovery.afterSummaryAvailable),
          ],
        ],
      ) +
      table(
        ['预算事件', '区块', '交易'],
        recovery.lifecycle.map((e) => [e.event, e.block, e.transaction]),
      ) +
      table(
        ['受阻订单', '策略拒绝原因'],
        recovery.decisions.map((d) => [d.order, d.detail]),
      );
  return (
    '<section class="card"><h2>' +
    esc(c.label) +
    '</h2>' +
    '<p>案例总费用 <strong>' +
    esc(usdc(c.spentMicroUSDC)) +
    ' 测试 USDC</strong> · ' +
    esc(c.payments.length) +
    ' 笔服务费</p>' +
    '<dl>' +
    Object.entries({
      链编号: c.network,
      被核对的转账: c.subject,
      授权人: c.principal,
      代理: c.agent,
      任务意图: c.intent,
      任务钱包: c.wallet,
      商户: c.merchant,
      模型: c.model,
    })
      .map(([k, v]) => '<dt>' + esc(k) + '</dt><dd>' + esc(v) + '</dd>')
      .join('') +
    '</dl>' +
    detail +
    '<h3>服务费收据</h3>' +
    table(
      ['商品', '费用 USDC', '交付状态', '交付尝试', '恢复交付', '付款区块', '服务费交易', '任务 nonce', '交付内容哈希'],
      c.payments.map((p) => [
        product(p.product),
        usdc(p.feeMicroUSDC),
        p.deliveryStatus === 'verified' ? '已验签' : '已付待交付',
        p.attempts,
        p.recovered == null ? null : p.recovered ? '是' : '否',
        p.block,
        p.transaction,
        p.nonce,
        p.contentHash,
      ]),
    ) +
    '</section>'
  );
}

const invoices = input(values.invoices),
  policy = input(values.policy);
const workflows = values.workflow.map(input);
const caseAudits = values.case.map(input);
const report = await financeReport(invoices.data, policy.data, {
  workflows: workflows.map(x => x.data),
  caseAudits: caseAudits.map(x => x.data),
});
report.sources = [
  { ...invoices.source, kind: 'invoice' },
  { ...policy.source, kind: 'policy' },
  ...workflows.map(x => ({ ...x.source, kind: 'workflow' })),
  ...caseAudits.map(x => ({ ...x.source, kind: 'case' })),
];
const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>BoundPay 财务审计报表</title><style>
*{box-sizing:border-box}body{font:15px/1.6 system-ui,"Microsoft YaHei",sans-serif;color:#172c32;background:#f2f6f5;margin:0}
main{max-width:1380px;margin:auto;padding:28px}h1,h2{color:#16493f}h2{margin:0}.card,header{background:white;padding:20px 24px;margin-bottom:20px;border:1px solid #dae5e2;border-radius:8px}
dl{display:grid;grid-template-columns:max-content 1fr;gap:3px 16px}dt{color:#536b67}dd{margin:0;overflow-wrap:anywhere}
.scroll{overflow:auto}table{border-collapse:collapse;width:100%;margin:10px 0 20px}th,td{border:1px solid #d4e1de;padding:6px 9px;text-align:left;vertical-align:top}
th{background:#eaf4f1;white-space:nowrap}td{overflow-wrap:anywhere;min-width:5em;white-space:pre-line}a{color:#105f53}@media print{main{padding:0}.scroll{overflow:visible}thead{display:table-header-group}}
</style></head><body><main><header><h1>BoundPay 财务审计报表</h1>
<p>独立案例 ${report.cases.length} 个 · 服务费结算 ${report.settlementCount} 笔 · 合计 <strong>${esc(usdc(report.spentMicroUSDC))} 测试 USDC</strong></p>
<p>费用按各案例的链编号、任务钱包和唯一服务费交易汇总。同一收据再次出现在发票或复查记录中，新增计费为零。
应收来源标明原始发票或历史快照。交付尝试次数对应原采购。</p>
<a href="receipts.json" download>下载结构化收据与商户签名（JSON）</a></header>
${report.cases.map(caseCard).join('')}
<h2>来源校验</h2><p>导出时用运行快照核对付款和累计支出。已交付报告另行离线验证商户签名及内容哈希。</p>
${table(
  ['实验', '原始记录', 'SHA-256'],
  report.sources.map((s) => [({ invoice: '发票核对', policy: '策略恢复', workflow: '交付与验收', case: '任务审计快照' })[s.kind], s.file, s.sha256]),
)}</main></body></html>`;
const out = resolve(values.out);
for (const name of ['receipts.html', 'receipts.json']) {
  if ([values.invoices, values.policy, ...values.workflow, ...values.case].some((path) => resolve(path) === join(out, name)))
    throw Error('Output would replace a source run');
}
mkdirSync(out, { recursive: true });
writeFileSync(join(out, 'receipts.json'), JSON.stringify(report, null, 2) + '\n');
writeFileSync(join(out, 'receipts.html'), html + '\n');
console.log(join(out, 'receipts.html'));
