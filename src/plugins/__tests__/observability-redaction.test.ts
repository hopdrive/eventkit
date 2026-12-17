// What the observability plugin persists from the request: secret headers redacted,
// rawBody left out unless asked for, and `source_event_payload` never missing (it is
// `jsonb NOT NULL`). All secret values below are fakes.
import { describe, it, expect } from 'vitest';
import { createHmac } from 'node:crypto';
import { createEventKit, defineEvent, job, asEventName, type EventModule } from '../../index.js';
import { fakeSource, defineFakeEvent } from '../../testing/index.js';
import { hasuraEvent } from '../source-hasura.js';
import { netlifyV2Platform } from '../platforms.js';
import { webhook, hmacVerify, type WebhookDetectorContext } from '../source-webhook/index.js';
import {
  observability,
  isDefaultSensitiveName,
  REDACTED,
  type ObservabilityBatch,
  type ObservabilityConfig,
} from '../observability/index.js';
import { graphqlSink } from '../observability/graphql-sink.js';
import { redactRequestMeta, sensitiveNameMatcher } from '../observability/redact.js';

const FAKE_PASSPHRASE = 'fake-passphrase-0000';
const FAKE_BEARER = 'Bearer fake-jwt-1111';
const FAKE_ADMIN_SECRET = 'fake-admin-secret-2222';
const FAKE_SIGNATURE = 'fake-signature-3333';
const FAKE_QUERY_TOKEN = 'fake-query-token-4444';
const FAKE_ACCOUNT_NUMBER = '000123456789';
const SECRETS = [FAKE_PASSPHRASE, FAKE_BEARER, FAKE_ADMIN_SECRET, FAKE_SIGNATURE, FAKE_QUERY_TOKEN, FAKE_ACCOUNT_NUMBER];

const payload = { accountNumber: FAKE_ACCOUNT_NUMBER, driverId: 7 };
const rawBody = JSON.stringify(payload);

const requestMeta = () => ({
  headers: {
    passphrase: FAKE_PASSPHRASE,
    authorization: FAKE_BEARER,
    'x-hasura-admin-secret': FAKE_ADMIN_SECRET,
    'x-request-signature-sha-256': FAKE_SIGNATURE,
    'x-hasura-tracking-token': 'svc|corr|job',
    'content-type': 'application/json',
    'user-agent': 'hasura-graphql-engine',
  },
  query: { token: FAKE_QUERY_TOKEN, page: '2' },
  rawBody,
});

const okModule = () => defineFakeEvent('thing.happened', () => true, [job(() => 'ok', { name: 'good' })]);

/** Run one invocation; return every batch the sink received (snapshotted) and the request. */
async function run(config: Partial<ObservabilityConfig> = {}, body: unknown = payload) {
  const batches: ObservabilityBatch[] = [];
  const request = { meta: requestMeta() };
  const kit = createEventKit(fakeSource())
    .use(observability, { sink: (b: ObservabilityBatch) => void batches.push(structuredClone(b)), ...config })
    .registerEvents([okModule()]);
  await kit.handle(body, request);
  return { batches, final: batches[batches.length - 1]!, request };
}

const contextOf = (b: ObservabilityBatch) => b.invocation.context_data as { headers: Record<string, string>; query: Record<string, string>; rawBody?: string };

describe('observability redaction: defaults', () => {
  it('stores no secret header value and no rawBody, but keeps the redacted keys and the harmless headers', async () => {
    const { final } = await run();
    const ctx = contextOf(final);

    expect(ctx.headers).toEqual({
      passphrase: REDACTED,
      authorization: REDACTED,
      'x-hasura-admin-secret': REDACTED,
      'x-request-signature-sha-256': REDACTED,
      'x-hasura-tracking-token': 'svc|corr|job', // lineage, not a secret
      'content-type': 'application/json',
      'user-agent': 'hasura-graphql-engine',
    });
    expect(ctx.query).toEqual({ token: REDACTED, page: '2' });
    expect('rawBody' in ctx).toBe(false);
    const stored = JSON.stringify(final.invocation.context_data);
    for (const secret of [FAKE_PASSPHRASE, FAKE_BEARER, FAKE_ADMIN_SECRET, FAKE_SIGNATURE, FAKE_QUERY_TOKEN]) {
      expect(stored).not.toContain(secret);
    }
  });

  it('every write carries the redacted copy: job-start, periodic and final', async () => {
    const { batches } = await run({ persistJobsAtStart: 'await', flushIntervalMs: 1 });
    expect(batches.length).toBeGreaterThanOrEqual(2);
    for (const b of batches) {
      expect(contextOf(b).headers['passphrase']).toBe(REDACTED);
      expect('rawBody' in contextOf(b)).toBe(false);
    }
  });

  it('leaves the live request meta alone (sources still see rawBody and the real headers)', async () => {
    const { request } = await run();
    expect(request.meta.rawBody).toBe(rawBody);
    expect(request.meta.headers.passphrase).toBe(FAKE_PASSPHRASE);
    expect(request.meta.query.token).toBe(FAKE_QUERY_TOKEN);
  });

  it('redacts headers that arrive through a real platform (netlifyV2Platform, Web Request)', async () => {
    const batches: ObservabilityBatch[] = [];
    const mod = { name: asEventName('appointment.ready'), detector: hasuraEvent.detector(() => true), jobs: [job(() => 'ok', { name: 'n' })] } as EventModule;
    const kit = createEventKit(hasuraEvent)
      .use(netlifyV2Platform, { afterResponse: 'await' })
      .use(observability, { sink: (b: ObservabilityBatch) => void batches.push(structuredClone(b)) })
      .registerEvents([mod]);
    const req = new Request('https://fn.example/db-appointments?token=' + FAKE_QUERY_TOKEN, {
      method: 'POST',
      headers: { Passphrase: FAKE_PASSPHRASE, Authorization: FAKE_BEARER, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: 'evt',
        created_at: '2026-06-28T12:00:00.000Z',
        table: { schema: 'public', name: 'appointments' },
        trigger: { name: 'db-appointments' },
        event: { op: 'INSERT', data: { old: null, new: { id: 1 } }, session_variables: { 'x-hasura-role': 'admin' } },
      }),
    });

    await kit.handler()(req, {});

    const ctx = contextOf(batches[batches.length - 1]!);
    expect(ctx.headers['passphrase']).toBe(REDACTED);
    expect(ctx.headers['authorization']).toBe(REDACTED);
    expect(ctx.headers['content-type']).toBe('application/json');
    expect(ctx.query['token']).toBe(REDACTED);
    expect('rawBody' in ctx).toBe(false);
    expect(JSON.stringify(batches)).not.toContain(FAKE_PASSPHRASE);
  });

  it('the default denylist, case-insensitive', () => {
    for (const name of [
      'passphrase', 'Passphrase', 'authorization', 'proxy-authorization', 'cookie', 'set-cookie',
      'x-hasura-admin-secret', 'X-Hasura-Webhook-Secret', 'x-request-signature-sha-256', 'stripe-signature',
      'x-auth-token', 'token', 'x-api-key', 'apikey', 'X-API-Key', 'key', 'x-functions-key',
      'password', 'x-db-password', 'Passwd',
    ]) {
      expect(isDefaultSensitiveName(name), name).toBe(true);
    }
    for (const name of ['content-type', 'user-agent', 'x-hasura-tracking-token', 'X-Hasura-Tracking-Token', 'x-hasura-role', 'host', 'accept']) {
      expect(isDefaultSensitiveName(name), name).toBe(false);
    }
  });
});

describe('observability redaction: opt-ins', () => {
  it('captureRawBody: true stores rawBody (headers still redacted)', async () => {
    const { final } = await run({ captureRawBody: true });
    expect(contextOf(final).rawBody).toBe(rawBody);
    expect(contextOf(final).headers['passphrase']).toBe(REDACTED);
  });

  it('redact.headers adds names (strings case-insensitively, and patterns) to the defaults', async () => {
    const { final } = await run({ redact: { headers: ['User-Agent', /^content-/] } });
    const { headers, query } = contextOf(final);
    expect(headers['user-agent']).toBe(REDACTED);
    expect(headers['content-type']).toBe(REDACTED);
    expect(headers['passphrase']).toBe(REDACTED); // defaults kept
    expect(headers['x-hasura-tracking-token']).toBe('svc|corr|job');
    expect(query['page']).toBe('2');
  });

  it('redact.headers as a function, and a stateful /g pattern matches every time', async () => {
    const fn = await run({ redact: { headers: name => name === 'user-agent' } });
    expect(contextOf(fn.final).headers['user-agent']).toBe(REDACTED);
    expect(contextOf(fn.final).headers['content-type']).toBe('application/json');

    const g = await run({ redact: { headers: [/user|content/g] } });
    expect(contextOf(g.final).headers['user-agent']).toBe(REDACTED);
    expect(contextOf(g.final).headers['content-type']).toBe(REDACTED);
  });

  it('extendDefaults: false replaces the defaults with the given list', async () => {
    const { final } = await run({ redact: { headers: ['authorization'], extendDefaults: false } });
    const { headers, query } = contextOf(final);
    expect(headers['authorization']).toBe(REDACTED);
    expect(headers['passphrase']).toBe(FAKE_PASSPHRASE); // no longer on the list
    expect(query['token']).toBe(FAKE_QUERY_TOKEN);
  });

  it('extendDefaults: true (explicit) behaves like the default', async () => {
    const { final } = await run({ redact: { headers: ['user-agent'], extendDefaults: true } });
    expect(contextOf(final).headers['passphrase']).toBe(REDACTED);
    expect(contextOf(final).headers['user-agent']).toBe(REDACTED);
  });
});

describe('observability: source_event_payload is never missing (jsonb NOT NULL)', () => {
  it('stores the payload by default', async () => {
    const { final } = await run();
    expect(final.invocation.source_event_payload).toEqual(payload);
  });

  it('captureSourcePayload: false writes the placeholder on every write', async () => {
    const { batches } = await run({ captureSourcePayload: false, persistJobsAtStart: 'await' });
    expect(batches.length).toBeGreaterThanOrEqual(2);
    for (const b of batches) {
      expect(b.invocation.source_event_payload).toEqual({ redacted: true, reason: 'capture-disabled' });
    }
    expect(JSON.stringify(batches)).not.toContain(FAKE_ACCOUNT_NUMBER);
  });

  it('redact.payload: false is the same as captureSourcePayload: false', async () => {
    const { final } = await run({ redact: { payload: false } });
    expect(final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'capture-disabled' });
  });

  it('redact.payload stores the transformed copy and leaves the live payload alone', async () => {
    let seenByDetector: unknown;
    const batches: ObservabilityBatch[] = [];
    const mod = defineFakeEvent('thing.happened', ctx => { seenByDetector = (ctx as { payload: unknown }).payload; return true; }, [job(() => 'ok')]);
    const kit = createEventKit(fakeSource())
      .use(observability, {
        sink: (b: ObservabilityBatch) => void batches.push(structuredClone(b)),
        redact: { payload: p => ({ ...(p as object), accountNumber: REDACTED }) },
      })
      .registerEvents([mod]);
    await kit.handle(payload, { meta: requestMeta() });

    expect(batches[batches.length - 1]!.invocation.source_event_payload).toEqual({ accountNumber: REDACTED, driverId: 7 });
    expect(seenByDetector).toEqual(payload);
  });

  it('redact.payload returning nothing writes the redact-payload placeholder', async () => {
    const undef = await run({ redact: { payload: () => undefined } });
    expect(undef.final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'redact-payload' });
    const nul = await run({ redact: { payload: () => null } });
    expect(nul.final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'redact-payload' });
  });

  it('a throwing redact.payload fails closed with the redact-error placeholder', async () => {
    const { final } = await run({ redact: { payload: () => { throw new Error('boom'); } } });
    expect(final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'redact-error' });
    expect(final.invocation.status).toBe('completed'); // telemetry trouble never fails the business
  });

  it('a request with no payload writes the empty placeholder', async () => {
    const { final } = await run({}, null);
    expect(final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'empty' });
    // ...and a redactor is not asked to redact nothing
    let calls = 0;
    const withRedactor = await run({ redact: { payload: p => (calls++, p) } }, null);
    expect(withRedactor.final.invocation.source_event_payload).toEqual({ redacted: true, reason: 'empty' });
    expect(calls).toBe(0);
  });

  it('graphqlSink sends source_event_payload in the invocations insert (one-request and per-table paths)', async () => {
    for (const singleRequest of [true, false]) {
      const sent: Array<Record<string, unknown>> = [];
      const sink = graphqlSink({
        endpoint: 'http://hasura.test/v1/graphql',
        singleRequest,
        request: async body => {
          const v = body.variables as { invocations?: Array<Record<string, unknown>>; objects?: Array<Record<string, unknown>> };
          if (v.invocations) sent.push(...v.invocations);
          else if (/insert_invocations\(/.test(body.query)) sent.push(...v.objects!);
          return {};
        },
      });
      const kit = createEventKit(fakeSource())
        .use(observability, { sink, captureSourcePayload: false, persistJobsAtStart: false })
        .registerEvents([okModule()]);
      await kit.handle(payload, { meta: requestMeta() });

      expect(sent).toHaveLength(1);
      expect(sent[0]!['source_event_payload']).toEqual({ redacted: true, reason: 'capture-disabled' });
      const wire = JSON.stringify(sent);
      for (const secret of SECRETS) expect(wire).not.toContain(secret);
    }
  });
});

describe('observability redaction does not break webhook HMAC verification', () => {
  it('hmacVerify still verifies from meta.rawBody, and the stored row has neither the signature nor rawBody', async () => {
    const secret = 'whsec_fake';
    const body = JSON.stringify({ id: 'evt_1', amount: 100 });
    const t = 1_700_000_000;
    const sig = createHmac('sha256', secret).update(`${t}.${body}`).digest('hex');

    const src = webhook({ vendor: 'stripe', verify: hmacVerify({ secret }) });
    let verified: boolean | undefined;
    const mod = defineEvent({
      name: 'stripe.any',
      detector: src.detector((ctx: WebhookDetectorContext) => { verified = ctx.signatureVerified; return true; }),
      jobs: [job(() => {})],
    });
    const batches: ObservabilityBatch[] = [];
    const kit = createEventKit(src)
      .use(observability, { sink: (b: ObservabilityBatch) => void batches.push(structuredClone(b)) })
      .registerEvents([mod]);

    await kit.handle(JSON.parse(body), { meta: { headers: { 'stripe-signature': `t=${t},v1=${sig}` }, rawBody: body } });

    expect(verified).toBe(true);
    const ctx = contextOf(batches[batches.length - 1]!);
    expect(ctx.headers['stripe-signature']).toBe(REDACTED);
    expect('rawBody' in ctx).toBe(false);
    expect(JSON.stringify(batches)).not.toContain(sig);
  });
});

describe('redactRequestMeta (unit)', () => {
  const opts = { sensitive: sensitiveNameMatcher(), captureRawBody: false };

  it('the placeholder is the fixed string "[redacted]"', () => {
    expect(REDACTED).toBe('[redacted]');
  });

  it('redacts sensitive keys in other meta keys too, and passes the rest through untouched', () => {
    const replay = { of: 'inv-1', token: 'fake-replay-token' };
    expect(redactRequestMeta({ headers: { authorization: FAKE_BEARER }, replay, method: 'POST', rawBody }, opts)).toEqual({
      headers: { authorization: REDACTED },
      replay: { of: 'inv-1', token: REDACTED },
      method: 'POST',
    });
  });

  it('a cycle in meta is copied as a cycle, without the secret and without touching the original', () => {
    const inner: Record<string, unknown> = { authorization: FAKE_BEARER };
    inner['self'] = inner;
    const meta = { headers: { 'content-type': 'application/json' }, inner };
    const out = redactRequestMeta(meta, opts) as { inner: Record<string, unknown> };
    expect(out.inner['authorization']).toBe(REDACTED);
    expect(out.inner['self']).toBe(out.inner);
    expect(inner['authorization']).toBe(FAKE_BEARER);
  });

  it('returns a meta that is not a plain object as is', () => {
    expect(redactRequestMeta(null, opts)).toBe(null);
    expect(redactRequestMeta('raw', opts)).toBe('raw');
    const arr = [{ rawBody }];
    expect(redactRequestMeta(arr, opts)).toBe(arr);
  });

  it('leaves headers/query that are not plain objects as they are', () => {
    const list = ['authorization'];
    expect(redactRequestMeta({ headers: list, query: 'token=x', rawBody }, opts)).toEqual({ headers: list, query: 'token=x' });
    expect(redactRequestMeta({ headers: null }, opts)).toEqual({ headers: null });
  });
});

// Bug #11392 (hopdrive/sdk): services stored Hasura's `passphrase` and callers' bearer
// tokens in `context_data`. These pin the list that bug asked for, as the stored record
// shows it, with the header names in the case they arrive in.
describe('observability redaction: the stored record (sdk #11392)', () => {
  const FAKE_COOKIE = 'session=fake-cookie-5555';
  const FAKE_SET_COOKIE = 'sid=fake-set-cookie-6666; HttpOnly';
  const FAKE_CLIENT_SECRET = 'fake-client-secret-7777';
  const FAKE_ACCESS_TOKEN = 'fake-access-token-8888';
  const FAKE_API_KEY = 'fake-api-key-9999';
  const FAKE_PASSWORD = 'fake-password-aaaa';
  const ALL = [
    FAKE_PASSPHRASE, FAKE_BEARER, FAKE_ADMIN_SECRET, FAKE_COOKIE, FAKE_SET_COOKIE,
    FAKE_CLIENT_SECRET, FAKE_ACCESS_TOKEN, FAKE_API_KEY, FAKE_PASSWORD,
  ];

  async function storedContext(meta: Record<string, unknown>) {
    const batches: ObservabilityBatch[] = [];
    const kit = createEventKit(fakeSource())
      .use(observability, { sink: (b: ObservabilityBatch) => void batches.push(structuredClone(b)), persistJobsAtStart: 'await' })
      .registerEvents([okModule()]);
    await kit.handle(payload, { meta });
    return { batches, ctx: batches[batches.length - 1]!.invocation.context_data as Record<string, any> };
  }

  it('redacts each secret header, whatever its case, and keeps every other header as sent', async () => {
    const harmless = {
      'Content-Type': 'application/json',
      'User-Agent': 'hasura-graphql-engine/v2.40.0',
      'x-hasura-role': 'driver',
      'x-hasura-user-id': '42',
      'x-hasura-tracking-token': 'svc|corr|job',
      host: 'lanes.hopdrive.io',
      accept: '*/*',
    };
    const { batches, ctx } = await storedContext({
      headers: {
        Passphrase: FAKE_PASSPHRASE,
        Authorization: FAKE_BEARER,
        Cookie: FAKE_COOKIE,
        'Set-Cookie': FAKE_SET_COOKIE,
        'X-Hasura-Admin-Secret': FAKE_ADMIN_SECRET,
        'x-client-secret': FAKE_CLIENT_SECRET,
        'X-Access-Token': FAKE_ACCESS_TOKEN,
        'x-api-key': FAKE_API_KEY,
        'x-db-password': FAKE_PASSWORD,
        ...harmless,
      },
      query: { page: '2' },
    });

    expect(ctx['headers']).toEqual({
      Passphrase: REDACTED,
      Authorization: REDACTED,
      Cookie: REDACTED,
      'Set-Cookie': REDACTED,
      'X-Hasura-Admin-Secret': REDACTED,
      'x-client-secret': REDACTED,
      'X-Access-Token': REDACTED,
      'x-api-key': REDACTED,
      'x-db-password': REDACTED,
      ...harmless,
    });
    expect(ctx['query']).toEqual({ page: '2' });
    // every write, not just the final one
    const wire = JSON.stringify(batches);
    for (const secret of ALL) expect(wire).not.toContain(secret);
  });

  it('redacts secrets nested anywhere in meta: objects, arrays, and multi-value headers', async () => {
    const { batches, ctx } = await storedContext({
      headers: { 'set-cookie': [FAKE_SET_COOKIE, 'other=fake'], 'content-type': 'application/json' },
      query: { apiKey: FAKE_API_KEY, page: '2' },
      method: 'POST',
      forwarded: {
        hop: 1,
        headers: { authorization: FAKE_BEARER, 'x-request-id': 'req-1' },
        upstream: [
          { name: 'hasura', headers: { passphrase: FAKE_PASSPHRASE, 'content-type': 'application/json' } },
          { name: 'proxy', credentials: { password: FAKE_PASSWORD, user: 'svc' } },
        ],
      },
      client: { session: { 'x-hasura-admin-secret': FAKE_ADMIN_SECRET, accessToken: FAKE_ACCESS_TOKEN, cookie: FAKE_COOKIE } },
    });

    expect(ctx).toEqual({
      headers: { 'set-cookie': REDACTED, 'content-type': 'application/json' },
      query: { apiKey: REDACTED, page: '2' },
      method: 'POST',
      forwarded: {
        hop: 1,
        headers: { authorization: REDACTED, 'x-request-id': 'req-1' },
        upstream: [
          { name: 'hasura', headers: { passphrase: REDACTED, 'content-type': 'application/json' } },
          { name: 'proxy', credentials: { password: REDACTED, user: 'svc' } },
        ],
      },
      client: { session: { 'x-hasura-admin-secret': REDACTED, accessToken: REDACTED, cookie: REDACTED } },
    });
    const wire = JSON.stringify(batches);
    for (const secret of ALL) expect(wire).not.toContain(secret);
  });
});
