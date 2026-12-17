# eventkit

Source-agnostic business-event execution framework. It's the successor to
`@hopdrive/hasura-event-detector`. Hasura becomes one *source adapter* among many
(webhooks, cron, and more) instead of the center of the architecture. You name business
events, declare the jobs they run, and the runtime detects them, runs them, observes
them, and (optionally) makes them durable.

> **Status: built, shipping soon.** The runtime detects and runs jobs end to end for
> Hasura DB triggers (`hasuraEvent`), scheduled triggers (`hasuraCron`), vendor webhooks
> (`webhook`), and Hasura Actions (`hasuraAction`), with the built-in plugins, the
> platform adapters, and the request/response capability. Not on npm yet. The design
> record lives in `docs/planning/`. A few items below are marked **planned**, meaning
> specified but not built yet.

---

## Install

```bash
npm install hopdrive-eventkit
```

> Not published to npm yet (see status above) — the command above is how you'll install it
> once it ships. Until then, consume it via a local file link / workspace.

Dual ESM/CJS, TypeScript types included. Import the **family barrels** —
`eventkit/sources`, `/platforms`, `/plugins` — for clean, few-line imports;
the package is `sideEffects`-free, so a function only bundles the sources/plugins it
actually names. (Granular subpaths like `/plugins/observability` remain available for the
tightest possible bundle.)

## Quick start

```ts
import { createEventKit, defineEvent, job } from 'hopdrive-eventkit';
import { hasuraEvent } from 'hopdrive-eventkit/sources';
import { netlifyPlatform } from 'hopdrive-eventkit/platforms';
import { observability, graphqlSink } from 'hopdrive-eventkit/plugins';
import { sendOfferSMS, notifyOrg } from './jobs';
import { initSdk } from './lib/sdk';

// 1. An event module is DECLARATIVE: a detector + the jobs that run when it fires.
const appointmentReady = defineEvent({
  name: 'appointment.ready',
  detector: hasuraEvent.detector((ctx) => {
    switch (ctx.operation) {
      case 'INSERT': {
        const insertedReady = ctx.newRow?.status === 'ready';
        return insertedReady;
      }
      case 'UPDATE': {
        const becameReady = ctx.columnChanged('status') && ctx.newRow?.status === 'ready';
        return becameReady;
      }
      default:
        return false;
    }
  }),
  // runs once before the jobs; merged into every job's ctx.input
  prepare: (ctx) => ({ sdk: initSdk(), appointment: ctx.newRow }),
  // a STATIC list, the runtime runs them. no handler body.
  // a bare function IS a job; wrap with job() only to pass options.
  jobs: [sendOfferSMS, job(notifyOrg, { retries: 3 })],
});

// 2. Build the kit ONCE at module scope; register the source (positional) + plugins.
const kit = createEventKit(hasuraEvent)
  .use(netlifyPlatform)
  .use(observability, { sink: graphqlSink({ endpoint: process.env.GQL_URL, adminSecret: process.env.GQL_SECRET }) })
  .registerEvents([appointmentReady]);

// 3. The platform adapter owns the (event, context) signature and the response.
export const handler = kit.handler();
```

A job is a plain function of one context:

```ts
export async function sendOfferSMS(ctx) {
  const { sdk, appointment } = ctx.input;   // shared (from prepare) + per-job input
  ctx.log.info('sending offer SMS', { appointmentId: appointment.id });
  return sdk.sms.send(/* … */);             // return value is recorded as the job output
}
```

## The model

EventKit answers the same three questions for every inbound signal, regardless of source:

| Question | Becomes |
|---|---|
| What came into the system? | a normalized **EventEnvelope** |
| What business event did it represent? | a named **DetectedEvent** (your `detector`) |
| What work ran because of it? | a recorded **JobExecution** per `job` |

Those three answers are the entire runtime data model. Observability, durability, and
flow tooling all build on top of them.

## Event modules (`defineEvent`)

A module is a declarative record. There's no handler function. You declare the jobs and
the runtime runs them.

```ts
hasuraEvent.defineEvent<Row>({   // the source-scoped builder types every inline (ctx) => seam
  name,           // business event name (the identity)
  detector,       // (ctx) => boolean. the predicate, keep the switch house style
  prepare?,       // (ctx) => shared. runs once, merges into every job's input
  jobs?,          // a STATIC list of bare functions (or job(fn, opts) when you need options)
  run?,           // RunOptions for the batch (timeoutMs / metadata). jobs always run parallel;
                  //   mode:'series' + continueOnFailure are a planned future control (ADR-031)
  metadata?,      // registration-time hints for tooling
});  // a module must declare jobs — the HTTP reply is NOT a module concern

// The endpoint's ONE reply is declared at the INVOCATION layer (ADR-026, re-amended):
//   kit.handler({
//     before?,     // pre-dispatch gate (auth / method); returning a value short-circuits
//     after?,      // the reply declaration:
//                  //   { body }              a constant; the work can't change it
//                  //   { fromResults: (result) => output }  business logic over the typed
//                  //       rollup (InvocationResult: every EventOutcome + JobExecution)
//                  //   + optional status/headers (web-standard ResponseInit, as data)
//   })
// "202 now, then the work" is a PLATFORM choice (netlifyBackgroundPlatform), not an after mode.
```

Three rules keep every event chain deterministic and analyzable:

- **No conditional job inclusion.** `jobs` is a static literal, so there's no handler body
  to branch in. A condition either *defines a different event* (put it in a `detector` and
  give it a name) or *means a job has nothing to do* (short-circuit at the top of the job
  on its own `ctx.input`).
- **No fan-out.** The job set is fixed. Data-driven multiplicity goes *inside a job*, or
  via DB writes that trigger further events. Never N emitted jobs.
- **No inter-job dependencies.** Sibling jobs are mutually ignorant of each other's
  existence, result, order, and input. A job behaves the same no matter which siblings
  exist.

`prepare` is where shared, request-scoped references go (an initialized `sdk`, a fetched
row, helper closures). Input merges lowest to highest: plugin baselines, then `prepare`,
then per-job `input`.

## Kit-level `prepare` → `ctx.provided`

Module `prepare` only reaches *one event's* jobs. When several events (and their detectors)
on a function need the **same** live dependency built **once per request** — a GraphQL
executor, an authenticated vendor client, a resolved tenant config — declare a **kit-level
`prepare`** as a reserved key on `createEventKit`'s config:

```ts
import { createFetchExecutor } from '@hopdrive/sdk-core';

const kit = createEventKit(hasuraEvent, {
  // runs ONCE per invocation (after normalize, before detection)
  prepare: () => ({ executor: createFetchExecutor({ url, adminSecret }) }),
})
  .use(netlifyV2Platform)
  .registerEvents(events);

// available as the SAME instance on every detector, module prepare, and job:
//   detector: (ctx) => ctx.provided.executor && ctx.columnChanged('status')
//   job:      (ctx) => ctx.provided.executor.mutate(UpdateLane, { ... })
```

- **Scope:** once per **invocation** → `ctx.provided` on **every** detector, module
  `prepare`, and job. (Module `prepare` is once per **event** → `ctx.input`; per-job `input`
  is once per **job**.)
- **Request-scoped, never serialized.** Unlike `envelope.meta` (persisted to observability),
  `provided` is the right home for a **live** object. Defaults to `{}` when unset.
- Also runs under `dryRun` (so detectors reading `ctx.provided` behave identically) — keep it
  cheap. A throw aborts the invocation cleanly (reported as phase `prepare`); no jobs run.
- Replaces the need to hand-roll an `augmentJobContext` plugin for shared refs.

## Jobs (`job()`)

A job in the `jobs` array is just a function reference, and the runtime wraps it for you.
You only reach for `job(fn, { ... })` when you need to override a setting for that one job.
Pass the options as the second argument.

```ts
job(fn, {
  retries?,            // in-process retry attempts (durable/delayed retries are Batch')
  timeoutMs?,          // per-job deadline; runtime marks it `timed_out`
  name?,               // stable identity for observability (else fn.name, set it to survive minification)
  tags?,               // labels
  input?,              // live data: an object OR a pure (ctx) => object mapper; merges highest
  metadata?,           // serializable; persisted by Batch, recorded by Observability
});
```

**Jobs always run in parallel with isolated failures.** A failing job never blocks,
cancels, or skips a sibling (ADR-014). This is fixed, not configurable. The `run.mode`
(`'series'`) switch and `continueOnFailure` are a **planned future control, not enabled in
this release** (ADR-031). Series invites the sequential inter-job coupling the declarative
model removes. `run` today carries `timeoutMs` / `metadata`.

> There is **no public `run()`**. The runtime runs the declared `jobs` (ADR-025).

## Sources

A source normalizes an inbound signal and supplies the typed context. **Exactly one per
kit** (the positional arg to `createEventKit`).

- **`hasuraEvent`**. Hasura DB event triggers. Detector context: `operation` (branch on it
  with a `switch`; `case 'MANUAL': return false` suppresses console edits),
  `oldRow`/`newRow`/`row`, `columnChanged()`/`columnAdded()`/`columnRemoved()`,
  `previousValue()`/`currentValue()`.
  Authoring helpers `hasuraEvent.detector<Row>(fn)` / `hasuraEvent.prepare<Row>(fn)`.
- **`hasuraCron`**. Hasura scheduled triggers. Context: `scheduleName`, `scheduledAt`,
  `payload`.
- **`webhook`**. Vendor webhooks (`{ vendor, verify, eventTypeHeader, rejectUnverified? }`).
  The context exposes `signatureVerified`, `vendor`, `eventType`, `body`. `verify` runs once
  (before `normalize`) and annotates `signatureVerified`; the detector decides. Set
  `rejectUnverified: true` (ADR-030) to instead reject a bad signature with 401 before any
  module runs. A status-contract vendor (Stripe) declares the reply at the invocation
  layer — `kit.handler({ after: { body } })` for a constant receipt, or `{ fromResults }`
  with a thrown `ClientError(status, ...)`.
- **`hasuraAction`**. A **request/response** source for Hasura Actions
  (`sourceType:'action'`, gated by Hasura's permission model). Context: `actionName`,
  `input`, `sessionVariables`, `requestQuery?`. The action's work runs as jobs; `kit.handler({ after: { fromResults } })` returns the
  output composed from the rollup, and the generic platform adapter you register (`netlifyV2Platform`/`netlifyPlatform`/
  `lambdaPlatform`) maps it to 2xx. A thrown `ActionError(message, code?)` maps to 4xx
  `{ message, extensions: { code? } }` (no dedicated action platform). The bespoke `app-*`
  endpoints get *converted* to actions over time (see the migration playbook), not migrated.

  **Passphrase (ADR-046).** `hasuraAction({ passphrase: { header, secret } })` refuses
  anything that isn't Hasura before detection: 405 for a non-POST, 500 when `secret` is
  unset (so broken config doesn't read as an attack), and 401 for a wrong or missing header,
  compared in constant time. `secret` may be a function, read per request. Pair it with
  `forward_client_headers: false` on the action, so the header can only come from Hasura.
  `ctx.sessionVariables.claims` holds every session variable, keys lowercased, for claims
  beyond role, user id and email. What those claims mean is the application's business.

  **Error codes (ADR-046).** `ActionError` leaves `code` free-form. `ACTION_ERROR_CODES`
  (from `eventkit/sources/hasura`) is the list to pick from, so a client can act on any
  action's failure without knowing which service sent it:

  | Code | The caller should |
  |---|---|
  | `action_unauthenticated`, `action_forbidden` | sign in again |
  | `action_invalid_input`, `action_not_found`, `action_conflict` | show the error |
  | `action_upstream_failed`, `action_failed` | retry |

  `ActionFailure(code, message)` is an `ActionError` limited to those codes.
  `toActionFailure(error)` reads a listed code back from anything thrown, including a failed
  job's `SerializedError`, and maps everything else to `action_failed`. `actionOk` and
  `actionFail` build an `ActionResult` for jobs that return failure as data.

  ```ts
  import { hasuraAction, toActionFailure, ActionFailure } from 'hopdrive-eventkit/sources/hasura';

  const kit = createEventKit(hasuraAction({ passphrase: { header: 'passphrase', secret: () => process.env.HDB_EVT_SEC } }))
    .use(netlifyV2Platform)
    .registerEvents(events);

  export default kit.handler({
    after: {
      fromResults: result => {
        const failed = result.events.flatMap(e => e.jobs).find(j => j.status !== 'completed');
        if (failed) {
          const { code, message } = toActionFailure(failed.error);
          throw new ActionFailure(code, message);
        }
        return result.events[0]?.jobs[0]?.output;
      },
    },
  });
  ```

## Plugins

Generic and config-driven, registered via `kit.use(plugin, config?)`. I/O plugins take an
**injected transport seam** (`sink` / `store` / `logger` / `send`). They never read
`process.env`. The app passes the config.

| Plugin | Subpath | Registers |
|---|---|---|
| `observability` | `/plugins/observability` | `{ sink, strict?, persistJobsAtStart?, redact?, captureRawBody? }`. Buffers Invocation→Event→Job and writes it at invocation end (after the response, where the platform allows) |
| `graphqlSink` | `/plugins/observability/graphql-sink` | the built-in observability `sink` (bulk-upsert to Hasura, one request per batch) |
| `batch` | `/plugins/batch` | `{ store, logFlush? }`. Durability. `requires:['source:hasura']` |
| `loopGuard` | `/plugins/loop-guard` | `{ field?, serviceId?, codec? }`. Inbound provenance into `envelope.meta` |
| `grafana` | `/plugins/transports/grafana` | `{ logger }` (bridge to sdk-server-logger) or `{ grafana: { endpoint, auth } }` (direct Loki) |
| `sentry` | `/plugins/transports/sentry` | `{ dsn?, send? }`. Forwards `onError` |

> Durability is **emergent from registering `batch`**. There's no `durable` flag, and
> the job stays batch-unaware. A built-in `graphqlBatchJobStore` is *planned*. Until then,
> provide your own `store.update(id, fields)`. These plugins are generic (ADR-024), so
> there's no separate `@hopdrive/app-eventkit` package. HopDrive just supplies config presets.

### What observability stores from the request

`observability` writes `RequestContext.meta` (headers, query, raw body) to
`invocations.context_data` and the source payload to `source_event_payload`. Before any
sink sees them (every write: job-start, periodic and final):

- **Sensitive headers and query params are redacted**, and so is any other key in `meta`
  with a sensitive name, at any depth (nested objects and arrays included). The key
  stays, the value becomes `'[redacted]'`. Default denylist (case-insensitive):
  `passphrase`, `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, and any
  name containing `secret`, `signature`, `token` (except `x-hasura-tracking-token`),
  `password`, `passwd` or `key` (so `x-api-key` and `apikey`).
- **`rawBody` is not stored** unless you pass `captureRawBody: true` (e.g. to debug a
  webhook signature). It stays on `meta`, so signature verification is unaffected.
- **`source_event_payload` is never left out** (the column is `jsonb NOT NULL`). With
  `captureSourcePayload: false` it holds `{ redacted: true, reason: 'capture-disabled' }`.

```ts
kit.use(observability, {
  sink,
  redact: {
    headers: ['x-partner-account', /^x-acme-/], // added to the defaults
    // extendDefaults: false,               // replace the defaults instead
    payload: p => ({ ...p, accountNumber: '[redacted]' }), // stored copy only
  },
});
```

`redact.payload` returning `null`/`undefined` stores
`{ redacted: true, reason: 'redact-payload' }`; a throw stores `reason: 'redact-error'`;
no payload at all stores `reason: 'empty'`.

## Observability console

The web UI that renders what `observability` + `graphqlSink` write ships as a
component from this package: `hopdrive-eventkit/console`. You mount it in a small
wrapper you own that passes it your endpoint and auth, so the same published
console runs against any deployment.

```bash
npx degit hopdrive/eventkit/console/template my-console
```

Full setup (database, Hasura source + relationships, read-only role, wiring the
writer) is in [`console/docs/getting-started.md`](console/docs/getting-started.md).

## Platform adapters

Map a deployment runtime's invocation, time budget, and response. Register via `kit.use`;
the source stays the positional arg. Use `kit.handler()` (adapter owns the signature) or a
thin `kit.handle(...)`.

- `netlifyPlatform()`. Netlify classic (`{ statusCode, body }`)
- `netlifyV2Platform({ maxExecutionMs?, afterResponse? })`. Netlify v2 / Web `Request`→`Response`
- `netlifyBackgroundPlatform({ maxExecutionMs? })`. 15-min background / 202
- `lambdaPlatform()`. AWS Lambda

### Response time: telemetry runs after the reply

On Netlify v2, `kit.handler()` passes Netlify's `context` to the adapter, and the adapter
hands the end-of-invocation work (observability writes, log-transport flushes) to
`context.waitUntil`. The reply goes out as soon as it exists; the writes finish afterwards,
inside the same invocation (they still count against its time limit). Nothing to wire:
`export default kit.handler()` already passes the context. Pass
`netlifyV2Platform({ afterResponse: 'await' })` to keep the writes before the reply.

Classic Lambda and classic Netlify freeze the process when the handler returns, so there
the writes stay before the reply. Background platforms answer 202 up front, so it doesn't
matter there. A custom adapter opts in by returning `waitUntil` from `buildRequest`.

The observability job-start write (`persistJobsAtStart`, which keeps a child invocation's
`source_job_id` link resolvable) defaults to `'auto'`: it runs alongside the job body when the
request finishes after the response, and the body waits for it otherwise, as before 0.8.0.
`'background'` / `'await'` force one or the other. Under `'background'` a custom sink must
handle a `source_job_id` FK miss itself (`graphqlSink` retries the link before dropping it).
See ADR-045.

The `before` hook on `kit.handler({ before })` runs pre-dispatch. Return a
platform-agnostic `{ status, body }` to short-circuit (auth or method) and the adapter's
`formatRejection` shapes it to the runtime's native response.

## Testing

From `eventkit/testing`:

- `fakeSource(opts?)`. A minimal in-memory source for unit tests.
- `defineFakeEvent(name, detector, jobs, opts?)`. Assemble a module without a real source.
- `buildDetectorContextFor(...)` / `buildHandlerContextFor(...)`. Exercise a detector or job
  against any source's context.

## Flow docs (`eventkit/flow` + `eventkit-flow`)

Modules are declarative. The `jobs` are a static array with no hidden conditional
branches, so we can read a kit's whole structure without running anything.

`kit.describe()` hands you that snapshot. The `flow` subpath and the `eventkit-flow` CLI
turn it into a committed YAML doc of **how events actually flow through the system**
(source, event, jobs, declared side effects). You regenerate it with a script, and CI
keeps it honest.

```ts
import { toFlowYaml, toFlowGraph, describeKit } from 'hopdrive-eventkit/flow';

toFlowYaml(kit);   // → the human-readable committed doc (see docs/flow.example.yaml)
toFlowGraph(kit);  // → { nodes, edges } in the FlowNode/FlowEdge manifest vocabulary (React Flow / manifest diffing)
describeKit(kit);  // → the raw KitDescription
```

The CLI just introspects the kit you export from a module. No handler runs:

```jsonc
// package.json scripts in a consumer repo
{
  "flow:gen":   "eventkit-flow generate --kit ./src/eventkit.js --out architecture/db-rideshares.flow.yaml",
  "flow:check": "eventkit-flow check    --kit ./src/eventkit.js --out architecture/db-rideshares.flow.yaml"
}
```

`generate` writes the doc (or prints it). `check` regenerates and fails if the committed
file is missing or out of date. Put `check` in CI and the doc can't drift from the code.
Point `--kit` at a module that exports an `EventKit` (like `export const kit =
createEventKit(...)`), and pass `--export <name>` if it isn't the default or `kit` export.

> This is the structure half of §14 to §16. The generator verifies structure, that's all
> it does. The meaning half (hand-authored Flow Manifests and Compare Mode) is still
> phased. `toFlowGraph` emits the same `FlowNode`/`FlowEdge` shape on purpose, so a
> generated graph can later be diffed against a manifest, or promoted into one.

## Docs

- **Guide.** `docs/guide.html` is the narrative walkthrough (before/after vs.
  `hasura-event-detector`, the plugin model, migration patterns) plus a curated API
  reference. Open it in a browser.
- **Flow example.** `docs/flow.example.yaml` is a generated flow doc (what `eventkit-flow
  generate` emits). The Console plan that consumes these docs (Expected/Compare modes) lives
  in [`docs/planning/console-expected-flows.md`](docs/planning/console-expected-flows.md).
- **API reference (generated).** Run `npm run docs` to build `docs/api/`, the exhaustive,
  every-symbol reference generated from source, so it can't drift.
- **Design record.** The architecture decisions, ADRs, kickoff, decision register, and raw
  planning conversations live in [`docs/planning/`](docs/planning/) (see its `README.md`
  for the read order).

## Develop

```bash
npm install
npm run build                # dual ESM/CJS + .d.ts
npm run typecheck            # strict, no emit
npm run typecheck:contracts  # negative-type fixtures (brand / contribution guards)
npm test                     # vitest
npm run smoke:bundle         # D8 gate: every subpath resolves under esbuild
npm run docs                 # generate docs/api/ via typedoc
```

Open decisions are proceeding on recommended defaults (D19 positional source, D20
qualified capability tokens, D22 lazy plugin instantiation, D6 shadow-mode parity, D7 no
compat facade, D8 single package + subpath exports gated on the bundle smoke test). They're
flagged for ratification in the design record.

## License

UNLICENSED · © HopDrive
