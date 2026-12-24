// Lane input collectors and prompts. Each lane turns a ticket into
// { system, user, images?, cache?, grounded? }. Collectors run on the machine
// that owns the working tree; they never call a provider.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { doNotRepeatBlock } from "../diff-audit/dedupe.mjs";
import { safePacket } from "../machine-health/detect.mjs";

const BRIEF_FORMAT = `Your answer has three parts: a VERDICT (one line, under 20 words); FINDINGS (at most {MAX}, each with a severity of high, medium or low, a location in the form <file>:<line>, and one or two sentences; none if nothing is worth a human's time); and SKIPPED (one line on what you could not assess, or "nothing"). When a JSON schema is enforced, fill its fields. Otherwise write exactly these markdown lines and nothing else:

VERDICT: <one line>

FINDINGS:
- [<severity>] <file>:<line> — <text>

SKIPPED: <one line>`;

// Structured brief schema (Anthropic output_config.format / OpenAI text.format).
export const BRIEF_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "findings", "skipped"],
  properties: {
    verdict: { type: "string", description: "One line, under 20 words." },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["severity", "location", "text"],
        properties: {
          severity: { type: "string", enum: ["high", "medium", "low"] },
          location: { type: "string", description: "file:line, job/step, screen:element, or doc url" },
          text: { type: "string", description: "One or two sentences." },
        },
      },
    },
    skipped: { type: "string", description: "What could not be assessed, or \"nothing\"." },
  },
};

// Output schema for the review-to-guard synthesis.
export const GUARDS_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["verdict", "guards", "unguarded"],
  properties: {
    verdict: { type: "string" },
    guards: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["category", "recurrence", "repos", "priority", "guard_type", "layer", "guard", "where", "rationale"],
        properties: {
          category: { type: "string" },
          recurrence: { type: "integer" },
          repos: { type: "array", items: { type: "string" } },
          priority: { type: "string", enum: ["P1", "P2", "P3"] },
          guard_type: { type: "string", enum: ["test", "lint", "ci-invariant", "architecture", "skill-rule", "runtime-check", "process"] },
          layer: { type: "string", enum: ["1-architecture", "2-ci", "3-skill", "4-process"] },
          guard: { type: "string", description: "The concrete check, named: test id, lint rule, CI job, boundary." },
          where: { type: "string", description: "repo and path where the guard lives." },
          rationale: { type: "string" },
        },
      },
    },
    unguarded: {
      type: "array",
      items: { type: "object", additionalProperties: false, required: ["category", "reason"], properties: { category: { type: "string" }, reason: { type: "string" } } },
    },
  },
};

function git(repo, args) {
  return execFileSync("git", args, { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

export function resolveDiffBase(repo, base = "main") {
  if (base !== "main" && base !== "master") return base;
  const remoteRef = `origin/${base}`;
  let remoteSha = "";
  try { remoteSha = git(repo, ["rev-parse", "--verify", "--quiet", remoteRef]).trim(); } catch { return base; }
  if (!remoteSha) return base;
  let localSha = "";
  try { localSha = git(repo, ["rev-parse", "--verify", "--quiet", base]).trim(); } catch { localSha = ""; }
  if (!localSha) return remoteRef;
  if (localSha === remoteSha) return base;
  try {
    git(repo, ["merge-base", "--is-ancestor", base, remoteRef]);
    return remoteRef;
  } catch {}
  try {
    const localAhead = Number(git(repo, ["rev-list", "--count", `${base}..HEAD`]).trim());
    const remoteAhead = Number(git(repo, ["rev-list", "--count", `${remoteRef}..HEAD`]).trim());
    if (Number.isFinite(localAhead) && Number.isFinite(remoteAhead) && remoteAhead < localAhead) {
      return remoteRef;
    }
  } catch {}
  return base;
}

export function currentDiff(repo, base = "main") {
  const resolvedBase = resolveDiffBase(repo, base);
  let committed = "";
  try { committed = git(repo, ["diff", `${resolvedBase}...HEAD`]); } catch { committed = ""; }
  const working = git(repo, ["diff", "HEAD"]);
  const untracked = git(repo, ["ls-files", "--others", "--exclude-standard"]).trim();
  let net = `${committed}${committed && working ? "\n" : ""}${working}`;
  try {
    const mb = git(repo, ["merge-base", resolvedBase, "HEAD"]).trim();
    if (mb) net = git(repo, ["diff", mb]);
  } catch {}
  return { committed, working, untracked, net, lines: (committed + working).split("\n").length };
}

function cap(text, max = 180_000) {
  return text.length > max ? text.slice(0, max) + `\n…[truncated ${text.length - max} chars]` : text;
}

const LOW_SIGNAL_DIFF_RE = /(?:^|\/)(?:package-lock\.json|pnpm-lock\.yaml|yarn\.lock|Cargo\.lock|uv\.lock|poetry\.lock|Gemfile\.lock|go\.sum)$|(?:^|\/)(?:dist|build)\/|^(?:\.grilltrack\/(?:ledger\.json|events\.jsonl)|proof\/|runs\/)|\.min\.(?:js|css)$|\.snap$/;
const DOCS_CONFIG_DIFF_RE = /(?:^|\/)(?:docs?|decisions|plans|README|CHANGELOG|LICENSE)(?:\/|\.|(?=$))|\.(?:md|mdx|txt|rst|json|ya?ml|toml|ini)$/i;
const CODE_DIFF_RE = /^(?:src|bin|lib|scripts|test|tests|tools|packages|apps|cmd|internal)\/|\.(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|c|cc|cpp|h|hpp|sh|bash|zsh|rb|java|kt|swift|sql|astro|svelte|vue)$/;

function diffSectionPath(section) {
  const firstLine = section.split("\n", 1)[0] ?? "";
  const quoted = /^diff --git "a\/(.+?)" "b\/(.+?)"$/.exec(firstLine);
  if (quoted) return quoted[2];
  const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(firstLine);
  if (!m) return "";
  return m[2].replace(/^"|"$/g, "");
}

function diffPriorityTier(filePath) {
  if (!filePath) return 1;
  if (LOW_SIGNAL_DIFF_RE.test(filePath)) return 2;
  if (DOCS_CONFIG_DIFF_RE.test(filePath)) return 1;
  if (CODE_DIFF_RE.test(filePath)) return 0;
  return 1;
}

// Reorder unified diffs so core source/test code appears before docs/config
// and before bulky lockfiles/ledgers/proof logs. When the entire diff already
// fits within `maxChars`, keep low-signal sections intact so lockfile-only
// diffs remain inspectable; omit oversized low-signal sections only when needed
// to preserve implementation changes under `cap()`.
export function prioritizeDiff(diffText, { maxChars = 180_000, lowSignalMaxChars = 12_000 } = {}) {
  const raw = String(diffText ?? "");
  if (!raw.trim()) return raw;
  const parts = raw.split(/(?=^diff --git )/m).filter(Boolean);
  if (parts.length <= 1) {
    return cap(raw, maxChars);
  }
  const preamble = parts[0].startsWith("diff --git ") ? "" : parts.shift();
  const ranked = parts.map((section, idx) => {
    const filePath = diffSectionPath(section);
    const tier = diffPriorityTier(filePath);
    return { tier, idx, body: section };
  });
  ranked.sort((a, b) => (a.tier - b.tier) || (a.idx - b.idx));
  const fullCombined = `${preamble}${ranked.map((r) => r.body).join("")}`;
  if (fullCombined.length <= maxChars) return fullCombined;

  // Over budget: summarize oversized Tier-2 sections only until within budget or all oversized Tier-2 are trimmed.
  let remainingExcess = fullCombined.length - maxChars;
  const trimmed = ranked.map((r) => {
    if (remainingExcess > 0 && r.tier === 2 && r.body.length > lowSignalMaxChars) {
      const header = r.body.split("\n", 1)[0];
      const replacement = `${header}\n# [omitted low-signal generated/lockfile diff: ${r.body.length} chars]\n`;
      remainingExcess -= Math.max(0, r.body.length - replacement.length);
      return replacement;
    }
    return r.body;
  });
  return cap(`${preamble}${trimmed.join("")}`, maxChars);
}

function readFiles(repo, files) {
  return files.map((f) => `### ${f}\n\`\`\`\n${cap(readFileSync(resolve(repo, f), "utf8"), 60_000)}\n\`\`\``).join("\n\n");
}

export function build(lane, ticket, policy) {
  const fmt = BRIEF_FORMAT.replace("{MAX}", String(policy.maxFindings));
  const repo = ticket.repo;
  switch (lane) {
    case "machine-health": {
      const packet = safePacket(ticket.machineHealth);
      return {
        system: `You interpret a sanitized macOS machine-health observation. Distinguish measured same-executable ancestry from merely many busy processes. Summed RSS can double-count shared pages; free RAM is not memory pressure. Aged runtime candidates are not proven abandoned dev servers. State evidence, uncertainty and the smallest read-only next check. Never authorize or propose an executable kill command; any cleanup requires a fresh exact-target inventory and owner approval. You have no tools and no live process identity. Report locations as metric or issue names. ${fmt}`,
        user: JSON.stringify(packet),
        schema: BRIEF_SCHEMA,
        maxTokens: 2000,
      };
    }
    case "diff-audit": {
      // The run gate passes the diff it hashed, so the prompt is what was hashed.
      const d = ticket.diff ?? currentDiff(repo, ticket.base ?? "main");
      return {
        system: `You audit a code diff for correctness bugs, state and concurrency edge cases, and contract breaks. Assume a hidden bug exists and look for it. Do not comment on style. ${fmt}`,
        user: `Repository: ${repo}\nBranch diff against ${ticket.base ?? "main"}:\n\`\`\`diff\n${prioritizeDiff(d.committed)}\n\`\`\`\n\nUncommitted working tree diff:\n\`\`\`diff\n${prioritizeDiff(d.working)}\n\`\`\`\nUntracked files: ${d.untracked || "none"}${doNotRepeatBlock(ticket.doNotRepeat)}`,
        schema: BRIEF_SCHEMA,
        maxTokens: 20_000,
      };
    }
    case "pr-audit": {
      const diff = execFileSync("gh", ["pr", "diff", String(ticket.pr), "--repo", ticket.ghRepo], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      const meta = execFileSync("gh", ["pr", "view", String(ticket.pr), "--repo", ticket.ghRepo, "--json", "title,body,baseRefName"], { encoding: "utf8" });
      return {
        system: `You audit a pull request diff for correctness bugs, state and concurrency edge cases, and contract breaks. Assume a hidden bug exists. Do not comment on style. ${fmt}`,
        user: `PR ${ticket.ghRepo}#${ticket.pr}\n${meta}\n\n\`\`\`diff\n${prioritizeDiff(diff)}\n\`\`\``,
        schema: BRIEF_SCHEMA,
      };
    }
    case "ci-triage": {
      const log = execFileSync("gh", ["run", "view", String(ticket.runId), "--repo", ticket.ghRepo, "--log-failed"], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
      const meta = execFileSync("gh", ["run", "view", String(ticket.runId), "--repo", ticket.ghRepo, "--json", "name,headBranch,headSha,conclusion,displayTitle"], { encoding: "utf8" });
      return {
        system: `You triage a failed CI run. Name the single most likely cause, the evidence line that supports it, and the smallest next check. For a live-journeys run, name the failed journey step. ${fmt.replace("<file>:<line>", "<job or step>")}`,
        user: `Run ${ticket.ghRepo} #${ticket.runId}\n${meta}\n\nFailed log (tail):\n\`\`\`\n${cap(log.slice(-150_000))}\n\`\`\``,
        schema: BRIEF_SCHEMA,
      };
    }
    case "synthesis":
    case "deep-reasoning":
    case "arch-checkpoint":
    case "verify-loop": {
      const body = readFiles(repo, ticket.files ?? []);
      const roles = {
        synthesis: "You produce a structured synthesis: decisions, open questions, and next actions, each tied to its source line.",
        "deep-reasoning": "You reason deeply about state machines, ordering, retries, idempotency, and concurrency in the given code. Enumerate interleavings that break invariants.",
        "arch-checkpoint": "You are an architecture reviewer. Judge boundaries, ownership, failure modes, and what will be expensive to change later.",
        "verify-loop": "You verify the artifact against the stated acceptance criteria and report only deviations.",
      };
      if (lane === "verify-loop") {
        // Cache-first: the artifact is the stable prefix (system, 1h breakpoint);
        // only the question varies per run.
        return {
          system: `${roles[lane]} ${fmt}\n\nRepository: ${repo}\n\n${body}`,
          user: `Acceptance criteria / question: ${ticket.question ?? "(none)"}`,
          cache: true,
          schema: BRIEF_SCHEMA,
        };
      }
      return {
        system: `${roles[lane]} ${fmt}`,
        user: `Repository: ${repo}\nQuestion: ${ticket.question ?? "(none)"}\n\n${body}`,
        schema: BRIEF_SCHEMA,
      };
    }
    case "contract-verify": {
      const sections = (ticket.contracts ?? []).map(({ repo: r, files }) => `## ${r}\n${readFiles(r, files)}`).join("\n\n");
      return {
        system: `You verify that cross-repo contracts agree: event names, payload shapes, status enums, URL shapes, and version expectations across the supplied repositories. Report mismatches only. ${fmt}\n\n${sections}`,
        user: `Question: ${ticket.question ?? "Do these contracts agree?"}`,
        cache: true,
        schema: BRIEF_SCHEMA,
      };
    }
    case "ux-explore": {
      const images = (ticket.screenshots ?? []).map((p) => ({ mimeType: "image/png", base64: readFileSync(p).toString("base64") }));
      return {
        system: `You review storefront screenshots for UX problems a shopper would hit: broken layout, unclear actions, missing states, contrast, mobile breakage. ${fmt.replace("<file>:<line>", "<screen>:<element>")}`,
        user: `Preview URL: ${ticket.url}\nJourney: ${ticket.journey ?? "unspecified"}\n${images.length} screenshot(s) attached.`,
        images,
      };
    }
    case "vendor-doc-check": {
      return {
        system: `You check a claim about a vendor's API or product against current official documentation using search. Quote the doc URL that confirms or refutes it. ${fmt.replace("<file>:<line>", "<doc url>")}`,
        user: `Claim: ${ticket.claim}\nVendor: ${ticket.vendor ?? "unspecified"}`,
        grounded: true,
      };
    }
    case "research-brief": {
      const q = String(ticket.question ?? "").trim();
      if (!q) throw new Error("research-brief requires a non-empty question");
      const filesBlock = ticket.files?.length ? `\n\nRepository context (${repo}):\n\n${readFiles(repo, ticket.files)}` : "";
      return {
        system: `You research an engineering, product, or ecosystem question using current primary web sources and official documentation. Verify claims against authoritative sources, distinguish verified facts from inference, and cite concrete source URLs in every finding location. ${fmt.replace("<file>:<line>", "<source url>")}`,
        user: `Research question: ${q}${filesBlock}`,
        grounded: true,
        maxSearches: 5,
        maxTokens: 16_000,
      };
    }
    case "review-to-guard": {
      const agg = ticket.aggregate ?? [];
      const recurring = agg.filter((e) => e.count >= 2);
      const singles = agg.filter((e) => e.count < 2);
      const table = recurring.map((e) => `### ${e.category} (×${e.count})\nrepos: ${JSON.stringify(e.repos)} · guard votes: ${JSON.stringify(e.guardTypes)} · adjudication: ${JSON.stringify(e.adjudications)} · severity: ${JSON.stringify(e.severities)}\n${e.examples.map((x) => `- ${x.ref ?? ""} ${x.location ?? ""}: ${x.summary}`).join("\n")}`).join("\n\n");
      const tail = singles.map((e) => `${e.category} [${Object.keys(e.repos).join(",")}] ${e.examples[0]?.summary ?? ""}`).join("\n");
      return {
        system: `You turn recurring code-review findings into guards, in this order of preference: architecture boundary, then CI lint or test, then an agent skill rule, then a process rule. The category slugs were assigned per document, so first merge near-synonyms into one class (e.g. missing-owner-approval, missing-maintainer-approval, pending-maintainer-decision are one class) and count recurrence across the merged class, including singletons that belong to it. Then separate two kinds of class: (1) code and CI defects in the product repositories, which are the guards you propose; (2) review-rail process items (maintainer decisions pending, proof or evidence missing, review confidence, stale packets), which you summarize in at most three "process" rows aimed at the rail itself, never at product code. For each proposed guard decide whether a hard check can make the finding impossible or automatically caught, name the concrete check (test id, lint rule, CI job, boundary) and where it lives (repo and path), and set priority from recurrence × severity × accepted-adjudication share. One-offs, rejected false positives, and judgement calls go under unguarded with the reason. Do not propose adding reviewers. Keep the output bounded: at most 25 guards ordered by priority, at most 3 process rows, at most 15 unguarded entries, rationale of one or two sentences each; fold minor classes into the nearest guard rather than listing them.`,
        user: `Normalized findings aggregated by category across repositories.\n\n## Recurring classes (count ≥ 2)\n\n${cap(table, 120_000)}\n\n## Singletons (slug [repos] summary), for merging into classes above\n\n${cap(tail, 120_000)}`,
        schema: GUARDS_SCHEMA,
        maxTokens: 20_000,
      };
    }
    default:
      throw new Error(`no collector for lane ${lane}`);
  }
}
