import { join } from 'node:path';
import { account, initialize, readJson, modes } from './config.mjs';
import { broker } from './broker.mjs';
import { merchant } from './merchant.mjs';
import { issue, revoke } from './admin.mjs';
import { runAgent } from './agent.mjs';
import { balance } from './payment.mjs';
import { reconcile } from './reconcile.mjs';
import { Ledger } from './ledger.mjs';
import { now } from './signatures.mjs';
import { defaultModel } from './model.mjs';
import { runRecords } from './run-records.mjs';

const [command, mode = 'local', ...args] = process.argv.slice(2);
const dir = join('.boundpay', mode);
async function main() {
  if (command === 'records') return runRecords('.boundpay', process.argv[3], args[0]);
  if (!Object.hasOwn(modes, mode)) throw Error('Mode must be local or sepolia');
  if (command === 'init') return initialize(dir, mode);
  const c = readJson(join(dir, 'public.json'));
  switch (command) {
    case 'merchant': await merchant(c, dir); return { listening: c.origin };
    case 'broker': await broker(c, dir); return { listening: c.broker };
    case 'issue': {
      const [perTx = '2000', budget = '2000', ttl = '1800', tools = 'transfer_summary,transfer_audit'] = args;
      return issue(c, account(dir, 'principal'), { perTx: Number(perTx), budget: Number(budget), expires: now() + Number(ttl), tools });
    }
    case 'agent': return runAgent(c, account(dir, 'agent'), args[0], args.slice(1).join(' '), process.env.OLLAMA_MODEL || defaultModel);
    case 'revoke': return revoke(c, account(dir, 'principal'), args[0]);
    case 'balance':
      if (mode !== 'sepolia') throw Error('Use balance sepolia');
      return { network: 'Base Sepolia', address: c.payer, microUSDC: await balance(c) };
    case 'audit':
    case 'prune':
    case 'reconcile': {
      const ledger = new Ledger(dir);
      try {
        if (command === 'audit') return ledger.audit();
        if (command === 'prune') { ledger.prune(); return { pruned: true }; }
        const [request, tx] = args;
        return await reconcile(c, ledger, request, tx);
      } finally { ledger.close(); }
    }
    default: throw Error('Use init, merchant, broker, issue, agent, revoke, audit, prune, balance or reconcile');
  }
}
try {
  const result = await main();
  console.log(JSON.stringify(result, null, 2));
  if (result.status >= 400) process.exitCode = 1;
} catch (err) { console.error(err.shortMessage || err.message); process.exitCode = 1; }
