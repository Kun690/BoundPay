import { DatabaseSync } from 'node:sqlite';

// Commit the exact product before charging. Concurrent merchant processes use the first committed version.
export class DeliveryArchive {
  constructor(path) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS deliveries (
        nonce TEXT PRIMARY KEY, content TEXT NOT NULL, tx TEXT, signed_receipt TEXT
      );`);
  }

  async prepare(nonce, build) {
    const lookup = this.db.prepare('SELECT content FROM deliveries WHERE nonce=?');
    const saved = lookup.get(nonce);
    if (saved) return JSON.parse(saved.content);
    let content;
    try {
      content = JSON.stringify(await build());
    } catch (error) {
      // Another worker may have committed and settled while this one queried the chain.
      const concurrent = lookup.get(nonce);
      if (concurrent) return JSON.parse(concurrent.content);
      throw error;
    }
    this.db.prepare('INSERT OR IGNORE INTO deliveries(nonce,content) VALUES(?,?)').run(nonce, content);
    return JSON.parse(lookup.get(nonce).content);
  }

  async attest(nonce, tx, sign) {
    const saved = this.db.prepare('SELECT tx,signed_receipt FROM deliveries WHERE nonce=?').get(nonce);
    if (saved?.tx === tx && saved.signed_receipt) return JSON.parse(saved.signed_receipt);
    const signed = await sign();
    this.db
      .prepare('UPDATE deliveries SET tx=?,signed_receipt=? WHERE nonce=?')
      .run(tx, JSON.stringify(signed), nonce);
    return signed;
  }

  close() {
    this.db.close();
  }
}
