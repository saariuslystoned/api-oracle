# courier

## What this codebase does

ExampleShop Courier (`@example-org/courier`) is the in-runtime store library that
carries asynchronous event news between isolated sandboxed EmDash plugins inside
one store (`src/index.js`, `src/store.js`, `src/doors.js`, `docs/doors.md`).
EmDash sandboxes prevent plugins from calling one another directly, so the
store's own server/Worker code runs `courierTick` / `courierScheduled` via
`withEmDashRuntime` (`emdash/middleware`):

- Discovers installed plugins (`installedPluginIds` across `configuredPlugins`,
  `sandboxedPluginEntries`, and `sandboxedPlugins`) offering private
  `courier/outbox` and `courier/inbox` routes.
- Polls each receiver's `courier/inbox` (`op: "wants"`), fetches batches from
  each named sender's `courier/outbox` (`op: "since"`), validates and bounds
  every item, and delivers batches (`op: "deliver"`).
- Ships plugin-side door helpers (`src/doors.js`: `outboxDoor`, `inboxDoor`)
  and pure store delivery orchestration (`src/store.js`) so plugins maintain
  their own KV bookmarks (`courier:after:<sender>:<topic>`) and idempotency.

## Auth shape

- No external HTTP endpoints, webhooks, or delivery URLs: `src/index.js` calls
  plugin handlers internally with `ORIGIN = "http://courier.internal"` and
  **no signed-in user** (`route.user` absent).
- Door contract (`src/doors.js`, `docs/doors.md`): both `courier/outbox` and
  `courier/inbox` must be declared `public: false`, `permission: "plugins:manage"`,
  `methods: ["POST"]`.
- Person-rejection invariant (`onlyTheCourier`): over HTTP, EmDash only admits a
  private route for a signed-in user or API token (which always carries `user`),
  so every door immediately throws `COURIER_ONLY` (403) if `route.user` is
  present — blocking even store Administrators over HTTP.
- Version & envelope gate: every request and response requires `courier: 1`
  (`COURIER_VERSION`), and public doors are explicitly skipped (`PUBLIC_DOOR`).

## Threat model

- Door auth bypass: a `courier/outbox` or `courier/inbox` door forgetting the
  `if (route.user)` refusal (letting an admin or API token forge/read cross-plugin
  orders, emails, or cart data over HTTP), or declaring `public: true` / missing
  `methods: ["POST"]`.
- Cross-plugin topic/sender spoofing & bookmark rollback: a malicious or buggy
  sender delivering to an unexpected `from`/`topic`, or an older slower run
  moving `courier:after:...` backward instead of CAS-advancing only when
  `current === after`.
- Prototype pollution / unsafe property lookup: looking up `topics[input.topic]`
  or `wants` without `Object.hasOwn` / plain-object `isRecord` guards.
- Resource exhaustion & poison-pill loops: violating `DEFAULT_LIMITS`
  (`itemsPerHandoff: 50`, `maxItemsPerHandoff: 100`, `handoffsPerRun: 20`,
  `wantsPerReceiver: 20`, `idLength: 200`, `nameLength: 100`,
  `bookmarkLength: 500`, `itemBytes: 8192`), slicing a batch (which would skip
  undelivered items behind `next`), or letting one failing handoff wedge all
  subsequent receivers.
- Privileged CI & public repo hygiene: `.github/workflows/clawsweeper-dispatch.yml`
  and `AGENTS.md` / `CLAUDE.md` public safety.

## Project-specific patterns to flag

- Any change to `src/doors.js` or `src/index.js` that removes or weakens the
  `route.user` check (`COURIER_ONLY`), the `public: false` check (`PUBLIC_DOOR`),
  or `courier === COURIER_VERSION` validation.
- Property lookups on `topics` or `input` using `obj[key]` without
  `Object.hasOwn` / `isRecord` guards.
- Truncating an outbox `items` array instead of failing with `BAD_BATCH` when a
  sender returns more items than `limit` or items exceeding `itemBytes` (8192).
- Bookmark updates that overwrite `courier:after:...` without checking that the
  stored bookmark still equals `after` via `compareAndSet`.
- Introducing external `fetch` calls, dynamic URL targets, or `eval`/`Function`
  inside `src/index.js`, `src/store.js`, or `src/doors.js`.

## Known false-positives

- `ORIGIN = "http://courier.internal"` in `src/index.js` is an internal synthetic
  URL passed to EmDash's in-process route harness, never an external HTTP request
  or SSRF sink.
- `PluginRouteError` in `src/doors.js` is constructed by `Error` + `name` +
  `Object.assign` intentionally to avoid bundling 12 KB of `emdash` into small
  Registry plugins; `COURIER_ONLY: ...` message prefixes are the documented
  sandbox error transport.
- `tests/` (including `tests/registry/receiver.js`, `tests/registry/sender.js`,
  and `tests/stubs/virtual.js`) are in-memory test fixtures, not deployed code.
