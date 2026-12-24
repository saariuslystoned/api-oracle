# Account credit visibility and daily pacing

Prepared source capability, not a deployment. `oracle status` now distinguishes
legacy nominal-minus-local grant estimates from observed account balances.
`oracle credits status` emits the account readout as JSON. Status/import commands never resolve credentials, contact providers, dispatch
useful work or raise caps. The separate explicit `credits probe` command visits
fixed official billing pages through the existing OpenClaw browser consumer;
it returns only access booleans, never balances or page contents.

## Current access / official surfaces (checked 2026-11-11)

| Provider | Supported cost/usage surface | Remaining-credit surface / limitation |
| --- | --- | --- |
| OpenAI | [Organization Usage/Costs API](https://developers.openai.com/api/reference/resources/admin/subresources/organization), including `GET /v1/organization/costs`, administrative reporting access. Costs are not a balance. | [API subscription-credit terms](https://developers.openai.com/api/docs/guides/chatgpt-api-credits) direct the owner to API Platform Billing to see credits. No documented remaining-credit API established here. |
| Anthropic | [Usage/Cost API](https://platform.claude.com/docs/en/manage-claude/usage-cost-api), `/v1/organizations/usage_report/messages` and `/v1/organizations/cost_report`. Current docs call these legacy but supported and recommend Usage and Cost Analytics API for new integrations. Requires administrative access; workspace API keys do not work. | [Official billing guide](https://support.claude.com/en/articles/8977456-how-do-i-pay-for-my-claude-api-usage): available organizational credit balance and credit usage appear on Console Billing. No supported balance API established here. |
| Google | [Cloud Billing reports](https://docs.cloud.google.com/billing/docs/how-to/reports) and an **existing** [BigQuery standard billing export](https://docs.cloud.google.com/billing/docs/how-to/export-data-bigquery-tables/standard-usage): `cost` and applied `credits.*` are usage/cost data, not remaining promotional balance. Viewer permissions include `billing.accounts.getSpendingInformation`; do not provision exports/roles for this slice. | Owner reads existing Cloud Billing promotional credit detail / Developer Program benefit records and supplies actual remaining, issue and expiry for each credit. No remaining-balance API qualified in this slice. No scraping or enabling exports. |

### Approved collector continuation (2026-11-11)

PR46 merged as `33d673f`. Only ordinary provider-key selectors and GitHub App
fields are configured; no billing admin selector or actual billing-account
binding is recorded. The owned credential skill and agent-identity runbook were
read; no credential store, cookies, raw auth logs or model key was read/reused.
The existing running OpenClaw `swarm` browser consumer was probed at fixed
billing URLs, without importing cookies or replacing another profile.

| Account alias | Existing access observed | Exact one-time blocker / next action |
| --- | --- | --- |
| `openai-dev` | Billing page asks for login; no financial read | Identify/bind the operator's ONE shared developer organization and reuse an authorized session for that organization in the approved consumer. No grant into an unrelated account. New login authorization/permissions, if needed, require owner action. |
| `anthropic-dev` | Platform billing page asks for login | Bind the intended Console API organization and make its existing billing-view session available to the same approved consumer; routine verification for an already authorized identity is permitted, but no such account binding was supplied. |
| `google-dev` | Cloud Billing account selection, not a credit-detail observation | Supply the intended existing billing-account/benefit binding and select it through authorized UI. The page does not prove access to stacked credits; no other account was substituted. Missing viewer permission is separately gated, not silently granted. |

**No verified live balances; all actionable targets remain UNKNOWN.** No supported
refreshable remaining-credit credential was established. These are actual bounded
access probes, not a claim that all provider auth options were exhausted.
One-time setup must lead to repeated unattended financial reads in the correct
account. Routine manual uploads, cookie refresh or recurring human login are NOT
an acceptable operational refresh path. Exceptional revocation may still need
reauthorization. Browser-session reuse remains a candidate, not qualified by a
short access test. No new authorization, settings or production activation occurred.
A separate owner decision must set reserve in `config/grants.json`; `null`
deliberately does not mean approved zero, and 10% is not approved.

#### CodexBar qualification, pinned untrusted reference

Reviewed `steipete/CodexBar@7447bc77c2497323d9c41e40164ce705533493c8`
(`docs/openai.md`, `codex.md`, `claudeplatform.md`, `gemini.md` and selected source).
Nothing from it was executed or installed:

- OpenAI Admin API cost/usage is useful reporting, not remaining prepaid balance.
  Its legacy `dashboard/billing/credit_grants` fallback is explicitly undocumented;
  investigated only, NOT adopted or probed here.
- Codex subscription quota/reset credits are NOT the shared API organization
  balance. Native auth-file reads, browser cookie import and external OAuth-file
  access are outside this slice and not adopted.
- Claude Platform uses undocumented Console endpoints and opaque session cookies;
  upstream documents no supported refresh-token exchange and possible repeat login.
  Its first-readable-organization fallback is unsafe for our explicit binding.
  Neither endpoint nor cookie import is adopted. Authorized UI reads remain a
  candidate once correct existing access is available.
- Gemini CLI/app quota windows are NOT Google Cloud stacked promotional dollars.
  Its credential-file/token extraction is not a Cloud Billing collector.

Transferable design: account binding, narrow sanitized projection, fail-closed
freshness and explicit auth failures. Not transferable authority: endpoint access,
cookie copying, credential extraction or first-readable-account selection.

#### Prepared collector boundary (not operational collection)

```sh
# Existing running profile only; never starts/restarts a browser or signs in.
oracle credits probe --provider openai --browser-profile swarm
oracle credits probe --provider anthropic --browser-profile swarm
oracle credits probe --provider gemini --browser-profile swarm
# From a separately qualified owned producer, not raw HTML/API/browser output:
oracle credits collect --file /approved/private/sanitized-billing-read.json --dry-run
oracle credits collect --file /approved/private/sanitized-billing-read.json
```

The probe opens and closes only its own new tab. Bounded subprocess stdout/stderr
stays private in memory; only a reconstructed boolean projection is returned.
Wrong origin, challenge, unavailable consumer, page drift or login is not healthy.
No cookies, storage, network interception, broad scraping or hidden-state reads.
These text-label access heuristics do not attest account identity or parse money.
Probe results never import/invalidate financial observations by themselves.

The `collect` adapter accepts ONLY `oracle.billing-read.v1`:

```json
{
  "schema": "oracle.billing-read.v1",
  "accountId": "openai-dev",
  "provider": "openai",
  "observedAt": "2026-11-11T12:00:00Z",
  "status": "signed_out",
  "authMode": "persistent-session",
  "accountBinding": "unknown",
  "snapshot": null
}
```

For `status: ok`, `accountBinding` MUST be `matched`, and `snapshot` is the strict
credit-snapshot schema below with the matching account/provider UI source and
`asOf <= observedAt`. All provenance/binding/auth declarations are producer
assertions, NOT cryptographic attestation. Snapshot time, not receipt/import time,
determines freshness. Auth modes: `persistent-session` or `refreshable-readonly`;
binding: `matched`, `unknown`, `mismatch`. Failure statuses: `signed_out`, `revoked`,
`page_drift`, `unavailable`, with `snapshot: null` only. A valid newer failure
imports UNKNOWN into the existing account snapshot, so prior successful targets
cannot remain actionable; old/conflicting receipts are refused by the existing
importer. Only latest observation is retained, not a new history/ledger. Invalid
inputs return generic errors, never supplied fields or consumer logs.

This boundary handles sanitization/validation and import, not browser authorization
or provider-specific financial DOM parsing. It installs NO producer, recurring
file reader, scheduler or daemon network call. Existing import/manual snapshot
commands remain diagnostic tools, not the proposed operational solution.
`unattendedQualified: false` is always explicit. After access setup, qualify a
provider-specific owned financial projection against the live UI, with exact
account binding, issue/expiry/eligibility evidence, repeated unattended reads,
fresh process reuse, revoked/stale/drift handling and observed duration documented.
Only then propose activation and refresh ownership. Do not infer perpetual auth
or long-term reliability from a short test.

### Official eligibility / expiry findings

- OpenAI's current subscription-credit guide says grants apply to the linked API
  organization, unused funds expire at billing-cycle end, and first/upgrade grants
  can be prorated. **“Codex usage through API keys is not supported by this
  benefit.”** Signed-in Codex limits are not increased either. The
  [Codex authentication guide](https://learn.chatgpt.com/docs/auth) distinguishes
  subscription login from API-key usage; API-key support does not establish grant
  eligibility. A future Harness2 experiment using the direct eligible OpenAI API
  still needs its exact endpoint/model/product and account grant terms checked.
  Harness2 is not itself qualified by these documents. No implementation here.
- [Google Developer Program benefits FAQ](https://developers.google.com/profile/help/benefits)
  says Google AI Ultra 20x includes $100/month (other tiers differ), and monthly
  Google Cloud credits expire **one year after grant**. Credits can apply to
  eligible Google Cloud/Maps services including Gemini API/AI Studio; consult the
  actual SKU/credit restrictions. This supports the owner's annual-expiry rule,
  but is not evidence of this account's tier, issued cycles or available funds.
  Import explicit actual timestamps; this code never manufactures a year of
  cumulative credits from a nominal $100 grant or infers issuance at renewal.
- Anthropic's billing guide distinguishes monthly subscription API credits from
  purchased credits: monthly funds expire at cycle end and cannot be used in
  Claude Code/Claude apps. Purchased funds have different expiry. This advisory
  never uses purchased credits or assumes recharge is disabled/account settings
  are verified. Owner must verify prepaid-only configuration before activation.

Public documentation was fetched without authentication; original OpenAI help /
platform URLs returned HTTP 403 and some old Google URLs 404. Accessible current
canonical sources above were used instead. Raw public text and failed URL results
are in the machine proof directory; none contain account observations.

## Supported refresh path

From the intended canonical data roots, not by hand-editing `state/`:

```sh
oracle credits import --file /approved/path/sanitized-credit-snapshot.json --dry-run
oracle credits import --file /approved/path/sanitized-credit-snapshot.json
oracle credits recalculate
oracle status --json
```

Supply only this strict schema (values below are **synthetic examples**, not live
balances or an owner-approved reserve):

```json
{
  "schema": "oracle.credit-snapshot.v1",
  "accountId": "openai-dev",
  "asOf": "2026-11-11T12:00:00Z",
  "source": "openai-billing-ui",
  "scope": "account",
  "balanceKind": "actual",
  "remainingUsd": 100,
  "coverage": { "accountWide": true, "commitmentsComplete": true, "missingMachines": [] },
  "tranches": [{
    "id": "subscription-a-2026-10",
    "grantId": "openai-a",
    "issuedAt": "2026-10-29T12:00:00Z",
    "expiresAt": "2026-11-29T12:00:00Z",
    "remainingUsd": 100,
    "funding": "subscription",
    "eligibility": "verified"
  }],
  "reservations": [],
  "usage": null
}
```

- `accountId`: `openai-dev` (both `openai-a` and `openai-b` funding tranches),
  `anthropic-dev` (`anthropic-monthly`), or `google-dev` (`gemini-ultra`, many
  separately issued cycles). These are sanitized local aliases, not private
  provider account IDs or discovered physical machine mappings.
- `source`: `openai-billing-ui`, `anthropic-billing-ui`, `google-billing-ui`, or
  `manual-sanitized`. This is declared provenance, **not authenticated attestation**.
  `actual` means reported remaining credit, not Oracle's independent verification.
  Use `estimate` for an estimate, or `unknown` with `remainingUsd: null`.
- Full timestamps must include a timezone. Each tranche has a unique ID and
  `(grantId, issuedAt, expiresAt)` identity; duplicate funding observations are
  refused, not summed. Tranche totals must reconcile with the account balance.
  Include purchased tranches as `funding: purchased` if present for reconciliation;
  they never contribute to this prepaid subscription target.
- `eligibility`: `verified`, `unknown`, or `ineligible` for **this intended Oracle
  API work** based on the actual grant terms, not model-key availability. Unknown
  live subscription eligibility blocks the actionable account target. Keep detailed
  sanitized terms evidence in owner proof, not free text in observation state.
- `coverage`: account-wide billing coverage, explicit missing machine aliases and
  completeness of commitments. An empty local ledger does not prove account-wide
  usage is zero. Unknown machines/commitments mean partial coverage, not healthy.
- `reservations`: unique `{ "id": "run-id", "amountUsd": 5, "state": "inflight",
  "includedInBalance": false }` observations. IDs must match existing ledger run
  IDs for reconciliation. Amounts represent known upper bounds, not new caps.
  `includedInBalance` means this hold/cost was already deducted in the reported
  *available* balance. Settled pre-snapshot spend is included in the balance by
  definition. Mark a hold settled or remove it only with newer reconciliation;
  Oracle never frees a monetary hold on elapsed time, machine absence or PID death.
- Optional `usage` is either `null` or `{ "kind": "provider-reported",
  "from": "2026-11-01T00:00:00Z", "through": "2026-11-11T12:00:00Z",
  "costUsd": 40 }`; `local-estimate` is also accepted. It is reporting, never a
  source of balance and never subtracted again from reported remaining credit.
- No credentials, invoices, account emails, browser contents, free text, raw exports
  or extra fields. Inputs are bounded (1 MiB; 128 tranches / reservations; 32 machine
  aliases). Only latest observation per account is retained. Older or conflicting
  same-time receipts are refused; exact repeats leave state unchanged.

## Calculation, cadence and limits

For each eligible, explicitly issued, unexpired subscription tranche:

`target/day = available remaining USD / fractional UTC days to actual expiry`

Allocate configured account reserve, post-snapshot local estimated spend and
unaccounted commitments **once** in oldest-expiry order, then sum tranche targets.
This handles distinct OpenAI funding expiries and stacked Google credit cycles
without deduplicating legitimate grants or duplicating shared account balances.
Pre-snapshot settled spend is already in remaining credit. Completed usage is
allocated oldest-expiry-first at its completion timestamp **before** expired
residual funds are discarded; a charge before expiry must not be deducted again
from the surviving cycle. Later ledger usage is estimated from existing prices.
Matching completed costs on **both sides** of the snapshot consume the original
hold bound, retaining only its unconsumed excess until reconciliation. Costs
before the snapshot consume holds but are never debited from its balance again.
For included holds, only the still-unconsumed included amount offsets later cost.

Unknown/estimated, stale (>24h default), future/invalid, incomplete or unreconciled
observations have `targetUsdPerDay: null`, with explicit blockers. No live balance
or reserve yields UNKNOWN, not a fake $50/day. Expired funds never renew themselves.

`credits status` and `oracle status` calculate from current inputs read-only.
`credits recalculate` and the **existing** daemon cycle save a daily calculation,
invalidated by completed usage (including batches), changed observations/config,
or intra-day freshness/expiry boundaries. Unchanged inputs on the same UTC day
are byte-idempotent. Snapshot import immediately calculates the new readout.
Cross-process imports and recalculations serialize with the existing local file
lock and atomic rename. No new cron/launchd job, queue or monetary ledger.

**ADVISORY ONLY:** one target for the shared account, never one allowance per
machine. Local snapshot reservations are **not shared hard admission**; other
machines can spend before the next snapshot. No new monetary reservation producer
or centralized enforcement is installed. Existing run/day/provider/lane caps,
prepaid-only policy, human gates and #26 HOLD remain unchanged. The old router's
nominal urgent-burn estimates are explicitly unreconciled and are not evidence of
available balances; this slice does not feed the advisory into dispatch/routing.
Activation requires owner-approved immutable source, existing-data-root routing,
sanitary balance refresh ownership and reserve/prepaid settings confirmation.
