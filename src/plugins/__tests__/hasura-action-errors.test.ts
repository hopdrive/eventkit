// ADR-046: the action error codes, and that they survive a real kit from a job throw to
// the reply Hasura sees.
import { describe, it, expect } from 'vitest';
import { createEventKit, job, ActionError } from '../../index.js';
import { netlifyPlatform } from '../platform-netlify/index.js';
import {
  hasuraAction,
  ACTION_ERROR_CODES,
  ActionFailure,
  actionOk,
  actionFail,
  isActionErrorCode,
  toActionFailure,
} from '../source-hasura.js';

describe('ActionFailure', () => {
  it('is an ActionError carrying a listed code', () => {
    const failure = new ActionFailure(ACTION_ERROR_CODES.conflict, 'already canceled');
    expect(failure).toBeInstanceOf(ActionError);
    expect(failure.name).toBe('ActionError');
    expect(failure.code).toBe('action_conflict');
    expect(failure.message).toBe('already canceled');
  });
});

describe('ActionResult', () => {
  it('wraps success and failure', () => {
    expect(actionOk({ url: 'u' })).toEqual({ ok: true, data: { url: 'u' } });
    expect(actionFail(ACTION_ERROR_CODES.notFound, 'gone')).toEqual({
      ok: false,
      code: 'action_not_found',
      message: 'gone',
    });
  });
});

describe('isActionErrorCode', () => {
  it('accepts the seven and nothing else', () => {
    for (const code of Object.values(ACTION_ERROR_CODES)) expect(isActionErrorCode(code)).toBe(true);
    for (const code of ['forbidden', 'INVALID_CREDENTIALS', '', undefined, 7])
      expect(isActionErrorCode(code)).toBe(false);
  });
});

describe('toActionFailure', () => {
  it('keeps a listed code from an ActionFailure, an ActionError or a plain object', () => {
    expect(toActionFailure(new ActionFailure(ACTION_ERROR_CODES.forbidden, 'no'))).toEqual({
      ok: false,
      code: 'action_forbidden',
      message: 'no',
    });
    expect(toActionFailure(new ActionError('gone', 'action_not_found')).code).toBe('action_not_found');
    expect(toActionFailure({ name: 'ActionError', message: 'gone', code: 'action_not_found' })).toEqual({
      ok: false,
      code: 'action_not_found',
      message: 'gone',
    });
  });

  it('turns an unlisted code or a plain bug into action_failed, keeping the message', () => {
    expect(toActionFailure(new ActionError('legacy', 'INVALID_CREDENTIALS'))).toEqual({
      ok: false,
      code: 'action_failed',
      message: 'legacy',
    });
    expect(toActionFailure({ message: 'odd', code: 'ECONNRESET' })).toEqual({
      ok: false,
      code: 'action_failed',
      message: 'odd',
    });
    expect(toActionFailure(new TypeError('x is undefined')).message).toBe('x is undefined');
    expect(toActionFailure('boom').message).toBe('boom');
  });

  it('never returns an empty message', () => {
    for (const e of [undefined, null, {}, new Error(''), '']) expect(toActionFailure(e).message).toBe('Action failed');
  });
});

describe('through a kit', () => {
  const payload = { action: { name: 'cancelMove' }, input: {}, session_variables: { 'x-hasura-role': 'driver' } };

  async function reply(error: unknown) {
    const handler = createEventKit(hasuraAction)
      .use(netlifyPlatform)
      .registerEvents([
        hasuraAction.defineEvent({
          name: 'move.cancel.requested',
          detector: ctx => ctx.actionName === 'cancelMove',
          jobs: [
            job(
              () => {
                throw error;
              },
              { name: 'cancel' }
            ),
          ],
        }),
      ])
      .handler({
        after: {
          fromResults: result => {
            const failed = result.events.flatMap(e => e.jobs).find(j => j.status !== 'completed');
            if (failed) {
              const { code, message } = toActionFailure(failed.error);
              throw new ActionFailure(code, message);
            }
            return { ok: true };
          },
        },
      });
    const res = (await handler({ httpMethod: 'POST', body: JSON.stringify(payload) }, {})) as {
      statusCode: number;
      body: string;
    };
    return {
      status: res.statusCode,
      body: JSON.parse(res.body) as { message: string; extensions?: { code?: string } },
    };
  }

  it('keeps a job-thrown ActionFailure code all the way to extensions.code', async () => {
    expect(await reply(new ActionFailure(ACTION_ERROR_CODES.conflict, 'already canceled'))).toEqual({
      status: 400,
      body: { message: 'already canceled', extensions: { code: 'action_conflict' } },
    });
  });

  it('replies action_failed for an unplanned bug', async () => {
    expect((await reply(new TypeError('x is undefined'))).body).toEqual({
      message: 'x is undefined',
      extensions: { code: 'action_failed' },
    });
  });
});
