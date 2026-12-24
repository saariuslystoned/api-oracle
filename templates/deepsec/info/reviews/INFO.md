# reviews

## What this codebase does

ExampleShop Reviews (`@example-org/reviews`, EmDash Registry plugin `example-reviews`)
collects verified-purchase product ratings and buyer reviews, stores them in the
store's own EmDash database (`reviews`, `shipped`, `ratings`, `stops`), and
emails review requests after orders ship (`capabilities: ["email:send"]`):

- Plugin entry (`src/plugin.ts`, `emdash-plugin.jsonc`): schedules hourly cron
  `REQUESTS_TASK` (`sendDue`, up to 25 emails per run, 25s timeout) and exposes
  six routes: private `admin`, private `courier/inbox`, public `rating` (`GET`),
  public `list` (`GET`), public `write` (`POST`), and public `send` (`POST`).
- Courier inbox (`src/inbox.ts`) & request scheduler (`src/requests.ts`):
  ingests `order.shipped` events from `example-commerce`, waits the configured
  days, sends review request + one optional reminder with a high-entropy secret
  (storing only `keyOf(secret)` = SHA-256), and honors per-buyer `stops`.
- Buyer review flow (`src/write.ts`): backs the store's `/review` server page —
  `write` validates the email secret and returns reviewable order lines;
  `send` submits one review per `(orderId, productId)` unique index.
- Moderation & rating aggregation (`src/reviews.ts`, `src/admin.ts`,
  `src/rating.ts`, `src/public.ts`): Editor/Administrator moderation
  (`publish`, `hide`, `spam`, merchant `reply`) and UCP-shaped `aggregate()`
  ratings (whole stars 1..5, rounded to 1 decimal place).

## Auth shape

- `admin` route (`src/admin.ts`): `public: false`, `permission: "content:edit_any"`,
  `methods: ["POST"]`; `reviewsAdmin` verifies `route.ui?.surface === "admin-page"`
  and `user.role >= 40` (Editor/Administrator). Admins can moderate status and
  write a reply, never create or alter a buyer's stars, words, name, or date.
- `courier/inbox` route (`src/inbox.ts`): `public: false`,
  `permission: "plugins:manage"`, `methods: ["POST"]`; rejects any call with
  `route.user` (`COURIER_ONLY`, 403) and accepts only `courier: 1` from
  `SENDER = "example-commerce"`, `TOPIC = "order.shipped"`.
- `write` and `send` (`src/write.ts`): `public: true`, `methods: ["POST"]`;
  authorized solely by the unhashed secret from the buyer's email compared via
  SHA-256 (`keyOf(secret)`) against the shipped order's `key` / `remindKey`.
- `rating` and `list` (`src/public.ts`): `public: true`, `methods: ["GET"]`,
  `response: "raw"`, `request: { body: "none" }`. Return only published
  aggregated ratings/reviews (never buyer emails or unapproved reviews).

## Threat model

- Forged verified-purchase reviews & secret guessing: bypassing `keyOf(secret)`
  checks in `src/write.ts`, accepting weak/predictable secrets, failing to
  enforce `uniqueIndexes: [["orderId", "productId"]]`, or permitting reviews
  after `stops` opt-out.
- Stored XSS & PII disclosure: returning buyer `email`, `shipped` records, or
  `pending`/`hidden`/`spam` reviews on public `rating`/`list` routes, or
  allowing control characters / overlong text past `BODY_MAX`, `NAME_MAX`,
  `REPLY_MAX`.
- Rating manipulation & CAS races: concurrent publish/hide/spam transitions
  corrupting cached `ratings` (`aggregate`), or unvalidated star counts outside
  integers `1..5`.
- Moderation & inbox bypass: `reviewsAdmin` allowing `role < 40`, or
  `courierInbox` dropping `route.user` refusal or `compareAndSet` bookmark
  guards.
- Unbounded submission / email-bombing & privileged CI: exceeding `sendDue`
  batch limits, missing `LATE_DAYS` cutoff, or unsafe triggers in
  `.github/workflows/clawsweeper-dispatch.yml` / `release.yml`.

## Project-specific patterns to flag

- Public `rating` / `list` handlers (`src/public.ts`) returning non-`published`
  reviews, buyer emails, order IDs, or internal storage fields.
- `src/write.ts` skipping `keyOf(secret)` verification, accepting a secret in
  GET query parameters on a cacheable route, or allowing duplicate `(orderId,
  productId)` reviews.
- `reviewsAdmin` (`src/admin.ts`) lowering the `EDITOR` (40) floor, dropping
  `admin-page` surface check, or allowing admin endpoints to mutate buyer stars
  or review body.
- `src/requests.ts` storing raw email secrets instead of `keyOf(secret)` SHA-256
  digests, or skipping `stops` check before emailing.
- `src/inbox.ts` weakening `if (route.user)` (`COURIER_ONLY`) or bookmark CAS.

## Known false-positives

- `public: true` on `write`, `send`, `list`, and `rating` is intentional:
  buyers click emailed `/review` links without an EmDash admin account, and
  storefronts read public product ratings anonymously.
- `reviewsAdmin` intentionally allows Editors (`role >= 40`, `content:edit_any`)
  to moderate reviews; only `save_settings` and moderation are exposed there.
- Storing SHA-256 (`keyOf(secret)`) without per-record salt is safe because the
  link secret is a high-entropy random capability token, not a low-entropy
  user password.
- `tests/` and `docs/` contain unit tests, store mocks, and registry listing
  docs outside the runtime plugin bundle.
