// Harness hooks. Fast, offline, never call a provider.
import { existsSync, mkdirSync, readFileSync, writeFileSync, appendFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { MARKERS_FILE, STATE_DIR, ensureStateDirs, loadConfig } from "./config.mjs";
import { enqueue, pending } from "./queue.mjs";
import { listBriefs, updateMeta } from "./brief.mjs";
import { currentDiff } from "./lanes/index.mjs";
import { diffHash, diffLineTokens, priorAudits, readDiffTokens, tokenDeltaLines } from "./diff-audit/dedupe.mjs";

function readStdinJson() {
  try {
    const s = readFileSync(0, "utf8");
    return s.trim() ? JSON.parse(s) : {};
  } catch { return {}; }
}

function gitTop(cwd) {
  try { return execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd, encoding: "utf8" }).trim(); } catch { return null; }
}

function branch(repo) {
  try { return execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], { cwd: repo, encoding: "utf8" }).trim(); } catch { return null; }
}

function markers() {
  ensureStateDirs();
  return existsSync(MARKERS_FILE) ? JSON.parse(readFileSync(MARKERS_FILE, "utf8")) : {};
}

// Turn-end: enqueue a diff-audit when the tree changed enough since the last one.
export function onTurnEnd({ cwd, source, deps = {} }) {
  const cfg = deps.cfg ?? loadConfig();
  const repo = (deps.gitTop ?? gitTop)(cwd ?? process.cwd());
  if (!repo) return { enqueued: false, why: "not a git repo" };
  const br = (deps.branch ?? branch)(repo);
  if (!br || br === "main" || br === "master") return { enqueued: false, why: `on ${br}` };
  const d = (deps.currentDiff ?? currentDiff)(repo);
  const m = (deps.markers ?? markers)();
  const key = `${repo}#${br}`;
  const sig = diffHash(d, "main");
  const { tokens } = diffLineTokens(d);
  const prev = m[key];
  const briefs = (deps.listBriefs ?? listBriefs)({ repo, exactWorktree: true });
  // The marker is written at enqueue time. A failed audit must not count as done.
  const prevErrored = Boolean(prev?.id && briefs.some((b) => b.id === prev.id && b.error));
  if (prev?.sig === sig && !prevErrored) return { enqueued: false, why: "unchanged since last audit" };
  if (d.lines < cfg.policy.diffAuditMinLines) return { enqueued: false, why: `diff ${d.lines} lines < ${cfg.policy.diffAuditMinLines}` };
  const lastBrief = priorAudits(briefs, { branch: br, base: "main" }).at(-1) ?? null;
  if (lastBrief?.diffHash === sig) return { enqueued: false, why: `unchanged since diff-audit ${lastBrief.id}` };
  const baselineTokens = (lastBrief && readDiffTokens(lastBrief)) ?? (!prevErrored && Array.isArray(prev?.tokens) ? prev.tokens : null);
  const delta = tokenDeltaLines(baselineTokens, tokens);
  if (delta !== null && delta < cfg.policy.diffAuditMinLines) {
    return { enqueued: false, why: `diff delta ${delta} lines < ${cfg.policy.diffAuditMinLines} since last audit` };
  }
  if ((deps.pending ?? pending)().some((t) => t.lane === "diff-audit" && t.repo === repo && t.branch === br)) return { enqueued: false, why: "already queued" };
  const t = (deps.enqueue ?? enqueue)({ lane: "diff-audit", repo, branch: br, source });
  m[key] = { sig, ...(Array.isArray(tokens) ? { tokens } : {}), at: t.createdAt, id: t.id };
  (deps.writeMarkers ?? ((next) => writeFileSync(MARKERS_FILE, JSON.stringify(next, null, 2))))(m);
  return { enqueued: true, id: t.id };
}

// Session start: one line per unread brief for this repo.
export function onSessionStart({ cwd }) {
  const repo = gitTop(cwd ?? process.cwd());
  const briefs = listBriefs({ repo: repo ?? undefined, unreadOnly: true });
  if (!briefs.length) return "";
  const lines = briefs.slice(-10).map((b) => `- oracle ${b.lane} ${b.id} [${b.provider ?? "skipped"}] ${b.verdict} → ${b.dir}/brief.md`);
  return `${briefs.length} oracle brief(s) waiting (rate with: oracle rate <id> useful|noise):\n${lines.join("\n")}`;
}

// Every user message: announce briefs that landed since the last announcement
// for this repo, once each, so a running thread learns within one exchange.
export function onPrompt({ cwd }) {
  const repo = gitTop(cwd ?? process.cwd());
  const fresh = listBriefs({ repo: repo ?? undefined, unreadOnly: true }).filter((b) => !b.announced);
  if (!fresh.length) return "";
  for (const b of fresh) updateMeta(b.id, { announced: true });
  const lines = fresh.slice(-5).map((b) => `- ${b.lane} ${b.id} [${b.provider ?? "skipped"}] ${b.verdict}`);
  return `${fresh.length} new oracle brief(s) for this repo. Read with \`oracle show <id>\`, then \`oracle rate <id> useful|noise\`:\n${lines.join("\n")}`;
}

// Native Codex Stop success. `decision: "block"` would continue the turn.
// Plain text is invalid for this event. No transcript or assistant text.
export const CODEX_STOP_RESPONSE = Object.freeze({ continue: true });
const LEGACY_CODEX_TURN_END = new Set(["agent-turn-complete", "turn-ended"]);

// Map a native Stop event, or a legacy notify payload, onto the enqueue input.
// Does not read transcript_path or last_assistant_message.
export function adaptCodexStop(payload = {}) {
  const event = payload?.hook_event_name;
  if (event != null) {
    if (event !== "Stop") return { skip: true, why: "not a Stop event" };
    if (payload.stop_hook_active === true) return { skip: true, why: "stop hook already active", cwd: payload.cwd ?? null };
    return { skip: false, cwd: payload.cwd ?? null };
  }
  if (payload?.type != null && !LEGACY_CODEX_TURN_END.has(payload.type)) {
    return { skip: true, why: "not a turn end" };
  }
  return { skip: false, cwd: payload?.cwd ?? null };
}

export function handleCodexStop(payload = {}, deps = {}) {
  const adapted = adaptCodexStop(payload);
  if (adapted.skip) return { enqueued: false, why: adapted.why, response: CODEX_STOP_RESPONSE };
  const turn = (deps.onTurnEnd ?? onTurnEnd)({
    cwd: adapted.cwd || process.cwd(),
    source: "codex",
    deps: deps.turn ?? {},
  });
  return { ...turn, response: CODEX_STOP_RESPONSE };
}

// One line per hook invocation, for diagnosing a harness that seems silent.
function trace(kind, cwd, result) {
  try {
    ensureStateDirs();
    appendFileSync(join(STATE_DIR, "hooks.log"), `${new Date().toISOString()} ${kind} ${cwd} ${JSON.stringify(result)}\n`);
  } catch {}
}

// Lightweight, zero-transcript turn-stop marker for idle-session thread harvesting.
// Never reads or stores transcript_path or last_assistant_message.
export function recordThreadStop({ source, cwd, sessionId = null, turnId = null, stateDir = STATE_DIR, now = new Date() } = {}) {
  try {
    const file = join(stateDir, "threads", "stops.jsonl");
    mkdirSync(dirname(file), { recursive: true });
    const row = {
      at: now.toISOString(),
      source: String(source ?? "unknown"),
      cwd: String(cwd ?? ""),
      sessionId: sessionId ? String(sessionId).slice(0, 128) : null,
      turnId: turnId ? String(turnId).slice(0, 128) : null,
    };
    appendFileSync(file, JSON.stringify(row) + "\n");
  } catch {}
}

function extractStopSessionId(payload) {
  return payload?.session_id ?? payload?.["thread-id"] ?? payload?.thread_id ?? payload?.sessionId ?? null;
}

function extractStopTurnId(payload) {
  return payload?.["turn-id"] ?? payload?.turn_id ?? payload?.turnId ?? null;
}

export function hookMain(kind, deps = {}) {
  const payload = deps.payload ?? readStdinJson();
  const stateDir = deps.stateDir ?? STATE_DIR;
  const writeStdout = deps.writeStdout ?? ((s) => process.stdout.write(s));
  const turnEnd = deps.onTurnEnd ?? onTurnEnd;
  if (kind === "codex-stop") {
    const adapted = adaptCodexStop(payload);
    const result = handleCodexStop(payload, { onTurnEnd: turnEnd });
    if (!adapted.skip) {
      recordThreadStop({
        source: "codex",
        cwd: payload.cwd ?? process.cwd(),
        sessionId: extractStopSessionId(payload),
        turnId: extractStopTurnId(payload),
        stateDir,
      });
    }
    const summary = { enqueued: Boolean(result.enqueued), why: result.why ?? null };
    if (!deps.stateDir) trace(kind, payload.cwd ?? process.cwd(), summary);
    if (process.env.ORACLE_HOOK_DEBUG) console.error(`oracle hook codex-stop: ${JSON.stringify(summary)}`);
    writeStdout(JSON.stringify(result.response));
    return 0;
  }
  // Claude Code and Codex send `cwd`; Antigravity sends `workspacePaths`.
  const cwd = payload.cwd ?? payload.workspacePaths?.[0] ?? process.cwd();
  if (kind === "antigravity-pre-invocation") {
    const msg = onPrompt({ cwd });
    if (msg && !deps.stateDir) trace(kind, cwd, { model: payload.modelName ?? null, announced: true });
    writeStdout(JSON.stringify(msg ? { injectSteps: [{ ephemeralMessage: msg }] } : {}));
    return 0;
  }
  if (!deps.stateDir) trace(kind, cwd, { model: payload.modelName ?? null, fullyIdle: payload.fullyIdle ?? null });
  // Antigravity (App, CLI, IDE): ~/.gemini/config/hooks.json. Stop must answer
  // with a decision; anything but "continue" lets the agent stop.
  if (kind === "antigravity-stop") {
    if (payload.fullyIdle !== false) {
      recordThreadStop({ source: "antigravity", cwd, sessionId: payload.conversationId ?? extractStopSessionId(payload), stateDir });
      const r = turnEnd({ cwd, source: "antigravity" });
      if (process.env.ORACLE_HOOK_DEBUG) console.error(`oracle hook antigravity-stop: ${JSON.stringify(r)}`);
    }
    writeStdout(JSON.stringify({ decision: "stop" }));
    return 0;
  }
  if (kind === "antigravity-session-start") {
    const msg = onSessionStart({ cwd });
    writeStdout(JSON.stringify(msg ? { injectSteps: [{ systemMessage: { systemMessage: msg } }] } : {}));
    return 0;
  }
  if (kind === "stop" || kind === "codex") {
    recordThreadStop({
      source: kind === "stop" ? "claude" : "codex",
      cwd,
      sessionId: extractStopSessionId(payload),
      turnId: extractStopTurnId(payload),
      stateDir,
    });
    const r = turnEnd({ cwd, source: kind });
    if (process.env.ORACLE_HOOK_DEBUG) console.error(`oracle hook ${kind}: ${JSON.stringify(r)}`);
    return 0;
  }
  if (kind === "session-start") {
    const msg = onSessionStart({ cwd });
    if (msg) writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: msg } }));
    return 0;
  }
  if (kind === "prompt") {
    const msg = onPrompt({ cwd });
    if (msg) writeStdout(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: msg } }));
    return 0;
  }
  throw new Error(`unknown hook ${kind}`);
}
