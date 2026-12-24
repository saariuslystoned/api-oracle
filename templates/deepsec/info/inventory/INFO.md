# inventory

## What this codebase does

ExampleShop Inventory (`@example-org/inventory`) is the authoritative multi-location
stock ledger, reservation/packing/delivery engine, and stock-transfer service
with three consumers:

- Hosted Cloudflare Worker + Durable Objects (`src/cloudflare/hosted-worker.ts`,
  `src/cloudflare/worker.ts`, `src/cloudflare/account-connections.ts`):
  `InventoryAccount` (SQLite control plane for connection metadata) and
  `InventoryPool` (per-pool stock ledger, reservations, transfers, receipts,
  and idempotency).
- Feature-sliced domain & application core (`src/domain/*`,
  `src/application/*`, `src/features/*`, `src/storage/inventory-store.ts`):
  exact-decimal arithmetic (`exact-decimal.ts`), opening balance, location
  registry, managed SKU registration, stock adjustments, stock transfers,
  reservations/pack/deliver, and store-connect PKCE flows.
- Sandboxed EmDash Registry plugin (`plugins/emdash-inventory/src/plugin.ts`,
  `emdash-plugin.jsonc`) and operator CLI (`bin/example-inventory.mjs`,
  `src/cli/*`): Block Kit admin screens, ExampleShop Store Connect + `store-proof`,
  and bearer-authenticated CLI commands with preview+confirm mutations.

## Auth shape

- Hosted Worker (`src/cloudflare/account-auth.ts`, `account-overview-auth.ts`):
  `createAccountAuthenticator` verifies ExampleShop JWTs with `jose` against an
  HTTPS JWKS (`RS256` / `ES256`, required `exp`, `sub`, `iat`), requires
  `inventory:admin` scope in `payload.scope`, and checks
  `request.headers.get("x-inventory-site") === payload.site_id`. Ownership
  (`{ accountId: JSON.stringify([issuer, sub]), siteId }`) comes solely from
  the signed token, never request bodies or query parameters.
- Hosted Worker input validation (`src/cloudflare/hosted-worker.ts`): every
  endpoint validates payloads with strict Zod schemas (`.strict()`), bounded
  lengths, and exact `command.schema === "example.inventory.command/v1"`.
- EmDash plugin (`plugins/emdash-inventory/src/plugin.ts`): admin actions use
  `requireBoundAdministrator` / `requireOriginatingAdministrator` on private
  routes (`plugins:manage`), while `store-proof` is the sole `public: true`
  receipt route during Store Connect PKCE onboarding.
- CLI (`bin/example-inventory.mjs`, `src/cli/*`): reads token from env only,
  validates endpoint before sending bearer credentials, and gates mutations on
  preview+confirm.

## Threat model

- Stock conservation & negative-state corruption: `available = onHand - reserved
  - outgoingTransferCommitted`; allowing `reserved`, `outgoingTransferCommitted`,
  `expected`, or `inTransit` to go negative, or bypassing `expectedVersions`
  optimistic concurrency on commits.
- Command replay & digest mismatch: replaying a `commandId` with altered
  payload/context/delta/references without returning `command_id_conflict`, or
  accepting an expired/forged `confirmation` token past its 5-minute TTL.
- Cross-tenant & pool escape: routing to an `InventoryPool` or `InventoryAccount`
  DO using `siteId` / `poolId` from the request body instead of the verified
  JWT `site_id` / `accountId` binding, or leaking another tenant's locations/SKUs.
- Reservation/transfer state legality: mutating canceled/received transfers,
  re-acquiring released reservations (release-before-reserve fence), or partial
  checkout multi-SKU reservations violating atomicity.
- Floating-point drift & Store Connect abuse: bypassing `exact-decimal.ts`
  for stock quantities, weakening Store Connect PKCE / `assertVerificationUri`
  / `canonicalizeSiteOrigin` checks, or privileged CI issues in
  `.github/workflows/clawsweeper-dispatch.yml`.

## Project-specific patterns to flag

- New routes or handlers in `src/cloudflare/hosted-worker.ts` or `worker.ts`
  that skip `createAccountAuthenticator`, drop `.strict()` Zod validation, or
  trust `siteId` / `poolId` / `accountId` from JSON input over verified token
  bindings.
- Mutations that skip `expectedVersions` checks, omit `commandId` digest
  verification on replay, or use native JS floating-point arithmetic (`+`/`-`)
  on quantities instead of `src/domain/exact-decimal.ts`.
- Plugin routes in `plugins/emdash-inventory/src/plugin.ts` relaxing
  `requireBoundAdministrator` / `canonicalizeSiteOrigin` / `assertVerificationUri`
  or introducing real external hosts where reserved `.invalid` defaults apply.
- Weakening preview+confirm TTL or confirmation binding between preview and
  commit in `stock-adjustment`, `opening-balance`, or `stock-transfer`.

## Known false-positives

- Physical shrink / oversell stock adjustments intentionally allow negative
  `available` (emitting `negative_available` warning) when explicitly confirmed
  via preview + confirm.
- Reserved non-routable origins `https://inventory.example.invalid` and
  `https://accounts.example.invalid` in `plugins/emdash-inventory/src/plugin.ts`
  are intentional defaults mapped by local proof hosts until live service
  endpoints are configured.
- `tests/`, `proof/`, `tools/`, and `wrangler.*-proof.jsonc` are verification
  harnesses, synthetic dispatchers, and committed proof artifacts rather than
  production deployment entry points.
