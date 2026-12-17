// =============================================================================
// eventkit/plugins/observability — redaction of what gets persisted
// =============================================================================
// Platform adapters put every inbound request header, the query and the raw body on
// `RequestContext.meta`; sources need them there (HMAC verification reads `rawBody`).
// Observability persists `meta` as `invocations.context_data` and the source payload as
// `source_event_payload`, so this is where secrets get stripped before any sink sees
// them. It only ever builds COPIES: the live `meta` is never touched.
//
// Defaults (a denylist, rawBody off):
//   - a header, query param or any other key in `meta` whose name is sensitive keeps
//     its key with the value `REDACTED`, so a reader can still tell it was sent. This
//     applies at every depth, so secrets inside nested objects and arrays are caught too;
//   - `rawBody` is not stored unless the service opts in (`captureRawBody: true`);
//   - `source_event_payload` is never left empty: when capture is off or a redactor
//     removes it, a placeholder object is written (the column is `jsonb NOT NULL`).

/** The value written in place of a redacted header or query param. */
export const REDACTED = '[redacted]';

/**
 * What `source_event_payload` holds when the payload isn't stored. The column is
 * `jsonb NOT NULL`, so it always gets an object, never `null` or a missing key.
 *   - `capture-disabled`: `captureSourcePayload: false` or `redact.payload: false`
 *   - `redact-payload`: the `redact.payload` function returned `null`/`undefined`
 *   - `redact-error`: the `redact.payload` function threw (fails closed)
 *   - `empty`: the request had no payload at all
 */
export type PayloadPlaceholder = {
  redacted: true;
  reason: 'capture-disabled' | 'redact-payload' | 'redact-error' | 'empty';
};

export const payloadPlaceholder = (reason: PayloadPlaceholder['reason']): PayloadPlaceholder => ({ redacted: true, reason });

/** A header/query-param name to redact: an exact name (case-insensitive) or a pattern. */
export type RedactName = string | RegExp;

export interface RedactConfig {
  /**
   * Extra header names to redact (also matched against query-param names and every
   * other key in `meta`, at any depth). Strings
   * match the whole name, case-insensitively; a RegExp is tested against the lowercased
   * name; a function decides for itself (it gets the lowercased name). Added to the
   * defaults unless `extendDefaults` is false.
   */
  headers?: RedactName[] | ((name: string) => boolean);
  /** Keep the default denylist and add `headers` to it (default true). False replaces it. */
  extendDefaults?: boolean;
  /**
   * Transform the source payload before it is stored. Return a redacted copy; return
   * `null`/`undefined` to store the placeholder instead. `false` never stores the
   * payload (same as `captureSourcePayload: false`). A throw stores the placeholder.
   */
  payload?: false | ((payload: unknown) => unknown);
}

// eventkit's own lineage header: `source|correlationId|jobId`, no secret in it, and
// replay (ADR-042) reads it back from `context_data.headers`. Exempt from the `token` rule.
const TRACKING_TOKEN_HEADER = 'x-hasura-tracking-token';

const DEFAULT_EXACT = new Set(['passphrase', 'authorization', 'proxy-authorization', 'cookie', 'set-cookie']);

const DEFAULT_PARTS = ['secret', 'signature', 'token', 'password', 'passwd', 'key'];

/**
 * The default denylist, applied to lowercased names:
 * `passphrase`, `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, and any
 * name containing `secret` (e.g. `x-hasura-admin-secret`), `signature`
 * (e.g. `x-request-signature-sha-256`), `token` (except `x-hasura-tracking-token`),
 * `password`, `passwd` or `key` (e.g. `x-api-key`, `apikey`).
 */
export const isDefaultSensitiveName = (name: string): boolean => {
  const n = name.toLowerCase();
  if (DEFAULT_EXACT.has(n)) return true;
  if (n === TRACKING_TOKEN_HEADER) return false;
  return DEFAULT_PARTS.some(part => n.includes(part));
};

const listMatcher = (names: RedactName[]): ((name: string) => boolean) => {
  const exact = new Set(names.filter((n): n is string => typeof n === 'string').map(n => n.toLowerCase()));
  const patterns = names.filter((n): n is RegExp => n instanceof RegExp);
  return name => exact.has(name) || patterns.some(p => {
    p.lastIndex = 0; // a /g or /y pattern is stateful; test from the start every time
    return p.test(name);
  });
};

/** Build the name matcher for a `redact` config. Names are lowercased before matching. */
export const sensitiveNameMatcher = (config: RedactConfig = {}): ((name: string) => boolean) => {
  const custom = typeof config.headers === 'function' ? config.headers : config.headers ? listMatcher(config.headers) : undefined;
  const useDefaults = config.extendDefaults !== false;
  return name => {
    const n = name.toLowerCase();
    return (useDefaults && isDefaultSensitiveName(n)) || (custom !== undefined && custom(n) === true);
  };
};

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (!value || typeof value !== 'object') return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// A copy of `value` with the value of every sensitive key replaced, at any depth. Only
// plain objects and arrays are walked; anything else (a Date, a class instance) is kept
// as is. `copies` maps each original to its copy, so a cycle in `meta` stays a cycle in
// the copy (safeSerialize marks it) instead of recursing forever or leaking the original.
const redactDeep = (value: unknown, sensitive: (name: string) => boolean, copies: WeakMap<object, unknown>): unknown => {
  if (!Array.isArray(value) && !isPlainObject(value)) return value;
  const done = copies.get(value);
  if (done !== undefined) return done;
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    copies.set(value, out);
    for (const item of value) out.push(redactDeep(item, sensitive, copies));
    return out;
  }
  const out: Record<string, unknown> = {};
  copies.set(value, out);
  for (const [k, v] of Object.entries(value)) out[k] = sensitive(k) ? REDACTED : redactDeep(v, sensitive, copies);
  return out;
};

/**
 * The copy of `RequestContext.meta` to persist: the value of every key with a sensitive
 * name replaced with `REDACTED`, at any depth (`headers`, `query`, and anything else a
 * platform or caller put on `meta`), and `rawBody` dropped unless `captureRawBody`. Every
 * other value passes through. A non-object `meta` is returned as is.
 */
export const redactRequestMeta = (
  meta: unknown,
  opts: { sensitive: (name: string) => boolean; captureRawBody: boolean },
): unknown => {
  if (!isPlainObject(meta)) return meta;
  const copies = new WeakMap<object, unknown>();
  const out: Record<string, unknown> = {};
  copies.set(meta, out);
  for (const [k, v] of Object.entries(meta)) {
    if (k === 'rawBody' && !opts.captureRawBody) continue;
    out[k] = opts.sensitive(k) ? REDACTED : redactDeep(v, opts.sensitive, copies);
  }
  return out;
};
