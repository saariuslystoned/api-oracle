// review-to-guard, stage 1: collect every review finding we have on record.
// Sources: ClawSweeper verdict comments on PRs (parsed line by line), x-api
// proof packets with adjudications (prose, left for model extraction), and
// oracle briefs rated useful. Output: state/guards/sources.jsonl, one
// document per source, cached per PR so re-runs only fetch what changed.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR, ensureStateDirs } from "../config.mjs";
import { listBriefs } from "../brief.mjs";

const DEFAULT_DEEPSEC_FINDINGS_FILE = join(STATE_DIR, "gardener", "deepsec-findings.json");

export const GUARDS_DIR = join(STATE_DIR, "guards");
// Review bot identities; operators override via `guards.clawsweeperBots` in config overlay.
export const CLAWSWEEPER_BOTS = new Set(["review-bot[bot]"]);
export const SOURCES_FILE = join(GUARDS_DIR, "sources.jsonl");
const CACHE_DIR = join(GUARDS_DIR, "cache");

function gh(args, { timeout = 60_000 } = {}) {
  return execFileSync("gh", args, { encoding: "utf8", timeout, maxBuffer: 64 * 1024 * 1024 });
}

// ---- ClawSweeper verdict parsing (pure, tested) ----
export function parseClawsweeper(body) {
  const head = body.match(/Reviewed head:\*\*\s*`([0-9a-f]{7,40})`/)?.[1] ?? null;
  const readiness = /Ready for maintainer review/.test(body) ? "ready" : /Blocked before merge/.test(body) ? "blocked" : "unknown";
  const rating = body.match(/Overall readiness\*\*\s*\|\s*[^|]*?\*\*\((\d)\/6\)\*\*/)?.[1] ?? null;
  const section = (name) => {
    const m = body.match(new RegExp(`^## ${name}\\s*\\n([\\s\\S]*?)(?=^## |^<details>|\\n\\n<!--|$(?![\\s\\S]))`, "m"));
    return m ? m[1] : "";
  };
  const findings = [];
  for (const line of section("Findings").split("\n")) {
    const m = line.match(/^- \[(P\d|high|medium|low)\]\s*(?:\[P\d\]\s*)?(.*?)\s+—\s+`?([^`\n]+?)`?\s*$/);
    if (m) findings.push({ severity: m[1], text: m[2].trim(), location: m[3].trim() });
    else {
      const m2 = line.match(/^- \[(P\d|high|medium|low)\]\s*(?:\[P\d\]\s*)?(.*)$/);
      if (m2) findings.push({ severity: m2[1], text: m2[2].trim(), location: null });
    }
  }
  const beforeMerge = [];
  for (const line of section("Before merge").split("\n")) {
    const m = line.match(/^- \[[ x]\]\s*\*\*(.+?)\*\*\s*-\s*(.*)$/);
    if (m) beforeMerge.push({ title: m[1].replace(/\\/g, ""), text: m[2].trim() });
  }
  return { head, readiness, rating: rating ? Number(rating) : null, findings, beforeMerge };
}

function cachePath(repo, n) {
  return join(CACHE_DIR, repo.replace("/", "__"), `${n}.json`);
}

export function collectClawsweeper(repos, { log = () => {}, bots = CLAWSWEEPER_BOTS } = {}) {
  ensureStateDirs();
  mkdirSync(CACHE_DIR, { recursive: true });
  const botSet = bots instanceof Set ? bots : new Set(Array.isArray(bots) ? bots : CLAWSWEEPER_BOTS);
  const docs = [];
  for (const repo of repos) {
    let prs = [];
    try {
      prs = JSON.parse(gh(["pr", "list", "--repo", repo, "--state", "all", "--limit", "1000", "--json", "number,title,author,state,mergedAt,updatedAt"]));
    } catch (e) {
      log(`${repo}: pr list failed: ${String(e.message).split("\n")[0]}`);
      continue;
    }
    let fetched = 0, cached = 0, withFindings = 0;
    for (const pr of prs) {
      const cp = cachePath(repo, pr.number);
      let rec = existsSync(cp) ? JSON.parse(readFileSync(cp, "utf8")) : null;
      if (!rec || rec.prUpdatedAt !== pr.updatedAt) {
        let pages = [];
        try {
          // --slurp wraps every page in one array, so multi-page comment threads parse cleanly.
          pages = JSON.parse(gh(["api", `repos/${repo}/issues/${pr.number}/comments?per_page=100`, "--paginate", "--slurp"]) || "[]");
        } catch (e) {
          log(`${repo}#${pr.number}: comments failed: ${String(e.message).split("\n")[0]}`);
          continue;
        }
        const flat = [].concat(...pages).filter((c) => botSet.has(c?.user?.login));
        const verdicts = flat.filter((c) => /Reviewed head/.test(c.body ?? ""));
        const last = verdicts.length ? verdicts[verdicts.length - 1] : null;
        rec = { repo, pr: pr.number, title: pr.title, author: pr.author?.login ?? null, state: pr.state, mergedAt: pr.mergedAt, prUpdatedAt: pr.updatedAt, verdict: last ? { updatedAt: last.updated_at, ...parseClawsweeper(last.body) } : null };
        mkdirSync(join(CACHE_DIR, repo.replace("/", "__")), { recursive: true });
        writeFileSync(cp, JSON.stringify(rec, null, 2));
        fetched++;
      } else cached++;
      if (rec.verdict && (rec.verdict.findings.length || rec.verdict.beforeMerge.length)) {
        withFindings++;
        docs.push({
          id: `cs:${repo}#${pr.number}`,
          kind: "clawsweeper",
          repo,
          ref: `https://github.com/${repo}/pull/${pr.number}`,
          title: rec.title,
          author: rec.author,
          merged: Boolean(rec.mergedAt),
          readiness: rec.verdict.readiness,
          rating: rec.verdict.rating,
          findings: rec.verdict.findings,
          text: [
            ...rec.verdict.findings.map((f) => `- [${f.severity}] ${f.text}${f.location ? ` — ${f.location}` : ""}`),
            ...rec.verdict.beforeMerge.map((b) => `- (before merge) ${b.title}: ${b.text}`),
          ].join("\n"),
        });
      }
    }
    log(`${repo}: ${prs.length} PRs, ${fetched} fetched, ${cached} cached, ${withFindings} with findings`);
  }
  return docs;
}

// ---- x-api proof packets: capture adjudication passages for model extraction ----
const ADJ = /required_fix|reject_false_positive|\bdefer(red)?\b|human_gate|Accepted .*finding|adjudicat/i;

export function collectProofPackets(xapiRoot, { log = () => {}, defaultRepo = "example-org/workspace" } = {}) {
  if (!xapiRoot) return [];
  const dir = join(xapiRoot, "proof");
  if (!existsSync(dir)) return [];
  const docs = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name, "PROOF.md");
    if (!existsSync(p)) continue;
    const lines = readFileSync(p, "utf8").split("\n");
    const hits = lines.map((l, i) => (ADJ.test(l) ? i : -1)).filter((i) => i >= 0);
    if (!hits.length) continue;
    const keep = new Set();
    for (const i of hits) for (let k = Math.max(0, i - 6); k <= Math.min(lines.length - 1, i + 6); k++) keep.add(k);
    const passage = [...keep].sort((a, b) => a - b).map((i) => lines[i]).join("\n");
    const repo = readFileSync(p, "utf8").match(/\b[a-z0-9][a-z0-9-]+\/[a-z0-9][a-z0-9-]+/i)?.[0] ?? defaultRepo;
    docs.push({ id: `proof:${name}`, kind: "proof", repo, ref: `proof/${name}/PROOF.md`, title: name, text: passage.slice(0, 20_000) });
  }
  log(`proof packets: ${docs.length} with adjudications`);
  return docs;
}

// ---- oracle briefs rated useful ----
export function collectBriefs({ log = () => {} } = {}) {
  const docs = [];
  for (const b of listBriefs()) {
    if (b.rating !== "useful") continue;
    const text = readFileSync(join(b.dir, "brief.md"), "utf8");
    docs.push({ id: `brief:${b.id}`, kind: "brief", repo: b.repo ?? "unknown", ref: `${b.dir}/brief.md`, title: `${b.lane} ${b.id}`, text: text.slice(0, 20_000) });
  }
  log(`briefs rated useful: ${docs.length}`);
  return docs;
}

// ---- Gardener DeepSec findings (non-ClawSweeper cross-file/repo sweeps) ----
export function collectDeepsecFindings({ findingsFile = DEFAULT_DEEPSEC_FINDINGS_FILE, log = () => {} } = {}) {
  if (!existsSync(findingsFile)) return [];
  let store;
  try { store = JSON.parse(readFileSync(findingsFile, "utf8")); } catch { return []; }
  const docs = [];
  for (const f of Array.isArray(store?.findings) ? store.findings : []) {
    if (!f?.id || !f?.repo) continue;
    docs.push({
      id: f.id,
      kind: "deepsec",
      repo: f.repo,
      ref: f.location ?? f.filePath ?? "unknown",
      title: f.title ?? f.vulnSlug ?? "deepsec finding",
      text: [
        `[${f.severity ?? "MEDIUM"}] (${f.confidence ?? "medium"}) ${f.vulnSlug ?? "invariant"} at ${f.location ?? f.filePath ?? "unknown"}`,
        f.summary ?? "",
        f.recommendation ? `Recommendation: ${f.recommendation}` : "",
      ].filter(Boolean).join("\n").slice(0, 20_000),
    });
  }
  log(`deepsec findings: ${docs.length}`);
  return docs;
}

export function writeSources(docs) {
  mkdirSync(GUARDS_DIR, { recursive: true });
  writeFileSync(SOURCES_FILE, docs.map((d) => JSON.stringify(d)).join("\n") + (docs.length ? "\n" : ""));
  return SOURCES_FILE;
}

export function readSources() {
  if (!existsSync(SOURCES_FILE)) return [];
  return readFileSync(SOURCES_FILE, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
}
