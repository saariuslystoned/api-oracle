// diff-audit worktree dedupe. A diff-audit whose net diff hashes the same as
// the last real audit of the same worktree, branch and base — or whose line
// delta since that last audit is below `diffAuditMinLines` — is skipped before
// routing so no provider is called; otherwise the findings already reported for
// that worktree go into the prompt as a do-not-repeat list. Offline: reads
// briefs and git only, never calls a provider.
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Most recent prior findings carried into one prompt.
export const DO_NOT_REPEAT_MAX = 30;
export const DIFF_TOKENS_MAX = 10_000;
export const DIFF_TOKENS_FILE = "diff-tokens.json";

function netOf(d) {
  if (typeof d?.net === "string") return d.net;
  const c = d?.committed ?? "";
  const w = d?.working ?? "";
  return `${c}${c && w ? "\n" : ""}${w}`;
}

export function diffHash(d, base = "main") {
  return createHash("sha256").update(JSON.stringify([base, netOf(d), d?.untracked ?? ""])).digest("hex");
}

// Order-preserving sequence of 12-hex-char SHA-256 tokens for every +/- hunk
// line in the net diff (keyed by file + +/-line + multiplicity, anchored by the
// base-file line number where each contiguous +/- block sits, and sorted by file
// path so file-traversal order stays deterministic) plus untracked paths, so
// incremental line delta since the last audit is O(N + D^2) Myers edit distance,
// commit-invariant, and catches both same-file line rearrangements and added-block
// moves across unchanged base code.
export function diffLineTokens(d) {
  const byFile = new Map();
  let total = 0;
  let file = "";
  let oldLine = 0;
  let blockOldLine = null;
  for (const line of netOf(d).split("\n")) {
    const header = line.match(/^diff --git a\/.*? b\/(.*)$/);
    if (header) { file = header[1]; oldLine = 0; blockOldLine = null; continue; }
    if (line.startsWith("+++ ") || line.startsWith("--- ")) continue;
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+\d+(?:,\d+)? @@/);
    if (hunk) { oldLine = Number(hunk[1]); blockOldLine = null; continue; }
    if (line.startsWith(" ")) { oldLine += 1; blockOldLine = null; continue; }
    if (line.startsWith("+") || line.startsWith("-")) {
      total += 1;
      if (total > DIFF_TOKENS_MAX) return { tokens: null, truncated: true };
      if (blockOldLine === null) blockOldLine = oldLine;
      if (line.startsWith("-")) oldLine += 1;
      let entry = byFile.get(file);
      if (!entry) {
        entry = { counts: new Map(), list: [] };
        byFile.set(file, entry);
      }
      const h = createHash("sha256").update(`${file}\u0000@${blockOldLine}\u0000${line}`).digest("hex").slice(0, 12);
      const n = entry.counts.get(h) ?? 0;
      entry.counts.set(h, n + 1);
      entry.list.push(n === 0 ? h : `${h}#${n}`);
    }
  }
  const tokens = [];
  for (const f of [...byFile.keys()].sort()) {
    tokens.push(...byFile.get(f).list);
  }
  const untracked = String(d?.untracked ?? "").split("\n").map((s) => s.trim()).filter(Boolean).sort();
  for (const u of untracked) {
    total += 1;
    if (total > DIFF_TOKENS_MAX) return { tokens: null, truncated: true };
    const h = createHash("sha256").update(`untracked\u0000${u}`).digest("hex").slice(0, 12);
    tokens.push(`u:${h}`);
  }
  return { tokens, truncated: false };
}

// Order-aware Myers edit distance (insertions + deletions, bounded at maxDelta)
// between two token sequences. Rearranging K lines changes their relative order
// and yields edit distance 2*K rather than 0.
export function tokenDeltaLines(prevTokens, currTokens, maxDelta = 500) {
  if (!Array.isArray(prevTokens) || !Array.isArray(currTokens)) return null;
  let start = 0;
  let endPrev = prevTokens.length;
  let endCurr = currTokens.length;
  while (start < endPrev && start < endCurr && prevTokens[start] === currTokens[start]) start += 1;
  while (endPrev > start && endCurr > start && prevTokens[endPrev - 1] === currTokens[endCurr - 1]) {
    endPrev -= 1;
    endCurr -= 1;
  }
  const n = endPrev - start;
  const m = endCurr - start;
  if (n === 0) return m;
  if (m === 0) return n;
  if (Math.abs(n - m) > maxDelta) return Math.abs(n - m);
  const maxD = Math.min(n + m, maxDelta);
  const offset = maxD + 1;
  const v = new Int32Array(2 * offset + 2).fill(-1);
  v[offset + 1] = 0;
  for (let d = 0; d <= maxD; d += 1) {
    for (let k = -d; k <= d; k += 2) {
      const idx = offset + k;
      let x = (k === -d || (k !== d && v[idx - 1] < v[idx + 1])) ? v[idx + 1] : v[idx - 1] + 1;
      let y = x - k;
      while (x < n && y < m && prevTokens[start + x] === currTokens[start + y]) {
        x += 1;
        y += 1;
      }
      v[idx] = x;
      if (x >= n && y >= m) return d;
    }
  }
  return maxD + 1;
}

export function readDiffTokens(brief) {
  if (Array.isArray(brief?.diffTokens)) return brief.diffTokens;
  if (!brief?.dir) return null;
  const p = join(brief.dir, DIFF_TOKENS_FILE);
  if (!existsSync(p)) return null;
  try {
    const parsed = JSON.parse(readFileSync(p, "utf8"));
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function writeDiffTokens(dir, tokens) {
  if (!dir || !Array.isArray(tokens)) return;
  writeFileSync(join(dir, DIFF_TOKENS_FILE), JSON.stringify(tokens));
}

// Briefs of diff-audits that really ran (a provider answered, no error) on
// this worktree's branch and base, oldest first. Briefs from before the
// dedupe carry no diffHash and never match.
export function priorAudits(briefs, { branch, base }) {
  return briefs
    .filter((b) => b.lane === "diff-audit" && b.diffHash && b.provider && !b.error && b.diffBranch === branch && b.diffBase === base)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// Findings of one brief: result.json when the run was structured, else the
// FINDINGS lines of brief.md.
export function briefFindings(dir) {
  const json = join(dir, "result.json");
  if (existsSync(json)) {
    try { return JSON.parse(readFileSync(json, "utf8")).findings ?? []; } catch { return []; }
  }
  const md = join(dir, "brief.md");
  if (!existsSync(md)) return [];
  return readFileSync(md, "utf8").split("\n").map((l) => l.match(/^- \[(high|medium|low)\] (.+?) — (.+)$/)).filter(Boolean).map(([, severity, location, text]) => ({ severity, location, text }));
}

// Decide one diff-audit ticket. `skip` names the audit it duplicates or falls
// below `minDeltaLines` against; else `doNotRepeat` is every finding reported
// on this worktree so far, newest kept, one entry per location and text.
export function diffAuditGate({ diff, branch, base = "main", briefs, minDeltaLines = 0, findings = briefFindings }) {
  const hash = diffHash(diff, base);
  const { tokens } = diffLineTokens(diff);
  const prior = priorAudits(briefs, { branch, base });
  const last = prior.at(-1) ?? null;
  const meta = { diffHash: hash, diffBranch: branch, diffBase: base };
  if (last && last.diffHash === hash) {
    return { skip: true, reason: "unchanged", deltaLines: 0, why: `diff unchanged since diff-audit ${last.id}`, last, tokens, meta };
  }
  if (last && minDeltaLines > 0) {
    const delta = tokenDeltaLines(readDiffTokens(last), tokens);
    if (delta !== null && delta < minDeltaLines) {
      return {
        skip: true,
        reason: "below-min-delta",
        deltaLines: delta,
        why: `diff delta ${delta} lines < ${minDeltaLines} since diff-audit ${last.id}`,
        last,
        tokens,
        meta,
      };
    }
  }
  const seen = new Set();
  const doNotRepeat = [];
  for (const b of [...prior].reverse()) {
    for (const f of findings(b.dir)) {
      const cleanText = String(f.text ?? "").replace(/\s+/g, " ").trim();
      const k = `${f.location}\u0000${cleanText}`;
      if (seen.has(k)) continue;
      seen.add(k);
      doNotRepeat.push({ severity: f.severity, location: f.location, text: cleanText });
    }
  }
  return { skip: false, last, doNotRepeat: doNotRepeat.slice(0, DO_NOT_REPEAT_MAX), tokens, meta };
}

export function doNotRepeatBlock(findings) {
  if (!findings?.length) return "";
  return `\n\nAlready reported on this worktree by earlier audits. Do not repeat these; report only new findings, or one of these only if the diff changed it (say what changed):\n${findings.map((f) => `- [${f.severity}] ${String(f.location ?? "").trim()} — ${String(f.text ?? "").replace(/\s+/g, " ").trim()}`).join("\n")}`;
}

export function skippedBriefText(gate) {
  const detail = gate.reason === "below-min-delta"
    ? `it changed by ${gate.deltaLines} lines since diff-audit ${gate.last.id}, below diffAuditMinLines`
    : `it hashes the same as diff-audit ${gate.last.id} (${gate.meta.diffHash.slice(0, 12)})`;
  return `VERDICT: skipped: ${gate.why}\n\nFINDINGS:\n- none\n\nSKIPPED: the whole diff; ${detail}, whose brief holds the findings\n`;
}
