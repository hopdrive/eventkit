---
'hopdrive-eventkit': minor
---

Observability no longer stores request secrets, and `captureSourcePayload: false` no longer breaks the insert.

**Behaviour change (on by default):** the observability plugin used to write `RequestContext.meta` to `invocations.context_data` as is: every request header (the Hasura `passphrase`, `authorization`, cookies, signatures), the query, and `rawBody`. Before any sink sees it now (every write: job-start, periodic and final):

- Sensitive headers and query params keep their key with the value `'[redacted]'`. Default denylist, case-insensitive: `passphrase`, `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, and any name containing `secret`, `signature`, `token` (except eventkit's own `x-hasura-tracking-token`), `api-key` or `apikey`.
- `rawBody` is no longer stored. `captureRawBody: true` stores it again (e.g. for webhook signature debugging). It stays on `RequestContext.meta`, so webhook HMAC verification is unaffected.

New options:

- `redact.headers`: extra names (strings, matched case-insensitively, or RegExps) or a `(name) => boolean`, added to the defaults; `redact.extendDefaults: false` replaces the defaults.
- `redact.payload`: `(payload) => storedCopy` to redact `source_event_payload`, or `false` to never store it (same as `captureSourcePayload: false`).
- `captureRawBody` (default `false`).

Fix: `source_event_payload` is `jsonb NOT NULL`, but with `captureSourcePayload: false` (or an empty payload) the plugin left it out, so every invocation insert failed. It is now always set: `{ redacted: true, reason: 'capture-disabled' | 'redact-payload' | 'redact-error' | 'empty' }` when the payload isn't stored.

Upgrading: anything that read headers or `rawBody` back out of `context_data` gets `'[redacted]'` or nothing. A future Console webhook replay that re-sends the stored `rawBody` needs `captureRawBody: true` on that service. Rows written before the upgrade are not changed.
