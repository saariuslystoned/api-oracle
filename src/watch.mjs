// CI watcher: enqueue ci-triage for new failed runs that are admitted.
// Dedupes by run id. On the first pass of a machine it only seeds the seen
// set, so historical failures are never backfilled into paid triage.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { STATE_DIR, assertLiveConfig, ensureStateDirs, loadConfig } from "./config.mjs";
import { enqueue } from "./queue.mjs";
import { pairRunWithPr, runFactsFrom, prFactsFrom } from "./post-guard.mjs";

const SEEN = join(STATE_DIR, "ci-seen.json");
export const DEFAULT_RAIL_REPOS = ["example-org/infra-rail"];
const CLAWSWEEPER_NAME_RE = /\bclawsweeper\b/i;
const CLAWSWEEPER_PATH_RE = /(?:^|\/)clawsweeper(?:[-_][^/]*)?\.ya?ml$/i;

function gh(args) {
  return JSON.parse(execFileSync("gh", args, { encoding: "utf8", timeout: 30_000 }));
}

// Pure filter: failed runs on configured railRepos or on review-rail
// workflows stay excluded from per-run `ci-triage` after the
// grouped lane's retirement. Keep the existing seen-key reason prefix.
export function isRailHealthRun({ ghRepo, run, railRepos = DEFAULT_RAIL_REPOS } = {}) {
  const repoLower = String(ghRepo ?? "").toLowerCase();
  const railSet = new Set([...DEFAULT_RAIL_REPOS, ...(railRepos ?? [])].map((r) => String(r).toLowerCase()));
  if (repoLower && railSet.has(repoLower)) {
    return { railHealth: true, why: `rail repository ${ghRepo} excluded from ci-triage` };
  }
  const wfPath = String(run?.workflowPath ?? run?.path ?? "");
  if (wfPath && CLAWSWEEPER_PATH_RE.test(wfPath)) {
    return { railHealth: true, why: `ClawSweeper workflow (${wfPath}) excluded from ci-triage` };
  }
  const wfName = String(run?.workflowName ?? run?.name ?? "");
  if (wfName && CLAWSWEEPER_NAME_RE.test(wfName)) {
    return { railHealth: true, why: `ClawSweeper workflow (${wfName}) excluded from ci-triage` };
  }
  return { railHealth: false, why: null };
}

// Pure admission rule. Tested.
export function admit({ run, pr, defaultBranch, trustedAuthors, admitLabel }) {
  if (!pr) {
    if (run.fork) return { admitted: false, why: "fork run with no PR of its own" };
    return run.headBranch === defaultBranch ? { admitted: true, why: "default branch" } : { admitted: false, why: "no open PR for branch" };
  }
  if (trustedAuthors.includes(pr.author)) return { admitted: true, why: `trusted author ${pr.author}`, pr: pr.number };
  if ((pr.labels ?? []).includes(admitLabel)) return { admitted: true, why: `label ${admitLabel}`, pr: pr.number };
  return { admitted: false, why: `unadmitted author ${pr.author}`, pr: pr.number };
}

// A failed run is paired with a PR by identity (the PR's head repository and
// head commit are the run's own; see pairRunWithPr), never by branch name
// alone, so a fork run cannot borrow a same-named PR in the target repo. Fork
// PRs by trusted authors or carrying the admit label stay eligible.
function runFacts(ghRepo, runId, client = gh) {
  try {
    const raw = client(["api", `repos/${ghRepo}/actions/runs/${runId}`]);
    const facts = runFactsFrom(raw);
    return facts ? { ...facts, workflowName: raw?.name ?? null, workflowPath: raw?.path ?? null } : null;
  } catch { return null; }
}
// Candidates come filtered by head branch on GitHub's side (`--head` matches
// the branch name on PRs from the repository and from forks alike), so the
// result limit bounds PRs sharing one branch name, not the repository's open
// PRs. A failed lookup yields null and the run is retried next pass, never
// marked seen. `client` is injectable for tests.
export function openPrs(ghRepo, branch, client = gh) {
  try {
    return client(["pr", "list", "--repo", ghRepo, "--head", branch, "--state", "open", "--json", "number,state,author,labels,headRefOid,headRefName,headRepository,headRepositoryOwner", "--limit", "100"])
      .filter((p) => !p.headRefName || p.headRefName === branch)
      .map((p) => prFactsFrom(p, ghRepo));
  } catch { return null; }
}

function defaultBranch(ghRepo, cache, client = gh) {
  if (cache[ghRepo]) return cache[ghRepo];
  try { cache[ghRepo] = client(["repo", "view", ghRepo, "--json", "defaultBranchRef"]).defaultBranchRef?.name ?? "main"; } catch { cache[ghRepo] = "main"; }
  return cache[ghRepo];
}

export function watchOnce({ cfg = loadConfig(), client = gh, seenFile = SEEN, enqueueFn = enqueue, now = Date.now(), force = false } = {}) {
  if (!force && cfg?.watch?.enabled === false) return [];
  if (client === gh) assertLiveConfig(cfg, { kind: "remote-exec" });
  if (seenFile === SEEN) ensureStateDirs();
  const firstPass = !existsSync(seenFile);
  const seen = firstPass ? {} : JSON.parse(readFileSync(seenFile, "utf8"));
  const railRepos = cfg.watch?.railRepos ?? cfg.gardener?.railRepos ?? DEFAULT_RAIL_REPOS;
  const repos = [cfg.watch.liveJourneysRepo, ...cfg.watch.prRepos].filter(Boolean);
  const branches = {};
  const out = [];
  for (const ghRepo of repos) {
    const repoCheck = isRailHealthRun({ ghRepo, railRepos });
    if (repoCheck.railHealth) {
      out.push({ ghRepo, skipped: `rail-health: ${repoCheck.why}` });
      continue;
    }
    let runs = [];
    try {
      runs = client(["run", "list", "--repo", ghRepo, "--status", "failure", "--limit", "5", "--json", "databaseId,name,headBranch,createdAt,displayTitle"]);
    } catch (e) {
      out.push({ ghRepo, error: String(e.message).split("\n")[0] });
      continue;
    }
    for (const r of runs) {
      const key = `${ghRepo}#${r.databaseId}`;
      if (seen[key]) continue;
      if (firstPass || now - new Date(r.createdAt).getTime() > 2 * 86_400_000) { seen[key] = firstPass ? "seeded" : "old"; continue; }
      const preCheck = isRailHealthRun({ ghRepo, run: r, railRepos });
      if (preCheck.railHealth) {
        seen[key] = `rail-health: ${preCheck.why}`;
        out.push({ ghRepo, runId: r.databaseId, skipped: seen[key] });
        continue;
      }
      const facts = runFacts(ghRepo, r.databaseId, client);
      if (!facts) { out.push({ ghRepo, runId: r.databaseId, skipped: "run facts unavailable; retried next pass" }); continue; }
      const postCheck = isRailHealthRun({ ghRepo, run: { ...r, ...facts }, railRepos });
      if (postCheck.railHealth) {
        seen[key] = `rail-health: ${postCheck.why}`;
        out.push({ ghRepo, runId: r.databaseId, skipped: seen[key] });
        continue;
      }
      const candidates = openPrs(ghRepo, r.headBranch, client);
      if (!candidates) { out.push({ ghRepo, runId: r.databaseId, skipped: "PR lookup unavailable; retried next pass" }); continue; }
      const paired = pairRunWithPr({ run: facts, candidates });
      if (paired.stale) { seen[key] = `stale: PR #${paired.stale.number} moved to ${String(paired.stale.headSha).slice(0, 7)}`; out.push({ ghRepo, runId: r.databaseId, skipped: seen[key] }); continue; }
      const pr = paired.pr ?? null;
      const a = admit({ run: { ...r, fork: facts.fork === true }, pr, defaultBranch: defaultBranch(ghRepo, branches, client), trustedAuthors: cfg.watch.trustedAuthors ?? [], admitLabel: cfg.watch.admitLabel });
      if (!a.admitted) { seen[key] = `unadmitted: ${a.why}`; out.push({ ghRepo, runId: r.databaseId, skipped: a.why }); continue; }
      const t = enqueueFn({ lane: "ci-triage", ghRepo, runId: r.databaseId, title: r.displayTitle, branch: r.headBranch, headSha: facts.headSha, pr: a.pr ?? null, prAuthor: pr?.author ?? null, admitted: a.why });
      seen[key] = t.id;
      out.push({ ghRepo, runId: r.databaseId, enqueued: t.id, admitted: a.why });
    }
  }
  writeFileSync(seenFile, JSON.stringify(seen, null, 2));
  if (firstPass) out.push({ seeded: Object.keys(seen).length });
  return out;
}
