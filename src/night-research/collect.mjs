// Nightly deep-research stage 1: gather a strictly secret-scrubbed digest of
// the day's work (Flint tagged threads, briefs, ledger failures, CI failures,
// and recent git commit subjects across active repos). Pure reducers over
// injectable inputs; never calls a provider or reads raw transcripts/secrets.
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { ROOT, STATE_DIR, loadConfig } from "../config.mjs";
import { canonicalGhRepo, listBriefs } from "../brief.mjs";
import { readLedger } from "../ledger.mjs";
import { dayWindow, nightWindow, within, readDayBriefs, ledgerDigest, readCiSeen, watchDigest } from "../lessons/collect.mjs";
import { parseProposals, PROPOSALS_FILE } from "../lessons/proposals.mjs";
import { readTaggedThreads } from "../threads/tag.mjs";
import { redactThreadText } from "../threads/redact.mjs";

export const NIGHT_RESEARCH_DIR = join(STATE_DIR, "night-research");

function archiveDbCandidates({ cfg = null, archiveDbPath = null } = {}) {
  if (archiveDbPath === false) return { paths: [], forced: true };
  if (typeof archiveDbPath === "string" && archiveDbPath.trim()) {
    return { paths: [resolve(archiveDbPath)], forced: true };
  }
  const configured = process.env.ORACLE_CONVERSATION_ARCHIVE_DB || cfg?.nightResearch?.archiveDbPath;
  if (typeof configured === "string" && configured.trim()) {
    return { paths: [resolve(configured)], forced: true };
  }
  return {
    forced: false,
    paths: [...new Set([
      join(homedir(), "Developer/conversation-archive-replica/archive.sqlite"),
      join(homedir(), "Developer/conversation-archive/archive.sqlite"),
    ].map((p) => resolve(p)))],
  };
}

function archiveBoilerplate(text) {
  const value = String(text ?? "").trim();
  return value === "Tool loaded."
    || value.startsWith("<task-notification>")
    || value.startsWith("<SYSTEM_MESSAGE>")
    || value.startsWith("<CONTEXT_SUMMARY>")
    || value.startsWith("<command-message>")
    || value.startsWith("<local-command-stdout>")
    || value.startsWith("[Image: original ");
}

export function defaultArchiveSqlite(dbPath, sql) {
  const args = ["-readonly", "-json", "-cmd", ".timeout 3000", "-cmd", "PRAGMA query_only=ON;", dbPath, sql];
  try {
    const out = execFileSync("sqlite3", args, {
      encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? JSON.parse(out) : [];
  } catch {
    if (!dbPath.includes("conversation-archive-replica")) throw new Error("read-only archive query failed");
    const uri = `file:${encodeURI(dbPath).replace(/#/g, "%23").replace(/\?/g, "%3F")}?immutable=1`;
    const out = execFileSync("sqlite3", ["-json", "-cmd", ".timeout 3000", "-cmd", "PRAGMA query_only=ON;", uri, sql], {
      encoding: "utf8", timeout: 10_000, maxBuffer: 16 * 1024 * 1024,
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return out ? JSON.parse(out) : [];
  }
}

export function readArchiveConversations(window, {
  cfg = null,
  archiveDbPath = null,
  includeArchiveConversations = false,
  maxArchiveSessions = 15,
  runSqlite = defaultArchiveSqlite,
  now = new Date(),
} = {}) {
  const empty = { conversations: [], status: { enabled: false, dbPath: null, sessions: 0, includedSessions: 0, messages: 0, staleHours: null } };
  if (archiveDbPath === false) return empty;
  const optedIn = includeArchiveConversations === true
    || cfg?.nightResearch?.includeArchiveConversations === true
    || process.env.ORACLE_NIGHT_RESEARCH_ARCHIVE === "1";
  if (!optedIn) return empty;
  const enabledEmpty = { conversations: [], status: { ...empty.status, enabled: true } };
  if (!window?.start || !window?.end) return empty;
  const start = new Date(window.start).toISOString();
  const end = new Date(window.end).toISOString();
  const limit = Number.isInteger(maxArchiveSessions) && maxArchiveSessions > 0 ? Math.min(maxArchiveSessions, 100) : 15;
  const candidates = archiveDbCandidates({ cfg, archiveDbPath });
  let fallback = null;
  const windowEndMs = new Date(window.end).getTime();
  const isBetterFallback = (candidate, current) => {
    if (!current) return true;
    const candidateFreshness = candidate.freshnessAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    const currentFreshness = current.freshnessAt?.getTime() ?? Number.NEGATIVE_INFINITY;
    if (candidateFreshness !== currentFreshness) return candidateFreshness > currentFreshness;
    if (candidate.result.conversations.length !== current.result.conversations.length) {
      return candidate.result.conversations.length > current.result.conversations.length;
    }
    return candidate.index < current.index;
  };
  for (const [index, dbPath] of candidates.paths.entries()) {
    if (!existsSync(dbPath)) continue;
    try {
      const effectiveExpr = "strftime('%Y-%m-%dT%H:%M:%fZ', COALESCE(CASE WHEN json_valid(metadata) THEN NULLIF(json_extract(metadata, '$.timestamp'), '') END, observed_at))";
      const rows = runSqlite(dbPath, `
        SELECT source, session, role, substr(text, 1, 1500) AS text,
          ${effectiveExpr} AS effective_at
        FROM messages
        WHERE ${effectiveExpr} >= '${start}'
          AND ${effectiveExpr} < '${end}'
          AND role IN ('user', 'assistant')
        ORDER BY effective_at DESC, CASE WHEN role = 'user' THEN 0 ELSE 1 END
        LIMIT 4000
      `);
      let freshnessRows = [];
      try {
        freshnessRows = runSqlite(dbPath, "SELECT MAX(observed_at) AS max_observed_at FROM messages");
      } catch { /* use bounded rows or database mtime below */ }
      const groups = new Map();
      let latestAt = null;
      for (const row of Array.isArray(rows) ? rows : []) {
        const source = redactThreadText(row?.source ?? "unknown", { maxChars: 60 }) || "unknown";
        const session = redactThreadText(row?.session ?? "unknown", { maxChars: 120 }) || "unknown";
        const role = row?.role === "user" ? "user" : "assistant";
        const text = redactThreadText(row?.text ?? "", { maxChars: 600 }).trim();
        if (!text) continue;
        const key = `${source}\0${session}`;
        const group = groups.get(key) ?? { source, session, userTexts: [], assistantTexts: [], messages: 0, lastAt: null };
        group.messages += 1;
        if (!archiveBoilerplate(text)) (role === "user" ? group.userTexts : group.assistantTexts).push(text);
        if (row?.effective_at && (!group.lastAt || String(row.effective_at) > String(group.lastAt))) {
          group.lastAt = row.effective_at;
        }
        if (group.lastAt && (!latestAt || String(group.lastAt) > String(latestAt))) latestAt = group.lastAt;
        groups.set(key, group);
      }
      const conversations = [...groups.values()]
        .sort((a, b) => String(b.lastAt ?? "").localeCompare(String(a.lastAt ?? "")))
        .map((g) => {
          const snippets = [];
          const hasBoth = g.userTexts.length > 0 && g.assistantTexts.length > 0;
          const roleBudgets = hasBoth
            ? [["user", g.userTexts, 400], ["assistant", g.assistantTexts, 600]]
            : [["user", g.userTexts, 600], ["assistant", g.assistantTexts, 600]];
          for (const [role, texts, cap] of roleBudgets) {
            for (const text of texts) {
              const remaining = Math.max(0, cap - snippets.join("\n").length);
              if (remaining <= 0) break;
              snippets.push(`${role}: ${text.slice(0, remaining)}`);
            }
          }
          return {
            source: g.source,
            session: g.session,
            messages: g.messages,
            text: redactThreadText(snippets.join("\n"), { maxChars: 600 }).trim(),
          };
        })
        .filter((c) => c.text.length > 0)
        .slice(0, limit);
      const parseUtcDate = (raw) => {
        if (!raw) return null;
        const s = String(raw).trim();
        const iso = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(s) ? `${s.replace(" ", "T")}Z` : s;
        const d = new Date(iso);
        return Number.isFinite(d.getTime()) ? d : null;
      };
      const freshness = freshnessRows?.[0]?.max_observed_at ?? latestAt ?? null;
      const observedAt = parseUtcDate(freshness);
      let staleAt = observedAt;
      if (!staleAt) {
        try { staleAt = new Date(statSync(dbPath).mtimeMs); } catch { staleAt = null; }
      }
      const staleHours = staleAt && Number.isFinite(staleAt.getTime())
        ? Math.max(0, (now.getTime() - staleAt.getTime()) / 3_600_000)
        : null;
      const result = {
        conversations,
        status: { enabled: true, dbPath, sessions: conversations.length, includedSessions: conversations.length, messages: conversations.reduce((n, c) => n + c.messages, 0), staleHours },
      };
      const observedMs = observedAt?.getTime();
      const coversWindow = Number.isFinite(observedMs)
        && Number.isFinite(windowEndMs)
        && observedMs >= windowEndMs;
      if (!candidates.forced && !coversWindow) {
        const candidate = { index, result, freshnessAt: observedAt };
        if (isBetterFallback(candidate, fallback)) fallback = candidate;
        continue;
      }
      return result;
    } catch {
      // Try the next configured replica, then fail closed.
    }
  }
  return fallback?.result ?? enabledEmpty;
}

function cleanText(raw, maxChars = 400) {
  return redactThreadText(String(raw ?? ""), { maxChars }).trim();
}

function normalizeOpenLessonsProposals(items, maxItems = 8) {
  const out = [];
  for (const it of Array.isArray(items) ? items : []) {
    if (!it || typeof it !== "object") continue;
    const status = it.status ?? "open";
    if (status !== "open") continue;
    if (it.type !== "proposal" && it.type !== "question") continue;
    if (it.prCheck) continue;
    if (it.intent === "note" || it.intent === "pr_action") continue;
    const key = cleanText(it.key ?? "", 64);
    const title = cleanText(it.title ?? "", 180);
    if (!key || !title) continue;
    const bodyRaw = Array.isArray(it.body) ? it.body.join(" ") : String(it.body ?? "");
    out.push({
      type: it.type,
      key,
      date: String(it.date ?? ""),
      repo: it.repo ? cleanText(it.repo, 140) : null,
      title,
      body: cleanText(bodyRaw, 320),
    });
  }
  return out
    .sort((a, b) => String(b.date ?? "").localeCompare(String(a.date ?? "")) || String(a.key).localeCompare(String(b.key)))
    .slice(0, maxItems);
}

export function readOpenLessonsProposals({ proposalsPaths = null, maxItems = 8 } = {}) {
  const candidates = Array.isArray(proposalsPaths)
    ? proposalsPaths
    : [
      join(STATE_DIR, "lessons", "worktree", PROPOSALS_FILE),
      join(ROOT, PROPOSALS_FILE),
    ];
  for (const p of candidates) {
    if (!p || !existsSync(p)) continue;
    try {
      const raw = readFileSync(p, "utf8");
      if (!raw.trim()) continue;
      return normalizeOpenLessonsProposals(parseProposals(raw), maxItems);
    } catch {
      // Skip unreadable candidate path.
    }
  }
  return [];
}

export function readRecentCommitsForRepos(repoPaths, window, { gitExec = null, maxPerRepo = 10 } = {}) {
  const runGit = gitExec ?? ((cwd, args) => execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: 4_000,
  }));
  const seenPaths = new Set();
  const byRepo = new Map();
  for (const repoPath of repoPaths) {
    if (!repoPath || seenPaths.has(repoPath) || !existsSync(repoPath)) continue;
    seenPaths.add(repoPath);
    try {
      const raw = runGit(repoPath, [
        "log",
        `--since=${window.start.toISOString()}`,
        `--until=${window.end.toISOString()}`,
        `--max-count=${maxPerRepo}`,
        "--pretty=format:%h %s",
      ]).trim();
      if (!raw) continue;
      const ghRepo = canonicalGhRepo(repoPath) ?? repoPath;
      const entry = byRepo.get(ghRepo) ?? { repo: ghRepo, path: repoPath, seenCommits: new Set(), commits: [] };
      for (const l of raw.split("\n")) {
        const cleaned = cleanText(l, 180);
        if (!cleaned || entry.seenCommits.has(cleaned) || entry.commits.length >= maxPerRepo) continue;
        entry.seenCommits.add(cleaned);
        entry.commits.push(cleaned);
      }
      if (entry.commits.length) byRepo.set(ghRepo, entry);
    } catch { /* non-git or unavailable repo */ }
  }
  return [...byRepo.values()].map(({ repo, path, commits }) => ({ repo, path, commits }));
}

function safeRepoSegment(segment) {
  return typeof segment === "string" && segment !== "." && segment !== ".." && /^[A-Za-z0-9._-]+$/.test(segment);
}

function staysInsideRoot(rootReal, real) {
  const rel = relative(rootReal, real);
  return Boolean(rel) && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export function activeCheckoutPaths({ cfg = null, reposRoot = null } = {}) {
  const resolvedCfg = cfg ?? loadConfig();
  const root = reposRoot ?? resolvedCfg?.gardener?.reposRoot ?? resolve(ROOT, "..", "..");
  let rootReal;
  try { rootReal = realpathSync(root); } catch { return []; }
  const slugs = Array.isArray(resolvedCfg?.watch?.prRepos) ? resolvedCfg.watch.prRepos : [];
  const out = [];
  for (const slug of slugs) {
    if (typeof slug !== "string") continue;
    const parts = slug.split("/");
    if (parts.length !== 2 || !safeRepoSegment(parts[0]) || !safeRepoSegment(parts[1])) continue;
    const candidate = join(root, parts[0], parts[1]);
    let st;
    try { st = lstatSync(candidate); } catch { continue; }
    if (!st.isDirectory() && !st.isSymbolicLink()) continue;
    let real;
    try { real = realpathSync(candidate); } catch { continue; }
    if (!staysInsideRoot(rootReal, real)) continue;
    out.push(candidate);
  }
  return out;
}

export function collectDailyWork({
  now = new Date(),
  date = null,
  nights = {},
  briefs = null,
  entries = null,
  taggedThreads = null,
  recentCommits = null,
  ciSeen = null,
  activeRepos = null,
  lessonsProposals = null,
  lessonsProposalsPaths = null,
  cfg = null,
  reposRoot = null,
  maxInputChars = 24_000,
  gitExec = null,
  archiveDbPath = null,
  includeArchiveConversations = false,
  archiveConversations: archiveConversationsFn = null,
} = {}) {
  const window = date ? { ...dayWindow(now, date), since: "calendar day" } : nightWindow({ now, nights });
  const dayBriefs = readDayBriefs(window, briefs ? { briefs, read: (b) => b.body ?? "" } : {})
    .filter((b) => b.lane !== "night-research")
    .map((b) => ({
      id: b.id,
      lane: b.lane,
      repo: b.repo ? cleanText(b.repo, 180) : null,
      verdict: b.verdict ? cleanText(b.verdict, 240) : null,
      findings: b.findings ? cleanText(b.findings, 700) : "",
      error: b.error ? cleanText(b.error, 200) : null,
      rating: b.rating ?? null,
    }));

  const ledger = ledgerDigest(entries ?? readLedger(), window);
  const allTagged = taggedThreads ?? readTaggedThreads();
  const dayThreads = [];
  for (const t of allTagged) {
    const ts = t?.taggedAt ?? t?.completedAt ?? t?.collectedAt ?? t?.at;
    if (!within(ts, window)) continue;
    const nestedTags = t?.tags && typeof t.tags === "object" ? t.tags : {};
    const outcome = cleanText(nestedTags.outcome ?? t.outcome ?? t.tag ?? "unknown", 60) || "unknown";
    const worthMining = Boolean(nestedTags.worthMining ?? nestedTags.worth_mining ?? t.worthMining ?? t.worth_mining);
    const frictionKind = cleanText(nestedTags.frictionKind ?? nestedTags.friction_kind ?? t.frictionKind ?? "", 60);
    const remediationLayer = cleanText(nestedTags.remediationLayer ?? nestedTags.remediation_layer ?? t.remediationLayer ?? "", 60);
    const rawSummary = t.summaryText ?? t.summary ?? t.reason ?? "";
    const firstFailure = Array.isArray(t.verifierFailures) && t.verifierFailures.length
      ? cleanText(t.verifierFailures[0]?.excerpt ?? t.verifierFailures[0]?.command ?? "", 240)
      : "";
    const firstSteer = Array.isArray(t.dpoPairs) && t.dpoPairs.length
      ? cleanText(t.dpoPairs[0]?.steerMessage ?? t.dpoPairs[0]?.steer_message ?? "", 240)
      : "";
    const noteParts = [
      frictionKind && frictionKind !== "none" ? `friction=${frictionKind}` : "",
      remediationLayer && remediationLayer !== "none" ? `layer=${remediationLayer}` : "",
      firstFailure ? `verifier=${firstFailure}` : "",
      firstSteer ? `steer=${firstSteer}` : "",
      cleanText(t.lesson ?? t.blocker ?? "", 320),
    ].filter(Boolean);
    dayThreads.push({
      id: cleanText(t.threadId ?? t.id ?? "", 80),
      source: cleanText(t.source ?? "unknown", 40),
      repo: cleanText(t.ghRepo ?? t.repo ?? "", 140),
      outcome,
      worthMining,
      frictionKind,
      remediationLayer,
      title: cleanText(t.title ?? t.branch ?? "", 180),
      summary: cleanText(rawSummary, 600),
      lesson: noteParts.join("; "),
    });
  }

  const repoPaths = new Set();
  for (const b of briefs ?? listBriefs()) {
    if (within(b.createdAt, window) && b.repo) repoPaths.add(b.repo);
  }
  for (const t of allTagged) {
    const ts = t?.taggedAt ?? t?.completedAt ?? t?.collectedAt ?? t?.at;
    if (within(ts, window) && t?.repo && String(t.repo).startsWith("/")) repoPaths.add(t.repo);
  }
  if (recentCommits === null) {
    const seeded = activeRepos ?? activeCheckoutPaths({ cfg, reposRoot });
    for (const p of seeded) if (p) repoPaths.add(p);
  }

  const commits = recentCommits ?? readRecentCommitsForRepos([...repoPaths], window, { gitExec });

  const reposSet = new Set();
  const displayRepo = (raw) => {
    if (!raw) return null;
    if (String(raw).startsWith("/")) return canonicalGhRepo(raw) ?? raw;
    return raw;
  };
  for (const b of dayBriefs) { const r = displayRepo(b.repo); if (r) reposSet.add(r); }
  for (const t of dayThreads) { const r = displayRepo(t.repo); if (r) reposSet.add(r); }
  for (const c of commits) { const r = displayRepo(c.repo); if (r) reposSet.add(r); }

  const ciWatch = watchDigest(ciSeen ?? readCiSeen(), { window, previouslySeen: [] });
  const watchedCiFailures = ciWatch.admitted.map((a) => ({
    lane: "ci-watch",
    repo: cleanText(String(a.key).split("#")[0] ?? "global", 140),
    verdict: cleanText(`admitted CI failure ${a.key} (ticket ${a.ticket})`, 220),
    error: null,
  }));
  for (const w of watchedCiFailures) { if (w.repo && w.repo !== "global") reposSet.add(w.repo); }
  const repos = [...reposSet].sort();

  const ciFailures = [
    ...dayBriefs.filter((b) => b.lane === "ci-triage" || b.lane === "rail-health" || b.error),
    ...watchedCiFailures,
  ].slice(0, 12);

  const archiveCfg = cfg ?? loadConfig();
  const archive = typeof archiveConversationsFn === "function"
    ? archiveConversationsFn(window, { cfg: archiveCfg, archiveDbPath, includeArchiveConversations, now })
    : readArchiveConversations(window, {
      cfg: archiveCfg,
      archiveDbPath,
      includeArchiveConversations,
      maxArchiveSessions: archiveCfg?.nightResearch?.maxArchiveSessions,
      now,
    });
  const archiveConversations = archive.conversations;
  const archiveStatus = { ...archive.status };
  const baseLines = [
    `# Daily Activity Digest (${window.date})`,
    `Window: ${window.start.toISOString()} → ${window.end.toISOString()} (${window.since})`,
    `Active repos: ${repos.length ? repos.join(", ") : "none"}`,
    ``,
  ];
  const otherLines = [];
  if (dayThreads.length) {
    otherLines.push("## Tagged Threads & Sessions");
    for (const t of dayThreads.slice(0, 20)) {
      otherLines.push(`- [${t.source}/${t.outcome}] (${t.repo || "global"}) ${t.title || t.id}: ${t.summary || "(no summary)"}${t.lesson ? ` | Blocker/Note: ${t.lesson}` : ""}`);
    }
    otherLines.push("");
  }

  if (commits.length) {
    otherLines.push("## Recent Commits");
    for (const r of commits.slice(0, 10)) {
      otherLines.push(`### ${r.repo}`);
      for (const c of r.commits) otherLines.push(`- ${c}`);
    }
    otherLines.push("");
  }

  if (dayBriefs.length) {
    otherLines.push("## Oracle Briefs & Blockers");
    for (const b of dayBriefs.slice(0, 20)) {
      otherLines.push(`- [${b.lane}] (${b.repo || "global"}) ${b.verdict || b.error || "(no verdict)"}`);
      if (b.findings) otherLines.push(`  ${b.findings.replace(/\n/g, " | ").slice(0, 420)}`);
    }
    otherLines.push("");
  }

  const hasSyntheticInputs = briefs !== null || taggedThreads !== null || recentCommits !== null;
  const openProposals = lessonsProposals !== null
    ? normalizeOpenLessonsProposals(lessonsProposals)
    : (lessonsProposalsPaths !== null
      ? readOpenLessonsProposals({ proposalsPaths: lessonsProposalsPaths })
      : (hasSyntheticInputs ? [] : readOpenLessonsProposals()));

  if (ciFailures.length) {
    otherLines.push("## CI / Rail Failures");
    for (const f of ciFailures) {
      otherLines.push(`- [${f.lane}] ${f.repo || "global"}: ${f.verdict || f.error}`);
    }
    otherLines.push("");
  }

  if (openProposals.length) {
    otherLines.push("## Open Lessons Proposals & Questions (context from oracle/lessons)");
    for (const p of openProposals) {
      otherLines.push(`- [${p.type}/${p.key}] (${p.repo || "global"}, ${p.date || "?"}) ${p.title}${p.body ? `: ${p.body}` : ""}`);
    }
    otherLines.push("");
  }

  const archiveBudget = archiveConversations.length
    ? Math.max(0, Math.min(Math.floor(maxInputChars * 0.4), maxInputChars - baseLines.join("\n").length - 256))
    : 0;
  const archiveLines = archiveConversations.length ? ["## Daily Conversations (Archive)"] : [];
  let includedArchiveSessions = 0;
  if (archiveConversations.length) {
    for (const c of archiveConversations) {
      const candidate = [`### ${c.source}/${c.session} (${c.messages} messages)`, c.text, ""].join("\n");
      const current = archiveLines.join("\n");
      if (current.length + candidate.length > archiveBudget) continue;
      archiveLines.push(`### ${c.source}/${c.session} (${c.messages} messages)`, c.text, "");
      includedArchiveSessions++;
    }
  }
  archiveStatus.includedSessions = includedArchiveSessions;
  const finalArchiveLines = includedArchiveSessions > 0 ? archiveLines : [];
  const signalCount = dayThreads.length + dayBriefs.length + watchedCiFailures.length + commits.reduce((sum, r) => sum + r.commits.length, 0) + includedArchiveSessions;
  const headerLines = [
    ...baseLines.slice(0, 2),
    `Signals: ${signalCount} (${dayThreads.length} tagged threads, ${dayBriefs.length} briefs, ${watchedCiFailures.length} watched CI failures, ${commits.reduce((s, r) => s + r.commits.length, 0)} commits, ${includedArchiveSessions} archive sessions)`,
    ...baseLines.slice(2),
  ];
  const remainingBudget = Math.max(0, maxInputChars - finalArchiveLines.join("\n").length - headerLines.join("\n").length - 32);
  const otherMarkdown = redactThreadText(otherLines.join("\n"), { maxChars: remainingBudget });
  const markdown = redactThreadText([
    ...headerLines,
    otherMarkdown,
    ...finalArchiveLines,
  ].join("\n"), { maxChars: maxInputChars });
  return {
    date: window.date,
    window: { start: window.start.toISOString(), end: window.end.toISOString(), since: window.since },
    signalCount,
    repos,
    threads: dayThreads,
    briefs: dayBriefs,
    ciFailures,
    commits,
    openProposals,
    archiveConversations,
    archiveStatus,
    ledger,
    markdown,
  };
}
