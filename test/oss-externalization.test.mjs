import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import {
  CONFIG_SCHEMA_PATH,
  ConfigValidationError,
  ROOT,
  assertLiveConfig,
  assertValidConfig,
  dataRootEnv,
  isSyntheticConfig,
  loadConfig,
  updateOperatorGrant,
  validateConfig,
} from "../src/config.mjs";
import { auditConfig } from "../scripts/check-config.mjs";
import { anthropicOp, createPersistentWorker, geminiOp, jevOp, listModels, openaiOp, postAsApp } from "../src/run.mjs";
import { commentOnPr } from "../src/github-app.mjs";
import { githubClient, lessonsAppToken } from "../src/lessons/github.mjs";
import { issueClient, proposalClient } from "../src/proposals/github.mjs";
import { inboxRepoFor } from "../src/proposals/model.mjs";
import { watchOnce } from "../src/watch.mjs";
import { callWorkerChild } from "../src/roundtable/core.mjs";
import { resolveKey, resolveUnattendedField, serviceAccountState } from "../src/keys.mjs";
import { collectThreads, importFirebedExport, readImportedFirebedThreads } from "../src/threads/collect.mjs";
import { buildLaunchAgentPlist, buildSystemdUnit, retireLegacyDaemons, setup, uninstallDaemon } from "../src/setup.mjs";
import { autoRepoFor } from "../src/guards/approvals.mjs";
import { checkDeepsecSetup } from "../src/gardener/deepsec.mjs";
import { loadAllRepoMatchers, loadRepoMatchers, loadRepoScope } from "../src/gardener/deepsec-scoping.mjs";

test("synthetic default config and JSON schema validate cleanly", async () => {
  assert.ok(existsSync(CONFIG_SCHEMA_PATH), "config/oracle.schema.json must exist");
  const schema = JSON.parse(readFileSync(CONFIG_SCHEMA_PATH, "utf8"));
  assert.match(schema.$schema, /json-schema\.org/);
  assert.ok(schema.properties?.providers && schema.properties?.lanes && schema.properties?.grants);

  const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
  assert.equal(cfg.mode, "synthetic");
  assert.equal(isSyntheticConfig(cfg), true);
  assert.equal(validateConfig(cfg).ok, true);
  assert.doesNotThrow(() => assertValidConfig(cfg));

  const findings = await auditConfig();
  assert.equal(findings.length, 0);
});

test("ORACLE_CONFIG_DIR operator overlay merges cleanly and preserves backwards compatibility", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-overlay-")));
  try {
    writeFileSync(join(tmp, "oracle.json"), JSON.stringify({
      watch: { prRepos: ["acme/web-app"], trustedAuthors: ["alice"] },
      lessons: { ghRepo: "acme/api-oracle" },
      proposals: { inboxRepo: "acme/api-oracle" },
      comments: { appSlug: "acme-oracle" },
      keys: { vault: "Acme Ops", item: "api-oracle" },
    }));
    const cfg = loadConfig({ env: { ORACLE_CONFIG_DIR: tmp } });
    assert.equal(cfg.mode, "operator");
    assert.equal(isSyntheticConfig(cfg), false);
    assert.deepEqual(cfg.watch.prRepos, ["acme/web-app"]);
    assert.equal(cfg.lessons.ghRepo, "acme/api-oracle");
    assert.equal(cfg.proposals.inboxRepo, "acme/api-oracle");
    assert.equal(cfg.comments.appSlug, "acme-oracle");
    assert.equal(cfg.keys.vault, "Acme Ops");
    // Unoverridden defaults remain intact
    assert.ok(cfg.lanes["diff-audit"]);
    assert.ok(cfg.providers.openai.keyField === "OPENAI_API_KEY");
    assert.doesNotThrow(() => assertLiveConfig(cfg, { kind: "paid-provider" }));
    assert.doesNotThrow(() => assertLiveConfig(cfg, { kind: "github-write", targetRepo: "acme/api-oracle" }));
    assert.doesNotThrow(() => assertLiveConfig(cfg, { kind: "remote-exec" }));
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("missing, symlinked, empty, or malformed ORACLE_CONFIG_DIR fails closed", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-bad-cfg-")));
  try {
    // Missing path
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: join(tmp, "does-not-exist") } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_DIR_MISSING",
    );
    // Relative path
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: "./relative/config" } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_DIR_INVALID",
    );
    // Empty directory (no recognized overlay file)
    const emptyDir = join(tmp, "empty");
    mkdirSync(emptyDir);
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: emptyDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_DIR_EMPTY",
    );
    // Symlinked directory
    const realDir = join(tmp, "real");
    mkdirSync(realDir);
    writeFileSync(join(realDir, "oracle.json"), JSON.stringify({ mode: "operator" }));
    const linkDir = join(tmp, "link");
    symlinkSync(realDir, linkDir);
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: linkDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_DIR_SYMLINK",
    );
    // Malformed JSON
    const badJsonDir = join(tmp, "bad-json");
    mkdirSync(badJsonDir);
    writeFileSync(join(badJsonDir, "providers.json"), "{not-valid-json");
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: badJsonDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_MALFORMED",
    );
    // Schema-invalid overlay (unknown lane in comments.lanes, invalid ghRepo)
    const schemaBadDir = join(tmp, "schema-bad");
    mkdirSync(schemaBadDir);
    writeFileSync(join(schemaBadDir, "oracle.json"), JSON.stringify({
      comments: { lanes: ["nonexistent-lane"] },
      lessons: { ghRepo: "not a repo slug" },
    }));
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: schemaBadDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_INVALID",
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("absent, malformed, or synthetic default config fails closed on paid provider calls, remote execution, and GitHub writes", async () => {
  const syntheticCfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
  const malformedCfg = { mode: "operator", providers: {}, lanes: {}, grants: [] };

  // Absent & malformed config always fail closed
  for (const bad of [null, undefined, {}, malformedCfg]) {
    assert.throws(() => assertLiveConfig(bad, { kind: "paid-provider" }), ConfigValidationError);
    assert.throws(() => assertLiveConfig(bad, { kind: "github-write", targetRepo: "acme/app" }), ConfigValidationError);
    assert.throws(() => assertLiveConfig(bad, { kind: "remote-exec" }), ConfigValidationError);
  }

  // Paid provider operations fail closed under inert synthetic default config BEFORE resolving keys or spawning workers
  let keyResolved = false;
  const failResolve = () => { keyResolved = true; return { value: "should-not-resolve", source: "test" }; };

  await assert.rejects(
    () => openaiOp("decide", { model: "gpt-6-luna" }, { cfg: syntheticCfg, resolve: failResolve }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => anthropicOp("models", {}, { cfg: syntheticCfg }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => geminiOp("models", {}, { cfg: syntheticCfg, resolve: failResolve }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => jevOp("decide", {}, { cfg: syntheticCfg, resolve: failResolve }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => listModels("openai", { cfg: syntheticCfg }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  const pw = createPersistentWorker("openai", { cfg: syntheticCfg, resolve: failResolve });
  await assert.rejects(
    () => pw.call("decisions", { model: "gpt-6-luna" }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  pw.close();
  assert.throws(
    () => callWorkerChild("openai", "OPENAI_API_KEY", "fake", { model: "gpt-6.3-astra" }, { cfg: syntheticCfg }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  assert.equal(keyResolved, false, "fail-closed config gate must run before any key resolution");

  // Remote execution fails closed under synthetic config
  assert.throws(
    () => watchOnce({ cfg: syntheticCfg, force: true }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );

  // GitHub writes fail closed under synthetic config or placeholder repos
  const enabledCommentsCfg = {
    ...syntheticCfg,
    comments: { ...syntheticCfg.comments, enabled: true, lanes: ["pr-audit"] },
  };
  await assert.rejects(
    () => postAsApp(enabledCommentsCfg, { id: "t1", lane: "pr-audit", ghRepo: "example-org/app-core", pr: 1 }, {}, "/nonexistent"),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => commentOnPr({ token: "fake", ghRepo: "example-org/app-core", number: 1, body: "hi" }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => lessonsAppToken(syntheticCfg, "example-org/api-oracle"),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  const gh = githubClient({ token: "fake", ghRepo: "example-org/api-oracle" });
  await assert.rejects(
    () => gh.createDraftPr({ head: "oracle/lessons", base: "main", title: "t", body: "b" }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  await assert.rejects(
    () => proposalClient(syntheticCfg),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
  const ic = issueClient({ token: "fake", inbox: "example-org/api-oracle" });
  await assert.rejects(
    () => ic.create({ title: "t", body: "b" }),
    (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
  );
});

function walkDir(dir) {
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkDir(full));
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

test("oss-export-allowlist.json excludes private paths and maintains clean public export hygiene", () => {
  const allowlistPath = join(ROOT, "oss-export-allowlist.json");
  assert.ok(existsSync(allowlistPath), "oss-export-allowlist.json must exist at repo root");
  const allowlist = JSON.parse(readFileSync(allowlistPath, "utf8"));
  assert.equal(allowlist.schema, "oracle.oss-export-allowlist.v1");
  assert.equal(allowlist.license, "MIT");
  assert.ok(Array.isArray(allowlist.include) && allowlist.include.length > 0);
  assert.ok(Array.isArray(allowlist.exclude) && allowlist.exclude.length > 0);

  // Confirm required private directories and workflows are explicitly excluded
  for (const priv of [
    "proof/",
    ".grilltrack/",
    "decisions/",
    "docs/proof/",
    "lessons/",
    ".github/workflows/clawsweeper-auto.yml",
    ".github/workflows/clawsweeper-comment-trigger.yml",
  ]) {
    assert.ok(allowlist.exclude.includes(priv), `exclude must list ${priv}`);
    assert.ok(!allowlist.include.includes(priv), `include must not list ${priv}`);
  }

  // Confirm zero overlap between include and exclude prefixes
  for (const inc of allowlist.include) {
    for (const exc of allowlist.exclude) {
      assert.equal(inc === exc, false, `allowlist overlap: ${inc}`);
      if (exc.endsWith("/")) assert.equal(inc.startsWith(exc), false, `include ${inc} falls under excluded ${exc}`);
    }
  }

  // Gather every file covered by allowlist.include
  const files = [];
  for (const entry of allowlist.include) {
    const full = join(ROOT, entry);
    assert.ok(existsSync(full), `allowlisted path missing: ${entry}`);
    const st = statSync(full);
    if (entry.endsWith("/")) {
      assert.ok(st.isDirectory(), `expected directory for ${entry}`);
      files.push(...walkDir(full));
    } else {
      assert.ok(st.isFile(), `expected file for ${entry}`);
      files.push(full);
    }
  }
  assert.ok(files.length > 20, "allowlist should cover full public codebase");

  // Generic public hygiene check (hardcoded local macOS user home paths);
  // private-identifier denylist scanning is owned exclusively by the private export gate.
  const localHomeRe = /\/Users\/[A-Za-z0-9._-]+/;
  const violations = [];
  for (const file of files) {
    const rel = relative(ROOT, file);
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i++) {
      if (localHomeRe.test(lines[i])) {
        violations.push(`${rel}:${i + 1} contains hardcoded local user path`);
      }
    }
  }
  assert.deepEqual(violations, [], `Local user paths found in allowlisted OSS paths:\n${violations.join("\n")}`);
});

test("full JSON schema validation rejects malformed policy and unrecognized keys properties", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-schema-full-")));
  try {
    // Malformed policy.urgentDailyCapUsd ("oops") must be rejected before operator mode activates
    const badPolicyDir = join(tmp, "bad-policy");
    mkdirSync(badPolicyDir);
    writeFileSync(join(badPolicyDir, "oracle.json"), JSON.stringify({
      policy: { urgentDailyCapUsd: "oops", urgentWindowUncapped: false },
    }));
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: badPolicyDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_INVALID" && /urgentDailyCapUsd/.test(e.message),
    );

    // Unrecognized legacy key inside keys{} must fail closed via additionalProperties: false
    const badKeysDir = join(tmp, "bad-keys");
    mkdirSync(badKeysDir);
    writeFileSync(join(badKeysDir, "oracle.json"), JSON.stringify({
      keys: { legacyHostMode: true },
    }));
    assert.throws(
      () => loadConfig({ env: { ORACLE_CONFIG_DIR: badKeysDir } }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_INVALID" && /not allowed/.test(e.message),
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("legacy isolation env var and legacy token file fail closed without workstation cache fallback", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-legacy-sa-")));
  try {
    const cfg = loadConfig({ env: { ORACLE_IGNORE_USER_CONFIG: "1" } });
    // Populate a local file cache to prove it is NEVER consulted when legacy isolation is active
    const cacheFile = join(tmp, "cache.json");
    writeFileSync(cacheFile, JSON.stringify({ OPENAI_API_KEY: "cached-workstation-secret" }), { mode: 0o600 });

    const legacyEnvVar = "ORACLE_LEGACY_HOST_MODE";
    const envWithLegacy = { PATH: process.env.PATH, HOME: tmp, [legacyEnvVar]: "1" };
    const st = serviceAccountState(cfg, { env: envWithLegacy, home: tmp });
    assert.equal(st.status, "invalid");
    assert.equal(st.serviceAccountOnly, true);
    assert.equal(st.configured, true);
    assert.equal(st.source, "legacy-env");

    let opCalled = false;
    let cacheRead = false;
    const spyCache = () => { cacheRead = true; return "cached-workstation-secret"; };
    assert.throws(
      () => resolveKey(cfg, "openai", {
        env: envWithLegacy,
        home: tmp,
        readCache: spyCache,
        spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
      }),
      /refusing workstation cache fallback/i,
    );
    const unattended = resolveUnattendedField(cfg, "ORACLE_APP_ID", {
      env: envWithLegacy,
      home: tmp,
      readCache: spyCache,
      spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
    });
    assert.equal(unattended.value, null);
    assert.equal(unattended.source, null);
    assert.match(unattended.error, /refusing workstation cache fallback/i);
    assert.equal(cacheRead, false, "workstation cache must never be read when legacy isolation is active");
    assert.equal(opCalled, false, "must fail closed before invoking op");

    // Legacy token file in ~/.config/<legacy-dir>/1password-service-account-token also fails closed
    const legacyDir = join(tmp, ".config", "legacy-ops");
    mkdirSync(legacyDir, { recursive: true });
    const legacyToken = join(legacyDir, "1password-service-account-token");
    writeFileSync(legacyToken, "ops_legacy_token_value\n", { mode: 0o400 });
    const stFile = serviceAccountState(cfg, { env: { PATH: process.env.PATH, HOME: tmp }, home: tmp });
    assert.equal(stFile.status, "invalid");
    assert.equal(stFile.serviceAccountOnly, true);
    assert.equal(stFile.configured, true);
    assert.equal(stFile.source, "legacy-token-file");
    assert.throws(
      () => resolveKey(cfg, "openai", {
        env: { PATH: process.env.PATH, HOME: tmp },
        home: tmp,
        readCache: spyCache,
        spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
      }),
      /unmigrated service-account token file/i,
    );
    const unattendedFile = resolveUnattendedField(cfg, "ORACLE_APP_ID", {
      env: { PATH: process.env.PATH, HOME: tmp },
      home: tmp,
      readCache: spyCache,
      spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
    });
    assert.equal(unattendedFile.value, null);
    assert.match(unattendedFile.error, /unmigrated service-account token file/i);
    assert.equal(cacheRead, false, "workstation cache must never be read when legacy token file exists");
    assert.equal(opCalled, false);

    // Exact previous prefixed default basename under ~/.config/api-oracle/ (and no legacy env var)
    // must ALSO stay in service-account-only mode and fail closed before any cache read or op call.
    const tmp2 = realpathSync(mkdtempSync(join(tmpdir(), "oracle-legacy-basename-")));
    try {
      const apiOracleDir = join(tmp2, ".config", "api-oracle");
      mkdirSync(apiOracleDir, { recursive: true, mode: 0o700 });
      const prevBasename = "api-oracle-legacy-host-1password-service-account-token";
      const prevTokenFile = join(apiOracleDir, prevBasename);
      writeFileSync(prevTokenFile, "ops_previous_default_basename_token\n", { mode: 0o400 });

      const stPrev = serviceAccountState(cfg, { env: { PATH: process.env.PATH, HOME: tmp2 }, home: tmp2 });
      assert.equal(stPrev.status, "invalid");
      assert.equal(stPrev.serviceAccountOnly, true);
      assert.equal(stPrev.configured, true);
      assert.equal(stPrev.source, "legacy-token-file");
      assert.equal(stPrev.path, prevTokenFile);

      assert.throws(
        () => resolveKey(cfg, "openai", {
          env: { PATH: process.env.PATH, HOME: tmp2 },
          home: tmp2,
          readCache: spyCache,
          spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
        }),
        /unmigrated service-account token file/i,
      );
      const unPrev = resolveUnattendedField(cfg, "ORACLE_APP_ID", {
        env: { PATH: process.env.PATH, HOME: tmp2 },
        home: tmp2,
        readCache: spyCache,
        spawn: () => { opCalled = true; return { status: 0, stdout: "should-not-run" }; },
      });
      assert.equal(unPrev.value, null);
      assert.match(unPrev.error, /unmigrated service-account token file/i);
      assert.equal(cacheRead, false, "workstation cache must never be consulted when previous basename exists");
      assert.equal(opCalled, false, "op must not be invoked when previous basename fails closed");
    } finally {
      rmSync(tmp2, { recursive: true, force: true });
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("stored legacy Firebed receipt schemas remain qualified and threads.firebedExportSchemas + firebedPaths are wired", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-firebed-compat-")));
  try {
    const now = new Date("2026-12-20T12:00:00Z");
    const importsDir = join(tmp, "imports");
    mkdirSync(importsDir, { recursive: true });
    const legacySchema = "acme.firebed.thread-export.v1";

    // Pre-upgrade persisted receipt with vendor-prefixed schema
    const exportFile = join(tmp, "legacy-export.json");
    writeFileSync(exportFile, JSON.stringify({
      schema: legacySchema,
      exported_at: "2026-12-20T11:00:00Z",
      threads: [{
        session_id: "sess-compat-1",
        status: "idle",
        active_turn_id: null,
        execution_host: "host-a",
        head_event_sha256: "abcdef0123456789",
        repo_root: "/srv/acme/app",
        repos: ["acme/app"],
        turns: [{ turn_id: "t1", status: "completed", ended_at: "2026-12-20T10:30:00Z", objective: "compat test" }],
      }],
    }));

    // Without allowlisting legacySchema, incoming import rejects it; with threads.firebedExportSchemas, it accepts and preserves identity
    assert.throws(() => importFirebedExport(exportFile, { importsDir, now }), /expected schema/);
    const imported = importFirebedExport(exportFile, { importsDir, now, allowedSchemas: [legacySchema] });
    assert.equal(imported.count, 1);
    assert.equal(imported.threads[0].provenance.sourceSchema, legacySchema);

    // Subsequent default read (without even specifying legacySchema) keeps already-persisted compat receipt qualified
    const persisted = readImportedFirebedThreads(importsDir, { now });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0].id, imported.threads[0].id);

    // Re-importing the same receipt from the legacy producer dedupes cleanly without conflict
    const dup = importFirebedExport(exportFile, { importsDir, now, allowedSchemas: [legacySchema] });
    assert.equal(dup.count, 0);
    assert.equal(dup.report.duplicates, 1);
    assert.deepEqual(dup.report.reasons, {});

    // threads.firebedPaths is threaded into collectThreads()
    const fakeDb = join(tmp, "custom-firebed.sqlite");
    writeFileSync(fakeDb, "");
    const seenDbs = [];
    const collected = collectThreads({
      now,
      cfg: { threads: { firebedPaths: [fakeDb], firebedExportSchemas: [legacySchema] } },
      importsDir,
      stopsFile: null,
      taggedFile: join(tmp, "tagged.json"),
      collectedFile: join(tmp, "collected.json"),
      save: false,
      runSqlite: (dbPath) => { seenDbs.push(dbPath); return []; },
      antigravityDir: join(tmp, "none-agy"),
      claudeDir: join(tmp, "none-claude"),
      codexDir: join(tmp, "none-codex"),
    });
    assert.ok(seenDbs.includes(fakeDb), `expected collectThreads to query configured firebedPaths (${fakeDb})`);
    assert.equal(collected.threads.length, 1);
    assert.equal(collected.threads[0].id, imported.threads[0].id);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("installDaemon and uninstallDaemon retire legacy daemon services before enabling the new identity", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-daemon-migrate-")));
  try {
    // macOS launchd migration
    const launchDir = join(tmp, "Library", "LaunchAgents");
    mkdirSync(launchDir, { recursive: true });
    const legacyPlist = join(launchDir, "com.legacy.api-oracle.plist");
    const unrelatedPlist = join(launchDir, "com.other.unrelated.plist");
    writeFileSync(legacyPlist, `<plist><dict><key>Label</key><string>com.legacy.api-oracle</string><key>ProgramArguments</key><array><string>${process.execPath}</string><string>${join(ROOT, "bin", "oracle")}</string><string>daemon</string></array></dict></plist>`);
    writeFileSync(unrelatedPlist, `<plist><dict><key>Label</key><string>com.other.unrelated</string></dict></plist>`);

    const calls = [];
    const exec = (cmd, args) => { calls.push([cmd, args]); };
    const res = setup({
      daemon: true,
      home: tmp,
      osPlatform: "darwin",
      stateDir: join(tmp, "state"),
      exec,
      uid: 501,
    });
    assert.equal(existsSync(legacyPlist), false, "legacy plist must be removed");
    assert.equal(existsSync(unrelatedPlist), true, "unrelated plist must stay untouched");
    assert.equal(existsSync(join(launchDir, "dev.api-oracle.daemon.plist")), true);
    assert.equal(res.daemon.retired.length, 1);
    assert.equal(res.daemon.retired[0].label, "com.legacy.api-oracle");
    const bootoutIdx = calls.findIndex(([c, a]) => c === "launchctl" && a[0] === "bootout" && a[2] === legacyPlist);
    const bootstrapIdx = calls.findIndex(([c, a]) => c === "launchctl" && a[0] === "bootstrap");
    assert.ok(bootoutIdx >= 0 && bootoutIdx < bootstrapIdx, "legacy daemon must be booted out before bootstrapping new daemon");

    // Linux systemd migration + uninstallDaemon
    const systemdDir = join(tmp, ".config", "systemd", "user");
    mkdirSync(systemdDir, { recursive: true });
    const legacyUnit = join(systemdDir, "legacy-oracle.service");
    writeFileSync(legacyUnit, `[Service]\nExecStart=${process.execPath} ${join(ROOT, "bin", "oracle")} daemon\nWorkingDirectory=${ROOT}\n`);
    const linuxCalls = [];
    const un = uninstallDaemon({
      home: tmp,
      osPlatform: "linux",
      exec: (cmd, args) => { linuxCalls.push([cmd, args]); },
    });
    assert.equal(existsSync(legacyUnit), false, "uninstallDaemon must retire legacy systemd unit");
    assert.equal(un.retired.length, 1);
    assert.ok(linuxCalls.some(([c, a]) => c === "systemctl" && a.includes("legacy-oracle.service")));

    // Configured setup.legacyDaemonLabels retires a custom label even when its unit body differs
    const customLegacyPlist = join(launchDir, "com.custom.old-daemon.plist");
    writeFileSync(customLegacyPlist, `<plist><dict><key>Label</key><string>com.custom.old-daemon</string></dict></plist>`);
    const customRes = setup({
      daemon: true,
      home: tmp,
      osPlatform: "darwin",
      stateDir: join(tmp, "state"),
      exec: () => {},
      uid: 501,
      legacyLabels: ["com.custom.old-daemon"],
    });
    assert.equal(existsSync(customLegacyPlist), false, "explicit setup.legacyDaemonLabels entry must be retired");
    assert.equal(customRes.daemon.retired.length, 1);
    assert.equal(customRes.daemon.retired[0].label, "com.custom.old-daemon");

    // CLI forwards setup.legacyDaemonLabels from operator config during uninstall-daemon
    // and rejects removed legacy setup flags fail-closed before writing any daemon/hook files
    const cliHome = join(tmp, "cli-home");
    const cliState = join(tmp, "cli-state");
    const cliRuns = join(tmp, "cli-runs");
    const cliCfg = join(tmp, "cli-cfg");
    const fakeBin = join(tmp, "fake-bin");
    mkdirSync(cliHome, { recursive: true });
    mkdirSync(cliState, { recursive: true });
    mkdirSync(cliRuns, { recursive: true });
    mkdirSync(cliCfg, { recursive: true });
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "launchctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(fakeBin, "systemctl"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    writeFileSync(join(cliCfg, "oracle.json"), JSON.stringify({
      setup: { legacyDaemonLabels: ["com.legacy.api-oracle"] },
    }));

    const removedFlag = "--legacy-host";
    const rejectedSetup = spawnSync(process.execPath, [join(ROOT, "bin", "oracle"), "setup", removedFlag], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        HOME: cliHome,
        ORACLE_STATE_DIR: cliState,
        ORACLE_RUNS_DIR: cliRuns,
        ORACLE_CONFIG_DIR: cliCfg,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.notEqual(rejectedSetup.status, 0, "removed legacy setup flag must fail closed");
    assert.match(rejectedSetup.stderr, /--service-account-only/);
    assert.doesNotMatch(rejectedSetup.stderr, /--_/);
    assert.equal(existsSync(join(cliHome, "Library", "LaunchAgents", "dev.api-oracle.daemon.plist")), false, "must not install a non-isolated plist on rejected flag");
    assert.equal(existsSync(join(cliHome, ".config", "systemd", "user", "dev.api-oracle.daemon.service")), false, "must not install a non-isolated systemd unit on rejected flag");

    // Verify CLI setup --service-account-only succeeds and retires setup.legacyDaemonLabels from operator config
    const cliLegacyDir = process.platform === "darwin"
      ? join(cliHome, "Library", "LaunchAgents")
      : join(cliHome, ".config", "systemd", "user");
    const cliLegacyExt = process.platform === "darwin" ? "plist" : "service";
    mkdirSync(cliLegacyDir, { recursive: true });
    const cliLegacyFile = join(cliLegacyDir, `com.legacy.api-oracle.${cliLegacyExt}`);
    writeFileSync(cliLegacyFile, "custom-legacy-unit");
    const cliInstall = spawnSync(process.execPath, [join(ROOT, "bin", "oracle"), "setup", "--service-account-only"], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        HOME: cliHome,
        ORACLE_STATE_DIR: cliState,
        ORACLE_RUNS_DIR: cliRuns,
        ORACLE_CONFIG_DIR: cliCfg,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(cliInstall.status, 0, cliInstall.stderr);
    assert.equal(existsSync(cliLegacyFile), false, "CLI setup must retire setup.legacyDaemonLabels from operator config");
    assert.equal(JSON.parse(cliInstall.stdout).daemon?.retired?.[0]?.label, "com.legacy.api-oracle");

    // Verify CLI uninstall-daemon also reads setup.legacyDaemonLabels from ORACLE_CONFIG_DIR and retires it
    writeFileSync(cliLegacyFile, "custom-legacy-unit");
    const cliUninstall = spawnSync(process.execPath, [join(ROOT, "bin", "oracle"), "uninstall-daemon"], {
      env: {
        PATH: `${fakeBin}:${process.env.PATH}`,
        HOME: cliHome,
        ORACLE_STATE_DIR: cliState,
        ORACLE_RUNS_DIR: cliRuns,
        ORACLE_CONFIG_DIR: cliCfg,
      },
      encoding: "utf8",
      timeout: 10000,
    });
    assert.equal(cliUninstall.status, 0, cliUninstall.stderr);
    assert.equal(existsSync(cliLegacyFile), false, "CLI uninstall-daemon must retire setup.legacyDaemonLabels from operator config");
    const cliUninstallJson = JSON.parse(cliUninstall.stdout);
    assert.equal(cliUninstallJson.retired?.[0]?.label, "com.legacy.api-oracle");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("updateOperatorGrant routes updates to active operator overlay and refuses tracked synthetic config", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-grant-set-")));
  try {
    const trackedBefore = readFileSync(join(ROOT, "config", "grants.json"), "utf8");
    // Without an operator overlay, updateOperatorGrant fails closed
    assert.throws(
      () => updateOperatorGrant("openai-a", { amountUsd: 123 }, { env: { ORACLE_IGNORE_USER_CONFIG: "1" }, home: tmp }),
      (e) => e instanceof ConfigValidationError && e.code === "CONFIG_SYNTHETIC_BLOCKED",
    );
    assert.equal(readFileSync(join(ROOT, "config", "grants.json"), "utf8"), trackedBefore);

    // With an oracle.json overlay, updateOperatorGrant writes to the active overlay and subsequent loadConfig sees it
    const overlayDir = join(tmp, "cfg");
    mkdirSync(overlayDir);
    writeFileSync(join(overlayDir, "oracle.json"), JSON.stringify({
      grants: [{ id: "openai-a", provider: "openai", amountUsd: 500, expires: null }],
    }));
    const updated = updateOperatorGrant("openai-a", { amountUsd: 321 }, { env: { ORACLE_CONFIG_DIR: overlayDir }, home: tmp });
    assert.equal(updated.grant.amountUsd, 321);
    assert.equal(updated.path, join(overlayDir, "oracle.json"));
    const reloaded = loadConfig({ env: { ORACLE_CONFIG_DIR: overlayDir }, home: tmp });
    assert.equal(reloaded.grants.find((g) => g.id === "openai-a").amountUsd, 321);
    assert.equal(readFileSync(join(ROOT, "config", "grants.json"), "utf8"), trackedBefore, "tracked synthetic grants.json must never be mutated");
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("XDG_CONFIG_HOME propagation, inboxRepo fallback, deepsec.defaultOrg forwarding, archivedExcludedRepos, and package.json publish guard", () => {
  const tmp = realpathSync(mkdtempSync(join(tmpdir(), "oracle-p2-wiring-")));
  try {
    // 1. XDG_CONFIG_HOME propagation to daemon env / plist / systemd unit
    const xdgRoot = join(tmp, "xdg");
    const xdgOracle = join(xdgRoot, "api-oracle");
    mkdirSync(xdgOracle, { recursive: true });
    writeFileSync(join(xdgOracle, "oracle.json"), JSON.stringify({ lessons: { ghRepo: "acme/api-oracle" } }));
    const env = { XDG_CONFIG_HOME: xdgRoot };
    const propagated = dataRootEnv(env, tmp);
    assert.equal(propagated.XDG_CONFIG_HOME, xdgRoot);
    assert.equal(propagated.ORACLE_CONFIG_DIR, xdgOracle);
    const plist = buildLaunchAgentPlist({ logOut: join(tmp, "daemon.log"), home: tmp, env });
    assert.match(plist, /<key>XDG_CONFIG_HOME<\/key>/);
    assert.match(plist, /<key>ORACLE_CONFIG_DIR<\/key>/);
    const unit = buildSystemdUnit({ home: tmp, env });
    assert.match(unit, /Environment="XDG_CONFIG_HOME=/);
    assert.match(unit, /Environment="ORACLE_CONFIG_DIR=/);

    // 2. proposals.inboxRepo falls back to operator lessons.ghRepo instead of synthetic example-org placeholder
    const cfg = loadConfig({ env, home: tmp });
    assert.equal(inboxRepoFor(cfg), "acme/api-oracle");

    // 3. deepsec.defaultOrg forwards to template lookup across loadRepoScope / loadRepoMatchers / loadAllRepoMatchers / checkDeepsecSetup
    const templatesDir = join(ROOT, "templates", "deepsec");
    const scope = loadRepoScope("acme/commerce", { templatesDir, defaultOrg: "acme" });
    assert.ok(scope.priority.length > 0 || scope.ignore.length > 0, "acme/commerce must resolve bundled info/commerce/scope.json");
    const matchers = loadRepoMatchers("acme/accounts", { templatesDir, defaultOrg: "acme" });
    assert.ok(matchers.length > 0, "acme/accounts must resolve bundled info/accounts/matchers.json");
    const allMatchers = loadAllRepoMatchers([{ id: "acme--accounts", repo: "acme/accounts", owner: "acme", name: "accounts" }], { templatesDir, defaultOrg: "acme" });
    assert.ok(allMatchers.length > 0);
    const deepsecCfg = { ...cfg, deepsec: { ...cfg.deepsec, defaultOrg: "acme", repos: ["acme/commerce", "acme/accounts"] } };
    const check = checkDeepsecSetup({ cfg: deepsecCfg, templatesDir });
    assert.equal(check.ok, true, `checkDeepsecSetup with defaultOrg=acme failed: ${check.errors.join("; ")}`);

    // 4. archivedExcludedRepos threaded through autoRepoFor
    const cfgArchived = { ...cfg, archivedExcludedRepos: ["acme/retired"] };
    assert.equal(autoRepoFor({ repos: ["acme/retired"] }, cfgArchived).repo, null);
    assert.match(autoRepoFor({ repos: ["acme/retired"] }, cfgArchived).reason, /archived and excluded/);
    assert.equal(autoRepoFor({ repos: ["acme/active"] }, cfgArchived).repo, "acme/active");

    // 5. package.json keeps private: true and explicit public-only files allowlist
    const pkg = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8"));
    assert.equal(pkg.private, true, "private factory checkout must keep package.json private: true");
    assert.ok(Array.isArray(pkg.files) && pkg.files.length > 0, "package.json must define explicit public files allowlist");
    for (const forbidden of ["proof/", ".grilltrack/", "decisions/", "docs/", "docs/proof/", "docs/design/", "lessons/", ".github/"]) {
      assert.equal(pkg.files.includes(forbidden), false, `package.json files must not include ${forbidden}`);
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});
