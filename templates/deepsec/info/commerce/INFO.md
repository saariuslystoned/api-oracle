# commerce

## What this codebase does

ExampleShop Commerce (`@example-org/commerce`) is the open-source commerce layer for
EmDash CMS sites. One tree ships three consumers:

- A sandboxed EmDash Registry plugin (`src/plugin.ts` plus `emdash-plugin.jsonc`,
  slug `example-commerce`): Block Kit admin pages and product editor panels,
  private catalog/orders JSON routes, public storefront catalog reads, guest
  checkout, order lookup and a `store-proof` route.
- A host library (package root and `./features/*`) that storefronts and feed
  builders import: catalog, checkout, orders, coupons, feeds, structured data,
  store settings, storefront availability, inventory provider/setup, bundles.
- A `example-commerce` CLI that drives the same HTTP routes with an EmDash API
  token, for agents and operators.

Commerce owns catalog identity, authoritative price and sellability, cart,
checkout orchestration, receipts and orders. It never owns a stock ledger:
managed products bind exactly one inventory provider and fail closed. Payments
and shipping are hosted ExampleShop services reached over HTTPS with short-lived
passes traded from an encrypted per-store key. Money is minor-unit integer
strings through `normalizeMoney`, never floats. Storage is EmDash plugin
collections written through `getVersioned` + `compareAndSet` fences, with unique
indexes carrying idempotency keys.

## Auth shape

EmDash authenticates callers; route declarations choose the gate and handlers
re-check in depth.

- Route markers: `publicRead` and `guestRoute` wrap `pluginRoute({ public: true })`
  for unauthenticated ingress; `privatePost(permission, handler)` wraps signed-in
  ingress. Permissions in use are `content:edit_any`, `content:publish_any` and
  `plugins:manage`.
- Shopper identity is a bearer capability: `mintGuestCapability` issues
  `<capabilityId>.<secret>`; `authorizeGuestCapability` compares the stored
  SHA-256 verifier with `timingSafeEqual` and requires the record's `siteBinding`
  to equal the resolved origin; `fenceEmailedKey` pins email-minted capabilities
  to one cart and one attempt.
- Public writes also require same origin: `admitSameOriginWrite` /
  `admitGuestCheckoutWrite` check the request URL origin, `Origin` and
  `Sec-Fetch-Site` against `resolveTrustedSiteOrigin`, failing closed when both
  headers are absent.
- Role depth checks: `adminAuthorized` (role >= 50 on an `admin-page` surface),
  `merchantStoreSettingsAuthorized` (role 40 or 50), `ordersApi`'s own role >= 40
  floor, and `courierOutbox` refusing any request that carries a user.
- Outbound trust: `admitCredential` screens JWT shape, issuer, audience,
  `site_id`, scope and freshness; `tradeStoreKey` sends the store key only to the
  hardcoded ExampleShop pass endpoint, never to a settings-supplied host.

## Threat model

- Unauthenticated shoppers reach catalog reads, checkout prepare/start/cart,
  readiness and order lookup; cart and checkout mutate store state, so capability
  theft, cross-cart access and origin confusion lead the risks.
- Order lookup is an oracle over buyer PII gated only by order number plus email,
  one shared not-found message, and a 5-try/hour counter per email hash and per
  order number.
- `remindCarts` emails a cart link carrying a live capability secret in the query
  string, so referrer, log and forwarded-mail leakage matter.
- The courier outbox hands buyer email, names and addresses to sibling plugins,
  and Connect/`store-proof` is an unauthenticated flow around the encrypted
  `connection` setting (Store ID plus store key) — receipt disclosure, flow
  fixation and key overwrite are in scope.
- Agent and CLI tokens act with `content:edit_any`, making the catalog/orders
  JSON routes a mass-mutation surface; sandbox budget limits mean unbounded reads
  or responses are availability bugs too.
- Privileged CI & public repo hygiene: `.github/workflows/clawsweeper-dispatch.yml`
  runs on `pull_request_target` / `issue_comment`, and `AGENTS.md` / `CLAUDE.md`
  / templates must stay free of secrets, tokens, or unsafe bypass instructions.

## Project-specific patterns to flag

- Public or capability-bearing handlers that skip `admitSameOriginWrite`,
  `authorizeGuestCapability`, `requireTrustedSiteOrigin` or `fenceEmailedKey`, or
  that take the site origin from `Host`, query or body.
- Writes that drop the `getVersioned` + `compareAndSet` fence for read-then-`put`,
  or treat `applied: false` as success — cart replacement, lookup-try claims,
  readiness leases, scheduled-sale revision fences, managed SKU claims.
- Input admission drifting from the exact-key style (`sortedKeys(input)`,
  `Object.keys(input).sort().join()`): newly tolerated keys, missing length caps,
  or `isRecord` skipped before property access.
- Error paths that leak internals: guest checkout codes, lookup messages and
  courier `refuse(...)` strings are deliberately coarse, and `mapCheckoutError`
  must not pass raw upstream text through.
- New `ctx.http.fetch` targets outside the manifest's `allowedHosts`, responses
  read without a `readBoundedPaymentsJson`-style cap, or merchant text reaching
  feeds, JSON-LD or the terminal without `escapeXml`, `csv` or `visible`.

## Known false-positives

- `public: true` is intentional on catalog reads, checkout prepare/start/cart,
  readiness, `store-proof` and `orders/lookup`; their gate is capability plus
  origin, not a session.
- `timingSafeEqual` is a deliberate hand-written constant-time compare over
  SHA-256 hex, and `sha256Hex` over emails is a lookup/stop key, not password
  storage.
- `admitCredential` does not verify the JWT signature by design: it screens a
  token the hosted service just issued over TLS and that is only replayed back to
  that service.
- Silent `try`/`catch` around settings and receipt `JSON.parse`, and the
  `.catch(() => {})` calls in cron, are the documented fail-closed paths rather
  than swallowed errors.
- `ctx.storage[name] as never` casts in `src/plugin.ts` keep the Registry build
  under its per-file size budget; those are host-provided handles, not
  unvalidated input. Content under `tests/`, `proof/`, `tools/`, `scripts/` and
  `.grilltrack/` is fixture, evidence and release tooling, out of review scope.
