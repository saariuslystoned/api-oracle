# Proposal inbox (MVP)

Oracle brings useful ideas to one inbox: **issues in the configured proposal inbox repository** (`proposals.inboxRepo` / `lessons.ghRepo`, synthetic default `example-org/api-oracle`).
A proposal is a decision aid, not an instruction to implement. Cross-repo
ideas name their target, but stay here. Acceptance does **not** approve a
guard, call `oracle fix`, authorize cross-repo work, merge or deploy anything.

## One existing source, no new paid generation

The adapter reads the existing local `state/guards/ledger.json`, produced by
`oracle guards synthesize` (or its older markdown representation). Select a
single guard with one concrete target repository:

```sh
oracle proposals collect --guard api-oracle-spend-accounting
# prints a stable guard-<hash> id
oracle proposals list
oracle proposals show guard-<hash>
oracle proposals sync guard-<hash>
```

`show` is the actual issue representation, entirely offline. It includes goal,
target, source guard/brief/timestamp/snapshot hash, historical evidence,
proposed change, verification/value plan and revision digest. The synthesized
source is a lead, **not proof of a current defect**: reproduce or disprove it
against the current revision first. Positive/negative tests establish behavior;
they do not by themselves establish owner benefit. No model calls occur in
these commands. They do not initiate guards collection/synthesis either.

`sync` is one bounded explicit pass for **one** selected proposal. It uses the
existing org-owned GitHub App (`comments.appSlug`, default `api-oracle[bot]`) consumer and resolver, asks only for issue write
scope on the configured inbox repo within the already-installed App grant, and refuses if
that capability is unavailable. It never grants permissions, changes accounts
or switches identity. A fixed `api.github.com/repos/<inboxRepo>` client
is the only publication transport. Target repo, commands, URLs or text in a
source cannot redirect it or execute anything.

No scheduler is added or activated. An existing authorized background caller
can invoke the same one-shot CLI; wiring/activation is a later gated slice.
Existing lessons, guard approval and fix paths are unchanged and not duplicated.

## Future-source boundaries (not MVP integrations)

The MVP keeps **one existing guard-ledger source**. Structured receipts/digests
are not full history, and full-history ingest stays out of scope. Candidate
requirements for any future adapters include bounded failure reporting, durable
external receipts, and explicit isolation. Existing human decision and merge
gates stand.

## Human decisions, with reasons

On the issue, a configured `watch.trustedAuthors` **human** (`User`, never a
bot) comments exactly, with the full current digest displayed in its body:

```text
oracle-proposal accept <64-hex-revision-digest> <reason>
oracle-proposal reject <64-hex-revision-digest> <reason>
```

First valid current-revision comment wins. Old revision decisions, bots,
untrusted authors, free-form prose, labels, a close event or an edited issue
body are not decisions. A close without a valid comment remains undecided
and is reported as `closedWithoutDecision`; sync does not silently reopen it.
Accepted/rejected issues close with the reason visible in their body. The
configured humans can instead make an explicit local operator decision:

```sh
oracle proposals decide guard-<hash> --status rejected --reason "Already handled; no additional benefit"
oracle proposals sync guard-<hash>
```

The local CLI is a trusted operator surface like `guards approve`, not a
model tool. Agents must not make human decisions merely because they can call
it. The decision is persisted before the remote update and includes actor,
time, exact digest and remote comment ID when applicable. Remote decisions
use live comment authorship, never source-provided author assertions.

## Dedupe, rejection memory and failures

- Stable identity is `(guard-ledger, guard-id, target-repo)`. Pending changes
  update the same issue. Ledger/source hashes preserve provenance, not a new
  proposal identity per rerun. Two targets get distinct proposals.
- `state/proposals/inbox.json` retains pending/accepted/rejected decisions and
  reasons across reruns, independent of issue close/merge/lessons rollover.
  Source intake never changes a terminal decision. New evidence on a terminal
  proposal is held locally as `newEvidence`, not republished as a new issue.
  Linked revisions are a later explicit workflow; no silent resurrection.
- One installation/state owner publishes in this MVP. The existing file-lock
  primitive serializes local passes. Independent machines must not publish
  concurrently; this is not a distributed queue or global lease service.
- Each pass reconciles all bounded issue pages, including closed issues, using
  an exact first-line marker on an App-authored non-PR issue. Stored issue
  numbers are rechecked. Duplicate identities or identity tampering stop writes.
- Create intent is persisted **before** POST. A timeout/crash/unknown response
  leaves `publishUncertain`; the next pass recovers the same issue by marker.
  If it cannot find it, it refuses another create. Do not edit state or blindly
  retry. Preserve the evidence for operator reconciliation; no automatic
  uncertainty-clear command is provided in this MVP. An explicit HTTP refusal
  (most 4xx, excluding 408/429) permits a later deliberate attempt.
- Read/mint failures and sync failures do not erase proposals. Last error codes
  and the last 20 failures are persisted, not raw auth/remote bodies. Missing
  issue permission/App restrictions block publication, not offline review.
- Limits: 1 MiB ledger input, 200 source guards, one selected guard per intake,
  200 retained proposals/8 MiB local state (never evicts rejection memory),
  bounded source fields; 1,000 issue inventory entries including PRs, 300
  comments per issue, 20 HTTP requests per client/pass, 15 seconds per request
  including body and 2 MiB per response. An incomplete page sequence refuses
  publication rather than pretending the inbox is empty. These are MVP limits,
  not promises of fleet-wide delivery or arbitrary repository-scale coverage.

## Proof and limits

`node --test test/proposals.test.mjs` exercises the actual CLI adapter/store,
issue transport, human checks and repeat-run behavior using offline GitHub
fixtures and an excerpt of a real Oct 30 guard synthesis. It also covers lost
POST responses, pagination/deadlines, forged markers, concurrency and corrupt
state. `bin/verify-oracle quick` remains the single offline CI entry point.

The tracked source fixture preserves historical claims as claims; it does not
reproduce all historical findings. No deployment, future scheduled success,
full day-work journal, external ingestion (Peter/Vincent/Grokbot/Build), target
implementation, experiment loop or automatic business-value verdict is claimed.
