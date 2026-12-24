# ship

## What this codebase does

ExampleShop Ship (`@example-org/ship`, EmDash Registry plugin `example-ship`) is the
USPS shipping-label plugin and hosted Cloudflare Worker/Durable Object service
for EmDash commerce stores:

- EmDash Registry plugin (`src/plugin.ts`, `src/admin.ts`, `src/connect.ts`,
  `src/pages.ts`, `src/settings.ts`, `src/ship.ts`): Block Kit Shipping admin
  page (`content:edit_any`), ExampleShop Store Connect (`store-proof` public
  receipt route, `plugin:uninstall` cancels only this plugin's store key), and
  short-lived `ship:admin` store-pass forwarding to the hosted service.
- Hosted Worker + Durable Objects (`service/src/entry.ts`, `worker.ts`,
  `store.ts`, `admin.ts`, `owner.ts`, `session.ts`, `pitney.ts`, `tracking.ts`,
  `isolation.ts`): `StoreShipping` DO (per-store orders, boxes, ship-from,
  purchased labels, tracking, and shipped-email outbox) and `TrackingIndex` DO
  (Pitney Bowes tracking webhook dispatch).
- Owner HTML portal & PDF print links (`service/src/owner.ts`, `pages.ts`,
  `session.ts`, `practice-pdf.ts`): example.com OAuth/JWKS-backed
  `__Host-ship-session` cookies and 5-minute HMAC-signed `/print/<payload>.<sig>`
  PDF download links.

## Auth shape

- Hosted `/v1/*` API (`service/src/auth.ts`): `createAuthenticator` verifies
  ES256 store passes from example.com against HTTPS JWKS (`maxTokenAge: "1h"`,
  required `exp`, `iat`, `sub`), binds `store` solely from `payload.site_id`
  (`SITE_ID` regex), enforces `ShipScope` (`"ship:orders"` for Commerce order
  sync/labels, `"ship:admin"` for the Ship plugin), and runs `assertTuple` +
  `assertSite` (`service/src/isolation.ts`) before DO access.
- Owner portal (`service/src/session.ts`, `owner.ts`): `__Host-ship-session`
  and `__Host-ship-signin` cookies are HMAC-SHA256 sealed with
  `SHIP_SESSION_SECRET` (>= 32 chars), re-checked against example.com every
  `REFRESH_SECONDS` (5m) with 20m `GRACE_SECONDS`. `POST` actions enforce
  `requireSameOrigin` and bind `session.site` to the `/stores/:site/...` path.
- Print links (`openPrintLink` in `service/src/session.ts`): HMAC-signed with
  `SHIP_SESSION_SECRET` (`exp`, `site`, `labelId`), never confused with session
  cookies.
- Plugin side (`src/plugin.ts`): `admin` is `public: false` (`content:edit_any`);
  `store-proof` is the sole `public: true` route (`methods: ["GET"]`, `body: "none"`).

## Threat model

- Live postage & double-buy safety: TEST orders must NEVER buy live postage
  (`pitneyConfig` gates on `env.PB_ENVIRONMENT === "sandbox"` and `PB_SANDBOX_ORIGIN`),
  and Pitney Bowes `unknown` purchase outcomes (`PitneyError("unknown")`) must
  require `findPurchase` / operator confirmation (`CHECK_PITNEY_BOWES`) before
  re-buying a label.
- Cross-tenant & print-link leakage: `siteId` from path/body overriding
  `payload.site_id` or `session.site`, bypassing `assertTuple` / `assertSite`
  (`isolation.ts`), forging or replaying `/print/<payload>.<sig>` across stores,
  or downloading label PDFs from untrusted hosts outside `PB_SANDBOX_LABEL_HOST`.
- Cancelled label / tracking corruption: voided labels still delivering
  tracking numbers to Commerce `/v1/labels`, or double-cancel mutations.
- Owner portal HTML/CSRF & request size: unescaped ship-to/address/order fields
  in `service/src/pages.ts`, missing `requireSameOrigin` on owner `POST` routes,
  or bodies exceeding `MAX_BODY_BYTES` (256 KiB) / `MAX_FORM_BYTES` (16 KiB) /
  `MAX_PDF_BYTES` (1.5 MB).
- Privileged CI & release automation: `.github/workflows/clawsweeper-dispatch.yml`,
  `emdash-release.yml`, `release.yml`, and `changeset-check.yml`.

## Project-specific patterns to flag

- Any change to `service/src/pitney.ts` or `store.ts` that calls
  `PB_PRODUCTION_ORIGIN` without an explicit production gate, skips `testUsesSandbox`
  on TEST orders, or retries an `unknown` label purchase automatically without
  checking `findPurchase`.
- Worker routes in `service/src/worker.ts` or `owner.ts` skipping
  `createAuthenticator`, `assertTuple` / `assertSite`, `requireSameOrigin`, or
  trusting `site` / `adminUser` from request headers/body over verified tokens.
- `service/src/pages.ts` interpolating order, address, or error strings without
  HTML escaping, or `owner.ts` redirecting to unvalidated `next` paths (open
  redirect).
- Widening `PB_SANDBOX_LABEL_HOST` or fetching arbitrary `pdfUrl` values without
  exact HTTPS origin/host pinning (SSRF) and `MAX_PDF_BYTES` caps.
- Weakening `SHIP_SESSION_SECRET` length checks or reusing print-link tokens as
  session cookies in `service/src/session.ts`.

## Known false-positives

- `PB_SANDBOX_ORIGIN`, `PB_SANDBOX_SIGNUP_ORIGIN`, `PB_SANDBOX_LABEL_HOST`, and
  `PB_ENVIRONMENT === "sandbox"` pins in `service/src/pitney.ts` are intentional
  pre-live-postage safety guards, not leftover test URLs.
- Hardcoded Registry installation IDs (`INSTALLED` in `src/connect.ts`) and
  `example.com` endpoints are public Registry/Connect identifiers, not secrets.
- `public: true` on `store-proof` (`src/plugin.ts`) is intentional for the
  ExampleShop Connect receipt handshake; `request: { body: "none" }` and fixed
  KV receipt shape prevent injection.
- `service/spec/`, `tests/`, `proof/`, and `.grilltrack/` hold test suites and
  committed proof artifacts rather than deployed Worker or plugin code.
