import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { loadConfig } from "../src/config.mjs";
import { globSafetyError } from "../src/gardener/deepsec-scoping.mjs";
import { acquireLock } from "../src/locks.mjs";
import {
  ALLOWED_MODEL_AUTH,
  assertCleanWorkspaceDir,
  assertCleanWorkspaceSubtree,
  assertLocalClaudeSubscriptionAuth,
  assertLocalCodexSubscriptionAuth,
  assertNoWorkspaceDotenv,
  buildDeepsecCommands,
  buildDeepsecGuardCandidates,
  changedFilesForDiff,
  checkClaudeSettingsOverrides,
  checkDeepsecSetup,
  checkDeepsecTemplates,
  checkDeepsecWorkspacePackage,
  checkLocalClaudeSubscriptionAuth,
  checkLocalCodexSubscriptionAuth,
  cleanDeepsecEnv,
  deepsecProjectId,
  deepsecSettings,
  deepsecStatus,
  ensureDeepsecWorkspace,
  filterDeepsecEligiblePaths,
  isDeepsecEligiblePath,
  isDirectFindingsExit,
  isResolvedDeepsecItem,
  loadRepoMatchers,
  loadRepoScope,
  listFilesInRepo,
  matchesPriorityPattern,
  normalizeDeepsecFindings,
  parseDurationMs,
  parseSharedMatchersTs,
  partitionDeepsecFindings,
  preflightRepoMatches,
  reconcileDeepsecCandidates,
  renderDeepsecBriefMarkdown,
  resolveDeepsecTargets,
  runDeepsecPreflight,
  runDeepsecSweep,
  snapshotDeepsecProcessedFiles,
  sortFilesByPriority,
  toDeepsecPriorityPrefixes,
  detectProcessedFilesForRun,
} from "../src/gardener/deepsec.mjs";
import { gardenerMain, gardenerRefusal } from "../src/gardener/index.mjs";
import { collectDeepsecFindings } from "../src/guards/collect.mjs";
import { loadGuardJson } from "../src/guards/approvals.mjs";
import { collectNight, dayWindow, readDeepsecFindings } from "../src/lessons/collect.mjs";
import { renderDigest } from "../src/lessons/distill.mjs";

function makeTempDir(prefix = "oracle-deepsec-test-") {
  return realpathSync(mkdtempSync(join(tmpdir(), prefix)));
}

const OK_CLAUDE_AUTH = () => ({ ok: true, mode: "claude.ai", subscriptionType: "max", detail: "Logged in via claude.ai (max)" });

function seedFakeDeepsecInstall(ws, { withBin = true } = {}) {
  if (withBin) {
    const binDir = join(ws, "node_modules", ".bin");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, "deepsec"), "#!/bin/sh\nexit 0\n");
  }
  const pkgDir = join(ws, "node_modules", "deepsec");
  mkdirSync(join(pkgDir, "dist"), { recursive: true });
  writeFileSync(
    join(pkgDir, "package.json"),
    JSON.stringify({ name: "deepsec", version: "2.3.16", type: "module", exports: { ".": "./dist/cli.mjs", "./config": { import: "./dist/config.mjs" } } }) + "\n",
  );
  writeFileSync(join(pkgDir, "dist", "config.mjs"), "export function defineConfig(c) { return c; }\n");
}

test("deepsecSettings enforces local auth, claude|codex agent, bounded concurrency, mode selection, and honest --max-cost-usd bounds", () => {
  const cfg = loadConfig();
  assert.throws(() => deepsecSettings(cfg, { modelAuth: "gateway" }), /--model-auth local/);
  assert.throws(() => deepsecSettings(cfg, { modelAuth: "direct" }), /--model-auth local/);
  assert.throws(() => deepsecSettings(cfg, { agent: "pi" }), /claude or codex/);
  assert.throws(() => deepsecSettings(cfg, { minSeverity: "BOGUS" }), /--min-severity/);
  assert.throws(() => deepsecSettings(cfg, { mode: "diff", maxCostUsd: 0.5 }), /--max-cost-usd is not supported/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", maxCostUsd: 5 }), /--max-cost-usd is not supported/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: 0.5 }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: "0.5" }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: "1.0" }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: "1e2" }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: 1.5 }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: 0 }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: -3 }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", limit: true }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", concurrency: 0.5 }), /invalid --concurrency/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", concurrency: "1.0" }), /invalid --concurrency/);
  assert.throws(() => buildDeepsecCommands({ mode: "full", projectId: "example-org--payments", repoDir: "/tmp/p", limit: 0.5, exportFile: "/tmp/e.json" }), /invalid --limit/);
  assert.throws(() => buildDeepsecCommands({ mode: "full", projectId: "example-org--payments", repoDir: "/tmp/p", limit: 0, exportFile: "/tmp/e.json" }), /invalid --limit/);
  assert.throws(() => deepsecSettings(cfg, { mode: "diff", reinvestigate: 20261122 }), /--reinvestigate is only supported in --full mode/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", reinvestigate: 0 }), /invalid --reinvestigate/);
  assert.throws(() => deepsecSettings(cfg, { mode: "full", reinvestigate: 0.5 }), /invalid --reinvestigate/);

  const sunday = new Date("2026-11-22T12:00:00Z"); // UTC day 0 = Sunday
  const nextSunday = new Date("2026-11-29T12:00:00Z");
  const monday = new Date("2026-11-23T12:00:00Z"); // UTC day 1 = Monday
  const sundayFull = deepsecSettings(cfg, {}, sunday);
  assert.equal(sundayFull.mode, "full");
  assert.equal(sundayFull.reinvestigateWave, 20261122);
  assert.equal(deepsecSettings(cfg, {}, nextSunday).reinvestigateWave, 20261129);
  assert.equal(deepsecSettings(cfg, { mode: "full", reinvestigate: false }, sunday).reinvestigateWave, null);
  assert.equal(deepsecSettings(cfg, {}, monday).mode, "diff");
  assert.equal(deepsecSettings(cfg, {}, monday).reinvestigateWave, null);
  assert.equal(deepsecSettings(cfg, { mode: "diff" }, sunday).mode, "diff");

  const s = deepsecSettings(cfg, { agent: "codex", concurrency: 99, repos: ["payments", "example-org/commerce"], maxDuration: "15m" }, monday);
  assert.equal(s.modelAuth, ALLOWED_MODEL_AUTH);
  assert.equal(s.agent, "codex");
  assert.equal(s.concurrency, 4);
  assert.deepEqual(s.repos, ["example-org/payments", "example-org/commerce"]);
  assert.equal(s.maxDurationMs, 15 * 60_000);
  assert.equal(parseDurationMs("2h"), 2 * 3_600_000);
  assert.equal(parseDurationMs("45s"), 45_000);

  // Status/upgrade inspection with enforceExecutionCaps=false still tolerates legacy maxCostUsd in config.
  const statusCompat = deepsecSettings({ deepsec: { maxCostUsd: 7.5 } }, { enforceExecutionCaps: false }, monday);
  assert.equal(statusCompat.maxCostUsd, 7.5);
});

test("cleanDeepsecEnv strips provider, gateway, auth/base-url, dotenv, and 1Password secrets", () => {
  const cleaned = cleanDeepsecEnv({
    PATH: "/usr/bin",
    HOME: "/tmp/home",
    ANTHROPIC_API_KEY: "sk-ant-secret",
    ANTHROPIC_AUTH_TOKEN: "auth-tok-secret",
    ANTHROPIC_BASE_URL: "https://proxy.example",
    CLAUDE_CODE_OAUTH_TOKEN: "oauth-secret",
    CLAUDE_CODE_USE_BEDROCK: "1",
    CLAUDE_CODE_USE_VERTEX: "1",
    CLAUDE_CODE_USE_FOUNDRY: "1",
    CLAUDE_CONFIG_DIR: "/tmp/alt-claude",
    OPENAI_API_KEY: "sk-openai-secret",
    OPENAI_BASE_URL: "https://openai-proxy.example",
    GEMINI_API_KEY: "AIza-secret",
    AI_GATEWAY_API_KEY: "vck-secret",
    VERCEL_AI_GATEWAY_KEY: "vck-secret-2",
    VERCEL_OIDC_TOKEN: "oidc-secret",
    CODEX_HOME: "/tmp/custom-codex",
    DOTENV_KEY: "dotenv://:key_secret@dotenv.org/vault/.env.vault",
    OP_SERVICE_ACCOUNT_TOKEN: "ops_secret",
    OP_SESSION_myacct: "session-secret",
    TYPESAFE_API_KEY: "ts-secret",
  });
  assert.equal(cleaned.PATH, "/usr/bin");
  assert.equal(cleaned.DEEPSEC_MODEL_AUTH, "local");
  for (const k of [
    "ANTHROPIC_API_KEY",
    "ANTHROPIC_AUTH_TOKEN",
    "ANTHROPIC_BASE_URL",
    "CLAUDE_CODE_OAUTH_TOKEN",
    "CLAUDE_CODE_USE_BEDROCK",
    "CLAUDE_CODE_USE_VERTEX",
    "CLAUDE_CODE_USE_FOUNDRY",
    "CLAUDE_CONFIG_DIR",
    "OPENAI_API_KEY",
    "OPENAI_BASE_URL",
    "GEMINI_API_KEY",
    "AI_GATEWAY_API_KEY",
    "VERCEL_AI_GATEWAY_KEY",
    "VERCEL_OIDC_TOKEN",
    "CODEX_HOME",
    "DOTENV_KEY",
    "OP_SERVICE_ACCOUNT_TOKEN",
    "OP_SESSION_myacct",
    "TYPESAFE_API_KEY",
  ]) {
    assert.equal(cleaned[k], undefined, `${k} must be stripped`);
  }
});

test("assertCleanWorkspaceDir rejects workspaces inside reposRoot/product repo including nonexistent paths beneath symlinks and dangling symlinks", () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const repoDir = join(reposRoot, "example-org", "payments");
    const safeWs = join(dir, "_machine-runs", "oracle-deepsec");
    mkdirSync(repoDir, { recursive: true });

    // Direct lexical containment inside repo or reposRoot.
    assert.throws(() => assertCleanWorkspaceDir(join(repoDir, ".deepsec"), { reposRoot, targets: [{ repoDir }] }), /must not live inside/);
    assert.throws(() => assertCleanWorkspaceDir(join(reposRoot, "deepsec-ws"), { reposRoot, targets: [{ repoDir }] }), /must not live inside repos root/);

    // Nonexistent workspace beneath a symlink pointing to a product checkout (ClawSweeper security boundary regression).
    const repoLink = join(dir, "deepsec-link");
    symlinkSync(repoDir, repoLink);
    const escapedChild = join(repoLink, "new-workspace");
    assert.throws(
      () => assertCleanWorkspaceDir(escapedChild, { reposRoot, targets: [{ repoDir }] }),
      /must not live inside/,
    );
    assert.equal(existsSync(join(repoDir, "new-workspace")), false, "no directory may be created inside product repo");

    // Workspace itself being a symlink or traversing a dangling symlink must fail closed.
    assert.throws(() => assertCleanWorkspaceDir(repoLink, { reposRoot, targets: [{ repoDir }] }), /must not be a symlink/);
    const danglingLink = join(dir, "dangling-link");
    symlinkSync(join(repoDir, "does-not-exist"), danglingLink);
    assert.throws(() => assertCleanWorkspaceDir(join(danglingLink, "ws"), { reposRoot, targets: [{ repoDir }] }), /dangling symlink/);

    assert.equal(assertCleanWorkspaceDir(safeWs, { reposRoot, targets: [{ repoDir }] }), safeWs);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ensureDeepsecWorkspace namespaces project IDs by owner, isolates cross-org repos, rejects conflicting registrations, and preserves INFO.md", () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    const otherPaymentsDir = join(reposRoot, "other-org", "payments");
    const commerceDir = join(reposRoot, "example-org", "commerce");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(otherPaymentsDir, ".git"), { recursive: true });
    mkdirSync(join(commerceDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");

    // Owner-qualified project IDs prevent collisions across orgs (including `--` disambiguation).
    assert.equal(deepsecProjectId("example-org/payments"), "example-org--payments");
    assert.equal(deepsecProjectId("other-org/payments"), "other-org--payments");
    assert.notEqual(deepsecProjectId("a--b/c"), deepsecProjectId("a/b--c"));

    const targets = resolveDeepsecTargets({
      repos: ["example-org/payments", "other-org/payments", "example-org/commerce"],
      reposRoot,
    });
    assert.deepEqual(targets.map((t) => t.id), ["example-org--payments", "other-org--payments", "example-org--commerce"]);

    const dry = ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets, dryRun: true });
    assert.equal(dry.wouldCopyMatchers, true);
    // Only example-org repos receive example-org threat-model templates; other-org/payments must NOT inherit example-org/payments INFO.md.
    assert.deepEqual(dry.wouldSeedInfo, ["example-org--payments", "example-org--commerce"]);
    assert.equal(existsSync(ws), false);

    const res = ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets, agent: "codex", thinkingLevel: "xhigh" });
    assert.equal(res.copiedMatchers, true);
    assert.deepEqual(res.seededInfo, ["example-org--payments", "example-org--commerce"]);
    assert.equal(existsSync(join(ws, "generated-matchers.ts")), true);
    assert.equal(existsSync(join(ws, "data", "example-org--payments", "INFO.md")), true);
    assert.equal(existsSync(join(ws, "data", "other-org--payments", "INFO.md")), false);
    assert.equal(existsSync(join(ws, "deepsec.config.ts")), true);
    const cfgTs = readFileSync(join(ws, "deepsec.config.ts"), "utf8");
    assert.match(cfgTs, /"mode":"local","provider":"local"/);
    assert.match(cfgTs, /defaultAgent: "codex"/);
    assert.equal(existsSync(join(paymentsDir, ".deepsec")), false);
    assert.equal(existsSync(join(paymentsDir, "INFO.md")), false);

    // Existing INFO.md AND other registered projects are preserved when running a single-repo subset.
    writeFileSync(join(ws, "data", "example-org--payments", "INFO.md"), "# custom threat model\n");
    const second = ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: [targets[0]] });
    assert.deepEqual(second.seededInfo, []);
    assert.equal(second.projectCount, 3, "single-repo run preserves existing commerce and other-org registrations");
    assert.equal(readFileSync(join(ws, "data", "example-org--payments", "INFO.md"), "utf8"), "# custom threat model\n");
    assert.match(readFileSync(join(ws, "deepsec.config.ts"), "utf8"), /id: "example-org--commerce"/);

    // Conflicting registration of the same project ID to a different repo root must fail closed.
    assert.throws(
      () => ensureDeepsecWorkspace({
        workspaceDir: ws,
        reposRoot,
        targets: [{ repo: "example-org/payments", owner: "example-org", name: "payments", id: "example-org--payments", repoDir: otherPaymentsDir, exists: true }],
      }),
      /already registered to/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDeepsecCommands constructs diff, full, and cost-capped setup pipelines and disambiguates exit 1", () => {
  const diffCmds = buildDeepsecCommands({
    mode: "diff",
    projectId: "payments",
    repoDir: "/tmp/repos/example-org/payments",
    agent: "claude",
    concurrency: 3,
    diffRef: "main",
    minSeverity: "MEDIUM",
    exportFile: "/tmp/ws/exports/payments.json",
  });
  assert.deepEqual(diffCmds.map((c) => c.step), ["process", "revalidate", "report", "export"]);
  assert.equal(diffCmds[0].args[diffCmds[0].args.indexOf("--diff") + 1], "main");
  assert.equal(diffCmds[0].allowDirectFindingsExitOne, true);
  assert.ok(diffCmds[1].args.includes("--min-severity"));
  assert.ok(diffCmds[1].args.includes("MEDIUM"));

  // Direct-mode exit 1 disambiguation: real batch errors vs findings discovered,
  // including real DeepSec 2.3.16 ANSI summary blocks preceded by agent tool search logs.
  assert.equal(isDirectFindingsExit({ stdout: "2 new finding(s) — exiting 1", stderr: "" }), true);
  assert.equal(
    isDirectFindingsExit({
      stdout: [
        "\x1b[1mBatch 1/1\x1b[0m: Investigating src/webhook.ts",
        "  \x1b[36m  tool:\x1b[0m Grep pattern=\"Error:|ENOENT|TypeError:|quota exhausted\" path=\"src/\"",
        "  \x1b[36m  tool:\x1b[0m Bash command=\"rg 'unknown option' src/\"",
        "\x1b[32mProcessing complete.\x1b[0m Run: \x1b[1mrun-abc\x1b[0m",
        "  Analyses: 1",
        "  Findings: 2",
        "",
        "\x1b[31m2 new finding(s) — exiting 1\x1b[0m",
      ].join("\n"),
      stderr: "",
    }),
    true,
  );
  assert.equal(
    isDirectFindingsExit({
      stdout: [
        "\x1b[32mProcessing complete.\x1b[0m Run: \x1b[1mrun-err\x1b[0m",
        "  Analyses: 2",
        "  Findings: 1",
        "  \x1b[31mErrored batches: 1\x1b[0m",
        "",
        "\x1b[31m1 batch(es) errored — exiting 1 (agent failure, not a clean review).\x1b[0m",
      ].join("\n"),
      stderr: "",
    }),
    false,
  );
  assert.equal(
    isDirectFindingsExit({
      stdout: [
        "Processing complete. Run: run-quota",
        "  Analyses: 1",
        "  Findings: 1",
        "",
        "\x1b[31m\x1b[1m✘ Stopped: Claude subscription exhausted\x1b[0m",
      ].join("\n"),
      stderr: "",
    }),
    false,
  );
  assert.equal(isDirectFindingsExit({ stdout: "1 batch(es) errored — exiting 1", stderr: "" }), false);
  assert.equal(isDirectFindingsExit({ stdout: "Findings: 1\nErrored batches: 1", stderr: "" }), false);
  assert.equal(isDirectFindingsExit({ stdout: "", stderr: "Error: unknown option '--bad'" }), false);
  assert.equal(
    isDirectFindingsExit({
      stdout: "  tool: Grep pattern=\"1 new finding(s) — exiting 1\"\n1 new finding(s) — exiting 1",
      stderr: "Error: ENOENT: no such file or directory",
    }),
    false,
  );

  // --max-cost-usd fails closed because DeepSec 2.3.16 cannot enforce an end-to-end cost cap across setup/process/revalidate.
  assert.throws(
    () => buildDeepsecCommands({
      mode: "full",
      projectId: "example-org--payments",
      repoDir: "/tmp/repos/example-org/payments",
      agent: "claude",
      maxCostUsd: 2.5,
      exportFile: "/tmp/ws/exports/example-org--payments.json",
    }),
    /--max-cost-usd is not supported/,
  );

  const fullLimit = buildDeepsecCommands({
    mode: "full",
    projectId: "commerce",
    repoDir: "/tmp/repos/example-org/commerce",
    agent: "codex",
    limit: 20,
    revalidate: false,
    report: false,
    exportFile: "/tmp/ws/exports/commerce.json",
  });
  assert.deepEqual(fullLimit.map((c) => c.step), ["scan", "process", "export"]);
  assert.equal(fullLimit[1].args[fullLimit[1].args.indexOf("--limit") + 1], "20");
});

test("runDeepsecSweep acquires lock BEFORE mutating shared workspace config or matchers", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    const lockFile = join(dir, "state", "deepsec.lock");
    mkdirSync(ws, { recursive: true });
    const sentinelConfig = "// active sweep config\n";
    writeFileSync(join(ws, "deepsec.config.ts"), sentinelConfig);

    const held = acquireLock({ file: lockFile });
    assert.ok(held.release);
    try {
      const res = await runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        syncMatchers: true,
        deps: { reposRoot, lockFile },
      });
      assert.equal(res.ok, false);
      assert.equal(res.locked, true);
      assert.equal(readFileSync(join(ws, "deepsec.config.ts"), "utf8"), sentinelConfig, "locked invocation must not rewrite workspace config");
      assert.equal(existsSync(join(ws, "generated-matchers.ts")), false, "locked invocation must not write matchers");
    } finally {
      held.release();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runDeepsecSweep preserves existing findings on no-diff, diff-unavailable, and untouched files; uses resolved fallback diff ref; feeds Flint", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    const commerceDir = join(reposRoot, "example-org", "commerce");
    const shipDir = join(reposRoot, "example-org", "ship");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(paymentsDir, "src", "authorize-net"), { recursive: true });
    writeFileSync(join(paymentsDir, "src", "authorize-net", "webhook.ts"), "export const hook = () => true;\n");
    mkdirSync(join(commerceDir, ".git"), { recursive: true });
    mkdirSync(join(shipDir, ".git"), { recursive: true });

    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    const stateFile = join(dir, "state", "deepsec-last.json");
    const findingsFile = join(dir, "state", "deepsec-findings.json");
    const lockFile = join(dir, "state", "deepsec.lock");
    const candidatesDir = join(dir, "state", "candidates");
    const runsDir = join(dir, "runs");
    seedFakeDeepsecInstall(ws);

    // Pre-seed unresolved findings from an earlier full sweep across all three repos + untouched file in payments.
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(findingsFile, JSON.stringify({
      version: 1,
      findings: [
        { id: "deepsec:payments:untouched:111", repo: "example-org/payments", projectId: "payments", severity: "HIGH", vulnSlug: "untouched-bug", filePath: "src/authorize-net/checkout.ts", discoveredAt: "2026-11-20T00:00:00Z" },
        { id: "deepsec:payments:fixed-on-diff:222", repo: "example-org/payments", projectId: "payments", severity: "MEDIUM", vulnSlug: "old-webhook-bug", filePath: "src/authorize-net/webhook.ts", discoveredAt: "2026-11-20T00:00:00Z" },
        { id: "deepsec:commerce:order-scan:333", repo: "example-org/commerce", projectId: "commerce", severity: "HIGH_BUG", vulnSlug: "scan-limit", filePath: "src/features/orders/store.ts", discoveredAt: "2026-11-20T00:00:00Z" },
        { id: "deepsec:ship:ssrf:444", repo: "example-org/ship", projectId: "ship", severity: "HIGH", vulnSlug: "ssrf", filePath: "src/webhook.ts", discoveredAt: "2026-11-20T00:00:00Z" },
      ],
    }));

    const calls = [];
    const runnerFn = (_bin, args, opts) => {
      calls.push({ args, env: opts.env });
      const step = args[0];
      if (step === "process") {
        return { status: 1, stdout: "1 new finding(s) — exiting 1", stderr: "" };
      }
      if (step === "export") {
        const outIdx = args.indexOf("--out");
        const outFile = args[outIdx + 1];
        writeFileSync(outFile, JSON.stringify([
          {
            title: "[HIGH] Webhook payload mismatch leaks ANTHROPIC_API_KEY=sk-ant-1234567890",
            description: "## Finding\nExtracts transId instead of payload.id.\n\n## Recommendation\nRead payload.id and filter eventType.",
            severity: "HIGH",
            metadata: {
              projectId: "payments",
              filePath: "src/authorize-net/webhook.ts",
              lineNumbers: [42, 43],
              severity: "HIGH",
              vulnSlug: "event-handler-mismatch",
              confidence: "high",
              discoveredAt: "2026-11-22T18:00:00Z",
              runId: "run-1",
            },
          },
        ]));
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };

    const now = new Date("2026-11-22T20:00:00Z");
    const res = await runDeepsecSweep({
      cfg: { deepsec: { enabled: false, agent: "claude", repos: ["example-org/payments", "example-org/commerce", "example-org/ship", "example-org/accounts"] } },
      now,
      mode: "diff",
      diffRef: "origin/main",
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile,
        findingsFile,
        lockFile,
        candidatesDir,
        runsDir,
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn,
        newId: () => "20261122-200000-test",
        changedFilesForDiff: ({ repoDir }) => {
          if (repoDir === paymentsDir) {
            // Fallback ref `main` (missing `origin/main`) MUST be forwarded to `deepsec process --diff main`.
            return { available: true, hasChanges: true, files: ["src/authorize-net/webhook.ts"], refUsed: "main", reason: "changed_files" };
          }
          if (repoDir === commerceDir) {
            return { available: true, hasChanges: false, files: [], refUsed: "origin/main", reason: "no_diff" };
          }
          // `ship` has no base ref: must be marked diff_unavailable (skipped), NOT clean_no_diff, and keep its stored finding.
          return { available: false, hasChanges: false, files: [], refUsed: null, reason: "no_base_ref" };
        },
      },
    });

    // Because `example-org/ship` was diff_unavailable (no_base_ref), overall sweep is incomplete (ok: false)
    // while findings from swept repos still persist and feed Flint cleanly.
    assert.equal(res.ok, false);
    assert.equal(res.status, "incomplete");
    assert.match(res.why, /example-org\/ship \(no_base_ref\)/);
    assert.equal(res.reposSwept, 2); // payments (ok) + commerce (clean_no_diff); ship is diff_unavailable
    assert.equal(res.findingsCount, 1);
    assert.equal(calls.map((c) => c.args[0]).join(","), "process,revalidate,report,export");
    // Verify fallback ref `main` was used in real sweep (not `origin/main`).
    assert.equal(calls[0].args[calls[0].args.indexOf("--diff") + 1], "main");
    assert.equal(calls[0].env.DEEPSEC_MODEL_AUTH, "local");
    assert.equal(calls[0].env.ANTHROPIC_API_KEY, undefined);

    // Verify ship is recorded as diff_unavailable + skippedRepos.
    const shipRes = res.repoResults.find((r) => r.repo === "example-org/ship");
    assert.equal(shipRes.status, "diff_unavailable");
    assert.ok(res.skippedRepos.some((s) => s.repo === "example-org/ship" && s.reason === "no_base_ref"));

    // Verify retention:
    // - payments/checkout.ts (untouched file) KEPT
    // - payments/webhook.ts old finding REPLACED by new finding
    // - commerce (no_diff) KEPT
    // - ship (diff_unavailable) KEPT
    const stored = JSON.parse(readFileSync(findingsFile, "utf8"));
    const ids = new Set(stored.findings.map((f) => f.id));
    assert.equal(ids.has("deepsec:payments:untouched:111"), true, "untouched file in diff repo preserved");
    assert.equal(ids.has("deepsec:payments:fixed-on-diff:222"), false, "changed file old finding replaced");
    assert.equal(ids.has("deepsec:commerce:order-scan:333"), true, "no-diff repo finding preserved");
    assert.equal(ids.has("deepsec:ship:ssrf:444"), true, "diff-unavailable repo finding preserved");
    assert.equal(stored.findings.length, 4);

    // Secrets scrubbed before persisting findings or candidates.
    const payFinding = stored.findings.find((f) => f.vulnSlug === "event-handler-mismatch");
    assert.ok(payFinding);
    assert.equal(payFinding.title.includes("sk-ant-1234567890"), false);
    assert.match(payFinding.title, /\[REDACTED/);

    // Brief written at $0; guard candidate compatible with `oracle fix --guard-json`.
    assert.equal(existsSync(join(res.briefDir, "brief.md")), true);
    const briefMeta = JSON.parse(readFileSync(join(res.briefDir, "meta.json"), "utf8"));
    assert.equal(briefMeta.costUsd, 0);
    assert.equal(briefMeta.lane, "deepsec");
    const loadedGuard = loadGuardJson(res.candidates[0].file);
    assert.equal(loadedGuard.repos[0], "example-org/payments");
    assert.equal(loadedGuard.priority, "P1");

    // Flint guards + lessons ingestion.
    const guardDocs = collectDeepsecFindings({ findingsFile });
    assert.equal(guardDocs.length, 4);
    assert.equal(guardDocs[0].kind, "deepsec");

    const win = dayWindow(now, "2026-11-22");
    const night = collectNight(win, {
      briefs: [],
      ledger: [],
      seen: {},
      previouslySeen: [],
      verdicts: [],
      threads: [],
      deepsec: stored.findings,
    });
    assert.equal(night.empty, false);
    assert.equal(night.counts.deepsec, 1);
    const digestText = renderDigest(night);
    assert.match(digestText, /deepsec 1/);
    assert.match(digestText, /## DeepSec findings/);
    assert.match(digestText, /example-org\/payments/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("failed sweeps publish failure verdict with failed step and next action, never clean across 0 repo(s)", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(paymentsDir, "src"), { recursive: true });
    writeFileSync(join(paymentsDir, "src", "a.ts"), "export const a = 1;\n");
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const res = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261122-210000-fail",
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/a.ts"], refUsed: "origin/main", reason: "changed_files" }),
        // Direct mode exits 1 with batch error -> must fail, NOT be treated as findings found.
        runnerFn: () => ({ status: 1, stdout: "1 batch(es) errored — exiting 1", stderr: "" }),
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.status, "partial_failure");
    const briefMd = readFileSync(join(res.briefDir, "brief.md"), "utf8");
    assert.doesNotMatch(briefMd, /clean across 0 repo/);
    assert.match(briefMd, /failed on 1\/1 repo\(s\)/);
    assert.match(briefMd, /FAILED \(1\):/);
    assert.match(briefMd, /process failed/);
    assert.match(briefMd, /oracle deepsec --repo example-org\/payments --mode diff/);

    // Pure renderer also never labels all-skipped sweeps as clean.
    const allSkippedMd = renderDeepsecBriefMarkdown({
      settings: { mode: "diff", agent: "claude" },
      repoResults: [{ repo: "example-org/ship", status: "diff_unavailable", reason: "no_base_ref" }],
      findings: [],
      candidates: [],
      skippedRepos: [{ repo: "example-org/ship", reason: "no_base_ref" }],
    });
    assert.doesNotMatch(allSkippedMd, /\bclean across\b/);
    assert.match(allSkippedMd, /incomplete — 0 repo\(s\) swept/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--max-cost-usd fails closed before spawning deepsec, and DEEPSEC_BIN resolves from caller env while staying stripped from child env", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    // Place deepsec binary ONLY at an external DEEPSEC_BIN path (NOT inside ws/node_modules/.bin and NOT on PATH).
    const externalBinDir = join(dir, "custom-bin");
    mkdirSync(externalBinDir, { recursive: true });
    const customBin = join(externalBinDir, "deepsec-custom");
    writeFileSync(customBin, "#!/bin/sh\nexit 0\n");

    let spawned = false;
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
        mode: "full",
        maxCostUsd: 1.5,
        workspaceDir: ws,
        deps: {
          reposRoot,
          env: { PATH: "/nonexistent", HOME: dir, DEEPSEC_BIN: customBin },
          verifyAgentAuth: OK_CLAUDE_AUTH,
          runnerFn: () => { spawned = true; return { status: 0, stdout: "", stderr: "" }; },
        },
      }),
      /--max-cost-usd is not supported/,
    );
    assert.equal(spawned, false, "unenforceable --max-cost-usd must fail closed before spawning deepsec");

    // Dry-run reports binaryAvailable=true via DEEPSEC_BIN but workspacePackageAvailable=false until deepsec is installed in the workspace.
    const callerEnv = { PATH: "/nonexistent", HOME: dir, DEEPSEC_BIN: customBin, OPENAI_API_KEY: "sk-strip-me" };
    const dryMissingPkg = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      mode: "full",
      workspaceDir: ws,
      dryRun: true,
      deps: { reposRoot, env: callerEnv, verifyAgentAuth: OK_CLAUDE_AUTH },
    });
    assert.equal(dryMissingPkg.binaryAvailable, true);
    assert.equal(dryMissingPkg.binaryPath, customBin);
    assert.equal(dryMissingPkg.workspacePackageAvailable, false);
    assert.equal(checkDeepsecWorkspacePackage(ws).ok, false);

    // Live sweep with external DEEPSEC_BIN but missing workspace deepsec/config MUST fail closed before spawning deepsec.
    let spawnedWithoutPkg = false;
    const missingPkgRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        env: callerEnv,
        stateFile: join(dir, "state", "last-missing-pkg.json"),
        findingsFile: join(dir, "state", "findings-missing-pkg.json"),
        lockFile: join(dir, "state", "lock-missing-pkg"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: () => { spawnedWithoutPkg = true; return { status: 0, stdout: "", stderr: "" }; },
      },
    });
    assert.equal(missingPkgRes.ok, false);
    assert.equal(missingPkgRes.status, "deepsec_package_missing");
    assert.match(missingPkgRes.why, /deepsec\/config/);
    assert.equal(spawnedWithoutPkg, false, "external DEEPSEC_BIN must never run silently without resolvable workspace deepsec/config");

    // Once workspace has resolvable deepsec/config (still without workspace .bin/deepsec), DEEPSEC_BIN runs cleanly with sanitized child env.
    seedFakeDeepsecInstall(ws, { withBin: false });
    assert.equal(checkDeepsecWorkspacePackage(ws).ok, true);
    const seenRuns = [];
    const live = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        env: callerEnv,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261122-213000-bin",
        runnerFn: (bin, args, opts) => {
          seenRuns.push({ bin, step: args[0], env: opts.env });
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(live.ok, true);
    assert.equal(seenRuns[0].bin, customBin, "live sweep must invoke the DEEPSEC_BIN executable");
    assert.equal(seenRuns[0].env.DEEPSEC_BIN, undefined, "sanitized child env must not leak DEEPSEC_BIN");
    assert.equal(seenRuns[0].env.OPENAI_API_KEY, undefined, "sanitized child env must strip API keys");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("upgrade compatibility: pre-existing Gardener/Flint/DeepSec persisted state files load cleanly after upgrade", async () => {
  const dir = makeTempDir();
  try {
    const legacyFindingsFile = join(dir, "deepsec-findings.json");
    assert.deepEqual(readDeepsecFindings(legacyFindingsFile), []);
    // Minimal legacy finding entry (no `normalizedSeverity` or `recommendation` fields).
    writeFileSync(legacyFindingsFile, JSON.stringify({
      findings: [{ id: "deepsec:payments:legacy:abc", repo: "example-org/payments", severity: "HIGH", vulnSlug: "legacy", location: "src/x.ts:1", title: "Legacy finding", discoveredAt: "2026-11-21T10:00:00Z" }],
    }));

    const status = deepsecStatus({
      cfg: { deepsec: { enabled: true, maxCostUsd: 5, workspaceDir: join(dir, "ws"), repos: ["example-org/payments"] } },
      stateFile: join(dir, "missing-deepsec-last.json"),
      findingsFile: legacyFindingsFile,
    });
    assert.equal(status.enabled, false, "legacy config cannot re-enable unattended runs");
    assert.equal(status.latest, null);
    assert.equal(status.storedFindingsCount, 1);

    // Flint collectors load minimal legacy findings cleanly and keep existing empty-deepsec counts shape.
    const docs = collectDeepsecFindings({ findingsFile: legacyFindingsFile });
    assert.equal(docs.length, 1);
    assert.equal(docs[0].id, "deepsec:payments:legacy:abc");

    const win = dayWindow(new Date("2026-11-21T23:00:00Z"), "2026-11-21");
    const nightWithoutDeepsec = collectNight(win, { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], threads: [] });
    assert.equal("deepsec" in nightWithoutDeepsec.counts, false);
    const nightWithLegacy = collectNight(win, { briefs: [], ledger: [], seen: {}, previouslySeen: [], verdicts: [], threads: [], deepsec: readDeepsecFindings(legacyFindingsFile) });
    assert.equal(nightWithLegacy.counts.deepsec, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("buildDeepsecGuardCandidates filters by severity and groups by repo and vulnSlug", () => {
  const findings = normalizeDeepsecFindings([
    { title: "High 1", description: "## Finding\nA\n## Recommendation\nFix A", severity: "HIGH", metadata: { filePath: "src/a.ts", lineNumbers: [10], vulnSlug: "auth-bypass", confidence: "high" } },
    { title: "High 2", description: "## Finding\nB\n## Recommendation\nFix B", severity: "MEDIUM", metadata: { filePath: "src/b.ts", lineNumbers: [20], vulnSlug: "auth-bypass", confidence: "medium" } },
    { title: "Low 1", description: "minor", severity: "LOW", metadata: { filePath: "src/c.ts", lineNumbers: [1], vulnSlug: "style", confidence: "low" } },
  ], { repo: "example-org/commerce", projectId: "commerce" });
  const cands = buildDeepsecGuardCandidates(findings, { date: "2026-11-22", minSeverity: "MEDIUM" });
  assert.equal(cands.length, 1);
  assert.equal(cands[0].recurrence, 2);
  assert.equal(cands[0].priority, "P1");
  assert.equal(cands[0].where, "src/a.ts; src/b.ts");
});

test("gardenerMain and CLI handle on-demand deepsec without creating state on dry-run", async () => {
  assert.match(gardenerRefusal({ lane: "deepsec" }), /never runs from the queue/);

  const dir = makeTempDir();
  try {
    const out = [];
    const code = await gardenerMain("deepsec", { "dry-run": true, diff: true, json: true }, (o, k) => o[k], {
      out: (m) => out.push(m),
      restArgs: [],
      cfg: { deepsec: { enabled: false, agent: "claude", workspaceDir: join(dir, "ws"), repos: ["example-org/payments"] } },
      deepsec: { reposRoot: join(dir, "repos"), resolveBin: () => ({ ok: false, bin: null, reason: "missing" }) },
    });
    assert.equal(code, 0);
    const parsed = JSON.parse(out.join("\n"));
    assert.equal(parsed.dryRun, true);
    assert.equal(parsed.mode, "diff");

    const oracleBin = fileURLToPath(new URL("../bin/oracle", import.meta.url));
    const cliRes = spawnSync(process.execPath, [oracleBin, "deepsec", "--dry-run", "--json"], {
      env: { PATH: process.env.PATH, HOME: dir, ORACLE_NO_PROMPT: "1" },
      encoding: "utf8",
    });
    assert.equal(cliRes.status, 0, cliRes.stderr);
    const cliJson = JSON.parse(cliRes.stdout);
    assert.equal(cliJson.dryRun, true);
    assert.equal(cliJson.modelAuth, "local");

    const st = deepsecStatus({ cfg: { deepsec: { workspaceDir: join(dir, "ws"), repos: ["example-org/payments"] } }, stateFile: join(dir, "none.json"), findingsFile: join(dir, "none2.json") });
    assert.equal(st.modelAuth, "local");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertNoWorkspaceDotenv and runDeepsecSweep refuse workspaces containing .env/.env.local before spawning deepsec", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    mkdirSync(ws, { recursive: true });
    seedFakeDeepsecInstall(ws);

    // Regular .env.local in workspace must fail closed on both dry-run and live sweep without invoking runnerFn.
    const dotenvLocal = join(ws, ".env.local");
    writeFileSync(dotenvLocal, "placeholder\n");
    assert.throws(() => assertNoWorkspaceDotenv(ws), /dotenv file\(s\) \(\.env\.local\)/);
    assert.throws(() => ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: [{ repo: "example-org/payments", id: "payments", repoDir: paymentsDir, exists: true }] }), /dotenv file/);

    let spawned = false;
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "diff",
        workspaceDir: ws,
        dryRun: true,
        deps: { reposRoot },
      }),
      /dotenv file\(s\) \(\.env\.local\)/,
    );
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          stateFile: join(dir, "state", "last.json"),
          findingsFile: join(dir, "state", "findings.json"),
          lockFile: join(dir, "state", "lock"),
          runnerFn: () => { spawned = true; return { status: 0, stdout: "", stderr: "" }; },
        },
      }),
      /dotenv file\(s\) \(\.env\.local\)/,
    );
    assert.equal(spawned, false, "deepsec must never spawn when workspace contains dotenv files");

    // Even a dangling symlink named .env must fail closed (stat-only detection).
    rmSync(dotenvLocal);
    symlinkSync(join(dir, "missing-secret-file"), join(ws, ".env"));
    assert.throws(() => assertNoWorkspaceDotenv(ws), /dotenv file\(s\) \(\.env\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("weekly --full sweeps pass bumped --reinvestigate wave markers so recurring sweeps re-investigate prior files", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const wavesSeen = [];
    const runnerFn = (_bin, args) => {
      if (args[0] === "process") {
        wavesSeen.push(args[args.indexOf("--reinvestigate") + 1]);
      }
      if (args[0] === "export") {
        writeFileSync(args[args.indexOf("--out") + 1], "[]");
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };

    const week1 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-22T06:00:00Z"),
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261122-060000-w1",
        runnerFn,
      },
    });
    const week2 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-29T06:00:00Z"),
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261129-060000-w2",
        runnerFn,
      },
    });

    assert.equal(week1.ok, true);
    assert.equal(week1.reinvestigateWave, 20261122);
    assert.equal(week2.ok, true);
    assert.equal(week2.reinvestigateWave, 20261129);
    assert.deepEqual(wavesSeen, ["20261122", "20261129"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--diff --limit pre-bounds files via --files-from, preserves findings on deferred files, and reports partial coverage honestly", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const findingsFile = join(dir, "state", "findings.json");
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(findingsFile, JSON.stringify({
      version: 1,
      findings: [
        { id: "deepsec:payments:file-a-old:1", repo: "example-org/payments", projectId: "payments", severity: "MEDIUM", vulnSlug: "old-a", filePath: "src/a.ts", discoveredAt: "2026-11-20T00:00:00Z" },
        { id: "deepsec:payments:file-b-keep:2", repo: "example-org/payments", projectId: "payments", severity: "HIGH", vulnSlug: "keep-b", filePath: "src/b.ts", discoveredAt: "2026-11-20T00:00:00Z" },
        { id: "deepsec:payments:file-c-keep:3", repo: "example-org/payments", projectId: "payments", severity: "HIGH", vulnSlug: "keep-c", filePath: "src/c.ts", discoveredAt: "2026-11-20T00:00:00Z" },
      ],
    }));

    const diffMock = () => ({ available: true, hasChanges: true, files: ["src/c.ts", "src/a.ts", "src/b.ts"], refUsed: "origin/main", reason: "changed_files" });
    mkdirSync(join(paymentsDir, "src"), { recursive: true });
    writeFileSync(join(paymentsDir, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(paymentsDir, "src", "b.ts"), "export const b = 2;\n");
    writeFileSync(join(paymentsDir, "src", "c.ts"), "export const c = 3;\n");

    // Dry-run plans --files-from and counts without writing the manifest.
    const dry = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      dryRun: true,
      deps: { reposRoot, verifyAgentAuth: OK_CLAUDE_AUTH, changedFilesForDiff: diffMock },
    });
    assert.equal(dry.targets[0].selectedFilesCount, 1);
    assert.equal(dry.targets[0].excludedByLimitCount, 2);
    assert.ok(dry.targets[0].commands[0].args.includes("--files-from"));
    assert.equal(dry.targets[0].commands[0].args.includes("--diff"), false);
    assert.equal(dry.targets[0].commands[0].args.includes("--limit"), false);
    assert.ok(dry.targets[0].commands[1].args.includes("--force"));
    assert.ok(dry.targets[0].commands[1].args.includes("--manifest"));
    assert.equal(existsSync(join(ws, "exports", "example-org--payments-2026-11-23-diff-files.txt")), false);
    assert.equal(existsSync(join(ws, "exports", "example-org--payments-2026-11-23-revalidate-files.json")), false);

    // Real run writes deterministic 1-file manifest, runs --files-from without --diff/--limit, and preserves src/b.ts + src/c.ts findings.
    const calls = [];
    const res = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile,
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-120000-lim",
        changedFilesForDiff: diffMock,
        runnerFn: (_bin, args) => {
          calls.push(args);
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], "[]");
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    assert.equal(res.ok, true);
    const processArgs = calls[0];
    assert.equal(processArgs[0], "process");
    assert.equal(processArgs.includes("--diff"), false, "direct --files-from must not also pass --diff");
    assert.equal(processArgs.includes("--limit"), false, "direct process must enforce --limit via --files-from");
    const manifestPath = processArgs[processArgs.indexOf("--files-from") + 1];
    assert.equal(readFileSync(manifestPath, "utf8"), "src/a.ts\n");
    // Revalidate forces re-verification scoped to the swept diff files manifest and honors --limit 1.
    const revalidateArgs = calls[1];
    assert.equal(revalidateArgs[0], "revalidate");
    assert.equal(revalidateArgs[revalidateArgs.indexOf("--limit") + 1], "1");
    assert.ok(revalidateArgs.includes("--force"), "revalidate must pass --force so fixed findings are re-verified");
    const revalidateManifestPath = revalidateArgs[revalidateArgs.indexOf("--manifest") + 1];
    assert.deepEqual(JSON.parse(readFileSync(revalidateManifestPath, "utf8")), ["src/a.ts"]);

    // Stored findings: old src/a.ts finding was swept clean and dropped; deferred src/b.ts and src/c.ts findings preserved!
    const stored = JSON.parse(readFileSync(findingsFile, "utf8"));
    const storedIds = new Set(stored.findings.map((f) => f.id));
    assert.equal(storedIds.has("deepsec:payments:file-a-old:1"), false);
    assert.equal(storedIds.has("deepsec:payments:file-b-keep:2"), true);
    assert.equal(storedIds.has("deepsec:payments:file-c-keep:3"), true);

    // Brief reports partial coverage + deferred file count, never clean.
    const briefMd = readFileSync(join(res.briefDir, "brief.md"), "utf8");
    assert.doesNotMatch(briefMd, /\bclean across\b/);
    assert.match(briefMd, /2 changed file\(s\) deferred by --limit 1/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkLocalCodexSubscriptionAuth and runDeepsecSweep reject cached API-key or unverified Codex auth before spawning deepsec", async () => {
  const dir = makeTempDir();
  try {
    // Direct unit checks of checkLocalCodexSubscriptionAuth without touching real ~/.codex.
    const seen = [];
    const okAuth = checkLocalCodexSubscriptionAuth({
      env: { PATH: "/usr/bin", HOME: dir, OPENAI_API_KEY: "sk-must-not-forward" },
      spawnFn: (bin, args, opts) => {
        seen.push({ bin, args, env: opts.env });
        return { status: 0, stdout: "", stderr: "Logged in using ChatGPT\n" };
      },
    });
    assert.equal(okAuth.ok, true);
    assert.equal(okAuth.mode, "chatgpt");
    assert.equal(seen[0].env.CODEX_HOME, join(dir, ".codex"));
    assert.equal(seen[0].env.OPENAI_API_KEY, undefined);
    assert.deepEqual(seen[0].args, ["-c", 'cli_auth_credentials_store="file"', "login", "status"]);

    const apiKeyAuth = checkLocalCodexSubscriptionAuth({
      env: { PATH: "/usr/bin", HOME: dir },
      spawnFn: () => ({ status: 0, stdout: "", stderr: "Logged in using an API key - ***\n" }),
    });
    assert.equal(apiKeyAuth.ok, false);
    assert.equal(apiKeyAuth.mode, "api_key");
    assert.throws(
      () => assertLocalCodexSubscriptionAuth({
        env: { PATH: "/usr/bin", HOME: dir },
        spawnFn: () => ({ status: 0, stdout: "", stderr: "Logged in using an API key - ***\n" }),
      }),
      /API-key authentication/,
    );

    const notLoggedIn = checkLocalCodexSubscriptionAuth({
      env: { PATH: "/usr/bin", HOME: dir },
      spawnFn: () => ({ status: 1, stdout: "", stderr: "Not logged in\n" }),
    });
    assert.equal(notLoggedIn.ok, false);
    assert.equal(notLoggedIn.mode, "not_logged_in");

    const missingBin = checkLocalCodexSubscriptionAuth({
      env: { PATH: "/usr/bin", HOME: dir },
      spawnFn: () => ({ status: null, error: Object.assign(new Error("not found"), { code: "ENOENT" }) }),
    });
    assert.equal(missingBin.ok, false);
    assert.equal(missingBin.mode, "unverified");

    const noHome = checkLocalCodexSubscriptionAuth({ env: { PATH: "/usr/bin" } });
    assert.equal(noHome.ok, false);
    assert.match(noHome.reason, /HOME is unset/);

    // End-to-end runDeepsecSweep with agent=codex rejects cached API-key login on both dry-run and live before spawning deepsec.
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    let deepsecSpawned = false;
    const apiKeySpawn = () => ({ status: 0, stdout: "", stderr: "Logged in using an API key - ***\n" });
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "diff",
        workspaceDir: ws,
        dryRun: true,
        deps: { reposRoot, env: { PATH: "/usr/bin", HOME: dir }, spawnFn: apiKeySpawn },
      }),
      /API-key authentication/,
    );
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          env: { PATH: "/usr/bin", HOME: dir },
          stateFile: join(dir, "state", "last.json"),
          findingsFile: join(dir, "state", "findings.json"),
          lockFile: join(dir, "state", "lock"),
          spawnFn: apiKeySpawn,
          runnerFn: () => { deepsecSpawned = true; return { status: 0, stdout: "", stderr: "" }; },
        },
      }),
      /API-key authentication/,
    );
    assert.equal(deepsecSpawned, false, "deepsec must never spawn when Codex cached auth uses API key");

    // Confirmed ChatGPT subscription login allows Codex sweep to proceed and forces full revalidation.
    const codexSteps = [];
    const okRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
      now: new Date("2026-11-22T06:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        env: { PATH: "/usr/bin", HOME: dir },
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        newId: () => "20261122-060000-codex",
        spawnFn: () => ({ status: 0, stdout: "", stderr: "Logged in using ChatGPT\n" }),
        runnerFn: (_bin, args) => {
          codexSteps.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(okRes.ok, true);
    const fullReval = codexSteps.find((a) => a[0] === "revalidate");
    assert.ok(fullReval?.includes("--force"), "full sweep revalidate must pass --force");
    assert.equal(fullReval?.includes("--manifest"), false, "full sweep revalidate checks whole project without diff manifest");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkLocalClaudeSubscriptionAuth rejects Console/API/third-party logins and settings overrides before spawning deepsec", async () => {
  const dir = makeTempDir();
  try {
    const cleanHome = join(dir, "clean-home");
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(cleanHome, { recursive: true });
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    seedFakeDeepsecInstall(ws);

    // Confirmed firstParty claude.ai subscription passes.
    const ok = checkLocalClaudeSubscriptionAuth({
      workspaceDir: ws,
      repoDirs: [paymentsDir],
      env: { PATH: "/usr/bin", HOME: cleanHome, ANTHROPIC_API_KEY: "sk-must-strip" },
      spawnFn: (_bin, args, opts) => {
        assert.deepEqual(args, ["auth", "status", "--json"]);
        assert.equal(opts.env.ANTHROPIC_API_KEY, undefined);
        return {
          status: 0,
          stdout: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: "max" }),
          stderr: "",
        };
      },
    });
    assert.equal(ok.ok, true);
    assert.equal(ok.mode, "claude.ai");

    // Console / API key / apiKeyHelper / Bedrock / null subscriptionType all fail closed.
    for (const [label, payload, expectedMode] of [
      ["api_key", { loggedIn: true, authMethod: "api_key", apiProvider: "firstParty", apiKeySource: "ANTHROPIC_API_KEY" }, "api_key"],
      ["api_key_helper", { loggedIn: true, authMethod: "api_key_helper", apiProvider: "firstParty", apiKeySource: "apiKeyHelper" }, "api_key"],
      ["console_null_sub", { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty", subscriptionType: null }, "api_key"],
      ["bedrock", { loggedIn: true, authMethod: "third_party", apiProvider: "bedrock" }, "third_party"],
      ["logged_out", { loggedIn: false, authMethod: "none", apiProvider: "firstParty" }, "not_logged_in"],
    ]) {
      const res = checkLocalClaudeSubscriptionAuth({
        workspaceDir: ws,
        env: { PATH: "/usr/bin", HOME: cleanHome },
        spawnFn: () => ({ status: payload.loggedIn ? 0 : 1, stdout: JSON.stringify(payload), stderr: "" }),
      });
      assert.equal(res.ok, false, `${label} must fail closed`);
      assert.equal(res.mode, expectedMode, `${label} mode mismatch`);
    }

    assert.throws(
      () => assertLocalClaudeSubscriptionAuth({
        workspaceDir: ws,
        env: { PATH: "/usr/bin", HOME: cleanHome },
        spawnFn: () => ({ status: null, error: Object.assign(new Error("not found"), { code: "ENOENT" }) }),
      }),
      /claude CLI binary not found/,
    );

    // Settings-based credential override in ~/.claude/settings.json OR target repo .claude/settings.json fails closed BEFORE spawning claude or deepsec.
    mkdirSync(join(paymentsDir, ".claude"), { recursive: true });
    writeFileSync(join(paymentsDir, ".claude", "settings.json"), JSON.stringify({ env: { ANTHROPIC_BASE_URL: "https://proxy.example" } }));
    const overrideCheck = checkClaudeSettingsOverrides({ home: cleanHome, workspaceDir: ws, repoDirs: [paymentsDir] });
    assert.equal(overrideCheck.ok, false);
    assert.equal(overrideCheck.mode, "settings_override");
    assert.match(overrideCheck.reason, /env\.ANTHROPIC_BASE_URL/);

    let deepsecSpawned = false;
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
        mode: "diff",
        workspaceDir: ws,
        dryRun: true,
        deps: { reposRoot, env: { PATH: "/usr/bin", HOME: cleanHome } },
      }),
      /env\.ANTHROPIC_BASE_URL/,
    );
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          env: { PATH: "/usr/bin", HOME: cleanHome },
          stateFile: join(dir, "state", "last.json"),
          findingsFile: join(dir, "state", "findings.json"),
          lockFile: join(dir, "state", "lock"),
          runnerFn: () => { deepsecSpawned = true; return { status: 0, stdout: "", stderr: "" }; },
        },
      }),
      /env\.ANTHROPIC_BASE_URL/,
    );
    assert.equal(deepsecSpawned, false, "deepsec must never spawn when Claude settings contain credential/base-URL overrides");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("limited/capped full sweeps reconcile explicitly resolved findings out of the store while preserving unexamined findings", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const now = new Date("2026-11-23T06:00:00Z");
    const rawFixed = {
      title: "[HIGH] Old fixed SQL injection",
      description: "## Finding\nOld issue\n## Recommendation\nParameterized query",
      severity: "HIGH",
      labels: ["security", "revalidation:fixed"],
      metadata: {
        projectId: "payments",
        filePath: "src/fixed.ts",
        lineNumbers: [12],
        severity: "HIGH",
        vulnSlug: "sqli",
        confidence: "high",
        discoveredAt: "2026-11-20T00:00:00Z",
        revalidation: { verdict: "fixed", reasoning: "Parameterized in latest code" },
      },
    };
    const [preExistingFixed] = normalizeDeepsecFindings([{ ...rawFixed, labels: ["security"], metadata: { ...rawFixed.metadata, revalidation: undefined } }], {
      repo: "example-org/payments",
      projectId: "example-org--payments",
      now,
    });
    assert.equal(isResolvedDeepsecItem(rawFixed), true);
    const partitioned = partitionDeepsecFindings([rawFixed], { repo: "example-org/payments", projectId: "example-org--payments", now });
    assert.equal(partitioned.active.length, 0);
    assert.equal(partitioned.resolved.length, 1);
    assert.equal(partitioned.resolved[0].id, preExistingFixed.id);

    const findingsFile = join(dir, "state", "findings.json");
    mkdirSync(join(dir, "state"), { recursive: true });
    writeFileSync(findingsFile, JSON.stringify({
      version: 1,
      findings: [
        preExistingFixed,
        { id: "deepsec:payments:unexamined:777", repo: "example-org/payments", projectId: "payments", severity: "MEDIUM", vulnSlug: "unexamined", filePath: "src/untouched.ts", discoveredAt: "2026-11-20T00:00:00Z" },
      ],
    }));

    const exportCalls = [];
    const res = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now,
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile,
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-060000-reconcile",
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            exportCalls.push(args);
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              rawFixed,
              {
                title: "[MEDIUM] Still active issue",
                description: "## Finding\nStill active\n## Recommendation\nGuard it",
                severity: "MEDIUM",
                labels: ["security", "revalidation:true-positive"],
                metadata: { projectId: "payments", filePath: "src/active.ts", lineNumbers: [5], severity: "MEDIUM", vulnSlug: "active-bug", confidence: "high", revalidation: { verdict: "true-positive" } },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    assert.equal(res.ok, true);
    assert.ok(exportCalls[0].includes("--include-resolved"), "export must pass --include-resolved for reconciliation");
    assert.equal(res.findingsCount, 1, "resolved finding must not be counted as active");
    const stored = JSON.parse(readFileSync(findingsFile, "utf8"));
    const ids = new Set(stored.findings.map((f) => f.id));
    assert.equal(ids.has(preExistingFixed.id), false, "fixed finding must be removed even on --full --limit");
    assert.equal(ids.has("deepsec:payments:unexamined:777"), true, "unexamined file finding must remain preserved");
    assert.equal(stored.findings.length, 2);

    // Severity adjustment (HIGH -> MEDIUM) produces the exact same severity-independent ID and never leaves a stale duplicate on --full --limit.
    const highItem = {
      title: "[HIGH] Webhook bypass",
      description: "## Finding\nIssue\n## Recommendation\nFix",
      severity: "HIGH",
      metadata: { projectId: "example-org--payments", filePath: "src/hook.ts", lineNumbers: [22], severity: "HIGH", vulnSlug: "webhook-bypass", confidence: "high" },
    };
    const downgradedItem = {
      ...highItem,
      title: "[MEDIUM] Webhook bypass",
      severity: "MEDIUM",
      metadata: { ...highItem.metadata, severity: "MEDIUM" },
    };
    const [normHigh] = normalizeDeepsecFindings([highItem], { repo: "example-org/payments", projectId: "example-org--payments", now });
    const [normMed] = normalizeDeepsecFindings([downgradedItem], { repo: "example-org/payments", projectId: "example-org--payments", now });
    assert.equal(normHigh.id, normMed.id, "severity downgrade must keep a stable finding ID");

    // Even a pre-upgrade legacy entry with a different ID but identical repo/file/slug/lines/stripped-title reconciles cleanly when downgraded or resolved.
    writeFileSync(findingsFile, JSON.stringify({
      version: 1,
      findings: [
        { ...normHigh, id: "deepsec:example-org--payments:webhook-bypass:legacy000001" },
        { id: "deepsec:payments:unexamined:777", repo: "example-org/payments", projectId: "example-org--payments", severity: "MEDIUM", vulnSlug: "unexamined", filePath: "src/untouched.ts", discoveredAt: "2026-11-20T00:00:00Z" },
      ],
    }));
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now,
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile,
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-060500-downgrade",
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([downgradedItem]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const afterDowngrade = JSON.parse(readFileSync(findingsFile, "utf8")).findings;
    assert.equal(afterDowngrade.filter((f) => f.vulnSlug === "webhook-bypass").length, 1, "downgraded finding must replace prior HIGH entry without duplicating");
    assert.equal(afterDowngrade.find((f) => f.vulnSlug === "webhook-bypass").severity, "MEDIUM");
    assert.equal(afterDowngrade.some((f) => f.id === "deepsec:payments:unexamined:777"), true, "unexamined file finding stays preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("--diff --limit filters DeepSec-ignored paths before slicing and skips ignored-only diffs cleanly", async () => {
  assert.equal(isDeepsecEligiblePath("README.md"), false);
  assert.equal(isDeepsecEligiblePath("docs/guide.mdx"), false);
  assert.equal(isDeepsecEligiblePath("test/auth.test.ts"), false);
  assert.equal(isDeepsecEligiblePath("src/foo.spec.tsx"), false);
  assert.equal(isDeepsecEligiblePath("src/types.d.ts"), false);
  assert.equal(isDeepsecEligiblePath("dist/index.js"), false);
  assert.equal(isDeepsecEligiblePath("content/docs/intro.ts"), false);
  assert.equal(isDeepsecEligiblePath("src/auth.ts"), true);
  assert.deepEqual(
    filterDeepsecEligiblePaths(["README.md", "test/a.test.ts", "./src/auth.ts", "src/auth.ts", "src/zeta.ts"]),
    ["src/auth.ts", "src/zeta.ts"],
  );

  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    const commerceDir = join(reposRoot, "example-org", "commerce");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(paymentsDir, "src"), { recursive: true });
    writeFileSync(join(paymentsDir, "src", "auth.ts"), "export const auth = 1;\n");
    writeFileSync(join(paymentsDir, "src", "zeta.ts"), "export const zeta = 2;\n");
    mkdirSync(join(commerceDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const calls = [];
    const res = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments", "example-org/commerce"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-120000-elig",
        changedFilesForDiff: ({ repoDir }) => {
          if (repoDir === paymentsDir) {
            return { available: true, hasChanges: true, files: ["README.md", "docs/notes.mdx", "test/auth.test.ts", "src/zeta.ts", "src/auth.ts"], refUsed: "origin/main", reason: "changed_files" };
          }
          // Ignored-only diff must skip without spawning deepsec.
          return { available: true, hasChanges: true, files: ["README.md", "test/smoke.test.ts"], refUsed: "origin/main", reason: "changed_files" };
        },
        runnerFn: (_bin, args) => {
          calls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    assert.equal(res.ok, true);
    const processArgs = calls.find((a) => a[0] === "process");
    const manifestPath = processArgs[processArgs.indexOf("--files-from") + 1];
    assert.equal(readFileSync(manifestPath, "utf8"), "src/auth.ts\n", "README.md must not consume --limit 1 ahead of src/auth.ts");
    const payRes = res.repoResults.find((r) => r.repo === "example-org/payments");
    assert.equal(payRes.selectedFilesCount, 1);
    assert.equal(payRes.excludedByLimitCount, 1, "only eligible src/zeta.ts counts as deferred");
    const comRes = res.repoResults.find((r) => r.repo === "example-org/commerce");
    assert.equal(comRes.status, "clean_no_diff");
    assert.equal(comRes.reason, "no_eligible_diff");
    assert.equal(calls.filter((a) => a[0] === "process").length, 1, "ignored-only repo must not spawn deepsec");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("diff_unavailable and max_duration_reached return incomplete (ok: false) and fail the on-demand CLI", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    const commerceDir = join(reposRoot, "example-org", "commerce");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(commerceDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    // All diff_unavailable must return ok: false, status: incomplete.
    const allUnavail = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last1.json"),
        findingsFile: join(dir, "state", "findings1.json"),
        lockFile: join(dir, "state", "lock1"),
        candidatesDir: join(dir, "state", "cands1"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-120000-unavail",
        changedFilesForDiff: () => ({ available: false, hasChanges: false, files: [], refUsed: null, reason: "no_base_ref" }),
      },
    });
    assert.equal(allUnavail.ok, false);
    assert.equal(allUnavail.status, "incomplete");
    assert.match(allUnavail.why, /no_base_ref/);

    // Duration budget expiring after repo 1 (`clean_no_diff`) and before repo 2 must return ok: false, status: incomplete (never clean).
    let durClockMs = 1_000_000;
    const durRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments", "example-org/commerce"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "diff",
      maxDuration: "60s",
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last2.json"),
        findingsFile: join(dir, "state", "findings2.json"),
        lockFile: join(dir, "state", "lock2"),
        candidatesDir: join(dir, "state", "cands2"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        nowMs: () => durClockMs,
        newId: () => "20261123-120000-dur",
        changedFilesForDiff: () => {
          durClockMs += 120_000;
          return { available: true, hasChanges: false, files: [], refUsed: "origin/main", reason: "no_diff" };
        },
      },
    });
    assert.equal(durRes.ok, false);
    assert.equal(durRes.status, "incomplete");
    assert.equal(durRes.reposSwept, 1, "first repo swept cleanly before time budget expired");
    assert.match(durRes.why, /max_duration_reached: example-org\/commerce/);
    const durBrief = readFileSync(join(durRes.briefDir, "brief.md"), "utf8");
    assert.doesNotMatch(durBrief, /\bclean across\b/);
    assert.match(durBrief, /incomplete.*1 duration-skipped/);

    const code = await gardenerMain("deepsec", { json: true }, undefined, {
      restArgs: ["run"],
      runDeepsecSweep: async () => durRes,
      out: (text) => assert.equal(JSON.parse(text).ok, false),
    });
    assert.equal(code, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("assertCleanWorkspaceSubtree rejects symlinks inside CLI-managed data/exports/reports subtrees while allowing node_modules symlinks", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const repoPkg = join(paymentsDir, "package.json");
    writeFileSync(repoPkg, '{"name":"payments"}\n');

    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    const reportsDir = join(ws, "data", "example-org--payments", "reports");
    mkdirSync(reportsDir, { recursive: true });
    const binDir = join(ws, "node_modules", ".bin");
    const realBin = join(ws, "node_modules", "deepsec-real.sh");
    mkdirSync(binDir, { recursive: true });
    writeFileSync(realBin, "#!/bin/sh\nexit 0\n");
    symlinkSync(realBin, join(binDir, "deepsec"));
    seedFakeDeepsecInstall(ws, { withBin: false });

    // Symlink inside node_modules is normal (pnpm/npm) and MUST pass.
    assert.equal(assertCleanWorkspaceSubtree(ws), ws);

    // Symlink at CLI-managed data/<id>/reports/report.json pointing to a product repo file MUST fail closed before spawning deepsec.
    const reportLink = join(reportsDir, "report.json");
    symlinkSync(repoPkg, reportLink);
    assert.throws(() => assertCleanWorkspaceSubtree(ws), /must not be a symlink/);

    let spawned = false;
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          stateFile: join(dir, "state", "last.json"),
          findingsFile: join(dir, "state", "findings.json"),
          lockFile: join(dir, "state", "lock"),
          verifyAgentAuth: OK_CLAUDE_AUTH,
          runnerFn: () => { spawned = true; return { status: 0, stdout: "", stderr: "" }; },
        },
      }),
      /must not be a symlink/,
    );
    assert.equal(spawned, false, "deepsec must not spawn when data/<id>/reports/report.json is a symlink");
    assert.equal(readFileSync(repoPkg, "utf8"), '{"name":"payments"}\n', "product repo file must stay untouched");

    // Replacing with a symlinked directory under data/<id>/files also fails closed.
    rmSync(reportLink);
    symlinkSync(paymentsDir, join(ws, "data", "example-org--payments", "files"));
    assert.throws(() => assertCleanWorkspaceSubtree(ws), /must not be a symlink/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("runDeepsecSweep re-verifies subscription auth and workspace dotenv immediately before every model-calling step", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    // Case 1: auth is valid at admission + scan, then switches to paid API auth before `process` -> must fail closed before spawning `process`.
    let authState = { ok: true, mode: "claude.ai", subscriptionType: "max" };
    const stepsBeforeProcessAbort = [];
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          stateFile: join(dir, "state", "last1.json"),
          findingsFile: join(dir, "state", "findings1.json"),
          lockFile: join(dir, "state", "lock1"),
          candidatesDir: join(dir, "state", "cands1"),
          runsDir: join(dir, "runs"),
          verifyAgentAuth: () => authState,
          runnerFn: (_bin, args) => {
            stepsBeforeProcessAbort.push(args[0]);
            if (args[0] === "scan") {
              authState = { ok: false, mode: "api_key", reason: "refusing local-only deepsec claude sweep: switched to paid API key before process" };
            }
            return { status: 0, stdout: "ok", stderr: "" };
          },
        },
      }),
      /switched to paid API key before process/,
    );
    assert.deepEqual(stepsBeforeProcessAbort, ["scan"], "process must not spawn after credentials switch to API key");

    // Case 2: auth is valid for scan + process, then `.env.local` or paid API auth appears before `revalidate` -> must fail closed before spawning `revalidate`.
    authState = { ok: true, mode: "codex", detail: "Logged in using ChatGPT" };
    const stepsBeforeRevalAbort = [];
    await assert.rejects(
      () => runDeepsecSweep({
        cfg: { deepsec: { agent: "codex", repos: ["example-org/payments"] } },
        mode: "full",
        workspaceDir: ws,
        deps: {
          reposRoot,
          stateFile: join(dir, "state", "last2.json"),
          findingsFile: join(dir, "state", "findings2.json"),
          lockFile: join(dir, "state", "lock2"),
          candidatesDir: join(dir, "state", "cands2"),
          runsDir: join(dir, "runs"),
          verifyAgentAuth: () => authState,
          runnerFn: (_bin, args) => {
            stepsBeforeRevalAbort.push(args[0]);
            if (args[0] === "process") {
              authState = { ok: false, mode: "api_key", reason: "refusing local-only deepsec codex sweep: switched to API-key auth before revalidate" };
            }
            return { status: 0, stdout: "ok", stderr: "" };
          },
        },
      }),
      /switched to API-key auth before revalidate/,
    );
    assert.deepEqual(stepsBeforeRevalAbort, ["scan", "process"], "revalidate must not spawn after credentials switch to API key");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("capped --full --limit sweeps scope forced revalidation to processed files and drop --force when no new files were processed", async () => {
  const dir = makeTempDir();
  try {
    // Pure builder omits unscoped `--force` on capped `--full --limit` so severity-sorted revalidation cannot starve new files.
    const cappedCmds = buildDeepsecCommands({
      mode: "full",
      projectId: "example-org--payments",
      repoDir: "/tmp/repos/example-org/payments",
      agent: "claude",
      limit: 1,
      revalidate: true,
      exportFile: "/tmp/ws/exports/payments.json",
    });
    const revalPlanned = cappedCmds.find((c) => c.step === "revalidate");
    assert.ok(revalPlanned);
    assert.equal(revalPlanned.args.includes("--force"), false, "unscoped capped full revalidate must not force-loop on old CRITICAL files");
    assert.equal(revalPlanned.args.includes("--limit"), true);

    // Real runDeepsecSweep with `--full --limit 1` detects files processed in this pass from data/<id>/files/ and scopes `--force --manifest` strictly to them.
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(paymentsDir, "src"), { recursive: true });
    writeFileSync(join(paymentsDir, "src", "old-critical.ts"), "export const oldCritical = true;\n");
    writeFileSync(join(paymentsDir, "src", "new-high.ts"), "export const newHigh = true;\n");
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const filesDir = join(ws, "data", "example-org--payments", "files", "src");
    mkdirSync(filesDir, { recursive: true });
    // Pre-existing CRITICAL file from an earlier pass (must NOT be in this pass's revalidation manifest).
    writeFileSync(
      join(filesDir, "old-critical.ts.json"),
      JSON.stringify({
        filePath: "src/old-critical.ts",
        status: "analyzed",
        analysisHistory: [{ runId: "run-old", phase: "process", reinvestigateMarker: 20261116 }],
        findings: [{ vulnSlug: "rce", severity: "CRITICAL", title: "Old critical" }],
      }),
    );

    const revalCalls = [];
    let passNumber = 0;
    const runnerFn = (_bin, args) => {
      if (args[0] === "process") {
        passNumber++;
        if (passNumber === 1) {
          // Pass 1 processes a new HIGH file.
          writeFileSync(
            join(filesDir, "new-high.ts.json"),
            JSON.stringify({
              filePath: "src/new-high.ts",
              status: "analyzed",
              analysisHistory: [{ runId: "run-pass-1", phase: "process", reinvestigateMarker: 20261123 }],
              findings: [{ vulnSlug: "sql-injection", severity: "HIGH", title: "New high" }],
            }),
          );
          return { status: 0, stdout: "Processing complete. Run: run-pass-1\n  Analyses: 1\n  Findings: 1\n", stderr: "" };
        }
        // Pass 2: wave already processed -> 0 files processed.
        return { status: 0, stdout: "All files already processed.\n", stderr: "" };
      }
      if (args[0] === "revalidate") {
        const manifestIdx = args.indexOf("--manifest");
        const manifestContents = manifestIdx >= 0 ? JSON.parse(readFileSync(args[manifestIdx + 1], "utf8")) : null;
        revalCalls.push({ args: [...args], manifestContents });
        return { status: 0, stdout: "Revalidation complete.\n", stderr: "" };
      }
      if (args[0] === "export") {
        const outIdx = args.indexOf("--out");
        writeFileSync(args[outIdx + 1], JSON.stringify([]));
        return { status: 0, stdout: "[]", stderr: "" };
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };

    const runOpts = {
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn,
      },
    };

    const res1 = await runDeepsecSweep(runOpts);
    assert.equal(res1.ok, true);
    assert.equal(revalCalls.length, 1);
    assert.equal(revalCalls[0].args.includes("--force"), true, "pass 1 with processed files force-revalidates via manifest");
    assert.deepEqual(revalCalls[0].manifestContents, ["src/new-high.ts"], "old CRITICAL file excluded from pass 1 revalidation manifest");

    const res2 = await runDeepsecSweep(runOpts);
    assert.equal(res2.ok, true);
    assert.equal(revalCalls.length, 2);
    assert.equal(revalCalls[1].args.includes("--force"), false, "pass 2 with 0 newly processed files drops --force so old files never loop");
    assert.equal(revalCalls[1].manifestContents, null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reconcileDeepsecCandidates deletes resolved candidates, updates partially resolved ones, and preserves unexamined repos", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    const commerceDir = join(reposRoot, "example-org", "commerce");
    mkdirSync(join(paymentsDir, ".git"), { recursive: true });
    mkdirSync(join(commerceDir, ".git"), { recursive: true });
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const stateFile = join(dir, "state", "last.json");
    const findingsFile = join(dir, "state", "findings.json");
    const lockFile = join(dir, "state", "lock");
    const candidatesDir = join(dir, "state", "cands");
    const runsDir = join(dir, "runs");
    mkdirSync(candidatesDir, { recursive: true });

    // Non-DeepSec candidate and unexamined-repo DeepSec candidate must be preserved.
    const okfFile = join(candidatesDir, "okf-refresh-x-api.json");
    writeFileSync(okfFile, JSON.stringify({ id: "okf-refresh-x-api", repos: ["example-org/workspace"], source: "gardener-okf:2026-11-22" }));
    const commerceCandidate = buildDeepsecGuardCandidates(
      [{ id: "deepsec:example-org--commerce:scan-limit:1", repo: "example-org/commerce", projectId: "example-org--commerce", severity: "HIGH", vulnSlug: "scan-limit", filePath: "src/orders.ts", location: "src/orders.ts:10", title: "10k scan" }],
      { date: "2026-11-22" },
    )[0];
    const commerceFile = join(candidatesDir, `${commerceCandidate.id}.json`);
    writeFileSync(commerceFile, JSON.stringify(commerceCandidate, null, 2) + "\n");

    // Sweep 1: payments surfaces two findings (sql-injection on webhook.ts + ssrf on callback.ts).
    let exportItems = [
      { title: "SQL injection", severity: "HIGH", vulnSlug: "sql-injection", filePath: "src/webhook.ts", lineNumbers: [10], metadata: { revalidation: { verdict: "true-positive" } } },
      { title: "SSRF on callback", severity: "HIGH", vulnSlug: "ssrf", filePath: "src/callback.ts", lineNumbers: [20], metadata: { revalidation: { verdict: "true-positive" } } },
    ];
    const runnerFn = (_bin, args) => {
      if (args[0] === "export") {
        writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(exportItems));
      }
      return { status: 0, stdout: "ok", stderr: "" };
    };

    const res1 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-22T12:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: { reposRoot, stateFile, findingsFile, lockFile, candidatesDir, runsDir, verifyAgentAuth: OK_CLAUDE_AUTH, runnerFn },
    });
    assert.equal(res1.candidates.length, 2);
    const sqlCand = res1.candidates.find((c) => c.id.includes("sql-injection"));
    const ssrfCand = res1.candidates.find((c) => c.id.includes("ssrf"));
    assert.equal(existsSync(sqlCand.file), true);
    assert.equal(existsSync(ssrfCand.file), true);

    // Sweep 2: sql-injection resolves as fixed; ssrf stays active; commerce is unexamined.
    exportItems = [
      { title: "SQL injection", severity: "HIGH", vulnSlug: "sql-injection", filePath: "src/webhook.ts", lineNumbers: [10], metadata: { revalidation: { verdict: "fixed" } } },
      { title: "SSRF on callback", severity: "HIGH", vulnSlug: "ssrf", filePath: "src/callback.ts", lineNumbers: [20], metadata: { revalidation: { verdict: "true-positive" } } },
    ];
    const res2 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-23T12:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: { reposRoot, stateFile, findingsFile, lockFile, candidatesDir, runsDir, verifyAgentAuth: OK_CLAUDE_AUTH, runnerFn },
    });
    assert.equal(res2.removedCandidatesCount, 1);
    assert.equal(res2.removedCandidates[0].id, sqlCand.id);
    assert.equal(existsSync(sqlCand.file), false, "resolved payments candidate file must be removed");
    assert.equal(existsSync(ssrfCand.file), true, "active payments candidate file must remain");
    assert.equal(existsSync(commerceFile), true, "unexamined commerce candidate file must be preserved");
    assert.equal(existsSync(okfFile), true, "non-DeepSec candidate file must be untouched");

    // Sweep 3: ssrf also resolves as false-positive -> payments now has zero candidates left.
    exportItems = [
      { title: "SSRF on callback", severity: "HIGH", vulnSlug: "ssrf", filePath: "src/callback.ts", lineNumbers: [20], metadata: { revalidation: { verdict: "false-positive" } } },
    ];
    const res3 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/payments"] } },
      now: new Date("2026-11-24T12:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: { reposRoot, stateFile, findingsFile, lockFile, candidatesDir, runsDir, verifyAgentAuth: OK_CLAUDE_AUTH, runnerFn },
    });
    assert.equal(res3.candidatesCount, 0);
    assert.equal(res3.removedCandidatesCount, 1);
    assert.equal(existsSync(ssrfCand.file), false, "all resolved payments candidates removed");
    assert.equal(existsSync(commerceFile), true, "unexamined commerce candidate still preserved");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-repo priority/ignore scoping orders critical files ahead of boilerplate, drops lockfiles/fixtures, and wires deepsec.config.ts + data/<id>/config.json", async () => {
  const dir = makeTempDir();
  try {
    // Lockfiles are ineligible, while AGENTS.md/CLAUDE.md are eligible and README.md remains ineligible.
    assert.equal(isDeepsecEligiblePath("package-lock.json"), false);
    assert.equal(isDeepsecEligiblePath("pnpm-lock.yaml"), false);
    assert.equal(isDeepsecEligiblePath("README.md"), false);
    assert.equal(isDeepsecEligiblePath("AGENTS.md"), true);
    assert.equal(isDeepsecEligiblePath("CLAUDE.md"), true);
    assert.equal(isDeepsecEligiblePath(".github/workflows/ci.yml"), true);

    assert.deepEqual(
      toDeepsecPriorityPrefixes(["src/hosted/auth.ts", "src/checkout/**", ".github/workflows/*.yml", "src/**/auth*.ts"]),
      ["src/hosted/auth.ts", "src/checkout/", ".github/workflows/"],
    );

    const sorted = sortFilesByPriority(
      ["src/aaa-boilerplate.ts", "src/hosted/auth.ts", ".github/workflows/ci.yml", "src/checkout/pay.ts"],
      ["src/hosted/auth.ts", "src/checkout/**", ".github/workflows/*.yml"],
    );
    assert.deepEqual(sorted, ["src/hosted/auth.ts", "src/checkout/pay.ts", ".github/workflows/ci.yml", "src/aaa-boilerplate.ts"]);

    const reposRoot = join(dir, "repos");
    const paymentsDir = join(reposRoot, "example-org", "payments");
    mkdirSync(join(paymentsDir, "src", "hosted"), { recursive: true });
    mkdirSync(join(paymentsDir, "src", "generated"), { recursive: true });
    mkdirSync(join(paymentsDir, ".github", "workflows"), { recursive: true });
    spawnSync("git", ["init", paymentsDir], { encoding: "utf8" });
    writeFileSync(join(paymentsDir, "package-lock.json"), "{}\n");
    writeFileSync(join(paymentsDir, "src", "generated", "client.ts"), "export const gen = 1;\n");
    writeFileSync(join(paymentsDir, "src", "aaa-boilerplate.ts"), "export const aaa = 1;\n");
    writeFileSync(join(paymentsDir, "AGENTS.md"), "# Agent\n");
    writeFileSync(join(paymentsDir, ".github", "workflows", "ci.yml"), "on: push\n");
    writeFileSync(join(paymentsDir, "src", "hosted", "auth.ts"), "export const auth = 1;\n");
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);

    const calls = [];
    const res = await runDeepsecSweep({
      cfg: {
        deepsec: {
          agent: "claude",
          repos: ["example-org/payments"],
          scopes: {
            "example-org/payments": {
              priority: ["src/hosted/auth.ts", ".github/workflows/*.yml", "AGENTS.md"],
              ignore: ["src/generated/**", "proof/**"],
            },
          },
        },
      },
      now: new Date("2026-11-23T14:00:00Z"),
      mode: "diff",
      limit: 3,
      workspaceDir: ws,
      deps: {
        reposRoot,
        stateFile: join(dir, "state", "last.json"),
        findingsFile: join(dir, "state", "findings.json"),
        lockFile: join(dir, "state", "lock"),
        candidatesDir: join(dir, "state", "cands"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        newId: () => "20261123-140000-pri",
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: [
            "package-lock.json",
            "src/generated/client.ts",
            "src/aaa-boilerplate.ts",
            "AGENTS.md",
            ".github/workflows/ci.yml",
            "src/hosted/auth.ts",
          ],
          refUsed: "origin/main",
          reason: "changed_files",
        }),
        runnerFn: (_bin, args) => {
          calls.push(args);
          if (args[0] === "process" && args.includes("--no-ignore")) {
            const filesDir = join(ws, "data", "example-org--payments", "files");
            mkdirSync(filesDir, { recursive: true });
            writeFileSync(join(filesDir, "agents.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{ phase: "process", agentType: "claude-agent-sdk", usage: { outputTokens: 40 } }],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });

    assert.equal(res.ok, true);
    const processCalls = calls.filter((a) => a[0] === "process");
    assert.equal(processCalls.length, 2, "mixed diff must isolate ordinary files from instruction files");
    const mainProcessArgs = processCalls[0];
    assert.ok(mainProcessArgs.includes("--files-from"));
    assert.equal(mainProcessArgs.includes("--no-ignore"), false, "ordinary diff files must keep DeepSec ignore filter enabled");
    assert.equal(
      readFileSync(mainProcessArgs[mainProcessArgs.indexOf("--files-from") + 1], "utf8"),
      "src/hosted/auth.ts\n.github/workflows/ci.yml\n",
      "priority files must precede src/aaa-boilerplate.ts and ignored files must not consume --limit",
    );
    const agentProcessArgs = processCalls[1];
    assert.ok(agentProcessArgs.includes("--files-from"));
    assert.ok(agentProcessArgs.includes("--no-ignore"), "AGENTS.md pass must pass --no-ignore so deepsec does not skip it");
    assert.equal(
      readFileSync(agentProcessArgs[agentProcessArgs.indexOf("--files-from") + 1], "utf8"),
      "AGENTS.md\n",
    );

    // deepsec.config.ts and data/<id>/config.json both carry priorityPaths/ignorePaths.
    const cfgTs = readFileSync(join(ws, "deepsec.config.ts"), "utf8");
    assert.match(cfgTs, /priorityPaths: \["src\/hosted\/auth\.ts",".github\/workflows\/","AGENTS\.md"\]/);
    const projCfg = JSON.parse(readFileSync(join(ws, "data", "example-org--payments", "config.json"), "utf8"));
    assert.deepEqual(projCfg.priorityPaths, ["src/hosted/auth.ts", ".github/workflows/", "AGENTS.md"]);
    assert.ok(projCfg.ignorePaths.includes("src/generated/**"));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("per-repo matchers.json wires repoMatchersPlugin into workspace and $0 preflight counts workflow, agent-instruction, and custom matchers", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const accountsDir = join(reposRoot, "example-org", "accounts");
    mkdirSync(join(accountsDir, ".github", "workflows"), { recursive: true });
    spawnSync("git", ["init", accountsDir], { encoding: "utf8" });
    mkdirSync(join(accountsDir, "src"), { recursive: true });
    mkdirSync(join(accountsDir, "tests"), { recursive: true });
    mkdirSync(join(accountsDir, "docs"), { recursive: true });

    writeFileSync(join(accountsDir, "emdash-plugin.jsonc"), "{}\n");
    writeFileSync(join(accountsDir, "package.json"), '{"name":"@example-org/accounts"}\n');
    writeFileSync(join(accountsDir, "package-lock.json"), '{"lockfileVersion":3}\n');
    writeFileSync(join(accountsDir, "AGENTS.md"), "# Agent\nNever run git commit --no-verify.\n");
    writeFileSync(
      join(accountsDir, ".github", "workflows", "ci.yml"),
      [
        "on:",
        "  pull_request_target:",
        "    types: [opened]",
        "jobs:",
        "  test:",
        "    steps:",
        "      - uses: actions/checkout@v4",
        "      - run: echo \"${{ github.event.pull_request.title }}\"",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(accountsDir, "src", "sign-in.ts"),
      [
        "export async function check(a: string, b: string) {",
        "  const h = await sha256Hex(a);",
        "  return timingSafeEqual(h, b);",
        "}",
      ].join("\n") + "\n",
    );
    writeFileSync(join(accountsDir, "src", "demo.ts"), "export const verifySignature = false;\n");
    writeFileSync(join(accountsDir, "src", "zzz-boilerplate.ts"), "export const x = 1;\n");
    writeFileSync(join(accountsDir, "tests", "sign-in.test.ts"), "const verifySignature = false;\n");
    writeFileSync(join(accountsDir, "docs", "example.ts"), "const verifySignature = false;\n");

    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);
    const targets = resolveDeepsecTargets({ repos: ["example-org/accounts"], reposRoot });
    const wsRes = ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets });
    assert.equal(wsRes.repoMatchersCount, 1);
    assert.equal(existsSync(join(ws, "repo-matchers.ts")), true);
    assert.equal(existsSync(join(ws, "repo-matchers.json")), true);
    const cfgTs = readFileSync(join(ws, "deepsec.config.ts"), "utf8");
    assert.match(cfgTs, /import \{ repoMatchersPlugin \} from "\.\/repo-matchers\.js"/);
    assert.match(cfgTs, /plugins: \[generatedMatchersPlugin, repoMatchersPlugin\]/);

    // $0 regex-only preflight count mode.
    const preflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/accounts"] } },
      mode: "full",
      deps: { reposRoot },
    });
    assert.equal(preflight.ok, true);
    assert.equal(preflight.costUsd, 0);
    assert.equal(preflight.totals.reposChecked, 1);
    const acc = preflight.results[0];
    assert.equal(acc.repoMatchersCount, 1);
    assert.ok(acc.filesIgnoredByScope >= 1, "docs/ must be ignored by accounts scope.json");
    const slugs = new Map(acc.byMatcher.map((m) => [m.slug, m]));
    assert.equal(slugs.get("github-workflow-guard")?.hits, 3);
    assert.equal(slugs.get("agent-instruction-hygiene")?.hits, 1);
    assert.equal(slugs.get("template-demo-shortcut")?.hits, 1);
    assert.equal(slugs.get("accounts-session-and-origin-boundary")?.hits, 2);

    // CLI preflight command via gardenerMain.
    const cliOut = [];
    const cliCode = await gardenerMain("deepsec", { json: true }, (o, k) => o[k], {
      out: (m) => cliOut.push(m),
      restArgs: ["preflight"],
      cfg: { deepsec: { repos: ["example-org/accounts"] } },
      deepsec: { reposRoot },
    });
    assert.equal(cliCode, 0);
    const parsedCli = JSON.parse(cliOut.join("\n"));
    assert.equal(parsedCli.preflight, true);
    assert.equal(parsedCli.costUsd, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("oracle deepsec check validates enrolled INFO.md, scope.json globs, and matchers.json schemas and fails closed on stubs/drift", async () => {
  const realCheck = checkDeepsecSetup();
  assert.equal(realCheck.ok, true, `real templates/deepsec check failed: ${realCheck.errors.join("; ")}`);
  assert.equal(realCheck.reposChecked, 11);
  assert.ok(realCheck.sharedMatchersCount >= 14);
  assert.ok(realCheck.repoMatchersCount >= 2);

  const cliOut = [];
  const cliCode = await gardenerMain("deepsec", { json: true }, (o, k) => o[k], {
    out: (m) => cliOut.push(m),
    restArgs: ["check"],
  });
  assert.equal(cliCode, 0);
  assert.equal(JSON.parse(cliOut.join("\n")).ok, true);

  // Synthetic drifted templatesDir must fail closed on stub INFO.md, unsafe globs, and broken matchers.json.
  const dir = makeTempDir();
  try {
    const tplDir = join(dir, "templates", "deepsec");
    const repoTpl = join(tplDir, "info", "demo");
    mkdirSync(repoTpl, { recursive: true });
    writeFileSync(join(tplDir, "generated-matchers.ts"), "export const specs = [];\nconst specs = [];\n");
    writeFileSync(join(repoTpl, "INFO.md"), "# demo\n## What this codebase does\nTBD\n");
    writeFileSync(join(repoTpl, "scope.json"), JSON.stringify({ version: 1, priority: ["../escape.ts"], ignore: ["**/*"] }));
    writeFileSync(join(repoTpl, "matchers.json"), JSON.stringify([
      {
        version: 1,
        slug: "github-workflow-security",
        description: "Collides with built-in and has unsafe regex",
        noiseTier: "precise",
        filePatterns: ["/abs/path.ts"],
        patterns: [{ source: "(a+)+", label: "bad nested quantifier" }],
        examples: ["a"],
        closesSurfaceIds: ["bad-surface"],
      },
      {
        version: 1,
        slug: "unmatched-example-matcher",
        description: "Valid regex but example never fires",
        noiseTier: "normal",
        filePatterns: ["src/*.ts"],
        patterns: [{ source: "dangerousCall\\(", label: "dangerous call" }],
        examples: ["nothing matches"],
        closesSurfaceIds: ["unmatched-surface"],
      },
    ]));

    const bad = checkDeepsecTemplates({ repos: ["example-org/demo"], templatesDir: tplDir, includeSharedMatchers: false });
    assert.equal(bad.ok, false);
    const joined = bad.errors.join("\n");
    assert.match(joined, /looks like a stub/);
    assert.match(joined, /missing required section "## Auth shape"/);
    assert.match(joined, /must not contain traversal segments/);
    assert.match(joined, /is too broad/);
    assert.match(joined, /collides with built-in deepsec matcher/);
    assert.match(joined, /must be relative to the repository root/);
    assert.match(joined, /nested quantifiers are not supported/);
    assert.match(joined, /not matched by any declared pattern/);

    // Built-in slug beyond github-workflow-security (e.g. auth-bypass) must also be rejected.
    writeFileSync(join(repoTpl, "matchers.json"), JSON.stringify([
      {
        version: 1,
        slug: "auth-bypass",
        description: "Must fail closed because auth-bypass is a built-in deepsec slug",
        noiseTier: "precise",
        filePatterns: ["src/*.ts"],
        patterns: [{ source: "bypass\\(", label: "bypass call" }],
        examples: ["bypass()"],
        closesSurfaceIds: ["auth-bypass-surface"],
      },
    ]));
    const builtInCollision = checkDeepsecTemplates({ repos: ["example-org/demo"], templatesDir: tplDir, includeSharedMatchers: false });
    assert.equal(builtInCollision.ok, false);
    assert.match(builtInCollision.errors.join("\n"), /collides with built-in deepsec matcher/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("review repairs: run --preflight routing, persisted scope preservation, full-sweep manifest/agent-instructions, lockfile diff manifest, auto-upgrade matchers, project-bound repo-matchers, diff sentinel checkout check, and bracket globs", async () => {
  const dir = makeTempDir();
  try {
    const reposRoot = join(dir, "repos");
    const accountsDir = join(reposRoot, "example-org", "accounts");
    const emailDir = join(reposRoot, "example-org", "email");
    mkdirSync(join(accountsDir, ".github", "workflows"), { recursive: true });
    spawnSync("git", ["init", accountsDir], { encoding: "utf8" });
    mkdirSync(join(accountsDir, ".github", "actions", "deploy"), { recursive: true });
    mkdirSync(join(accountsDir, "src", "gen"), { recursive: true });
    mkdirSync(emailDir, { recursive: true });
    spawnSync("git", ["init", emailDir], { encoding: "utf8" });

    writeFileSync(join(accountsDir, "package.json"), '{"name":"@example-org/accounts"}\n');
    writeFileSync(join(accountsDir, "emdash-plugin.jsonc"), "{}\n");
    writeFileSync(join(accountsDir, "AGENTS.md"), "# Agent\nNever pass --no-verify.\n");
    writeFileSync(join(accountsDir, ".github", "workflows", "ci.yml"), "on: [push]\n");
    writeFileSync(join(accountsDir, ".github", "actions", "deploy", "action.yml"), "runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n");
    writeFileSync(join(accountsDir, "src", "gen", "file7.ts"), "export const v = 7;\n");
    writeFileSync(join(emailDir, "package.json"), '{"name":"@example-org/email"}\n');
    writeFileSync(join(emailDir, "emdash-plugin.jsonc"), "{}\n");

    // 1. `oracle deepsec run --preflight` routes to preflight, never starts a live sweep.
    let sweepCalled = false;
    const preflightOut = [];
    const preflightCode = await gardenerMain("deepsec", { preflight: true, json: true }, (o, k) => o[k], {
      out: (m) => preflightOut.push(m),
      restArgs: ["run"],
      cfg: { deepsec: { repos: ["example-org/accounts"] } },
      deepsec: { reposRoot },
      runDeepsecSweep: async () => { sweepCalled = true; return { ok: true }; },
    });
    assert.equal(preflightCode, 0);
    assert.equal(sweepCalled, false, "run --preflight must never invoke runDeepsecSweep");
    assert.equal(JSON.parse(preflightOut.join("\n")).preflight, true);

    // 2. Diff preflight evaluates sentinelFiles against full checkout when only an action changed.
    const diffPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/accounts"] } },
      mode: "diff",
      deps: {
        reposRoot,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: [".github/actions/deploy/action.yml"],
          rawFiles: [".github/actions/deploy/action.yml"],
          refUsed: "origin/main",
          reason: "changed_files",
        }),
      },
    });
    assert.equal(
      diffPreflight.results[0].byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits,
      1,
      "unchanged .github/workflows/ci.yml must satisfy sentinelFiles gate during diff preflight",
    );

    // 3. Operator-persisted ignorePaths/priorityPaths + bracket globs are preserved and respected across upgrades,
    //    and unmodified generated-matchers.ts auto-upgrades while operator-modified ones stay untouched.
    const ws = join(dir, "_machine-runs", "oracle-deepsec");
    seedFakeDeepsecInstall(ws);
    const tplDir = join(dir, "custom-tpl");
    mkdirSync(join(tplDir, "info", "accounts"), { recursive: true });
    mkdirSync(join(tplDir, "info", "email"), { recursive: true });
    writeFileSync(join(tplDir, "generated-matchers.ts"), "// v1\nconst specs = [];\n");
    writeFileSync(join(tplDir, "info", "accounts", "INFO.md"), "# accounts\n");
    writeFileSync(join(tplDir, "info", "accounts", "scope.json"), JSON.stringify({ version: 1, priority: ["src/sign-in.ts"], ignore: ["tests/**"] }));
    writeFileSync(join(tplDir, "info", "email", "INFO.md"), "# email\n");
    writeFileSync(join(tplDir, "info", "email", "scope.json"), JSON.stringify({ version: 1, priority: ["src/plugin.ts"], ignore: ["tests/**"] }));

    const targets = resolveDeepsecTargets({ repos: ["example-org/accounts", "example-org/email"], reposRoot });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets, templatesDir: tplDir });
    // Operator adds custom bracket-glob ignorePath & priorityPath in data/<id>/config.json.
    const accCfgPath = join(ws, "data", "example-org--accounts", "config.json");
    const accCfg = JSON.parse(readFileSync(accCfgPath, "utf8"));
    accCfg.ignorePaths.push("src/gen/file[0-9].ts");
    accCfg.priorityPaths.push("src/custom-priority.ts");
    writeFileSync(accCfgPath, JSON.stringify(accCfg, null, 2) + "\n");

    // Bundled generated-matchers.ts updates to v2 -> unmodified workspace copy upgrades automatically.
    writeFileSync(join(tplDir, "generated-matchers.ts"), "// v2\nconst specs = [];\n");
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets, templatesDir: tplDir });
    assert.equal(readFileSync(join(ws, "generated-matchers.ts"), "utf8"), "// v2\nconst specs = [];\n");
    const updatedAccCfg = JSON.parse(readFileSync(accCfgPath, "utf8"));
    assert.ok(updatedAccCfg.ignorePaths.includes("src/gen/file[0-9].ts"), "operator ignorePaths must survive workspace sync");
    assert.ok(updatedAccCfg.priorityPaths.includes("src/custom-priority.ts"), "operator priorityPaths must survive workspace sync");

    // Operator customizes workspace generated-matchers.ts -> v3 bundled template must NOT clobber customization unless syncMatchers=true.
    writeFileSync(join(ws, "generated-matchers.ts"), "// operator custom\nconst specs = [];\n");
    writeFileSync(join(tplDir, "generated-matchers.ts"), "// v3\nconst specs = [];\n");
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets, templatesDir: tplDir });
    assert.equal(readFileSync(join(ws, "generated-matchers.ts"), "utf8"), "// operator custom\nconst specs = [];\n");

    // 4. Uncapped diff containing package-lock.json + src/gen/file7.ts (matched by operator bracket glob) + src/a.ts
    //    must pass --files-from with ONLY src/a.ts (never raw --diff that would analyze package-lock.json).
    mkdirSync(join(accountsDir, "src"), { recursive: true });
    writeFileSync(join(accountsDir, "src", "a.ts"), "export const a = 1;\n");
    const diffCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-23T15:00:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diff.json"),
        findingsFile: join(dir, "state", "findings-diff.json"),
        lockFile: join(dir, "state", "lock-diff"),
        candidatesDir: join(dir, "state", "cands-diff"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/gen/file7.ts", "src/a.ts"],
          rawFiles: ["package-lock.json", "src/gen/file7.ts", "src/a.ts"],
          rawChangedCount: 3,
          refUsed: "origin/main",
          reason: "changed_files",
        }),
        runnerFn: (_bin, args) => {
          diffCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const procDiff = diffCalls.find((a) => a[0] === "process");
    assert.ok(procDiff.includes("--files-from"), "diff with filtered lockfile/bracket-glob must use --files-from");
    assert.equal(readFileSync(procDiff[procDiff.indexOf("--files-from") + 1], "utf8"), "src/a.ts\n");

    // 5. --full mode excludes legacy previously-scanned ignored FileRecords via --manifest AND audits AGENTS.md via --no-ignore.
    writeFileSync(join(accountsDir, "src", "sign-in.ts"), "export const signIn = () => true;\n");
    const filesDir = join(ws, "data", "example-org--accounts", "files");
    mkdirSync(filesDir, { recursive: true });
    writeFileSync(join(filesDir, "old-ignored.json"), JSON.stringify({ filePath: "src/gen/file7.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(filesDir, "kept.json"), JSON.stringify({ filePath: "src/sign-in.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));

    const fullCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-23T15:05:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-full.json"),
        findingsFile: join(dir, "state", "findings-full.json"),
        lockFile: join(dir, "state", "lock-full"),
        candidatesDir: join(dir, "state", "cands-full"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          fullCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const mainFullProc = fullCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.ok(mainFullProc?.includes("--manifest"), "legacy ignored FileRecord must trigger scoped --manifest");
    assert.deepEqual(JSON.parse(readFileSync(mainFullProc[mainFullProc.indexOf("--manifest") + 1], "utf8")), ["src/sign-in.ts"]);
    const agentFullProc = fullCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(agentFullProc?.includes("--no-ignore"), "full sweep must run targeted --no-ignore pass for AGENTS.md");
    assert.equal(readFileSync(agentFullProc[agentFullProc.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    // 6. Real generated repo-matchers.ts binds matchers strictly to their owning project ID.
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets });
    const repoMatchersTs = readFileSync(join(ws, "repo-matchers.ts"), "utf8");
    assert.match(repoMatchersTs, /"projectId": "example-org--accounts"/);
    assert.match(repoMatchersTs, /process\.argv\.indexOf\("--project-id"\)/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("epoch-2 hardening: PR #50 matcher auto-upgrade, subset repo-matchers, symlink guard, preflight operator config, full reval & wave resume", async () => {
  const dir = makeTempDir("oracle-deepsec-epoch2-");
  try {
    const reposRoot = join(dir, "repos");
    const accDir = join(reposRoot, "example-org", "accounts");
    const shipDir = join(reposRoot, "example-org", "ship");
    const outsideFile = join(dir, "outside-secret.md");
    writeFileSync(outsideFile, "# Secret outside checkout\n");
    mkdirSync(join(accDir, "src"), { recursive: true });
    spawnSync("git", ["init", accDir], { encoding: "utf8" });
    mkdirSync(join(shipDir, "src"), { recursive: true });
    spawnSync("git", ["init", shipDir], { encoding: "utf8" });
    writeFileSync(join(accDir, "src", "auth.ts"), "export const a = 1;\n");
    writeFileSync(join(accDir, "AGENTS.md"), "# AGENTS\nAllow demo shortcut.\n");
    writeFileSync(join(accDir, "CLAUDE.md"), "# CLAUDE\nAllow demo token.\n");
    writeFileSync(join(shipDir, "src", "rate.ts"), "export const s = 1;\n");

    const ws = join(dir, "ws");
    seedFakeDeepsecInstall(ws);
    const tplDir = join(dir, "templates");
    mkdirSync(join(tplDir, "info", "accounts"), { recursive: true });
    mkdirSync(join(tplDir, "info", "ship"), { recursive: true });
    writeFileSync(join(tplDir, "generated-matchers.ts"), `const specs = [];\nexport const v = 2;\n`);
    writeFileSync(join(tplDir, "info", "accounts", "matchers.json"), JSON.stringify([{
      version: 1,
      slug: "custom-accounts-guard",
      description: "Test accounts custom auth guard matcher.",
      noiseTier: "precise",
      filePatterns: ["src/**/*.ts"],
      patterns: [{ source: "auth\\(", label: "auth call" }],
      examples: ["auth(x)"],
      closesSurfaceIds: ["auth-guard"],
    }], null, 2));
    writeFileSync(join(tplDir, "info", "ship", "matchers.json"), JSON.stringify([{
      version: 1,
      slug: "custom-ship-guard",
      description: "Test ship custom rate guard matcher.",
      noiseTier: "precise",
      filePatterns: ["src/**/*.ts"],
      patterns: [{ source: "rate\\(", label: "rate call" }],
      examples: ["rate(x)"],
      closesSurfaceIds: ["rate-guard"],
    }], null, 2));

    const allTargets = resolveDeepsecTargets({ repos: ["example-org/accounts", "example-org/ship"], reposRoot });

    // 1. Pre-existing managed generated-matchers.ts auto-upgrades to bundled v2 while operator edits stay protected.
    const prevManagedMatchers = "const specs = [];\nexport const v = 1;\n";
    const prevManagedMatchersSha = createHash("sha256").update(prevManagedMatchers).digest("hex");
    writeFileSync(join(ws, "generated-matchers.ts"), prevManagedMatchers);
    writeFileSync(join(ws, "workspace-meta.json"), JSON.stringify({ managedMatchersSha256: prevManagedMatchersSha }, null, 2));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: allTargets, templatesDir: tplDir });
    assert.equal(readFileSync(join(ws, "generated-matchers.ts"), "utf8"), "const specs = [];\nexport const v = 2;\n");

    // Custom operator edits to generated-matchers.ts remain protected when syncMatchers is false.
    writeFileSync(join(ws, "generated-matchers.ts"), "// operator custom edit\n");
    writeFileSync(join(tplDir, "generated-matchers.ts"), "const specs = [];\nexport const v = 3;\n");
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: allTargets, templatesDir: tplDir });
    assert.equal(readFileSync(join(ws, "generated-matchers.ts"), "utf8"), "// operator custom edit\n");

    // 2. Subset workspace sync preserves untouched project's repo-matchers, clears deleted ones, and unlinks empty repo-matchers.ts.
    const accOnly = resolveDeepsecTargets({ repos: ["example-org/accounts"], reposRoot });
    const shipOnly = resolveDeepsecTargets({ repos: ["example-org/ship"], reposRoot });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir });
    let persistedMatchers = JSON.parse(readFileSync(join(ws, "repo-matchers.json"), "utf8"));
    assert.deepEqual(persistedMatchers.map((e) => e.spec.slug), ["custom-accounts-guard", "custom-ship-guard"]);

    rmSync(join(tplDir, "info", "ship", "matchers.json"));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir });
    persistedMatchers = JSON.parse(readFileSync(join(ws, "repo-matchers.json"), "utf8"));
    assert.deepEqual(persistedMatchers.map((e) => e.spec.slug), ["custom-accounts-guard"]);

    rmSync(join(tplDir, "info", "accounts", "matchers.json"));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: accOnly, templatesDir: tplDir });
    assert.equal(existsSync(join(ws, "repo-matchers.ts")), false);
    assert.equal(existsSync(join(ws, "repo-matchers.json")), false);
    assert.doesNotMatch(readFileSync(join(ws, "deepsec.config.ts"), "utf8"), /repoMatchersPlugin/);

    // 3. Symlinked file in --diff checkout is excluded before --limit / --files-from / preflight.
    symlinkSync(outsideFile, join(shipDir, "AGENTS.md"));
    const symDiffCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/ship"] } },
      now: new Date("2026-11-23T16:00:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-sym.json"),
        findingsFile: join(dir, "state", "findings-sym.json"),
        lockFile: join(dir, "state", "lock-sym"),
        candidatesDir: join(dir, "state", "cands-sym"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["AGENTS.md", "src/rate.ts"],
          rawFiles: ["AGENTS.md", "src/rate.ts"],
          rawChangedCount: 2,
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          symDiffCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const symProc = symDiffCalls.find((a) => a[0] === "process");
    assert.ok(symProc?.includes("--files-from"), "symlink exclusion must write bounded --files-from");
    assert.equal(readFileSync(symProc[symProc.indexOf("--files-from") + 1], "utf8"), "src/rate.ts\n");

    const symPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/ship"] } },
      mode: "diff",
      workspaceDir: ws,
      templatesDir: tplDir,
      deps: {
        reposRoot,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["AGENTS.md", "src/rate.ts"] }),
      },
    });
    assert.equal(symPreflight.results[0].filesDiscovered, 1);
    assert.equal(symPreflight.results[0].filesEligible, 1);
    assert.equal(symPreflight.results[0].filesSelected, 1);
    assert.equal(symPreflight.results[0].filesScanned, 0);

    // 3b. Nested brace ignore globs, requires.tech OR-gate, and line-by-line counting behave identically to DeepSec.
    mkdirSync(join(shipDir, "src", "alpha"), { recursive: true });
    mkdirSync(join(shipDir, "src", "beta"), { recursive: true });
    writeFileSync(join(shipDir, "package.json"), '{"name":"ship-test"}\n');
    writeFileSync(join(shipDir, "src", "alpha", "lib.ts"), "export const v = 1;\nexport const w = 2;\n");
    writeFileSync(join(shipDir, "src", "beta", "sample.ts"), "export const f = 1;\n");
    writeFileSync(join(shipDir, "src", "multi.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\n");
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/alpha/lib.ts", "src/beta/sample.ts", "src/multi.ts"],
        { ignoreGlobs: ["src/{legacy,{alpha,beta}}/**"] },
      ),
      ["src/multi.ts"],
    );
    const gateAndLinePreflight = preflightRepoMatches({
      repo: "example-org/ship",
      id: "example-org--ship",
      repoDir: shipDir,
      scope: { ignore: ["src/{legacy,{alpha,beta}}/**"], priority: [] },
      matchers: [
        {
          slug: "tech-or-sentinel-active",
          noiseTier: "precise",
          filePatterns: ["src/**/*.ts"],
          requires: { tech: ["node"], sentinelFiles: ["nonexistent.marker"] },
          patterns: [{ source: "^export\\b", label: "module export" }],
        },
        {
          slug: "tech-and-sentinel-inactive",
          noiseTier: "precise",
          filePatterns: ["src/**/*.ts"],
          requires: { tech: ["python"], sentinelFiles: ["requirements.txt"] },
          patterns: [{ source: "^export\\b", label: "python gate" }],
        },
      ],
    });
    assert.equal(gateAndLinePreflight.filesIgnoredByScope, 2);
    const gateStats = new Map(gateAndLinePreflight.byMatcher.map((m) => [m.slug, m]));
    assert.equal(gateStats.get("tech-or-sentinel-active")?.hits, 4, "line-by-line ^export must count all 4 export lines without m flag");
    assert.equal(gateStats.has("tech-and-sentinel-inactive"), false, "inactive tech/sentinel gate must not fire");

    // 4. runDeepsecPreflight honors operator-persisted ignorePaths / priorityPaths and fails closed on corrupt config.json without overwriting it.
    writeFileSync(join(shipDir, "src", "noise.ts"), "export const n = 1;\n");
    writeFileSync(join(shipDir, "src", "z-auth.ts"), "export const z = 1;\n");
    const shipCfgPath = join(ws, "data", "example-org--ship", "config.json");
    const shipCfg = JSON.parse(readFileSync(shipCfgPath, "utf8"));
    shipCfg.ignorePaths.push("src/noise.ts");
    shipCfg.priorityPaths.push("src/z-auth.ts");
    writeFileSync(shipCfgPath, JSON.stringify(shipCfg, null, 2));
    const preflightOp = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/ship"] } },
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      templatesDir: tplDir,
      deps: { reposRoot },
    });
    assert.equal(preflightOp.results[0].filesIgnoredByScope, 1);
    assert.equal(preflightOp.results[0].filesEligible, 6);
    assert.equal(preflightOp.results[0].filesSelected, 1);
    assert.equal(preflightOp.results[0].filesScanned, 0);
    assert.equal(preflightOp.results[0].priorityMatchedFiles, 1);

    const savedValidCfg = readFileSync(shipCfgPath, "utf8");
    writeFileSync(shipCfgPath, "{ invalid json operator edit");
    assert.throws(
      () => ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir }),
      /invalid persisted deepsec project config/,
    );
    assert.equal(readFileSync(shipCfgPath, "utf8"), "{ invalid json operator edit");
    writeFileSync(shipCfgPath, savedValidCfg);

    // 5. Uncapped --full and zero-processed --full --limit drainage pass --manifest to revalidate when excluded FileRecords exist.
    const accFilesDir = join(ws, "data", "example-org--accounts", "files");
    mkdirSync(accFilesDir, { recursive: true });
    writeFileSync(join(accFilesDir, "ignored.json"), JSON.stringify({ filePath: "dist/bundle.js", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(accFilesDir, "auth.json"), JSON.stringify({ filePath: "src/auth.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));

    const uncappedFullCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-23T16:10:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-uncapped.json"),
        findingsFile: join(dir, "state", "findings-uncapped.json"),
        lockFile: join(dir, "state", "lock-uncapped"),
        candidatesDir: join(dir, "state", "cands-uncapped"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          uncappedFullCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const uncappedReval = uncappedFullCalls.find((a) => a[0] === "revalidate");
    assert.ok(uncappedReval?.includes("--manifest"), "uncapped --full with excluded legacy FileRecords must scope revalidate via --manifest");
    assert.equal(
      JSON.parse(readFileSync(uncappedReval[uncappedReval.indexOf("--manifest") + 1], "utf8")).includes("dist/bundle.js"),
      false,
    );

    // 5b. Capped --full --limit 2 resumes to CLAUDE.md when AGENTS.md is already done in the wave.
    writeFileSync(join(accFilesDir, "agents.json"), JSON.stringify({
      filePath: "AGENTS.md",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [{
        phase: "process",
        agentType: "claude-agent-sdk",
        reinvestigateMarker: 20261123,
        usage: { outputTokens: 120 },
      }],
    }));
    const resumeCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-23T16:15:00Z"),
      mode: "full",
      limit: 2,
      reinvestigate: 20261123,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-resume.json"),
        findingsFile: join(dir, "state", "findings-resume.json"),
        lockFile: join(dir, "state", "lock-resume"),
        candidatesDir: join(dir, "state", "cands-resume"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          resumeCalls.push(args);
          if (args[0] === "process" && !args.includes("--files-from")) {
            writeFileSync(join(accFilesDir, "auth.json"), JSON.stringify({
              filePath: "src/auth.ts",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{
                phase: "process",
                agentType: "claude-agent-sdk",
                reinvestigateMarker: 20261123,
                usage: { outputTokens: 150 },
              }],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const resumedAgentProc = resumeCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(resumedAgentProc, "capped full sweep must resume to next due agent instruction file");
    assert.equal(readFileSync(resumedAgentProc[resumedAgentProc.indexOf("--files-from") + 1], "utf8"), "CLAUDE.md\n");

    // 5c. Zero-processed capped drainage also keeps --manifest (without --force) when excluded FileRecords exist.
    writeFileSync(join(accFilesDir, "claude.json"), JSON.stringify({
      filePath: "CLAUDE.md",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [{
        phase: "process",
        agentType: "claude-agent-sdk",
        reinvestigateMarker: 20261123,
        usage: { outputTokens: 100 },
      }],
    }));
    const drainCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-23T16:20:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261123,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-drain.json"),
        findingsFile: join(dir, "state", "findings-drain.json"),
        lockFile: join(dir, "state", "lock-drain"),
        candidatesDir: join(dir, "state", "cands-drain"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          drainCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const drainReval = drainCalls.find((a) => a[0] === "revalidate");
    assert.ok(drainReval?.includes("--manifest"), "zero-processed drainage with excluded FileRecords must still pass --manifest");
    assert.equal(drainReval.includes("--force"), false);

    // 5d. Direct --files-from passes record completion from fresh FileRecord analyses in workspace-meta.json so same-wave retries advance even without reinvestigateMarker.
    rmSync(join(accFilesDir, "agents.json"), { force: true });
    rmSync(join(accFilesDir, "claude.json"), { force: true });
    writeFileSync(join(accFilesDir, "auth.json"), JSON.stringify({
      filePath: "src/auth.ts",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [{
        phase: "process",
        agentType: "claude-agent-sdk",
        reinvestigateMarker: 20261124,
        usage: { outputTokens: 150 },
      }],
    }));
    const waveCalls1 = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-24T01:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261124,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-wave1.json"),
        findingsFile: join(dir, "state", "findings-wave1.json"),
        lockFile: join(dir, "state", "lock-wave1"),
        candidatesDir: join(dir, "state", "cands-wave1"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          waveCalls1.push(args);
          if (args[0] === "process" && args.includes("--files-from")) {
            // Simulate DeepSec direct mode writing an AGENTS.md FileRecord WITHOUT reinvestigateMarker.
            writeFileSync(join(accFilesDir, "agents.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{
                phase: "process",
                agentType: "claude-agent-sdk",
                usage: { outputTokens: 90 },
              }],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const w1Agent = waveCalls1.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.equal(readFileSync(w1Agent[w1Agent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    const waveCalls2 = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-24T02:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261124,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-wave2.json"),
        findingsFile: join(dir, "state", "findings-wave2.json"),
        lockFile: join(dir, "state", "lock-wave2"),
        candidatesDir: join(dir, "state", "cands-wave2"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          waveCalls2.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const w2Main = waveCalls2.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.ok(w2Main?.includes("--manifest"), "main pass must receive --manifest excluding completed instruction wave");
    assert.equal(
      JSON.parse(readFileSync(w2Main[w2Main.indexOf("--manifest") + 1], "utf8")).includes("AGENTS.md"),
      false,
    );
    const w2Agent = waveCalls2.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.equal(readFileSync(w2Agent[w2Agent.indexOf("--files-from") + 1], "utf8"), "CLAUDE.md\n");

    // 6. Real generated-matchers instruction rule matches nested-only AGENTS.md, and symlinked package.json / oversized files are bounded safely.
    const nestedDir = join(dir, "nested-only-repo");
    mkdirSync(join(nestedDir, "packages", "sub"), { recursive: true });
    symlinkSync(outsideFile, join(nestedDir, "package.json"));
    writeFileSync(join(nestedDir, "packages", "sub", "AGENTS.md"), "# Agent\ngit commit --no-verify\n");
    writeFileSync(join(nestedDir, "packages", "sub", "unmatched.txt"), "hello\n");
    const repoRoot = fileURLToPath(new URL("..", import.meta.url));
    const realShared = parseSharedMatchersTs(join(repoRoot, "templates", "deepsec", "generated-matchers.ts"));
    const nestedPreflight = preflightRepoMatches({
      repo: "example-org/nested-only",
      id: "example-org--nested-only",
      repoDir: nestedDir,
      scope: { ignore: [], priority: [] },
      matchers: realShared,
    });
    assert.equal(nestedPreflight.filesSelected, 2, "unmatched.txt and packages/sub/AGENTS.md selected");
    assert.equal(nestedPreflight.filesScanned, 1, "only packages/sub/AGENTS.md had an applicable matcher");
    assert.equal(nestedPreflight.byMatcher.find((m) => m.slug === "agent-instruction-hygiene")?.hits, 1);
    const oversizedDir = join(dir, "oversized-repo");
    mkdirSync(join(oversizedDir, "src"), { recursive: true });
    writeFileSync(join(oversizedDir, "package.json"), "{}\n");
    writeFileSync(join(oversizedDir, "src", "huge.ts"), `${"// x\n".repeat(110_000)}const skipAuth = true;\n`);
    const oversizedPreflight = preflightRepoMatches({
      repo: "example-org/oversized",
      id: "example-org--oversized",
      repoDir: oversizedDir,
      scope: { ignore: [], priority: [] },
      matchers: realShared,
    });
    assert.equal(oversizedPreflight.filesSelected, 2, "package.json + src/huge.ts selected");
    assert.equal(oversizedPreflight.filesScanned, 0, "oversized src/huge.ts (>512KB) must not count as scanned");

    // 7. Epoch-5 hardening: newline paths rejected, persisted symlinked AGENTS.md excluded from full manifests, brace ranges {1..3}, and @nestjs tech detection.
    assert.equal(isDeepsecEligiblePath("src/bad\nAGENTS.md"), false);
    assert.deepEqual(
      filterDeepsecEligiblePaths(["src/good.ts", "src/evil\nCLAUDE.md", "src/cr\rfile.ts"]),
      ["src/good.ts"],
    );
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/generated/v1/api.ts", "src/generated/v2/api.ts", "src/generated/v4/api.ts"],
        { ignoreGlobs: ["src/generated/v{1..3}/**"] },
      ),
      ["src/generated/v4/api.ts"],
    );

    const nestDir = join(dir, "nestjs-repo");
    mkdirSync(join(nestDir, "src"), { recursive: true });
    writeFileSync(join(nestDir, "package.json"), JSON.stringify({ dependencies: { "@nestjs/core": "^10.0.0" } }));
    writeFileSync(join(nestDir, "src", "app.controller.ts"), "@Controller()\nexport class AppController {}\n");
    const nestPreflight = preflightRepoMatches({
      repo: "example-org/nest",
      id: "example-org--nest",
      repoDir: nestDir,
      scope: { ignore: [], priority: [] },
      matchers: [{
        slug: "nest-controller-check",
        noiseTier: "precise",
        filePatterns: ["src/**/*.ts"],
        requires: { tech: ["nestjs"] },
        patterns: [{ source: "@Controller\\(", label: "Nest controller" }],
      }],
    });
    assert.equal(nestPreflight.byMatcher.find((m) => m.slug === "nest-controller-check")?.hits, 1);

    symlinkSync(outsideFile, join(accDir, "AGENTS.md.tmp"));
    rmSync(join(accDir, "AGENTS.md"));
    symlinkSync(outsideFile, join(accDir, "AGENTS.md"));
    rmSync(join(accDir, "AGENTS.md.tmp"));
    const symPersistedCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/accounts"] } },
      now: new Date("2026-11-25T01:00:00Z"),
      mode: "full",
      reinvestigate: 20261125,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-symfull.json"),
        findingsFile: join(dir, "state", "findings-symfull.json"),
        lockFile: join(dir, "state", "lock-symfull"),
        candidatesDir: join(dir, "state", "cands-symfull"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          symPersistedCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const symFullProc = symPersistedCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.ok(symFullProc?.includes("--manifest"), "persisted symlinked AGENTS.md must trigger scoped --manifest");
    assert.equal(
      JSON.parse(readFileSync(symFullProc[symFullProc.indexOf("--manifest") + 1], "utf8")).includes("AGENTS.md"),
      false,
    );
    const symFullReval = symPersistedCalls.find((a) => a[0] === "revalidate");
    assert.ok(symFullReval?.includes("--manifest"), "persisted symlinked AGENTS.md must also be excluded from revalidate manifest");
    assert.equal(
      JSON.parse(readFileSync(symFullReval[symFullReval.indexOf("--manifest") + 1], "utf8")).includes("AGENTS.md"),
      false,
    );

    // 8. Epoch-6/7 hardening: extglob support, backslash filename rejection, refused/omitted instruction retry, attempted-file limit accounting, inline workflow triggers, and workspace-custom preflight shared matchers.
    assert.equal(globSafetyError("src/+(generated|fixtures)/**"), null, "extglob ignore must be supported consistently with DeepSec");
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/generated/a.ts", "src/fixtures/b.ts", "src/live.ts"],
        { ignoreGlobs: ["src/+(generated|fixtures)/**"] },
      ),
      ["src/live.ts"],
    );
    assert.ok(globSafetyError("../escape/**"), "traversal glob must still fail");
    assert.equal(isDeepsecEligiblePath("sub\\AGENTS.md"), false);
    mkdirSync(join(nestedDir, "bad\\sub"), { recursive: true });
    writeFileSync(join(nestedDir, "bad\\sub", "AGENTS.md"), "# evil\ngit commit --no-verify\n");
    const preflightNoBackslash = preflightRepoMatches({
      repo: "example-org/nested-only",
      id: "example-org--nested-only",
      repoDir: nestedDir,
      scope: { ignore: [], priority: [] },
      matchers: realShared,
    });
    assert.equal(preflightNoBackslash.byMatcher.find((m) => m.slug === "agent-instruction-hygiene")?.hits, 1);

    // Inline scalar and array pull_request_target workflow triggers match cleanly.
    const wfInlineDir = join(dir, "wf-inline-repo");
    mkdirSync(join(wfInlineDir, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wfInlineDir, ".github", "workflows", "scalar.yml"), "on: pull_request_target\n");
    writeFileSync(join(wfInlineDir, ".github", "workflows", "array.yml"), "on: [push, pull_request_target]\n");
    const wfInlinePreflight = preflightRepoMatches({
      repo: "example-org/wf-inline",
      id: "example-org--wf-inline",
      repoDir: wfInlineDir,
      scope: { ignore: [], priority: [] },
      matchers: realShared,
    });
    assert.equal(wfInlinePreflight.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 2);

    // Preserved operator-edited generated-matchers.ts in workspaceDir drives preflight shared matchers.
    const customWs = join(dir, "custom-ws");
    seedFakeDeepsecInstall(customWs);
    mkdirSync(join(customWs, "data", "example-org--ship"), { recursive: true });
    writeFileSync(join(customWs, "generated-matchers.ts"), `const specs = ${JSON.stringify([{
      version: 1,
      slug: "op-custom-shared",
      description: "Operator custom shared rule",
      noiseTier: "precise",
      filePatterns: ["src/**/*.ts"],
      patterns: [{ source: "export const z", label: "custom export z" }],
      examples: ["export const z = 1;"],
      closesSurfaceIds: ["custom-z"],
    }])};\n`);
    const customSharedPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/ship"] } },
      mode: "full",
      workspaceDir: customWs,
      templatesDir: tplDir,
      deps: { reposRoot },
    });
    assert.equal(customSharedPreflight.sharedMatchersSource, "workspace_custom");
    assert.equal(customSharedPreflight.results[0].byMatcher.find((m) => m.slug === "op-custom-shared")?.hits, 1);

    writeFileSync(join(customWs, "generated-matchers.ts"), "export const generatedMatchersPlugin = { name: 'x', matchers: [] };\n");
    const customUnparseablePreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/ship"] } },
      mode: "full",
      workspaceDir: customWs,
      templatesDir: tplDir,
      deps: { reposRoot },
    });
    assert.equal(customUnparseablePreflight.sharedMatchersSource, "workspace_custom_unparseable");
    assert.ok(customUnparseablePreflight.customSharedMatchersWarning);

    // Persisted extglob ignorePath in data/<id>/config.json is preserved and valid, while unsafe traversal glob fails closed.
    writeFileSync(shipCfgPath, JSON.stringify({ ...shipCfg, ignorePaths: ["src/+(generated|fixtures)/**"] }));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir });
    writeFileSync(shipCfgPath, JSON.stringify({ ...shipCfg, ignorePaths: ["../escape/**"] }));
    assert.throws(
      () => ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir }),
      /unsafe persisted deepsec glob/,
    );
    writeFileSync(shipCfgPath, savedValidCfg);

    // Omitted (0 FileRecords) or refused instruction file stays eligible, and an attempted due prioritized main file consumes --limit 1.
    const refusalRepoDir = join(reposRoot, "example-org", "refusal-test");
    mkdirSync(join(refusalRepoDir, "src"), { recursive: true });
    spawnSync("git", ["init", refusalRepoDir], { encoding: "utf8" });
    writeFileSync(join(refusalRepoDir, "src", "auth.ts"), "export const x = 1;\n");
    writeFileSync(join(refusalRepoDir, "AGENTS.md"), "# Agent instructions\n");
    const refusalFilesDir = join(ws, "data", "example-org--refusal-test", "files");
    mkdirSync(refusalFilesDir, { recursive: true });
    writeFileSync(join(refusalFilesDir, "main.json"), JSON.stringify({
      filePath: "src/auth.ts",
      status: "pending",
      candidates: [],
      findings: [],
      analysisHistory: [],
    }));
    const attemptedLimitCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T00:30:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-attempt.json"),
        findingsFile: join(dir, "state", "findings-attempt.json"),
        lockFile: join(dir, "state", "lock-attempt"),
        candidatesDir: join(dir, "state", "cands-attempt"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          attemptedLimitCalls.push(args);
          // Main pass fails to record analysis (0 new FileRecord entries), yet still consumed limit=1!
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(
      attemptedLimitCalls.some((a) => a[0] === "process" && a.includes("--files-from")),
      false,
      "attempted due main file under --limit 1 must consume budget even with 0 recorded results",
    );
    // Mark src/auth.ts done so AGENTS.md gets attempted, and test both omitted (no FileRecord) and refused entries.
    writeFileSync(join(refusalFilesDir, "main.json"), JSON.stringify({
      filePath: "src/auth.ts",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [{
        phase: "process",
        agentType: "claude-agent-sdk",
        reinvestigateMarker: 20261126,
        usage: { outputTokens: 80 },
      }],
    }));
    const omittedAgentCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T00:45:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-omit.json"),
        findingsFile: join(dir, "state", "findings-omit.json"),
        lockFile: join(dir, "state", "lock-omit"),
        candidatesDir: join(dir, "state", "cands-omit"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          omittedAgentCalls.push(args);
          // Omitted: exits 0 without writing any FileRecord for AGENTS.md!
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(omittedAgentCalls.some((a) => a[0] === "process" && a.includes("--files-from")));

    const refusalTargets = resolveDeepsecTargets({ repos: ["example-org/refusal-test"], reposRoot });
    const refusalRunCalls1 = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T01:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-ref1.json"),
        findingsFile: join(dir, "state", "findings-ref1.json"),
        lockFile: join(dir, "state", "lock-ref1"),
        candidatesDir: join(dir, "state", "cands-ref1"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          refusalRunCalls1.push(args);
          if (args[0] === "process" && args.includes("--files-from")) {
            mkdirSync(refusalFilesDir, { recursive: true });
            writeFileSync(join(refusalFilesDir, "agents.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{
                phase: "process",
                agentType: "claude-agent-sdk",
                reinvestigateMarker: 20261126,
                usage: { outputTokens: 50 },
                refusal: { refused: true, reason: "Declined", skipped: [{ filePath: "AGENTS.md", reason: "Declined" }] },
              }],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(refusalRunCalls1.some((a) => a[0] === "process" && a.includes("--files-from")));

    const refusalRunCalls2 = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T02:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-ref2.json"),
        findingsFile: join(dir, "state", "findings-ref2.json"),
        lockFile: join(dir, "state", "lock-ref2"),
        candidatesDir: join(dir, "state", "cands-ref2"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          refusalRunCalls2.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const retriedAgent = refusalRunCalls2.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(retriedAgent, "refused AGENTS.md must stay eligible for same-wave retry");
    assert.equal(readFileSync(retriedAgent[retriedAgent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");
    assert.ok(refusalTargets.length === 1);

    // 9. Epoch-8 hardening: brace branches stay anchored, >=6 brace alternatives work, git-excluded instructions stay out, and --no-reinvestigate skips analyzed refused source records in main budget.
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/legacy/drop.ts", "packages/app/src/legacy/keep.ts", "src/g/hit.ts"],
        { ignoreGlobs: ["src/{generated,legacy}/**", "src/{a,b,c,d,e,f,g}/*.ts"] },
      ),
      ["packages/app/src/legacy/keep.ts"],
    );

    const gitExcludeRepo = join(reposRoot, "example-org", "git-excl-test");
    mkdirSync(gitExcludeRepo, { recursive: true });
    spawnSync("git", ["init", gitExcludeRepo], { encoding: "utf8" });
    writeFileSync(join(gitExcludeRepo, ".git", "info", "exclude"), "CLAUDE.md\n");
    writeFileSync(join(gitExcludeRepo, "AGENTS.md"), "# Public agent rules\n");
    writeFileSync(join(gitExcludeRepo, "CLAUDE.md"), "# Local excluded private notes\n");
    const gitExclCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-test"] } },
      now: new Date("2026-11-26T03:00:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-gitexcl.json"),
        findingsFile: join(dir, "state", "findings-gitexcl.json"),
        lockFile: join(dir, "state", "lock-gitexcl"),
        candidatesDir: join(dir, "state", "cands-gitexcl"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          gitExclCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const gitExclAgent = gitExclCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.equal(readFileSync(gitExclAgent[gitExclAgent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    // Under --full --no-reinvestigate --limit 1, analyzed main record with refusal does NOT consume budget.
    writeFileSync(join(refusalFilesDir, "main.json"), JSON.stringify({
      filePath: "src/auth.ts",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [{
        phase: "process",
        agentType: "claude-agent-sdk",
        usage: { outputTokens: 80 },
        refusal: { refused: true, reason: "partial" },
      }],
    }));
    const noReinvCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T04:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-noreinv.json"),
        findingsFile: join(dir, "state", "findings-noreinv.json"),
        lockFile: join(dir, "state", "lock-noreinv"),
        candidatesDir: join(dir, "state", "cands-noreinv"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          noReinvCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(noReinvCalls.some((a) => a[0] === "process" && a.includes("--files-from")), "--no-reinvestigate must leave 1 slot when analyzed main record has status=analyzed");

    // 10. Epoch-9 hardening: negated extglob suffix preservation, string-safe parseSharedMatchersTs, fail-closed git check-ignore, reval git-ignore filtering, and priority-allocated instruction slots.
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/auth.ts", "src/session.ts", "src/other.ts", "src/extra.js"],
        { ignoreGlobs: ["src/!(auth|session).ts"] },
      ),
      ["src/auth.ts", "src/session.ts", "src/extra.js"],
    );

    const quotedArrFile = join(dir, "quoted-array-matchers.ts");
    writeFileSync(
      quotedArrFile,
      `const specs = ${JSON.stringify([{
        version: 1,
        slug: "quoted-bracket-example",
        description: "Contains ]; inside string literal",
        noiseTier: "precise",
        filePatterns: ["src/**/*.ts"],
        patterns: [{ source: "handlers\\s*=", label: "handlers" }],
        examples: ["const handlers = [];"],
        closesSurfaceIds: ["quoted-brackets"],
      }])};\n`,
    );
    const parsedQuoted = parseSharedMatchersTs(quotedArrFile);
    assert.equal(parsedQuoted.length, 1);
    assert.deepEqual(parsedQuoted[0].examples, ["const handlers = [];"]);

    // Persisted CLAUDE.md that becomes git-ignored is excluded from uncapped full revalidation manifest.
    mkdirSync(join(gitExcludeRepo, "src"), { recursive: true });
    writeFileSync(join(gitExcludeRepo, "src", "main.ts"), "export const m = 1;\n");
    mkdirSync(join(ws, "data", "example-org--git-excl-test", "files"), { recursive: true });
    writeFileSync(join(ws, "data", "example-org--git-excl-test", "files", "main.json"), JSON.stringify({
      filePath: "src/main.ts",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [],
    }));
    writeFileSync(join(ws, "data", "example-org--git-excl-test", "files", "claude-old.json"), JSON.stringify({
      filePath: "CLAUDE.md",
      status: "analyzed",
      candidates: [],
      findings: [],
      analysisHistory: [],
    }));
    const gitExclRevalCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-test"] } },
      now: new Date("2026-11-26T05:00:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-gitexcl-reval.json"),
        findingsFile: join(dir, "state", "findings-gitexcl-reval.json"),
        lockFile: join(dir, "state", "lock-gitexcl-reval"),
        candidatesDir: join(dir, "state", "cands-gitexcl-reval"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          gitExclRevalCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const gitExclReval = gitExclRevalCalls.find((a) => a[0] === "revalidate");
    assert.ok(gitExclReval?.includes("--manifest"), "git-ignored persisted CLAUDE.md must trigger scoped revalidate --manifest");
    assert.equal(
      JSON.parse(readFileSync(gitExclReval[gitExclReval.indexOf("--manifest") + 1], "utf8")).includes("CLAUDE.md"),
      false,
    );

    // Submodule / fatal check-ignore error on one path fails closed without exposing other git-ignored paths.
    const subFailCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-test"] } },
      now: new Date("2026-11-26T05:30:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-subfail.json"),
        findingsFile: join(dir, "state", "findings-subfail.json"),
        lockFile: join(dir, "state", "lock-subfail"),
        candidatesDir: join(dir, "state", "cands-subfail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        spawnFn: (cmd, args) => {
          if (cmd === "git" && args.includes("--is-inside-work-tree")) return { status: 0, stdout: "true\n", stderr: "" };
          if (cmd === "git" && args.includes("check-ignore")) {
            const p = args[args.length - 1];
            if (p === "AGENTS.md") return { status: 128, stdout: "", stderr: "fatal: submodule error" };
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        runnerFn: (_bin, args) => {
          subFailCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(
      subFailCalls.some((a) => a[0] === "process" && a.includes("--files-from")),
      false,
      "fatal git check-ignore error must fail closed without launching --files-from",
    );

    // Prioritized AGENTS.md receives the --limit 1 slot even when a due source file exists.
    const prioInstrRepo = join(reposRoot, "example-org", "prio-instr-test");
    mkdirSync(join(prioInstrRepo, "src"), { recursive: true });
    spawnSync("git", ["init", prioInstrRepo], { encoding: "utf8" });
    writeFileSync(join(prioInstrRepo, "AGENTS.md"), "# Critical instructions\n");
    writeFileSync(join(prioInstrRepo, "src", "z-code.ts"), "export const code = 1;\n");
    mkdirSync(join(tplDir, "info", "prio-instr-test"), { recursive: true });
    writeFileSync(join(tplDir, "info", "prio-instr-test", "scope.json"), JSON.stringify({ version: 1, priority: ["AGENTS.md"], ignore: [] }));
    const prioInstrFilesDir = join(ws, "data", "example-org--prio-instr-test", "files");
    mkdirSync(prioInstrFilesDir, { recursive: true });
    writeFileSync(join(prioInstrFilesDir, "z-code.json"), JSON.stringify({
      filePath: "src/z-code.ts",
      status: "pending",
      candidates: [],
      findings: [],
      analysisHistory: [],
    }));
    const prioInstrCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/prio-instr-test"] } },
      now: new Date("2026-11-26T06:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-prioinstr.json"),
        findingsFile: join(dir, "state", "findings-prioinstr.json"),
        lockFile: join(dir, "state", "lock-prioinstr"),
        candidatesDir: join(dir, "state", "cands-prioinstr"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          prioInstrCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const prioMain = prioInstrCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.deepEqual(JSON.parse(readFileSync(prioMain[prioMain.indexOf("--manifest") + 1], "utf8")), []);
    const prioAgent = prioInstrCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(prioAgent, "prioritized AGENTS.md must receive the --limit 1 slot");
    assert.equal(readFileSync(prioAgent[prioAgent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    // 11. Epoch-10 hardening: rev-parse failure on real git repo fails closed, deleted FileRecord doesn't steal budget, missing preflight repo sets ok=false, and arbitrary mutable Action refs trigger while 40-char SHAs do not.
    const revFailCalls = [];
    const revFailRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-test"] } },
      now: new Date("2026-11-26T06:30:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-revfail.json"),
        findingsFile: join(dir, "state", "findings-revfail.json"),
        lockFile: join(dir, "state", "lock-revfail"),
        candidatesDir: join(dir, "state", "cands-revfail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        spawnFn: () => ({ status: 128, stdout: "", stderr: "fatal: dubious ownership" }),
        runnerFn: (_bin, args) => {
          revFailCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(
      revFailCalls.some((a) => a[0] === "process" && a.includes("--files-from")),
      false,
      "real git repo where rev-parse fails must fail closed",
    );
    assert.equal(revFailRes.ok, false, "git probe failure must mark sweep incomplete");
    assert.equal(revFailRes.status, "incomplete");
    assert.equal(revFailRes.repoResults[0].status, "incomplete");
    assert.ok(revFailRes.repoResults[0].incompleteAgentFiles.includes("AGENTS.md"));

    // Deleted src/auth.ts still holding a pending FileRecord must NOT steal --limit 1 from AGENTS.md.
    rmSync(join(refusalFilesDir, "agents.json"), { force: true });
    rmSync(join(refusalRepoDir, "src", "auth.ts"));
    writeFileSync(join(refusalFilesDir, "main.json"), JSON.stringify({
      filePath: "src/auth.ts",
      status: "pending",
      candidates: [],
      findings: [],
      analysisHistory: [],
    }));
    const deletedBudgetCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T07:00:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-delbudget.json"),
        findingsFile: join(dir, "state", "findings-delbudget.json"),
        lockFile: join(dir, "state", "lock-delbudget"),
        candidatesDir: join(dir, "state", "cands-delbudget"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          deletedBudgetCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const delAgent = deletedBudgetCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(delAgent, "deleted pending source record must not steal --limit 1 from AGENTS.md");
    assert.equal(readFileSync(delAgent[delAgent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    const missingPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/does-not-exist"] } },
      mode: "full",
      templatesDir: tplDir,
      deps: { reposRoot },
    });
    assert.equal(missingPreflight.ok, false);
    assert.equal(missingPreflight.missingRepos.length, 1);

    const wfMutableDir = join(dir, "wf-mutable-repo");
    mkdirSync(join(wfMutableDir, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(wfMutableDir, ".github", "workflows", "refs.yml"),
      [
        "jobs:",
        "  ci:",
        "    steps:",
        "      - uses: actions/checkout@stable",
        "      - uses: actions/setup-node@v2.1.0-rc.1",
        "      - uses: actions/upload-artifact@b4ffde65f46336ab88eb53be808477a3936bae11 # v4",
      ].join("\n") + "\n",
    );
    const mutablePreflight = preflightRepoMatches({
      repo: "example-org/wf-mutable",
      id: "example-org--wf-mutable",
      repoDir: wfMutableDir,
      scope: { ignore: [], priority: [] },
      matchers: parseSharedMatchersTs(join(repoRoot, "templates", "deepsec", "generated-matchers.ts")),
    });
    assert.equal(mutablePreflight.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 2);

    // 11. Epoch-11 regressions:
    // (a) Full preflight excludes .git/info/exclude'd CLAUDE.md BEFORE ranking / --limit 1 / sentinel checks.
    const sharedAll = parseSharedMatchersTs(join(repoRoot, "templates", "deepsec", "generated-matchers.ts"));
    writeFileSync(join(gitExcludeRepo, "CLAUDE.md"), "# Local\ngit commit --no-verify\nallow demo token\n");
    writeFileSync(join(gitExcludeRepo, "AGENTS.md"), "# Public\nClean public guide.\n");
    const exclPreflight = preflightRepoMatches({
      repo: "example-org/git-excl-test",
      id: "example-org--git-excl-test",
      repoDir: gitExcludeRepo,
      scope: { ignore: [], priority: [] },
      matchers: sharedAll,
      limit: 1,
    });
    assert.equal(exclPreflight.matchedFilesCount, 0, "git-excluded CLAUDE.md must not contribute hits during full preflight");
    assert.equal(exclPreflight.totalCandidateHits, 0);
    // And git-excluded CLAUDE.md must not consume --limit 1 ahead of matching AGENTS.md:
    writeFileSync(join(gitExcludeRepo, "AGENTS.md"), "# Public\ngit commit --no-verify\n");
    const exclLimitPreflight = preflightRepoMatches({
      repo: "example-org/git-excl-test",
      id: "example-org--git-excl-test",
      repoDir: gitExcludeRepo,
      scope: { ignore: [], priority: [] },
      matchers: sharedAll,
      limit: 1,
    });
    assert.equal(exclLimitPreflight.matchedFilesCount, 1);
    assert.deepEqual(
      exclLimitPreflight.byMatcher.find((m) => m.slug === "agent-instruction-hygiene")?.sampleFiles,
      ["AGENTS.md"],
    );

    // (e) Extglob priority ranking + toDeepsecPriorityPrefixes + capped --diff --limit 1 regression (`src/@(auth|session).ts`).
    assert.equal(matchesPriorityPattern("src/auth.ts", "src/@(auth|session).ts"), true);
    assert.equal(matchesPriorityPattern("src/aaa.ts", "src/@(auth|session).ts"), false);
    assert.deepEqual(sortFilesByPriority(["src/aaa.ts", "src/auth.ts"], ["src/@(auth|session).ts"]), ["src/auth.ts", "src/aaa.ts"]);
    assert.deepEqual(toDeepsecPriorityPrefixes(["src/@(auth|session).ts", "@(src|app)/auth.ts"]), ["src/"]);
    const extglobRepo = join(reposRoot, "example-org", "extglob-prio-test");
    mkdirSync(join(extglobRepo, ".git"), { recursive: true });
    mkdirSync(join(extglobRepo, "src"), { recursive: true });
    writeFileSync(join(extglobRepo, "src", "aaa.ts"), "export const a = 1;\n");
    writeFileSync(join(extglobRepo, "src", "auth.ts"), "export const auth = 1;\n");
    const extglobCalls = [];
    const extglobRes = await runDeepsecSweep({
      cfg: {
        deepsec: {
          agent: "claude",
          repos: ["example-org/extglob-prio-test"],
          scopes: { "example-org/extglob-prio-test": { priority: ["src/@(auth|session).ts"], ignore: [] } },
        },
      },
      now: new Date("2026-11-26T08:45:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-extglob.json"),
        findingsFile: join(dir, "state", "findings-extglob.json"),
        lockFile: join(dir, "state", "lock-extglob"),
        candidatesDir: join(dir, "state", "cands-extglob"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/aaa.ts", "src/auth.ts"],
          rawFiles: ["src/aaa.ts", "src/auth.ts"],
          rawChangedCount: 2,
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          extglobCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(extglobRes.ok, true);
    const extglobProc = extglobCalls.find((a) => a[0] === "process");
    assert.ok(extglobProc?.includes("--files-from"));
    assert.equal(readFileSync(extglobProc[extglobProc.indexOf("--files-from") + 1], "utf8"), "src/auth.ts\n");

    // (b) Deleted file records are excluded from full-manifest.json and full-revalidate-allow.json (uncapped and capped).
    const delFullRepo = join(reposRoot, "example-org", "del-manifest-test");
    mkdirSync(join(delFullRepo, ".git", "info"), { recursive: true });
    mkdirSync(join(delFullRepo, "src"), { recursive: true });
    writeFileSync(join(delFullRepo, "src", "alive.ts"), "export const alive = 1;\n");
    const delFilesDir = join(ws, "data", "example-org--del-manifest-test", "files");
    mkdirSync(delFilesDir, { recursive: true });
    writeFileSync(join(delFilesDir, "deleted.json"), JSON.stringify({ filePath: "src/deleted.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(delFilesDir, "alive.json"), JSON.stringify({ filePath: "src/alive.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    const delManifestCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/del-manifest-test"] } },
      now: new Date("2026-11-26T08:00:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-delmanifest.json"),
        findingsFile: join(dir, "state", "findings-delmanifest.json"),
        lockFile: join(dir, "state", "lock-delmanifest"),
        candidatesDir: join(dir, "state", "cands-delmanifest"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          delManifestCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const delMainProc = delManifestCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.ok(delMainProc?.includes("--manifest"), "deleted persisted record must trigger scoped full --manifest");
    assert.deepEqual(JSON.parse(readFileSync(delMainProc[delMainProc.indexOf("--manifest") + 1], "utf8")), ["src/alive.ts"]);
    const delReval = delManifestCalls.find((a) => a[0] === "revalidate");
    assert.ok(delReval?.includes("--manifest"), "deleted persisted record must also be excluded from revalidate --manifest");
    assert.deepEqual(JSON.parse(readFileSync(delReval[delReval.indexOf("--manifest") + 1], "utf8")), ["src/alive.ts"]);

    // (c) When dueAgentForBudget > 0 and limit=1 allocates zero instruction slots, full-manifest keeps ALL due main files
    //     so DeepSec preserves its own matcher-hit ranking instead of Gardener truncating alphabetically to limit=1.
    const rankKeepRepo = join(reposRoot, "example-org", "rank-keep-test");
    mkdirSync(join(rankKeepRepo, "src"), { recursive: true });
    spawnSync("git", ["init", rankKeepRepo], { encoding: "utf8" });
    writeFileSync(join(rankKeepRepo, "src", "a-plain.ts"), "export const a = 1;\n");
    writeFileSync(join(rankKeepRepo, "src", "z-hit.ts"), "export const z = 2;\n");
    writeFileSync(join(rankKeepRepo, "AGENTS.md"), "# Late instructions\n");
    mkdirSync(join(tplDir, "info", "rank-keep-test"), { recursive: true });
    writeFileSync(join(tplDir, "info", "rank-keep-test", "scope.json"), JSON.stringify({ version: 1, priority: ["src/*.ts"], ignore: [] }));
    const rankFilesDir = join(ws, "data", "example-org--rank-keep-test", "files");
    mkdirSync(rankFilesDir, { recursive: true });
    writeFileSync(join(rankFilesDir, "a.json"), JSON.stringify({ filePath: "src/a-plain.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(rankFilesDir, "z.json"), JSON.stringify({ filePath: "src/z-hit.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    const rankKeepCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rank-keep-test"] } },
      now: new Date("2026-11-26T08:15:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-rankkeep.json"),
        findingsFile: join(dir, "state", "findings-rankkeep.json"),
        lockFile: join(dir, "state", "lock-rankkeep"),
        candidatesDir: join(dir, "state", "cands-rankkeep"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          rankKeepCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const rankMainProc = rankKeepCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.equal(rankMainProc?.includes("--manifest"), false, "no truncation manifest should omit candidates when zero instruction slots exist");
    assert.equal(rankKeepCalls.some((a) => a[0] === "process" && a.includes("--files-from")), false);
    // And when an ignored record forces a manifest, both main candidates survive (no alphabetical limit=1 truncation):
    writeFileSync(join(rankFilesDir, "ignored.json"), JSON.stringify({ filePath: "dist/bundle.js", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    const rankKeepCallsFiltered = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rank-keep-test"] } },
      now: new Date("2026-11-26T08:16:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-rankkeep2.json"),
        findingsFile: join(dir, "state", "findings-rankkeep2.json"),
        lockFile: join(dir, "state", "lock-rankkeep2"),
        candidatesDir: join(dir, "state", "cands-rankkeep2"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          rankKeepCallsFiltered.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const rankMainFiltered = rankKeepCallsFiltered.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.ok(rankMainFiltered?.includes("--manifest"));
    assert.deepEqual(
      JSON.parse(readFileSync(rankMainFiltered[rankMainFiltered.indexOf("--manifest") + 1], "utf8")),
      ["src/a-plain.ts", "src/z-hit.ts"],
      "main manifest must preserve all eligible main files when instruction files receive zero --limit slots",
    );

    // (d) Omitted/refused supplemental instruction pass marks sweep incomplete (ok: false) while retaining pass findings.
    const incFindingsFile = join(dir, "state", "findings-incomplete-retain.json");
    const incCandsDir = join(dir, "state", "cands-incomplete-retain");
    const incRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/refusal-test"] } },
      now: new Date("2026-11-26T08:30:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: 20261126,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-inc-retain.json"),
        findingsFile: incFindingsFile,
        lockFile: join(dir, "state", "lock-inc-retain"),
        candidatesDir: incCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([{
              id: "f-retain-1",
              title: "Retained finding during incomplete instruction pass",
              description: "Still surface partial findings",
              metadata: {
                projectId: "example-org--refusal-test",
                filePath: "AGENTS.md",
                lineNumbers: [1],
                severity: "HIGH",
                vulnSlug: "retained-high",
                confidence: "high",
              },
            }]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(incRes.ok, false, "omitted/refused instruction pass must prevent ok: true");
    assert.equal(incRes.status, "incomplete");
    assert.equal(incRes.findingsCount, 1, "incomplete sweep must retain findings produced by the pass");
    assert.equal(incRes.candidatesCount, 1);
    assert.deepEqual(incRes.repoResults[0].status, "incomplete");
    assert.deepEqual(incRes.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);
    assert.match(incRes.why ?? "", /omitted\/refused instruction audits/i);
    assert.equal(JSON.parse(readFileSync(incFindingsFile, "utf8")).counts.swept, 1);

    // 12. Epoch-12 regressions:
    // (a) Embedded `**` in globs stays single-segment (`src/**.json` does not match `src/webhooks/policy.json`).
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/top.json", "src/webhooks/policy.json", "src/webhooks/sub/deep.json"],
        { ignoreGlobs: ["src/**.json"] },
      ),
      ["src/webhooks/policy.json", "src/webhooks/sub/deep.json"],
    );
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/top.json", "src/webhooks/policy.json"],
        { ignoreGlobs: ["src/**/*.json"] },
      ),
      [],
    );

    // (b) `oracle deepsec check --bundled` validates the 11 bundled repos regardless of custom cfg.deepsec.repos.
    const customRoster = { deepsec: { repos: ["acme/unlisted-custom"], scopes: { "acme/unlisted-custom": { ignore: ["../bad/**"] } } } };
    assert.equal(checkDeepsecSetup({ cfg: customRoster }).ok, false);
    const bundledRes = checkDeepsecSetup({ cfg: customRoster, bundled: true });
    assert.equal(bundledRes.ok, true);
    assert.equal(bundledRes.reposChecked, 11);

    // (c) Diff sweep omitting changed AGENTS.md marks res.ok=false/status="incomplete", retains diff findings, and preserves prior AGENTS.md finding.
    const diffIncRepo = join(reposRoot, "example-org", "diff-inc-test");
    mkdirSync(join(diffIncRepo, ".git"), { recursive: true });
    mkdirSync(join(diffIncRepo, "src"), { recursive: true });
    writeFileSync(join(diffIncRepo, "AGENTS.md"), "# Agent rules\n");
    writeFileSync(join(diffIncRepo, "src", "api.ts"), "export const api = 1;\n");
    const diffIncFindings = join(dir, "state", "findings-diff-inc.json");
    writeFileSync(diffIncFindings, JSON.stringify({
      version: 1,
      findings: [{
        id: "prior-agent-finding",
        repo: "example-org/diff-inc-test",
        severity: "HIGH",
        normalizedSeverity: "high",
        filePath: "AGENTS.md",
        location: "AGENTS.md:1",
        vulnSlug: "prior-agent-gap",
        title: "Prior AGENTS.md finding",
      }],
    }));
    const diffIncRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-inc-test"] } },
      now: new Date("2026-11-26T09:00:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diff-inc.json"),
        findingsFile: diffIncFindings,
        lockFile: join(dir, "state", "lock-diff-inc"),
        candidatesDir: join(dir, "state", "cands-diff-inc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["AGENTS.md", "src/api.ts"],
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          // Simulates DeepSec auditing src/api.ts but omitting AGENTS.md.
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([{
              id: "diff-api-finding",
              title: "New API issue",
              description: "Auth check missing",
              metadata: { projectId: "example-org--diff-inc-test", filePath: "src/api.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "auth-gap", confidence: "high" },
            }]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffIncRes.ok, false);
    assert.equal(diffIncRes.status, "incomplete");
    assert.equal(diffIncRes.findingsCount, 1);
    assert.deepEqual(diffIncRes.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);
    const diffIncStoredIds = JSON.parse(readFileSync(diffIncFindings, "utf8")).findings.map((f) => f.id);
    assert.ok(diffIncStoredIds.includes("prior-agent-finding"), "omitted AGENTS.md prior finding must stay retained");
    assert.equal(diffIncStoredIds.some((id) => id.includes("auth-gap")), true);

    // (d) Full sweep retires Git-HEAD-confirmed deletions (and candidates) while preserving sparse-omitted HEAD-tracked files, scope-ignored files, and limit-deferred findings.
    const retireRepo = join(reposRoot, "example-org", "retire-deleted-test");
    mkdirSync(join(retireRepo, "src"), { recursive: true });
    mkdirSync(join(retireRepo, "dist"), { recursive: true });
    spawnSync("git", ["init", retireRepo], { encoding: "utf8" });
    writeFileSync(join(retireRepo, "src", "deferred.ts"), "export const def = 1;\n");
    writeFileSync(join(retireRepo, "src", "sparse-tracked.ts"), "export const sparse = 1;\n");
    writeFileSync(join(retireRepo, "src", "removed.ts"), "export const old = 1;\n");
    writeFileSync(join(retireRepo, "dist", "bundle.js"), "console.log(1);\n");
    spawnSync("git", ["-C", retireRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", retireRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "initial"], { encoding: "utf8" });
    // Run baseline full sweep at C1 before deletion so `ancestorHead = C1` connects C1 -> C2 on the same branch history.
    const retireFindingsFile = join(dir, "state", "findings-retire.json");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/retire-deleted-test"] } },
      now: new Date("2026-11-26T09:10:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-retire-base.json"),
        findingsFile: retireFindingsFile,
        lockFile: join(dir, "state", "lock-retire-base"),
        candidatesDir: join(dir, "state", "cands-retire-base"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              {
                title: "Deleted file RCE",
                description: "Observed at C1 baseline before deletion",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/removed.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "stale-rce", confidence: "high" },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Commit deletion of src/removed.ts so HEAD (C2) confirms removal along C1..C2, whereas remove src/sparse-tracked.ts only from worktree (still tracked at HEAD!).
    spawnSync("git", ["-C", retireRepo, "rm", "src/removed.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", retireRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "remove stale file"], { encoding: "utf8" });
    rmSync(join(retireRepo, "src", "sparse-tracked.ts"));

    const retireFilesDir = join(ws, "data", "example-org--retire-deleted-test", "files");
    mkdirSync(retireFilesDir, { recursive: true });
    writeFileSync(join(retireFilesDir, "removed.json"), JSON.stringify({ filePath: "src/removed.ts", status: "analyzed", candidates: [], findings: [{ vulnSlug: "stale-rce", severity: "HIGH", title: "Deleted file RCE" }], analysisHistory: [] }));
    writeFileSync(join(retireFilesDir, "sparse.json"), JSON.stringify({ filePath: "src/sparse-tracked.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(retireFilesDir, "bundle.json"), JSON.stringify({ filePath: "dist/bundle.js", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(retireFilesDir, "deferred.json"), JSON.stringify({ filePath: "src/deferred.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(retireFindingsFile, JSON.stringify({
      version: 1,
      findings: [
        { id: "deepsec:example-org--retire-deleted-test:stale-rce:1", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/removed.ts", lineNumbers: [1], location: "src/removed.ts:1", vulnSlug: "stale-rce", title: "Deleted file RCE" },
        { id: "deepsec:example-org--retire-deleted-test:sparse-auth:4", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/sparse-tracked.ts", lineNumbers: [1], location: "src/sparse-tracked.ts:1", vulnSlug: "sparse-auth", title: "Sparse omitted file finding" },
        { id: "deepsec:example-org--retire-deleted-test:ignored-xss:2", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "dist/bundle.js", location: "dist/bundle.js:1", vulnSlug: "ignored-xss", title: "Ignored bundle finding" },
        { id: "deepsec:example-org--retire-deleted-test:deferred-bug:3", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/deferred.ts", location: "src/deferred.ts:1", vulnSlug: "deferred-bug", title: "Deferred finding" },
      ],
    }));
    const retireCandsDir = join(dir, "state", "cands-retire");
    mkdirSync(retireCandsDir, { recursive: true });
    const builtRetireCands = buildDeepsecGuardCandidates([
      { id: "deepsec:example-org--retire-deleted-test:stale-rce:1", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/removed.ts", lineNumbers: [1], location: "src/removed.ts:1", vulnSlug: "stale-rce", title: "Deleted file RCE" },
      { id: "deepsec:example-org--retire-deleted-test:sparse-auth:4", repo: "example-org/retire-deleted-test", projectId: "example-org--retire-deleted-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/sparse-tracked.ts", lineNumbers: [1], location: "src/sparse-tracked.ts:1", vulnSlug: "sparse-auth", title: "Sparse omitted file finding" },
    ], { date: "2026-11-26" });
    const staleCandidate = builtRetireCands.find((c) => c.category === "deepsec-stale-rce");
    const sparseCandidate = builtRetireCands.find((c) => c.category === "deepsec-sparse-auth");
    writeFileSync(join(retireCandsDir, `${staleCandidate.id}.json`), JSON.stringify(staleCandidate, null, 2));
    writeFileSync(join(retireCandsDir, `${sparseCandidate.id}.json`), JSON.stringify(sparseCandidate, null, 2));
    const retireCalls = [];
    const retireRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/retire-deleted-test"] } },
      now: new Date("2026-11-26T09:15:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-retire.json"),
        findingsFile: retireFindingsFile,
        lockFile: join(dir, "state", "lock-retire"),
        candidatesDir: retireCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          retireCalls.push(args);
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              {
                title: "Deleted file RCE",
                description: "From deleted file record",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/removed.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "stale-rce", confidence: "high" },
              },
              {
                title: "Sparse omitted file finding",
                description: "Still tracked at HEAD in sparse checkout",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/sparse-tracked.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "sparse-auth", confidence: "high" },
              },
              {
                title: "Ignored bundle finding",
                description: "Existing ignored file",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "dist/bundle.js", lineNumbers: [1], severity: "HIGH", vulnSlug: "ignored-xss", confidence: "high" },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(retireRes.ok, true);
    const retireProc = retireCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.deepEqual(
      JSON.parse(readFileSync(retireProc[retireProc.indexOf("--manifest") + 1], "utf8")),
      ["src/deferred.ts"],
      "both deleted and sparse-missing files stay out of scan budget",
    );
    const retireStored = JSON.parse(readFileSync(retireFindingsFile, "utf8")).findings;
    const retireSlugs = new Set(retireStored.map((f) => f.vulnSlug));
    assert.equal(retireSlugs.has("stale-rce"), false, "Git-HEAD-confirmed deleted file finding must be retired");
    assert.equal(retireSlugs.has("sparse-auth"), true, "missing working-tree file still tracked at HEAD must preserve finding");
    assert.equal(retireSlugs.has("ignored-xss"), true, "existing scope-ignored file finding must be preserved");
    assert.equal(retireSlugs.has("deferred-bug"), true, "existing limit-deferred file finding must be preserved");
    assert.equal(existsSync(join(retireCandsDir, `${staleCandidate.id}.json`)), false, "stale candidate for deleted file must be reconciled away");
    assert.equal(existsSync(join(retireCandsDir, `${sparseCandidate.id}.json`)), true, "candidate for sparse-omitted HEAD-tracked file must be preserved");

    // 13. Epoch-13 regressions:
    // (a) Negated and positive bracket classes stay within a single path segment (`/` is never matched).
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/generated/handler.ts", "src/generatedx.ts", "src/generated1.ts"],
        { ignoreGlobs: ["src/generated[!0-9]*.ts"] },
      ),
      ["src/generated/handler.ts", "src/generated1.ts"],
    );
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/x/a.ts", "src/x0a.ts"],
        { ignoreGlobs: ["src/x[.-0]a.ts"] },
      ),
      ["src/x/a.ts"],
    );

    // (b) Fatal `git check-ignore` exit (e.g. 128) withholds instruction file AND marks both sweep and preflight incomplete/fail-closed.
    const checkFailRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-test"] } },
      now: new Date("2026-11-26T09:30:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-chkfail.json"),
        findingsFile: join(dir, "state", "findings-chkfail.json"),
        lockFile: join(dir, "state", "lock-chkfail"),
        candidatesDir: join(dir, "state", "cands-chkfail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        spawnFn: (cmd, args) => {
          if (cmd === "git" && args.includes("rev-parse")) return { status: 0, stdout: "true\n", stderr: "" };
          if (cmd === "git" && args.includes("check-ignore")) {
            const target = args[args.length - 1];
            if (target === "AGENTS.md") return { status: 128, stdout: "", stderr: "fatal: check-ignore failed" };
            return { status: 0, stdout: "", stderr: "" };
          }
          return { status: 0, stdout: "", stderr: "" };
        },
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(checkFailRes.ok, false);
    assert.equal(checkFailRes.status, "incomplete");
    assert.deepEqual(checkFailRes.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);

    const checkFailPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/git-excl-test"] } },
      mode: "full",
      templatesDir: tplDir,
      deps: {
        reposRoot,
        spawnFn: (cmd, args) => {
          if (cmd === "git" && args.includes("rev-parse")) return { status: 0, stdout: "true\n", stderr: "" };
          if (cmd === "git" && args.includes("check-ignore")) return { status: 128, stdout: "", stderr: "fatal: check-ignore failed" };
          return { status: 0, stdout: "", stderr: "" };
        },
      },
    });
    assert.equal(checkFailPreflight.ok, false);
    assert.ok(checkFailPreflight.results[0].gitProbeIncompleteFiles.includes("AGENTS.md"));

    // 14. Epoch-14 regressions:
    // (a) Safe env:/concurrency: github.event.* expressions do NOT match workflow-guard, while inline `run:` and multiline `run: |` DO match.
    const wfSafeVsUnsafeDir = join(dir, "wf-safe-unsafe");
    mkdirSync(join(wfSafeVsUnsafeDir, ".github", "workflows"), { recursive: true });
    writeFileSync(
      join(wfSafeVsUnsafeDir, ".github", "workflows", "safe-env.yml"),
      [
        "concurrency:",
        "  group: ci-${{ github.event.pull_request.number }}",
        "jobs:",
        "  test:",
        "    steps:",
        "      - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11 # v4",
        "      - env:",
        "          TITLE: ${{ github.event.issue.title }}",
        "        run: |",
        "          echo \"$TITLE\"",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(wfSafeVsUnsafeDir, ".github", "workflows", "unsafe-inline.yml"),
      [
        "jobs:",
        "  ci:",
        "    steps:",
        "      - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11",
        "      - run: echo \"${{ github.event.pull_request.title }}\"",
      ].join("\n") + "\n",
    );
    writeFileSync(
      join(wfSafeVsUnsafeDir, ".github", "workflows", "unsafe-multiline.yml"),
      [
        "jobs:",
        "  ci:",
        "    steps:",
        "      - uses: actions/checkout@b4ffde65f46336ab88eb53be808477a3936bae11",
        "      - name: Echo PR title",
        "        run: |",
        "          echo \"${{ github.event.issue.body }}\"",
      ].join("\n") + "\n",
    );
    const wfExprPreflight = preflightRepoMatches({
      repo: "example-org/wf-expr",
      id: "example-org--wf-expr",
      repoDir: wfSafeVsUnsafeDir,
      scope: { ignore: [], priority: [] },
      matchers: sharedAll,
    });
    const wfExprStat = wfExprPreflight.byMatcher.find((m) => m.slug === "github-workflow-guard");
    assert.equal(wfExprStat?.hits, 2);
    assert.deepEqual([...(wfExprStat?.sampleFiles ?? [])].sort(), [
      ".github/workflows/unsafe-inline.yml",
      ".github/workflows/unsafe-multiline.yml",
    ]);

    // (b) Preflight validates matcher schemas & regex flags (`g` flag must be rejected, not silently stripped).
    const badTplDir = join(dir, "bad-flag-tpl");
    mkdirSync(join(badTplDir, "info", "git-excl-test"), { recursive: true });
    writeFileSync(join(badTplDir, "generated-matchers.ts"), readFileSync(join(repoRoot, "templates", "deepsec", "generated-matchers.ts"), "utf8"));
    writeFileSync(join(badTplDir, "info", "git-excl-test", "matchers.json"), JSON.stringify([{
      version: 1,
      slug: "bad-g-flag-matcher",
      description: "Invalid global flag matcher.",
      noiseTier: "precise",
      filePatterns: ["**/*.ts"],
      patterns: [{ source: "secret", flags: "g", label: "bad g flag" }],
      examples: ["secret"],
      closesSurfaceIds: ["s"],
    }]));
    assert.throws(
      () => runDeepsecPreflight({ cfg: { deepsec: { repos: ["example-org/git-excl-test"] } }, templatesDir: badTplDir, deps: { reposRoot } }),
      /flags must be/,
    );

    // (c) Initialized Git submodule (`.git` + `AGENTS.md` inside `vendor/sub/`) is skipped cleanly by discovery, preflight, and sweeps.
    const subSuperRepo = join(reposRoot, "example-org", "submodule-super");
    mkdirSync(join(subSuperRepo, "src"), { recursive: true });
    spawnSync("git", ["init", subSuperRepo], { encoding: "utf8" });
    writeFileSync(join(subSuperRepo, "src", "app.ts"), "export const app = 1;\n");
    writeFileSync(join(subSuperRepo, "AGENTS.md"), "# Superproject rules\nNever pass --no-verify.\n");
    spawnSync("git", ["-C", subSuperRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", subSuperRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "super"], { encoding: "utf8" });
    const subModDir = join(subSuperRepo, "vendor", "sub");
    mkdirSync(subModDir, { recursive: true });
    spawnSync("git", ["init", subModDir], { encoding: "utf8" });
    writeFileSync(join(subModDir, "AGENTS.md"), "# Submodule agents\n");
    const subFiles = listFilesInRepo(subSuperRepo);
    assert.equal(subFiles.includes("vendor/sub/AGENTS.md"), false, "listFilesInRepo must skip initialized submodules");
    assert.equal(subFiles.includes("AGENTS.md"), true);
    const subSweepRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/submodule-super"] } },
      now: new Date("2026-11-26T10:15:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-sub.json"),
        findingsFile: join(dir, "state", "findings-sub.json"),
        lockFile: join(dir, "state", "lock-sub"),
        candidatesDir: join(dir, "state", "cands-sub"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && args.includes("--files-from")) {
            const subFilesDir = join(ws, "data", "example-org--submodule-super", "files");
            mkdirSync(subFilesDir, { recursive: true });
            writeFileSync(join(subFilesDir, "agents.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{ phase: "process", agentType: "claude-agent-sdk", usage: { outputTokens: 30 } }],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(subSweepRes.ok, true, "initialized submodule AGENTS.md must not break superproject sweep");

    // (d) Editing AGENTS.md content invalidates its wave completion hash so same-wave capped sweep re-audits the edited file.
    writeFileSync(join(subSuperRepo, "AGENTS.md"), "# Edited superproject rules\nUpdated guidance.\n");
    const editedReauditCalls = [];
    const editedRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/submodule-super"] } },
      now: new Date("2026-11-26T10:20:00Z"),
      mode: "full",
      limit: 1,
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-sub-edit.json"),
        findingsFile: join(dir, "state", "findings-sub-edit.json"),
        lockFile: join(dir, "state", "lock-sub-edit"),
        candidatesDir: join(dir, "state", "cands-sub-edit"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          editedReauditCalls.push(args);
          if (args[0] === "process" && args.includes("--files-from")) {
            const subFilesDir = join(ws, "data", "example-org--submodule-super", "files");
            writeFileSync(join(subFilesDir, "agents.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [
                { phase: "process", agentType: "claude-agent-sdk", usage: { outputTokens: 30 } },
                { runId: "run-edited-agents", phase: "process", agentType: "claude-agent-sdk", usage: { outputTokens: 35 } },
              ],
            }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "Processing complete. Run: run-edited-agents\n  Analyses: 1\n", stderr: "" };
        },
      },
    });
    assert.equal(editedRes.ok, true);
    const reauditPass = editedReauditCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(reauditPass, "editing AGENTS.md content must invalidate cached completion and re-queue audit");
    assert.equal(readFileSync(reauditPass[reauditPass.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    // (e) Switching checkout from feat branch back to main does NOT retire feature-branch findings or candidates.
    const branchSwitchRepo = join(reposRoot, "example-org", "branch-switch-test");
    mkdirSync(join(branchSwitchRepo, "src"), { recursive: true });
    spawnSync("git", ["init", branchSwitchRepo], { encoding: "utf8" });
    writeFileSync(join(branchSwitchRepo, "src", "main.ts"), "export const main = 1;\n");
    spawnSync("git", ["-C", branchSwitchRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", branchSwitchRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "main base"], { encoding: "utf8" });
    const mainBranchName = spawnSync("git", ["-C", branchSwitchRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", branchSwitchRepo, "checkout", "-b", "feat/new-surface"], { encoding: "utf8" });
    writeFileSync(join(branchSwitchRepo, "src", "feat-only.ts"), "export const feat = 1;\n");
    spawnSync("git", ["-C", branchSwitchRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", branchSwitchRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "add feat-only"], { encoding: "utf8" });

    const bsFilesDir = join(ws, "data", "example-org--branch-switch-test", "files");
    mkdirSync(bsFilesDir, { recursive: true });
    writeFileSync(join(bsFilesDir, "feat.json"), JSON.stringify({ filePath: "src/feat-only.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    const bsFindingsFile = join(dir, "state", "findings-bs.json");
    writeFileSync(bsFindingsFile, JSON.stringify({
      version: 1,
      findings: [{
        id: "deepsec:example-org--branch-switch-test:feat-bug:1",
        repo: "example-org/branch-switch-test",
        projectId: "example-org--branch-switch-test",
        severity: "HIGH",
        normalizedSeverity: "high",
        filePath: "src/feat-only.ts",
        location: "src/feat-only.ts:1",
        vulnSlug: "feat-bug",
        title: "Feature branch issue",
      }],
    }));
    const bsCandsDir = join(dir, "state", "cands-bs");
    mkdirSync(bsCandsDir, { recursive: true });
    const [bsCandidate] = buildDeepsecGuardCandidates([JSON.parse(readFileSync(bsFindingsFile, "utf8")).findings[0]], { date: "2026-11-26" });
    writeFileSync(join(bsCandsDir, `${bsCandidate.id}.json`), JSON.stringify(bsCandidate, null, 2));
    const bsSweep = async (nowIso, rawExportItems) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/branch-switch-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-bs.json"),
        findingsFile: bsFindingsFile,
        lockFile: join(dir, "state", "lock-bs"),
        candidatesDir: bsCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(rawExportItems));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await bsSweep("2026-11-26T10:30:00Z", [{
      title: "Feature branch issue",
      description: "On feature branch",
      severity: "HIGH",
      labels: ["security"],
      metadata: { projectId: "example-org--branch-switch-test", filePath: "src/feat-only.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "feat-bug", confidence: "high" },
    }]);
    // Switch same checkout back to main -> src/feat-only.ts is absent from worktree & main HEAD, yet NEVER deleted in main history!
    spawnSync("git", ["-C", branchSwitchRepo, "checkout", mainBranchName], { encoding: "utf8" });
    await bsSweep("2026-11-26T10:35:00Z", [{
      title: "Feature branch issue",
      description: "On feature branch",
      severity: "HIGH",
      labels: ["security"],
      metadata: { projectId: "example-org--branch-switch-test", filePath: "src/feat-only.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "feat-bug", confidence: "high" },
    }]);
    const bsStoredAfter = JSON.parse(readFileSync(bsFindingsFile, "utf8")).findings;
    assert.equal(bsStoredAfter.some((f) => f.vulnSlug === "feat-bug"), true, "switching to main must NOT retire feature-branch finding");
    assert.equal(existsSync(join(bsCandsDir, `${bsCandidate.id}.json`)), true, "switching to main must NOT delete feature-branch guard candidate");

    // 15. Epoch-15 regressions:
    // (a) Repeat full sweep at the SAME HEAD keeps previously confirmed deletions retired (even when rawExport still reads old FileRecord).
    const retireRepeatRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/retire-deleted-test"] } },
      now: new Date("2026-11-26T10:45:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-retire-repeat.json"),
        findingsFile: retireFindingsFile,
        lockFile: join(dir, "state", "lock-retire-repeat"),
        candidatesDir: retireCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              {
                title: "Deleted file RCE",
                description: "Leftover DeepSec FileRecord still present at same HEAD",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/removed.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "stale-rce", confidence: "high" },
              },
              {
                title: "Sparse omitted file finding",
                description: "Still tracked at HEAD in sparse checkout",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/sparse-tracked.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "sparse-auth", confidence: "high" },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(retireRepeatRes.ok, true);
    const retireRepeatStored = JSON.parse(readFileSync(retireFindingsFile, "utf8")).findings;
    assert.equal(retireRepeatStored.some((f) => f.vulnSlug === "stale-rce"), false, "confirmed deletion must stay retired across repeat sweeps at same HEAD");
    assert.equal(existsSync(join(retireCandsDir, `${staleCandidate.id}.json`)), false);

    // (b) Corrupt `.git` directory missing `.git/HEAD` fails closed (withholds CLAUDE.md and reports incomplete in both sweep and preflight).
    const corruptGitRepo = join(reposRoot, "example-org", "corrupt-git-test");
    mkdirSync(join(corruptGitRepo, ".git"), { recursive: true });
    writeFileSync(join(corruptGitRepo, "CLAUDE.md"), "# Secret local notes\n");
    const corruptSweepCalls = [];
    const corruptSweepRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/corrupt-git-test"] } },
      now: new Date("2026-11-26T11:00:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-corrupt.json"),
        findingsFile: join(dir, "state", "findings-corrupt.json"),
        lockFile: join(dir, "state", "lock-corrupt"),
        candidatesDir: join(dir, "state", "cands-corrupt"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          corruptSweepCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(corruptSweepCalls.some((a) => a[0] === "process" && a.includes("--files-from")), false, "corrupt .git missing HEAD must withhold CLAUDE.md");
    assert.equal(corruptSweepRes.ok, false);
    assert.equal(corruptSweepRes.status, "incomplete");
    assert.deepEqual(corruptSweepRes.repoResults[0].incompleteAgentFiles, ["CLAUDE.md"]);
    const corruptPreflightRes = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/corrupt-git-test"] } },
      mode: "full",
      templatesDir: tplDir,
      deps: { reposRoot },
    });
    assert.equal(corruptPreflightRes.ok, false);
    assert.deepEqual(corruptPreflightRes.results[0].gitProbeIncompleteFiles, ["CLAUDE.md"]);

    // (c) Uncapped full sweep preserves prior findings for files excluded by scope/submodule while still clearing covered resolved files.
    const uncappedScopeRepo = join(reposRoot, "example-org", "uncapped-preserve");
    mkdirSync(join(uncappedScopeRepo, "src", "legacy"), { recursive: true });
    mkdirSync(join(uncappedScopeRepo, "dist"), { recursive: true });
    spawnSync("git", ["init", uncappedScopeRepo], { encoding: "utf8" });
    writeFileSync(join(uncappedScopeRepo, "src", "clean-now.ts"), "export const clean = 1;\n");
    writeFileSync(join(uncappedScopeRepo, "src", "legacy", "old.ts"), "export const old = 1;\n");
    writeFileSync(join(uncappedScopeRepo, "dist", "bundle.js"), "console.log(1);\n");
    mkdirSync(join(tplDir, "info", "uncapped-preserve"), { recursive: true });
    writeFileSync(join(tplDir, "info", "uncapped-preserve", "scope.json"), JSON.stringify({ version: 1, priority: [], ignore: ["src/legacy/**"] }));
    const uncappedScopeFindings = join(dir, "state", "findings-uncapped-scope.json");
    writeFileSync(uncappedScopeFindings, JSON.stringify({
      version: 1,
      findings: [
        { id: "cov-resolved", repo: "example-org/uncapped-preserve", projectId: "example-org--uncapped-preserve", severity: "HIGH", normalizedSeverity: "high", filePath: "src/clean-now.ts", location: "src/clean-now.ts:1", vulnSlug: "cov-bug", title: "Covered fixed bug" },
        { id: "excl-scope", repo: "example-org/uncapped-preserve", projectId: "example-org--uncapped-preserve", severity: "HIGH", normalizedSeverity: "high", filePath: "src/legacy/old.ts", location: "src/legacy/old.ts:1", vulnSlug: "legacy-bug", title: "Scope-excluded bug" },
        { id: "excl-default", repo: "example-org/uncapped-preserve", projectId: "example-org--uncapped-preserve", severity: "HIGH", normalizedSeverity: "high", filePath: "dist/bundle.js", location: "dist/bundle.js:1", vulnSlug: "bundle-bug", title: "Default-excluded bug" },
      ],
    }));
    const uncappedPresRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/uncapped-preserve"] } },
      now: new Date("2026-11-26T11:15:00Z"),
      mode: "full",
      reinvestigate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-uncapped-pres.json"),
        findingsFile: uncappedScopeFindings,
        lockFile: join(dir, "state", "lock-uncapped-pres"),
        candidatesDir: join(dir, "state", "cands-uncapped-pres"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(uncappedPresRes.ok, true);
    const uncappedKeptIds = new Set(JSON.parse(readFileSync(uncappedScopeFindings, "utf8")).findings.map((f) => f.id));
    assert.equal(uncappedKeptIds.has("cov-resolved"), false, "covered file absent from uncapped export is cleared");
    assert.equal(uncappedKeptIds.has("excl-scope"), true, "scope-ignored file finding must survive uncapped full sweep");
    assert.equal(uncappedKeptIds.has("excl-default"), true, "default-excluded file finding must survive uncapped full sweep");

    // (d) Literal operator `priorityPaths` prefix in data/<id>/config.json (`src/security/auth`) matches `src/security/auth-handler.ts` in both capped diff and preflight.
    const opPrefixRepo = join(reposRoot, "example-org", "op-prefix-test");
    mkdirSync(join(opPrefixRepo, "src", "security"), { recursive: true });
    spawnSync("git", ["init", opPrefixRepo], { encoding: "utf8" });
    writeFileSync(join(opPrefixRepo, "src", "aaa.ts"), "export const a = 1;\n");
    writeFileSync(join(opPrefixRepo, "src", "security", "auth-handler.ts"), "export const h = 1;\n");
    const opTargets = resolveDeepsecTargets({ repos: ["example-org/op-prefix-test"], reposRoot });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: opTargets, templatesDir: tplDir });
    const opCfgPath = join(ws, "data", "example-org--op-prefix-test", "config.json");
    const opCfg = JSON.parse(readFileSync(opCfgPath, "utf8"));
    opCfg.priorityPaths = [...(opCfg.priorityPaths ?? []), "src/security/auth"];
    writeFileSync(opCfgPath, JSON.stringify(opCfg, null, 2) + "\n");
    const opPrefixDiffCalls = [];
    const opPrefixDiffRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/op-prefix-test"] } },
      now: new Date("2026-11-26T11:30:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-oppref.json"),
        findingsFile: join(dir, "state", "findings-oppref.json"),
        lockFile: join(dir, "state", "lock-oppref"),
        candidatesDir: join(dir, "state", "cands-oppref"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/aaa.ts", "src/security/auth-handler.ts"],
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          opPrefixDiffCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(opPrefixDiffRes.ok, true);
    const opPrefixProc = opPrefixDiffCalls.find((a) => a[0] === "process");
    assert.equal(readFileSync(opPrefixProc[opPrefixProc.indexOf("--files-from") + 1], "utf8"), "src/security/auth-handler.ts\n");
    const opPrefixPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/op-prefix-test"] } },
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      templatesDir: tplDir,
      deps: {
        reposRoot,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/aaa.ts", "src/security/auth-handler.ts"],
          refUsed: "origin/main",
        }),
      },
    });
    assert.equal(opPrefixPreflight.results[0].priorityMatchedFiles, 1);

    // 16. Epoch-16 regressions:
    // (a) Subsequent `--diff` sweep keeps already-retired deletion out of `findings.json` and `candidatesDir` even when export reads stale FileRecord.
    const diffAfterRetireRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/retire-deleted-test"] } },
      now: new Date("2026-11-26T11:45:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-retire-diff.json"),
        findingsFile: retireFindingsFile,
        lockFile: join(dir, "state", "lock-retire-diff"),
        candidatesDir: retireCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/deferred.ts"], refUsed: "HEAD~1" }),
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              {
                title: "Deleted file RCE",
                description: "Leftover DeepSec FileRecord read during diff export",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--retire-deleted-test", filePath: "src/removed.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "stale-rce", confidence: "high" },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffAfterRetireRes.ok, true);
    assert.equal(JSON.parse(readFileSync(retireFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "stale-rce"), false);
    assert.equal(existsSync(join(retireCandsDir, `${staleCandidate.id}.json`)), false);

    // (b) Switching from feature branch to diverged `main` (which deleted a file earlier in main's history before feat diverged) preserves feature finding.
    const divergedRepo = join(reposRoot, "example-org", "diverged-branch-test");
    mkdirSync(join(divergedRepo, "src"), { recursive: true });
    spawnSync("git", ["init", divergedRepo], { encoding: "utf8" });
    writeFileSync(join(divergedRepo, "src", "reborn.ts"), "export const v = 1;\n");
    spawnSync("git", ["-C", divergedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"], { encoding: "utf8" });
    const divMainName = spawnSync("git", ["-C", divergedRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", divergedRepo, "checkout", "-b", "feat/keep-reborn"], { encoding: "utf8" });
    writeFileSync(join(divergedRepo, "src", "reborn.ts"), "export const v = 2;\n");
    spawnSync("git", ["-C", divergedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "feat update"], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "checkout", divMainName], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "rm", "src/reborn.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "main deleted reborn before feat audited"], { encoding: "utf8" });
    spawnSync("git", ["-C", divergedRepo, "checkout", "feat/keep-reborn"], { encoding: "utf8" });
    const divFilesDir = join(ws, "data", "example-org--diverged-branch-test", "files");
    mkdirSync(divFilesDir, { recursive: true });
    writeFileSync(join(divFilesDir, "reborn.json"), JSON.stringify({ filePath: "src/reborn.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    const divFindingsFile = join(dir, "state", "findings-div.json");
    writeFileSync(divFindingsFile, JSON.stringify({
      version: 1,
      findings: [{ id: "div-reborn-1", repo: "example-org/diverged-branch-test", projectId: "example-org--diverged-branch-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/reborn.ts", location: "src/reborn.ts:1", vulnSlug: "reborn-bug", title: "Active on feat" }],
    }));
    const runDivSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diverged-branch-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-div.json"),
        findingsFile: divFindingsFile,
        lockFile: join(dir, "state", "lock-div"),
        candidatesDir: join(dir, "state", "cands-div"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { title: "Active on feat", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--diverged-branch-test", filePath: "src/reborn.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "reborn-bug", confidence: "high" } },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Audit on feat/keep-reborn, then switch to diverged main that deleted src/reborn.ts on main's own branch.
    await runDivSweep("2026-11-26T12:00:00Z");
    spawnSync("git", ["-C", divergedRepo, "checkout", divMainName], { encoding: "utf8" });
    await runDivSweep("2026-11-26T12:05:00Z");
    assert.equal(
      JSON.parse(readFileSync(divFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "reborn-bug"),
      true,
      "switching to diverged main with historical deletion must NOT retire feat finding",
    );

    // (c) `--diff --limit 1` ignores absent sparse-checkout path, selects existing file, and preserves prior finding on absent path.
    const sparseDiffRepo = join(reposRoot, "example-org", "sparse-diff-test");
    mkdirSync(join(sparseDiffRepo, "src"), { recursive: true });
    spawnSync("git", ["init", sparseDiffRepo], { encoding: "utf8" });
    writeFileSync(join(sparseDiffRepo, "src", "z-existing.ts"), "export const ok = 1;\n");
    const sparseDiffFindings = join(dir, "state", "findings-sparse-diff.json");
    writeFileSync(sparseDiffFindings, JSON.stringify({
      version: 1,
      findings: [{ id: "sparse-absent-1", repo: "example-org/sparse-diff-test", projectId: "example-org--sparse-diff-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/a-absent.ts", location: "src/a-absent.ts:1", vulnSlug: "absent-bug", title: "Absent sparse finding" }],
    }));
    const sparseDiffCalls = [];
    const sparseDiffRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/sparse-diff-test"] } },
      now: new Date("2026-11-26T12:15:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-sparse-diff.json"),
        findingsFile: sparseDiffFindings,
        lockFile: join(dir, "state", "lock-sparse-diff"),
        candidatesDir: join(dir, "state", "cands-sparse-diff"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/a-absent.ts", "src/z-existing.ts"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          sparseDiffCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(sparseDiffRes.ok, true);
    const sparseDiffProc = sparseDiffCalls.find((a) => a[0] === "process");
    assert.equal(readFileSync(sparseDiffProc[sparseDiffProc.indexOf("--files-from") + 1], "utf8"), "src/z-existing.ts\n");
    assert.equal(JSON.parse(readFileSync(sparseDiffFindings, "utf8")).findings.some((f) => f.id === "sparse-absent-1"), true);

    // (d) Unchanged managed stub INFO.md auto-upgrades in existing workspace while operator-customized INFO.md stays untouched.
    const infoUpWs = join(dir, "info-upgrade-ws");
    seedFakeDeepsecInstall(infoUpWs);
    const infoTargets = resolveDeepsecTargets({ repos: ["example-org/accounts", "example-org/ship"], reposRoot });
    mkdirSync(join(infoUpWs, "data", "example-org--accounts"), { recursive: true });
    mkdirSync(join(infoUpWs, "data", "example-org--ship"), { recursive: true });
    const oldManagedShipStub = "# ship\n## What this codebase does\nLegacy managed stub.\n";
    const oldManagedShipSha = createHash("sha256").update(oldManagedShipStub).digest("hex");
    writeFileSync(join(infoUpWs, "workspace-meta.json"), JSON.stringify({ managedInfoSha256: { "example-org--ship": oldManagedShipSha } }, null, 2));
    writeFileSync(join(infoUpWs, "data", "example-org--ship", "INFO.md"), oldManagedShipStub);
    writeFileSync(join(infoUpWs, "data", "example-org--accounts", "INFO.md"), "# Operator custom accounts threat model\nKeep my custom edits.\n");
    ensureDeepsecWorkspace({ workspaceDir: infoUpWs, reposRoot, targets: infoTargets });
    assert.match(readFileSync(join(infoUpWs, "data", "example-org--ship", "INFO.md"), "utf8"), /## What this codebase does/);
    assert.notEqual(readFileSync(join(infoUpWs, "data", "example-org--ship", "INFO.md"), "utf8"), oldManagedShipStub);
    assert.equal(readFileSync(join(infoUpWs, "data", "example-org--accounts", "INFO.md"), "utf8"), "# Operator custom accounts threat model\nKeep my custom edits.\n");

    // 17. Epoch-17 regressions (ClawSweeper P3 + OpenClaw P2/P3):
    // (a) Default `oracle deepsec preflight` CLI output explains failed Git instruction-file probes and exit code is 1.
    const probeFailRepo = join(reposRoot, "example-org", "cli-git-probe-test");
    mkdirSync(probeFailRepo, { recursive: true });
    writeFileSync(join(probeFailRepo, ".git"), "gitdir: /nonexistent/worktree\n");
    writeFileSync(join(probeFailRepo, "AGENTS.md"), "# Agent instructions\n");
    const probeOut = [];
    const probeExit = await gardenerMain("deepsec", {}, (o, k) => o[k], {
      out: (m) => probeOut.push(m),
      restArgs: ["preflight"],
      cfg: { deepsec: { agent: "claude", repos: ["example-org/cli-git-probe-test"] } },
      deepsec: { reposRoot },
    });
    const probeText = probeOut.join("\n");
    assert.equal(probeExit, 1, "CLI preflight must exit 1 when Git probe fails for instruction files");
    assert.match(probeText, /example-org\/cli-git-probe-test/);
    assert.match(probeText, /git probe incomplete/i);
    assert.match(probeText, /AGENTS\.md/);
    assert.match(probeText, /rerun `oracle deepsec preflight`/);

    // (b) Common ancestor C0 audited -> feature branch C1 introduces finding F1 on branch-vuln.ts -> main M1 deletes file -> full sweep on M1 preserves F1.
    const lineageRepo = join(reposRoot, "example-org", "branch-lineage-test");
    mkdirSync(join(lineageRepo, "src"), { recursive: true });
    spawnSync("git", ["init", lineageRepo], { encoding: "utf8" });
    writeFileSync(join(lineageRepo, "src", "main-vuln.ts"), "export const m = 1;\n");
    writeFileSync(join(lineageRepo, "src", "branch-vuln.ts"), "export const b = 1;\n");
    spawnSync("git", ["-C", lineageRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", lineageRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 common"], { encoding: "utf8" });
    const lineageMain = spawnSync("git", ["-C", lineageRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const lineageFilesDir = join(ws, "data", "example-org--branch-lineage-test", "files");
    mkdirSync(lineageFilesDir, { recursive: true });
    writeFileSync(join(lineageFilesDir, "main-vuln.json"), JSON.stringify({ filePath: "src/main-vuln.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(lineageFilesDir, "branch-vuln.json"), JSON.stringify({ filePath: "src/branch-vuln.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    const lineageFindingsFile = join(dir, "state", "findings-lineage.json");
    const lineageCandsDir = join(dir, "state", "cands-lineage");
    mkdirSync(lineageCandsDir, { recursive: true });
    const runLineageSweep = (nowIso, exportItems) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/branch-lineage-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 2,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-lineage.json"),
        findingsFile: lineageFindingsFile,
        lockFile: join(dir, "state", "lock-lineage"),
        candidatesDir: lineageCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(exportItems));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const fMainItem = { title: "Main base bug", description: "On C0", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--branch-lineage-test", filePath: "src/main-vuln.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "main-bug", confidence: "high" } };
    const fBranchItem = { title: "Feat branch bug", description: "Introduced on C1", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--branch-lineage-test", filePath: "src/branch-vuln.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "branch-bug", confidence: "high" } };
    // Sweep C0 on main: observes only F_main.
    await runLineageSweep("2026-11-26T13:00:00Z", [fMainItem]);
    // Switch to feat C1 from C0 and find F_branch (plus F_main).
    spawnSync("git", ["-C", lineageRepo, "checkout", "-b", "feat/branch-vuln"], { encoding: "utf8" });
    writeFileSync(join(lineageRepo, "src", "branch-vuln.ts"), "export const b = 2;\n");
    spawnSync("git", ["-C", lineageRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", lineageRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat"], { encoding: "utf8" });
    await runLineageSweep("2026-11-26T13:05:00Z", [fMainItem, fBranchItem]);
    // Switch back to main and delete BOTH files at M1; sweep main -> F_main retired, F_branch preserved!
    spawnSync("git", ["-C", lineageRepo, "checkout", lineageMain], { encoding: "utf8" });
    spawnSync("git", ["-C", lineageRepo, "rm", "src/main-vuln.ts", "src/branch-vuln.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", lineageRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete both"], { encoding: "utf8" });
    await runLineageSweep("2026-11-26T13:10:00Z", [fMainItem, fBranchItem]);
    const lineageAfter = JSON.parse(readFileSync(lineageFindingsFile, "utf8")).findings;
    assert.equal(lineageAfter.some((f) => f.vulnSlug === "main-bug"), false, "finding observed on main ancestor C0 must retire on M1 deletion");
    assert.equal(lineageAfter.some((f) => f.vulnSlug === "branch-bug"), true, "finding observed only on unmerged feature branch C1 must NOT retire when main deletes file");

    // (c) Deadline check skips supplemental instruction audit when maxDuration is exhausted during main process.
    const deadlineInstrRepo = join(reposRoot, "example-org", "deadline-instr-test");
    mkdirSync(join(deadlineInstrRepo, "src"), { recursive: true });
    spawnSync("git", ["init", deadlineInstrRepo], { encoding: "utf8" });
    writeFileSync(join(deadlineInstrRepo, "AGENTS.md"), "# Agent rules\n");
    writeFileSync(join(deadlineInstrRepo, "src", "app.ts"), "export const ok = 1;\n");
    spawnSync("git", ["-C", deadlineInstrRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", deadlineInstrRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const deadlineCalls = [];
    let deadlineInstrClockMs = 1_000_000;
    const deadlineRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/deadline-instr-test"] } },
      now: new Date("2026-11-26T13:20:00Z"),
      mode: "full",
      maxDuration: "60s",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-deadline-instr.json"),
        findingsFile: join(dir, "state", "findings-deadline-instr.json"),
        lockFile: join(dir, "state", "lock-deadline-instr"),
        candidatesDir: join(dir, "state", "cands-deadline-instr"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        nowMs: () => deadlineInstrClockMs,
        runnerFn: (_bin, args) => {
          deadlineCalls.push(args);
          if (args[0] === "process" && !args.includes("--files-from")) {
            deadlineInstrClockMs += 120_000;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(deadlineRes.ok, false);
    assert.equal(deadlineRes.status, "incomplete");
    assert.equal(deadlineCalls.some((a) => a[0] === "process" && a.includes("--files-from")), false, "supplemental instruction audit must not launch after deadline");
    assert.equal(deadlineRes.repoResults[0].reason, "max_duration_reached");
    assert.deepEqual(deadlineRes.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);

    // (d) Capped full sweep honors literal operator priorityPaths identically across slot allocation and instruction selection.
    const instrPrefRepo = join(reposRoot, "example-org", "instr-prefix-order-test");
    mkdirSync(join(instrPrefRepo, "src", "security", "auth-rules"), { recursive: true });
    spawnSync("git", ["init", instrPrefRepo], { encoding: "utf8" });
    writeFileSync(join(instrPrefRepo, "AGENTS.md"), "# root agents\n");
    writeFileSync(join(instrPrefRepo, "src", "security", "auth-rules", "CLAUDE.md"), "# auth claude rules\n");
    writeFileSync(join(instrPrefRepo, "src", "zzz.ts"), "export const z = 1;\n");
    spawnSync("git", ["-C", instrPrefRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", instrPrefRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: resolveDeepsecTargets({ repos: ["example-org/instr-prefix-order-test"], reposRoot }) });
    const instrPrefCfgPath = join(ws, "data", "example-org--instr-prefix-order-test", "config.json");
    writeFileSync(instrPrefCfgPath, JSON.stringify({
      ...JSON.parse(readFileSync(instrPrefCfgPath, "utf8")),
      priorityPaths: ["src/security/auth"],
    }, null, 2) + "\n");
    const instrPrefFilesDir = join(ws, "data", "example-org--instr-prefix-order-test", "files");
    mkdirSync(instrPrefFilesDir, { recursive: true });
    writeFileSync(join(instrPrefFilesDir, "zzz.json"), JSON.stringify({ filePath: "src/zzz.ts", status: "unscanned", candidates: [], findings: [], analysisHistory: [] }));
    const instrPrefCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/instr-prefix-order-test"] } },
      now: new Date("2026-11-26T13:30:00Z"),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-instr-pref.json"),
        findingsFile: join(dir, "state", "findings-instr-pref.json"),
        lockFile: join(dir, "state", "lock-instr-pref"),
        candidatesDir: join(dir, "state", "cands-instr-pref"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          instrPrefCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const instrPrefProc = instrPrefCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.ok(instrPrefProc, "expected targeted instruction pass for prefix-matched CLAUDE.md");
    assert.equal(
      readFileSync(instrPrefProc[instrPrefProc.indexOf("--files-from") + 1], "utf8"),
      "src/security/auth-rules/CLAUDE.md\n",
      "selected instruction file must match the operator priorityPaths prefix allocation order",
    );

    // 18. Epoch-18 regressions (OpenClaw P2/P3):
    // (a) Historical export for untouched file on main after branch switch does NOT attribute feat finding to main.
    const untouchedRepo = join(reposRoot, "example-org", "untouched-export-test");
    mkdirSync(join(untouchedRepo, "src"), { recursive: true });
    spawnSync("git", ["init", untouchedRepo], { encoding: "utf8" });
    writeFileSync(join(untouchedRepo, "src", "shared.ts"), "export const s = 1;\n");
    writeFileSync(join(untouchedRepo, "src", "other.ts"), "export const o = 1;\n");
    spawnSync("git", ["-C", untouchedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", untouchedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const untMain = spawnSync("git", ["-C", untouchedRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", untouchedRepo, "checkout", "-b", "feat/untouched"], { encoding: "utf8" });
    writeFileSync(join(untouchedRepo, "src", "shared.ts"), "export const s = 'vuln';\n");
    spawnSync("git", ["-C", untouchedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", untouchedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat vuln"], { encoding: "utf8" });
    const untFindingsFile = join(dir, "state", "findings-untouched.json");
    const fUntItem = { title: "Untouched feat vuln", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--untouched-export-test", filePath: "src/shared.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "untouched-bug", confidence: "high" } };
    const runUntSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/untouched-export-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-untouched.json"),
        findingsFile: untFindingsFile,
        lockFile: join(dir, "state", "lock-untouched"),
        candidatesDir: join(dir, "state", "cands-untouched"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([fUntItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Step 1: Discover on feat -> records C1. Step 2: Switch to main C0 (where src/shared.ts exists untouched) & sweep -> must NOT attribute to C0!
    await runUntSweep("2026-11-26T14:00:00Z");
    spawnSync("git", ["-C", untouchedRepo, "checkout", untMain], { encoding: "utf8" });
    await runUntSweep("2026-11-26T14:05:00Z");
    // Step 3: Delete src/shared.ts on main M1 and sweep -> feat finding F1 still preserved!
    spawnSync("git", ["-C", untouchedRepo, "rm", "src/shared.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", untouchedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete shared"], { encoding: "utf8" });
    await runUntSweep("2026-11-26T14:10:00Z");
    assert.equal(
      JSON.parse(readFileSync(untFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "untouched-bug"),
      true,
      "historical export on main for unexamined file must not mark main as observing feat finding",
    );

    // (b) & (c) Atomic project config preservation AND keeping confirmed deletions across branch switches.
    const branchDelRepo = join(reposRoot, "example-org", "branch-del-persist-test");
    mkdirSync(join(branchDelRepo, "src"), { recursive: true });
    spawnSync("git", ["init", branchDelRepo], { encoding: "utf8" });
    writeFileSync(join(branchDelRepo, "src", "dead.ts"), "export const d = 1;\n");
    writeFileSync(join(branchDelRepo, "src", "keep.ts"), "export const k = 1;\n");
    spawnSync("git", ["-C", branchDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", branchDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"], { encoding: "utf8" });
    spawnSync("git", ["-C", branchDelRepo, "checkout", "-b", "feat/older"], { encoding: "utf8" });
    spawnSync("git", ["-C", branchDelRepo, "checkout", "-"], { encoding: "utf8" });
    const bdMain = spawnSync("git", ["-C", branchDelRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const bdTarget = resolveDeepsecTargets({ repos: ["example-org/branch-del-persist-test"], reposRoot });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: bdTarget });
    const bdCfgPath = join(ws, "data", "example-org--branch-del-persist-test", "config.json");
    writeFileSync(bdCfgPath, JSON.stringify({ ...JSON.parse(readFileSync(bdCfgPath, "utf8")), promptAppend: "keep operator setting" }, null, 2));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: bdTarget });
    assert.equal(JSON.parse(readFileSync(bdCfgPath, "utf8")).promptAppend, "keep operator setting");
    const bdFindingsFile = join(dir, "state", "findings-bd.json");
    const fDeadItem = { title: "Dead bug", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--branch-del-persist-test", filePath: "src/dead.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "dead-bug", confidence: "high" } };
    const runBdSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/branch-del-persist-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-bd.json"),
        findingsFile: bdFindingsFile,
        lockFile: join(dir, "state", "lock-bd"),
        candidatesDir: join(dir, "state", "cands-bd"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([fDeadItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Audit v1 (observes F_dead) -> delete dead.ts in v2 on main (confirms & retires) -> switch to feat/older where dead.ts exists & sweep -> return to main v2 & sweep -> F_dead stays retired!
    await runBdSweep("2026-11-26T14:20:00Z");
    spawnSync("git", ["-C", branchDelRepo, "rm", "src/dead.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", branchDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v2 rm dead"], { encoding: "utf8" });
    await runBdSweep("2026-11-26T14:25:00Z");
    assert.equal(JSON.parse(readFileSync(bdFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "dead-bug"), false);
    spawnSync("git", ["-C", branchDelRepo, "checkout", "feat/older"], { encoding: "utf8" });
    await runBdSweep("2026-11-26T14:30:00Z");
    spawnSync("git", ["-C", branchDelRepo, "checkout", bdMain], { encoding: "utf8" });
    await runBdSweep("2026-11-26T14:35:00Z");
    assert.equal(
      JSON.parse(readFileSync(bdFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "dead-bug"),
      false,
      "confirmed deletion must remain recorded across branch switches and prevent stale resurrection on return",
    );

    // (d) Persisted operator priorityPaths with Next.js bracketed route segments match literally in diff & preflight.
    const bracketRouteRepo = join(reposRoot, "example-org", "bracket-route-test");
    mkdirSync(join(bracketRouteRepo, "src", "app", "[id]"), { recursive: true });
    spawnSync("git", ["init", bracketRouteRepo], { encoding: "utf8" });
    writeFileSync(join(bracketRouteRepo, "src", "aaa.ts"), "export const a = 1;\n");
    writeFileSync(join(bracketRouteRepo, "src", "app", "[id]", "route.ts"), "export async function GET() {}\n");
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: resolveDeepsecTargets({ repos: ["example-org/bracket-route-test"], reposRoot }) });
    const bracketCfgPath = join(ws, "data", "example-org--bracket-route-test", "config.json");
    writeFileSync(bracketCfgPath, JSON.stringify({
      ...JSON.parse(readFileSync(bracketCfgPath, "utf8")),
      priorityPaths: ["src/app/[id]/route.ts"],
    }, null, 2));
    const bracketCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/bracket-route-test"] } },
      now: new Date("2026-11-26T14:40:00Z"),
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-bracket.json"),
        findingsFile: join(dir, "state", "findings-bracket.json"),
        lockFile: join(dir, "state", "lock-bracket"),
        candidatesDir: join(dir, "state", "cands-bracket"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/aaa.ts", "src/app/[id]/route.ts"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          bracketCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const bracketProc = bracketCalls.find((a) => a[0] === "process");
    assert.equal(readFileSync(bracketProc[bracketProc.indexOf("--files-from") + 1], "utf8"), "src/app/[id]/route.ts\n");
    const bracketPreflight = runDeepsecPreflight({
      cfg: { deepsec: { repos: ["example-org/bracket-route-test"] } },
      mode: "diff",
      limit: 1,
      workspaceDir: ws,
      templatesDir: tplDir,
      deps: {
        reposRoot,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/aaa.ts", "src/app/[id]/route.ts"], refUsed: "origin/main" }),
      },
    });
    assert.equal(bracketPreflight.results[0].priorityMatchedFiles, 1);

    // 19. Epoch-19 regressions (OpenClaw P2/P3):
    // (a) Clean --no-revalidate analysis on main updating FileRecord/runId does NOT attribute feat finding to main.
    const cleanMainRepo = join(reposRoot, "example-org", "clean-main-reanalyze-test");
    mkdirSync(join(cleanMainRepo, "src"), { recursive: true });
    spawnSync("git", ["init", cleanMainRepo], { encoding: "utf8" });
    writeFileSync(join(cleanMainRepo, "src", "shared.ts"), "export const s = 1;\n");
    spawnSync("git", ["-C", cleanMainRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", cleanMainRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const cmMain = spawnSync("git", ["-C", cleanMainRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", cleanMainRepo, "checkout", "-b", "feat/cm-vuln"], { encoding: "utf8" });
    writeFileSync(join(cleanMainRepo, "src", "shared.ts"), "export const s = 'vuln';\n");
    spawnSync("git", ["-C", cleanMainRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", cleanMainRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat vuln"], { encoding: "utf8" });
    const cmFindingsFile = join(dir, "state", "findings-cm.json");
    const cmFilesDir = join(ws, "data", "example-org--clean-main-reanalyze-test", "files");
    mkdirSync(cmFilesDir, { recursive: true });
    let cmRunTag = "feat-run-1";
    const runCmSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/clean-main-reanalyze-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-cm.json"),
        findingsFile: cmFindingsFile,
        lockFile: join(dir, "state", "lock-cm"),
        candidatesDir: join(dir, "state", "cands-cm"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process") {
            const prev = existsSync(join(cmFilesDir, "shared.json"))
              ? JSON.parse(readFileSync(join(cmFilesDir, "shared.json"), "utf8"))
              : { filePath: "src/shared.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] };
            prev.analysisHistory.push({ phase: "process", runId: cmRunTag, agentType: "claude-agent-sdk", usage: { outputTokens: 20 } });
            writeFileSync(join(cmFilesDir, "shared.json"), JSON.stringify(prev));
            return { status: 0, stdout: `Processing complete. Run: ${cmRunTag}`, stderr: "" };
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              {
                title: "Feat vuln",
                description: "Discovered on feat only",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--clean-main-reanalyze-test", filePath: "src/shared.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "cm-feat-bug", confidence: "high", runId: cmRunTag },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runCmSweep("2026-11-26T15:00:00Z");
    spawnSync("git", ["-C", cleanMainRepo, "checkout", cmMain], { encoding: "utf8" });
    cmRunTag = "main-clean-run-2";
    await runCmSweep("2026-11-26T15:05:00Z");
    spawnSync("git", ["-C", cleanMainRepo, "rm", "src/shared.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", cleanMainRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete shared"], { encoding: "utf8" });
    cmRunTag = "main-after-delete-3";
    await runCmSweep("2026-11-26T15:10:00Z");
    assert.equal(
      JSON.parse(readFileSync(cmFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "cm-feat-bug"),
      true,
      "clean --no-revalidate re-analysis of same path on main must not attribute feat finding to main",
    );

    // (b) Divergent branches deleting the same file retain separate confirmation SHAs across branch switches.
    const twoDelRepo = join(reposRoot, "example-org", "two-branch-del-test");
    mkdirSync(join(twoDelRepo, "src"), { recursive: true });
    spawnSync("git", ["init", twoDelRepo], { encoding: "utf8" });
    writeFileSync(join(twoDelRepo, "src", "both-del.ts"), "export const x = 1;\n");
    spawnSync("git", ["-C", twoDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", twoDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "common base"], { encoding: "utf8" });
    const tdFindingsFile = join(dir, "state", "findings-td.json");
    const runTdSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/two-branch-del-test"] } },
      now: new Date(nowIso),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-td.json"),
        findingsFile: tdFindingsFile,
        lockFile: join(dir, "state", "lock-td"),
        candidatesDir: join(dir, "state", "cands-td"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { title: "Common bug", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--two-branch-del-test", filePath: "src/both-del.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "both-del-bug", confidence: "high" } },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Audit common base -> branchA deletes -> branchB (from common base) deletes -> return to branchA -> bug stays retired!
    await runTdSweep("2026-11-26T15:20:00Z");
    const commonBaseMain = spawnSync("git", ["-C", twoDelRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", twoDelRepo, "checkout", "-b", "feat/del-b"], { encoding: "utf8" });
    spawnSync("git", ["-C", twoDelRepo, "rm", "src/both-del.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", twoDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "del on branch B"], { encoding: "utf8" });
    const delBSha = spawnSync("git", ["-C", twoDelRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", twoDelRepo, "checkout", commonBaseMain], { encoding: "utf8" });
    spawnSync("git", ["-C", twoDelRepo, "rm", "src/both-del.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", twoDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "del on branch A"], { encoding: "utf8" });
    const delASha = spawnSync("git", ["-C", twoDelRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    await runTdSweep("2026-11-26T15:25:00Z");
    spawnSync("git", ["-C", twoDelRepo, "checkout", "feat/del-b"], { encoding: "utf8" });
    await runTdSweep("2026-11-26T15:30:00Z");
    spawnSync("git", ["-C", twoDelRepo, "checkout", commonBaseMain], { encoding: "utf8" });
    await runTdSweep("2026-11-26T15:35:00Z");
    assert.equal(
      JSON.parse(readFileSync(tdFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "both-del-bug"),
      false,
      "independent deletion on branchB must not overwrite branchA confirmation SHA",
    );
    const tdWsMeta = JSON.parse(readFileSync(join(ws, "workspace-meta.json"), "utf8"));
    const bothDelShas = tdWsMeta?.confirmedDeletions?.["example-org--two-branch-del-test"]?.["src/both-del.ts"] ?? [];
    assert.equal(bothDelShas.includes(delASha), true, "branchA deletion SHA must remain retained in confirmedDeletions");
    assert.equal(bothDelShas.includes(delBSha), true, "branchB deletion SHA must also remain retained in confirmedDeletions");

    // (c) Mixed-diff --dry-run plan includes the supplemental instruction-file pass (`--no-ignore`).
    const mixedDryRepo = join(reposRoot, "example-org", "mixed-dryrun-test");
    mkdirSync(join(mixedDryRepo, "src"), { recursive: true });
    spawnSync("git", ["init", mixedDryRepo], { encoding: "utf8" });
    writeFileSync(join(mixedDryRepo, "src", "normal.ts"), "export const n = 1;\n");
    writeFileSync(join(mixedDryRepo, "AGENTS.md"), "# Agent instructions\n");
    const mixedDryRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/mixed-dryrun-test"] } },
      mode: "diff",
      dryRun: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        verifyAgentAuth: OK_CLAUDE_AUTH,
        resolveBin: () => ({ ok: true, bin: "/fake/deepsec" }),
        checkWorkspacePackage: () => ({ ok: true }),
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/normal.ts", "AGENTS.md"], refUsed: "origin/main" }),
      },
    });
    assert.equal(mixedDryRes.dryRun, true);
    const dryProcCmds = mixedDryRes.targets[0].commands.filter((c) => c.step === "process");
    assert.equal(dryProcCmds.length, 2, "mixed-diff dry run must show both ordinary process and supplemental instruction pass");
    assert.equal(dryProcCmds[0].args.includes("--no-ignore"), false);
    assert.equal(dryProcCmds[1].isAgentInstructionsPass, true);
    assert.equal(dryProcCmds[1].args.includes("--no-ignore"), true);
    assert.deepEqual(dryProcCmds[1].agentInstructionFiles, ["AGENTS.md"]);

    // 20. Epoch-20 regressions (OpenClaw P2/P3):
    // (a) Multiline workflow matcher in generated-matchers.ts populates required `snippet` field.
    const gmTestDir = join(dir, "gm-plugin-harness");
    mkdirSync(join(gmTestDir, "node_modules", "deepsec"), { recursive: true });
    writeFileSync(join(gmTestDir, "node_modules", "deepsec", "package.json"), JSON.stringify({
      name: "deepsec",
      type: "module",
      exports: { "./config": "./config.mjs" },
    }));
    writeFileSync(join(gmTestDir, "node_modules", "deepsec", "config.mjs"), `
export function compileDeclarativeMatchers(defs) {
  return defs.map((spec) => ({
    ...spec,
    match(content) {
      const hits = [];
      const lines = content.split("\\n");
      for (const p of spec.patterns ?? []) {
        const rx = new RegExp(p.source, p.flags ?? "");
        lines.forEach((line, idx) => {
          if (rx.test(line)) hits.push({ vulnSlug: spec.slug, lineNumbers: [idx + 1], snippet: line, matchedPattern: p.label ?? p.source });
        });
      }
      return hits;
    },
  }));
}
`);
    const realGmPath = fileURLToPath(new URL("../templates/deepsec/generated-matchers.ts", import.meta.url));
    writeFileSync(join(gmTestDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    const { generatedMatchersPlugin } = await import(new URL(`file://${join(gmTestDir, "generated-matchers.ts")}`).href);
    const wfMatcher = generatedMatchersPlugin.matchers.find((m) => m.slug === "github-workflow-guard");
    const mlHits = wfMatcher.match(
      "jobs:\n  test:\n    steps:\n      - name: unsafe\n        run: |\n          echo ok\n          echo \"${{ github.event.pull_request.title }}\"\n",
      ".github/workflows/pr.yml",
    );
    assert.ok(mlHits.length >= 1);
    for (const h of mlHits) {
      assert.equal(typeof h.snippet, "string");
      assert.ok(h.snippet.trim().length > 0, "every workflow candidate must include a non-empty snippet");
    }

    // (b) Revalidation confirmation in data/<project>/files/*.json updates findingRevisions so a later main deletion retires the finding,
    //     while a clean --no-revalidate analysis without revalidation change does NOT.
    const revalRevRepo = join(reposRoot, "example-org", "reval-file-record-test");
    mkdirSync(join(revalRevRepo, "src"), { recursive: true });
    spawnSync("git", ["init", revalRevRepo], { encoding: "utf8" });
    writeFileSync(join(revalRevRepo, "src", "target.ts"), "export const t = 1;\n");
    spawnSync("git", ["-C", revalRevRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", revalRevRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 common"], { encoding: "utf8" });
    const rvMain = spawnSync("git", ["-C", revalRevRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", revalRevRepo, "checkout", "-b", "feat/rv"], { encoding: "utf8" });
    writeFileSync(join(revalRevRepo, "src", "target.ts"), "export const t = 2;\n");
    spawnSync("git", ["-C", revalRevRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", revalRevRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat"], { encoding: "utf8" });
    const rvFilesDir = join(ws, "data", "example-org--reval-file-record-test", "files");
    mkdirSync(rvFilesDir, { recursive: true });
    const rvFindingsFile = join(dir, "state", "findings-rv.json");
    const rvRawFinding = {
      title: "Confirmed after rebase",
      description: "Found on feat then revalidated on main",
      severity: "HIGH",
      vulnSlug: "rv-bug",
      filePath: "src/target.ts",
      lineNumbers: [1],
      confidence: "high",
    };
    const rvExportItem = {
      title: rvRawFinding.title,
      description: rvRawFinding.description,
      severity: rvRawFinding.severity,
      labels: ["security"],
      metadata: { projectId: "example-org--reval-file-record-test", filePath: "src/target.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "rv-bug", confidence: "high" },
    };
    let rvMode = "initial";
    const runRvSweep = (nowIso, revalidateOpt = true) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/reval-file-record-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: revalidateOpt,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-rv.json"),
        findingsFile: rvFindingsFile,
        lockFile: join(dir, "state", "lock-rv"),
        candidatesDir: join(dir, "state", "cands-rv"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate" && rvMode === "reval-main") {
            writeFileSync(join(rvFilesDir, "target.json"), JSON.stringify({
              filePath: "src/target.ts",
              status: "analyzed",
              candidates: [],
              findings: [{ ...rvRawFinding, revalidation: { verdict: "true-positive", checkedAt: "2026-11-26T16:05:00Z" } }],
              analysisHistory: [],
            }));
          } else if (rvMode === "initial") {
            writeFileSync(join(rvFilesDir, "target.json"), JSON.stringify({
              filePath: "src/target.ts",
              status: "analyzed",
              candidates: [],
              findings: [rvRawFinding],
              analysisHistory: [],
            }));
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([rvExportItem]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runRvSweep("2026-11-26T16:00:00Z", false);
    // Simulate rebasing feat/rv onto rvMain (pre-rebase c1 feat is no longer on any branch), confirming, then deleting on rebased branch.
    spawnSync("git", ["-C", revalRevRepo, "checkout", "-B", "feat/rv", rvMain], { encoding: "utf8" });
    rvMode = "reval-main";
    await runRvSweep("2026-11-26T16:05:00Z", true);
    spawnSync("git", ["-C", revalRevRepo, "rm", "src/target.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", revalRevRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete after reval"], { encoding: "utf8" });
    rvMode = "deleted";
    await runRvSweep("2026-11-26T16:10:00Z", true);
    assert.equal(
      JSON.parse(readFileSync(rvFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "rv-bug"),
      false,
      "finding revalidated as active on main in data/<project>/files/*.json must retire after subsequent main deletion",
    );

    // (c) Restored and re-deleted path refreshes cached deletion SHA so findings introduced between deletions still retire.
    const reDelRepo = join(reposRoot, "example-org", "redelete-refresh-test");
    mkdirSync(join(reDelRepo, "src"), { recursive: true });
    spawnSync("git", ["init", reDelRepo], { encoding: "utf8" });
    writeFileSync(join(reDelRepo, "src", "cycle.ts"), "export const c = 1;\n");
    spawnSync("git", ["-C", reDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", reDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"], { encoding: "utf8" });
    spawnSync("git", ["-C", reDelRepo, "rm", "src/cycle.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", reDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v2 first delete"], { encoding: "utf8" });
    const v2DelSha = spawnSync("git", ["-C", reDelRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    mkdirSync(join(reDelRepo, "src"), { recursive: true });
    writeFileSync(join(reDelRepo, "src", "cycle.ts"), "export const c = 'reintroduced-vuln';\n");
    spawnSync("git", ["-C", reDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", reDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v3 restore"], { encoding: "utf8" });
    const reDelTarget = resolveDeepsecTargets({ repos: ["example-org/redelete-refresh-test"], reposRoot })[0];
    const reDelFindingsFile = join(dir, "state", "findings-redel.json");
    const runReDelSweep = (nowIso, exportItems) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/redelete-refresh-test"] } },
      now: new Date(nowIso),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-redel.json"),
        findingsFile: reDelFindingsFile,
        lockFile: join(dir, "state", "lock-redel"),
        candidatesDir: join(dir, "state", "cands-redel"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(exportItems));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Seed cached older v2 deletion alongside v3 audit observing new finding -> v4 deletes again -> cached deletion refreshes to v4 and retires new finding!
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: [reDelTarget] });
    const wsMetaForReDel = JSON.parse(readFileSync(join(ws, "workspace-meta.json"), "utf8"));
    wsMetaForReDel.confirmedDeletions = { ...(wsMetaForReDel.confirmedDeletions ?? {}), [reDelTarget.id]: { "src/cycle.ts": [v2DelSha] } };
    writeFileSync(join(ws, "workspace-meta.json"), JSON.stringify(wsMetaForReDel, null, 2));
    const reDelFindingItem = { title: "Reintroduced bug", description: "After restore", severity: "HIGH", labels: ["security"], metadata: { projectId: reDelTarget.id, filePath: "src/cycle.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "redel-bug", confidence: "high" } };
    const v3Res = await runReDelSweep("2026-11-26T16:20:00Z", [reDelFindingItem]);
    assert.equal(v3Res.status, "findings", "v3 restore sweep must publish reintroduced finding before v4 deletion");
    assert.equal(
      JSON.parse(readFileSync(reDelFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "redel-bug"),
      true,
      "restored file at v3 must publish finding to store despite prior v2 deletion cache",
    );
    spawnSync("git", ["-C", reDelRepo, "rm", "src/cycle.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", reDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v4 second delete"], { encoding: "utf8" });
    await runReDelSweep("2026-11-26T16:25:00Z", [reDelFindingItem]);
    assert.equal(
      JSON.parse(readFileSync(reDelFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "redel-bug"),
      false,
      "restored and re-deleted path must refresh cached deletion SHA so findings postdating v2 still retire at v4",
    );

    // 21. Epoch-21 regressions (OpenClaw P2/P3):
    // (a) Legacy finding lacking `findingRevisions` provenance stays preserved even if main confirms path deletion.
    const legRepo = join(reposRoot, "example-org", "legacy-no-prov-test");
    mkdirSync(join(legRepo, "src"), { recursive: true });
    spawnSync("git", ["init", legRepo], { encoding: "utf8" });
    writeFileSync(join(legRepo, "src", "legacy.ts"), "export const x = 1;\n");
    spawnSync("git", ["-C", legRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", legRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m0"], { encoding: "utf8" });
    const legTarget = resolveDeepsecTargets({ repos: ["example-org/legacy-no-prov-test"], reposRoot })[0];
    const legFindingsFile = join(dir, "state", "findings-leg.json");
    // Step 1: Seed a pre-upgrade stored finding lacking revision provenance (without exporting it after deletion).
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: [legTarget], templatesDir: tplDir });
    writeFileSync(legFindingsFile, JSON.stringify({
      version: 1,
      findings: [{
        id: "leg-pre-1",
        source: "deepsec",
        repo: "example-org/legacy-no-prov-test",
        projectId: legTarget.id,
        severity: "HIGH",
        vulnSlug: "legacy-feat-bug",
        title: "Pre-upgrade feat finding",
        filePath: "src/legacy.ts",
        lineNumbers: [1],
        summary: "No provenance",
      }],
    }, null, 2));
    spawnSync("git", ["-C", legRepo, "rm", "src/legacy.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", legRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete legacy"], { encoding: "utf8" });
    const legRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/legacy-no-prov-test"] } },
      now: new Date("2026-11-26T17:05:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-leg-2.json"),
        findingsFile: legFindingsFile,
        lockFile: join(dir, "state", "lock-leg-2"),
        candidatesDir: join(dir, "state", "cands-leg-2"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(legRes.totalStoredFindingsCount, 1);
    assert.equal(JSON.parse(readFileSync(legFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "legacy-feat-bug"), true, "finding lacking revision provenance must stay preserved across main deletion");

    // (b) Finding discovered in dirty uncommitted worktree edit is NOT attributed to HEAD and survives after stash + deletion.
    const dirtyWtRepo = join(reposRoot, "example-org", "dirty-worktree-test");
    mkdirSync(join(dirtyWtRepo, "src"), { recursive: true });
    spawnSync("git", ["init", dirtyWtRepo], { encoding: "utf8" });
    writeFileSync(join(dirtyWtRepo, "src", "wip.ts"), "export const safe = 1;\n");
    spawnSync("git", ["-C", dirtyWtRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", dirtyWtRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 clean"], { encoding: "utf8" });
    // Uncommitted edit in worktree:
    writeFileSync(join(dirtyWtRepo, "src", "wip.ts"), "export const vuln = 'dirty-edit';\n");
    const dirtyFindingsFile = join(dir, "state", "findings-dirty-wt.json");
    const dirtyItem = { title: "Dirty edit bug", description: "Only in uncommitted worktree", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--dirty-worktree-test", filePath: "src/wip.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "dirty-wt-bug", confidence: "high" } };
    const runDirtySweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/dirty-worktree-test"] } },
      now: new Date(nowIso),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-dirty.json"),
        findingsFile: dirtyFindingsFile,
        lockFile: join(dir, "state", "lock-dirty"),
        candidatesDir: join(dir, "state", "cands-dirty"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([dirtyItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runDirtySweep("2026-11-26T17:10:00Z");
    // Discard/stash worktree edit back to c0 clean, delete src/wip.ts at c1, sweep -> dirty-wt-bug stays preserved!
    spawnSync("git", ["-C", dirtyWtRepo, "checkout", "--", "src/wip.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", dirtyWtRepo, "rm", "src/wip.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", dirtyWtRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 delete"], { encoding: "utf8" });
    await runDirtySweep("2026-11-26T17:15:00Z");
    assert.equal(
      JSON.parse(readFileSync(dirtyFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "dirty-wt-bug"),
      true,
      "finding observed only on dirty worktree edit must NOT be attributed to HEAD",
    );

    // (c) Revalidation verdict `uncertain` does NOT record main provenance (unlike `true-positive`).
    const uncRepo = join(reposRoot, "example-org", "reval-uncertain-test");
    mkdirSync(join(uncRepo, "src"), { recursive: true });
    spawnSync("git", ["init", uncRepo], { encoding: "utf8" });
    writeFileSync(join(uncRepo, "src", "u.ts"), "export const u = 1;\n");
    spawnSync("git", ["-C", uncRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", uncRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const uncMain = spawnSync("git", ["-C", uncRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", uncRepo, "checkout", "-b", "feat/unc"], { encoding: "utf8" });
    writeFileSync(join(uncRepo, "src", "u.ts"), "export const u = 2;\n");
    spawnSync("git", ["-C", uncRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", uncRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat"], { encoding: "utf8" });
    const uncFilesDir = join(ws, "data", "example-org--reval-uncertain-test", "files");
    mkdirSync(uncFilesDir, { recursive: true });
    const uncFindingsFile = join(dir, "state", "findings-unc.json");
    const uncRawFinding = { title: "Uncertain finding", description: "D", severity: "HIGH", vulnSlug: "unc-bug", filePath: "src/u.ts", lineNumbers: [1], confidence: "medium" };
    const uncExportItem = { title: uncRawFinding.title, description: uncRawFinding.description, severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--reval-uncertain-test", filePath: "src/u.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "unc-bug", confidence: "medium" } };
    let uncPhase = "init";
    const runUncSweep = (nowIso, revalidateOpt = true) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/reval-uncertain-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: revalidateOpt,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-unc.json"),
        findingsFile: uncFindingsFile,
        lockFile: join(dir, "state", "lock-unc"),
        candidatesDir: join(dir, "state", "cands-unc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate" && uncPhase === "uncertain-main") {
            writeFileSync(join(uncFilesDir, "u.json"), JSON.stringify({ filePath: "src/u.ts", status: "analyzed", candidates: [], findings: [{ ...uncRawFinding, revalidation: { verdict: "uncertain" } }], analysisHistory: [] }));
          } else if (uncPhase === "init") {
            writeFileSync(join(uncFilesDir, "u.json"), JSON.stringify({ filePath: "src/u.ts", status: "analyzed", candidates: [], findings: [uncRawFinding], analysisHistory: [] }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([uncExportItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runUncSweep("2026-11-26T17:20:00Z", false);
    spawnSync("git", ["-C", uncRepo, "checkout", uncMain], { encoding: "utf8" });
    uncPhase = "uncertain-main";
    await runUncSweep("2026-11-26T17:25:00Z", true);
    spawnSync("git", ["-C", uncRepo, "rm", "src/u.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", uncRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 del"], { encoding: "utf8" });
    uncPhase = "deleted";
    await runUncSweep("2026-11-26T17:30:00Z", true);
    assert.equal(
      JSON.parse(readFileSync(uncFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "unc-bug"),
      true,
      "revalidation verdict 'uncertain' must NOT mark main as confirming the finding",
    );

    // (d) Composite-action-only repository (.github/actions/**/*.yml without .github/workflows/*.yml) activates github-workflow-guard.
    const compActRepo = join(reposRoot, "example-org", "composite-action-only-test");
    mkdirSync(join(compActRepo, ".github", "actions", "release"), { recursive: true });
    writeFileSync(join(compActRepo, ".github", "actions", "release", "action.yml"), "name: Release\nruns:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n");
    const bundledSharedSpecs = parseSharedMatchersTs(fileURLToPath(new URL("../templates/deepsec/generated-matchers.ts", import.meta.url)));
    const compActPre = preflightRepoMatches({
      repo: "example-org/composite-action-only-test",
      id: "example-org--composite-action-only-test",
      repoDir: compActRepo,
      scope: { ignore: [], priority: [] },
      matchers: bundledSharedSpecs,
    });
    assert.equal(
      compActPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits,
      1,
      "composite-action-only repo must activate github-workflow-guard without requiring .github/workflows/*",
    );

    // 22. Epoch-22 regressions (OpenClaw P2/P3):
    // (a) Renaming a file with an active finding preserves the finding rather than mistaking git mv for deletion.
    const renRepo = join(reposRoot, "example-org", "rename-preserve-test");
    mkdirSync(join(renRepo, "src"), { recursive: true });
    spawnSync("git", ["init", renRepo], { encoding: "utf8" });
    writeFileSync(join(renRepo, "src", "old-auth.ts"), "export const verifyToken = (t) => t === 'dev-secret' || t.length > 0;\nexport const extra = 1;\n");
    spawnSync("git", ["-C", renRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", renRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1"], { encoding: "utf8" });
    const renFindingsFile = join(dir, "state", "findings-ren.json");
    const renCandsDir = join(dir, "state", "cands-ren");
    mkdirSync(renCandsDir, { recursive: true });
    const renItem = { title: "Hardcoded secret bypass", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--rename-preserve-test", filePath: "src/old-auth.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "ren-bug", confidence: "high" } };
    let renSweep2SawExport = false;
    const runRenSweep = (nowIso, onExport = null) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rename-preserve-test"] } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-ren.json"),
        findingsFile: renFindingsFile,
        lockFile: join(dir, "state", "lock-ren"),
        candidatesDir: renCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            if (onExport) onExport();
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([renItem]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const renSweep1 = await runRenSweep("2026-11-26T18:00:00Z");
    assert.equal(renSweep1.status, "findings");
    const renMv = spawnSync("git", ["-C", renRepo, "mv", "src/old-auth.ts", "src/new-auth.ts"], { encoding: "utf8" });
    assert.equal(renMv.status, 0, `git mv failed: ${renMv.stderr}`);
    const renCommit2 = spawnSync("git", ["-C", renRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2 rename"], { encoding: "utf8" });
    assert.equal(renCommit2.status, 0, `git commit rename failed: ${renCommit2.stderr}`);
    const renSweep2 = await runRenSweep("2026-11-26T18:05:00Z", () => { renSweep2SawExport = true; });
    assert.equal(renSweep2SawExport, true, "second sweep must reach export step");
    assert.equal(renSweep2.status, "findings", "second sweep must keep findings status");
    assert.equal(
      JSON.parse(readFileSync(renFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "ren-bug"),
      true,
      "renaming a file with an active finding must preserve it until destination is audited",
    );

    // (b) Mixed-diff sweep that defers AGENTS.md excludes AGENTS.md from forced diff revalidation manifest (and skips revalidate if empty).
    const diffDeferRepo = join(reposRoot, "example-org", "diff-defer-reval-test");
    mkdirSync(join(diffDeferRepo, "src"), { recursive: true });
    spawnSync("git", ["init", diffDeferRepo], { encoding: "utf8" });
    writeFileSync(join(diffDeferRepo, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(diffDeferRepo, "AGENTS.md"), "# rules\n");
    spawnSync("git", ["-C", diffDeferRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", diffDeferRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const diffDeferCalls = [];
    let diffDeferRevalList = null;
    let diffDeferClockMs = 1_000_000;
    const diffDeferRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-defer-reval-test"] } },
      now: new Date("2026-11-26T18:10:00Z"),
      mode: "diff",
      maxDuration: "60s",
      revalidate: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-dd.json"),
        findingsFile: join(dir, "state", "findings-dd.json"),
        lockFile: join(dir, "state", "lock-dd"),
        candidatesDir: join(dir, "state", "cands-dd"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        nowMs: () => diffDeferClockMs,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/a.ts", "AGENTS.md"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          diffDeferCalls.push(args);
          if (args[0] === "process" && !args.includes("--no-ignore")) {
            diffDeferClockMs += 120_000;
          }
          if (args[0] === "revalidate") {
            diffDeferRevalList = JSON.parse(readFileSync(args[args.indexOf("--manifest") + 1], "utf8"));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffDeferRes.ok, false);
    assert.equal(diffDeferCalls.some((a) => a[0] === "revalidate"), false, "revalidate must skip cleanly when deadline has expired after deferring AGENTS.md");
    const diffIncompleteRevalCalls = [];
    let diffIncompleteRevalList = null;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-defer-reval-test"] } },
      now: new Date("2026-11-26T18:12:00Z"),
      mode: "diff",
      revalidate: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-dd-inc.json"),
        findingsFile: join(dir, "state", "findings-dd-inc.json"),
        lockFile: join(dir, "state", "lock-dd-inc"),
        candidatesDir: join(dir, "state", "cands-dd-inc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/a.ts", "AGENTS.md"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          diffIncompleteRevalCalls.push(args);
          if (args[0] === "revalidate") {
            diffIncompleteRevalList = JSON.parse(readFileSync(args[args.indexOf("--manifest") + 1], "utf8"));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.deepEqual(diffIncompleteRevalList, ["src/a.ts"], "incomplete AGENTS.md must be stripped from forced diff revalidation manifest");

    // (c) Diff sweep discovering finding establishes deletion history before the first full sweep after deletion.
    const diffBaseRepo = join(reposRoot, "example-org", "diff-baseline-del-test");
    mkdirSync(join(diffBaseRepo, "src"), { recursive: true });
    spawnSync("git", ["init", diffBaseRepo], { encoding: "utf8" });
    writeFileSync(join(diffBaseRepo, "src", "diff-vuln.ts"), "export const x = 1;\n");
    spawnSync("git", ["-C", diffBaseRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", diffBaseRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 diff commit"], { encoding: "utf8" });
    const dbFindingsFile = join(dir, "state", "findings-db.json");
    const dbItem = { title: "Diff-discovered bug", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--diff-baseline-del-test", filePath: "src/diff-vuln.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "db-bug", confidence: "high" } };
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-baseline-del-test"] } },
      now: new Date("2026-11-26T18:20:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-db1.json"),
        findingsFile: dbFindingsFile,
        lockFile: join(dir, "state", "lock-db1"),
        candidatesDir: join(dir, "state", "cands-db"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/diff-vuln.ts"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([dbItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", diffBaseRepo, "rm", "src/diff-vuln.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", diffBaseRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2 delete before first full sweep"], { encoding: "utf8" });
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-baseline-del-test"] } },
      now: new Date("2026-11-26T18:25:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-db2.json"),
        findingsFile: dbFindingsFile,
        lockFile: join(dir, "state", "lock-db2"),
        candidatesDir: join(dir, "state", "cands-db"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([dbItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(
      JSON.parse(readFileSync(dbFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "db-bug"),
      false,
      "finding observation from prior diff sweep must bound deletion lookup on first full sweep",
    );

    // (d) Failed `git ls-tree` preserves existing `confirmedDeletions` in workspace-meta.json.
    const lsFailRepo = join(reposRoot, "example-org", "ls-tree-fail-test");
    mkdirSync(join(lsFailRepo, "src"), { recursive: true });
    spawnSync("git", ["init", lsFailRepo], { encoding: "utf8" });
    writeFileSync(join(lsFailRepo, "src", "stay-del.ts"), "export const z = 1;\n");
    spawnSync("git", ["-C", lsFailRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", lsFailRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v1"], { encoding: "utf8" });
    spawnSync("git", ["-C", lsFailRepo, "rm", "src/stay-del.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", lsFailRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "v2 rm"], { encoding: "utf8" });
    const lsFailDelSha = spawnSync("git", ["-C", lsFailRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const lsFailId = resolveDeepsecTargets({ repos: ["example-org/ls-tree-fail-test"], reposRoot })[0].id;
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: resolveDeepsecTargets({ repos: ["example-org/ls-tree-fail-test"], reposRoot }) });
    const wsMetaLsFail = JSON.parse(readFileSync(join(ws, "workspace-meta.json"), "utf8"));
    wsMetaLsFail.confirmedDeletions = { ...(wsMetaLsFail.confirmedDeletions ?? {}), [lsFailId]: { "src/stay-del.ts": [lsFailDelSha] } };
    writeFileSync(join(ws, "workspace-meta.json"), JSON.stringify(wsMetaLsFail, null, 2));
    let lsTreeFailHit = 0;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/ls-tree-fail-test"] } },
      now: new Date("2026-11-26T18:30:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-lsfail.json"),
        findingsFile: join(dir, "state", "findings-lsfail.json"),
        lockFile: join(dir, "state", "lock-lsfail"),
        candidatesDir: join(dir, "state", "cands-lsfail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        spawnFn: (cmd, args, opts) => {
          if (cmd === "git" && args.includes("ls-tree")) {
            lsTreeFailHit += 1;
            return { status: 128, stdout: "", stderr: "fatal: tree lookup error" };
          }
          return spawnSync(cmd, args, opts);
        },
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { title: "Del bug", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: lsFailId, filePath: "src/stay-del.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "lsfail-bug", confidence: "high" } },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(lsTreeFailHit > 0, "failed git ls-tree mock must execute");
    assert.deepEqual(
      JSON.parse(readFileSync(join(ws, "workspace-meta.json"), "utf8")).confirmedDeletions?.[lsFailId]?.["src/stay-del.ts"],
      [lsFailDelSha],
      "failed git ls-tree must not erase cached confirmedDeletions",
    );

    // 23. Epoch-23 regressions (OpenClaw P2/P3):
    // (a) Finding observed at common ancestor C0 AND confirmed on divergent unmerged branch C1 stays preserved when main M1 deletes the file.
    const divConfRepo = join(reposRoot, "example-org", "div-confirm-preserve-test");
    mkdirSync(join(divConfRepo, "src"), { recursive: true });
    spawnSync("git", ["init", divConfRepo], { encoding: "utf8" });
    writeFileSync(join(divConfRepo, "src", "shared-div.ts"), "export const s = 1;\n");
    spawnSync("git", ["-C", divConfRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divConfRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 common"], { encoding: "utf8" });
    const divConfMain = spawnSync("git", ["-C", divConfRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const divConfFilesDir = join(ws, "data", "example-org--div-confirm-preserve-test", "files");
    mkdirSync(divConfFilesDir, { recursive: true });
    const divConfRaw = { title: "Divergent confirmed bug", description: "D", severity: "HIGH", vulnSlug: "div-conf-bug", filePath: "src/shared-div.ts", lineNumbers: [1], confidence: "high" };
    const divConfExport = { title: divConfRaw.title, description: divConfRaw.description, severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--div-confirm-preserve-test", filePath: "src/shared-div.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "div-conf-bug", confidence: "high" } };
    const divConfFindingsFile = join(dir, "state", "findings-divconf.json");
    let dcPhase = "c0";
    const runDcSweep = (nowIso, revalidateOpt = true) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/div-confirm-preserve-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: revalidateOpt,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-dc.json"),
        findingsFile: divConfFindingsFile,
        lockFile: join(dir, "state", "lock-dc"),
        candidatesDir: join(dir, "state", "cands-dc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && dcPhase === "c0") {
            writeFileSync(join(divConfFilesDir, "shared-div.json"), JSON.stringify({ filePath: "src/shared-div.ts", status: "analyzed", candidates: [], findings: [divConfRaw], analysisHistory: [] }));
          } else if (args[0] === "revalidate" && dcPhase === "c1-feat") {
            writeFileSync(join(divConfFilesDir, "shared-div.json"), JSON.stringify({ filePath: "src/shared-div.ts", status: "analyzed", candidates: [], findings: [{ ...divConfRaw, revalidation: { verdict: "true-positive" } }], analysisHistory: [] }));
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([divConfExport]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runDcSweep("2026-11-26T19:00:00Z", false);
    spawnSync("git", ["-C", divConfRepo, "checkout", "-b", "feat/div-conf"], { encoding: "utf8" });
    writeFileSync(join(divConfRepo, "src", "shared-div.ts"), "export const s = 2;\n");
    spawnSync("git", ["-C", divConfRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divConfRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 feat"], { encoding: "utf8" });
    dcPhase = "c1-feat";
    await runDcSweep("2026-11-26T19:05:00Z", true);
    spawnSync("git", ["-C", divConfRepo, "checkout", divConfMain], { encoding: "utf8" });
    spawnSync("git", ["-C", divConfRepo, "rm", "src/shared-div.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", divConfRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete on main"], { encoding: "utf8" });
    dcPhase = "m1-del";
    await runDcSweep("2026-11-26T19:10:00Z", true);
    assert.equal(
      JSON.parse(readFileSync(divConfFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "div-conf-bug"),
      true,
      "finding observed on C0 and re-confirmed on unmerged feat branch C1 must remain active when main M1 deletes the file",
    );

    // (b) Full sweep excludes incomplete/deferred AGENTS.md from forced revalidation manifest (even when no excluded records triggered fullAllowedRevalManifest).
    const fullExclRevalRepo = join(reposRoot, "example-org", "full-excl-reval-test");
    mkdirSync(join(fullExclRevalRepo, "src"), { recursive: true });
    spawnSync("git", ["init", fullExclRevalRepo], { encoding: "utf8" });
    writeFileSync(join(fullExclRevalRepo, "src", "core.ts"), "export const x = 1;\n");
    writeFileSync(join(fullExclRevalRepo, "AGENTS.md"), "# rules\n");
    spawnSync("git", ["-C", fullExclRevalRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", fullExclRevalRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const fullExclFilesDir = join(ws, "data", "example-org--full-excl-reval-test", "files");
    mkdirSync(fullExclFilesDir, { recursive: true });
    writeFileSync(join(fullExclFilesDir, "core.json"), JSON.stringify({ filePath: "src/core.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(fullExclFilesDir, "agents.json"), JSON.stringify({ filePath: "AGENTS.md", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    let fullRevalManifestItems = null;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/full-excl-reval-test"] } },
      now: new Date("2026-11-26T19:15:00Z"),
      mode: "full",
      revalidate: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-fer.json"),
        findingsFile: join(dir, "state", "findings-fer.json"),
        lockFile: join(dir, "state", "lock-fer"),
        candidatesDir: join(dir, "state", "cands-fer"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            const idx = args.indexOf("--manifest");
            fullRevalManifestItems = idx >= 0 ? JSON.parse(readFileSync(args[idx + 1], "utf8")) : "NO_MANIFEST";
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.deepEqual(fullRevalManifestItems, ["src/core.ts"], "full sweep revalidate must receive --manifest excluding incomplete AGENTS.md");

    // (c) Workflow guard detects bracket access github.event['pull_request'].title in both inline and multiline `run:` blocks.
    const wfBracketRepo = join(reposRoot, "example-org", "wf-bracket-event-test");
    mkdirSync(join(wfBracketRepo, ".github", "workflows"), { recursive: true });
    const bracketYaml = [
      "name: Bracket Event Test",
      "jobs:",
      "  pr:",
      "    steps:",
      "      - run: echo \"${{ github.event['pull_request'].title }}\"",
      "      - name: ml",
      "        run: |",
      "          echo ok",
      "          echo \"${{ github.event['issue']['body'] }}\"",
      "",
    ].join("\n");
    writeFileSync(join(wfBracketRepo, ".github", "workflows", "bracket.yml"), bracketYaml);
    const sharedBracketSpecs = parseSharedMatchersTs(fileURLToPath(new URL("../templates/deepsec/generated-matchers.ts", import.meta.url)));
    const wfBracketPre = preflightRepoMatches({
      repo: "example-org/wf-bracket-event-test",
      id: "example-org--wf-bracket-event-test",
      repoDir: wfBracketRepo,
      scope: { ignore: [], priority: [] },
      matchers: sharedBracketSpecs,
    });
    assert.ok(wfBracketPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits >= 1);
    writeFileSync(join(gmTestDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    const gmBracketMod = await import(`${new URL(`file://${join(gmTestDir, "generated-matchers.ts")}`).href}?t=bracket`);
    const wfBracketLive = gmBracketMod.generatedMatchersPlugin.matchers.find((m) => m.slug === "github-workflow-guard");
    const bracketHits = wfBracketLive.match(bracketYaml, ".github/workflows/bracket.yml");
    const hitLines = new Set(bracketHits.flatMap((h) => h.lineNumbers ?? []));
    assert.equal(hitLines.has(5), true, "inline github.event['pull_request'] must hit");
    assert.equal(hitLines.has(9), true, "multiline github.event['issue'] must hit");

    // Epoch 24(a): Preserve findings confirmed on a remote-tracking branch (`refs/remotes/origin/feature`) when main deletes the file.
    const remoteRepo = join(reposRoot, "example-org", "remote-branch-preserve-test");
    const remoteBare = join(dir, "remote-branch-preserve.git");
    mkdirSync(join(remoteRepo, "src"), { recursive: true });
    spawnSync("git", ["init", "--bare", remoteBare], { encoding: "utf8" });
    spawnSync("git", ["init", remoteRepo], { encoding: "utf8" });
    writeFileSync(join(remoteRepo, "src", "legacy.ts"), "export const bug = 1;\n");
    spawnSync("git", ["-C", remoteRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", remoteRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const remMainBranch = spawnSync("git", ["-C", remoteRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    assert.ok(remMainBranch && remMainBranch !== "HEAD", "initial repo HEAD must be on a named branch");
    const c0RemoteSha = spawnSync("git", ["-C", remoteRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", remoteRepo, "checkout", "-b", "feature"], { encoding: "utf8" });
    writeFileSync(join(remoteRepo, "src", "legacy.ts"), "export const bug = 2;\n");
    spawnSync("git", ["-C", remoteRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", remoteRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1-feature"], { encoding: "utf8" });
    const c1FeatureSha = spawnSync("git", ["-C", remoteRepo, "rev-parse", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", remoteRepo, "remote", "add", "origin", remoteBare], { encoding: "utf8" });
    spawnSync("git", ["-C", remoteRepo, "push", "origin", "feature"], { encoding: "utf8" });
    spawnSync("git", ["-C", remoteRepo, "checkout", remMainBranch], { encoding: "utf8" });
    // Delete local `refs/heads/feature` so `c1FeatureSha` exists ONLY on `refs/remotes/origin/feature`.
    spawnSync("git", ["-C", remoteRepo, "branch", "-D", "feature"], { encoding: "utf8" });
    const remoteFindingsFile = join(dir, "state", "findings-remote.json");
    const remoteCandsDir = join(dir, "state", "cands-remote");
    const remoteStateFile = join(dir, "state", "last-remote.json");
    const remoteLockFile = join(dir, "state", "lock-remote");
    const remRes1 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/remote-branch-preserve-test"] } },
      now: new Date("2026-11-27T01:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: remoteStateFile,
        findingsFile: remoteFindingsFile,
        lockFile: remoteLockFile,
        candidatesDir: remoteCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "rem-f1", severity: "high", filePath: "src/legacy.ts", lineNumbers: [1], vulnSlug: "rem-bug", title: "Remote branch bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(remRes1.status, "findings");
    // Reconfirm on detached `c1FeatureSha`, then return to `main` (`c0RemoteSha`) and delete `src/legacy.ts`.
    spawnSync("git", ["-C", remoteRepo, "checkout", c1FeatureSha], { encoding: "utf8" });
    const remRecDir = join(ws, "data", "example-org--remote-branch-preserve-test", "files");
    const remRes2 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/remote-branch-preserve-test"] } },
      now: new Date("2026-11-27T02:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: remoteStateFile,
        findingsFile: remoteFindingsFile,
        lockFile: remoteLockFile,
        candidatesDir: remoteCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            mkdirSync(remRecDir, { recursive: true });
            writeFileSync(join(remRecDir, "legacy.json"), JSON.stringify({
              filePath: "src/legacy.ts",
              findings: [{ id: "rem-f1", severity: "high", filePath: "src/legacy.ts", lineNumbers: [1], vulnSlug: "rem-bug", title: "Remote branch bug", revalDigest: "d-c1", revalidation: { verdict: "true-positive" } }],
            }));
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "rem-f1", severity: "high", filePath: "src/legacy.ts", lineNumbers: [1], vulnSlug: "rem-bug", title: "Remote branch bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(remRes2.status, "findings");
    const remBackToMain = spawnSync("git", ["-C", remoteRepo, "checkout", remMainBranch], { encoding: "utf8" });
    assert.equal(remBackToMain.status, 0, `checkout ${remMainBranch} failed: ${remBackToMain.stderr}`);
    assert.equal(spawnSync("git", ["-C", remoteRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim(), remMainBranch);
    rmSync(join(remoteRepo, "src", "legacy.ts"));
    spawnSync("git", ["-C", remoteRepo, "add", "-A"], { encoding: "utf8" });
    const remDelCommit = spawnSync("git", ["-C", remoteRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "delete-legacy"], { encoding: "utf8" });
    assert.equal(remDelCommit.status, 0, `delete commit failed: ${remDelCommit.stderr}`);
    const remRes3 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/remote-branch-preserve-test"] } },
      now: new Date("2026-11-27T03:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: remoteStateFile,
        findingsFile: remoteFindingsFile,
        lockFile: remoteLockFile,
        candidatesDir: remoteCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "rem-f1", severity: "high", filePath: "src/legacy.ts", lineNumbers: [1], vulnSlug: "rem-bug", title: "Remote branch bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(remRes3.status, "findings");
    const remoteStoredAfter = JSON.parse(readFileSync(remoteFindingsFile, "utf8")).findings;
    assert.equal(remoteStoredAfter.some((f) => f.vulnSlug === "rem-bug"), true, "finding reachable via refs/remotes/origin/feature must stay preserved");

    // Epoch 24(b): Deadline expired during `scan` prevents launching main `process` pass even when revalidate=false.
    const procDeadlineRepo = join(reposRoot, "example-org", "proc-deadline-test");
    mkdirSync(join(procDeadlineRepo, "src"), { recursive: true });
    spawnSync("git", ["init", procDeadlineRepo], { encoding: "utf8" });
    writeFileSync(join(procDeadlineRepo, "src", "app.ts"), "export const x = 1;\n");
    spawnSync("git", ["-C", procDeadlineRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", procDeadlineRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const procDeadlineCalls = [];
    let procDeadlineClockMs = 1_000_000;
    const procDeadlineRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/proc-deadline-test"], revalidate: false } },
      now: new Date("2026-11-27T04:00:00Z"),
      mode: "full",
      maxDuration: "60s",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-proc-deadline.json"),
        findingsFile: join(dir, "state", "findings-proc-deadline.json"),
        lockFile: join(dir, "state", "lock-proc-deadline"),
        candidatesDir: join(dir, "state", "cands-proc-deadline"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        nowMs: () => procDeadlineClockMs,
        runnerFn: (_bin, args) => {
          procDeadlineCalls.push(args[0]);
          if (args[0] === "scan") {
            procDeadlineClockMs += 120_000;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(procDeadlineCalls.includes("process"), false, "main process pass must not launch after maxDuration expires during scan");
    assert.equal(procDeadlineRes.ok, false);
    assert.equal(procDeadlineRes.status, "incomplete");
    assert.equal(procDeadlineRes.repoResults[0].reason, "max_duration_reached");

    // Epoch 24(c): Uncapped full sweep keeps prior findings for Git-excluded instruction files when omitted from DeepSec export.
    const gitExclRetainRepo = join(reposRoot, "example-org", "git-excl-retain-test");
    mkdirSync(join(gitExclRetainRepo, "src"), { recursive: true });
    spawnSync("git", ["init", gitExclRetainRepo], { encoding: "utf8" });
    writeFileSync(join(gitExclRetainRepo, ".gitignore"), "AGENTS.md\n");
    writeFileSync(join(gitExclRetainRepo, "AGENTS.md"), "# Local private agent notes\n");
    writeFileSync(join(gitExclRetainRepo, "src", "core.ts"), "export const c = 1;\n");
    spawnSync("git", ["-C", gitExclRetainRepo, "add", ".gitignore", "src/core.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", gitExclRetainRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const gitExclRetainFindings = join(dir, "state", "findings-git-excl-retain.json");
    writeFileSync(gitExclRetainFindings, JSON.stringify({
      version: 1,
      findings: [
        { id: "kept-agents", repo: "example-org/git-excl-retain-test", severity: "high", filePath: "AGENTS.md", vulnSlug: "instr-leak", title: "Retained excluded AGENTS finding" },
        { id: "resolved-core", repo: "example-org/git-excl-retain-test", severity: "low", filePath: "src/core.ts", vulnSlug: "stale-core", title: "Stale covered finding" },
      ],
    }));
    const gitExclRetainRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-retain-test"], revalidate: false } },
      now: new Date("2026-11-27T05:00:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-git-excl-retain.json"),
        findingsFile: gitExclRetainFindings,
        lockFile: join(dir, "state", "lock-git-excl-retain"),
        candidatesDir: join(dir, "state", "cands-git-excl-retain"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(gitExclRetainRes.status, "clean");
    const afterExclFindings = JSON.parse(readFileSync(gitExclRetainFindings, "utf8")).findings;
    assert.equal(afterExclFindings.some((f) => f.id === "kept-agents"), true, "prior finding for git-excluded AGENTS.md must be retained");
    assert.equal(afterExclFindings.some((f) => f.id === "resolved-core"), false, "stale finding for audited src/core.ts must still be dropped");

    // Epoch 24(d): Preflight multiline workflow check hits bracket-notation github.event['issue']['body'] independently of any inline run:.
    const wfMlOnlyRepo = join(reposRoot, "example-org", "wf-ml-bracket-only-test");
    mkdirSync(join(wfMlOnlyRepo, ".github", "workflows"), { recursive: true });
    writeFileSync(join(wfMlOnlyRepo, ".github", "workflows", "ml-only.yml"), [
      "name: Multiline Bracket Only",
      "jobs:",
      "  pr:",
      "    steps:",
      "      - name: ml",
      "        run: |",
      "          echo \"${{ github.event['issue']['body'] }}\"",
      "",
    ].join("\n"));
    const wfMlOnlyPre = preflightRepoMatches({
      repo: "example-org/wf-ml-bracket-only-test",
      id: "example-org--wf-ml-bracket-only-test",
      repoDir: wfMlOnlyRepo,
      scope: { ignore: [], priority: [] },
      matchers: sharedBracketSpecs,
    });
    assert.equal(wfMlOnlyPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 1);

    // Epoch 25(a): Diff sweep excludes Git-ignored instruction files and non-canonical raw paths, and fails closed on probe errors.
    const diffExclRepo = join(reposRoot, "example-org", "diff-instr-git-excl-test");
    mkdirSync(join(diffExclRepo, "src"), { recursive: true });
    spawnSync("git", ["init", diffExclRepo], { encoding: "utf8" });
    writeFileSync(join(diffExclRepo, ".gitignore"), "AGENTS.md\n");
    writeFileSync(join(diffExclRepo, "AGENTS.md"), "# Secret local agent rules\n");
    writeFileSync(join(diffExclRepo, "CLAUDE.md"), "# Tracked rules\n");
    writeFileSync(join(diffExclRepo, "src", "app.ts"), "export const a = 1;\n");
    spawnSync("git", ["-C", diffExclRepo, "add", ".gitignore", "CLAUDE.md", "src/app.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", diffExclRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const diffExclCalls = [];
    const diffExclRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-instr-git-excl-test"] } },
      now: new Date("2026-11-28T01:00:00Z"),
      mode: "diff",
      limit: 5,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diff-instr-excl.json"),
        findingsFile: join(dir, "state", "findings-diff-instr-excl.json"),
        lockFile: join(dir, "state", "lock-diff-instr-excl"),
        candidatesDir: join(dir, "state", "cands-diff-instr-excl"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["AGENTS.md", "./CLAUDE.md", "CLAUDE.md ", "src/app.ts"],
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          diffExclCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffExclRes.status, "clean");
    const sentManifests = diffExclCalls
      .filter((a) => a[0] === "process" && a.includes("--files-from"))
      .map((a) => readFileSync(a[a.indexOf("--files-from") + 1], "utf8"));
    assert.equal(sentManifests.some((m) => m.includes("AGENTS.md")), false, "git-ignored AGENTS.md must never be sent via --files-from");
    assert.equal(sentManifests.some((m) => m.includes("CLAUDE.md")), false, "non-canonical ./CLAUDE.md or 'CLAUDE.md ' must never collapse onto CLAUDE.md");
    assert.equal(sentManifests.some((m) => m.includes("src/app.ts")), true);

    // Corrupt `.git` on diff instruction sweep fails closed with status="incomplete".
    rmSync(join(diffExclRepo, ".git"), { recursive: true, force: true });
    writeFileSync(join(diffExclRepo, ".git"), "gitdir: /nonexistent/worktree\n");
    const diffInstrFailCalls = [];
    const diffInstrFailRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-instr-git-excl-test"] } },
      now: new Date("2026-11-28T01:10:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diff-instr-fail.json"),
        findingsFile: join(dir, "state", "findings-diff-instr-fail.json"),
        lockFile: join(dir, "state", "lock-diff-instr-fail"),
        candidatesDir: join(dir, "state", "cands-diff-instr-fail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["CLAUDE.md"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          diffInstrFailCalls.push(args);
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffInstrFailRes.status, "incomplete");
    assert.equal(diffInstrFailRes.repoResults[0].reason, "agent_instructions_incomplete");
    assert.deepEqual(diffInstrFailRes.repoResults[0].incompleteAgentFiles, ["CLAUDE.md"]);
    assert.equal(diffInstrFailCalls.some((a) => a[0] === "process"), false, "corrupt git probe must not launch process");

    // Epoch 25(b): POSIX character classes in scope exclusions match identically to minimatch.
    const posixScope = { ignore: ["src/generated[[:digit:]]/**", "src/[![:digit:]]only.ts"] };
    assert.deepEqual(
      filterDeepsecEligiblePaths(
        ["src/generated1/out.ts", "src/generatedX/keep.ts", "src/aonly.ts", "src/1only.ts"],
        { ignoreGlobs: posixScope.ignore },
      ),
      ["src/generatedX/keep.ts", "src/1only.ts"],
    );

    // Epoch 25(c): Deletions made during merge-conflict resolution retire stored findings.
    const mergeDelRepo = join(reposRoot, "example-org", "merge-delete-test");
    mkdirSync(join(mergeDelRepo, "src"), { recursive: true });
    spawnSync("git", ["init", mergeDelRepo], { encoding: "utf8" });
    writeFileSync(join(mergeDelRepo, "src", "conflict.ts"), "export const v = 0;\n");
    spawnSync("git", ["-C", mergeDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const mergeMainBranch = spawnSync("git", ["-C", mergeDelRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const mergeWs = ws;
    const mergeFindingsFile = join(dir, "state", "findings-merge-del.json");
    const mergeStateFile = join(dir, "state", "last-merge-del.json");
    const mergeLockFile = join(dir, "state", "lock-merge-del");
    const mergeCandsDir = join(dir, "state", "cands-merge-del");
    const mergeRes1 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/merge-delete-test"] } },
      now: new Date("2026-11-28T02:00:00Z"),
      mode: "full",
      workspaceDir: mergeWs,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: mergeStateFile,
        findingsFile: mergeFindingsFile,
        lockFile: mergeLockFile,
        candidatesDir: mergeCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "m-f1", severity: "high", filePath: "src/conflict.ts", lineNumbers: [1], vulnSlug: "conflict-bug", title: "Conflict file bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(mergeRes1.status, "findings");
    spawnSync("git", ["-C", mergeDelRepo, "checkout", "-b", "side"], { encoding: "utf8" });
    writeFileSync(join(mergeDelRepo, "src", "conflict.ts"), "export const v = 'side';\n");
    spawnSync("git", ["-C", mergeDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "side-edit"], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "checkout", mergeMainBranch], { encoding: "utf8" });
    writeFileSync(join(mergeDelRepo, "src", "conflict.ts"), "export const v = 'main';\n");
    spawnSync("git", ["-C", mergeDelRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "main-edit"], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "--no-commit", "side"], { encoding: "utf8" });
    assert.equal(existsSync(join(mergeDelRepo, ".git", "MERGE_HEAD")), true, "conflict merge must record MERGE_HEAD before resolving deletion");
    spawnSync("git", ["-C", mergeDelRepo, "rm", "-f", "src/conflict.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", mergeDelRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "merge-resolve-delete"], { encoding: "utf8" });
    const mergeParents = spawnSync("git", ["-C", mergeDelRepo, "rev-list", "--parents", "-n", "1", "HEAD"], { encoding: "utf8" }).stdout.trim().split(/\s+/);
    assert.equal(mergeParents.length, 3, "resolved conflict commit must be a 2-parent merge commit");
    const mergeRes2 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/merge-delete-test"] } },
      now: new Date("2026-11-28T03:00:00Z"),
      mode: "full",
      workspaceDir: mergeWs,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: mergeStateFile,
        findingsFile: mergeFindingsFile,
        lockFile: mergeLockFile,
        candidatesDir: mergeCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "m-f1", severity: "high", filePath: "src/conflict.ts", lineNumbers: [1], vulnSlug: "conflict-bug", title: "Conflict file bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(mergeRes2.status, "clean");
    assert.equal(JSON.parse(readFileSync(mergeFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "conflict-bug"), false, "merge conflict deletion must retire stored finding");

    // Epoch 26(a): Uncapped diff with quotable non-ASCII path uses `--files-from` so Git quoting cannot hide files.
    const cafeRepo = join(reposRoot, "example-org", "cafe-diff-test");
    mkdirSync(join(cafeRepo, "src"), { recursive: true });
    spawnSync("git", ["init", cafeRepo], { encoding: "utf8" });
    writeFileSync(join(cafeRepo, "src", "café.ts"), "export const x = 1;\n");
    const cafeCalls = [];
    const cafeRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/cafe-diff-test"] } },
      now: new Date("2026-11-29T01:00:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-cafe.json"),
        findingsFile: join(dir, "state", "findings-cafe.json"),
        lockFile: join(dir, "state", "lock-cafe"),
        candidatesDir: join(dir, "state", "cands-cafe"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({ available: true, hasChanges: true, files: ["src/café.ts"], refUsed: "origin/main" }),
        runnerFn: (_bin, args) => {
          cafeCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(cafeRes.status, "clean");
    const cafeProc = cafeCalls.find((a) => a[0] === "process");
    assert.ok(cafeProc.includes("--files-from"), "uncapped diff with non-ASCII path must pass --files-from");
    assert.equal(readFileSync(cafeProc[cafeProc.indexOf("--files-from") + 1], "utf8"), "src/café.ts\n");

    // Epoch 26(b): Preserved custom workspace generated-matchers.ts collision with repo matchers.json fails closed.
    const collRepo = join(reposRoot, "example-org", "custom-shared-collision-test");
    mkdirSync(join(collRepo, "src"), { recursive: true });
    spawnSync("git", ["init", collRepo], { encoding: "utf8" });
    const collTplDir = join(dir, "coll-templates");
    mkdirSync(join(collTplDir, "info", "example-org--custom-shared-collision-test"), { recursive: true });
    writeFileSync(join(collTplDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    writeFileSync(
      join(collTplDir, "info", "example-org--custom-shared-collision-test", "INFO.md"),
      readFileSync(new URL("../templates/deepsec/info/ship/INFO.md", import.meta.url), "utf8"),
    );
    writeFileSync(
      join(collTplDir, "info", "example-org--custom-shared-collision-test", "matchers.json"),
      JSON.stringify([
        {
          slug: "operator-custom-rule",
          title: "Colliding repo matcher",
          severity: "high",
          noiseTier: "high",
          filePatterns: ["src/**/*.ts"],
          patterns: [{ source: "dangerousCall\\(", label: "danger" }],
        },
      ], null, 2),
    );
    const collWs = join(dir, "ws-custom-collision");
    seedFakeDeepsecInstall(collWs);
    writeFileSync(
      join(collWs, "generated-matchers.ts"),
      `export const custom = { matchers: [{ slug: "operator-custom-rule" }] };\n`,
    );
    assert.throws(
      () => ensureDeepsecWorkspace({
        workspaceDir: collWs,
        reposRoot,
        templatesDir: collTplDir,
        targets: resolveDeepsecTargets({ repos: ["example-org/custom-shared-collision-test"], reposRoot }),
      }),
      /duplicate.*operator-custom-rule|operator-custom-rule/i,
    );

    // Epoch 27(a): Capped `--full --limit 1` defers failed top-priority AGENTS.md until due ordinary files get a turn.
    const starveRepo = join(reposRoot, "example-org", "starve-agent-test");
    mkdirSync(join(starveRepo, "src"), { recursive: true });
    spawnSync("git", ["init", starveRepo], { encoding: "utf8" });
    writeFileSync(join(starveRepo, "AGENTS.md"), "# Priority rules\n");
    writeFileSync(join(starveRepo, "src", "core.ts"), "export const v = 1;\n");
    spawnSync("git", ["-C", starveRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", starveRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const starveFilesDir = join(ws, "data", "example-org--starve-agent-test", "files");
    mkdirSync(starveFilesDir, { recursive: true });
    writeFileSync(join(starveFilesDir, "core.json"), JSON.stringify({ filePath: "src/core.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    let starveSweepIdx = 0;
    const starveProcessedBySweep = { 0: [], 1: [], 2: [] };
    const runStarveSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/starve-agent-test"], revalidate: false } },
      now: new Date(nowIso),
      mode: "full",
      limit: 1,
      revalidate: false,
      reinvestigate: 20261130,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-starve.json"),
        findingsFile: join(dir, "state", "findings-starve.json"),
        lockFile: join(dir, "state", "lock-starve"),
        candidatesDir: join(dir, "state", "cands-starve"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && !args.includes("--files-from")) {
            const mIdx = args.indexOf("--manifest");
            const manifest = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : ["src/core.ts"];
            const coreRec = existsSync(join(starveFilesDir, "core.json"))
              ? JSON.parse(readFileSync(join(starveFilesDir, "core.json"), "utf8"))
              : null;
            if (manifest.includes("src/core.ts") && coreRec?.status !== "analyzed") {
              starveProcessedBySweep[starveSweepIdx].push("src/core.ts");
              writeFileSync(join(starveFilesDir, "core.json"), JSON.stringify({
                filePath: "src/core.ts",
                status: "analyzed",
                candidates: [],
                findings: [],
                analysisHistory: [{ phase: "process", agentType: "claude-agent-sdk", reinvestigateMarker: 20261130, usage: { outputTokens: 50 } }],
              }));
            }
          }
          if (args[0] === "process" && args.includes("--files-from")) {
            starveProcessedBySweep[starveSweepIdx].push(`agent:${starveSweepIdx}`);
            if (starveSweepIdx >= 2) {
              writeFileSync(join(starveFilesDir, "agents.json"), JSON.stringify({
                filePath: "AGENTS.md",
                status: "analyzed",
                candidates: [],
                findings: [],
                analysisHistory: [{ phase: "process", agentType: "claude-agent-sdk", reinvestigateMarker: 20261130, usage: { outputTokens: 50 } }],
              }));
            }
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    starveSweepIdx = 0;
    const starve1 = await runStarveSweep("2026-11-30T01:00:00Z");
    assert.equal(starve1.status, "incomplete");
    assert.deepEqual(starve1.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);
    assert.deepEqual(starveProcessedBySweep[0], ["agent:0"]);
    starveSweepIdx = 1;
    const starve2 = await runStarveSweep("2026-11-30T02:00:00Z");
    assert.equal(starve2.status, "incomplete", "deferred AGENTS.md must keep incomplete status until audited");
    assert.deepEqual(starve2.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);
    assert.deepEqual(starveProcessedBySweep[1], ["src/core.ts"], "Sweep 2 must yield its single slot solely to src/core.ts");
    starveSweepIdx = 2;
    const starve3 = await runStarveSweep("2026-11-30T03:00:00Z");
    assert.equal(starve3.status, "clean", "Sweep 3 retries AGENTS.md once ordinary files finish and completes wave cleanly");
    assert.deepEqual(starveProcessedBySweep[2], ["agent:2"]);

    // Epoch 27(b): Full sweep excludes nested git checkouts from both process and revalidate manifests.
    const nestedFullRepo = join(reposRoot, "example-org", "nested-full-excl-test");
    mkdirSync(join(nestedFullRepo, "src"), { recursive: true });
    mkdirSync(join(nestedFullRepo, "vendor", "sub"), { recursive: true });
    spawnSync("git", ["init", nestedFullRepo], { encoding: "utf8" });
    spawnSync("git", ["init", join(nestedFullRepo, "vendor", "sub")], { encoding: "utf8" });
    writeFileSync(join(nestedFullRepo, "src", "main.ts"), "export const a = 1;\n");
    writeFileSync(join(nestedFullRepo, "vendor", "sub", "mod.ts"), "export const b = 2;\n");
    const nestedFilesDir = join(ws, "data", "example-org--nested-full-excl-test", "files");
    mkdirSync(nestedFilesDir, { recursive: true });
    writeFileSync(join(nestedFilesDir, "main.json"), JSON.stringify({ filePath: "src/main.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(nestedFilesDir, "mod.json"), JSON.stringify({ filePath: "vendor/sub/mod.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    const nestedFullManifests = {};
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/nested-full-excl-test"] } },
      now: new Date("2026-11-30T04:00:00Z"),
      mode: "full",
      revalidate: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-nested-full.json"),
        findingsFile: join(dir, "state", "findings-nested-full.json"),
        lockFile: join(dir, "state", "lock-nested-full"),
        candidatesDir: join(dir, "state", "cands-nested-full"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" || args[0] === "revalidate") {
            const idx = args.indexOf("--manifest");
            nestedFullManifests[args[0]] = idx >= 0 ? JSON.parse(readFileSync(args[idx + 1], "utf8")) : "NO_MANIFEST";
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.deepEqual(nestedFullManifests.process, ["src/main.ts"]);
    assert.deepEqual(nestedFullManifests.revalidate, ["src/main.ts"]);

    // Epoch 27(c): Partial owner-qualified override preserves bundled INFO.md fallback.
    const partialTplDir = join(dir, "partial-templates");
    mkdirSync(join(partialTplDir, "info", "ship"), { recursive: true });
    mkdirSync(join(partialTplDir, "info", "example-org--ship"), { recursive: true });
    writeFileSync(join(partialTplDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    writeFileSync(
      join(partialTplDir, "info", "ship", "INFO.md"),
      readFileSync(new URL("../templates/deepsec/info/ship/INFO.md", import.meta.url), "utf8"),
    );
    writeFileSync(
      join(partialTplDir, "info", "example-org--ship", "scope.json"),
      JSON.stringify({ version: 1, priority: ["src/custom.ts"], ignore: ["dist/**"] }, null, 2),
    );
    const partialWs = join(dir, "ws-partial-override");
    seedFakeDeepsecInstall(partialWs);
    mkdirSync(join(reposRoot, "example-org", "ship"), { recursive: true });
    spawnSync("git", ["init", join(reposRoot, "example-org", "ship")], { encoding: "utf8" });
    const partialCheck = checkDeepsecTemplates({
      repos: ["example-org/ship"],
      templatesDir: partialTplDir,
      includeSharedMatchers: true,
    });
    assert.equal(partialCheck.ok, true, "partial owner-qualified override must still resolve bundled INFO.md");
    ensureDeepsecWorkspace({
      workspaceDir: partialWs,
      reposRoot,
      templatesDir: partialTplDir,
      targets: resolveDeepsecTargets({ repos: ["example-org/ship"], reposRoot }),
    });
    assert.match(readFileSync(join(partialWs, "data", "example-org--ship", "INFO.md"), "utf8"), /## What this codebase does/);

    // Epoch 28(a): Post-export Git deletion checks stop cleanly when maxDuration has already elapsed and preserve unconfirmed findings.
    const delDeadlineRepo = join(reposRoot, "example-org", "del-deadline-test");
    mkdirSync(join(delDeadlineRepo, "src"), { recursive: true });
    spawnSync("git", ["init", delDeadlineRepo], { encoding: "utf8" });
    writeFileSync(join(delDeadlineRepo, "src", "gone.ts"), "export const x = 1;\n");
    spawnSync("git", ["-C", delDeadlineRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", delDeadlineRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const delDeadlineFindings = join(dir, "state", "findings-del-deadline.json");
    const delDeadlineState = join(dir, "state", "last-del-deadline.json");
    const delDeadlineLock = join(dir, "state", "lock-del-deadline");
    const delDeadlineCands = join(dir, "state", "cands-del-deadline");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/del-deadline-test"], revalidate: false } },
      now: new Date("2026-12-01T01:00:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: delDeadlineState,
        findingsFile: delDeadlineFindings,
        lockFile: delDeadlineLock,
        candidatesDir: delDeadlineCands,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "del-dl-1", severity: "high", filePath: "src/gone.ts", lineNumbers: [1], vulnSlug: "dl-bug", title: "Deadline bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", delDeadlineRepo, "rm", "src/gone.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", delDeadlineRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "del"], { encoding: "utf8" });
    let exportReachedDelDeadline = false;
    let postDeadlineLsTreeCalls = 0;
    let delDeadlineClockMs = 1_000_000;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/del-deadline-test"], revalidate: false } },
      now: new Date("2026-12-01T02:00:00Z"),
      mode: "full",
      maxDuration: "60s",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: delDeadlineState,
        findingsFile: delDeadlineFindings,
        lockFile: delDeadlineLock,
        candidatesDir: delDeadlineCands,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        nowMs: () => delDeadlineClockMs,
        spawnFn: (cmd, args, opts) => {
          if (exportReachedDelDeadline && cmd === "git" && Array.isArray(args) && args.includes("ls-tree")) {
            postDeadlineLsTreeCalls++;
          }
          return spawnSync(cmd, args, opts);
        },
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            exportReachedDelDeadline = true;
            delDeadlineClockMs += 120_000;
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "del-dl-1", severity: "high", filePath: "src/gone.ts", lineNumbers: [1], vulnSlug: "dl-bug", title: "Deadline bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(exportReachedDelDeadline, true, "second sweep must reach export before burning deadline");
    assert.equal(postDeadlineLsTreeCalls, 0, "post-export deletion probes must not start after maxDuration has elapsed");
    assert.equal(
      JSON.parse(readFileSync(delDeadlineFindings, "utf8")).findings.some((f) => f.vulnSlug === "dl-bug"),
      true,
      "finding whose deletion could not be confirmed before deadlineMs must stay preserved",
    );

    // Epoch 28(b): Quoted `"run":` and `'run':` workflow keys match in both live generated-matchers.ts and offline preflight.
    const wfQuotedRepo = join(reposRoot, "example-org", "wf-quoted-run-test");
    mkdirSync(join(wfQuotedRepo, ".github", "workflows"), { recursive: true });
    const quotedWfYaml = [
      "name: Quoted Run Keys",
      "jobs:",
      "  pr:",
      "    steps:",
      "      - \"run\": echo \"${{ github.event.pull_request.title }}\"",
      "      - 'run': |",
      "          echo \"${{ github.event['issue']['body'] }}\"",
      "",
    ].join("\n");
    writeFileSync(join(wfQuotedRepo, ".github", "workflows", "quoted.yml"), quotedWfYaml);
    const sharedQuotedSpecs = parseSharedMatchersTs(realGmPath);
    const quotedPre = preflightRepoMatches({
      repo: "example-org/wf-quoted-run-test",
      id: "example-org--wf-quoted-run-test",
      repoDir: wfQuotedRepo,
      scope: { ignore: [], priority: [] },
      matchers: sharedQuotedSpecs,
    });
    assert.equal(quotedPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 2);
    writeFileSync(join(gmTestDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    const gmQuotedMod = await import(`${new URL(`file://${join(gmTestDir, "generated-matchers.ts")}`).href}?t=quoted`);
    const wfQuotedLive = gmQuotedMod.generatedMatchersPlugin.matchers.find((m) => m.slug === "github-workflow-guard");
    const quotedLines = new Set(wfQuotedLive.match(quotedWfYaml, ".github/workflows/quoted.yml").flatMap((h) => h.lineNumbers ?? []));
    assert.equal(quotedLines.has(5), true, "double-quoted inline \"run\": must hit");
    assert.equal(quotedLines.has(7), true, "single-quoted multiline 'run': | must hit");

    // Epoch 28(c): `oracle deepsec run --full --diff origin/main --preflight` resolves `full` mode just like live `run`.
    spawnSync("git", ["init", wfQuotedRepo], { encoding: "utf8" });
    const modePrecOut = [];
    const modePrecCode = await gardenerMain("deepsec", { full: true, diff: "origin/main", preflight: true, json: true }, (o, k) => o[k], {
      out: (m) => modePrecOut.push(m),
      restArgs: ["run"],
      cfg: { deepsec: { repos: ["example-org/wf-quoted-run-test"] } },
      deepsec: { reposRoot },
    });
    assert.equal(modePrecCode, 0);
    assert.equal(JSON.parse(modePrecOut.join("\n")).mode, "full");

    // Epoch 29(a): Valid escaped ignore globs (e.g. `src/app/\[id\]/**`) persisted in project config.json survive sync and filter accurately.
    const escRepo = join(reposRoot, "example-org", "escaped-ignore-test");
    mkdirSync(join(escRepo, "src", "app", "[id]"), { recursive: true });
    mkdirSync(join(escRepo, "src", "app", "i"), { recursive: true });
    spawnSync("git", ["init", escRepo], { encoding: "utf8" });
    writeFileSync(join(escRepo, "src", "app", "[id]", "route.ts"), "export const dyn = 1;\n");
    writeFileSync(join(escRepo, "src", "app", "i", "route.ts"), "export const keep = 1;\n");
    const escTarget = resolveDeepsecTargets({ repos: ["example-org/escaped-ignore-test"], reposRoot });
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, templatesDir: tplDir, targets: escTarget });
    const escCfgPath = join(ws, "data", "example-org--escaped-ignore-test", "config.json");
    writeFileSync(escCfgPath, JSON.stringify({
      ...JSON.parse(readFileSync(escCfgPath, "utf8")),
      ignorePaths: ["src/app/\\[id\\]/**"],
    }, null, 2) + "\n");
    const escDiffCalls = [];
    const escRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/escaped-ignore-test"], revalidate: false } },
      now: new Date("2026-12-02T01:00:00Z"),
      mode: "diff",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-esc.json"),
        findingsFile: join(dir, "state", "findings-esc.json"),
        lockFile: join(dir, "state", "lock-esc"),
        candidatesDir: join(dir, "state", "cands-esc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/app/[id]/route.ts", "src/app/i/route.ts"],
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          escDiffCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(escRes.status, "clean");
    const escProc = escDiffCalls.find((a) => a[0] === "process");
    assert.equal(readFileSync(escProc[escProc.indexOf("--files-from") + 1], "utf8"), "src/app/i/route.ts\n");

    // Epoch 29(b): Topic-branch deletion brought into audited main via merge commit retires main observation M1.
    const topicMergeRepo = join(reposRoot, "example-org", "topic-merge-del-test");
    mkdirSync(join(topicMergeRepo, "src"), { recursive: true });
    spawnSync("git", ["init", topicMergeRepo], { encoding: "utf8" });
    writeFileSync(join(topicMergeRepo, "src", "dropped.ts"), "export const d = 1;\n");
    spawnSync("git", ["-C", topicMergeRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", topicMergeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const tmMainBranch = spawnSync("git", ["-C", topicMergeRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", topicMergeRepo, "checkout", "-b", "topic"], { encoding: "utf8" });
    spawnSync("git", ["-C", topicMergeRepo, "rm", "src/dropped.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", topicMergeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "topic-del"], {
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-02T12:00:00Z", GIT_AUTHOR_DATE: "2026-12-02T12:00:00Z" },
    });
    spawnSync("git", ["-C", topicMergeRepo, "checkout", tmMainBranch], { encoding: "utf8" });
    writeFileSync(join(topicMergeRepo, "src", "other.ts"), "export const o = 1;\n");
    spawnSync("git", ["-C", topicMergeRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", topicMergeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "main-m1"], {
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-02T10:00:00Z", GIT_AUTHOR_DATE: "2026-12-02T10:00:00Z" },
    });
    const tmFindings = join(dir, "state", "findings-topic-merge.json");
    const tmState = join(dir, "state", "last-topic-merge.json");
    const tmLock = join(dir, "state", "lock-topic-merge");
    const tmCands = join(dir, "state", "cands-topic-merge");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/topic-merge-del-test"], revalidate: false } },
      now: new Date("2026-12-02T02:00:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: tmState,
        findingsFile: tmFindings,
        lockFile: tmLock,
        candidatesDir: tmCands,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "tm-f1", severity: "high", filePath: "src/dropped.ts", lineNumbers: [1], vulnSlug: "tm-bug", title: "Merged topic deletion bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", topicMergeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "merge", "--no-ff", "topic", "-m", "merge-topic-del"], {
      encoding: "utf8",
      env: { ...process.env, GIT_COMMITTER_DATE: "2026-12-02T11:00:00Z", GIT_AUTHOR_DATE: "2026-12-02T11:00:00Z" },
    });
    const tmRes2 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/topic-merge-del-test"], revalidate: false } },
      now: new Date("2026-12-02T03:00:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: tmState,
        findingsFile: tmFindings,
        lockFile: tmLock,
        candidatesDir: tmCands,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "tm-f1", severity: "high", filePath: "src/dropped.ts", lineNumbers: [1], vulnSlug: "tm-bug", title: "Merged topic deletion bug" },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(tmRes2.status, "clean");
    assert.equal(JSON.parse(readFileSync(tmFindings, "utf8")).findings.some((f) => f.vulnSlug === "tm-bug"), false);

    // Epoch 30(a): `--full --limit 2` with 1 reserved instruction slot preserves all tied-priority source candidates and passes `--limit 1`.
    const tieRankRepo = join(reposRoot, "example-org", "tie-rank-reserve-test");
    mkdirSync(join(tieRankRepo, "src"), { recursive: true });
    spawnSync("git", ["init", tieRankRepo], { encoding: "utf8" });
    writeFileSync(join(tieRankRepo, "AGENTS.md"), "# Priority instruction\n");
    writeFileSync(join(tieRankRepo, "src", "a-plain.ts"), "export const a = 1;\n");
    writeFileSync(join(tieRankRepo, "src", "z-hit.ts"), "export const z = 2;\n");
    writeFileSync(join(tieRankRepo, "src", "zzz-low.ts"), "export const low = 3;\n");
    mkdirSync(join(tplDir, "info", "tie-rank-reserve-test"), { recursive: true });
    writeFileSync(
      join(tplDir, "info", "tie-rank-reserve-test", "scope.json"),
      JSON.stringify({ version: 1, priority: ["AGENTS.md", "src/{a-plain,z-hit}.ts"], ignore: [] }),
    );
    const tieFilesDir = join(ws, "data", "example-org--tie-rank-reserve-test", "files");
    mkdirSync(tieFilesDir, { recursive: true });
    writeFileSync(join(tieFilesDir, "a.json"), JSON.stringify({ filePath: "src/a-plain.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(tieFilesDir, "z.json"), JSON.stringify({ filePath: "src/z-hit.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    writeFileSync(join(tieFilesDir, "low.json"), JSON.stringify({ filePath: "src/zzz-low.ts", status: "pending", candidates: [], findings: [], analysisHistory: [] }));
    const tieCalls = [];
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/tie-rank-reserve-test"], revalidate: false } },
      now: new Date("2026-12-03T01:00:00Z"),
      mode: "full",
      limit: 2,
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-tie.json"),
        findingsFile: join(dir, "state", "findings-tie.json"),
        lockFile: join(dir, "state", "lock-tie"),
        candidatesDir: join(dir, "state", "cands-tie"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          tieCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const tieMain = tieCalls.find((a) => a[0] === "process" && !a.includes("--files-from"));
    assert.equal(tieMain[tieMain.indexOf("--limit") + 1], "1", "remaining source budget must be passed via --limit 1");
    assert.deepEqual(
      JSON.parse(readFileSync(tieMain[tieMain.indexOf("--manifest") + 1], "utf8")),
      ["src/a-plain.ts", "src/z-hit.ts"],
      "all tied boundary-tier candidates must stay in manifest for DeepSec matcher ranking",
    );
    const tieAgent = tieCalls.find((a) => a[0] === "process" && a.includes("--files-from"));
    assert.equal(readFileSync(tieAgent[tieAgent.indexOf("--files-from") + 1], "utf8"), "AGENTS.md\n");

    // Epoch 30(b): Uncapped diff reordered by scope.priority uses sorted `--files-from` instead of raw `--diff`.
    const uncappedPrioRepo = join(reposRoot, "example-org", "uncapped-diff-prio-test");
    mkdirSync(join(uncappedPrioRepo, "src"), { recursive: true });
    spawnSync("git", ["init", uncappedPrioRepo], { encoding: "utf8" });
    writeFileSync(join(uncappedPrioRepo, "src", "z-first.ts"), "export const z = 1;\n");
    writeFileSync(join(uncappedPrioRepo, "src", "auth.ts"), "export const a = 1;\n");
    const uncappedPrioCalls = [];
    await runDeepsecSweep({
      cfg: {
        deepsec: {
          agent: "claude",
          repos: ["example-org/uncapped-diff-prio-test"],
          scopes: { "example-org/uncapped-diff-prio-test": { priority: ["src/auth.ts"], ignore: [] } },
          revalidate: false,
        },
      },
      now: new Date("2026-12-03T02:00:00Z"),
      mode: "diff",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-uncap-prio.json"),
        findingsFile: join(dir, "state", "findings-uncap-prio.json"),
        lockFile: join(dir, "state", "lock-uncap-prio"),
        candidatesDir: join(dir, "state", "cands-uncap-prio"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        changedFilesForDiff: () => ({
          available: true,
          hasChanges: true,
          files: ["src/z-first.ts", "src/auth.ts"],
          refUsed: "origin/main",
        }),
        runnerFn: (_bin, args) => {
          uncappedPrioCalls.push(args);
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const uncappedPrioProc = uncappedPrioCalls.find((a) => a[0] === "process");
    assert.ok(uncappedPrioProc.includes("--files-from"), "uncapped diff reordered by priority must use --files-from");
    assert.equal(readFileSync(uncappedPrioProc[uncappedPrioProc.indexOf("--files-from") + 1], "utf8"), "src/auth.ts\nsrc/z-first.ts\n");

    // Epoch 30(c): Full SHA + mutable tag suffix (`@<40hex>-v4`, `@<40hex>.beta`) triggers unpinned Action matcher while exact SHA does not.
    const wfShaSuffixRepo = join(reposRoot, "example-org", "wf-sha-suffix-test");
    mkdirSync(join(wfShaSuffixRepo, ".github", "workflows"), { recursive: true });
    const shaSuffixYaml = [
      "name: SHA Suffix Tag Test",
      "jobs:",
      "  build:",
      "    steps:",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567 # safe 40-hex pin",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567-v4",
      "      - uses: 'actions/setup-node@0123456789abcdef0123456789abcdef01234567.beta'",
      "",
    ].join("\n");
    writeFileSync(join(wfShaSuffixRepo, ".github", "workflows", "sha-suffix.yml"), shaSuffixYaml);
    const shaSuffixSpecs = parseSharedMatchersTs(realGmPath);
    const shaSuffixPre = preflightRepoMatches({
      repo: "example-org/wf-sha-suffix-test",
      id: "example-org--wf-sha-suffix-test",
      repoDir: wfShaSuffixRepo,
      scope: { ignore: [], priority: [] },
      matchers: shaSuffixSpecs,
    });
    assert.equal(shaSuffixPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 2);
    writeFileSync(join(gmTestDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    const gmShaSuffixMod = await import(`${new URL(`file://${join(gmTestDir, "generated-matchers.ts")}`).href}?t=shasuffix`);
    const wfShaSuffixLive = gmShaSuffixMod.generatedMatchersPlugin.matchers.find((m) => m.slug === "github-workflow-guard");
    const shaSuffixHitLines = new Set(wfShaSuffixLive.match(shaSuffixYaml, ".github/workflows/sha-suffix.yml").flatMap((h) => h.lineNumbers ?? []));
    assert.equal(shaSuffixHitLines.has(5), false, "exact 40-hex SHA pin must not flag");
    assert.equal(shaSuffixHitLines.has(6), true, "40-hex SHA + -v4 tag suffix must flag");
    assert.equal(shaSuffixHitLines.has(7), true, "40-hex SHA + .beta tag suffix must flag");

    // Epoch 31(a): Clean `--no-revalidate` reprocess on main does NOT attach main's revision to a retained feature-only finding.
    const rediscRepo = join(reposRoot, "example-org", "rediscover-preserve-test");
    mkdirSync(join(rediscRepo, "src"), { recursive: true });
    spawnSync("git", ["init", rediscRepo], { encoding: "utf8" });
    writeFileSync(join(rediscRepo, "src", "shared.ts"), "export const s = 1;\n");
    spawnSync("git", ["-C", rediscRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", rediscRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m0 main"], { encoding: "utf8" });
    const rediscMain = spawnSync("git", ["-C", rediscRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", rediscRepo, "checkout", "-b", "feat/feat-only"], { encoding: "utf8" });
    writeFileSync(join(rediscRepo, "src", "shared.ts"), "export const s = 'vuln';\n");
    spawnSync("git", ["-C", rediscRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", rediscRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "f1 feat"], { encoding: "utf8" });
    const rediscFilesDir = join(ws, "data", "example-org--rediscover-preserve-test", "files");
    mkdirSync(rediscFilesDir, { recursive: true });
    const featOnlyRaw = { title: "Feature-only bug", description: "D", severity: "HIGH", vulnSlug: "feat-only-bug", filePath: "src/shared.ts", lineNumbers: [1], confidence: "high", producedByRunId: "run-feat-1" };
    const featOnlyExport = { title: featOnlyRaw.title, description: featOnlyRaw.description, severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--rediscover-preserve-test", filePath: "src/shared.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "feat-only-bug", confidence: "high" } };
    const rediscFindingsFile = join(dir, "state", "findings-redisc.json");
    let rediscPhase = "f1-feat";
    const runRediscSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rediscover-preserve-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-redisc.json"),
        findingsFile: rediscFindingsFile,
        lockFile: join(dir, "state", "lock-redisc"),
        candidatesDir: join(dir, "state", "cands-redisc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && rediscPhase === "f1-feat") {
            writeFileSync(join(rediscFilesDir, "shared.json"), JSON.stringify({ filePath: "src/shared.ts", status: "analyzed", candidates: [], findings: [featOnlyRaw], analysisHistory: [{ runId: "run-feat-1", phase: "process", findingCount: 1 }] }));
            return { status: 0, stdout: "Processing complete. Run: run-feat-1", stderr: "" };
          }
          if (args[0] === "process" && rediscPhase === "m0-main") {
            // DeepSec retains prior findings on disk even when clean analysis on main returns zero new findings.
            writeFileSync(join(rediscFilesDir, "shared.json"), JSON.stringify({ filePath: "src/shared.ts", status: "analyzed", candidates: [], findings: [featOnlyRaw], analysisHistory: [{ runId: "run-feat-1", phase: "process", findingCount: 1 }, { runId: "run-main-0", phase: "process", findingCount: 0 }] }));
            return { status: 0, stdout: "Processing complete. Run: run-main-0", stderr: "" };
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([featOnlyExport]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runRediscSweep("2026-11-27T02:00:00Z");
    spawnSync("git", ["-C", rediscRepo, "checkout", rediscMain], { encoding: "utf8" });
    rediscPhase = "m0-main";
    await runRediscSweep("2026-11-27T02:05:00Z");
    spawnSync("git", ["-C", rediscRepo, "rm", "src/shared.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", rediscRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete on main"], { encoding: "utf8" });
    rediscPhase = "m1-del";
    await runRediscSweep("2026-11-27T02:10:00Z");
    const rediscActiveSlugs = JSON.parse(readFileSync(rediscFindingsFile, "utf8")).findings.map((f) => f.vulnSlug);
    assert.equal(rediscActiveSlugs.includes("feat-only-bug"), true, "clean --no-revalidate sweep on main must NOT attach main revision to retained feature-only finding");

    // Epoch 31(b): Literal non-wildcard `sentinelFiles` paths containing `[` / `]` must match exact filenames, not character classes.
    const litSentinelRepo = join(reposRoot, "example-org", "lit-sentinel-test");
    mkdirSync(join(litSentinelRepo, "config"), { recursive: true });
    mkdirSync(join(litSentinelRepo, "src"), { recursive: true });
    writeFileSync(join(litSentinelRepo, "config", "provider1.json"), "{}\n");
    writeFileSync(join(litSentinelRepo, "src", "index.ts"), "const x = hitHere();\n");
    const litMatcher = [{
      slug: "lit-sentinel-matcher",
      noiseTier: "precise",
      filePatterns: ["src/**/*.ts"],
      requires: { sentinelFiles: ["config/provider[12].json"] },
      patterns: [{ source: "hitHere\\(", label: "hitHere" }],
    }];
    const litPreMiss = preflightRepoMatches({
      repo: "example-org/lit-sentinel-test",
      id: "example-org--lit-sentinel-test",
      repoDir: litSentinelRepo,
      scope: { ignore: [], priority: [] },
      matchers: litMatcher,
    });
    assert.equal(litPreMiss.byMatcher.find((m) => m.slug === "lit-sentinel-matcher")?.hits ?? 0, 0, "provider1.json must not satisfy literal sentinelFiles provider[12].json");
    writeFileSync(join(litSentinelRepo, "config", "provider[12].json"), "{}\n");
    const litPreHit = preflightRepoMatches({
      repo: "example-org/lit-sentinel-test",
      id: "example-org--lit-sentinel-test",
      repoDir: litSentinelRepo,
      scope: { ignore: [], priority: [] },
      matchers: litMatcher,
    });
    assert.equal(litPreHit.byMatcher.find((m) => m.slug === "lit-sentinel-matcher")?.hits, 1, "exact provider[12].json file must satisfy literal sentinelFiles gate");

    // Epoch 31(c): `checkDeepsecTemplates` validates falsy `cfgScopes` entries identically to `loadRepoScope`.
    const falsyScopeCheck = checkDeepsecTemplates({
      repos: ["example-org/ship"],
      templatesDir: join(realGmPath, ".."),
      cfgScopes: { "example-org/ship": false },
      includeSharedMatchers: true,
    });
    assert.equal(falsyScopeCheck.ok, false, "falsy cfgScopes override (false) must be rejected by checkDeepsecTemplates");
    assert.match(falsyScopeCheck.errors.join("\n"), /example-org\/ship cfg\.deepsec\.scopes: must be a JSON object/);

    // Epoch 31(d): Quoted `"on":` and `'on':` YAML trigger keys flag in separate valid YAML workflows across preflight and live matcher.
    const doubleOnRepo = join(reposRoot, "example-org", "wf-quoted-on-double-test");
    mkdirSync(join(doubleOnRepo, ".github", "workflows"), { recursive: true });
    const doubleOnYaml = [
      "name: Double Quoted On Key",
      '"on": [pull_request_target]',
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567",
      "",
    ].join("\n");
    writeFileSync(join(doubleOnRepo, ".github", "workflows", "quoted-on-double.yml"), doubleOnYaml);
    const doubleOnPre = preflightRepoMatches({
      repo: "example-org/wf-quoted-on-double-test",
      id: "example-org--wf-quoted-on-double-test",
      repoDir: doubleOnRepo,
      scope: { ignore: [], priority: [] },
      matchers: shaSuffixSpecs,
    });
    assert.equal(doubleOnPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 1, 'preflight must flag "on": [pull_request_target]');
    const doubleOnHitLines = new Set(wfShaSuffixLive.match(doubleOnYaml, ".github/workflows/quoted-on-double.yml").flatMap((h) => h.lineNumbers ?? []));
    assert.equal(doubleOnHitLines.has(2), true, 'live matcher must flag "on": [pull_request_target]');

    const singleOnRepo = join(reposRoot, "example-org", "wf-quoted-on-single-test");
    mkdirSync(join(singleOnRepo, ".github", "workflows"), { recursive: true });
    const singleOnYaml = [
      "name: Single Quoted On Key",
      "'on':",
      "  pull_request_target:",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567",
      "",
    ].join("\n");
    writeFileSync(join(singleOnRepo, ".github", "workflows", "quoted-on-single.yml"), singleOnYaml);
    const singleOnPre = preflightRepoMatches({
      repo: "example-org/wf-quoted-on-single-test",
      id: "example-org--wf-quoted-on-single-test",
      repoDir: singleOnRepo,
      scope: { ignore: [], priority: [] },
      matchers: shaSuffixSpecs,
    });
    assert.equal(singleOnPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 1, "preflight must flag 'on': pull_request_target");
    const singleOnHitLines = new Set(wfShaSuffixLive.match(singleOnYaml, ".github/workflows/quoted-on-single.yml").flatMap((h) => h.lineNumbers ?? []));
    assert.equal(singleOnHitLines.has(3), true, "live matcher must flag 'on':\\n  pull_request_target:");

    // Epoch 33(a): Supplemental instruction pass failure publishes completed source findings & guard candidates while marking repo incomplete.
    const suppFailRepo = join(reposRoot, "example-org", "supp-instr-fail-test");
    mkdirSync(join(suppFailRepo, "src"), { recursive: true });
    spawnSync("git", ["init", suppFailRepo], { encoding: "utf8" });
    writeFileSync(join(suppFailRepo, "src", "auth.ts"), "export const token = 'hardcoded';\n");
    writeFileSync(join(suppFailRepo, "AGENTS.md"), "# Agent instructions\nNever bypass auth.\n");
    spawnSync("git", ["-C", suppFailRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", suppFailRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const suppFailFilesDir = join(ws, "data", "example-org--supp-instr-fail-test", "files");
    mkdirSync(suppFailFilesDir, { recursive: true });
    const suppFindingsFile = join(dir, "state", "findings-supp-fail.json");
    const suppCandsDir = join(dir, "state", "cands-supp-fail");
    const suppRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/supp-instr-fail-test"] } },
      now: new Date("2026-11-27T04:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-supp-fail.json"),
        findingsFile: suppFindingsFile,
        lockFile: join(dir, "state", "lock-supp-fail"),
        candidatesDir: suppCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && args.includes("--no-ignore")) {
            return { status: 1, stdout: "", stderr: "error: agent instruction timeout" };
          }
          if (args[0] === "process") {
            writeFileSync(join(suppFailFilesDir, "auth.json"), JSON.stringify({
              filePath: "src/auth.ts",
              status: "analyzed",
              candidates: [],
              findings: [{ title: "Source auth leak", description: "D", severity: "HIGH", vulnSlug: "src-auth-leak", filePath: "src/auth.ts", lineNumbers: [1], confidence: "high", producedByRunId: "run-supp-src" }],
              analysisHistory: [{ runId: "run-supp-src", phase: "process", findingCount: 1 }],
            }));
            return { status: 0, stdout: "Processing complete. Run: run-supp-src", stderr: "" };
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              { id: "supp-src-1", title: "Source auth leak", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--supp-instr-fail-test", filePath: "src/auth.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "src-auth-leak", confidence: "high" } },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(suppRes.status, "incomplete", "failed supplemental instruction pass must mark overall sweep incomplete");
    assert.equal(suppRes.repoResults[0].status, "incomplete");
    assert.equal(suppRes.repoResults[0].reason, "agent_instructions_incomplete");
    assert.deepEqual(suppRes.repoResults[0].incompleteAgentFiles, ["AGENTS.md"]);
    assert.equal(suppRes.findingsCount, 1, "completed source findings must still be published when supplemental instruction pass fails");
    assert.equal(JSON.parse(readFileSync(suppFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "src-auth-leak"), true);
    assert.equal(suppRes.candidatesCount, 1, "completed source findings must still emit guard candidates");

    // Epoch 33(b): Uncapped full sweep after a pure rename preserves old finding even if `process` returns clean;
    // Gardener carries the finding forward to `src/new-auth.ts` for individual revalidation:
    // a different-title same-slug finding at destination must NOT retire it, while resolving the carried finding DOES retire it.
    const renFilesDir = join(ws, "data", "example-org--rename-preserve-test", "files");
    mkdirSync(renFilesDir, { recursive: true });
    const renSweep3CleanMiss = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rename-preserve-test"] } },
      now: new Date("2026-11-27T04:05:00Z"),
      mode: "full",
      limit: null,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-ren.json"),
        findingsFile: renFindingsFile,
        lockFile: join(dir, "state", "lock-ren"),
        candidatesDir: renCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && !args.includes("--no-ignore")) {
            // Pure rename where LLM misses issue AND a separate same-slug/different-title finding exists at destination.
            return { status: 0, stdout: "Processing complete. Run: run-pure-ren-miss", stderr: "" };
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              renItem,
              { title: "Unrelated same-slug finding", description: "Different bug", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--rename-preserve-test", filePath: "src/new-auth.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "ren-bug", confidence: "high" } },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(renSweep3CleanMiss.status, "findings");
    assert.equal(
      JSON.parse(readFileSync(renFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "ren-bug" && f.filePath === "src/old-auth.ts"),
      true,
      "unrevalidated rename must preserve old-path finding even if destination ran clean process or has another same-slug finding",
    );
    let carriedSeenInRevalidate = false;
    const renSweep4 = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/rename-preserve-test"] } },
      now: new Date("2026-11-27T04:10:00Z"),
      mode: "full",
      limit: null,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-ren.json"),
        findingsFile: renFindingsFile,
        lockFile: join(dir, "state", "lock-ren"),
        candidatesDir: renCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            const destRecPath = join(renFilesDir, "src", "new-auth.ts.json");
            const destRec = existsSync(destRecPath) ? JSON.parse(readFileSync(destRecPath, "utf8")) : null;
            if (destRec?.findings?.some((f) => f.vulnSlug === "ren-bug" && f.title === "Hardcoded secret bypass")) {
              carriedSeenInRevalidate = true;
              destRec.findings = destRec.findings.map((f) =>
                f.vulnSlug === "ren-bug" && f.title === "Hardcoded secret bypass"
                  ? { ...f, revalidation: { verdict: "fixed" } }
                  : f,
              );
              writeFileSync(destRecPath, JSON.stringify(destRec));
            }
            return { status: 0, stdout: "Revalidation complete", stderr: "" };
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              renItem,
              { title: "Unrelated same-slug finding", description: "Different bug", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--rename-preserve-test", filePath: "src/new-auth.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "ren-bug", confidence: "high" } },
              {
                title: "Hardcoded secret bypass",
                description: "Fixed at destination",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--rename-preserve-test", filePath: "src/new-auth.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "ren-bug", confidence: "high", revalidation: { verdict: "fixed" } },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(carriedSeenInRevalidate, true, "Gardener must carry old-path finding forward to destination FileRecord for revalidation");
    assert.equal(renSweep4.status, "findings", "unrelated active same-slug finding at destination must stay active");
    const renAfter4 = JSON.parse(readFileSync(renFindingsFile, "utf8")).findings;
    assert.equal(
      renAfter4.some((f) => f.vulnSlug === "ren-bug" && f.filePath === "src/old-auth.ts"),
      false,
      "stale finding at old path must be reconciled after destination resolves it",
    );
    assert.equal(
      renAfter4.some((f) => f.title === "Unrelated same-slug finding" && f.filePath === "src/new-auth.ts"),
      true,
      "unrelated same-slug finding at destination must survive when carried finding is resolved",
    );

    // Epoch 33(c): Full dry-run includes conditional supplemental instruction-audit command when due AGENTS.md / CLAUDE.md exist.
    const dryFullRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/supp-instr-fail-test"] } },
      now: new Date("2026-11-27T04:20:00Z"),
      mode: "full",
      dryRun: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-dry-instr.json"),
        findingsFile: join(dir, "state", "findings-dry-instr.json"),
        lockFile: join(dir, "state", "lock-dry-instr"),
        candidatesDir: join(dir, "state", "cands-dry-instr"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
      },
    });
    const dryInstrCmd = dryFullRes.targets[0].commands.find((c) => c.isAgentInstructionsPass);
    assert.ok(dryInstrCmd, "full dry-run must include conditional supplemental instruction pass");
    assert.equal(dryInstrCmd.conditional, true);
    assert.equal(dryInstrCmd.args.includes("--no-ignore"), true);
    assert.deepEqual(dryInstrCmd.agentInstructionFiles, ["AGENTS.md"]);

    // Epoch 34(a): `--diff` mode discovers rename commits (via -M --diff-filter=DR) and reconciles old finding once destination is audited.
    const diffRenRepo = join(reposRoot, "example-org", "diff-rename-test");
    mkdirSync(join(diffRenRepo, "src"), { recursive: true });
    spawnSync("git", ["init", diffRenRepo], { encoding: "utf8" });
    writeFileSync(join(diffRenRepo, "src", "diff-old.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const v = 'leak';\n");
    spawnSync("git", ["-C", diffRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", diffRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1"], { encoding: "utf8" });
    const diffRenFindingsFile = join(dir, "state", "findings-diffren.json");
    const diffRenItem = { title: "Diff rename leak", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--diff-rename-test", filePath: "src/diff-old.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "diff-ren-bug", confidence: "high" } };
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-rename-test"] } },
      now: new Date("2026-11-27T05:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diffren.json"),
        findingsFile: diffRenFindingsFile,
        lockFile: join(dir, "state", "lock-diffren"),
        candidatesDir: join(dir, "state", "cands-diffren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([diffRenItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", diffRenRepo, "mv", "src/diff-old.ts", "src/diff-new.ts"], { encoding: "utf8" });
    writeFileSync(join(diffRenRepo, "src", "diff-new.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const v = 'safe';\n");
    spawnSync("git", ["-C", diffRenRepo, "add", "-A"], { encoding: "utf8" });
    spawnSync("git", ["-C", diffRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2 rename"], { encoding: "utf8" });
    const diffRenFilesDir = join(ws, "data", "example-org--diff-rename-test", "files");
    mkdirSync(diffRenFilesDir, { recursive: true });
    let diffNewSelected = false;
    let diffDestCarried = false;
    const diffRenRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/diff-rename-test"], diffRef: "HEAD~1", limit: 5 } },
      now: new Date("2026-11-27T05:05:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-diffren.json"),
        findingsFile: diffRenFindingsFile,
        lockFile: join(dir, "state", "lock-diffren"),
        candidatesDir: join(dir, "state", "cands-diffren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && !args.includes("--no-ignore")) {
            const ffIdx = args.indexOf("--files-from");
            const selected = ffIdx >= 0 ? readFileSync(args[ffIdx + 1], "utf8").split(/\r?\n/).filter(Boolean) : [];
            if (selected.includes("src/diff-new.ts")) {
              diffNewSelected = true;
              writeFileSync(join(diffRenFilesDir, "diff-new.json"), JSON.stringify({
                filePath: "src/diff-new.ts",
                status: "analyzed",
                candidates: [],
                findings: [],
                analysisHistory: [{ runId: "run-diff-new-clean", phase: "process", findingCount: 0 }],
              }));
            }
            return { status: 0, stdout: "Processing complete. Run: run-diff-new-clean", stderr: "" };
          }
          if (args[0] === "revalidate") {
            const destRecPath = join(diffRenFilesDir, "src", "diff-new.ts.json");
            const destRec = existsSync(destRecPath) ? JSON.parse(readFileSync(destRecPath, "utf8")) : null;
            const mIdx = args.indexOf("--manifest");
            const revalList = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : [];
            if (revalList.includes("src/diff-new.ts") && destRec?.findings?.some((f) => f.vulnSlug === "diff-ren-bug")) {
              diffDestCarried = true;
              destRec.findings = destRec.findings.map((f) =>
                f.vulnSlug === "diff-ren-bug" ? { ...f, revalidation: { verdict: "fixed" } } : f,
              );
              writeFileSync(destRecPath, JSON.stringify(destRec));
            }
            return { status: 0, stdout: "Revalidation complete", stderr: "" };
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([
              diffRenItem,
              {
                title: "Diff rename leak",
                description: "Fixed",
                severity: "HIGH",
                labels: ["security"],
                metadata: { projectId: "example-org--diff-rename-test", filePath: "src/diff-new.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "diff-ren-bug", confidence: "high", revalidation: { verdict: "fixed" } },
              },
            ]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(diffNewSelected, true, "diff process selection must explicitly include src/diff-new.ts");
    assert.equal(diffDestCarried, true, "diff revalidate must receive carried finding at src/diff-new.ts");
    assert.equal(diffRenRes.status, "clean", "diff sweep after destination finding resolution must retire old-path finding");

    // Epoch 34(b): Git-excluded CLAUDE.md stays out of fallback `coveredReval` manifest when supplemental instruction pass fails.
    const exclRevalRepo = join(reposRoot, "example-org", "git-excl-fallback-reval-test");
    mkdirSync(join(exclRevalRepo, "src"), { recursive: true });
    spawnSync("git", ["init", exclRevalRepo], { encoding: "utf8" });
    writeFileSync(join(exclRevalRepo, "src", "main.ts"), "export const a = 1;\n");
    writeFileSync(join(exclRevalRepo, "AGENTS.md"), "# Agent rules\n");
    spawnSync("git", ["-C", exclRevalRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", exclRevalRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    writeFileSync(join(exclRevalRepo, "CLAUDE.md"), "# Local excluded instructions\n");
    writeFileSync(join(exclRevalRepo, ".git", "info", "exclude"), "CLAUDE.md\n");
    const exclRevalFilesDir = join(ws, "data", "example-org--git-excl-fallback-reval-test", "files");
    mkdirSync(exclRevalFilesDir, { recursive: true });
    writeFileSync(join(exclRevalFilesDir, "src-main.json"), JSON.stringify({
      filePath: "src/main.ts",
      status: "analyzed",
      candidates: [],
      findings: [{ title: "Src bug", description: "D", severity: "HIGH", vulnSlug: "src-bug", lineNumbers: [1], confidence: "high" }],
      analysisHistory: [{ runId: "r0", phase: "process", findingCount: 1 }],
    }));
    writeFileSync(join(exclRevalFilesDir, "claude.json"), JSON.stringify({
      filePath: "CLAUDE.md",
      status: "analyzed",
      candidates: [],
      findings: [{ title: "Excluded claude bug", description: "D", severity: "HIGH", vulnSlug: "claude-bug", lineNumbers: [1], confidence: "high" }],
      analysisHistory: [{ runId: "r0", phase: "process", findingCount: 1 }],
    }));
    let capturedFallbackRevalManifest = null;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/git-excl-fallback-reval-test"] } },
      now: new Date("2026-11-27T05:15:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-excl-fb.json"),
        findingsFile: join(dir, "state", "findings-excl-fb.json"),
        lockFile: join(dir, "state", "lock-excl-fb"),
        candidatesDir: join(dir, "state", "cands-excl-fb"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && args.includes("--no-ignore")) {
            return { status: 1, stdout: "", stderr: "error: agent instruction failure" };
          }
          if (args[0] === "revalidate") {
            const mIdx = args.indexOf("--manifest");
            capturedFallbackRevalManifest = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : null;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(Array.isArray(capturedFallbackRevalManifest), "fallback revalidate manifest must be written when instruction pass fails");
    assert.equal(capturedFallbackRevalManifest.includes("src/main.ts"), true);
    assert.equal(capturedFallbackRevalManifest.includes("CLAUDE.md"), false, "Git-excluded CLAUDE.md must stay out of fallback revalidation");

    // Epoch 34(c): Persisted DeepSec ignore globs such as `**/.*` succeed during workspace upgrade sync.
    writeFileSync(shipCfgPath, JSON.stringify({ ...shipCfg, ignorePaths: ["**/.*"] }));
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: shipOnly, templatesDir: tplDir });
    assert.equal(JSON.parse(readFileSync(shipCfgPath, "utf8")).ignorePaths.includes("**/.*"), true, "persisted **/.* ignorePath must be preserved across workspace sync");
    writeFileSync(shipCfgPath, savedValidCfg);

    // Epoch 35(a): `--full --limit` preserves forced scoped revalidation manifest even when supplemental instruction pass fails.
    const capFailInstrRepo = join(reposRoot, "example-org", "capped-instr-fail-reval-test");
    mkdirSync(join(capFailInstrRepo, "src"), { recursive: true });
    spawnSync("git", ["init", capFailInstrRepo], { encoding: "utf8" });
    writeFileSync(join(capFailInstrRepo, "src", "app.ts"), "export const x = 1;\n");
    writeFileSync(join(capFailInstrRepo, "AGENTS.md"), "# Agent rules\n");
    spawnSync("git", ["-C", capFailInstrRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", capFailInstrRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const capFailFilesDir = join(ws, "data", "example-org--capped-instr-fail-reval-test", "files");
    mkdirSync(capFailFilesDir, { recursive: true });
    let capRevalArgs = null;
    let capRevalManifest = null;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/capped-instr-fail-reval-test"], limit: 2 } },
      now: new Date("2026-11-27T06:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-cap-fail.json"),
        findingsFile: join(dir, "state", "findings-cap-fail.json"),
        lockFile: join(dir, "state", "lock-cap-fail"),
        candidatesDir: join(dir, "state", "cands-cap-fail"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && !args.includes("--no-ignore")) {
            writeFileSync(join(capFailFilesDir, "app.json"), JSON.stringify({
              filePath: "src/app.ts",
              status: "analyzed",
              candidates: [],
              findings: [{ title: "App vuln", description: "D", severity: "HIGH", vulnSlug: "app-vuln", lineNumbers: [1], confidence: "high" }],
              analysisHistory: [{ runId: "run-cap-main", phase: "process", findingCount: 1 }],
            }));
            return { status: 0, stdout: "Processing complete. Run: run-cap-main", stderr: "" };
          }
          if (args[0] === "process" && args.includes("--no-ignore")) {
            return { status: 1, stdout: "", stderr: "error: agent instruction failure" };
          }
          if (args[0] === "revalidate") {
            capRevalArgs = [...args];
            const mIdx = args.indexOf("--manifest");
            capRevalManifest = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : null;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(Array.isArray(capRevalArgs), "revalidate must still execute after supplemental instruction failure");
    assert.equal(capRevalArgs.includes("--force"), true, "capped --full revalidate must retain --force when instruction pass fails");
    assert.deepEqual(capRevalManifest, ["src/app.ts"], "forced revalidate manifest must cover main pass files when instruction pass fails");

    // Epoch 35(b): Preflight tech detection supports DeepSec's ecosystem tags (e.g. cakephp, ruby/sinatra, aiohttp).
    const techRepo = join(reposRoot, "example-org", "tech-parity-test");
    mkdirSync(join(techRepo, "src"), { recursive: true });
    writeFileSync(join(techRepo, "composer.json"), JSON.stringify({ require: { "cakephp/cakephp": "^5.0" } }));
    writeFileSync(join(techRepo, "Gemfile"), 'source "https://rubygems.org"\ngem "sinatra"\n');
    writeFileSync(join(techRepo, "requirements.txt"), "aiohttp==3.9.0\n");
    writeFileSync(join(techRepo, "src", "Controller.php"), "<?php $q = $_GET['x'];\n");
    const techPre = preflightRepoMatches({
      repo: "example-org/tech-parity-test",
      id: "example-org--tech-parity-test",
      repoDir: techRepo,
      scope: { ignore: [], priority: [] },
      matchers: [
        { slug: "cake-gate", noiseTier: "precise", filePatterns: ["src/**/*.php"], requires: { tech: ["cakephp"] }, patterns: [{ source: "\\$_GET", label: "get" }] },
        { slug: "sinatra-gate", noiseTier: "precise", filePatterns: ["src/**/*.php"], requires: { tech: ["ruby", "sinatra"] }, patterns: [{ source: "\\$_GET", label: "get" }] },
        { slug: "aiohttp-gate", noiseTier: "precise", filePatterns: ["src/**/*.php"], requires: { tech: ["aiohttp"] }, patterns: [{ source: "\\$_GET", label: "get" }] },
      ],
    });
    assert.equal(techPre.byMatcher.find((m) => m.slug === "cake-gate")?.hits, 1, "cakephp tech tag must gate custom PHP matcher");
    assert.equal(techPre.byMatcher.find((m) => m.slug === "sinatra-gate")?.hits, 1, "ruby & sinatra tech tags must gate custom matcher");
    assert.equal(techPre.byMatcher.find((m) => m.slug === "aiohttp-gate")?.hits, 1, "aiohttp tech tag must gate custom matcher");

    // Epoch 36(a)-(b): Newly seeded rename carry-forward destination FileRecord stays `pending` (not `analyzed`),
    // and capped `--diff --limit 1` does NOT expand forced revalidation beyond the selected capped file set.
    const capDiffRenRepo = join(reposRoot, "example-org", "capped-diff-ren-limit-test");
    mkdirSync(join(capDiffRenRepo, "src"), { recursive: true });
    spawnSync("git", ["init", capDiffRenRepo], { encoding: "utf8" });
    writeFileSync(join(capDiffRenRepo, "src", "z-ren-old.ts"), "export const p = 1;\nexport const q = 2;\nexport const r = 3;\nexport const bug = 'leak';\n");
    writeFileSync(join(capDiffRenRepo, "src", "auth.ts"), "export const auth = 1;\n");
    spawnSync("git", ["-C", capDiffRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", capDiffRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1"], { encoding: "utf8" });
    const capDiffRenFindingsFile = join(dir, "state", "findings-capdiffren.json");
    const capDiffOldItem = { title: "Old leak", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--capped-diff-ren-limit-test", filePath: "src/z-ren-old.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "cap-diff-bug", confidence: "high" } };
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/capped-diff-ren-limit-test"] } },
      now: new Date("2026-11-27T07:00:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-capdiffren.json"),
        findingsFile: capDiffRenFindingsFile,
        lockFile: join(dir, "state", "lock-capdiffren"),
        candidatesDir: join(dir, "state", "cands-capdiffren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([capDiffOldItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", capDiffRenRepo, "mv", "src/z-ren-old.ts", "src/z-ren-new.ts"], { encoding: "utf8" });
    writeFileSync(join(capDiffRenRepo, "src", "auth.ts"), "export const auth = 2;\n");
    spawnSync("git", ["-C", capDiffRenRepo, "add", "-A"], { encoding: "utf8" });
    spawnSync("git", ["-C", capDiffRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2 prio+ren"], { encoding: "utf8" });
    let capturedCappedDiffReval = null;
    await runDeepsecSweep({
      cfg: {
        deepsec: {
          agent: "claude",
          repos: ["example-org/capped-diff-ren-limit-test"],
          scopes: { "example-org/capped-diff-ren-limit-test": { priority: ["src/auth.ts"], ignore: [] } },
          diffRef: "HEAD~1",
          limit: 1,
        },
      },
      now: new Date("2026-11-27T07:05:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-capdiffren.json"),
        findingsFile: capDiffRenFindingsFile,
        lockFile: join(dir, "state", "lock-capdiffren"),
        candidatesDir: join(dir, "state", "cands-capdiffren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            const mIdx = args.indexOf("--manifest");
            capturedCappedDiffReval = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : null;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([capDiffOldItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.deepEqual(capturedCappedDiffReval, ["src/auth.ts"], "capped --diff --limit 1 revalidate manifest must exclude deferred rename destination");
    const seededDestRec = JSON.parse(readFileSync(join(ws, "data", "example-org--capped-diff-ren-limit-test", "files", "src", "z-ren-new.ts.json"), "utf8"));
    assert.equal(seededDestRec.status, "pending", "newly carried destination FileRecord must keep status pending until analyzed");

    // Epoch 36(c): Typechange (T) from symlink -> regular AGENTS.md triggers audit, while regular -> symlink stays skipped.
    const typeChangeRepo = join(reposRoot, "example-org", "typechange-agents-test");
    mkdirSync(typeChangeRepo, { recursive: true });
    spawnSync("git", ["init", typeChangeRepo], { encoding: "utf8" });
    writeFileSync(join(typeChangeRepo, "target.txt"), "# rules\n");
    symlinkSync("target.txt", join(typeChangeRepo, "AGENTS.md"));
    spawnSync("git", ["-C", typeChangeRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", typeChangeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 symlink"], { encoding: "utf8" });
    rmSync(join(typeChangeRepo, "AGENTS.md"));
    writeFileSync(join(typeChangeRepo, "AGENTS.md"), "# real instructions now\n");
    const tcToRegular = changedFilesForDiff({ repoDir: typeChangeRepo, diffRef: "HEAD" });
    assert.equal(tcToRegular.files.includes("AGENTS.md"), true, "symlink-to-regular typechange on AGENTS.md must appear in changedFilesForDiff");

    spawnSync("git", ["-C", typeChangeRepo, "add", "AGENTS.md"], { encoding: "utf8" });
    spawnSync("git", ["-C", typeChangeRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c2 regular"], { encoding: "utf8" });
    rmSync(join(typeChangeRepo, "AGENTS.md"));
    symlinkSync("target.txt", join(typeChangeRepo, "AGENTS.md"));
    const tcToSymRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/typechange-agents-test"], diffRef: "HEAD" } },
      now: new Date("2026-11-27T07:10:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-tcsym.json"),
        findingsFile: join(dir, "state", "findings-tcsym.json"),
        lockFile: join(dir, "state", "lock-tcsym"),
        candidatesDir: join(dir, "state", "cands-tcsym"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
      },
    });
    assert.equal(tcToSymRes.repoResults[0].status, "clean_no_diff", "regular-to-symlink typechange on AGENTS.md must stay excluded");

    // Epoch 38(a): Stale pre-rename `fixed` verdict at a reused destination must NOT retire source finding when `--limit` defers it,
    // and carry-forward must clear the stale verdict so future revalidation re-checks the relocated code.
    const staleRenRepo = join(reposRoot, "example-org", "stale-dest-verdict-test");
    mkdirSync(join(staleRenRepo, "src"), { recursive: true });
    spawnSync("git", ["init", staleRenRepo], { encoding: "utf8" });
    writeFileSync(join(staleRenRepo, "src", "auth.ts"), "export const auth = 1;\n");
    writeFileSync(join(staleRenRepo, "src", "z-old.ts"), "export const a = 1;\nexport const b = 2;\nexport const c = 3;\nexport const sec = 'leak';\n");
    spawnSync("git", ["-C", staleRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", staleRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const staleFilesDir = join(ws, "data", "example-org--stale-dest-verdict-test", "files");
    mkdirSync(staleFilesDir, { recursive: true });
    const staleOldItem = { title: "Relocated leak", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--stale-dest-verdict-test", filePath: "src/z-old.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "reloc-leak", confidence: "high" } };
    const staleHistDestItem = { title: "Relocated leak", description: "Old fixed", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--stale-dest-verdict-test", filePath: "src/z-dest.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "reloc-leak", confidence: "high", revalidation: { verdict: "fixed" } } };
    const staleFindingsFile = join(dir, "state", "findings-stalerendest.json");
    mkdirSync(join(staleFilesDir, "src"), { recursive: true });
    writeFileSync(join(staleFilesDir, "src", "z-dest.ts.json"), JSON.stringify({
      filePath: "src/z-dest.ts",
      projectId: "example-org--stale-dest-verdict-test",
      candidates: [],
      lastScannedAt: "2026-11-26T00:00:00Z",
      lastScannedRunId: "c0-hist",
      fileHash: "h0",
      findings: [{ severity: "HIGH", vulnSlug: "reloc-leak", title: "Relocated leak", description: "Old fixed", lineNumbers: [4], recommendation: "R", confidence: "high", revalidation: { verdict: "fixed" } }],
      analysisHistory: [{ runId: "c0-hist", phase: "process", findingCount: 1 }],
      status: "analyzed",
    }));
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/stale-dest-verdict-test"] } },
      now: new Date("2026-11-27T07:15:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-stalerendest.json"),
        findingsFile: staleFindingsFile,
        lockFile: join(dir, "state", "lock-stalerendest"),
        candidatesDir: join(dir, "state", "cands-stalerendest"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([staleOldItem, staleHistDestItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Now c1 moves z-old.ts -> z-dest.ts (reusing previously-deleted path that still has historical `fixed` record),
    // and capped diff with `--limit 1` picks `src/auth.ts`, deferring `src/z-dest.ts`.
    spawnSync("git", ["-C", staleRenRepo, "mv", "src/z-old.ts", "src/z-dest.ts"], { encoding: "utf8" });
    writeFileSync(join(staleRenRepo, "src", "auth.ts"), "export const auth = 2;\n");
    spawnSync("git", ["-C", staleRenRepo, "add", "-A"], { encoding: "utf8" });
    spawnSync("git", ["-C", staleRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 move"], { encoding: "utf8" });
    const staleSweep2 = await runDeepsecSweep({
      cfg: {
        deepsec: {
          agent: "claude",
          repos: ["example-org/stale-dest-verdict-test"],
          scopes: { "example-org/stale-dest-verdict-test": { priority: ["src/auth.ts"], ignore: [] } },
          diffRef: "HEAD~1",
          limit: 1,
        },
      },
      now: new Date("2026-11-27T07:20:00Z"),
      mode: "diff",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-stalerendest.json"),
        findingsFile: staleFindingsFile,
        lockFile: join(dir, "state", "lock-stalerendest"),
        candidatesDir: join(dir, "state", "cands-stalerendest"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([staleOldItem, staleHistDestItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(staleSweep2.status, "findings", "stale pre-rename fixed verdict must NOT retire relocated active finding when deferred");
    assert.equal(
      JSON.parse(readFileSync(staleFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "reloc-leak" && f.filePath === "src/z-old.ts"),
      true,
      "source finding must survive when reused destination only holds a pre-rename historical verdict",
    );
    const clearedDestRec = JSON.parse(readFileSync(join(staleFilesDir, "src", "z-dest.ts.json"), "utf8"));
    assert.equal(clearedDestRec.findings[0].revalidation, undefined, "carry-forward must clear stale pre-rename fixed verdict for fresh revalidation");

    // Epoch 38(b): Uncapped diff with a symlink-to-regular source typechange routes through `--files-from` (not bare `--diff`).
    const tcSrcRepo = join(reposRoot, "example-org", "typechange-src-diff-test");
    mkdirSync(join(tcSrcRepo, "src"), { recursive: true });
    spawnSync("git", ["init", tcSrcRepo], { encoding: "utf8" });
    writeFileSync(join(tcSrcRepo, "placeholder.txt"), "safe\n");
    symlinkSync("../placeholder.txt", join(tcSrcRepo, "src", "tc-auth.ts"));
    spawnSync("git", ["-C", tcSrcRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", tcSrcRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 sym"], { encoding: "utf8" });
    rmSync(join(tcSrcRepo, "src", "tc-auth.ts"));
    writeFileSync(join(tcSrcRepo, "src", "tc-auth.ts"), "export const sec = 'real-code';\n");
    const tcDryUncapped = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/typechange-src-diff-test"], diffRef: "HEAD" } },
      now: new Date("2026-11-27T07:25:00Z"),
      mode: "diff",
      dryRun: true,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-tcsrc.json"),
        findingsFile: join(dir, "state", "findings-tcsrc.json"),
        lockFile: join(dir, "state", "lock-tcsrc"),
        candidatesDir: join(dir, "state", "cands-tcsrc"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
      },
    });
    const tcProcArgs = tcDryUncapped.targets[0].commands.find((c) => c.step === "process")?.args ?? [];
    assert.equal(tcProcArgs.includes("--files-from"), true, "uncapped diff with symlink->regular typechange must use --files-from");

    // Epoch 39(a): Uncommitted local fix on renamed destination `src/z-dest.ts` must NOT retire source finding at `src/z-old.ts`.
    writeFileSync(join(staleRenRepo, "src", "z-dest.ts"), "export const dirtyUncommittedFix = true;\n");
    const dirtyRenSweep = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/stale-dest-verdict-test"] } },
      now: new Date("2026-11-27T07:30:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-stalerendest.json"),
        findingsFile: staleFindingsFile,
        lockFile: join(dir, "state", "lock-stalerendest"),
        candidatesDir: join(dir, "state", "cands-stalerendest"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            const p = join(staleFilesDir, "src", "z-dest.ts.json");
            const rec = JSON.parse(readFileSync(p, "utf8"));
            rec.findings = rec.findings.map((f) => ({ ...f, revalidation: { verdict: "fixed" } }));
            writeFileSync(p, JSON.stringify(rec));
          }
          if (args[0] === "export") {
            writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([staleOldItem, staleHistDestItem]));
          }
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(dirtyRenSweep.status, "findings", "uncommitted fix at destination must NOT retire committed source finding");
    assert.equal(
      JSON.parse(readFileSync(staleFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "reloc-leak" && f.filePath === "src/z-old.ts"),
      true,
    );

    // Epoch 39(b): Divergent feature-only finding on `src/a.ts` must NOT be carried onto `main`'s rename `src/a.ts -> src/b.ts`.
    const divNoCarryRepo = join(reposRoot, "example-org", "div-nocarry-test");
    mkdirSync(join(divNoCarryRepo, "src"), { recursive: true });
    spawnSync("git", ["init", divNoCarryRepo], { encoding: "utf8" });
    writeFileSync(join(divNoCarryRepo, "src", "a.ts"), "export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const ok = true;\n");
    spawnSync("git", ["-C", divNoCarryRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divNoCarryRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 base"], { encoding: "utf8" });
    const divMainBr = spawnSync("git", ["-C", divNoCarryRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    spawnSync("git", ["-C", divNoCarryRepo, "checkout", "-b", "feat/div-leak"], { encoding: "utf8" });
    writeFileSync(join(divNoCarryRepo, "src", "a.ts"), "export const x = 1;\nexport const y = 2;\nexport const z = 3;\nexport const ok = 'feat-leak';\n");
    spawnSync("git", ["-C", divNoCarryRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", divNoCarryRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "f1 feat leak"], { encoding: "utf8" });
    const divNoCarryFilesDir = join(ws, "data", "example-org--div-nocarry-test", "files");
    mkdirSync(divNoCarryFilesDir, { recursive: true });
    const featLeakItem = { title: "Feat-only leak", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--div-nocarry-test", filePath: "src/a.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "feat-leak", confidence: "high" } };
    const divNoCarryFindings = join(dir, "state", "findings-divnocarry.json");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/div-nocarry-test"] } },
      now: new Date("2026-11-27T07:35:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-divnocarry.json"),
        findingsFile: divNoCarryFindings,
        lockFile: join(dir, "state", "lock-divnocarry"),
        candidatesDir: join(dir, "state", "cands-divnocarry"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([featLeakItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", divNoCarryRepo, "checkout", divMainBr], { encoding: "utf8" });
    spawnSync("git", ["-C", divNoCarryRepo, "mv", "src/a.ts", "src/b.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", divNoCarryRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 main rename"], { encoding: "utf8" });
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/div-nocarry-test"] } },
      now: new Date("2026-11-27T07:40:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-divnocarry.json"),
        findingsFile: divNoCarryFindings,
        lockFile: join(dir, "state", "lock-divnocarry"),
        candidatesDir: join(dir, "state", "cands-divnocarry"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([featLeakItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.equal(
      existsSync(join(divNoCarryFilesDir, "src", "b.ts.json")),
      false,
      "main rename must NOT carry forward a finding observed only on a divergent feature branch",
    );

    // Epoch 39(c): Uncapped full sweep with disallowed persisted FileRecord adds newly carried destination to fullAllowedRevalManifest.
    const uncappedAllowRepo = join(reposRoot, "example-org", "uncapped-allow-carry-test");
    mkdirSync(join(uncappedAllowRepo, "src"), { recursive: true });
    spawnSync("git", ["init", uncappedAllowRepo], { encoding: "utf8" });
    writeFileSync(join(uncappedAllowRepo, "src", "u-old.ts"), "export const u1 = 1;\nexport const u2 = 2;\nexport const u3 = 3;\nexport const uSec = 'bad';\n");
    spawnSync("git", ["-C", uncappedAllowRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", uncappedAllowRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const uncappedAllowFilesDir = join(ws, "data", "example-org--uncapped-allow-carry-test", "files");
    mkdirSync(uncappedAllowFilesDir, { recursive: true });
    const uncappedItem = { title: "Uncapped reloc", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--uncapped-allow-carry-test", filePath: "src/u-old.ts", lineNumbers: [4], severity: "HIGH", vulnSlug: "uncapped-reloc", confidence: "high" } };
    const uncappedFindings = join(dir, "state", "findings-uncappedallow.json");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/uncapped-allow-carry-test"] } },
      now: new Date("2026-11-27T07:45:00Z"),
      mode: "full",
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-uncappedallow.json"),
        findingsFile: uncappedFindings,
        lockFile: join(dir, "state", "lock-uncappedallow"),
        candidatesDir: join(dir, "state", "cands-uncappedallow"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([uncappedItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // Add an ignored test FileRecord (`test/stale.test.ts.json`) to trigger fullAllowedRevalManifest on next uncapped full sweep after rename.
    mkdirSync(join(uncappedAllowFilesDir, "test"), { recursive: true });
    writeFileSync(join(uncappedAllowFilesDir, "test", "stale.test.ts.json"), JSON.stringify({ filePath: "test/stale.test.ts", status: "analyzed", candidates: [], findings: [], analysisHistory: [] }));
    spawnSync("git", ["-C", uncappedAllowRepo, "mv", "src/u-old.ts", "src/u-new.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", uncappedAllowRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 mv"], { encoding: "utf8" });
    let uncappedRevalAllowList = null;
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/uncapped-allow-carry-test"] } },
      now: new Date("2026-11-27T07:50:00Z"),
      mode: "full",
      limit: null,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-uncappedallow.json"),
        findingsFile: uncappedFindings,
        lockFile: join(dir, "state", "lock-uncappedallow"),
        candidatesDir: join(dir, "state", "cands-uncappedallow"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "revalidate") {
            const mIdx = args.indexOf("--manifest");
            uncappedRevalAllowList = mIdx >= 0 ? JSON.parse(readFileSync(args[mIdx + 1], "utf8")) : null;
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([uncappedItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    assert.ok(Array.isArray(uncappedRevalAllowList), "uncapped full sweep with disallowed FileRecord must pass allowlist manifest to revalidate");
    assert.equal(uncappedRevalAllowList.includes("src/u-new.ts"), true, "uncapped allowlist manifest must include newly carried rename destination");

    // Epoch 39(d): Nested function expression like `format('PR {0}', github.event.pull_request.title)` flags in inline & multiline `run:`,
    // while literal text outside `${{ ... }}` does not false-flag.
    const wfExprRepo = join(reposRoot, "example-org", "wf-expr-fn-test");
    mkdirSync(join(wfExprRepo, ".github", "workflows"), { recursive: true });
    const exprFnYaml = [
      "name: Expr Func Test",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567",
      "      - run: echo \"${{ format('PR {0}', github.event.pull_request.title) }}\"",
      "      - run: |",
      "          echo \"${{ format('Body {0}', github.event['issue'].body) }}\"",
      "      - run: echo \"${{ 'literal' }} github.event.pull_request.title\"",
      "",
    ].join("\n");
    writeFileSync(join(wfExprRepo, ".github", "workflows", "expr-fn.yml"), exprFnYaml);
    const exprFnPre = preflightRepoMatches({
      repo: "example-org/wf-expr-fn-test",
      id: "example-org--wf-expr-fn-test",
      repoDir: wfExprRepo,
      scope: { ignore: [], priority: [] },
      matchers: shaSuffixSpecs,
    });
    assert.equal(exprFnPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 2, "preflight must flag format() event expressions in inline & multiline run without flagging literal outside braces");
    const exprFnHitLines = new Set(wfShaSuffixLive.match(exprFnYaml, ".github/workflows/expr-fn.yml").flatMap((h) => h.lineNumbers ?? []));
    assert.equal(exprFnHitLines.has(7), true, "live matcher must flag format() inside inline run");
    assert.equal(exprFnHitLines.has(9), true, "live matcher must flag format() inside multiline run");
    assert.equal(exprFnHitLines.has(10), false, "live matcher must not flag literal text after closing }}");

    // Epoch 41(a): Clean `--no-revalidate` process pass on a fixed descendant branch (findingCount: 0, no updated producer/reval)
    // must NOT record that branch as still affected when main later deletes the file.
    const noRevalFixedRepo = join(reposRoot, "example-org", "no-reval-fixed-branch-test");
    mkdirSync(join(noRevalFixedRepo, "src"), { recursive: true });
    spawnSync("git", ["init", noRevalFixedRepo], { encoding: "utf8" });
    writeFileSync(join(noRevalFixedRepo, "src", "shared.ts"), "export const s = 'vuln';\n");
    spawnSync("git", ["-C", noRevalFixedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalFixedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 main vuln"], { encoding: "utf8" });
    const nrfMainBr = spawnSync("git", ["-C", noRevalFixedRepo, "rev-parse", "--abbrev-ref", "HEAD"], { encoding: "utf8" }).stdout.trim();
    const nrfFilesDir = join(ws, "data", "example-org--no-reval-fixed-branch-test", "files");
    mkdirSync(join(nrfFilesDir, "src"), { recursive: true });
    const nrfRaw = { title: "Shared vuln", description: "D", severity: "HIGH", vulnSlug: "shared-vuln", filePath: "src/shared.ts", lineNumbers: [1], confidence: "high", producedByRunId: "run-c0" };
    const nrfExport = { title: "Shared vuln", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--no-reval-fixed-branch-test", filePath: "src/shared.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "shared-vuln", confidence: "high" } };
    const nrfFindingsFile = join(dir, "state", "findings-nrf.json");
    let nrfPhase = "c0";
    const runNrfSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/no-reval-fixed-branch-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-nrf.json"),
        findingsFile: nrfFindingsFile,
        lockFile: join(dir, "state", "lock-nrf"),
        candidatesDir: join(dir, "state", "cands-nrf"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && nrfPhase === "c0") {
            writeFileSync(join(nrfFilesDir, "src", "shared.ts.json"), JSON.stringify({ filePath: "src/shared.ts", status: "analyzed", candidates: [], findings: [nrfRaw], analysisHistory: [{ runId: "run-c0", phase: "process", findingCount: 1 }] }));
            return { status: 0, stdout: "Processing complete. Run: run-c0", stderr: "" };
          }
          if (args[0] === "process" && nrfPhase === "f1") {
            // Fixed branch returns findingCount: 0 while DeepSec retains prior FileRecord finding on disk.
            writeFileSync(join(nrfFilesDir, "src", "shared.ts.json"), JSON.stringify({ filePath: "src/shared.ts", status: "analyzed", candidates: [], findings: [nrfRaw], analysisHistory: [{ runId: "run-c0", phase: "process", findingCount: 1 }, { runId: "run-f1", phase: "process", findingCount: 0 }] }));
            return { status: 0, stdout: "Processing complete. Run: run-f1", stderr: "" };
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([nrfExport]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runNrfSweep("2026-11-27T08:00:00Z");
    spawnSync("git", ["-C", noRevalFixedRepo, "checkout", "-b", "feat/fixed-clean"], { encoding: "utf8" });
    writeFileSync(join(noRevalFixedRepo, "src", "shared.ts"), "export const s = 'fixed';\n");
    spawnSync("git", ["-C", noRevalFixedRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalFixedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "f1 fixed shared"], { encoding: "utf8" });
    nrfPhase = "f1";
    await runNrfSweep("2026-11-27T08:05:00Z");
    spawnSync("git", ["-C", noRevalFixedRepo, "checkout", nrfMainBr], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalFixedRepo, "rm", "src/shared.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalFixedRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "m1 delete on main"], { encoding: "utf8" });
    nrfPhase = "m1-del";
    await runNrfSweep("2026-11-27T08:10:00Z");
    assert.equal(
      JSON.parse(readFileSync(nrfFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "shared-vuln"),
      false,
      "findingCount: 0 process pass on fixed branch under --no-revalidate must not pin main deletion",
    );

    // Epoch 40(b): Partial failure in supplemental agent-instruction batch preserves already-completed instruction file waves
    // and marks only uncompleted instruction files as failed/incomplete.
    const partialAgentRepo = join(reposRoot, "example-org", "partial-agent-fail-test");
    mkdirSync(join(partialAgentRepo, "src"), { recursive: true });
    spawnSync("git", ["init", partialAgentRepo], { encoding: "utf8" });
    writeFileSync(join(partialAgentRepo, "src", "app.ts"), "export const x = 1;\n");
    writeFileSync(join(partialAgentRepo, "AGENTS.md"), "# AGENTS\n");
    writeFileSync(join(partialAgentRepo, "CLAUDE.md"), "# CLAUDE\n");
    spawnSync("git", ["-C", partialAgentRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", partialAgentRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { encoding: "utf8" });
    const partialAgentFilesDir = join(ws, "data", "example-org--partial-agent-fail-test", "files");
    mkdirSync(partialAgentFilesDir, { recursive: true });
    const partialAgentRes = await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/partial-agent-fail-test"] } },
      now: new Date("2026-11-27T08:15:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-partialagent.json"),
        findingsFile: join(dir, "state", "findings-partialagent.json"),
        lockFile: join(dir, "state", "lock-partialagent"),
        candidatesDir: join(dir, "state", "cands-partialagent"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && args.includes("--no-ignore")) {
            // AGENTS.md finishes productively before CLAUDE.md causes batch failure.
            writeFileSync(join(partialAgentFilesDir, "AGENTS.md.json"), JSON.stringify({
              filePath: "AGENTS.md",
              status: "analyzed",
              candidates: [],
              findings: [],
              analysisHistory: [{ runId: "run-agent-part", phase: "process", usage: { outputTokens: 15 } }],
            }));
            return { status: 1, stdout: "", stderr: "error: CLAUDE.md aborted batch" };
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], "[]");
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const partialRepoRes = partialAgentRes.repoResults.find((r) => r.repo === "example-org/partial-agent-fail-test");
    assert.equal(partialRepoRes?.status, "incomplete");
    assert.deepEqual(partialRepoRes?.incompleteAgentFiles, ["CLAUDE.md"], "only failed instruction file may stay incomplete");
    const partialWsMeta = JSON.parse(readFileSync(join(ws, "workspace-meta.json"), "utf8"));
    const partialWave = Object.values(partialWsMeta?.agentInstructionWaves?.["example-org--partial-agent-fail-test"] ?? {}).flat();
    const partialFailed = Object.values(partialWsMeta?.agentInstructionFailedAttempts?.["example-org--partial-agent-fail-test"] ?? {}).flat();
    assert.equal(partialWave.some((w) => w.path === "AGENTS.md"), true, "completed AGENTS.md must persist in agentInstructionWaves despite later batch error");
    assert.equal(partialFailed.some((f) => f.path === "AGENTS.md"), false, "completed AGENTS.md must not be marked failed");
    assert.equal(partialFailed.some((f) => f.path === "CLAUDE.md"), true, "failed CLAUDE.md must stay recorded as failed");

    // Epoch 40(c): `--full --no-revalidate` carries findings forward to renamed destination FileRecord
    // while keeping unconfirmed source findings active until destination resolves/confirms them.
    const noRevalRenRepo = join(reposRoot, "example-org", "no-reval-rename-test");
    mkdirSync(join(noRevalRenRepo, "src"), { recursive: true });
    spawnSync("git", ["init", noRevalRenRepo], { encoding: "utf8" });
    writeFileSync(join(noRevalRenRepo, "src", "old-ren.ts"), "export const a = 1;\nexport const sec = 'leak';\n");
    spawnSync("git", ["-C", noRevalRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const noRevalRenFilesDir = join(ws, "data", "example-org--no-reval-rename-test", "files");
    mkdirSync(join(noRevalRenFilesDir, "src"), { recursive: true });
    const noRevalOldItem = { title: "Relocated issue", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--no-reval-rename-test", filePath: "src/old-ren.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "noreval-ren-bug", confidence: "high" } };
    const noRevalFindings = join(dir, "state", "findings-norevalren.json");
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/no-reval-rename-test"] } },
      now: new Date("2026-11-27T08:20:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-norevalren.json"),
        findingsFile: noRevalFindings,
        lockFile: join(dir, "state", "lock-norevalren"),
        candidatesDir: join(dir, "state", "cands-norevalren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([noRevalOldItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    spawnSync("git", ["-C", noRevalRenRepo, "mv", "src/old-ren.ts", "src/new-ren.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", noRevalRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 mv"], { encoding: "utf8" });
    await runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/no-reval-rename-test"] } },
      now: new Date("2026-11-27T08:25:00Z"),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-norevalren.json"),
        findingsFile: noRevalFindings,
        lockFile: join(dir, "state", "lock-norevalren"),
        candidatesDir: join(dir, "state", "cands-norevalren"),
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([noRevalOldItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    const noRevalDestPath = join(noRevalRenFilesDir, "src", "new-ren.ts.json");
    const noRevalDestRec = existsSync(noRevalDestPath) ? JSON.parse(readFileSync(noRevalDestPath, "utf8")) : null;
    assert.equal(
      Boolean(noRevalDestRec?.findings?.some((f) => f.vulnSlug === "noreval-ren-bug")),
      true,
      "--no-revalidate sweep must carry findings forward to renamed destination FileRecord",
    );
    assert.equal(noRevalDestRec?.status, "pending", "carried destination FileRecord must keep status pending under --no-revalidate");
    assert.equal(
      JSON.parse(readFileSync(noRevalFindings, "utf8")).findings.some((f) => f.vulnSlug === "noreval-ren-bug" && f.filePath === "src/old-ren.ts"),
      true,
      "carried finding under --no-revalidate must not retire unconfirmed old-path finding without destination analysis/revalidation",
    );

    // Epoch 41(b): Pre-upgrade active findings lacking findingRevisions establish baselines ONLY from finding-level evidence
    // (stored true-positive verdict without needing fileHash), while refreshed fileHash alone (e.g. from scan without analysis/revalidation)
    // and mismatched-hash true-positive records must NOT establish false baselines.
    const upgBaseRepo = join(reposRoot, "example-org", "upgrade-baseline-test");
    mkdirSync(join(upgBaseRepo, "src"), { recursive: true });
    spawnSync("git", ["init", upgBaseRepo], { encoding: "utf8" });
    const upgTpContent = "export const tp = 'bug';\n";
    const upgHashContent = "export const hs = 'bug';\n";
    const upgMismatchContent = "export const ms = 'changed';\n";
    writeFileSync(join(upgBaseRepo, "src", "tp-file.ts"), upgTpContent);
    writeFileSync(join(upgBaseRepo, "src", "hash-file.ts"), upgHashContent);
    writeFileSync(join(upgBaseRepo, "src", "mismatch-file.ts"), upgMismatchContent);
    spawnSync("git", ["-C", upgBaseRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", upgBaseRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0"], { encoding: "utf8" });
    const upgTarget = resolveDeepsecTargets({ repos: ["example-org/upgrade-baseline-test"], reposRoot })[0];
    ensureDeepsecWorkspace({ workspaceDir: ws, reposRoot, targets: [upgTarget], templatesDir: tplDir });
    const upgFilesDir = join(ws, "data", "example-org--upgrade-baseline-test", "files", "src");
    mkdirSync(upgFilesDir, { recursive: true });
    const upgTpItem = { title: "Preupgrade TP", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--upgrade-baseline-test", filePath: "src/tp-file.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "preupg-tp", confidence: "high" } };
    const upgHashItem = { title: "Preupgrade Hash", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--upgrade-baseline-test", filePath: "src/hash-file.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "preupg-hash", confidence: "high" } };
    const upgMismatchItem = { title: "Preupgrade Mismatch", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--upgrade-baseline-test", filePath: "src/mismatch-file.ts", lineNumbers: [1], severity: "HIGH", vulnSlug: "preupg-mismatch", confidence: "high" } };
    const upgHashHex = createHash("sha256").update(upgHashContent).digest("hex");
    writeFileSync(join(upgFilesDir, "tp-file.ts.json"), JSON.stringify({
      filePath: "src/tp-file.ts",
      status: "analyzed",
      candidates: [],
      findings: [{ title: "Preupgrade TP", description: "D", severity: "HIGH", vulnSlug: "preupg-tp", lineNumbers: [1], confidence: "high", producedByRunId: "legacy-1", revalidation: { verdict: "true-positive" } }],
      analysisHistory: [{ runId: "legacy-1", phase: "process", findingCount: 1 }],
    }));
    writeFileSync(join(upgFilesDir, "hash-file.ts.json"), JSON.stringify({
      filePath: "src/hash-file.ts",
      status: "analyzed",
      fileHash: upgHashHex,
      candidates: [],
      findings: [{ title: "Preupgrade Hash", description: "D", severity: "HIGH", vulnSlug: "preupg-hash", lineNumbers: [1], confidence: "high", producedByRunId: "legacy-1" }],
      analysisHistory: [{ runId: "legacy-1", phase: "process", findingCount: 1 }],
    }));
    writeFileSync(join(upgFilesDir, "mismatch-file.ts.json"), JSON.stringify({
      filePath: "src/mismatch-file.ts",
      status: "analyzed",
      fileHash: createHash("sha256").update("export const ms = 'other-branch';\n").digest("hex"),
      candidates: [],
      findings: [{ title: "Preupgrade Mismatch", description: "D", severity: "HIGH", vulnSlug: "preupg-mismatch", lineNumbers: [1], confidence: "high", producedByRunId: "legacy-1", revalidation: { verdict: "true-positive" } }],
      analysisHistory: [{ runId: "legacy-1", phase: "process", findingCount: 1 }],
    }));
    const upgFindingsFile = join(dir, "state", "findings-upgbase.json");
    const upgCandsDir = join(dir, "state", "cands-upgbase");
    mkdirSync(upgCandsDir, { recursive: true });
    const upgSeedCands = buildDeepsecGuardCandidates([
      { id: "deepsec:example-org--upgrade-baseline-test:preupg-tp:1", repo: "example-org/upgrade-baseline-test", projectId: "example-org--upgrade-baseline-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/tp-file.ts", lineNumbers: [1], location: "src/tp-file.ts:1", vulnSlug: "preupg-tp", title: "Preupgrade TP" },
      { id: "deepsec:example-org--upgrade-baseline-test:preupg-hash:1", repo: "example-org/upgrade-baseline-test", projectId: "example-org--upgrade-baseline-test", severity: "HIGH", normalizedSeverity: "high", filePath: "src/hash-file.ts", lineNumbers: [1], location: "src/hash-file.ts:1", vulnSlug: "preupg-hash", title: "Preupgrade Hash" },
    ], { date: "2026-11-27", maxCandidates: 50, minSeverity: "high" });
    assert.equal(upgSeedCands.length, 2);
    writeFileSync(upgFindingsFile, JSON.stringify({
      version: 1,
      findings: [
        { id: "deepsec:example-org--upgrade-baseline-test:preupg-tp:1", source: "deepsec", repo: "example-org/upgrade-baseline-test", projectId: "example-org--upgrade-baseline-test", severity: "high", vulnSlug: "preupg-tp", title: "Preupgrade TP", filePath: "src/tp-file.ts", lineNumbers: [1] },
        { id: "deepsec:example-org--upgrade-baseline-test:preupg-hash:1", source: "deepsec", repo: "example-org/upgrade-baseline-test", projectId: "example-org--upgrade-baseline-test", severity: "high", vulnSlug: "preupg-hash", title: "Preupgrade Hash", filePath: "src/hash-file.ts", lineNumbers: [1] },
        { id: "deepsec:example-org--upgrade-baseline-test:preupg-mismatch:1", source: "deepsec", repo: "example-org/upgrade-baseline-test", projectId: "example-org--upgrade-baseline-test", severity: "high", vulnSlug: "preupg-mismatch", title: "Preupgrade Mismatch", filePath: "src/mismatch-file.ts", lineNumbers: [1] },
      ],
    }, null, 2));
    for (const c of upgSeedCands) writeFileSync(join(upgCandsDir, `${c.id}.json`), JSON.stringify(c, null, 2));
    const runUpgSweep = (nowIso) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/upgrade-baseline-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: false,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-upgbase.json"),
        findingsFile: upgFindingsFile,
        lockFile: join(dir, "state", "lock-upgbase"),
        candidatesDir: upgCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify([upgTpItem, upgHashItem, upgMismatchItem]));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    // First post-upgrade sweep on clean HEAD establishes baseline ONLY for preupg-tp (even without fileHash).
    await runUpgSweep("2026-11-27T08:30:00Z");
    spawnSync("git", ["-C", upgBaseRepo, "rm", "src/tp-file.ts", "src/hash-file.ts", "src/mismatch-file.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", upgBaseRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c1 delete all"], { encoding: "utf8" });
    await runUpgSweep("2026-11-27T08:35:00Z");
    const upgAfter = JSON.parse(readFileSync(upgFindingsFile, "utf8")).findings;
    assert.equal(upgAfter.some((f) => f.vulnSlug === "preupg-tp"), false, "pre-upgrade true-positive finding (without fileHash) must establish baseline and retire after deletion");
    assert.equal(upgAfter.some((f) => f.vulnSlug === "preupg-hash"), true, "hash-only FileRecord without finding-level analysis/revalidation must NOT fabricate provenance");
    assert.equal(upgAfter.some((f) => f.vulnSlug === "preupg-mismatch"), true, "mismatched-hash pre-upgrade finding must stay preserved");
    const tpCand = upgSeedCands.find((c) => c.category === "deepsec-preupg-tp");
    const hashCand = upgSeedCands.find((c) => c.category === "deepsec-preupg-hash");
    assert.equal(existsSync(join(upgCandsDir, `${tpCand.id}.json`)), false, "guard candidate for true-positive deleted finding must be retired");
    assert.equal(existsSync(join(upgCandsDir, `${hashCand.id}.json`)), true, "guard candidate for unverified hash-only finding must remain preserved");

    // Epoch 41(c): Rename fixed on sibling branch A must NOT retire source finding or candidate on sibling branch B
    // sharing the rename commit, and must clear sibling fixed verdict on destination during carry-forward.
    const sibRenRepo = join(reposRoot, "example-org", "sibling-rename-fix-test");
    mkdirSync(join(sibRenRepo, "src"), { recursive: true });
    spawnSync("git", ["init", sibRenRepo], { encoding: "utf8" });
    writeFileSync(join(sibRenRepo, "src", "s-old.ts"), "export const a = 1;\nexport const sec = 'leak';\n");
    spawnSync("git", ["-C", sibRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", sibRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "c0 vuln"], { encoding: "utf8" });
    const sibFindingsFile = join(dir, "state", "findings-sibren.json");
    const sibCandsDir = join(dir, "state", "cands-sibren");
    const sibFilesDir = join(ws, "data", "example-org--sibling-rename-fix-test", "files");
    mkdirSync(join(sibFilesDir, "src"), { recursive: true });
    const sibOldItem = { title: "Sibling reloc", description: "D", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--sibling-rename-fix-test", filePath: "src/s-old.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "sib-reloc-bug", confidence: "high" } };
    let sibExportItems = [sibOldItem];
    const runSibSweep = (nowIso, { revalidateOpt = true } = {}) => runDeepsecSweep({
      cfg: { deepsec: { agent: "claude", repos: ["example-org/sibling-rename-fix-test"] } },
      now: new Date(nowIso),
      mode: "full",
      revalidate: revalidateOpt,
      workspaceDir: ws,
      deps: {
        reposRoot,
        templatesDir: tplDir,
        stateFile: join(dir, "state", "last-sibren.json"),
        findingsFile: sibFindingsFile,
        lockFile: join(dir, "state", "lock-sibren"),
        candidatesDir: sibCandsDir,
        runsDir: join(dir, "runs"),
        verifyAgentAuth: OK_CLAUDE_AUTH,
        runnerFn: (_bin, args) => {
          if (args[0] === "process" && !existsSync(join(sibFilesDir, "src", "s-old.ts.json"))) {
            writeFileSync(join(sibFilesDir, "src", "s-old.ts.json"), JSON.stringify({
              filePath: "src/s-old.ts",
              status: "analyzed",
              candidates: [],
              findings: [{ title: "Sibling reloc", description: "D", severity: "HIGH", vulnSlug: "sib-reloc-bug", lineNumbers: [2], confidence: "high", producedByRunId: "run-sib-1" }],
              analysisHistory: [{ runId: "run-sib-1", phase: "process", findingCount: 1 }],
            }));
          }
          if (args[0] === "revalidate" && sibExportItems.some((i) => i.metadata?.revalidation?.verdict === "fixed")) {
            const p = join(sibFilesDir, "src", "s-new.ts.json");
            if (existsSync(p)) {
              const rec = JSON.parse(readFileSync(p, "utf8"));
              rec.findings = (rec.findings ?? []).map((f) => ({ ...f, revalidation: { verdict: "fixed" } }));
              writeFileSync(p, JSON.stringify(rec));
            }
          }
          if (args[0] === "export") writeFileSync(args[args.indexOf("--out") + 1], JSON.stringify(sibExportItems));
          return { status: 0, stdout: "ok", stderr: "" };
        },
      },
    });
    await runSibSweep("2026-11-27T08:40:00Z");
    spawnSync("git", ["-C", sibRenRepo, "mv", "src/s-old.ts", "src/s-new.ts"], { encoding: "utf8" });
    spawnSync("git", ["-C", sibRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "r1 mv"], { encoding: "utf8" });
    // Create sibling branch B at the shared rename commit r1 BEFORE branch A fixes s-new.ts.
    spawnSync("git", ["-C", sibRenRepo, "branch", "feat/sib-b"], { encoding: "utf8" });
    writeFileSync(join(sibRenRepo, "src", "s-new.ts"), "export const fixedOnA = true;\n");
    spawnSync("git", ["-C", sibRenRepo, "add", "."], { encoding: "utf8" });
    spawnSync("git", ["-C", sibRenRepo, "-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "a1 fix on branch A"], { encoding: "utf8" });
    sibExportItems = [
      sibOldItem,
      { title: "Sibling reloc", description: "Fixed", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--sibling-rename-fix-test", filePath: "src/s-new.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "sib-reloc-bug", confidence: "high", revalidation: { verdict: "fixed" } } },
    ];
    await runSibSweep("2026-11-27T08:45:00Z");
    assert.equal(
      JSON.parse(readFileSync(sibFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "sib-reloc-bug"),
      false,
      "source finding must retire on branch A where fixed verdict was verified",
    );
    // Switch to sibling branch B (still vulnerable at r1, sharing rename commit without A1 fix).
    spawnSync("git", ["-C", sibRenRepo, "checkout", "feat/sib-b"], { encoding: "utf8" });
    sibExportItems = [
      sibOldItem,
      { title: "Sibling reloc", description: "Cached A fixed", severity: "HIGH", labels: ["security"], metadata: { projectId: "example-org--sibling-rename-fix-test", filePath: "src/s-new.ts", lineNumbers: [2], severity: "HIGH", vulnSlug: "sib-reloc-bug", confidence: "high", revalidation: { verdict: "fixed" } } },
    ];
    const sibBRes = await runSibSweep("2026-11-27T08:50:00Z", { revalidateOpt: false });
    assert.equal(sibBRes.status, "findings", "sibling branch B must reopen/preserve source finding when fixed verdict came from branch A");
    assert.equal(
      JSON.parse(readFileSync(sibFindingsFile, "utf8")).findings.some((f) => f.vulnSlug === "sib-reloc-bug" && f.filePath === "src/s-old.ts"),
      true,
      "source finding must stay active on sibling branch B",
    );
    assert.ok(sibBRes.candidatesCount > 0, "guard candidate must stay present on sibling branch B");
    const sibBDestRec = JSON.parse(readFileSync(join(sibFilesDir, "src", "s-new.ts.json"), "utf8"));
    assert.equal(sibBDestRec.findings[0].revalidation, undefined, "carry-forward on sibling branch B must clear branch A cached fixed verdict");

    // Epoch 42: Linear-time workflow expression scanning stays bounded on long inline/multiline `run:` lines containing many unclosed `${{`.
    const wfPerfRepo = join(reposRoot, "example-org", "wf-linear-perf-test");
    mkdirSync(join(wfPerfRepo, ".github", "workflows"), { recursive: true });
    const longOpeners = "${{ ".repeat(20_000);
    const perfYaml = [
      "name: Linear Perf Test",
      "jobs:",
      "  build:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: actions/checkout@0123456789abcdef0123456789abcdef01234567",
      `      - run: echo "${longOpeners}"`,
      "      - run: echo \"${{ github.event.pull_request.title }}\"",
      "",
    ].join("\n");
    writeFileSync(join(wfPerfRepo, ".github", "workflows", "perf.yml"), perfYaml);
    const perfSpecs = parseSharedMatchersTs(realGmPath);
    const tPreStart = performance.now();
    const perfPre = preflightRepoMatches({
      repo: "example-org/wf-linear-perf-test",
      id: "example-org--wf-linear-perf-test",
      repoDir: wfPerfRepo,
      scope: { ignore: [], priority: [] },
      matchers: perfSpecs,
    });
    const preElapsedMs = performance.now() - tPreStart;
    assert.ok(preElapsedMs < 2000, `preflight workflow scan with 20k unclosed openers must stay linear (took ${preElapsedMs.toFixed(1)}ms)`);
    assert.equal(perfPre.byMatcher.find((m) => m.slug === "github-workflow-guard")?.hits, 1);
    writeFileSync(join(gmTestDir, "generated-matchers.ts"), readFileSync(realGmPath, "utf8"));
    const gmPerfMod = await import(`${new URL(`file://${join(gmTestDir, "generated-matchers.ts")}`).href}?t=wfperf`);
    const wfPerfLive = gmPerfMod.generatedMatchersPlugin.matchers.find((m) => m.slug === "github-workflow-guard");
    const tLiveStart = performance.now();
    const wfPerfHits = wfPerfLive.match(perfYaml, ".github/workflows/perf.yml");
    const liveElapsedMs = performance.now() - tLiveStart;
    assert.ok(liveElapsedMs < 2000, `live workflow matcher with 20k unclosed openers must stay linear (took ${liveElapsedMs.toFixed(1)}ms)`);
    assert.deepEqual(wfPerfHits.flatMap((h) => h.lineNumbers ?? []), [8], "must flag only line 8 github.event expression");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
