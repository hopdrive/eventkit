---
'hopdrive-eventkit': minor
---

The `hasuraAction` source now carries what every action handler used to write for itself.

- **Error codes.** `ACTION_ERROR_CODES` from `hopdrive-eventkit/sources/hasura`: seven `extensions.code` values, each telling the caller to sign in again, show the error, or retry. `ActionFailure(code, message)` is an `ActionError` limited to them. `toActionFailure(error)` reads a listed code back from anything thrown, including a failed job's `SerializedError`, and maps the rest to `action_failed`. `actionOk`, `actionFail` and `isActionErrorCode` round it out.
- **Passphrase.** `hasuraAction({ passphrase: { header, secret } })` refuses a request before detection: 405 for a non-POST, 500 when `secret` is unset, 401 for a wrong or missing header (constant-time compare). `secret` may be a function, read per request. Without the option nothing changes.
- **Claims.** `ctx.sessionVariables.claims` holds every session variable, keys lowercased. `role`, `userId` and `email` now also read lowercased keys.
- The classic, v2 and Lambda platforms put the HTTP `method` on `request.meta`, beside `headers` and `query`.

Additive. Code that compares `ctx.sessionVariables` with `toEqual` will see the new `claims` field.
