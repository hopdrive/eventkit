// ADR-046: `hasuraAction({ passphrase })` refuses anything that isn't Hasura before
// detection, on both the classic and the v2 Netlify platforms.
import { describe, it, expect } from 'vitest';
import { createEventKit, job } from '../../index.js';
import { netlifyPlatform } from '../platform-netlify/index.js';
import { netlifyV2Platform } from '../platform-netlify-v2/index.js';
import { hasuraAction } from '../source-hasura.js';

const payload = { action: { name: 'ping' }, input: {}, session_variables: { 'x-hasura-role': 'driver' } };

function kit(secret: string | undefined | (() => string | undefined), ran: { count: number }) {
  return createEventKit(hasuraAction({ passphrase: { header: 'passphrase', secret } })).registerEvents([
    hasuraAction.defineEvent({
      name: 'ping',
      detector: ctx => ctx.actionName === 'ping',
      jobs: [job(() => void (ran.count += 1), { name: 'pong' })],
    }),
  ]);
}

const classic = (headers: Record<string, string>, httpMethod = 'POST') => ({
  httpMethod,
  headers,
  body: JSON.stringify(payload),
});

async function callClassic(
  secret: string | undefined | (() => string | undefined),
  headers: Record<string, string>,
  httpMethod = 'POST'
) {
  const ran = { count: 0 };
  const res = (await kit(secret, ran).use(netlifyPlatform).handler()(classic(headers, httpMethod), {})) as {
    statusCode: number;
    body: string;
  };
  return { status: res.statusCode, body: res.body, ran: ran.count };
}

describe('hasuraAction passphrase (classic platform)', () => {
  it('runs the work when the header matches', async () => {
    const r = await callClassic('s3cret', { passphrase: 's3cret' });
    expect(r.status).toBe(200);
    expect(r.ran).toBe(1);
  });

  it('matches the header name case-insensitively', async () => {
    expect((await callClassic('s3cret', { PassPhrase: 's3cret' })).status).toBe(200);
  });

  it('answers 401 to a wrong or missing passphrase, and runs nothing', async () => {
    for (const headers of [{ passphrase: 'nope' }, {}, { passphrase: 's3cre' }]) {
      const r = await callClassic('s3cret', headers);
      expect(r.status).toBe(401);
      expect(r.ran).toBe(0);
    }
  });

  it('answers 500 when the site has no secret, even with no header', async () => {
    for (const secret of [undefined, '', () => undefined]) {
      const r = await callClassic(secret, {});
      expect(r.status).toBe(500);
      expect(r.ran).toBe(0);
    }
  });

  it('answers 405 to anything but POST', async () => {
    const r = await callClassic('s3cret', { passphrase: 's3cret' }, 'GET');
    expect(r.status).toBe(405);
    expect(r.ran).toBe(0);
  });

  it('reads a function secret on every request', async () => {
    let current = 'first';
    const secret = () => current;
    expect((await callClassic(secret, { passphrase: 'first' })).status).toBe(200);
    current = 'second';
    expect((await callClassic(secret, { passphrase: 'first' })).status).toBe(401);
  });
});

describe('hasuraAction passphrase (Netlify v2)', () => {
  async function callV2(headers: Record<string, string>, method = 'POST') {
    const ran = { count: 0 };
    const handler = kit('s3cret', ran).use(netlifyV2Platform).handler<[Request]>();
    const init: RequestInit = { method, headers };
    if (method === 'POST') init.body = JSON.stringify(payload);
    const res = (await handler(new Request('https://example.test/fn', init))) as Response;
    return { status: res.status, ran: ran.count };
  }

  it('runs on a match and refuses a miss', async () => {
    expect(await callV2({ passphrase: 's3cret', 'content-type': 'application/json' })).toEqual({ status: 200, ran: 1 });
    expect(await callV2({ passphrase: 'nope', 'content-type': 'application/json' })).toEqual({ status: 401, ran: 0 });
  });

  it('answers 405 to a GET', async () => {
    expect((await callV2({ passphrase: 's3cret' }, 'GET')).status).toBe(405);
  });
});

describe('hasuraAction without passphrase', () => {
  it('is unchanged: no check, no header needed', async () => {
    const ran = { count: 0 };
    const handler = createEventKit(hasuraAction)
      .use(netlifyPlatform)
      .registerEvents([
        hasuraAction.defineEvent({
          name: 'ping',
          detector: () => true,
          jobs: [job(() => void (ran.count += 1), { name: 'pong' })],
        }),
      ])
      .handler();
    const res = (await handler(classic({}), {})) as { statusCode: number };
    expect(res.statusCode).toBe(200);
    expect(ran.count).toBe(1);
  });
});
