import { createServer } from 'node:http';

export class Refusal extends Error {
  constructor(code, status = 403) { super(code); this.status = status; }
}
export function requireThat(ok, code, status) {
  if (!ok) throw new Refusal(code, status);
}
export async function body(req) {
  const chunks = [];
  let length = 0;
  for await (const chunk of req) {
    length += chunk.length;
    requireThat(length <= 16384, 'body_too_large', 413);
    chunks.push(chunk);
  }
  try { return JSON.parse(Buffer.concat(chunks)); }
  catch { throw new Refusal('invalid_json', 400); }
}
export function reply(res, status, data, headers = {}) {
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'private, no-store', connection: 'close', ...headers });
  res.end(JSON.stringify(data));
}
export async function listen(url, handler, { host = '127.0.0.1', port } = {}) {
  const origin = new URL(url);
  const bindPort = Number(port ?? (origin.port || (origin.protocol === 'https:' ? 443 : 80)));
  requireThat(Number.isInteger(bindPort) && bindPort >= 1 && bindPort <= 65535, 'invalid_listen_port');
  const server = createServer(async (req, res) => {
    try { await handler(req, res); }
    catch (e) {
      if (!(e instanceof Refusal)) console.error('Service error:', e.shortMessage || e.message);
      reply(res, e.status || 500, { error: e instanceof Refusal ? e.message : 'service_error' });
    }
  });
  await new Promise((resolve, reject) => server.once('error', reject).listen(bindPort, host, resolve));
  return server;
}
export async function post(url, envelope) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(envelope), redirect: 'error', signal: AbortSignal.timeout(120000) });
  return { status: r.status, ...await r.json() };
}
