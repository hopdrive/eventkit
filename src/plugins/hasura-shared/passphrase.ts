// =============================================================================
// Hasura passphrase check (ADR-046)
// =============================================================================
// Hasura reaches a handler over the public internet, at a URL anyone can guess. A
// shared secret that Hasura sends in a header (an action's `headers:` block, a trigger's
// `headers:`) is the only thing that tells a Hasura call from anyone else's. A source
// configured with `passphrase` checks it in `normalize`, before detection, and throws a
// ClientError the runtime turns into the reply (the ADR-030 mechanism), so no handler
// needs its own `before` hook for it.
import { timingSafeEqual } from 'node:crypto';
import { ClientError } from '../../core/index.js';
import type { RequestContext } from '../../core/index.js';

export interface HasuraPassphraseCheck {
  /** The header Hasura sends the secret in, as declared in the metadata. Case-insensitive. */
  header: string;
  /**
   * The expected value. A function is read on every request, so a secret that arrives
   * after module load still counts. Unset or empty fails closed with a 500.
   */
  secret: string | null | undefined | (() => string | null | undefined);
}

const safeEqual = (a: string, b: string): boolean => {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
};

/**
 * Refuse a request that didn't come from Hasura:
 *
 * - a method other than POST → 405, when the platform reports one;
 * - no secret configured on this site → 500, so broken config doesn't read as an attack,
 *   and an absent header can never match an absent secret;
 * - a wrong or missing header → 401.
 */
export function checkHasuraPassphrase(check: HasuraPassphraseCheck, request: RequestContext): void {
  const meta = (request.meta ?? {}) as { headers?: Record<string, unknown>; method?: unknown };
  if (typeof meta.method === 'string' && meta.method.toUpperCase() !== 'POST') {
    throw new ClientError(405, 'Method Not Allowed');
  }
  const secret = typeof check.secret === 'function' ? check.secret() : check.secret;
  if (typeof secret !== 'string' || secret === '') {
    throw new ClientError(500, 'Handler is not configured');
  }
  const wanted = check.header.toLowerCase();
  let got: unknown;
  for (const [key, value] of Object.entries(meta.headers ?? {})) {
    if (key.toLowerCase() === wanted) got = value;
  }
  if (typeof got !== 'string' || !safeEqual(got, secret)) {
    throw new ClientError(401, 'Unauthorized');
  }
}
