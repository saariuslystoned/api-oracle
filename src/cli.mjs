import { readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { ROOT, RUNS_DIR, loadConfig, ensureStateDirs, updateOperatorGrant } from "./config.mjs";
import { enqueue, pending, claim, finish } from "./queue.mjs";
import { runTicket, listModels, nextRenewal, tryResolveBackupKey } from "./run.mjs";
import { status, formatStatus, monthlyReport } from "./report.mjs";
import { listBriefs, updateMeta, markStaleBriefsRead, writeBrief, normalizeGhRepo } from "./brief.mjs";
import { hookMain } from "./hooks.mjs";
import { watchOnce } from "./watch.mjs";
import { setup, uninstallDaemon } from "./setup.mjs";
import { appendLedger, closeProvider, reopenProvider, readLedger, readClosures, reconcileCapReservation } from "./ledger.mjs";
import { syncKeys, clearKeys, keyStatus } from "./keys.mjs";
import { cloudBootstrap, formatBootstrapContext } from "./cloud.mjs";
import { guardsMain } from "./guards/index.mjs";
import { FIX_RETIRED_MESSAGE, fixRefusal } from "./fix-tombstone.mjs";
import { lessonsMain, lessonsRefusal } from "./lessons/index.mjs";
import { proposalsMain } from "./proposals/index.mjs";
import { lessonsTick } from "./lessons/run.mjs";
import { threadsMain, threadsRefusal } from "./threads/index.mjs";
import { GARDENER_RETIRED_MESSAGE, gardenerMain, gardenerRefusal } from "./gardener/index.mjs";
import { nightResearchMain, nightResearchRefusal } from "./night-research/index.mjs";
import { TERMINAL_TOPIC } from "./night-research/engine.mjs";
import {
  advanceOnDemandJobs,
  dryRunDeepResearchJob,
  enqueueDeepResearchJob,
  readOnDemandJob,
  readOnDemandJobs,
  runDeepResearchJob,
  validateDeepResearchTicket,
} from "./night-research/ondemand.mjs";
import { spawnScheduledNightResearchPass } from "./night-research/run.mjs";
import { machineHealthMain } from "./machine-health/index.mjs";
import { runBurnUseful, formatBurnUseful, eligiblePacedProviders, spawnBurnUsefulPass } from "./burn-useful.mjs";
import { creditsMain, recalculateCredits } from "./credits.mjs";
import { billingCollectorMain } from "./billing-collector.mjs";
import { decideMain, decideRefusal } from "./decide.mjs";
import { MAX_ROUNDTABLE_MAX_TOKENS, ROUNDTABLE_PROVIDERS, parseSeatModelOverrides, roundtableRefusal, runRoundtable } from "./roundtable/run.mjs";
import { runConverge } from "./roundtable/converge.mjs";
import { callWorkerChild } from "./roundtable/core.mjs";
import { buildFleetReadiness, oracleFleetView, readJsonInput } from "./fleet/readiness.mjs";
import { buildGrantPilotPlan, runGrantPilot } from "./grant-pilot.mjs";
import { grantExpiry, grantRemaining, providerOpen } from "./router.mjs";
import { DISTILL_PROVIDERS, distillRefusal, runDistill } from "./distill/run.mjs";

const HELP = `oracle — route delegated work across OpenAI / Anthropic / Gemini credits

  oracle status [--json] [--keys]        lanes, nominal grants, account credit advisory, local spend
  oracle credits status|recalculate      offline account credit targets (JSON); never dispatches
  oracle credits import --file <sanitized.json> [--dry-run]
  oracle credits collect --file <sanitized-producer-read.json> [--dry-run]
  oracle credits probe --provider <provider> --browser-profile <existing-running-profile>
                                        latest account observation; see docs/credit-pacing.md
  oracle machine-health sample [--json] [--enqueue]
                                       one bounded Mac sample; opt in to sanitized Oracle intake
  oracle ask <lane> [opts] [--now]       enqueue a run (or run it now with --now)
      --repo <path>      target repo (default: cwd)        lanes: diff-audit synthesis deep-reasoning
      --pr <n> --gh <owner/repo>                           pr-audit
      --run <id> --gh <owner/repo>                         ci-triage
      --file <path>... --q "<question>"                    synthesis deep-reasoning arch-checkpoint verify-loop
      --contract <repo>:<file,file>...  --q "<question>"   contract-verify
      --url <preview> --shot <png>... [--journey <name>]   ux-explore
      --claim "<text>" [--vendor <name>]                   vendor-doc-check
      --q "<question>" [--file <path>...]                  research-brief
      --q "<public-safe question>" [--max] [--gh <o/r>] [--dry-run] [--json]
                                                           deep-research (Gemini Interactions API)
      --model <id>       override the lane's model
      --provider <p>     force a provider the lane lists (skips urgent burn, not closures)
      --strict           with --provider: never fall back; a missing key or a refusal skips the run (live probes)
  oracle run [id]                        drain the queue once (or one ticket)
  oracle daemon                          drain forever + scheduled passes (installed by setup)
  oracle watch [--force]                 one CI watcher pass (no-op while watch.enabled is false unless --force)
  oracle burn-useful [--dry-run] [--limit <n>] [--json]
                                         month-end useful burn (> $50 expiring within urgentWindowDays)
  oracle briefs [--repo <path>] [--gh <owner/repo>] [--all] [--mark-stale-read [--days <n>] [--dry-run]]
                                         list unread (or all) briefs, or mark stale unread briefs read
  oracle show <id>                       print a brief and mark it read
  oracle rate <id> useful|noise          the acceleration test
  oracle report [YYYY-MM]                monthly lane report
  oracle grant set <id> --expires <date> | --amount <usd>
  oracle reopen <provider>               clear a quota closure after a top-up
  oracle models <provider> [filter]      list model ids the key can use
  oracle guards collect|extract [--wait]|status|aggregate|synthesize|report
                                         review-to-guard: gather ClawSweeper verdicts, proof packets and useful
                                         briefs; normalize them in one Anthropic batch (half price); propose guards
  oracle guards list                     guard ids with priority, layer, repos, approval or revocation, historical fix runs
  oracle guards status <guard-id>        one guard: state, note, historical fix runs (local, no GitHub lookup)
  oracle guards approve <guard-id>       owner record: mark a proposed guard approved
  oracle guards revoke <guard-id> --note "<reason>"
                                         withdraw the approval with the reason and date; the next synthesis does
                                         not re-propose it
  oracle fix ...                         RETIRED 2026-12-17 (decisions/2026-10-29-spend-lanes-lock.md): exits 2 with
                                         no side effects; so do oracle guards watch and oracle guards list --prs
  oracle roundtable --repo <path|owner/name> --file <relpath>... [--base main] [--q "<question>"] [--providers openai,anthropic,gemini] [--timeout-ms <ms>] [--max-tokens <n>] [--seat-model <provider>=<model>]... [--no-github] [--no-sub-fallback] [--dry-run] [--json]
                                         3-provider state-machine & invariant audit against fresh origin/<base> files.
                                         Default seats are locked to gpt-6.3-astra / claude-fable-5-2 / gemini-4-carbon;
                                         --seat-model is explicit opt-in (allowlisted, no aliases/deprecated IDs) and
                                         every header/JSON/brief/ledger row prints the resolved seats; closed, unkeyed,
                                         or quota-refused seats fall back to same-model subscriptions unless --no-sub-fallback.
  oracle roundtable converge --brief <path|-> --max-usd <n> [--question <text>] [--repo <path|owner/name> --file <relpath>...] [--base main] [--max-rounds 4] [--seat-model <provider>=<model>]... [--no-sub-fallback] [--dry-run] [--json]
                                         3–5 rounds; offline --dry-run prints projected worst-case and recommended --max-usd;
                                         expiring API credits first with automatic same-model subscription fallback per depleted seat unless --no-sub-fallback
  oracle fleet readiness [--agy-quota-json <path|->] [--pace-status-json <path|->] [--offramp-chatgpt a|b] [--max-age-hours 6] [--min-remaining-pct 5] [--now <iso>] [--json]
                                         read-only 8-subscription snapshot (3x AGY Gemini+3P, 2x ChatGPT $500, Muse,
                                         Cursor, Grok Build) + local OpenAI grant view -> one next-best-idle-lane pick
  oracle grant pilot [--max-usd 5..25] [--calls-per-slot 1..10] [--grants openai-a,openai-b] [--json]
                                         dry-run (default) of the bounded expiring-grant pilot: plan, planHash, checklist.
                                         --live --approve <planHash> is a human gate; hard cap $25
  oracle roundtable converge --resume <runId> [--max-usd <higher>] [--reconcile-ambiguous] [--unlock-stale-lock] [--no-sub-fallback] [--json]
  oracle distill --prompts <jsonl> --verifier <cmd> [--providers openai,anthropic,gemini] [--max-usd <n>] [--concurrency <n>] [--out <dir>] [--effort low|medium|high] [--max-tokens <n>] [--fast-tier] [--no-sub-fallback] [--limit <n>] [--no-resume] [--dry-run] [--json]
                                         3-frontier rejection-sampling distillation with pluggable deterministic verifier,
                                         automatic same-model subscription fallback unless --no-sub-fallback, and
                                         bounded prompt concurrency (default 6; keep outputs separate from clean-room releases)
  oracle proposals collect --guard <id>  selected existing guard -> centralized proposal; no provider call
  oracle proposals list|show <id>         durable inbox records / reviewable issue representation (offline)
  oracle proposals sync <id>              one App issue/decision pass in the configured proposal inbox repository
  oracle proposals decide <id> --status accepted|rejected --reason "<reason>"
                                         explicit local human decision ONLY; never dispatches a fix
  oracle lessons run [--date YYYY-MM-DD] [--no-wait] [--force] [--dry-run]
                                         nightly lessons batch: distill the day's briefs, ledger, CI admissions and
                                         review verdicts in one Anthropic batch (half price); append a dated
                                         commit to the rolling DRAFT PR on oracle/lessons as the configured GitHub App
                                         (merged up with main first). Holds after lessons.maxDays or maxOpen until
                                         the PR is merged or closed. Never marks ready, never merges. The daemon
                                         runs it at lessons.hour. --dry-run prints the digest, spends nothing.
  oracle lessons maintenance-import --file <sanitized-receipt.json> [--dry-run]
                                         import aggregate archive metadata locally; no collection/provider/PR call
  oracle lessons maintenance             show deterministic maintenance evidence and outstanding findings
  oracle lessons status|candidates       nights record; behavior-changing proposals routed to guard candidates
  oracle threads status|collect|import|tag [--dry-run] [--json]
                                         Flint completed-thread tagging (OpenAI /v1/decisions gpt-6-luna primary,
                                         hosted TypeSafe Jev jev-1.13.0 fallback; feeds nightly lessons + auto draft PRs)
  oracle decide --status [--json]        non-secret readiness for structured /v1/decisions broker
  oracle decide --stdin [--provider auto|openai|jev] [--model <id>] [--dry-run] [--json]
                                         evaluate one JSON {state, questions} decision via isolated worker
  oracle decide --serve [--provider auto|openai|jev] [--model <id>] [--dry-run]
                                         persistent NDJSON broker reusing warm isolated worker child(ren)
  oracle gardener ...                    RETIRED 2026-12-17 except the oracle gardener deepsec alias
  oracle deepsec [status|check|preflight|run] [--diff [<ref>]] [--full] [--repo <owner/name>...]
                                         [--bundled] [--agent claude|codex] [--concurrency <n>] [--limit <n>]
                                         [--reinvestigate <n>|--no-reinvestigate] [--max-duration <dur>]
                                         [--min-severity <sev>] [--no-revalidate] [--no-report]
                                         [--no-candidates] [--preflight] [--dry-run] [--json]
                                         run local-CLI deepsec security/invariant sweep on demand only
  oracle night-research status [--json]  nightly + on-demand Gemini Deep Research status
  oracle night-research run [--date YYYY-MM-DD] [--max-topics N] [--max] [--include-archive] [--force] [--no-wait] [--dry-run] [--json]
                                         analyze the day's scrubbed work, synthesize 1..2 prompts, run Gemini
                                         Deep Research overnight, and write Morning Accelerator Briefs
  oracle night-research reconcile (<YYYY-MM-DD> <slug> | --job <id>) [--outcome completed|incomplete|cancelled|failed] --cost-usd <n>
  oracle ledger reconcile <reservationId> --cost-usd <n> [--note "<text>"]
                                         settle an interrupted monthly-cap reservation at an explicit cost.
                                         The cost stays in that reservation's billing month. Pass --cost-usd 0
                                         only when billing is known to be zero.
  oracle keys status [--op]              local cache state (--op also probes 1Password; may prompt)
  oracle keys sync [provider|app]        pull from 1Password into the local cache (one prompt per key, once per machine)
  oracle keys clear [provider|app]       remove cached keys from this machine
  oracle setup [--codex-cutover] [--service-account-only] [--no-watch] [--with-hooks] [--hooks] [--codex] [--antigravity] [--prune-hooks] [--no-hooks] [--no-codex] [--no-antigravity] [--no-daemon]
  oracle cloud-bootstrap [--json]        in a Claude cloud sandbox: export cloud flags, start the drainer once
  oracle uninstall-daemon
  oracle hook stop|session-start|prompt|codex|codex-stop|antigravity-{stop,session-start,pre-invocation}
`;

function parse(args) {
  const opts = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const k = a.slice(2);
      const next = args[i + 1];
      if (next === undefined || next.startsWith("--")) opts[k] = true;
      else { (opts[k] ??= []).push(next); i++; }
    } else opts._.push(a);
  }
  return opts;
}
const one = (o, k) => (Array.isArray(o[k]) ? o[k][0] : o[k]);

export function ticketFrom(lane, o) {
  // Explain tombstones and manual-only commands before the lane lookup.
  const refused = fixRefusal({ lane }) ?? gardenerRefusal({ lane });
  if (refused) throw new Error(refused);
  const cfg = loadConfig();
  if (!cfg.lanes[lane]) throw new Error(`unknown lane ${lane}; see oracle --help`);
  if (lane === "machine-health") throw new Error("use oracle machine-health sample --enqueue for bounded, sanitized intake");
  const refusal = lessonsRefusal({ lane }) ?? threadsRefusal({ lane }) ?? nightResearchRefusal({ lane }) ?? roundtableRefusal({ lane }) ?? decideRefusal({ lane }) ?? distillRefusal({ lane });
  if (refusal) throw new Error(refusal);
  const explicitRepo = one(o, "repo");
  const repo = explicitRepo ?? process.cwd();
  const t = { lane, repo, model: one(o, "model"), provider: one(o, "provider") };
  if (o.strict) {
    if (!t.provider) throw new Error("--strict needs --provider");
    t.strict = true;
  }
  switch (cfg.lanes[lane].input) {
    case "diff": t.base = one(o, "base") ?? "main"; break;
    case "pr":
      t.pr = Number(one(o, "pr"));
      t.ghRepo = one(o, "gh");
      if (!explicitRepo) t.repo = null;
      if (!t.pr || !t.ghRepo) throw new Error("--pr and --gh required");
      break;
    case "ci-run":
      t.runId = Number(one(o, "run"));
      t.ghRepo = one(o, "gh");
      if (!explicitRepo) t.repo = null;
      if (!t.runId || !t.ghRepo) throw new Error("--run and --gh required");
      break;
    case "files": t.files = o.file ?? []; t.question = one(o, "q"); if (!t.files.length) throw new Error("--file required"); break;
    case "contracts":
      t.contracts = (o.contract ?? []).map((s) => { const [r, f] = s.split(":"); return { repo: r, files: (f ?? "").split(",").filter(Boolean) }; });
      t.question = one(o, "q");
      if (!explicitRepo) t.repo = null;
      if (!t.contracts.length) throw new Error("--contract <repo>:<file,file> required");
      break;
    case "url": t.url = one(o, "url"); t.screenshots = (o.shot ?? []).map((p) => resolve(t.repo, p)); t.journey = one(o, "journey"); if (!explicitRepo) t.repo = null; if (!t.url) throw new Error("--url required"); break;
    case "claim": t.claim = one(o, "claim"); t.vendor = one(o, "vendor"); if (!explicitRepo) t.repo = null; if (!t.claim) throw new Error("--claim required"); break;
    case "research":
      t.question = String(one(o, "q") ?? "").trim();
      t.files = o.file ?? [];
      if (!explicitRepo && !t.files.length) t.repo = null;
      if (!t.question) throw new Error("--q required");
      break;
    case "deep-research": {
      const rawGh = one(o, "gh");
      if (rawGh === true) throw new Error("--gh requires <owner/repo>");
      t.ghRepo = rawGh ? normalizeGhRepo(rawGh) : null;
      if (rawGh && !t.ghRepo) throw new Error(`invalid --gh repo: ${rawGh}`);
      if (!explicitRepo) t.repo = null;
      t.files = o.file ?? [];
      const rawQ = one(o, "q");
      t.question = rawQ === true ? "" : String(rawQ ?? "").trim();
      t.max = Boolean(o.max);
      const validated = validateDeepResearchTicket(t, cfg);
      t.agent = validated.agent;
      t.model = validated.agent;
      t.reserveUsd = validated.reserveUsd;
      t.researchPrompt = validated.safePrompt;
      t.question = validated.safePrompt;
      break;
    }
    default:
      throw new Error(`lane ${lane} cannot be invoked via oracle ask`);
  }
  return t;
}

export async function drain(onlyId, deps = {}) {
  const list = (deps.pending ?? pending)().filter((t) => !onlyId || t.id === onlyId);
  const results = [];
  for (const t of list) {
    (deps.claim ?? claim)(t.id);
    const refusal = fixRefusal(t) ?? lessonsRefusal(t) ?? gardenerRefusal(t) ?? threadsRefusal(t) ?? nightResearchRefusal(t) ?? roundtableRefusal(t) ?? decideRefusal(t) ?? distillRefusal(t);
    if (refusal) { (deps.finish ?? finish)(t.id); results.push({ id: t.id, lane: t.lane, ok: false, error: refusal }); continue; }
    if (t.lane === "deep-research") {
      try {
        const cfg = deps.cfg ?? loadConfig();
        const job = (deps.enqueueDeepResearchJob ?? enqueueDeepResearchJob)(t, { cfg, ...(deps.jobsDir ? { jobsDir: deps.jobsDir } : {}) });
        results.push({
          id: t.id,
          lane: t.lane,
          ok: true,
          provider: "gemini",
          costUsd: 0,
          brief: null,
          verdict: `handed off to deep-research job ${job.id}`,
        });
      } catch (e) {
        const msg = String(e?.message ?? e).split("\n")[0];
        const brief = (deps.writeBrief ?? writeBrief)({ ticket: t, decision: { provider: null, reasons: [msg] }, error: msg });
        (deps.appendLedger ?? appendLedger)({ id: t.id, lane: t.lane, repo: t.repo ?? null, provider: null, skipped: true, reasons: [msg] });
        results.push({ id: t.id, lane: t.lane, ok: false, error: msg, brief: brief.dir });
      } finally {
        (deps.finish ?? finish)(t.id);
      }
      continue;
    }
    try {
      const r = await runTicket(t);
      results.push({ id: t.id, lane: t.lane, ok: r.ok, provider: r.decision.provider, costUsd: r.costUsd ?? 0, brief: r.brief.dir, verdict: r.brief.verdictLine });
    } catch (e) {
      results.push({ id: t.id, lane: t.lane, ok: false, error: e.message });
    } finally {
      (deps.finish ?? finish)(t.id);
    }
  }
  return results;
}

export async function runDaemonCycle(state, deps = {}) {
  const env = deps.env ?? process.env;
  const nowMs = deps.nowMs ?? (() => Date.now());
  const nowIso = deps.nowIso ?? (() => new Date().toISOString());
  const loadCfg = deps.loadConfig ?? loadConfig;
  const watchFn = deps.watchOnce ?? watchOnce;
  const drainFn = deps.drain ?? drain;
  const lessonsFn = deps.lessonsTick ?? lessonsTick;
  const spawnNightResearchFn = deps.spawnScheduledNightResearchPass ?? spawnScheduledNightResearchPass;
  const eligibleBurnFn = deps.eligiblePacedProviders ?? eligiblePacedProviders;
  const spawnBurnFn = deps.spawnBurnUsefulPass ?? spawnBurnUsefulPass;
  const readLedgerFn = deps.readLedger ?? readLedger;
  const readClosuresFn = deps.readClosures ?? readClosures;
  const log = deps.log ?? ((m) => console.log(m));
  const errLog = deps.errLog ?? ((m) => console.error(m));

  const cfg = state.cfg ?? loadCfg();
  // Read-side only: errors here never stop queue drains or alter spend caps.
  let latestCredits = null;
  try { latestCredits = (deps.recalculateCredits ?? recalculateCredits)({ cfg: loadCfg(), now: new Date(nowMs()) }); }
  catch (e) { errLog(`daemon credit advisory error: ${e.message}`); }
  try {
    const watchCfg = loadCfg();
    const watchIntervalMs = (watchCfg.watch?.intervalMinutes ?? cfg.watch?.intervalMinutes ?? 5) * 60_000;
    if (watchCfg.watch?.enabled === true && env.ORACLE_NO_WATCH !== "1" && nowMs() - state.lastWatch > watchIntervalMs) {
      state.lastWatch = nowMs();
      const w = watchFn({ cfg: watchCfg });
      if (w.length) log(`watch: ${JSON.stringify(w)}`);
    }
    const r = await drainFn();
    for (const x of r) log(`${nowIso()} ${x.ok ? "✓" : "✗"} ${x.lane} ${x.id} ${x.provider ?? ""} $${(x.costUsd ?? 0).toFixed(4)} ${x.verdict ?? x.error ?? ""}`);
    // The nightly lessons batch, once per local day after lessons.hour, advanced one step per loop so it never blocks the queue.
    if (env.ORACLE_NO_LESSONS !== "1") {
      const l = await lessonsFn({ scheduled: true, log: (m) => log(`${nowIso()} ${m}`) });
      if (l.did && l.status !== "pending") log(`${nowIso()} lessons ${l.date}: ${l.status}${l.prUrl ? ` ${l.prUrl}` : ""}${l.why ? ` (${l.why})` : ""}`);
    }
  } catch (e) { errLog(`daemon error: ${e.message}`); }
  // Nightly Gemini Deep Research runs in a detached child process so network
  // calls and git commit collection never block queue drains or watchers.
  try {
    if (env.ORACLE_NO_NIGHT_RESEARCH !== "1") {
      const nr = spawnNightResearchFn({ cfg: loadCfg(), now: new Date(nowMs()) });
      if (nr.spawned) log(`${nowIso()} night-research: started pid ${nr.pid} for ${nr.date} (log ${nr.logFile})`);
    }
  } catch (e) { errLog(`daemon night-research error: ${e.message}`); }
  // The fix lane's scheduled pass and PR watcher were retired on 2026-12-17
  // (src/fix-tombstone.mjs); the daemon schedules nothing for it, whatever a
  // legacy config still says.
  // Pace-aware and month-end useful grant burn runs detached on its own interval
  // only when an open provider is urgent-expiring or behind daily pace.
  try {
    const latestCfg = loadCfg();
    const burnIntervalMs = (latestCfg.policy?.burnUsefulIntervalMinutes ?? 180) * 60_000;
    state.lastBurnUseful ??= 0;
    if (env.ORACLE_NO_WATCH !== "1" && env.ORACLE_NO_BURN_USEFUL !== "1" && nowMs() - state.lastBurnUseful > burnIntervalMs) {
      state.lastBurnUseful = nowMs();
      const elig = eligibleBurnFn({
        cfg: latestCfg,
        entries: readLedgerFn(),
        closures: readClosuresFn(),
        credits: latestCredits,
        now: new Date(nowMs()),
      });
      if (elig.eligible?.length > 0) {
        const b = spawnBurnFn();
        if (b?.spawned) log(`${nowIso()} burn-useful: started pid ${b.pid} (log ${b.logFile})`);
        else if (b?.why) log(`${nowIso()} burn-useful: ${b.why}`);
      }
    }
  } catch (e) { errLog(`daemon burn-useful error: ${e.message}`); }
}

function formatDeepResearchLine(j, ok) {
  return ok
    ? `✓ deep-research ${j.id} [gemini] $${(j.costUsd ?? 0).toFixed(4)} ${j.status}${j.interactionId ? ` (${j.interactionId})` : ""}${j.briefDir ? `\n  ${j.briefDir}/brief.md` : ""}`
    : `✗ deep-research ${j.id} ${j.error ?? j.status}${j.briefDir ? `\n  ${j.briefDir}/brief.md` : ""}`;
}

export function parseConverge(args) {
  const flags = new Set(["--json", "--dry-run", "--reconcile-ambiguous", "--unlock-stale-lock", "--no-sub-fallback"]);
  const values = new Set(["--brief", "--question", "--repo", "--file", "--base", "--max-usd", "--max-rounds", "--resume", "--seat-model"]);
  const opts = new Map();
  for (let i = 0; i < args.length; i++) {
    const flag = args[i];
    if (!flags.has(flag) && !values.has(flag)) throw new Error("converge: unexpected argument");
    const repeatable = flag === "--file" || flag === "--seat-model";
    if (opts.has(flag) && !repeatable) throw new Error(`converge: duplicate ${flag}`);
    if (flags.has(flag)) { opts.set(flag, true); continue; }
    const value = args[++i];
    if (!value?.trim() || value.startsWith("--")) throw new Error(`converge: ${flag} requires a value`);
    opts.set(flag, repeatable ? [...(opts.get(flag) ?? []), value] : value);
  }
  const resume = opts.get("--resume");
  const rawUsd = opts.get("--max-usd");
  const maxUsd = rawUsd === undefined ? undefined : Number(rawUsd);
  if ((!resume || rawUsd !== undefined) && (!/^(?:\d+\.?\d*|\.\d+)$/.test(rawUsd) || !Number.isFinite(maxUsd) || maxUsd <= 0)) {
    throw new Error("converge: --max-usd must be a positive number");
  }
  const json = opts.has("--json");
  const subFallback = !opts.has("--no-sub-fallback");
  const reconcileAmbiguous = opts.has("--reconcile-ambiguous"), unlockStaleLock = opts.has("--unlock-stale-lock");
  if (resume) {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(resume)) throw new Error("converge: invalid --resume run ID");
    if (["--brief", "--question", "--repo", "--file", "--base", "--max-rounds", "--dry-run", "--seat-model"].some(k => opts.has(k))) {
      throw new Error("converge: start options cannot be used with --resume");
    }
    return { resume, maxUsd, reconcileAmbiguous, unlockStaleLock, subFallback, json };
  }
  if (reconcileAmbiguous || unlockStaleLock) throw new Error("converge: recovery flags require --resume");
  const rounds = opts.get("--max-rounds") ?? "4";
  if (!/^[345]$/.test(rounds)) throw new Error("converge: --max-rounds must be an integer 3..5");
  if (!opts.has("--brief")) throw new Error("converge: --brief required");
  if (opts.has("--repo") !== opts.has("--file") || (opts.has("--base") && !opts.has("--repo"))) {
    throw new Error("converge: --repo and --file required together for repository evidence");
  }
  return {
    brief: opts.get("--brief"), question: opts.get("--question"), repo: opts.get("--repo"),
    files: opts.get("--file"), base: opts.get("--base"), maxRounds: Number(rounds),
    seatModels: opts.has("--seat-model") ? parseSeatModelOverrides(opts.get("--seat-model")) : null,
    maxUsd, dryRun: opts.has("--dry-run"), subFallback, json,
  };
}

export async function main(argv) {
  // Parse strictly before generic flag coercion and defer all state creation
  // until after R0 secret screening and the offline preview.
  if (argv[0] === "roundtable" && argv[1] === "converge") {
    const options = parseConverge(argv.slice(2));
    const r = await runConverge({
      ...options,
      onReady: (runId, budget) => {
        if (options.json) return;
        const proj = budget
          ? ` · budget $${budget.maxUsd.toFixed(2)} · projected worst case $${budget.worstCaseUsd.toFixed(2)} (recommended >= $${budget.recommendedMaxUsd.toFixed(2)}, peak wave $${budget.peakWaveWorstCaseUsd.toFixed(2)})`
          : "";
        const warn = budget && budget.maxUsd < budget.recommendedMaxUsd
          ? ` · note: --max-usd is below recommended $${budget.recommendedMaxUsd.toFixed(2)}; may pause with budget_exhausted`
          : "";
        console.error(`roundtable converge · run ${runId}${proj}${warn}`);
      },
    });
    if (options.json) console.log(JSON.stringify(r, null, 2));
    else if (r.dryRun) {
      console.log(`roundtable converge dry-run · ${r.maxRounds} rounds · seats ${r.seatRoster} · ${r.panel.map(p => `${p.provider}/${p.model}`).join(", ")} · worst case $${r.worstCaseUsd.toFixed(4)} · recommended >= $${r.recommendedMaxUsd.toFixed(2)} (peak wave $${r.peakWaveWorstCaseUsd.toFixed(2)}) · budget $${r.maxUsd.toFixed(2)}`);
    } else {
      const budgetNote = r.status === "budget_exhausted" && r.budget?.nextWaveWorstCaseUsd
        ? `\n  budget: next wave needs $${r.budget.nextWaveWorstCaseUsd.toFixed(2)} (min --max-usd $${r.budget.requiredResumeMaxUsd.toFixed(2)}, projected worst case $${r.budget.worstCaseUsd.toFixed(2)}, recommended >= $${r.budget.recommendedMaxUsd.toFixed(2)})`
        : "";
      const revNote = r.reviewers ? ` · reviewers ${r.reviewers.completed}/${r.reviewers.requested} (failed ${r.reviewers.failed}) [${r.reviewers.status}]` : "";
      console.log(`roundtable converge ${r.runId} · seats ${r.seatRoster} ${r.seats.map(s => `${s.provider}=${s.model}`).join(" ")}${revNote} · ${r.status}: ${r.stopReason} · $${r.actualSpentUsd.toFixed(4)} actual, $${r.uncertainSpentUsd.toFixed(4)} uncertain${budgetNote}\n  ${r.dir}/decision.md`);
    }
    return r.dryRun || ["consensus", "majority"].includes(r.status) ? 0 : 1;
  }
  const setupHelp = argv[0] === "setup"
    && argv.slice(1).some((arg) => arg === "--help" || arg === "-h");
  const o = parse(argv);
  const [cmd, ...rest] = o._;
  // Help is a read-only dispatch path. Do this before state initialization or
  // any command-specific setup, so `setup --help` cannot install anything.
  if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h"
    || setupHelp) {
    process.stdout.write(HELP);
    return 0;
  }
  // Retired lane: refuse before state initialization, config loading, the
  // network or any `gh` call, whatever the arguments.
  if (cmd === "fix") {
    process.stderr.write(`${FIX_RETIRED_MESSAGE}\n`);
    return 2;
  }
  if (cmd === "gardener" && rest[0] !== "deepsec") {
    process.stderr.write(`${GARDENER_RETIRED_MESSAGE}\n`);
    return 2;
  }
  if (cmd === "ask" && rest[0] === "rail-health") throw new Error(GARDENER_RETIRED_MESSAGE);
  if (cmd === "setup" && o["codex-cutover"]) {
    if (o["no-codex"]) throw new Error("--codex-cutover cannot be combined with --no-codex");
    if (o["service-account-only"]) throw new Error("--codex-cutover cannot be combined with --service-account-only");
  }
  // Read-only previews, collector probes/dry-runs, template checks, and preflights must not create state/ in a fresh checkout.
  const isDeepsecReadOnly = (cmd === "deepsec" && (o["dry-run"] || o.preflight || ["check", "preflight", "status"].includes(rest[0])))
    || (cmd === "gardener" && rest[0] === "deepsec" && (o["dry-run"] || o.preflight || ["check", "preflight", "status"].includes(rest[1])));
  const isCreditsReadOnly = cmd === "credits" && (rest[0] === "probe" || (rest[0] === "collect" && o["dry-run"]));
  const isAskDeepResearchDryRun = cmd === "ask" && rest[0] === "deep-research" && Boolean(o["dry-run"]);
  const isRoundtableDryRun = cmd === "roundtable" && Boolean(o["dry-run"]);
  const isDistillDryRun = cmd === "distill" && Boolean(o["dry-run"]);
  const isDecideReadOnly = cmd === "decide" && (Boolean(o.status) || rest[0] === "status" || Boolean(o["dry-run"]));
  const isFleetOrPilotReadOnly = cmd === "fleet" || (cmd === "grant" && rest[0] === "pilot" && !o.live);
  if (!(isFleetOrPilotReadOnly || isCreditsReadOnly || isAskDeepResearchDryRun || isRoundtableDryRun || isDistillDryRun || isDecideReadOnly || (["threads", "credits"].includes(cmd) && rest[0] === "import" && o["dry-run"]) || (cmd === "night-research" && rest[0] === "run" && o["dry-run"]) || isDeepsecReadOnly)) ensureStateDirs();
  switch (cmd) {
    case "credits": return ["collect", "probe"].includes(rest[0]) ? billingCollectorMain(rest[0], o, one) : creditsMain(rest[0], o, one);
    case "machine-health": return machineHealthMain(rest, o);
    case "status": {
      const s = status({ withKeys: Boolean(o.keys) });
      process.stdout.write((o.json ? JSON.stringify(s, null, 2) : formatStatus(s)) + "\n");
      return 0;
    }
    case "ask": {
      const t = ticketFrom(rest[0], o);
      if (t.lane === "deep-research") {
        if (o["dry-run"]) {
          const res = dryRunDeepResearchJob(t);
          if (o.json) console.log(JSON.stringify(res, null, 2));
          else console.log(`deep-research dry-run · agent=${res.agent} (reserve $${res.reserveUsd}) · route=${res.route.provider ?? "none"}${res.route.reasons?.length ? ` (${res.route.reasons.join("; ")})` : ""}`);
          return 0;
        }
        const job = enqueueDeepResearchJob(t);
        if (o.now) {
          const r = await runDeepResearchJob(job.id, { wait: true, log: (m) => { if (!o.json) console.error(m); } });
          if (o.json) console.log(JSON.stringify(r, null, 2));
          else console.log(formatDeepResearchLine(r.job, r.ok));
          return r.ok ? 0 : 1;
        }
        if (o.json) console.log(JSON.stringify(job, null, 2));
        else console.log(`queued deep-research ${job.id} (${job.agent})`);
        return 0;
      }
      if (o.now) {
        const q = enqueue(t);
        const [r] = await drain(q.id);
        console.log(r.ok ? `✓ ${r.lane} ${r.id} [${r.provider}] $${r.costUsd.toFixed(4)} ${r.verdict}\n  ${r.brief}/brief.md` : `✗ ${r.lane} ${r.id} ${r.error ?? r.verdict ?? "failed"}${r.brief ? `\n  ${r.brief}/brief.md` : ""}`);
        return r.ok ? 0 : 1;
      }
      const q = enqueue(t);
      console.log(`queued ${q.lane} ${q.id}`);
      return 0;
    }
    case "run": {
      const onlyId = rest[0];
      if (onlyId) {
        const existingJob = readOnDemandJob(onlyId);
        if (existingJob) {
          const r = await runDeepResearchJob(onlyId, { wait: true, log: (m) => console.error(m) });
          console.log(formatDeepResearchLine(r.job ?? existingJob, r.ok));
          return r.ok ? 0 : 1;
        }
      }
      const results = await drain(onlyId);
      for (const r of results) console.log(r.ok ? `✓ ${r.lane} ${r.id} [${r.provider}] $${r.costUsd.toFixed(4)} ${r.verdict}${r.brief ? `\n  ${r.brief}/brief.md` : ""}` : `✗ ${r.lane} ${r.id} ${r.error ?? r.verdict ?? "failed"}${r.brief ? `\n  ${r.brief}/brief.md` : ""}`);
      let jobAdvanced = [];
      if (!onlyId) {
        const active = readOnDemandJobs().filter((j) => j && !TERMINAL_TOPIC.has(j.status));
        if (active.length) {
          const adv = await advanceOnDemandJobs({ wait: false });
          jobAdvanced = adv.jobs ?? [];
          for (const j of jobAdvanced) {
            const ok = !["failed", "submission_unknown", "skipped", "timed_out", "cancelled"].includes(j.status);
            console.log(formatDeepResearchLine(j, ok));
          }
        }
      }
      if (!results.length && !jobAdvanced.length) console.log("queue empty");
      return 0;
    }
    case "daemon": {
      const cfg = loadConfig();
      const state = { cfg, lastWatch: 0, lastBurnUseful: 0 };
      console.log(`oracle daemon start ${new Date().toISOString()} · ci watch ${cfg.watch?.enabled === true ? "on" : "off"} · fix retired`);
      for (;;) {
        await runDaemonCycle(state);
        await new Promise((r) => setTimeout(r, 20_000));
      }
    }
    case "watch": console.log(JSON.stringify(watchOnce({ force: Boolean(o.force) }), null, 2)); return 0;
    case "burn-useful": {
      const limit = o.limit !== undefined ? Number(one(o, "limit")) : undefined;
      const res = await runBurnUseful({ dryRun: Boolean(o["dry-run"]), limit });
      if (o.json) console.log(JSON.stringify(res, null, 2));
      else console.log(formatBurnUseful(res));
      return res.synthesized && res.synthesized.ok === false ? 1 : 0;
    }
    case "briefs": {
      if (o["mark-stale-read"]) {
        const days = o.days !== undefined ? Number(one(o, "days")) : 7;
        const res = markStaleBriefsRead({
          maxAgeDays: days,
          repo: one(o, "repo"),
          ghRepo: one(o, "gh"),
          ledgerEntries: readLedger(),
          dryRun: Boolean(o["dry-run"]),
        });
        if (o.json) console.log(JSON.stringify(res, null, 2));
        else console.log(`${res.dryRun ? "would mark" : "marked"} ${res.count} stale brief(s) read (maxAgeDays=${res.maxAgeDays})`);
        return 0;
      }
      const list = listBriefs({ repo: one(o, "repo"), ghRepo: one(o, "gh"), unreadOnly: !o.all });
      if (!list.length) { console.log("no briefs"); return 0; }
      for (const b of list) console.log(`${b.read ? " " : "*"} ${b.id} ${b.lane.padEnd(16)} ${(b.provider ?? "skip").padEnd(9)} $${(b.costUsd ?? 0).toFixed(3)} ${b.rating ?? "-"}  ${b.verdict}`);
      return 0;
    }
    case "show": {
      const b = updateMeta(rest[0], { read: true });
      process.stdout.write(readFileSync(join(b.dir, "brief.md"), "utf8"));
      return 0;
    }
    case "rate": {
      const [id, rating] = rest;
      if (!["useful", "noise"].includes(rating)) throw new Error("rating must be useful|noise");
      updateMeta(id, { rating, read: true, ratedAt: new Date().toISOString() });
      console.log(`rated ${id} ${rating}`);
      return 0;
    }
    case "report": console.log(JSON.stringify(monthlyReport(rest[0]), null, 2)); return 0;
    case "ledger": {
      if (rest[0] !== "reconcile" || !rest[1]) {
        throw new Error("usage: oracle ledger reconcile <reservationId> --cost-usd <n> [--note \"<text>\"]");
      }
      const rawCost = one(o, "cost-usd");
      if (rawCost === undefined || rawCost === true || rawCost === "" || !Number.isFinite(Number(rawCost)) || Number(rawCost) < 0) {
        throw new Error("reconcile requires an explicit --cost-usd <non-negative number> (pass --cost-usd 0 only when billing is known to be zero)");
      }
      const note = typeof one(o, "note") === "string" ? one(o, "note") : null;
      const res = reconcileCapReservation({ reservationId: rest[1], costUsd: Number(rawCost), note });
      const line = `reconciled ${res.reservationId} at $${res.costUsd.toFixed(4)} (billing month ${res.at})`;
      if (o.json) console.log(JSON.stringify({ ...res, line }, null, 2));
      else console.log(line);
      return 0;
    }
    case "fleet": return fleetMain(rest, o);
    case "grant": {
      if (rest[0] === "pilot") return grantPilotMain(o);
      if (rest[0] !== "set") throw new Error("usage: oracle grant set <id> --expires <date> | --amount <usd> | oracle grant pilot [--max-usd <n>] [--live --approve <planHash>]");
      const rawAmount = one(o, "amount");
      const rawExpires = one(o, "expires");
      const { grant } = updateOperatorGrant(rest[1], {
        ...(rawExpires !== undefined ? { expires: rawExpires } : {}),
        ...(rawAmount !== undefined ? { amountUsd: Number(rawAmount) } : {}),
      });
      console.log(JSON.stringify(grant));
      return 0;
    }
    case "reopen": reopenProvider(rest[0]); console.log(`reopened ${rest[0]}`); return 0;
    case "keys": {
      const cfg = loadConfig();
      const sub = rest[0] ?? "status";
      if (sub === "sync") { console.log(JSON.stringify(syncKeys(cfg, rest[1] ? [rest[1]] : undefined), null, 2)); return 0; }
      if (sub === "clear") {
        clearKeys(cfg, rest[1]);
        console.log("cleared");
        return 0;
      }
      if (sub === "status") {
        const s = keyStatus(cfg, { probeOp: Boolean(o.op) });
        for (const [p, k] of Object.entries(s)) {
          const sa = k.serviceAccount && k.serviceAccount !== "none" ? ` · service-account ${k.serviceAccount}` : "";
          console.log(`${p.padEnd(9)} cache(${k.backend}) ${k.cached ? "ok" : "missing"}${sa}${"op" in k ? ` · 1password ${k.op ? "ok" : "missing"}` : ""} · env ${k.envPresent ? "PRESENT (remove from interactive shells)" : "absent"}`);
        }
        return 0;
      }
      throw new Error("usage: oracle keys status [--op] | sync [provider|app] | clear [provider|app]");
    }
    case "guards": return guardsMain(rest[0], o, one, rest.slice(1));
    case "lessons": return lessonsMain(rest[0], o, one);
    case "proposals": return proposalsMain(rest[0], o, one, rest.slice(1));
    case "threads": return threadsMain(rest[0], o, one);
    case "decide": return decideMain(rest, o, one);
    case "gardener": return gardenerMain(rest[0], o, one, { restArgs: rest.slice(1) });
    case "deepsec": return gardenerMain("deepsec", o, one, { restArgs: rest });
    case "night-research": return nightResearchMain(rest[0], o, one, rest.slice(1));
    case "roundtable": {
      const provStr = one(o, "providers");
      const providers = provStr ? String(provStr).split(",").map((s) => s.trim()).filter(Boolean) : ROUNDTABLE_PROVIDERS;
      const seatModels = parseSeatModelOverrides(o["seat-model"]);
      const rawTimeout = one(o, "timeout-ms");
      let timeoutMs = null;
      if (rawTimeout !== undefined) {
        if (rawTimeout === true || !/^\d+$/.test(String(rawTimeout).trim())) {
          throw new Error("roundtable: --timeout-ms must be a positive integer");
        }
        timeoutMs = Number(String(rawTimeout).trim());
        if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
          throw new Error("roundtable: --timeout-ms must be a positive integer");
        }
      }
      const rawMaxTokens = one(o, "max-tokens");
      let maxTokens = null;
      if (rawMaxTokens !== undefined) {
        if (rawMaxTokens === true || !/^\d+$/.test(String(rawMaxTokens).trim())) {
          throw new Error(`roundtable: --max-tokens must be an integer between 1 and ${MAX_ROUNDTABLE_MAX_TOKENS}`);
        }
        maxTokens = Number(String(rawMaxTokens).trim());
        if (!Number.isSafeInteger(maxTokens) || maxTokens <= 0 || maxTokens > MAX_ROUNDTABLE_MAX_TOKENS) {
          throw new Error(`roundtable: --max-tokens must be an integer between 1 and ${MAX_ROUNDTABLE_MAX_TOKENS}`);
        }
      }
      const r = await runRoundtable({
        repo: one(o, "repo") ?? process.cwd(),
        ghRepo: one(o, "gh") ?? null,
        base: one(o, "base") ?? "main",
        files: o.file ?? [],
        question: one(o, "q") ?? null,
        providers,
        seatModels,
        timeoutMs,
        maxTokens,
        includeGithub: !o["no-github"],
        subFallback: !Boolean(o["no-sub-fallback"]),
        dryRun: Boolean(o["dry-run"]),
        log: (m) => { if (!o.json) console.log(m); },
      });
      if (o.json) {
        console.log(JSON.stringify(r, null, 2));
        return r.ok ? 0 : 1;
      }
      if (r.dryRun) {
        const tokNote = r.inputBudget ? ` · ~${r.inputBudget.estimatedTotalTokens} est tok` : "";
        const plannedLabel = r.planned
          .map((p) => `${p.provider}/${p.model}${p.payer === "subscription" ? `[sub:${p.transport}]` : ""}`)
          .join(", ") || "none";
        console.log(`roundtable dry-run · ${r.ghRepo ?? r.repo} @ origin/${r.base} (${r.baseSha.slice(0, 7)}) · ${r.files.length} file(s)${tokNote} · seats ${r.seatRoster} ${r.seats.map((s) => `${s.provider}=${s.model}${s.source === "override" ? "*" : ""}`).join(" ")} · planned ${plannedLabel}${r.skippedProviders.length ? ` · skipped ${r.skippedProviders.map((s) => `${s.provider}:${s.reason}`).join("; ")}` : ""}`);
        if (r.inputBudget?.exceedsWarning) console.log(r.inputBudget.warning);
        return r.ok ? 0 : 1;
      }
      const subNote = r.subFallbackSeats?.length
        ? ` · sub ${r.subFallbackSeats.map((s) => `${s.provider}=${s.transport}`).join(", ")}`
        : "";
      const revNote = r.reviewers ? ` · reviewers ${r.reviewers.completed}/${r.reviewers.requested} (failed ${r.reviewers.failed}) [${r.reviewers.status}]` : "";
      console.log(`${r.ok ? "✓" : "✗"} roundtable ${r.runId} $${r.synthesis.totalCostUsd.toFixed(4)}${revNote} ${r.synthesis.verdict}${subNote}\n  ${r.brief.dir}/brief.md`);
      return r.ok ? 0 : 1;
    }
    case "distill": {
      const strOpt = (k) => {
        const v = one(o, k);
        if (v === true) throw new Error(`--${k} requires a value`);
        return v !== undefined ? String(v) : undefined;
      };
      const numOpt = (k) => {
        const s = strOpt(k);
        return s !== undefined ? Number(s) : undefined;
      };
      const provStr = strOpt("providers");
      const providers = provStr ? provStr.split(",").map((s) => s.trim()).filter(Boolean) : DISTILL_PROVIDERS;
      const r = await runDistill({
        promptsPath: strOpt("prompts"),
        verifier: strOpt("verifier") ?? null,
        providers,
        maxUsd: numOpt("max-usd"),
        concurrency: numOpt("concurrency"),
        outDir: strOpt("out") ?? null,
        effort: strOpt("effort"),
        maxTokens: numOpt("max-tokens"),
        fastTier: Boolean(o["fast-tier"]),
        subFallback: !Boolean(o["no-sub-fallback"]),
        limit: numOpt("limit") ?? 0,
        noResume: Boolean(o["no-resume"]),
        dryRun: Boolean(o["dry-run"]),
        log: (m) => { if (!o.json) console.log(m); },
      });
      if (o.json) {
        console.log(JSON.stringify(r, null, 2));
        return r.ok ? 0 : 1;
      }
      const lb = r.leaderboard;
      if (r.dry_run) {
        console.log(`distill dry-run · ${lb.prompts_total} prompt(s) · planned ${r.planned.map((p) => `${p.provider}/${p.model}${p.transport === "sub-fallback" ? "[sub-fallback]" : ""}`).join(", ") || "none"}${r.skipped_providers.length ? ` · skipped ${r.skipped_providers.map((s) => `${s.provider}:${s.reason}`).join("; ")}` : ""}${r.verifier_executed ? ` · verified ${lb.prompts_accepted}/${lb.prompts_completed} (${lb.dpo_pairs} dpo)` : ""}`);
        return r.ok ? 0 : 1;
      }
      console.log(`${r.ok ? "✓" : "✗"} distill ${r.run_id} $${lb.run_spent_usd.toFixed(4)} accepted=${lb.prompts_accepted}/${lb.prompts_completed} dpo=${lb.dpo_pairs}${lb.budget_stopped ? " [budget-stopped]" : ""}${r.all_providers_unavailable ? " [all-providers-unavailable]" : ""}\n  ${r.out_dir}`);
      return r.ok ? 0 : 1;
    }
    case "models": {
      const r = await listModels(rest[0]);
      if (!r.ok) throw new Error(`${rest[0]} ${r.status}: ${r.error}`);
      const filter = rest[1];
      for (const m of r.models.filter((x) => !filter || x.includes(filter))) console.log(m);
      return 0;
    }
    case "setup": {
      const knownSetupFlags = new Set([
        "with-hooks", "hooks", "no-hooks", "codex", "no-codex", "codex-cutover",
        "antigravity", "no-antigravity", "no-daemon", "prune-hooks",
        "service-account-only", "no-watch", "help", "h",
      ]);
      const unknownFlags = Object.keys(o).filter((k) => k !== "_" && !knownSetupFlags.has(k)).sort();
      if (unknownFlags.length) {
        throw new Error(`unknown setup flag(s): ${unknownFlags.map((f) => `--${f}`).join(", ")}. For headless service-account-only installs, use --service-account-only.`);
      }
      const cfg = loadConfig();
      const legacyLabels = Array.isArray(cfg.setup?.legacyDaemonLabels) ? cfg.setup.legacyDaemonLabels : [];
      const withHooks = Boolean(o["with-hooks"]);
      const hooks = !o["no-hooks"] && (withHooks || Boolean(o.hooks));
      const codex = o["no-codex"] ? false : (withHooks || Boolean(o.codex) || Boolean(o["codex-cutover"]));
      const antigravity = !o["no-antigravity"] && (withHooks || Boolean(o.antigravity));
      console.log(JSON.stringify(setup({
        hooks,
        codex,
        antigravity,
        daemon: !o["no-daemon"],
        pruneHooks: Boolean(o["prune-hooks"]),
        serviceAccountOnly: Boolean(o["service-account-only"]),
        noWatch: Boolean(o["no-watch"]),
        codexCutover: Boolean(o["codex-cutover"]),
        legacyLabels,
      }), null, 2));
      return 0;
    }
    case "uninstall-daemon": {
      const cfg = loadConfig();
      const legacyLabels = Array.isArray(cfg.setup?.legacyDaemonLabels) ? cfg.setup.legacyDaemonLabels : [];
      console.log(JSON.stringify(uninstallDaemon({ legacyLabels })));
      return 0;
    }
    case "cloud-bootstrap": {
      const r = cloudBootstrap();
      if (o.json) { console.log(JSON.stringify(r, null, 2)); return 0; }
      // As a SessionStart hook: inject one line of context, never fail the session.
      if (r.remote) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: formatBootstrapContext(r) } }));
      return 0;
    }
    case "hook": return hookMain(rest[0]);
    default: throw new Error(`unknown command ${cmd}; see oracle --help`);
  }
}

function strFlag(o, k) {
  const v = one(o, k);
  if (v === true) throw new Error(`--${k} requires a value`);
  return v === undefined ? undefined : String(v);
}

function fleetMain(rest, o) {
  if (rest[0] !== "readiness") {
    throw new Error("usage: oracle fleet readiness [--agy-quota-json <path|->] [--pace-status-json <path|->] [--offramp-chatgpt a|b] [--max-age-hours 6] [--min-remaining-pct 5] [--now <iso>] [--json]");
  }
  const agyPath = strFlag(o, "agy-quota-json");
  const pacePath = strFlag(o, "pace-status-json");
  if (agyPath === "-" && pacePath === "-") throw new Error("fleet: only one input may read stdin");
  const rawNow = strFlag(o, "now");
  const now = rawNow ? new Date(rawNow) : new Date();
  if (!Number.isFinite(now.getTime())) throw new Error("fleet: --now must be an ISO timestamp");
  const num = (k, d) => { const v = strFlag(o, k); return v === undefined ? d : Number(v); };
  const agy = agyPath ? readJsonInput(agyPath) : null;
  const pace = pacePath ? readJsonInput(pacePath) : null;
  const cfg = loadConfig();
  const oracle = oracleFleetView({ cfg, entries: readLedger(), closures: readClosures(), now, providerOpen, grantRemaining, grantExpiry });
  const r = buildFleetReadiness({
    agyQuota: agy?.doc ?? null, paceStatus: pace?.doc ?? null, oracle, now,
    agyHosts: cfg.fleet?.agyHosts, hostAliases: cfg.fleet?.hostAliases,
    offrampChatgpt: strFlag(o, "offramp-chatgpt") ?? "b",
    maxAgeHours: num("max-age-hours", 6), minRemainingPct: num("min-remaining-pct", 5),
    inputs: { agyQuota: agy?.meta, paceStatus: pace?.meta },
  });
  if (o.json) console.log(JSON.stringify(r, null, 2));
  else {
    console.log(`fleet readiness @ ${r.evaluatedAt} (read-only)`);
    for (const l of r.lanes) {
      console.log(`  ${l.eligible ? (l.urgent ? "!" : "+") : "-"} ${l.id.padEnd(22)} p${l.priority} ${l.remainingPct === null ? "  n/a" : `${String(l.remainingPct).padStart(4)}%`} reset ${l.resetAt ?? "unknown"}${l.reason ? ` · ${l.reason}` : ""}`);
    }
    console.log(r.recommendation ? `next: ${r.recommendation.lane} — ${r.recommendation.why}` : `next: none — ${r.noRecommendationReason}`);
  }
  return r.ok ? 0 : 1;
}

async function grantPilotMain(o) {
  const cfg = loadConfig();
  const plan = buildGrantPilotPlan(cfg, { maxUsd: strFlag(o, "max-usd"), callsPerSlot: strFlag(o, "calls-per-slot"), grants: strFlag(o, "grants") });
  if (!o.live) {
    const out = { ok: true, dryRun: true, ...plan };
    if (o.json) console.log(JSON.stringify(out, null, 2));
    else {
      console.log(`grant pilot dry-run · ${plan.model} standard · ${plan.slots.map((s) => `${s.grantId}/${s.keySlot}x${s.calls}`).join(", ")} · worst case $${plan.worstCaseUsd.toFixed(4)} · cap $${plan.maxUsd} (hard $${plan.hardCapUsd}) · planHash ${plan.planHash}`);
      console.log(plan.gate);
      console.log(`approve with: ${plan.commands.live}`);
    }
    return 0;
  }
  const primaryField = cfg.providers.openai.keyField;
  const r = await runGrantPilot(plan, {
    cfg, approve: strFlag(o, "approve"), runsDir: RUNS_DIR,
    log: (m) => { if (!o.json) console.error(m); },
    deps: {
      resolveKey: (field) => tryResolveBackupKey(cfg, "openai", field),
      providerOpen: () => providerOpen("openai", { closures: readClosures(), entries: readLedger(), providers: cfg.providers, now: new Date() }),
      // The worker always reads the primary env name; the slot value differs.
      call: (_field, value, payload) => callWorkerChild("openai", primaryField, value, payload, { timeoutMs: payload.timeoutMs, cfg }),
      appendLedger,
      closeProvider,
      nextRenewal,
    },
  });
  if (o.json) console.log(JSON.stringify(r, null, 2));
  else console.log(r.refused ? `grant pilot refused: ${r.refused}` : `grant pilot ${r.grantPilotId} ${r.ok ? "ok" : "incomplete"} · spent $${r.spentUsd.toFixed(4)} / cap $${r.maxUsd}${r.dir ? `\n  ${r.dir}/result.json` : ""}`);
  return r.ok ? 0 : 1;
}
