import { DatabaseSync } from 'node:sqlite';
import { readdirSync, readFileSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { now } from './signatures.mjs';

// Only generated reports and Ollama service logs are operator-readable here.
function records(root) {
  const found = new Map();
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory() || !/^(local|sepolia|qwen|(?:demo|model-experiments|paired|recovery)-[a-zA-Z0-9]+)$/.test(dir.name)) continue;
    for (const file of readdirSync(join(root,dir.name), {withFileTypes:true})) {
      if (!file.isFile()) continue;
      const allowed = dir.name === 'qwen' ? /^(stdout|stderr)\.log$/ :
        /^(demonstration(?:-[\dTZ.\-]+)?|results|comparison|recovery)\.json$/;
      if (allowed.test(file.name)) found.set(dir.name+'/'+file.name, join(root,dir.name,file.name));
    }
  }
  return found;
}

export function runRecords(root, action = 'list', name) {
  const files = records(root);
  const db = new DatabaseSync(join(root,'record-access.sqlite'));
  try {
    db.exec('CREATE TABLE IF NOT EXISTS access(time INTEGER, action TEXT, path TEXT)');
    const log = (kind,path='') => db.prepare('INSERT INTO access VALUES(?,?,?)').run(now(),kind,path);
    const cutoff = now()-7*86400;
    db.prepare('DELETE FROM access WHERE time < ?').run(cutoff);
    if (action === 'list') { log('list'); return [...files.keys()].sort(); }
    if (action === 'audit') { log('audit'); return db.prepare('SELECT * FROM access ORDER BY rowid').all(); }
    if (action === 'read') {
      if (!files.has(name)) { log('denied'); throw Error('Unknown run record'); }
      log('read',name); return readFileSync(files.get(name),'utf8');
    }
    if (action !== 'prune') throw Error('Use list, read, audit or prune');
    const removed = [], busy = [];
    log('prune');
    for (const [label,file] of files) {
      if (statSync(file).mtimeMs >= cutoff*1000) continue;
      try { unlinkSync(file); } catch (error) {
        if (!['EBUSY','EPERM','EACCES'].includes(error.code)) throw error;
        busy.push(label); continue;
      }
      log('removed',label); removed.push(label);
    }
    return { removed, busy };
  } finally { db.close(); }
}
