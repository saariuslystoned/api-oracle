# coupons

## What this codebase does

ExampleShop Coupons (`@example-org/coupons`) is the hosted coupon & promotion
service plus EmDash admin plugin and operator CLI for ExampleShop Commerce stores:

- Cloudflare Worker + Durable Object (`src/worker.ts`, `src/store.ts`,
  `src/collection.ts`): per-store `StoreCoupons` DO backed by SQLite tables
  (`COUPON_TABLES`) exposing `/v1/stores/:siteId/quotes`, `/redemptions/*`, and
  `/coupons/*` (with `MAX_BODY_BYTES = 64 * 1024`).
- Shared coupon evaluator (`src/core.ts`): re-exports Commerce's pinned coupon
  core from `vendor/commerce/src/features/coupons/index.js` (`check:pin`
  verifies the copy against `package.json` `"example.commercePin"`).
- EmDash Registry admin plugin (`plugins/coupons-admin/src/plugin.ts`,
  `src/service.ts`, `src/screens.ts`, `src/terms.ts`): Block Kit coupon list,
  create/edit/disable preview+confirm workflow (`pending:` KV, 5-minute
  confirmation TTL), authenticating via short-lived `coupons:admin` store passes.
- Operator CLI (`bin/example-coupons.mjs`, `cli/*.mjs`): drives the hosted API
  over bearer tokens read from the environment (`cli/kernel.mjs`, `cli/client.mjs`).

## Auth shape

- Hosted Worker (`src/auth.ts`): `createAuthenticator` verifies ExampleShop-issued
  JWTs via `jose` against remote HTTPS JWKS (RS256/ES256, `maxTokenAge: "1h"`,
  required `exp`, `iat`, `sub`), requiring `payload.site_id === siteId` (from
  the URL path) and `payload.scope` to include the route's `CouponScope`
  (`"coupons:checkout"` or `"coupons:admin"`).
- Worker route dispatch (`src/worker.ts`): table-driven `ROUTES` maps every
  path/method to exactly one `CouponScope`, placing literal admin paths
  (`/coupons/previews`, `/coupons/commands`) before `:id` parameter routes so
  parameters cannot shadow literal endpoints.
- Admin plugin (`plugins/coupons-admin/src/plugin.ts`): `administrator(route)`
  requires `route.ui?.surface === "admin-page"` and `route.user?.role === 50`
  (Administrator only); outbound calls use `readPass` (`PASS_SETTING`) and
  strictly validate returned coupon payloads (`isCoupon`).

## Threat model

- Usage-limit bypass & race conditions: concurrent checkouts exceeding
  `globalCap`, double-consuming a redemption attempt, or failing to release
  unstarted reservations (`/redemptions/:id/release-unstarted`), or replaying a
  `provider-session` / `free-order` reconciliation across attempts.
- Cross-tenant & scope escalation: a `coupons:checkout` token reaching
  `coupons:admin` routes, or a store pass for one `site_id` reaching another
  `/v1/stores/:siteId/...` Durable Object.
- Admin confirmation replay/tampering: committing an expired (> 5m
  `CONFIRMATION_TTL_MS`) or forged `cfm-*` confirmation, mutating fields between
  `previewAdmin` and `commitAdmin` (`AdminAction` freeze), or bypassing
  `expectedRevision` optimistic concurrency.
- Discount & arithmetic integrity: quote or priced-line tampering (`src/priced-lines.ts`),
  floating-point rounding drift, negative/exceeding discounts, or drift between
  `vendor/commerce` and Commerce's pinned coupon evaluator.
- Request smuggling / memory DoS & privileged CI: streaming request bodies over
  `MAX_BODY_BYTES` (64 KiB) when `Content-Length` is omitted, unbounded
  `attempts`/command retention (`QUOTE_RETENTION_MS`, `COMMAND_RETENTION_MS`),
  and `.github/workflows/clawsweeper-dispatch.yml` (`pull_request_target` /
  `issue_comment` + `scripts/clawsweeper-comment-admission.mjs`).

## Project-specific patterns to flag

- New `/v1/stores/:siteId/*` routes in `src/worker.ts` missing `CouponScope`
  classification, ordered after a `:id` wildcard they could shadow, or
  skipping `readBody`'s streaming byte cap.
- Mutations in `src/store.ts` that drop `expectedRevision` / `commandId`
  idempotency checks (`FINAL_ADMIN_REFUSALS`), mutate `AdminAction` parameters
  after preview, or trust client-computed discount amounts instead of `src/core.ts`.
- Changes in `src/auth.ts` relaxing HTTPS enforcement on `issuer`/`jwksUrl`,
  widening `algorithms`, dropping `maxTokenAge: "1h"`, or trusting `siteId`
  from body/query instead of JWT `payload.site_id === path siteId`.
- `plugins/coupons-admin/` handlers accepting `role < 50` (`ADMIN_ROLE`),
  skipping `route.ui?.surface === "admin-page"`, or trusting unvalidated
  upstream JSON without `isCoupon` / `safeId`.
- Hand-edits to `vendor/commerce/` that diverge from `example.commercePin`
  instead of updating the pin cleanly.

## Known false-positives

- `vendor/commerce/` is a verified verbatim vendor copy checked by
  `scripts/check-commerce-pin.mjs`; issues there are fixed upstream in
  `example-org/commerce`, not patched ad-hoc inside `coupons`.
- `CONFIRMATION` regex (`/^cfm-[0-9a-f]{32}$/`) and `PENDING_KEEP_MS` (24h KV
  record alongside 5m `CONFIRMATION_TTL_MS` in DO) are intentional so late UI
  clicks show clear expiry status rather than crashing.
- `tests/`, `.grilltrack/proof/`, and `proof/` hold test suites, proof logs,
  and historical GrillTrack records outside deployed Worker/plugin bundles.
