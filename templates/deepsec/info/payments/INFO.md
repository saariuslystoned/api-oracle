# payments

## What this codebase does

ExampleShop Payments is the open-source payment-provider plugin and hosted service for
EmDash commerce sites (`@example-org/payments`, EmDash plugin `example-payments`). Two
deployable halves share one repo:

- A Cloudflare Worker (`src/cloudflare/worker.ts`, `wrangler.jsonc`) exposing a `/v1/*`
  JSON API plus per-site `PaymentConnection` Durable Objects. Each DO keeps the store's
  processor connection, checkout attempts, webhook wake events and paid-TEST evidence in
  its own SQLite storage.
- A sandboxed EmDash Registry plugin (`src/plugin.ts`, `src/registry/*`) that renders the
  admin "Payment settings" screen, drives the ExampleShop Connect flow, and reads status
  from the hosted service over `network:request`.

Commerce owns prices, carts, orders and reconciliation. Payments owns server-side provider
selection (Stripe as reference adapter, `authorize_net` as the second isolated adapter),
provider transport, webhook verification and normalized outcomes. Exactly one provider per
store, USD-only integer minor units, no fallback, no currency conversion. The Worker is
pinned to `mode: "test"`; publication, deployment and live payment traffic are separate
human gates. A dependency-free CLI (`bin/example-payments.mjs`) reads the same hosted API.

## Auth shape

- `createAccountAuthenticator` (`src/hosted/auth.ts`) verifies a ExampleShop-issued JWT with
  `jose` against a remote JWKS (RS256/ES256, `maxTokenAge: "1h"`, required `exp`/`iat`/`sub`),
  then requires the `x-example-site` header to equal the token's `site_id`. It returns
  `Principal { accountId: JSON.stringify([issuer, sub]), siteId, siteOrigin? }`. Request
  bodies never supply identity.
- Scope gating is table-driven: `hostedHttpRoutes` (`src/hosted/manifest.ts`) binds each path
  to one method and to `payments:admin`, `payments:checkout`, or both.
- The shared `playground` tenant is a narrowed principal: `isPlayground` confines it to the
  three `PLAYGROUND_ROUTES`, and a playground pass claiming anything beyond
  `payments:checkout` is rejected outright.
- Inside a Durable Object, `createConnectionService.read` re-checks stored
  `owner.accountId`, `owner.siteId` and `mode`, so switching the authenticated account
  cannot inherit or redirect an existing payment recipient.
- Webhooks authenticate by signature rather than session: Stripe through
  `constructEventAsync` over raw bytes, Authorize.net through HMAC-SHA512 of the original
  body plus a signed `notificationId` that must match the caller-supplied event id.
- Plugin side: the `admin` route is `public: false` with `plugins:manage`; `store-proof` is
  the single `public: true` route. `src/registry/connection.ts` verifies ExampleShop session
  tokens itself (`verifySessionToken`, ES256/P-256 from JWKS) and trades a `dk_store_` store
  key for a short-lived checkout pass (`admitStorePass`).

## Threat model

- Payment redirection: anything letting a caller pick the receiving account, binding,
  provider or mode. Bindings are server-owned; `checkoutBinding`/`existingBinding` key off
  the stored connection and `assertBinding` pins site, binding, account, mode and amount.
- Fabricated paid state: a webhook, browser return or success page marking money received.
  Only `notePaid`/`recordPaid` off an authoritative provider lookup records a paid TEST
  checkout; verified notifications merely queue a wake.
- Cross-tenant leakage: DO routing, attempts and wake rows are keyed by `siteId`
  (`stubFor(env, principal.siteId)`), with `assertWakeAssociation` re-verifying site,
  binding and receiving account on every list and acknowledge.
- Amount and pricing tampering: `validatePaymentRequest` enforces exact key sets, USD,
  positive integer minor units and line-sum equality; `requestFingerprint` detects mutation
  between session creation and lookup.
- Replay and duplicate side effects: Stripe `event.id`, Authorize.net `notificationId`,
  Stripe idempotency keys, and the 23h `CREATION_RETRY_WINDOW_MS` that stops a second
  processor account being created.
- Secret exposure: processor credentials are Worker secrets (`src/cloudflare/secrets.d.ts`);
  the store key and session token live only in the encrypted `registry_session` setting.
  Responses are closed-vocabulary codes, so detail cannot leak through error text.
- Abuse of the public shared playground: per-IP and per-tenant limits plus 24h retention.
- Privileged CI: `clawsweeper-dispatch.yml` runs on `pull_request_target`/`issue_comment`
  and forwards repository secrets to a pinned reusable workflow.

## Project-specific patterns to flag

- A new `/v1/*` route absent from `hostedHttpRoutes`, or added without a method, a scope and
  an explicit playground decision in `PLAYGROUND_ROUTES`.
- Parsing a webhook body before signature verification, or using `request.json()` instead of
  the raw `Uint8Array` on a webhook path.
- Provider, account id, mode, return URL or onboarding URL sourced from request input rather
  than the stored connection or `principal.siteOrigin` (`storeReturnPages`).
- Paid state set outside `notePaid`/`recordPaid`, or `session.payment_status === "paid"` or an
  Authorize.net notification treated as terminal.
- Widening a closed vocabulary (`STRIPE_WEBHOOK_REFUSALS`, `PASS_REFUSALS`,
  `SETUP_REFUSALS`, `KNOWN_STATES`) or echoing raw provider/service text into the setup
  screen or an HTTP response.
- Untrusted values interpolated into the Authorize.net pay page without `escapeHtml`, or a
  loosened CSP there (`default-src 'none'`, script hash, `form-action` allowlist).

## Known false-positives

- Hardcoded identifiers that are not secrets: `PLAYGROUND_STRIPE_ACCOUNT_ID`, the publisher
  DID, the derived installed plugin ids, and the `payments.example.com` endpoint. Non-secret
  deploy settings in `wrangler*.jsonc` and `DEPLOY.md` are public by repo policy (AGENTS.md).
- Empty `catch {}` blocks are usually deliberate fail-closed or detail-suppressing paths;
  judge the fallback, not the bare catch.
- `mode: "test"`, `sk_test_` assertions and `AUTHORIZE_NET_MODE === "test"` are intentional
  pins for this pre-release build, not stale configuration.
- Template-string SQL in `worker.ts` (`SAME_PAID_CHECKOUT`, the attempts table name)
  interpolates only in-code constants and a two-value provider union; caller input always
  goes through `?` placeholders.
- `src/registry/setup.ts` assembles admin UI blocks from fixed English strings; it is not an
  HTML renderer and its output is not interpolated into markup in this repo.
- `tests/`, `proof/`, `.grilltrack/` and `docs/` hold recorded evidence, ledgers and fixtures
  rather than running code.
