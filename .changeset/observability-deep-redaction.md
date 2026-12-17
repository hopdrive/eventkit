---
'hopdrive-eventkit': patch
---

Observability redacts secrets anywhere in the request meta it stores, not only one level down in `headers` and `query`.

- `context_data` now has every key with a sensitive name redacted at any depth: nested objects, arrays, and any key a platform or caller puts on `RequestContext.meta`. Before this, only the top level of `headers` and `query` was checked, so a secret one level deeper (for example a forwarded `headers` object inside another key) was stored as sent.
- The default denylist also matches names containing `password`, `passwd` or `key`. `key` covers `api-key` and `apikey`, which were already on it, plus names like `x-functions-key` and a query param `key`.

The marker is still `'[redacted]'`, and the key stays so a reader can tell the value was sent. Upgrading: a key like `idempotency-key` or `x-request-key` is now stored as `'[redacted]'`. `x-hasura-tracking-token` is still kept for replay.
