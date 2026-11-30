import { signed, mandate } from './signatures.mjs';
import { post } from './transport.mjs';

export async function issue(c, principal, options = {}) {
  const envelope = await signed(principal, c, 'Mandate', mandate(c, options));
  return post(c.broker + '/mandates', envelope);
}
export async function revoke(c, principal, id) {
  return post(c.broker + '/revoke', await signed(principal, c, 'Revoke', { id }));
}
