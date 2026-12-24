// Briefs: one short markdown per run plus raw output and meta, under
// runs/<repo-slug>/<run-id>/. The unit of rating.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, writeFileSync, readdirSync, readFileSync, existsSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, sep } from "node:path";
import { RUNS_DIR, repoSlug } from "./config.mjs";

export const PR_SIG_PREFIX = "<!-- api-oracle sig ";

function normalizeSigPart(s) {
  return String(s ?? "")
    .toLowerCase()
    .replace(/^\s*(?:[-*+]\s+|>\s+)+/, "")
    .replace(/#\d+/g, "#")
    .replace(/\b\d{8}-\d{6}-[0-9a-f]{2,16}\b/g, "<run>")
    .replace(/\b\d{4}-\d{2}-\d{2}(?:[t ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?z?)?\b/g, "<ts>")
    .replace(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g, "<sha>")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.]+$/, "");
}

function extractFindingsLines(raw) {
  const lines = raw.split(/\r?\n/);
  const out = [];
  let inFindings = false;
  for (const line of lines) {
    if (!inFindings) {
      const m = line.match(/^\s*FINDINGS:[ \t]*(.*)$/i);
      if (m) {
        inFindings = true;
        const head = normalizeSigPart(m[1]);
        if (head) out.push(head);
      }
      continue;
    }
    if (/^\s*(?:SKIPPED:|<sub>|#{1,6}\s|<!--)/i.test(line)) break;
    const norm = normalizeSigPart(line);
    if (norm) out.push(norm);
  }
  return out;
}

export function normalizeVerdictSignature(text) {
  const raw = String(text ?? "");
  const verdictMatch = raw.match(/(?:^|\n)VERDICT:\s*(.+)/im) ?? raw.match(/(?:^|\n)-\s*verdict:\s*(.+)/im);
  const candidate = verdictMatch
    ? verdictMatch[1]
    : raw.split(/\r?\n/).map((l) => l.trim()).find((l) => l && !l.startsWith("<!--") && !l.startsWith("#") && !l.startsWith("**api-oracle") && !l.startsWith("- ") && !l.startsWith("<sub>")) ?? "";
  const verdictNorm = normalizeSigPart(candidate);
  const findings = extractFindingsLines(raw);
  const parts = [verdictNorm, ...findings].filter(Boolean);
  const normalized = parts.join(" | ");
  const sig = normalized ? createHash("sha256").update(normalized).digest("hex").slice(0, 12) : "";
  return { normalized, sig };
}

const GH_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;

export function parseGhRepoFromRemoteUrl(url) {
  const raw = String(url ?? "").trim();
  if (!raw) return null;
  const m = raw.match(/github\.com[:/]([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i);
  if (!m) return null;
  return GH_REPO_RE.test(m[1]) ? m[1] : null;
}

export function normalizeGhRepo(ghRepo) {
  const clean = String(ghRepo ?? "").trim().replace(/\.git$/i, "").replace(/\/+$/, "");
  return GH_REPO_RE.test(clean) ? clean.toLowerCase() : null;
}

export function canonicalGhRepo(repoPath, cache = new Map()) {
  if (!repoPath) return null;
  const key = String(repoPath);
  if (cache.has(key)) return cache.get(key);
  if (!existsSync(key)) {
    cache.set(key, null);
    return null;
  }
  let resolved = null;
  try {
    const out = execFileSync("git", ["config", "--get", "remote.origin.url"], {
      cwd: key,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 3_000,
    }).trim();
    resolved = parseGhRepoFromRemoteUrl(out);
  } catch {
    resolved = null;
  }
  cache.set(key, resolved);
  return resolved;
}

function repoSlugsFor(repoPath) {
  const slugs = new Set([repoSlug(repoPath)]);
  const stripped = String(repoPath).replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, "/$1");
  slugs.add(repoSlug(stripped));
  try {
    const real = realpathSync(repoPath);
    slugs.add(repoSlug(real));
    slugs.add(repoSlug(real.replace(/^\/private\/(var|tmp|etc)(?=\/|$)/, "/$1")));
  } catch {}
  return slugs;
}

function briefGhRepo(meta, repoCache) {
  if (meta?.ghRepo) {
    const direct = normalizeGhRepo(meta.ghRepo);
    if (direct) return direct;
  }
  if (typeof meta?.prComment === "string") {
    const m = meta.prComment.match(/github\.com\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\/(?:pull|issues)\//i);
    if (m) {
      const fromUrl = normalizeGhRepo(m[1]);
      if (fromUrl) return fromUrl;
    }
  }
  if (meta?.repo) {
    const fromRepo = canonicalGhRepo(meta.repo, repoCache);
    if (fromRepo) return normalizeGhRepo(fromRepo);
  }
  return null;
}

// Render a structured brief (JSON from a schema-constrained response) into
// the same markdown shape the prompts describe.
export function renderBrief(json) {
  if (Array.isArray(json.guards)) return renderGuards(json);
  const f = (json.findings ?? []).length
    ? json.findings.map((x) => `- [${x.severity}] ${x.location} — ${x.text}`).join("\n")
    : "- none";
  return `VERDICT: ${json.verdict}\n\nFINDINGS:\n${f}\n\nSKIPPED: ${json.skipped || "nothing"}\n`;
}

// review-to-guard synthesis → markdown ledger (Grill D shape: finding, guard, layer, where).
export function renderGuards(json) {
  const rows = (json.guards ?? []).map((g) => `| ${g.priority} | ${g.category} | ×${g.recurrence} | ${(g.repos ?? []).join(", ")} | ${g.layer} | ${g.guard} | ${g.where} |`).join("\n");
  const un = (json.unguarded ?? []).map((u) => `- ${u.category}: ${u.reason}`).join("\n") || "- none";
  const why = (json.guards ?? []).map((g) => `- **${g.category}**: ${g.rationale}`).join("\n");
  return `VERDICT: ${json.verdict}\n\n## Proposed guards\n\n| Priority | Finding class | Recurrence | Repos | Layer | Guard | Where |\n|---|---|---|---|---|---|---|\n${rows}\n\n## Rationale\n\n${why}\n\n## Unguarded\n\n${un}\n`;
}

const SAFE_TICKET_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,200}$/;

function isSymlink(path) {
  try { return lstatSync(path).isSymbolicLink(); }
  catch (e) { if (e.code === "ENOENT") return false; throw e; }
}

function refuseSymlink(path) {
  if (isSymlink(path)) throw new Error("brief: path must not be a symlink");
}

// A leaf may be absent or a regular file. Anything else (symlink, even a
// dangling one, directory, FIFO, device) is refused before any byte moves.
function refuseUnsafeLeaf(path) {
  let st;
  try { st = lstatSync(path); }
  catch (e) { if (e.code === "ENOENT") return; throw e; }
  if (st.isSymbolicLink()) throw new Error("brief: path must not be a symlink");
  if (!st.isFile()) throw new Error("brief: output path must be a regular file");
}

// Every brief output file is opened with O_NOFOLLOW, so a symlink planted at
// the leaf (before the call or in the window after the lstat check) fails the
// open instead of truncating whatever it points at.
function writeLeafNoFollow(path, data) {
  refuseUnsafeLeaf(path);
  let fd;
  try {
    fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | (constants.O_NOFOLLOW ?? 0), 0o666);
  } catch (e) {
    if (e.code === "ELOOP" || e.code === "EMLINK") throw new Error("brief: path must not be a symlink");
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error("brief: output path must be a regular file");
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

function staysInside(root, target) {
  const rel = relative(root, target);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function writeBrief({ ticket, decision, model, usage, costUsd, text, json, error, keySource, extra, runsDir = RUNS_DIR }) {
  if (typeof ticket?.id !== "string" || !SAFE_TICKET_ID.test(ticket.id)) throw new Error("brief: ticket id must be one safe path segment");
  if (json && !text) text = renderBrief(json);
  const ghRepo = ticket.ghRepo ?? (ticket.repo ? canonicalGhRepo(ticket.repo) : null);
  const slug = ticket.repo == null && ticket.ghRepo == null ? "global" : repoSlug(ticket.repo ?? ticket.ghRepo ?? "global");
  const dir = join(runsDir, slug, ticket.id);
  refuseSymlink(join(runsDir, slug));
  refuseSymlink(dir);
  mkdirSync(dir, { recursive: true });
  refuseSymlink(dir);
  if (!staysInside(realpathSync(runsDir), realpathSync(dir))) throw new Error("brief: path escapes runs dir");
  const verdictLine = (text ?? "").match(/VERDICT:\s*(.*)/)?.[1]?.trim() ?? (error ? `error: ${String(error).split("\n")[0].slice(0, 120)}` : "no verdict");
  const repoLabel = ticket.repo ? `${ticket.repo}${ghRepo ? ` (${ghRepo})` : ""}` : (ghRepo ?? "n/a");
  const header = [
    `# ${ticket.lane} · ${ticket.id}`,
    ``,
    `- repo: ${repoLabel}`,
    `- provider: ${decision.provider ?? "none"} (${model ?? "n/a"})${decision.reasons.length ? ` · ${decision.reasons.join("; ")}` : ""}`,
    `- cost: $${(costUsd ?? 0).toFixed(4)} · in ${usage?.input ?? 0} · cached ${usage?.cachedInput ?? 0} · out ${usage?.output ?? 0}${extra?.advisor ? ` · advisor ${extra.advisor} ×${extra.advisorCalls} (in ${extra.advisorUsage?.input ?? 0} · out ${extra.advisorUsage?.output ?? 0})` : ""}`,
    `- verdict: ${verdictLine}`,
    ``,
  ].join("\n");
  const body = error ? `ERROR\n\n\`\`\`\n${String(error).slice(0, 1500)}\n\`\`\`\n` : (text ?? "").trim() + "\n";
  // Check every leaf first so a refusal leaves the ticket dir unmodified.
  for (const name of ["brief.md", "raw.log", "result.json", "meta.json"]) refuseUnsafeLeaf(join(dir, name));
  writeLeafNoFollow(join(dir, "brief.md"), header + body);
  writeLeafNoFollow(join(dir, "raw.log"), text ?? String(error ?? ""));
  if (json) writeLeafNoFollow(join(dir, "result.json"), JSON.stringify(json, null, 2));
  const autoRead = Boolean(error || (ticket.lane === "diff-audit" && json && Array.isArray(json.findings) && json.findings.length === 0));
  writeLeafNoFollow(
    join(dir, "meta.json"),
    JSON.stringify(
      {
        id: ticket.id,
        lane: ticket.lane,
        repo: ticket.repo ?? null,
        ghRepo: ghRepo ?? null,
        ...(ticket.pr ? { pr: ticket.pr } : {}),
        ...(ticket.headSha ? { headSha: ticket.headSha } : {}),
        ...(ticket.contractGroup ? { contractGroup: ticket.contractGroup } : {}),
        provider: decision.provider,
        model,
        usage,
        costUsd,
        keySource,
        error: error ? String(error).slice(0, 500) : null,
        createdAt: new Date().toISOString(),
        read: autoRead,
        ...(autoRead ? { announced: true } : {}),
        rating: null,
        verdict: verdictLine,
        structured: Boolean(json),
        ...(extra ?? {}),
      },
      null,
      2,
    ),
  );
  return { dir, verdictLine };
}

// PR comment body for an ephemeral sandbox, where the runs folder dies with
// the session. Marker lets later tooling find and dedupe these.
export const PR_MARKER = "<!-- api-oracle brief";

export function formatPrComment(meta, briefMarkdown) {
  const body = (briefMarkdown ?? "").split("\n").filter((l) => !/^# /.test(l)).join("\n").trim();
  const cost = typeof meta.costUsd === "number" ? `$${meta.costUsd.toFixed(4)}` : "n/a";
  const sig = meta.lane === "ci-triage" ? normalizeVerdictSignature(briefMarkdown).sig : "";
  return [
    `${PR_MARKER} ${meta.id} -->`,
    ...(sig ? [`${PR_SIG_PREFIX}${sig} -->`] : []),
    `**api-oracle ${meta.lane}** · ${meta.provider ?? "skipped"} (${meta.model ?? "n/a"}) · ${cost} · \`${meta.id}\``,
    ``,
    body,
    ``,
    `<sub>Advisory brief from a delegated background run. It gates nothing. Rate it in a session with \`oracle rate ${meta.id} useful|noise\`.</sub>`,
  ].join("\n");
}

export function listBriefs({ repo, ghRepo, unreadOnly = false, exactWorktree = false, runsDir = RUNS_DIR } = {}) {
  if (!existsSync(runsDir)) return [];
  const repoCache = new Map();
  const targetSlugs = repo ? repoSlugsFor(repo) : new Set();
  const targetGh = exactWorktree ? null : normalizeGhRepo(ghRepo ?? (repo ? canonicalGhRepo(repo, repoCache) : null));
  const filterByTarget = Boolean(repo || ghRepo);
  const slugs = !filterByTarget || targetGh
    ? readdirSync(runsDir).filter((s) => !s.startsWith("."))
    : [...targetSlugs];
  const out = [];
  for (const s of slugs) {
    const d = join(runsDir, s);
    if (!existsSync(d) || isSymlink(d)) continue;
    const slugMatches = !filterByTarget || targetSlugs.has(s);
    for (const id of readdirSync(d).filter((x) => !x.startsWith("."))) {
      const briefDir = join(d, id);
      const m = join(briefDir, "meta.json");
      if (isSymlink(briefDir) || isSymlink(m) || !existsSync(m)) continue;
      let meta;
      try {
        meta = JSON.parse(readFileSync(m, "utf8"));
      } catch {
        continue;
      }
      if (unreadOnly && meta.read) continue;
      if (filterByTarget && !slugMatches && (!targetGh || briefGhRepo(meta, repoCache) !== targetGh)) continue;
      out.push({ ...meta, dir: join(d, id) });
    }
  }
  return out.sort((a, b) => String(a.createdAt ?? "").localeCompare(String(b.createdAt ?? "")));
}

export function updateMeta(id, patch, { runsDir = RUNS_DIR } = {}) {
  for (const b of listBriefs({ runsDir })) {
    if (b.id === id) {
      const m = join(b.dir, "meta.json");
      refuseSymlink(b.dir);
      refuseSymlink(m);
      const meta = JSON.parse(readFileSync(m, "utf8"));
      writeLeafNoFollow(m, JSON.stringify({ ...meta, ...patch }, null, 2));
      return { ...meta, ...patch, dir: b.dir };
    }
  }
  throw new Error(`no brief ${id}`);
}

export function markStaleBriefsRead({ maxAgeDays = 7, repo, ghRepo, runsDir = RUNS_DIR, ledgerEntries = null, now = new Date(), dryRun = false } = {}) {
  if (!Number.isFinite(maxAgeDays) || maxAgeDays < 0) throw new Error("--days must be a non-negative number");
  const postedIds = new Set(
    (ledgerEntries ?? [])
      .filter((e) => e?.id && typeof e.prComment === "string" && e.prComment.length > 0)
      .map((e) => e.id),
  );
  const unread = listBriefs({ repo, ghRepo, unreadOnly: true, runsDir });
  const marked = [];
  for (const b of unread) {
    const createdMs = Date.parse(b.createdAt ?? "");
    let reason = null;
    if (b.error || /^(error|skipped):/.test(String(b.verdict ?? ""))) reason = "error_or_skipped";
    else if (b.prComment || postedIds.has(b.id)) reason = "posted_to_pr";
    else if (b.repo && !existsSync(b.repo)) reason = "missing_worktree";
    else if (Number.isFinite(createdMs) && now.getTime() - createdMs >= maxAgeDays * 86_400_000) reason = "aged_out";
    if (!reason) continue;
    if (!dryRun) {
      const m = join(b.dir, "meta.json");
      refuseSymlink(b.dir);
      refuseSymlink(m);
      const meta = JSON.parse(readFileSync(m, "utf8"));
      writeLeafNoFollow(m, JSON.stringify({ ...meta, read: true, announced: true, staleReason: reason }, null, 2));
    }
    marked.push({ id: b.id, lane: b.lane, repo: b.repo ?? null, ghRepo: b.ghRepo ?? null, reason });
  }
  return { count: marked.length, dryRun, maxAgeDays, marked };
}
