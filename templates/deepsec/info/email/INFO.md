# email

## What this codebase does

ExampleShop Store emails (`@example-org/email`, EmDash Registry plugin `example-email`)
sends order confirmation, shipping confirmation, and abandoned-cart emails from
the store's own EmDash email sender (`capabilities: ["email:send", "users:read",
"media:read", "media:bytes:read"]`):

- Plugin entry (`src/plugin.ts`, `emdash-plugin.jsonc`): schedules the minute
  cron `SEND_TASK` (`* * * * *`) to drain queued emails (`sendDue`, `RUN_MAX = 10`,
  25s timeout) and exposes three routes: private `admin`, private `courier/inbox`,
  and public `logo`.
- Courier inbox (`src/inbox.ts`, `src/news.ts`): receives `order.paid`,
  `order.shipped`, and `cart.left` items from `example-commerce`, validates and
  normalizes payloads, masks customer addresses (`mask`), and stores them
  idempotently via `compareAndSet(id, null, ...)` while advancing per-topic
  bookmarks via `ctx.kv.compareAndSet`.
- Queue & delivery (`src/emails.ts`): retries failed sends (`RETRY_MINUTES =
  [1, 5, 15, 60]`, 3-day `GIVE_UP_MS`), drops stale news (> 24h `LATE_MS`),
  routes TEST-order emails to the store's first Administrator (`ownerAddress`),
  and respects `MARKETING_BLOCKED` / `CART_EMAIL_STOPPED` refusals.
- Rendering & logo (`src/render.ts`, `src/settings.ts`, `src/logo.ts`): renders
  escaped HTML (`escape`) + plain-text emails with inline styles, restricted
  carrier tracking links (`TRACKERS`), and serves only the admin-selected
  logo image (`LOGO_TYPES`, `LOGO_MAX_BYTES = 1 MB`).

## Auth shape

- `admin` route (`src/plugin.ts`, `src/admin.ts`): `public: false`,
  `permission: "settings:manage"`, `methods: ["POST"]`; `storeEmailsAdmin`
  additionally checks `route.user?.role >= 50` (Administrator only) and
  `route.ui?.surface === "admin-page"`.
- `courier/inbox` route (`src/inbox.ts`): `public: false`,
  `permission: "plugins:manage"`, `methods: ["POST"]`; immediately rejects any
  call with `route.user` (`COURIER_ONLY`, 403), accepts only `courier: 1`, and
  accepts deliveries solely from `SENDER = "example-commerce"` for the three
  known `TOPICS`.
- `logo` route (`src/logo.ts`): `public: true`, `methods: ["GET"]`,
  `response: "raw"`, `request: { body: "none" }`. Ignores all request
  parameters and serves only the single `styling(ctx).logo` media ID picked by
  the Administrator, capped at 1 MB and restricted to `LOGO_TYPES`
  (`png`, `jpeg`, `gif`, `webp` — explicitly excluding `image/svg+xml`).

## Threat model

- HTML/phishing injection in email rendering: unescaped customer name, product
  title/options, shipping address, store name, footer, or `trackOrder` / cart
  recovery URL interpolated into HTML in `src/render.ts`, or `cart.left` links
  pointing off-origin (spoofed domain in abandoned-cart emails).
- Inbox spoofing & duplicate sends: `courier/inbox` accepting calls with
  `route.user` or from arbitrary `from`/topics, moving bookmarks backward, or
  re-creating already-sent `emails` records causing duplicate customer emails.
- Media/SVG XSS & IDOR on `logo`: allowing user-controlled query params to read
  arbitrary Media library files, or adding `image/svg+xml` to `LOGO_TYPES` on a
  public raw-bytes route.
- Privacy / PII leakage & test-order misrouting: exposing unmasked buyer email
  addresses in the admin UI/recent log instead of `mask(email)`, or sending
  TEST-order emails to real/test shopper addresses instead of `ownerAddress`.
- Admin privilege escalation & privileged CI: lowering `ADMIN` role check below
  50 (`settings:manage`), or unsafe triggers/injections in
  `.github/workflows/clawsweeper-dispatch.yml` / `release.yml`.

## Project-specific patterns to flag

- Values interpolated into HTML in `src/render.ts` without `escape(...)`,
  unvalidated `look.colour` CSS values, or `cartNews` / `orderNews` URLs
  accepted without checking `origin` matches the store's own origin.
- Adding `"image/svg+xml"` or arbitrary MIME types to `LOGO_TYPES` in
  `src/logo.ts`, or reading a media ID from request query/headers/body instead
  of `styling(ctx).logo`.
- `courier/inbox` removing `if (route.user)` (`COURIER_ONLY`), relaxing
  `from !== SENDER`, or replacing `compareAndSet(id, null, ...)` with an
  unconditional `put`.
- `storeEmailsAdmin` accepting `role < 50` or printing raw `email` addresses
  in Block Kit output instead of `mask(...)`.
- Removing `MARKETING_BLOCKED` / `CART_EMAIL_STOPPED` handling so stopped
  shoppers still receive retried abandoned-cart emails.

## Known false-positives

- `public: true` on the `logo` route is intentional: shopper email clients fetch
  the store logo without an EmDash session cookie, and the route takes no input
  and excludes SVG.
- Empty `catch {}` / `.catch(() => null)` around `new URL(ctx.url("/"))` and
  `ctx.media.readBytes(...)` are deliberate fail-closed paths (unparseable site
  origin marks cart links unreadable; missing logo returns 404 `"No logo"`).
- Hardcoded `TRACKERS` URL prefixes in `src/render.ts` (USPS, UPS, FedEx, DHL)
  always `encodeURIComponent` the tracking number and are not SSRF sinks.
- `tests/` and `docs/proof/` contain local test harnesses and proof artifacts,
  not shipped plugin code.
