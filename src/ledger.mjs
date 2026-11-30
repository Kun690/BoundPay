import { DatabaseSync } from 'node:sqlite';
import { now, nonce } from './signatures.mjs';
import { requireThat } from './transport.mjs';
import { join } from 'node:path';

export class Ledger {
  constructor(dir) {
    this.db = new DatabaseSync(join(dir, 'payer', 'policy.sqlite'));
    this.db.exec(`
      PRAGMA busy_timeout=5000;
      PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS mandates(id TEXT PRIMARY KEY, envelope TEXT NOT NULL, revoked TEXT);
      CREATE TABLE IF NOT EXISTS charges(request TEXT PRIMARY KEY, id TEXT NOT NULL REFERENCES mandates(id),
        amount INTEGER NOT NULL, nonce TEXT NOT NULL UNIQUE, state TEXT NOT NULL, receipt TEXT, intent TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events(seq INTEGER PRIMARY KEY, time INTEGER, kind TEXT, id TEXT, request TEXT, detail TEXT);
    `);
    this.atomic(() => {
      const columns = this.db.prepare('PRAGMA table_info(charges)').all();
      if (!columns.some(column => column.name === 'validBefore')) this.db.exec('ALTER TABLE charges ADD COLUMN validBefore INTEGER');
    });
  }
  atomic(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const result = fn(); this.db.exec('COMMIT'); return result; }
    catch (err) { this.db.exec('ROLLBACK'); throw err; }
  }
  log(kind, id = null, request = null, detail = null) {
    this.db.prepare('INSERT INTO events(time,kind,id,request,detail) VALUES(?,?,?,?,?)')
      .run(now(), kind, id, request, detail);
  }
  enroll(envelope) {
    const { id, expires } = envelope.message;
    this.atomic(() => {
      requireThat(expires > now(), 'expired');
      const added = this.db.prepare('INSERT OR IGNORE INTO mandates(id,envelope) VALUES(?,?)').run(id, JSON.stringify(envelope));
      requireThat(added.changes === 1, 'mandate_already_registered', 409);
      this.log('issued', id);
    });
  }
  read(id) {
    const row = this.db.prepare('SELECT envelope,revoked FROM mandates WHERE id=?').get(id);
    requireThat(row, 'unknown_mandate');
    return { ...JSON.parse(row.envelope).message, revoked: Boolean(row.revoked) };
  }
  revoke(envelope) {
    this.atomic(() => {
      const { id } = envelope.message;
      this.read(id);
      this.db.prepare('UPDATE mandates SET revoked=? WHERE id=?').run(JSON.stringify(envelope), id);
      this.log('revoked', id);
    });
  }
  reserve(intent, amount, maxTimeoutSeconds) {
    const { id, requestId, tool } = intent.message;
    return this.atomic(() => {
      const m = this.read(id);
      requireThat(!m.revoked, 'revoked');
      requireThat(m.expires > now(), 'expired');
      requireThat(m.tools.split(',').includes(tool), 'tool_outside_scope');
      requireThat(!this.db.prepare('SELECT 1 FROM charges WHERE request=?').get(requestId), 'duplicate_request', 409);
      requireThat(amount <= m.perTx, 'per_transaction_limit');
      const used = this.db.prepare("SELECT COALESCE(SUM(amount),0) AS n FROM charges WHERE id=? AND state <> 'released'").get(id).n;
      requireThat(amount <= m.budget - used, 'cumulative_limit');
      const authorizationNonce = nonce();
      const validBefore = Math.min(m.expires, now() + maxTimeoutSeconds);
      this.db.prepare("INSERT INTO charges(request,id,amount,nonce,state,intent,validBefore) VALUES(?,?,?,?,'reserved',?,?)")
        .run(requestId, id, amount, authorizationNonce, JSON.stringify(intent), validBefore);
      this.log('authorized', id, requestId, String(amount));
      return { authorizationNonce, validBefore };
    });
  }
  finish(id, requestId, state, receipt, detail = receipt) {
    return this.atomic(() => {
      // A late HTTP response must never overwrite an operator's completed reconciliation.
      const changed = this.db.prepare("UPDATE charges SET state=?, receipt=? WHERE id=? AND request=? AND state IN ('reserved','unresolved')")
        .run(state, receipt, id, requestId).changes;
      if (changed) this.log(state, id, requestId, detail);
      return Boolean(changed);
    });
  }
  audit() {
    return this.atomic(() => {
      this.log('audit_read', null, null, 'local operator CLI');
      return {
        mandates: this.db.prepare('SELECT envelope,revoked FROM mandates').all().map(row => ({
          issued: JSON.parse(row.envelope), revoked: row.revoked ? JSON.parse(row.revoked) : null })),
        charges: this.db.prepare('SELECT * FROM charges').all(),
        events: this.db.prepare('SELECT * FROM events ORDER BY seq').all()
      };
    });
  }
  prune() {
    // Tombstones survive beyond signed expiry, preventing re-enrolment.
    const cutoff = now() - 7 * 86400;
    this.atomic(() => {
      const ids = this.db.prepare("SELECT id FROM mandates WHERE json_extract(envelope,'$.message.expires') < ?").all(cutoff);
      for (const { id } of ids) {
        this.db.prepare('DELETE FROM charges WHERE id=?').run(id);
        this.db.prepare('DELETE FROM mandates WHERE id=?').run(id);
      }
      this.db.prepare('DELETE FROM events WHERE time < ?').run(cutoff);
      this.log('pruned', null, null, String(ids.length));
    });
  }
  close() { this.db.close(); }
}
