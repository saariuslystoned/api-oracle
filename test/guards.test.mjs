import { test } from "node:test";
import assert from "node:assert/strict";
import { parseClawsweeper } from "../src/guards/collect.mjs";
import { aggregate, buildBatchRequests, FINDINGS_SCHEMA } from "../src/guards/extract.mjs";
import { renderGuards } from "../src/brief.mjs";

const SAMPLE = `Codex review: blocked before merge.

# ClawSweeper review

## Merge readiness

⛔ **Blocked before merge - 2 items remain**

**Priority:** P2
**Reviewed head:** \`ba86e15b1b04a7e3e70246c6fd07c4e61799cac6\`

## Review scores

| Measure | Result | What it means |
|---|---|---|
| **Overall readiness** | 🦐 gold shrimp **(3/6)** | limited |

## Before merge

- [ ] **\\[P1\\] Pin and verify the oracle revision before executing it (P1)** - In a fresh cloud session both clone paths download the default branch.
- [ ] **Resolve security concern: Mutable external code executes** - Default-branch clones are invoked automatically.

## Findings

- [P1] [P1] Pin and verify the oracle revision before executing it — \`.claude/hooks/oracle.sh:21-23\`
- [P2] [P2] Honor the repository override in the gh clone path — \`.claude/hooks/oracle.sh:22-23\`
- [medium] Mutable external code executes in credentialed sessions — \`.claude/hooks/oracle.sh:22\`


<details>
<summary><strong>Agent review details</strong></summary>
- [P9] this line is inside details and must not be parsed as a finding — \`x:1\`
</details>
`;

test("ClawSweeper verdict parses head, readiness, rating, findings, before-merge", () => {
  const v = parseClawsweeper(SAMPLE);
  assert.equal(v.head, "ba86e15b1b04a7e3e70246c6fd07c4e61799cac6");
  assert.equal(v.readiness, "blocked");
  assert.equal(v.rating, 3);
  assert.equal(v.findings.length, 3);
  assert.deepEqual(v.findings[0], { severity: "P1", text: "Pin and verify the oracle revision before executing it", location: ".claude/hooks/oracle.sh:21-23" });
  assert.equal(v.findings[2].severity, "medium");
  assert.equal(v.beforeMerge.length, 2);
  assert.match(v.beforeMerge[0].title, /Pin and verify/);
});

test("a ready verdict with no findings parses as empty", () => {
  const v = parseClawsweeper("**Reviewed head:** `abc1234`\n\n## Merge readiness\n\n✅ **Ready for maintainer review**\n");
  assert.equal(v.readiness, "ready");
  assert.equal(v.findings.length, 0);
});

test("aggregate counts recurrence per category and repo", () => {
  const f = [
    { category: "missing-changeset", guard_type: "ci-invariant", severity: "low", adjudication: "accepted", location: "n/a", summary: "a", source: { repo: "example-org/commerce", ref: "r1" } },
    { category: "missing-changeset", guard_type: "ci-invariant", severity: "low", adjudication: "accepted", location: "n/a", summary: "b", source: { repo: "example-org/payments", ref: "r2" } },
    { category: "secret-in-log", guard_type: "lint", severity: "high", adjudication: "accepted", location: "x.js:1", summary: "c", source: { repo: "example-org/commerce", ref: "r3" } },
  ];
  const a = aggregate(f);
  assert.equal(a[0].category, "missing-changeset");
  assert.equal(a[0].count, 2);
  assert.deepEqual(Object.keys(a[0].repos).sort(), ["example-org/commerce", "example-org/payments"]);
  assert.equal(a[1].guardTypes.lint, 1);
});

test("batch requests carry the schema and a safe custom_id", () => {
  const reqs = buildBatchRequests([{ id: "cs:example-org/commerce#214", kind: "clawsweeper", repo: "example-org/commerce", ref: "u", title: "t", text: "x" }]);
  assert.equal(reqs.length, 1);
  assert.match(reqs[0].custom_id, /^[A-Za-z0-9_-]+$/);
  assert.equal(reqs[0].params.output_config.format.schema, FINDINGS_SCHEMA);
  assert.equal(reqs[0].params.model, "claude-sonnet-5-5");
});

test("guard ledger renders as the Grill D table", () => {
  const md = renderGuards({ verdict: "v", guards: [{ priority: "P1", category: "missing-changeset", recurrence: 7, repos: ["a/b"], layer: "2-ci", guard: "changeset check", where: "a/b .github", rationale: "r", guard_type: "ci-invariant" }], unguarded: [{ category: "taste", reason: "judgement" }] });
  assert.match(md, /\| P1 \| missing-changeset \| ×7 \| a\/b \| 2-ci \| changeset check \| a\/b \.github \|/);
  assert.match(md, /- taste: judgement/);
});
