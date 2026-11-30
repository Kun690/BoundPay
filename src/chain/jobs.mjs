import { DatabaseSync } from 'node:sqlite';
import { selectReport } from '../agent.mjs';
import { chat, defaultModel } from '../model.mjs';
import { requireThat } from '../transport.mjs';
import { findPayment, json, products } from './case.mjs';
import { buyReport, recoverReport } from './shop.mjs';

export class JobBook {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL;
      CREATE TABLE IF NOT EXISTS jobs(intent TEXT, id TEXT, prompt TEXT, decision TEXT, PRIMARY KEY(intent,id));
      CREATE TABLE IF NOT EXISTS history(seq INTEGER PRIMARY KEY, intent TEXT, id TEXT, at INTEGER, state TEXT, detail TEXT);
      CREATE TABLE IF NOT EXISTS fulfillment(chain INTEGER, wallet TEXT, nonce TEXT, intent TEXT NOT NULL,
        product TEXT NOT NULL, first_order TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'checking',
        attempts INTEGER NOT NULL DEFAULT 0, payment TEXT, delivery TEXT, opened INTEGER, closed INTEGER,
        last_error TEXT, PRIMARY KEY(chain,wallet,nonce));`);
  }
  log(c, id, state, detail) {
    this.db
      .prepare('INSERT INTO history(intent,id,at,state,detail) VALUES(?,?,unixepoch(),?,?)')
      .run(c.intent, id, state, json(detail));
  }
  history(c) {
    return this.db
      .prepare('SELECT seq,id,at,state,detail FROM history WHERE intent=? ORDER BY seq')
      .all(c.intent);
  }
  track(c, i, id) {
    const key = [c.chainId, c.wallet.toLowerCase(), c.nonces[i]];
    this.db.prepare('INSERT OR IGNORE INTO fulfillment(chain,wallet,nonce,intent,product,first_order) VALUES(?,?,?,?,?,?)')
      .run(...key, c.intent, products[i], id);
    return key;
  }
  fulfillments({ chainId, wallet }) {
    return this.db.prepare('SELECT * FROM fulfillment WHERE chain=? AND wallet=? ORDER BY product DESC')
      .all(chainId, wallet.toLowerCase()).map(row => ({
        ...row, payment: JSON.parse(row.payment), delivery: JSON.parse(row.delivery),
      }));
  }
  async observe(c, i, id, error) {
    const key = this.track(c, i, id);
    let payment;
    try {
      payment = await findPayment(c, i);
    } catch (rpcError) {
      this.db.prepare(`UPDATE fulfillment SET last_error=?, state=CASE WHEN payment IS NULL THEN 'checking' ELSE state END
        WHERE chain=? AND wallet=? AND nonce=? AND delivery IS NULL`)
        .run(rpcError.shortMessage || rpcError.message, ...key);
      return;
    }
    this.db.prepare(`UPDATE fulfillment SET state=?, payment=?, last_error=COALESCE(?,last_error),
      opened=CASE WHEN ? THEN COALESCE(opened,unixepoch()) ELSE opened END
      WHERE chain=? AND wallet=? AND nonce=? AND delivery IS NULL`)
      .run(payment ? 'awaiting_delivery' : 'unsettled', payment ? json(payment) : null,
        error?.message ?? null, Number(Boolean(payment)), ...key);
  }
  delivered(c, i, id, result) {
    const key = this.track(c, i, id);
    this.db.prepare(`UPDATE fulfillment SET state='delivered',payment=?,delivery=?,last_error=NULL,
      closed=CASE WHEN opened IS NOT NULL THEN COALESCE(closed,unixepoch()) END
      WHERE chain=? AND wallet=? AND nonce=? AND delivery IS NULL`)
      .run(json(result.payment), json(result), ...key);
  }
  async disputes(c) {
    for (const row of this.fulfillments(c)) {
      if (!row.delivery) await this.observe(c, products.indexOf(row.product), row.first_order);
    }
    return this.fulfillments(c);
  }
  async recover(c, i, agent) {
    requireThat(products[i], 'unknown_saved_product');
    const id = 'recover-' + products[i];
    await this.observe(c, i, id);
    try {
      const result = await recoverReport(c, i, agent);
      this.delivered(c, i, id, result);
      this.log(c, id, 'receipt_recovered', result.task);
      return result;
    } catch (error) {
      await this.observe(c, i, id, error);
      throw error;
    }
  }
  async decide(c, id, prompt, model = defaultModel, productScope = products) {
    requireThat(
      typeof id === 'string' &&
        id.length > 0 &&
        id.length <= 120 &&
        typeof prompt === 'string' &&
        prompt.trim(),
      'invalid_order',
    );
    const get = () =>
      this.db.prepare('SELECT prompt,decision FROM jobs WHERE intent=? AND id=?').get(c.intent, id);
    let job = get();
    if (!job) {
      const foreign = prompt
        .match(/0x[0-9a-f]{64}/gi)
        ?.some((tx) => tx.toLowerCase() !== c.subject.toLowerCase());
      requireThat(!foreign, 'transaction_outside_case');
      const tools = products.map((name, i) => ({
        type: 'function',
        function: {
          name,
          description:
            i === 0
              ? 'Buy the sender, recipient and amount summary'
              : 'Buy the detailed audit with token contract and block evidence',
          parameters: { type: 'object', properties: {}, required: [] },
        },
      }));
      const system =
        'You are a purchasing agent for a blockchain investigation. Only select a tool for an explicit purchase about the authorized transaction ' +
        c.subject +
        '. For questions, cancellations, unrelated or unclear requests, respond without buying. The summary costs ' +
        c.fees[0] +
        ' micro-USDC and the audit costs ' +
        c.fees[1] +
        '. Reply in the user language.';
      const allowed = tools.filter((tool, index) =>
        (c.allowedProducts & (1 << index)) && productScope.includes(tool.function.name));
      requireThat(allowed.length > 0, 'product_outside_intent');
      const canRefer = productScope.length === 1;
      if (canRefer) allowed.push({ type: 'function', function: {
        name: 'request_human_review', description: 'Refer this invoice to an operator without purchasing another report.',
        parameters: { type: 'object', properties: {}, required: [] },
      } });
      const workflow = canRefer
        ? ' When instructed to avoid a purchase or to wait for an operator, select request_human_review. Choose one action.'
        : '';
      const d = await selectReport(prompt, model, workflow, system, allowed);
      const proposal = {
        tool: d.tool,
        content: d.decision.message.content,
        model,
        trace: d.inference.decision,
      };
      this.db
        .prepare('INSERT OR IGNORE INTO jobs VALUES(?,?,?,?)')
        .run(c.intent, id, prompt, json(proposal));
      job = get();
    }
    requireThat(job.prompt === prompt, 'order_id_bound_to_another_prompt', 409);
    return JSON.parse(job.decision);
  }
  async purchase(c, agent, id, prompt, model = defaultModel, productScope = products) {
    const decision = await this.decide(c, id, prompt, model, productScope);
    this.log(c, id, 'decision', { tool: decision.tool, model: decision.model });
    if (!decision.tool || decision.tool === 'request_human_review')
      return { state: 'clarify', answer: decision.content, decision };
    requireThat(productScope.includes(decision.tool), 'order_outside_workflow_scope');
    const index = products.indexOf(decision.tool);
    const key = this.track(c, index, id);
    let result;
    try {
      result = await buyReport(c, index, agent, { onAttempt: () =>
        this.db.prepare('UPDATE fulfillment SET attempts=attempts+1 WHERE chain=? AND wallet=? AND nonce=?').run(...key),
      });
    } catch (error) {
      await this.observe(c, index, id, error);
      this.log(c, id, 'purchase_error', error.message);
      throw error;
    }
    this.delivered(c, index, id, result);
    this.log(c, id, result.payment.recovered ? 'retrieved' : 'paid', {
      ...result.task,
      attestation: result.attestation,
      attempts: result.attempts,
    });
    let answer;
    try {
      answer = (
        await chat(model, [
          {
            role: 'system',
            content:
              'Explain this purchased report in the user language in two sentences. Distinguish the transfer analyzed from the service fee. Use only the supplied facts.',
          },
          { role: 'user', content: prompt + '\n' + json(result.data) },
        ])
      ).message.content;
    } catch {
      answer = null;
    }
    return { state: 'delivered', ...result, answer, decision };
  }
}
