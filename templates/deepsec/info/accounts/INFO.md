# accounts

## What this codebase does

ExampleShop Accounts (`@example-org/accounts`, EmDash Registry plugin `example-accounts`)
is the shopper sign-in and saved-profile plugin for EmDash commerce stores.
Shoppers sign in with a 6-digit code sent via EmDash `ctx.email.send`
(`capabilities: ["email:send"]`) and keep a 30-day session plus one saved
delivery address and phone number for Commerce checkout.

- Plugin entry and routes (`src/plugin.ts`, `emdash-plugin.jsonc`): exposes
  the private Block Kit `admin` page (`Shopper accounts`) and public shopper
  routes `sign-in/start`, `sign-in/verify`, `sign-out`, and `account` (`GET`
  and `POST`).
- Sign-in & session engine (`src/sign-in.ts`): manages `shoppers`,
  `sign_in_codes` (10-minute lifetime, 5 tries, 30s resend cooldown), and
  `sessions` (30-day lifetime) using `getVersioned` + `compareAndSet`.
- Saved profile (`src/account.ts`): reads and updates phone (`normalizePhone`)
  and delivery address (`normalizeAddress`) with a session-bound `formToken`.
- Lifecycle cleanup (`src/cleanup.ts`): schedules and runs hourly cron cleanup
  (`CLEANUP_TASK`) deleting expired `sign_in_codes` and `sessions` with
  `compareAndDelete`.

## Auth shape

- Admin route: `public: false`, `permission: "content:edit_any"`, `methods: ["POST"]`,
  with an in-handler defense-in-depth check in `accountsAdmin` (`src/admin.ts`)
  requiring `route.ui?.surface === "admin-page"` and `user.role >= 40` (Editor).
- Public shopper routes: `shopperRoute` (`src/plugin.ts`) binds `ctx.site?.url`
  via `canonicalOrigin`. `GET` reads require `canonicalOrigin(request.url) === host.site`;
  `POST` writes require `isSameOriginWrite(request, host.site)` (matching
  `Origin` or `Sec-Fetch-Site: same-origin`, failing closed when both are absent).
- Session tokens: passed in the `x-example-accounts-session` header (`SESSION_HEADER`),
  never in query strings or bodies. Stored records hold only `sha256Hex` verifiers
  (`"emailKey:code"` and `"sessionId:emailKey:secret"`), compared with
  `timingSafeEqual`. Sessions are bound to `site` (`host.site`) and expire at
  `expiresAt`.
- Account-form CSRF/tab-switch defense: `saveAccount` (`src/account.ts`) requires
  `formToken = sha256Hex("account-form:" + session.verifier)` compared via
  `timingSafeEqual`, returning `STALE_FORM` if another tab switched sessions.

## Threat model

- Account takeover & OTP brute-force: guessing or replaying 6-digit sign-in
  codes (`randomSixDigitCode`), bypassing the 5-try limit (`CODE_TRIES`),
  cooldown (`CODE_COOLDOWN_SECONDS`), 10-minute expiry (`CODE_LIFETIME_SECONDS`),
  or `used` flag under concurrent `verifySignIn` requests.
- Cross-site / cross-origin session abuse: reading or mutating `account` or
  `sign-in/*` without `isSameOriginWrite` / `canonicalOrigin` validation, or
  replaying a session across store origins (`session.site !== host.site`).
- Stale-tab / cross-session overwrite: `saveAccount` mutating the wrong
  shopper's address or phone after sign-in/sign-out in another tab if
  `formToken` or `compareAndSet` revision checks are weakened.
- Storage DoS / orphan growth: expired `sign_in_codes` or `sessions` failing
  to clean up (`cleanUpExpired`), or unbounded address/phone strings bypassing
  `normalizeAddress` / `normalizePhone` length and control-character limits.
- Privileged CI & public repo hygiene: `.github/workflows/clawsweeper-dispatch.yml`
  runs on `pull_request_target` / `issue_comment` and `.github/workflows/release.yml`
  handles Registry publishing; `AGENTS.md` / `CLAUDE.md` must stay free of
  private tokens or unsafe bypass instructions.

## Project-specific patterns to flag

- Any public shopper route handler that skips `isSameOriginWrite` on `POST` or
  `canonicalOrigin(request.url) === host.site` on `GET`, or trusts `Host` /
  body / query parameters for `site`.
- Reads or writes to `shoppers`, `sign_in_codes`, or `sessions` that replace
  `getVersioned` + `compareAndSet` / `compareAndDelete` with unconditional
  writes or ignore `applied: false`.
- Storing raw 6-digit codes or session secrets instead of `sha256Hex`
  verifiers, or replacing `timingSafeEqual` with `===`.
- Input objects accepted without `isRecord` and exact-key checks (`sortedKeys`
  or explicit allowlists like `["formToken", "phone", "delivery"]`), or
  returning raw thrown error text instead of closed `SIGN_IN_ERRORS` codes.
- Changes in `src/cleanup.ts` that delete unexpired codes/sessions or delete
  without checking the versioned revision (`compareAndDelete`).

## Known false-positives

- `public: true` on `sign-in/start`, `sign-in/verify`, `sign-out`, and `account`
  is intentional: shopper authentication uses the store's `x-example-accounts-session`
  capability header plus same-origin admission, not EmDash admin sessions.
- `timingSafeEqual` in `src/shared.ts` is a deliberate constant-time comparison
  over fixed-length SHA-256 hex strings; `sha256Hex` over email/code/session
  strings is a verifier/lookup key, not password hashing.
- `randomSixDigitCode` uses rejection sampling (`< 4_294_000_000`) over
  `crypto.getRandomValues` intentionally to avoid modulo bias.
- Returning generic `UNAVAILABLE` inside `answer()` (`src/sign-in.ts`) for
  unexpected exceptions is an intentional detail-suppression boundary.
- Files under `tests/`, `docs/`, `.grilltrack/`, and `scripts/` (release/bundle
  checks) are test, documentation, and tooling paths outside plugin runtime.
