// The rolling lessons file and the night's entry, as pure functions: stable
// keys, dedupe of a night's items against what is already proposed, the
// routing of behavior-changing proposals to the fix lane, the fourteen-day and
// max-open stops, and the markdown the branch and the PR body carry. No I/O.

export const TYPES = ["lesson", "proposal", "question"];
export const STATUSES = ["open", "accepted", "rejected", "done"];
export const PROPOSALS_FILE = "lessons/PROPOSALS.md";
export const PR_MARKER = "<!-- api-oracle lessons: rolling draft PR; the body is regenerated each night -->";

export const HEADER = `# Lessons proposals

Rolling file written by \`oracle lessons run\` (the nightly lessons batch) and
landed as one draft pull request on \`oracle/lessons\`. One line per item,
grouped by type: a **proposal** is a change to decide on, a **question** needs
an answer only the owner can give, a **lesson** is a fact learned and needs no
action. Keys are stable across nights; a night that re-derives an item adds an
\`also:\` date to it instead of a second entry. Decide an item by changing
\`open\` to \`accepted\`, \`rejected\` or \`done\`; only open proposals and
questions count toward \`lessons.maxOpen\`. Proposals that change agent
behavior are not kept here: they become guard candidates under
\`state/guards/candidates/\` for \`oracle fix\`. Each night's full entry is
\`lessons/<date>.md\`.
`;

// Stable key: kebab-case of the model's key (or the title), bounded.
export function slugKey(s) {
  return String(s ?? "").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60).replace(/-+$/, "");
}

const oneLine = (s) => String(s ?? "").replace(/\s+/g, " ").trim();
const REPO = /^[\w.-]+\/[\w.-]+$/;

// Bounded lexical match of an identifier token (thread ID or brief ID) inside an evidence list.
export function citesEvidenceToken(evidenceList, token) {
  const tid = String(token ?? "").trim();
  if (!tid) return false;
  for (const raw of evidenceList ?? []) {
    const ev = String(raw ?? "").trim();
    if (!ev) continue;
    if (ev === tid) return true;
    let from = 0;
    while (from < ev.length) {
      const idx = ev.indexOf(tid, from);
      if (idx < 0) break;
      const before = idx === 0 ? " " : ev[idx - 1];
      const after = idx + tid.length >= ev.length ? " " : ev[idx + tid.length];
      if (!/[A-Za-z0-9_.:/-]/.test(before) && !/[A-Za-z0-9_.:/-]/.test(after)) return true;
      from = idx + tid.length;
    }
  }
  return false;
}

export function hasExternalResearchEvidence(evidenceList, researchBriefIds = []) {
  const ids = (researchBriefIds ?? []).map((id) => String(id ?? "").trim()).filter(Boolean);
  for (const raw of evidenceList ?? []) {
    const ev = String(raw ?? "").trim();
    if (!ev) continue;
    if (/\bhttps?:\/\//i.test(ev)) return true;
    if (/\b\d{8}-night-[a-z0-9-]+\b/i.test(ev)) return true;
    if (ids.some((id) => citesEvidenceToken([ev], id))) return true;
  }
  return false;
}

// ---- structured PR references ----
// An actionable item that names a pull request carries it as a structured
// {repo, number}; only these are ever looked up (src/lessons/land.mjs
// reconcilePrState), never a number read out of the prose. A reference that
// is not a GitHub owner/name and a positive safe integer is counted invalid,
// and an invalid count makes the item fail closed at publication.
export const MAX_PR_REFS = 6;
export const PR_REPO = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/(?!\.\.?$)[A-Za-z0-9._-]{1,100}$/;

export function normalizePrRefs(raw) {
  const refs = [], seen = new Set();
  let invalid = 0;
  for (const r of Array.isArray(raw) ? raw : raw == null ? [] : [raw]) {
    const repo = typeof r?.repo === "string" ? r.repo.trim() : "";
    const number = r?.number;
    if (!PR_REPO.test(repo) || !Number.isSafeInteger(number) || number <= 0) { invalid++; continue; }
    const id = `${repo.toLowerCase()}#${number}`;
    if (seen.has(id)) continue;
    seen.add(id);
    if (refs.length >= MAX_PR_REFS) { invalid++; continue; }
    refs.push({ repo, number });
  }
  return { refs, invalid };
}

// Evidence identity is lexical, not semantic intent. Consume complete issue
// tokens before PR/bare fallbacks so their qualifiers cannot become PRs.
// These tokens only validate pr_refs coverage; they NEVER create lookups.
const NAME = "[A-Za-z0-9_.-]+";
const QUALIFIER = `${NAME}(?:/${NAME})?`;
const REFERENCE_TOKEN = new RegExp([
  `(?:https://github\\.com|(?<![\\w./:-]))/(?<urlRepo>${NAME}/${NAME})/(?<urlKind>pull|issues)/(?<urlNumber>\\d+)\\b`,
  `\\bissues?(?:\\s+(?<issueRepo>${QUALIFIER})\\s*#|\\s*#?)(?<issueNumber>\\d+)\\b`,
  `\\b(?:PRs?|pull\\s+requests?)(?:\\s+(?<prRepo>${QUALIFIER})\\s*#|\\s*#?)(?<prNumber>\\d+)\\b`,
  `\\b(?<fullRepo>${NAME}/${NAME})\\s*#(?<fullNumber>\\d+)\\b`,
  `\\b(?<shortRepo>${NAME})(?<shortSpace>\\s*)#(?<shortNumber>\\d+)\\b`,
  `(?:/pull/|#)(?<bareNumber>\\d+)\\b`,
].join("|"), "gi");
// Metadata, not English verbs, owns intent. Spaced words are bare-reference
// context unless they name a configured repository; adjacent short refs retain
// their qualifier. No prose token ever creates a lookup.
export const INTENTS = ["general", "pr_action", "note"];
export const PR_ACTIONS = {
  readiness: "Assess merge readiness for",
  review: "Request review of",
  rebase: "Assess rebase of",
  rerun_ci: "Assess CI rerun for",
  close: "Assess closure of",
};
const normalizePrAction = action => action == null || action === "" ? null : Object.hasOwn(PR_ACTIONS, action) ? action : "invalid";
export const legacyPrContext = text => /\b(?:PRs?|pull\s+requests?)\b/i.test(String(text ?? ""));
export const prLinks = refs => refs.map(r => `[${r.repo}#${r.number}](https://github.com/${r.repo}/pull/${r.number})`).join(", ");
// Historical prose is visibly quoted data, never a candidate instruction.
export const observationText = value => `\`${JSON.stringify(value).replace(/`/g, "\\u0060").replace(/</g, "\\u003c")}\``;

export function referenceTokens(text, { knownRepos = [] } = {}) {
  const basenames = new Set([...knownRepos].map(r => String(r).toLowerCase().split("/").at(-1)));
  return [...String(text ?? "").matchAll(REFERENCE_TOKEN)].map(m => {
    const g = m.groups;
    let kind, repo, number;
    if (g.urlNumber !== undefined) { kind = g.urlKind.toLowerCase() === "issues" ? "issue" : "pr"; repo = g.urlRepo; number = g.urlNumber; }
    else if (g.issueNumber !== undefined) { kind = "issue"; repo = g.issueRepo; number = g.issueNumber; }
    else if (g.prNumber !== undefined) { kind = "pr"; repo = g.prRepo; number = g.prNumber; }
    else if (g.fullNumber !== undefined) { kind = "pr"; repo = g.fullRepo; number = g.fullNumber; }
    else if (g.shortNumber !== undefined) {
      const bare = g.shortSpace && !basenames.has(g.shortRepo.toLowerCase());
      kind = bare ? "bare" : "short"; repo = bare ? null : g.shortRepo; number = g.shortNumber;
    } else { kind = "bare"; number = g.bareNumber; }
    return { kind, repo: repo?.toLowerCase() ?? null, number: Number(number), start: m.index, end: m.index + m[0].length };
  });
}

export function prMentionRefs(text, options) {
  return referenceTokens(text, options).filter(t => t.kind !== "issue").map(({ repo, number }) => ({ repo, number }));
}

export function prMentions(text) {
  return [...new Set(prMentionRefs(text).map((r) => r.number))];
}

// A model item into the shape the file holds. Null when it is not an item.
export function normalizeItem(raw) {
  if (!raw || typeof raw !== "object") return null;
  if (!TYPES.includes(raw.type)) return null;
  const title = oneLine(raw.title).replace(/`/g, "'").slice(0, 160);
  if (!title) return null;
  const key = slugKey(raw.key) || slugKey(title);
  if (!key) return null;
  const body = oneLine(raw.body) || title;
  const evidence = (Array.isArray(raw.evidence) ? raw.evidence : []).map(oneLine).filter(Boolean).slice(0, 6);
  const repo = REPO.test(oneLine(raw.repo)) ? oneLine(raw.repo) : null;
  const pr = normalizePrRefs(raw.pr_refs ?? raw.prRefs);
  const prRefsInvalid = pr.invalid + (Number.isSafeInteger(raw.prRefsInvalid) && raw.prRefsInvalid > 0 ? raw.prRefsInvalid : 0);
  const rawConf = raw.confidence === undefined || raw.confidence === null ? null : oneLine(raw.confidence).toLowerCase();
  const confidence = rawConf === null ? null : (["high", "medium", "low"].includes(rawConf) ? rawConf : "low");
  const provenance = typeof raw.provenance === "string" && raw.provenance.trim() ? oneLine(raw.provenance) : null;
  return {
    type: raw.type, key, title, body, evidence, repo,
    changesAgentBehavior: raw.changes_agent_behavior === true || raw.changesAgentBehavior === true,
    guard: oneLine(raw.guard), where: oneLine(raw.where), guardType: oneLine(raw.guard_type ?? raw.guardType) || null, layer: oneLine(raw.layer) || null,
    prRefs: pr.refs, ...(prRefsInvalid ? { prRefsInvalid } : {}),
    confidence,
    ...(provenance ? { provenance } : {}),
    ...(raw.intent !== undefined ? { intent: INTENTS.includes(raw.intent) ? raw.intent : "note" } : {}),
    ...(raw.pr_action !== undefined || raw.prAction !== undefined ? { prAction: normalizePrAction(raw.pr_action ?? raw.prAction) } : {}),
    ...(raw.targets_complete !== undefined || raw.targetsComplete !== undefined ? { targetsComplete: (raw.targets_complete ?? raw.targetsComplete) === true } : {}),
    ...(raw.observation && typeof raw.observation === "object" ? { observation: raw.observation } : raw.intent !== undefined ? { observation: {
      title: String(raw.title ?? ""), body: raw.body ?? "", guard: String(raw.guard ?? ""), where: String(raw.where ?? ""),
    } } : {}),
    ...(raw.prCheck ? { prCheck: oneLine(raw.prCheck) } : {}),
  };
}

// The decision's routing rule: a proposal that changes agent behavior becomes
// a fix-lane candidate against the owning repo, not an entry in the file.
export function routesToFixLane(item) {
  return item.type === "proposal" && item.changesAgentBehavior === true && !item.prCheck && item.intent !== "note";
}

// The candidate in the shape `oracle fix --guard-json` loads (src/fix/guards.mjs
// loadGuardJson needs at least category, guard and where).
export function candidateFor(item, date, { backingThreadIds = null, decisionConfidence = null } = {}) {
  return {
    id: `lesson-${item.key}`,
    category: item.key,
    priority: "P3",
    recurrence: 1,
    repos: item.repo ? [item.repo] : [],
    layer: item.layer || "2-ci",
    guard_type: item.guardType || "process",
    guard: item.guard || item.body,
    where: item.where || item.repo || "unspecified; see rationale",
    rationale: `${item.title}. ${item.body}`,
    evidence: item.intent === "pr_action" ? item.prRefs.map(r => `https://github.com/${r.repo}/pull/${r.number}`) : item.evidence,
    ...(item.intent === "pr_action" ? { prRefs: item.prRefs, prAction: item.prAction } : {}),
    ...(item.confidence ? { confidence: item.confidence } : {}),
    ...(item.provenance ? { provenance: item.provenance } : {}),
    ...(Array.isArray(backingThreadIds) && backingThreadIds.length ? { backingThreadIds } : {}),
    ...(typeof decisionConfidence === "number" && Number.isFinite(decisionConfidence) ? { decisionConfidence } : {}),
    source: `lessons:${date}`,
    proposedAt: date,
  };
}

// ---- the file ----
const ITEM_LINE = /^- \[(lesson|proposal|question)\] `([a-z0-9][a-z0-9-]*)` · ([a-z]+) · (\d{4}-\d{2}-\d{2}) — (.*)$/;

export function parseProposals(md) {
  const items = [];
  let cur = null;
  for (const line of String(md ?? "").split("\n")) {
    const m = ITEM_LINE.exec(line);
    if (m) {
      cur = { type: m[1], key: m[2], status: m[3], date: m[4], title: m[5].trim(), body: [], evidence: [], also: [], repo: null };
      items.push(cur);
      continue;
    }
    if (!cur) continue;
    if (/^\s*$/.test(line)) continue;
    if (!line.startsWith("  ")) { cur = null; continue; }
    const c = line.slice(2);
    let mm;
    if ((mm = /^- evidence: (.*)$/.exec(c))) cur.evidence.push(mm[1].trim());
    else if ((mm = /^- also: (.*)$/.exec(c))) { for (const d of mm[1].split(",").map((s) => s.trim()).filter(Boolean)) if (!cur.also.includes(d)) cur.also.push(d); }
    else if ((mm = /^- repo: (.*)$/.exec(c))) cur.repo = mm[1].trim() || null;
    else if ((mm = /^- pr: ([^#\s]+)#(\d{1,15})$/.exec(c.trimEnd()))) {
      const ref = { repo: mm[1], number: Number(mm[2]) };
      const n = normalizePrRefs([ref]);
      if (n.refs.length) (cur.prRefs ??= []).push(...n.refs);
      else cur.prRefsInvalid = (cur.prRefsInvalid ?? 0) + 1;
    }
    else if ((mm = /^- publication: (.*)$/.exec(c))) {
      try {
        const meta = JSON.parse(mm[1]);
        cur.intent = INTENTS.includes(meta.intent) ? meta.intent : "note";
        cur.prAction = normalizePrAction(meta.prAction);
        cur.targetsComplete = meta.targetsComplete === true;
        if (meta.prRefsInvalid !== undefined) cur.prRefsInvalid = (cur.prRefsInvalid ?? 0) + (Number.isSafeInteger(meta.prRefsInvalid) && meta.prRefsInvalid > 0 ? meta.prRefsInvalid : 1);
        if (meta.observation && typeof meta.observation === "object") cur.observation = meta.observation;
      } catch { cur.intent = "note"; cur.prCheck = "invalid-publication-metadata"; }
    }
    else if (c.startsWith("- observation (non-actionable): ")) { /* stored losslessly in publication metadata */ }
    else if ((mm = /^- pr-check: withheld \((.+)\)$/.exec(c.trimEnd()))) cur.prCheck = mm[1];
    else if ((mm = /^- provenance: (.*)$/.exec(c))) cur.provenance = mm[1].trim() || null;
    else cur.body.push(c.trimEnd());
  }
  return items;
}

export function renderItem(it) {
  const L = [`- [${it.type}] \`${it.key}\` · ${it.status} · ${it.date} — ${it.title}`];
  for (const b of it.body) L.push(`  ${b}`);
  if (it.repo) L.push(`  - repo: ${it.repo}`);
  for (const e of it.evidence) L.push(`  - evidence: ${e}`);
  if (it.also.length) L.push(`  - also: ${it.also.join(", ")}`);
  for (const r of it.prRefs ?? []) L.push(`  - pr: ${r.repo}#${r.number}`);
  if (it.provenance) L.push(`  - provenance: ${it.provenance}`);
  if (it.prCheck) L.push(`  - pr-check: withheld (${it.prCheck})`);
  if (it.intent !== undefined) L.push(`  - publication: ${JSON.stringify({ intent: it.intent, prAction: it.prAction ?? null, targetsComplete: it.targetsComplete === true, ...(it.prRefsInvalid ? { prRefsInvalid: it.prRefsInvalid } : {}), ...(it.observation ? { observation: it.observation } : {}) }).replace(/</g, "\\u003c").replace(/`/g, "\\u0060")}`);
  if (it.observation) L.push(`  - observation (non-actionable): ${observationText(it.observation)}`);
  return L.join("\n");
}

// An item withheld by the publication PR-state check is not actionable and
// does not count toward lessons.maxOpen.
export const isNonActionableObservation = i => /^Non-actionable observation:/.test(i.title ?? "");

export function openCount(items) {
  return items.filter(i => {
    if (!["proposal", "question"].includes(i.type) || i.status !== "open" || i.prCheck || i.intent === "note" || isNonActionableObservation(i)) return false;
    const { refs, invalid } = normalizePrRefs(i.prRefs);
    if (invalid || i.prRefsInvalid) return false;
    if (i.intent === "pr_action") return refs.length > 0 && i.targetsComplete === true && Object.hasOwn(PR_ACTIONS, i.prAction);
    if (refs.length || i.prAction) return false;
    const fields = [i.title, ...(Array.isArray(i.body) ? i.body : [i.body]), i.guard];
    return i.intent === "general" || !fields.some(t => legacyPrContext(t) || referenceTokens(t).some(r => r.kind !== "issue"));
  }).length;
}

export function latestDate(items) {
  let d = null;
  for (const i of items) for (const x of [i.date, ...i.also]) if (!d || x > d) d = x;
  return d;
}

const byDateThenKey = (a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key);

export function renderProposals(items) {
  // Observations remain in the dated night log, not the rolling decision ledger.
  items = items.filter(i => !isNonActionableObservation(i));
  const L = [HEADER.trimEnd(), ""];
  L.push(`Open proposals and questions: ${openCount(items)} · items: ${items.length} · last night: ${latestDate(items) ?? "none yet"}`, "");
  for (const [type, title] of [["proposal", "Proposals"], ["question", "Questions"], ["lesson", "Lessons"]]) {
    const list = items.filter((i) => i.type === type).sort(byDateThenKey);
    L.push(`## ${title}`, "");
    if (!list.length) L.push("(none)", "");
    for (const it of list) L.push(renderItem(it), "");
  }
  return L.join("\n").replace(/\n+$/, "\n");
}

// ---- a night against the file ----
// Each night adds only new items and references already-proposed ones; a key
// the model repeats within one night counts once; behavior-changing proposals
// leave as candidates. The existing items are copied, never mutated.
export function mergeNight({ existing = [], items = [], date }) {
  const all = existing.map((i) => ({ ...i, body: [...i.body], evidence: [...i.evidence], also: [...i.also] }));
  const map = new Map(all.map((i) => [i.key, i]));
  const tonight = new Set();
  const added = [], referenced = [], candidates = [];
  for (const raw of items) {
    const it = normalizeItem(raw);
    if (!it || tonight.has(it.key)) continue;
    tonight.add(it.key);
    const prior = map.get(it.key);
    if (routesToFixLane(it) && !prior) { candidates.push(it); continue; }
    if (prior) {
      if (prior.date === date && prior.status === "open") {
        prior.type = it.type;
        prior.title = it.title;
        prior.body = [it.body];
        prior.evidence = it.evidence;
        prior.repo = it.repo;
        if (it.prRefs?.length) prior.prRefs = it.prRefs; else delete prior.prRefs;
        // A disposition belongs to this identity, not the previous same-date
        // content. Settled statuses and older history remain owner-controlled.
        for (const k of ["intent", "prAction", "targetsComplete", "observation", "prCheck", "prRefsInvalid", "provenance"]) {
          if (it[k] !== undefined) prior[k] = it[k]; else delete prior[k];
        }
        if (routesToFixLane(it)) {
          candidates.push(it);
          prior.prCheck = "routed-to-fix-candidate"; // retain observation, not a second actionable entry
        } else added.push(prior);
        continue;
      }
      if (!prior.also.includes(date)) prior.also.push(date);
      referenced.push({ key: it.key, type: prior.type, title: prior.title, first: prior.date, status: prior.status, ...(prior.prCheck ? { prCheck: prior.prCheck } : {}) });
      continue;
    }
    const entry = { type: it.type, key: it.key, status: "open", date, title: it.title, body: [it.body], evidence: it.evidence, also: [], repo: it.repo, ...(it.prRefs?.length ? { prRefs: it.prRefs } : {}), ...Object.fromEntries(["intent", "prAction", "targetsComplete", "observation", "prCheck", "prRefsInvalid", "provenance"].filter(k => it[k] !== undefined).map(k => [k, it[k]])) };
    map.set(it.key, entry);
    all.push(entry);
    added.push(entry);
  }
  return { all, added, referenced, candidates };
}

// ---- the stops ----
// The PR stops accumulating, and asks for a decision, once it has been open
// maxDays days or holds more than maxOpen open proposals and questions.
export function stopDecision({ openedAt, now = new Date(), openCount: open = 0, maxDays = 14, maxOpen = 30 }) {
  const opened = new Date(openedAt ?? now).getTime();
  const days = Math.max(0, (new Date(now).getTime() - opened) / 86_400_000);
  if (days >= maxDays) return { stop: true, why: `open ${Math.floor(days)} days (limit ${maxDays})`, days, open };
  if (open > maxOpen) return { stop: true, why: `${open} open proposals and questions (limit ${maxOpen})`, days, open };
  return { stop: false, why: null, days, open };
}

// ---- rendering ----
export function fixCommandFor(candidate) {
  const repo = candidate.repos?.length === 1 ? "" : " --repo <owner/name>";
  return `oracle fix ${candidate.id} --guard-json state/guards/candidates/${candidate.id}.json --approve${repo}`;
}

export function renderNight({ date, summary = "", counts = {}, cost = 0, batchId = null, model = null, added = [], referenced = [], routed = [], observations = [], prCheck = null, held = false, why = null }) {
  const L = [`# Lessons ${date}`, ""];
  L.push(`- inputs: briefs ${counts.briefs ?? 0} · runs ${counts.runs ?? 0} · CI admitted ${counts.admitted ?? 0} · skipped ${counts.skipped ?? 0} · ClawSweeper verdicts ${counts.verdicts ?? 0} · post-guard decisions ${counts.postGuard ?? 0} · tagged threads ${counts.threads ?? 0}${counts.deepsec ? ` · deepsec ${counts.deepsec}` : ""}${counts.research ? ` · deep research ${counts.research}` : ""}`);
  if (held) { L.push(`- held: ${why}`, ""); return L.join("\n") + "\n"; }
  L.push(`- distilled by ${model ?? "n/a"} in batch ${batchId ?? "n/a"} at the batch rate · $${Number(cost).toFixed(4)}`);
  if (summary) L.push(`- ${oneLine(summary)}`);
  if (prCheck?.summaryObservation) L.push(`- original summary (non-actionable): ${observationText(prCheck.summaryObservation)}`);
  L.push("", "## New", "");
  if (!added.length) L.push("(none)", "");
  for (const it of added) L.push(renderItem(it), "");
  if (observations.length) {
    L.push("## Retained observations (daily log only)", "");
    for (const it of observations) L.push(renderItem(it), "");
  }
  L.push("## Referenced (already proposed)", "");
  if (!referenced.length) L.push("(none)", "");
  for (const r of referenced) L.push(`- \`${r.key}\` — ${r.title} (${r.type}, first ${r.first}, ${r.status}${r.prCheck ? `; withheld: ${r.prCheck}` : ""})`);
  if (referenced.length) L.push("");
  L.push("## Routed to the fix lane (behavior-changing proposals, not kept as text)", "");
  if (!routed.length) L.push("(none)", "");
  for (const r of routed) L.push(`- \`${r.id}\` — ${r.title}${r.repo ? ` (${r.repo})` : ""}${r.existed ? " (already a candidate)" : ""}: \`${fixCommandFor(r.candidate ?? { id: r.id, repos: r.repo ? [r.repo] : [] })}\``);
  for (const r of routed) if (r.observation) L.push(`  - observation (non-actionable): ${observationText(r.observation)}`);
  if (routed.length) L.push("");
  const w = prCheck?.withheld ?? [], x = prCheck?.neutralized ?? [];
  if (w.length || x.length || prCheck?.summary === "neutralized") {
    L.push(`## Withheld by live PR state (not published as actionable; ${prCheck.lookups ?? 0} lookups)`, "");
    for (const i of w) L.push(`- \`${i.key}\` (${i.type}, tonight, retained as non-actionable note) — ${i.disposition}`);
    for (const i of x) L.push(`- \`${i.key}\` (${i.type}, already proposed, observation preserved) — ${i.disposition}`);
    if (prCheck.summary === "neutralized") L.push(`- summary — ${prCheck.summaryDisposition}`);
    L.push("");
  }
  return L.join("\n").replace(/\n+$/, "\n");
}

export function commitMessage({ date, added = 0, referenced = 0, routed = 0, counts = {}, model, batchId, cost = 0, attribution = [] }) {
  const L = [`lessons: ${date} (+${added} new, ~${referenced} referenced, →${routed} routed)`, ""];
  L.push(`Nightly lessons batch over ${counts.briefs ?? 0} briefs, ${counts.runs ?? 0} runs, ${counts.admitted ?? 0} admitted and ${counts.skipped ?? 0} skipped CI runs, ${counts.verdicts ?? 0} ClawSweeper verdicts. Distilled by ${model ?? "n/a"} in batch ${batchId ?? "n/a"} at the batch rate ($${Number(cost).toFixed(4)}).`);
  if (attribution.length) L.push("", ...attribution);
  return L.join("\n") + "\n";
}

export function renderPrBody({ branch, base = "main", baseSha = null, headSha = null, nights = [], held = [], open = 0, maxOpen = 30, maxDays = 14, stop = null, as = "api-oracle[bot]" }) {
  const first = nights.length ? nights[0].date : null;
  const days = stop?.days ?? 0;
  const L = [PR_MARKER, "", "## Nightly lessons batch (rolling draft)", ""];
  L.push(`Opened and updated by the api-oracle lessons batch as ${as}. One dated commit per night on \`${branch}\`, merged up with \`${base}\` first. Draft on purpose: the owner's draft-to-ready click is the gate on review spend; the batch never marks it ready and never merges.`, "");
  L.push(`- base \`${base}\` @ ${baseSha ? `\`${baseSha}\`` : "n/a"} · head ${headSha ? `\`${headSha}\`` : "n/a"}`);
  L.push(`- nights: ${nights.length}${first ? ` (from ${first})` : ""} · open proposals and questions: ${open} of max ${maxOpen} · days open: ${Math.floor(days)} of max ${maxDays}`);
  L.push("- how to read: `lessons/PROPOSALS.md` is the rolling file (decide an item by editing its status); each night's full entry is `lessons/<date>.md`; a routed candidate runs with `oracle fix <id> --guard-json state/guards/candidates/<id>.json --approve`.", "");
  L.push("| Night | New | Referenced | Routed | Cost |", "| --- | --- | --- | --- | --- |");
  for (const n of nights) L.push(`| ${n.date} | ${n.added ?? 0} | ${n.referenced ?? 0} | ${n.routed ?? 0} | $${Number(n.cost ?? 0).toFixed(4)} |`);
  L.push("");
  if (stop?.stop) {
    L.push("### Decision requested", "");
    L.push(`This PR is ${stop.why}. The batch has stopped appending and holds every night until this PR is merged or closed: merge to keep the file as it stands, close to drop it. Either way the next night starts a fresh PR off \`${base}\`.${held.length ? ` Held nights so far: ${held.join(", ")}.` : ""}`, "");
  }
  L.push("Automated review: not requested while draft. Comprehensive review: not requested. Merge: owner.");
  return L.join("\n") + "\n";
}
