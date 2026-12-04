// =============================================================================
// Hasura Action error codes (ADR-046)
// =============================================================================
// `ActionError(message, code?)` (core) sets the wire shape Hasura surfaces to the GraphQL
// client, `{ message, extensions: { code } }`, and leaves `code` free-form. A client that
// calls actions from several services then has to know each one's codes to decide what
// to do with a failure. These are the codes an action handler picks from instead. Each
// tells the caller one thing: sign in again, show the error, or retry.
//
// | code                    | the caller should |
// |-------------------------|-------------------|
// | action_unauthenticated  | sign in again     |
// | action_forbidden        | sign in again     |
// | action_invalid_input    | show the error    |
// | action_not_found        | show the error    |
// | action_conflict         | show the error    |
// | action_upstream_failed  | retry             |
// | action_failed           | retry             |
//
// A client should treat any other code as a server error. Adding one here means every
// client that classifies on this list has to learn it.
import { ActionError } from '../../core/index.js';

/** The `extensions.code` values an action handler returns. */
export const ACTION_ERROR_CODES = {
  /** No usable caller identity on the session. */
  unauthenticated: 'action_unauthenticated',
  /** Identity present, but this caller may not do this. */
  forbidden: 'action_forbidden',
  /** The input failed validation. The same payload can never succeed. */
  invalidInput: 'action_invalid_input',
  /** The target doesn't exist, or this caller can't see it. */
  notFound: 'action_not_found',
  /** A state guard refused (already canceled, wrong status). */
  conflict: 'action_conflict',
  /** A third party the handler depends on failed. Worth another attempt. */
  upstreamFailed: 'action_upstream_failed',
  /** Anything unclassified. The fallback, not a first choice. */
  failed: 'action_failed',
} as const;

export type ActionErrorCode = (typeof ACTION_ERROR_CODES)[keyof typeof ACTION_ERROR_CODES];

const KNOWN_CODES: ReadonlySet<string> = new Set(Object.values(ACTION_ERROR_CODES));

/** True when `code` is one of {@link ACTION_ERROR_CODES}. */
export function isActionErrorCode(code: unknown): code is ActionErrorCode {
  return typeof code === 'string' && KNOWN_CODES.has(code);
}

/**
 * An `ActionError` whose code must come from {@link ACTION_ERROR_CODES}, code first
 * because the code is the decision. Thrown from `prepare` or `after.fromResults` it is
 * the reply. Thrown in a job, the job's `SerializedError` keeps the code, and
 * {@link toActionFailure} reads it back.
 */
export class ActionFailure extends ActionError {
  declare readonly code: ActionErrorCode;

  constructor(code: ActionErrorCode, message: string) {
    super(message, code);
  }
}

/** The failure half of an {@link ActionResult}. */
export interface ActionResultFailure {
  ok: false;
  code: ActionErrorCode;
  message: string;
}

/** What a job returns when it reports failure as data rather than by throwing. */
export type ActionResult<T> = { ok: true; data: T } | ActionResultFailure;

/** The success half of an {@link ActionResult}. */
export function actionOk<T>(data: T): ActionResult<T> {
  return { ok: true, data };
}

/** The failure half of an {@link ActionResult}. */
export function actionFail(code: ActionErrorCode, message: string): ActionResultFailure {
  return { ok: false, code, message };
}

/**
 * Anything thrown, as a listed code and a message. A listed `code` is kept, whether it
 * sits on an `ActionFailure`, an `ActionError` or a failed job's `SerializedError` (a
 * plain object). The check reads the field rather than using `instanceof`, which fails
 * across bundled copies of the package. Anything else is `action_failed`, which callers
 * retry. Never throws, and never returns an empty message.
 */
export function toActionFailure(error: unknown): ActionResultFailure {
  const e = error as { code?: unknown; message?: unknown } | null | undefined;
  const message =
    e && typeof e === 'object' && typeof e.message === 'string' && e.message
      ? e.message
      : typeof error === 'string' && error
      ? error
      : 'Action failed';
  if (e && typeof e === 'object' && isActionErrorCode(e.code)) {
    return { ok: false, code: e.code, message };
  }
  return { ok: false, code: ACTION_ERROR_CODES.failed, message };
}
