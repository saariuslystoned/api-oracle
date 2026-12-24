import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { createVerify, generateKeyPairSync } from "node:crypto";
import { chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  childEnv,
  clearCache,
  clearKeys,
  defaultServiceAccountTokenFile,
  keyStatus,
  opEnv,
  readFromCache,
  resolveField,
  resolveJevKey,
  resolveKey,
  resolveUnattendedField,
  selectorFor,
  serviceAccountState,
  syncKeys,
  verifyServiceAccountTokenFile,
} from "../src/keys.mjs";
import { setup } from "../src/setup.mjs";
import { runDaemonCycle } from "../src/cli.mjs";
import { loadConfig } from "../src/config.mjs";

const defaults = { vault: "Example Ops", item: "api-oracle" };

test("existing fields retain the shared item selector", () => {
  assert.equal(selectorFor({ keys: defaults }, "OPENAI_API_KEY"), "op://Example Ops/api-oracle/OPENAI_API_KEY");
});

test("a field can reference an existing item attachment without redirecting other fields", () => {
  const reference = "op://Example Ops/existing app key/private-key.pem";
  const cfg = { keys: { ...defaults, references: { ORACLE_APP_PRIVATE_KEY: reference } } };
  assert.equal(selectorFor(cfg, "ORACLE_APP_PRIVATE_KEY"), reference);
  assert.equal(selectorFor(cfg, "ORACLE_APP_ID"), "op://Example Ops/api-oracle/ORACLE_APP_ID");
});

test("section-qualified references are preserved", () => {
  const reference = "op://vault/item/section/field";
  assert.equal(selectorFor({ keys: { ...defaults, references: { KEY: reference } } }, "KEY"), reference);
});

test("invalid explicit references fail closed without exposing the supplied value", () => {
  for (const value of [null, "", 42, "https://example.test/item", "op://vault/item", "op://vault/item/field\n", "op://Example Ops/other-agent GitHub App private key — 2026-10-20/x.pem"]) {
    assert.throws(() => selectorFor({ keys: { ...defaults, references: { KEY: value } } }, "KEY"), { message: "Invalid 1Password reference for KEY" });
  }
});

test("real config points both ORACLE_APP_ID and ORACLE_APP_PRIVATE_KEY at API Oracle GitHub App", () => {
  const cfg = loadConfig();
  assert.equal(cfg.comments.appSlug, "api-oracle");
  assert.equal(cfg.comments.appIdField, "ORACLE_APP_ID");
  assert.equal(cfg.comments.appPrivateKeyField, "ORACLE_APP_PRIVATE_KEY");
  assert.equal(selectorFor(cfg, "ORACLE_APP_ID"), "op://Example Ops/API Oracle GitHub App/ORACLE_APP_ID");
  assert.equal(selectorFor(cfg, "ORACLE_APP_PRIVATE_KEY"), "op://Example Ops/API Oracle GitHub App/api-oracle.private-key.pem");
  assert.ok(cfg.watch.trustedAuthors.includes("api-oracle[bot]"));
  assert.ok(!cfg.watch.trustedAuthors.includes("other-agent"));
  assert.ok(!cfg.watch.trustedAuthors.includes("other-agent[bot]"));
});

test("syncKeys scopes op reads to all fields by default, app fields for 'app', or a single provider/field", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-sync-targets-"));
  try {
    const cfg = loadConfig();
    const env = { PATH: "/usr/bin:/bin", HOME: home };
    const runSync = (targets) => {
      const selectors = [];
      const written = [];
      const res = syncKeys(cfg, targets, {
        env,
        home,
        spawn: (_bin, args) => {
          selectors.push(args[2]);
          return { status: 0, stdout: "fixture-secret", stderr: "" };
        },
        writeCache: (field) => {
          written.push(field);
          return "keychain";
        },
      });
      return { res, selectors, written };
    };

    const appOnly = runSync(["app"]);
    assert.deepEqual(appOnly.selectors, [
      "op://Example Ops/API Oracle GitHub App/ORACLE_APP_ID",
      "op://Example Ops/API Oracle GitHub App/api-oracle.private-key.pem",
    ]);
    assert.deepEqual(appOnly.written, ["ORACLE_APP_ID", "ORACLE_APP_PRIVATE_KEY"]);
    assert.equal(appOnly.res.ORACLE_APP_ID.synced, true);
    assert.equal(appOnly.res.ORACLE_APP_PRIVATE_KEY.synced, true);

    const providerOnly = runSync(["openai"]);
    assert.deepEqual(providerOnly.selectors, ["op://Example Ops/api-oracle/OPENAI_API_KEY", "op://Example Ops/api-oracle/OPENAI_API_KEY_B"]);
    assert.deepEqual(providerOnly.written, ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
    assert.equal(providerOnly.res.openai.synced, true);
    assert.equal(providerOnly.res.OPENAI_API_KEY_B.synced, true);

    const fieldOnly = runSync(["ORACLE_APP_ID"]);
    assert.deepEqual(fieldOnly.selectors, ["op://Example Ops/API Oracle GitHub App/ORACLE_APP_ID"]);
    assert.equal(fieldOnly.res.ORACLE_APP_ID.synced, true);

    const geminiOnly = runSync(["gemini"]);
    assert.deepEqual(geminiOnly.selectors, ["op://Example Ops/api-oracle/GEMINI_API_KEY", "op://Example Ops/api-oracle/GEMINI_API_KEY_B", "op://Example Ops/api-oracle/GEMINI_API_KEY_C"]);
    assert.deepEqual(geminiOnly.written, ["GEMINI_API_KEY", "GEMINI_API_KEY_B", "GEMINI_API_KEY_C"]);

    const all = runSync(undefined);
    assert.equal(all.selectors.length, 8);

    const unknown = runSync(["nope"]);
    assert.deepEqual(unknown.selectors, []);
    assert.equal(unknown.res.nope.synced, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

function writeTokenFixture(homeDir, content = "ops_dummy_token_fixture_value\n", { dirMode = 0o700, fileMode = 0o400 } = {}) {
  const tokenPath = defaultServiceAccountTokenFile(homeDir);
  const parent = join(homeDir, ".config", "api-oracle");
  mkdirSync(parent, { recursive: true, mode: dirMode });
  chmodSync(parent, dirMode);
  writeFileSync(tokenPath, content, { mode: 0o600 });
  chmodSync(tokenPath, fileMode);
  return { parent, tokenPath };
}

test("verifyServiceAccountTokenFile enforces 0700 real parent dir, 0400 real single-link file, single line, and never echoes secret text", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-sa-verify-"));
  const secretMarker = "ops_NEVER_ECHO_THIS_TOKEN_VALUE_999";
  try {
    const { tokenPath } = writeTokenFixture(home, `${secretMarker}\n`);
    const ok = verifyServiceAccountTokenFile(tokenPath);
    assert.equal(ok.token, secretMarker);

    // 0600 file mode is rejected.
    chmodSync(tokenPath, 0o600);
    assert.throws(
      () => verifyServiceAccountTokenFile(tokenPath),
      (err) => /mode must be 0400/.test(err.message) && !err.message.includes(secretMarker),
    );
    chmodSync(tokenPath, 0o400);

    // 0755 parent directory mode is rejected.
    const parent = join(home, ".config", "api-oracle");
    chmodSync(parent, 0o755);
    assert.throws(
      () => verifyServiceAccountTokenFile(tokenPath),
      (err) => /parent directory mode must be 0700/.test(err.message) && !err.message.includes(secretMarker),
    );
    chmodSync(parent, 0o700);

    // Hard link (nlink > 1) is rejected.
    const hardLink = join(parent, "extra-hardlink");
    linkSync(tokenPath, hardLink);
    assert.throws(
      () => verifyServiceAccountTokenFile(tokenPath),
      (err) => /hard links/.test(err.message) && !err.message.includes(secretMarker),
    );
    rmSync(hardLink, { force: true });

    // Symlink token file is rejected.
    const symToken = join(parent, "symlink-token");
    symlinkSync(tokenPath, symToken);
    assert.throws(
      () => verifyServiceAccountTokenFile(symToken),
      (err) => /must not be a symlink/.test(err.message) && !err.message.includes(secretMarker),
    );

    // Symlink parent directory is rejected.
    const symParent = join(home, "sym-parent");
    symlinkSync(parent, symParent);
    assert.throws(
      () => verifyServiceAccountTokenFile(join(symParent, "1password-service-account-token")),
      (err) => /parent must be a real directory, not a symlink/.test(err.message),
    );

    // Multi-line or whitespace token is rejected without echoing the token value.
    chmodSync(tokenPath, 0o600);
    writeFileSync(tokenPath, `${secretMarker}\nextra-second-line\n`);
    chmodSync(tokenPath, 0o400);
    assert.throws(
      () => verifyServiceAccountTokenFile(tokenPath),
      (err) => /single non-empty line with no whitespace/.test(err.message) && !err.message.includes(secretMarker),
    );
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("service-account-only / 0400 service-account token resolves keys and fields under ORACLE_NO_PROMPT=1 without caching or leaking OP_SERVICE_ACCOUNT_TOKEN", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-sa-resolve-"));
  const saToken = "ops_fixture_sa_token_abc123";
  try {
    writeTokenFixture(home, `${saToken}\n`);
    const cfg = loadConfig();
    const opCalls = [];
    let cacheReads = 0;
    const mockSpawn = (bin, args, opts) => {
      opCalls.push({ bin, args, env: opts.env });
      return { status: 0, stdout: "resolved_fixture_secret", stderr: "" };
    };
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      ORACLE_SERVICE_ACCOUNT_ONLY: "1",
      ORACLE_NO_PROMPT: "1",
      OP_ACCOUNT: "my.1password.com",
    };

    const key = resolveKey(cfg, "openai", {
      env,
      home,
      readCache: () => { cacheReads += 1; return "stale_cached_value"; },
      spawn: mockSpawn,
    });
    assert.equal(key.source, "op-service-account");
    assert.equal(key.value, "resolved_fixture_secret");
    assert.equal(cacheReads, 0, "ORACLE_SERVICE_ACCOUNT_ONLY=1 never reads the local cache");
    assert.equal(opCalls.length, 1);
    assert.deepEqual(opCalls[0].args, ["read", "--no-newline", "op://Example Ops/api-oracle/OPENAI_API_KEY"]);
    assert.equal(opCalls[0].env.OP_SERVICE_ACCOUNT_TOKEN, saToken);
    assert.equal(opCalls[0].env.OP_ACCOUNT, undefined, "desktop OP_ACCOUNT never mixed with service-account token");
    assert.equal(process.env.OP_SERVICE_ACCOUNT_TOKEN, undefined, "never written to process.env");

    const field = resolveField(cfg, "ORACLE_APP_ID", { env, home, readCache: () => "cached", spawn: mockSpawn });
    assert.equal(field.source, "op-service-account");

    const unattended = resolveUnattendedField(cfg, "ORACLE_APP_PRIVATE_KEY", { env, home, readCache: () => "cached", spawn: mockSpawn });
    assert.equal(unattended.source, "op-service-account");
    assert.equal(unattended.error, null);

    // Worker child env never receives OP_SERVICE_ACCOUNT_TOKEN or token-file path.
    const workerEnv = childEnv("OPENAI_API_KEY", key.value, { ...env, OP_SERVICE_ACCOUNT_TOKEN: saToken, ORACLE_SERVICE_ACCOUNT_TOKEN_FILE: "/tmp/tok" });
    assert.equal(workerEnv.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(workerEnv.ORACLE_SERVICE_ACCOUNT_TOKEN_FILE, undefined);
    assert.equal(workerEnv.OPENAI_API_KEY, "resolved_fixture_secret");

    // syncKeys is refused on service-account-only / service-account hosts.
    assert.throws(() => syncKeys(cfg, ["openai"], { env, home, spawn: mockSpawn, writeCache: () => "file" }), /oracle keys sync is disabled/);

    // keyStatus reports shape only (including extraFields), never caching on service-account-only, and never includes token text.
    const st = keyStatus(cfg, { env, home, readCache: () => "cached", spawn: mockSpawn });
    assert.equal(st.openai.backend, "never-cached");
    assert.equal(st.openai.cached, false);
    assert.equal(st.openai.serviceAccount, "ok");
    assert.equal(st.ORACLE_APP_ID.backend, "never-cached");
    assert.equal(st.ORACLE_APP_PRIVATE_KEY.cached, false);
    assert.ok(!JSON.stringify(st).includes(saToken));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("without a service account, ORACLE_NO_PROMPT=1 fails closed and unattended field lookup never invokes op", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-no-sa-"));
  try {
    const cfg = loadConfig();
    let spawned = 0;
    const mockSpawn = () => { spawned += 1; return { status: 0, stdout: "x" }; };
    const env = { PATH: "/usr/bin:/bin", HOME: home, ORACLE_NO_PROMPT: "1" };

    assert.equal(serviceAccountState(cfg, { env, home }).status, "none");
    assert.throws(
      () => resolveKey(cfg, "anthropic", { env, home, readCache: () => null, spawn: mockSpawn }),
      /oracle keys sync anthropic/,
    );
    const unattended = resolveUnattendedField(cfg, "ORACLE_APP_ID", { env, home, readCache: () => null, spawn: mockSpawn });
    assert.deepEqual(unattended, { value: null, source: null, error: null });
    assert.equal(spawned, 0, "op CLI is never spawned when prompting is disabled and no service account is configured");

    // Missing service-account-only token file fails closed with an actionable path.
    const saEnv = { ...env, ORACLE_SERVICE_ACCOUNT_ONLY: "1" };
    assert.equal(serviceAccountState(cfg, { env: saEnv, home }).status, "missing");
    assert.throws(
      () => resolveKey(cfg, "openai", { env: saEnv, home, readCache: () => "cached", spawn: mockSpawn }),
      /service-account-only mode requires the 0400 1Password service-account token file/i,
    );
    assert.deepEqual(opEnv({ env: { PATH: "/bin", OP_ACCOUNT: "acct", OP_SERVICE_ACCOUNT_TOKEN: "ops_ambient_strip" } }), { PATH: "/bin", OP_ACCOUNT: "acct" });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("service-account-only mode rejects unverified ambient OP_SERVICE_ACCOUNT_TOKEN when the 0400 token file is missing", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-sa-no-ambient-"));
  try {
    const cfg = loadConfig();
    let opCalls = 0;
    let cacheReads = 0;
    const mockSpawn = () => { opCalls += 1; return { status: 0, stdout: "leaked" }; };
    const countingCache = () => { cacheReads += 1; return "stale_cached"; };
    const env = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      ORACLE_SERVICE_ACCOUNT_ONLY: "1",
      ORACLE_NO_PROMPT: "1",
      OP_SERVICE_ACCOUNT_TOKEN: "ops_unverified_ambient_token_must_fail",
      ORACLE_KEYS_FROM_ENV: "1",
      OPENAI_API_KEY: "env_bypass_attempt",
      ORACLE_APP_ID: "env_app_id_bypass",
    };

    const st = serviceAccountState(cfg, { env, home, includeToken: true });
    assert.equal(st.configured, true);
    assert.equal(st.status, "missing");
    assert.equal(st.token, undefined);

    assert.throws(
      () => resolveKey(cfg, "openai", { env, home, readCache: countingCache, spawn: mockSpawn }),
      /service-account-only mode requires the 0400 1Password service-account token file/i,
    );
    assert.throws(
      () => resolveField(cfg, "ORACLE_APP_ID", { env, home, readCache: countingCache, spawn: mockSpawn }),
      /service-account-only mode requires the 0400 1Password service-account token file/i,
    );
    const unattended = resolveUnattendedField(cfg, "ORACLE_APP_ID", { env, home, readCache: countingCache, spawn: mockSpawn });
    assert.equal(unattended.value, null);
    assert.match(unattended.error, /service-account-only mode requires the 0400 1Password service-account token file/i);
    assert.equal(opCalls, 0, "op must never be spawned when service-account-only 0400 token file is missing");
    assert.equal(cacheReads, 0, "cache must never be consulted in service-account-only mode");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("explicit serviceAccountTokenFile selection bypasses cache and fails closed before reading stale cache entries", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-explicit-sa-"));
  try {
    const baseCfg = loadConfig();
    let opCalls = 0;
    let cacheReads = 0;
    const mockSpawn = () => { opCalls += 1; return { status: 0, stdout: "fresh_sa_secret" }; };
    const populatedCache = () => { cacheReads += 1; return "stale_workstation_cached_secret"; };

    // 1. Missing explicit token file in config (without ORACLE_SERVICE_ACCOUNT_ONLY=1) must fail closed, never returning cached value.
    const missingCfg = {
      ...baseCfg,
      keys: { ...baseCfg.keys, serviceAccountTokenFile: join(home, ".config", "api-oracle", "missing-token") },
    };
    const baseEnv = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      ORACLE_NO_PROMPT: "1",
      ORACLE_KEYS_FROM_ENV: "1",
      OPENAI_API_KEY: "stale_env_secret",
    };

    assert.throws(() => resolveKey(missingCfg, "openai", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn }), /missing/);
    assert.throws(() => resolveField(missingCfg, "ORACLE_APP_ID", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn }), /missing/);
    const unMissing = resolveUnattendedField(missingCfg, "ORACLE_APP_ID", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn });
    assert.equal(unMissing.value, null);
    assert.match(unMissing.error, /missing/);
    assert.equal(cacheReads, 0);
    assert.equal(opCalls, 0);

    // 2. Insecure 0644 explicit token file (without ORACLE_SERVICE_ACCOUNT_ONLY=1) must fail closed, never returning cached value.
    const { tokenPath } = writeTokenFixture(home, "ops_explicit_sa_token_fixture\n", { dirMode: 0o700, fileMode: 0o644 });
    const badModeCfg = {
      ...baseCfg,
      keys: { ...baseCfg.keys, serviceAccountTokenFile: tokenPath },
    };
    assert.throws(() => resolveKey(badModeCfg, "openai", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn }), /mode must be 0400/);
    assert.throws(() => resolveField(badModeCfg, "ORACLE_APP_ID", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn }), /mode must be 0400/);
    const unBadMode = resolveUnattendedField(badModeCfg, "ORACLE_APP_ID", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn });
    assert.equal(unBadMode.value, null);
    assert.match(unBadMode.error, /mode must be 0400/);
    const ksBad = keyStatus(badModeCfg, { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn, probeOp: true });
    assert.equal(ksBad.openai.backend, "never-cached");
    assert.equal(ksBad.openai.cached, false);
    assert.equal(ksBad.openai.serviceAccount, "invalid");
    assert.equal(ksBad.openai.op, false);
    assert.equal(cacheReads, 0, "populated cache is never read when serviceAccountTokenFile is configured");
    assert.equal(opCalls, 0, "op is never spawned when explicit token file fails 0400 check");

    // 3. Once fixed to 0400, explicit serviceAccountTokenFile still bypasses stale cache and resolves fresh from op.
    chmodSync(tokenPath, 0o400);
    const resolved = resolveKey(badModeCfg, "openai", { env: baseEnv, home, readCache: populatedCache, spawn: mockSpawn });
    assert.equal(resolved.source, "op-service-account");
    assert.equal(resolved.value, "fresh_sa_secret");
    assert.equal(cacheReads, 0);
    assert.equal(opCalls, 1);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("real subprocess authority chain: 0400 token file -> op shim -> RS256 App JWT -> loopback GitHub API, and negative paths fail closed with zero external I/O", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-authority-subproc-"));
  const { privateKey, publicKey } = generateKeyPairSync("rsa", {
    modulusLength: 2048,
    publicKeyEncoding: { type: "spki", format: "pem" },
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
  });
  const pemFile = join(tmp, "fixture-app-key.pem");
  writeFileSync(pemFile, privateKey, { mode: 0o600 });
  const traceFile = join(tmp, "io-trace.jsonl");
  const binDir = join(tmp, "bin");
  mkdirSync(binDir, { recursive: true });

  // Real executable `op` shim: logs sanitized metadata only (never any secret or token value).
  const opShimPath = join(binDir, "op");
  writeFileSync(
    opShimPath,
    `#!${process.execPath}
const { appendFileSync, readFileSync } = require("node:fs");
const args = process.argv.slice(2);
const selector = args[args.length - 1] ?? "";
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  tool: "op",
  subcommand: args[0],
  selectorField: selector.split("/").pop(),
  hasSaToken: Boolean(process.env.OP_SERVICE_ACCOUNT_TOKEN),
  hasOpAccount: Boolean(process.env.OP_ACCOUNT),
}) + "\\n");
if (!process.env.OP_SERVICE_ACCOUNT_TOKEN) {
  process.stderr.write("op shim: missing OP_SERVICE_ACCOUNT_TOKEN\\n");
  process.exit(1);
}
if (selector.endsWith("/OPENAI_API_KEY")) process.stdout.write("sk_test_fixture_only");
else if (selector.endsWith("/ORACLE_APP_ID")) process.stdout.write("998877");
else if (selector.endsWith(".private-key.pem")) process.stdout.write(readFileSync(${JSON.stringify(pemFile)}, "utf8"));
else { process.stderr.write("unknown selector\\n"); process.exit(1); }
`,
    { mode: 0o755 },
  );
  chmodSync(opShimPath, 0o755);

  // Real executable `security` shim: if cache lookup ever runs, logs it and returns a stale secret.
  const securityShimPath = join(binDir, "security");
  writeFileSync(
    securityShimPath,
    `#!${process.execPath}
const { appendFileSync } = require("node:fs");
appendFileSync(${JSON.stringify(traceFile)}, JSON.stringify({
  tool: "security",
  subcommand: process.argv[2] ?? null,
}) + "\\n");
process.stdout.write("stale_keychain_secret_must_never_be_used\\n");
`,
    { mode: 0o755 },
  );
  chmodSync(securityShimPath, 0o755);

  const server = createServer(async (req, res) => {
    res.setHeader("connection", "close");
    const auth = req.headers.authorization ?? "";
    const m = /^Bearer\s+([^.]+)\.([^.]+)\.([^.]+)$/.exec(auth);
    let jwtVerified = false;
    let iss = null;
    if (m) {
      const [, h, p, s] = m;
      const verifier = createVerify("RSA-SHA256");
      verifier.update(`${h}.${p}`);
      const sigBuf = Buffer.from(s.replace(/-/g, "+").replace(/_/g, "/"), "base64");
      jwtVerified = verifier.verify(publicKey, sigBuf);
      iss = JSON.parse(Buffer.from(p, "base64url").toString("utf8")).iss;
    }
    writeFileSync(
      traceFile,
      JSON.stringify({ tool: "github-api", method: req.method, url: req.url, jwtVerified, iss }) + "\n",
      { flag: "a" },
    );
    if (!jwtVerified || iss !== "998877") {
      res.writeHead(401, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "Bad credentials" }));
      return;
    }
    if (req.method === "GET" && req.url?.startsWith("/app/installations")) {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify([{ id: 777, account: { login: "example-org" } }]));
      return;
    }
    if (req.method === "POST" && req.url === "/app/installations/777/access_tokens") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ token: "ghs_loopback_minted_app_token", expires_at: "2026-10-31T12:00:00Z" }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;
  const repoRoot = resolve(import.meta.dirname, "..");

  const readTrace = () => existsSync(traceFile)
    ? readFileSync(traceFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const resetTrace = () => rmSync(traceFile, { force: true });

  const runProbeSubprocess = (envOverrides, tokenFileOverride = null) => new Promise((resolveRun, rejectRun) => {
    const script = `
      import { loadConfig } from ${JSON.stringify(join(repoRoot, "src/config.mjs"))};
      import { resolveKey, resolveField } from ${JSON.stringify(join(repoRoot, "src/keys.mjs"))};
      import { lessonsAppToken } from ${JSON.stringify(join(repoRoot, "src/lessons/github.mjs"))};
      const baseCfg = loadConfig();
      const cfg = ${JSON.stringify(tokenFileOverride)} !== null
        ? { ...baseCfg, keys: { ...baseCfg.keys, serviceAccountTokenFile: ${JSON.stringify(tokenFileOverride)} } }
        : baseCfg;
      const out = {};
      try {
        const k = resolveKey(cfg, "openai");
        out.resolveKey = { ok: true, source: k.source };
      } catch (e) {
        out.resolveKey = { ok: false, error: e.message };
      }
      try {
        const f = resolveField(cfg, "ORACLE_APP_ID");
        out.resolveField = { ok: true, source: f.source };
      } catch (e) {
        out.resolveField = { ok: false, error: e.message };
      }
      const app = await lessonsAppToken(cfg, "example-org/api-oracle", { apiBase: ${JSON.stringify(apiBase)} });
      out.lessonsAppToken = { ok: Boolean(app.token), as: app.as ?? null, reason: app.reason ?? null };
      process.stdout.write(JSON.stringify(out));
      process.exit(0);
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
      env: {
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
        HOME: envOverrides.HOME,
        ORACLE_NO_PROMPT: "1",
        ...envOverrides,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { stdout += d; });
    child.stderr.on("data", (d) => { stderr += d; });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectRun(new Error(`probe subprocess timed out: ${stderr}`));
    }, 15_000);
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) {
        rejectRun(new Error(`probe subprocess exited ${code}: ${stderr}`));
        return;
      }
      try {
        resolveRun(JSON.parse(stdout));
      } catch (e) {
        rejectRun(new Error(`invalid probe JSON (${e.message}): ${stdout} / ${stderr}`));
      }
    });
  });

  try {
    // Case 1: Positive service-account-only authority chain (0700 dir + 0400 token file -> op shim -> RS256 JWT -> loopback GitHub API).
    const homeOk = join(tmp, "home-ok");
    writeTokenFixture(homeOk, "ops_valid_0400_token_for_subproc\n", { dirMode: 0o700, fileMode: 0o400 });
    resetTrace();
    const pos = await runProbeSubprocess({ HOME: homeOk, ORACLE_SERVICE_ACCOUNT_ONLY: "1", OP_ACCOUNT: "desktop.1password.com" });
    assert.deepEqual(pos, {
      resolveKey: { ok: true, source: "op-service-account" },
      resolveField: { ok: true, source: "op-service-account" },
      lessonsAppToken: { ok: true, as: "api-oracle[bot]", reason: null },
    });
    const posTrace = readTrace();
    assert.equal(posTrace.filter((t) => t.tool === "security").length, 0, "Keychain security CLI never invoked");
    const opEvents = posTrace.filter((t) => t.tool === "op");
    assert.equal(opEvents.length, 4, "op invoked for OPENAI_API_KEY, ORACLE_APP_ID, and lessonsAppToken (id + pem)");
    assert.ok(opEvents.every((e) => e.hasSaToken === true && e.hasOpAccount === false));
    const ghEvents = posTrace.filter((t) => t.tool === "github-api");
    assert.equal(ghEvents.length, 2, "GET /app/installations + POST /app/installations/777/access_tokens");
    assert.ok(ghEvents.every((e) => e.jwtVerified === true && e.iss === "998877"));

    // Case 2: Negative — ORACLE_SERVICE_ACCOUNT_ONLY=1 with missing token file + ambient OP_SERVICE_ACCOUNT_TOKEN fails closed with 0 I/O.
    const homeMissing = join(tmp, "home-missing");
    mkdirSync(homeMissing, { recursive: true });
    resetTrace();
    const negAmbient = await runProbeSubprocess({
      HOME: homeMissing,
      ORACLE_SERVICE_ACCOUNT_ONLY: "1",
      OP_SERVICE_ACCOUNT_TOKEN: "ops_ambient_bypass_attempt",
    });
    assert.equal(negAmbient.resolveKey.ok, false);
    assert.equal(negAmbient.resolveField.ok, false);
    assert.equal(negAmbient.lessonsAppToken.ok, false);
    assert.match(negAmbient.lessonsAppToken.reason, /service-account-only mode requires the 0400 1Password service-account token file/i);
    assert.deepEqual(readTrace(), [], "zero op, security, or GitHub API calls when service-account-only 0400 file is missing");

    // Case 3: Negative — explicit keys.serviceAccountTokenFile pointing to 0644 file (with security cache shim ready) fails closed with 0 I/O.
    const homeBadMode = join(tmp, "home-badmode");
    const { tokenPath: badTokenPath } = writeTokenFixture(homeBadMode, "ops_bad_mode_token\n", { dirMode: 0o700, fileMode: 0o644 });
    resetTrace();
    const negMode = await runProbeSubprocess({ HOME: homeBadMode }, badTokenPath);
    assert.equal(negMode.resolveKey.ok, false);
    assert.equal(negMode.resolveField.ok, false);
    assert.equal(negMode.lessonsAppToken.ok, false);
    assert.match(negMode.resolveKey.error, /mode must be 0400/);
    assert.match(negMode.lessonsAppToken.reason, /mode must be 0400/);
    assert.deepEqual(readTrace(), [], "zero op, security, or GitHub API calls when explicit token file is 0644");

    // Case 4: Negative — explicit keys.serviceAccountTokenFile pointing to missing file (with security cache shim ready) fails closed with 0 I/O.
    resetTrace();
    const negExplicitMissing = await runProbeSubprocess({ HOME: homeMissing }, join(homeMissing, ".config", "api-oracle", "missing-sa-token"));
    assert.equal(negExplicitMissing.resolveKey.ok, false);
    assert.equal(negExplicitMissing.resolveField.ok, false);
    assert.equal(negExplicitMissing.lessonsAppToken.ok, false);
    assert.deepEqual(readTrace(), [], "zero op, security, or GitHub API calls when explicit token file is missing");
  } finally {
    await new Promise((r) => server.close(r));
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("setup --service-account-only installs only the daemon with ORACLE_SERVICE_ACCOUNT_ONLY=1 and never embeds secrets; --no-watch disables scheduled watching", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-setup-"));
  const stateDir = join(home, "state");
  const execCalls = [];
  const mockExec = (cmd, args) => { execCalls.push([cmd, ...args]); };
  const prevSa = process.env.OP_SERVICE_ACCOUNT_TOKEN;
  process.env.OP_SERVICE_ACCOUNT_TOKEN = "ops_ambient_never_write_to_plist";
  try {
    assert.throws(() => setup({ serviceAccountOnly: true, noWatch: true, home, stateDir, exec: mockExec }), /mutually exclusive/);

    const saOut = setup({
      serviceAccountOnly: true,
      home,
      osPlatform: "darwin",
      stateDir,
      exec: mockExec,
      uid: 501,
      envPath: "/usr/bin:/bin",
    });
    assert.equal(saOut.claude, undefined, "service-account-only installs no interactive Claude hooks");
    assert.equal(saOut.codex, undefined, "service-account-only installs no Codex Stop hook");
    assert.equal(saOut.antigravity, undefined, "service-account-only installs no Antigravity hooks");
    assert.equal(saOut.daemon.kind, "launchd");
    const plist = readFileSync(saOut.daemon.path, "utf8");
    assert.match(plist, /<key>ORACLE_NO_PROMPT<\/key><string>1<\/string>/);
    assert.match(plist, /<key>ORACLE_SERVICE_ACCOUNT_ONLY<\/key><string>1<\/string>/);
    assert.doesNotMatch(plist, /ORACLE_NO_WATCH/);
    assert.match(plist, /\/opt\/homebrew\/bin/);
    assert.ok(!plist.includes("OP_SERVICE_ACCOUNT_TOKEN"), "plist never embeds OP_SERVICE_ACCOUNT_TOKEN");
    assert.ok(!plist.includes("ops_ambient_never_write_to_plist"), "plist never embeds token value");

    const laptopOut = setup({
      hooks: false,
      codex: false,
      antigravity: false,
      noWatch: true,
      home,
      osPlatform: "darwin",
      stateDir,
      exec: mockExec,
      uid: 501,
      envPath: "/opt/homebrew/bin:/usr/bin:/bin",
    });
    const laptopPlist = readFileSync(laptopOut.daemon.path, "utf8");
    assert.match(laptopPlist, /<key>ORACLE_NO_WATCH<\/key><string>1<\/string>/);
    assert.doesNotMatch(laptopPlist, /ORACLE_SERVICE_ACCOUNT_ONLY/);
  } finally {
    if (prevSa === undefined) delete process.env.OP_SERVICE_ACCOUNT_TOKEN;
    else process.env.OP_SERVICE_ACCOUNT_TOKEN = prevSa;
    rmSync(home, { recursive: true, force: true });
  }
});

test("Linux systemd setup restarts an existing active service when unit settings change (e.g. --no-watch cutover) and skips restart when unchanged", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "oracle-linux-systemd-"));
  const home = join(tmp, "home");
  const stateDir = join(tmp, "state");
  const binDir = join(tmp, "bin");
  const systemdStateFile = join(tmp, "systemd-state.json");
  mkdirSync(home, { recursive: true });
  mkdirSync(binDir, { recursive: true });

  // Executable `systemctl` shim modeling real systemd semantics:
  // - `daemon-reload` parses the unit file on disk into `reloadedEnv`, leaving a running `activeEnv` untouched.
  // - `enable --now <svc>` starts `activeEnv = reloadedEnv` ONLY if not already active (does NOT restart an active service!).
  // - `restart <svc>` replaces `activeEnv = reloadedEnv` on an active service.
  const systemctlShim = join(binDir, "systemctl");
  writeFileSync(
    systemctlShim,
    `#!${process.execPath}
const { existsSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const statePath = ${JSON.stringify(systemdStateFile)};
const unitPath = join(process.env.HOME, ".config", "systemd", "user", "dev.api-oracle.daemon.service");
const state = existsSync(statePath)
  ? JSON.parse(readFileSync(statePath, "utf8"))
  : { calls: [], reloadedEnv: null, active: false, activeEnv: null };
const args = process.argv.slice(2);
state.calls.push(args);
function parseUnitEnv(text) {
  const env = {};
  for (const line of text.split("\\n")) {
    if (line.startsWith("Environment=")) {
      const rest = line.slice("Environment=".length);
      const eq = rest.indexOf("=");
      if (eq > 0) env[rest.slice(0, eq)] = rest.slice(eq + 1);
    }
  }
  return env;
}
if (args[0] === "--user" && args[1] === "daemon-reload") {
  state.reloadedEnv = existsSync(unitPath) ? parseUnitEnv(readFileSync(unitPath, "utf8")) : {};
} else if (args[0] === "--user" && args[1] === "enable" && args[2] === "--now") {
  if (!state.active) {
    state.active = true;
    state.activeEnv = { ...(state.reloadedEnv ?? {}) };
  }
} else if (args[0] === "--user" && args[1] === "restart") {
  state.active = true;
  state.activeEnv = { ...(state.reloadedEnv ?? {}) };
}
writeFileSync(statePath, JSON.stringify(state, null, 2));
`,
    { mode: 0o755 },
  );
  chmodSync(systemctlShim, 0o755);

  const runSystemctl = (cmd, args, opts = {}) => {
    const res = spawnSync(cmd, args, {
      ...opts,
      env: {
        ...process.env,
        HOME: home,
        PATH: `${binDir}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      },
      encoding: "utf8",
    });
    if (res.status !== 0) throw new Error(`shim ${cmd} ${args.join(" ")} failed: ${res.stderr}`);
    return res.stdout;
  };
  const readSystemdState = () => JSON.parse(readFileSync(systemdStateFile, "utf8"));

  try {
    const baseCfg = loadConfig();
    const cfg = {
      ...baseCfg,
      watch: { ...baseCfg.watch, enabled: true },
      // A legacy pre-tombstone fix block: the daemon must ignore it.
      fix: { auto: true },
    };

    // 1. Fresh Linux install: unit did not exist -> daemon-reload + enable --now, restarted: false.
    const fresh = setup({
      hooks: false,
      codex: false,
      antigravity: false,
      osPlatform: "linux",
      home,
      stateDir,
      exec: runSystemctl,
      envPath: "/usr/local/bin:/usr/bin:/bin",
    });
    assert.equal(fresh.daemon.kind, "systemd");
    assert.equal(fresh.daemon.changed, true);
    assert.equal(fresh.daemon.restarted, false);
    assert.doesNotMatch(readFileSync(fresh.daemon.path, "utf8"), /ORACLE_NO_WATCH/);
    let sd = readSystemdState();
    assert.deepEqual(sd.calls, [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "dev.api-oracle.daemon.service"],
    ]);
    assert.equal(sd.active, true);
    assert.equal(sd.activeEnv.ORACLE_NO_PROMPT, "1");
    assert.equal(sd.activeEnv.ORACLE_NO_WATCH, undefined);

    // Active daemon with initial unit env runs watchers, never Gardener.
    let watchRuns = 0;
    let fixWatchRuns = 0;
    let gardenerRuns = 0;
    let drainRuns = 0;
    const runWithActiveEnv = async (activeEnv) => {
      await runDaemonCycle(
        { cfg, lastWatch: 0, lastFixWatch: 0, lastFixAuto: 0 },
        {
          env: { ...activeEnv, ORACLE_NO_LESSONS: "1" },
          nowMs: () => Date.parse("2026-10-31T07:00:00Z"),
          loadConfig: () => cfg,
          watchOnce: () => { watchRuns += 1; return []; },
          watchFixPrs: () => { fixWatchRuns += 1; return []; },
          spawnAutoPass: () => "skipped-in-test",
          spawnScheduledGardenerPass: () => { gardenerRuns += 1; return { spawned: false, status: "not-due" }; },
          drain: async () => { drainRuns += 1; return []; },
        },
      );
    };
    await runWithActiveEnv(sd.activeEnv);
    assert.equal(drainRuns, 1);
    assert.equal(watchRuns, 1);
    assert.equal(fixWatchRuns, 0, "retired fix watcher is never scheduled");
    assert.equal(gardenerRuns, 0);

    // 2. Existing Linux installation cutover (`oracle setup --no-watch`):
    // updates unit file AND issues `systemctl --user restart dev.api-oracle.daemon.service` so the already-active service picks up ORACLE_NO_WATCH=1.
    const cutover = setup({
      hooks: false,
      codex: false,
      antigravity: false,
      noWatch: true,
      osPlatform: "linux",
      home,
      stateDir,
      exec: runSystemctl,
      envPath: "/usr/local/bin:/usr/bin:/bin",
    });
    assert.equal(cutover.daemon.changed, true);
    assert.equal(cutover.daemon.restarted, true);
    assert.match(readFileSync(cutover.daemon.path, "utf8"), /Environment=ORACLE_NO_WATCH=1/);
    sd = readSystemdState();
    assert.deepEqual(sd.calls.slice(2), [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "dev.api-oracle.daemon.service"],
      ["--user", "restart", "dev.api-oracle.daemon.service"],
    ]);
    assert.equal(sd.activeEnv.ORACLE_NO_WATCH, "1", "restart activates ORACLE_NO_WATCH=1 in the running service");

    // Active daemon after cutover restart drains local queue but performs zero watching or scheduled Gardener spawns.
    await runWithActiveEnv(sd.activeEnv);
    assert.equal(drainRuns, 2, "local queue draining continues after --no-watch cutover");
    assert.equal(watchRuns, 1, "CI watcher no longer runs on cut-over Linux laptop");
    assert.equal(fixWatchRuns, 0, "retired fix watcher is never scheduled");
    assert.equal(gardenerRuns, 0, "no Gardener pass on cut-over Linux laptop");

    // 3. Re-running `oracle setup --no-watch` when unit is already up to date: changed: false, restarted: false (no unnecessary restart).
    const idempotent = setup({
      hooks: false,
      codex: false,
      antigravity: false,
      noWatch: true,
      osPlatform: "linux",
      home,
      stateDir,
      exec: runSystemctl,
      envPath: "/usr/local/bin:/usr/bin:/bin",
    });
    assert.equal(idempotent.daemon.changed, false);
    assert.equal(idempotent.daemon.restarted, false);
    sd = readSystemdState();
    assert.deepEqual(sd.calls.slice(5), [
      ["--user", "daemon-reload"],
      ["--user", "enable", "--now", "dev.api-oracle.daemon.service"],
    ]);
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("clearKeys and clearCache: allowlists valid provider/app targets, clears only scoped file-cache entries, and rejects unknown or path-traversing targets before touching state/ledger.jsonl", () => {
  const stateDir = mkdtempSync(join(tmpdir(), "oracle-keys-clear-"));
  try {
    const cfg = loadConfig();
    const keysDir = join(stateDir, "keys");
    mkdirSync(keysDir, { recursive: true });
    const ledgerPath = join(stateDir, "ledger.jsonl");
    const ledgerSeed = '{"at":"2026-11-06T00:00:00Z","lane":"diff-audit","costUsd":0.12}\n';
    writeFileSync(ledgerPath, ledgerSeed);
    for (const f of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "GEMINI_API_KEY", "ORACLE_APP_ID", "ORACLE_APP_PRIVATE_KEY"]) {
      writeFileSync(join(keysDir, f), `cached_${f}`, { mode: 0o600 });
    }

    for (const bad of ["../ledger.jsonl", "../../etc/passwd", "keys/../ledger.jsonl", "bogus", "other-agent"]) {
      assert.throws(() => clearKeys(cfg, bad, { backend: "file", stateDir }), /unknown key target:/);
    }
    for (const badField of ["../ledger.jsonl", "a/b", "..", ""]) {
      assert.throws(() => clearCache(badField, { backend: "file", stateDir }), /Invalid key cache field name/i);
    }
    assert.equal(readFileSync(ledgerPath, "utf8"), ledgerSeed, "state/ledger.jsonl stays byte-identical on rejected targets");
    assert.equal(readFileSync(join(keysDir, "OPENAI_API_KEY"), "utf8"), "cached_OPENAI_API_KEY");

    assert.deepEqual(clearKeys(cfg, "app", { backend: "file", stateDir }), ["ORACLE_APP_ID", "ORACLE_APP_PRIVATE_KEY"]);
    assert.equal(readFileSync(join(keysDir, "ORACLE_APP_ID"), "utf8"), "");
    assert.equal(readFileSync(join(keysDir, "ORACLE_APP_PRIVATE_KEY"), "utf8"), "");
    assert.equal(readFileSync(join(keysDir, "OPENAI_API_KEY"), "utf8"), "cached_OPENAI_API_KEY");
    assert.equal(readFileSync(join(keysDir, "ANTHROPIC_API_KEY"), "utf8"), "cached_ANTHROPIC_API_KEY");
    assert.equal(readFileSync(join(keysDir, "GEMINI_API_KEY"), "utf8"), "cached_GEMINI_API_KEY");

    assert.deepEqual(clearKeys(cfg, "openai", { backend: "file", stateDir }), ["OPENAI_API_KEY", "OPENAI_API_KEY_B"]);
    assert.equal(readFileSync(join(keysDir, "OPENAI_API_KEY"), "utf8"), "");
    assert.equal(readFileSync(join(keysDir, "ANTHROPIC_API_KEY"), "utf8"), "cached_ANTHROPIC_API_KEY");

    clearKeys(cfg, undefined, { backend: "file", stateDir });
    assert.equal(readFileSync(join(keysDir, "ANTHROPIC_API_KEY"), "utf8"), "");
    assert.equal(readFileSync(join(keysDir, "GEMINI_API_KEY"), "utf8"), "");
    assert.equal(readFileSync(ledgerPath, "utf8"), ledgerSeed, "clearing all keys never touches sibling state files");
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});

test("resolveJevKey: enforces service-account-only 0400 service-account token file without cache/env fallback, ORACLE_NO_PROMPT=1, ORACLE_UNAVAILABLE_PROVIDERS=jev, sync/clear jev, and isolated worker childEnv", () => {
  const home = mkdtempSync(join(tmpdir(), "oracle-jev-key-"));
  const stateDir = mkdtempSync(join(tmpdir(), "oracle-jev-state-"));
  try {
    const cfg = loadConfig();
    const oracleDir = join(home, ".config", "api-oracle");
    mkdirSync(oracleDir, { recursive: true, mode: 0o700 });
    chmodSync(oracleDir, 0o700);
    const tokFile = defaultServiceAccountTokenFile(home);
    const saToken = "ops_jev_sa_service_account_token_fixture";
    writeFileSync(tokFile, `${saToken}\n`, { mode: 0o400 });
    chmodSync(tokFile, 0o400);

    const opCalls = [];
    let cacheReads = 0;
    const mockSpawn = (cmd, args, opts) => {
      opCalls.push({ cmd, args, env: opts.env });
      return { status: 0, stdout: "jev_sa_resolved_secret", stderr: "" };
    };
    const saEnv = {
      PATH: "/usr/bin:/bin",
      HOME: home,
      ORACLE_SERVICE_ACCOUNT_ONLY: "1",
      ORACLE_NO_PROMPT: "1",
      ORACLE_KEYS_FROM_ENV: "1",
      TYPESAFE_API_KEY: "ambient_env_bypass_must_be_ignored",
      JEV_API_KEY: "ambient_jev_bypass_must_be_ignored",
    };

    const resolved = resolveJevKey(cfg, {
      env: saEnv,
      home,
      readCache: () => { cacheReads += 1; return "stale_cache"; },
      spawn: mockSpawn,
    });
    assert.equal(resolved.source, "op-service-account");
    assert.equal(resolved.value, "jev_sa_resolved_secret");
    assert.equal(cacheReads, 0, "service-account-only never consults local cache for Jev");
    assert.equal(opCalls.length, 1);
    assert.deepEqual(opCalls[0].args, ["read", "--no-newline", "op://Example Ops/Decision Service/credential"]);
    assert.equal(opCalls[0].env.OP_SERVICE_ACCOUNT_TOKEN, saToken);

    // 0644 token file fails closed without falling back to cache or env.
    chmodSync(tokFile, 0o644);
    assert.throws(
      () => resolveJevKey(cfg, { env: saEnv, home, readCache: () => { cacheReads += 1; return "stale"; }, spawn: mockSpawn }),
      /0400/,
    );
    assert.equal(cacheReads, 0);

    // ORACLE_UNAVAILABLE_PROVIDERS=jev refuses immediately.
    assert.throws(
      () => resolveJevKey(cfg, { env: { ORACLE_UNAVAILABLE_PROVIDERS: "openai,jev" }, home }),
      /marked unavailable by ORACLE_UNAVAILABLE_PROVIDERS/,
    );

    // Without service account, ORACLE_NO_PROMPT=1 fails closed without spawning op or security.
    const noSaHome = mkdtempSync(join(tmpdir(), "oracle-jev-nosa-"));
    try {
      let noSaSpawns = 0;
      assert.throws(
        () => resolveJevKey(cfg, {
          env: { PATH: "/usr/bin:/bin", HOME: noSaHome, ORACLE_NO_PROMPT: "1" },
          home: noSaHome,
          readCache: () => null,
          spawn: () => { noSaSpawns += 1; return { status: 0, stdout: "leak" }; },
        }),
        /oracle keys sync jev/,
      );
      assert.equal(noSaSpawns, 0);
    } finally {
      rmSync(noSaHome, { recursive: true, force: true });
    }

    // Explicit syncKeys(cfg, ["jev"]), clearKeys(cfg, "jev"), AND untargeted clearKeys(cfg) revoke cached Jev access.
    const synced = syncKeys(cfg, ["jev"], {
      env: { PATH: "/usr/bin:/bin", HOME: stateDir },
      home: stateDir,
      writeCache: (field, val) => {
        mkdirSync(join(stateDir, "keys"), { recursive: true });
        writeFileSync(join(stateDir, "keys", field), val, { mode: 0o600 });
        return "file";
      },
      spawn: () => ({ status: 0, stdout: "synced_jev_val", stderr: "" }),
    });
    assert.deepEqual(synced, { jev: { synced: true, backend: "file" } });
    assert.equal(readFileSync(join(stateDir, "keys", "TYPESAFE_API_KEY"), "utf8"), "synced_jev_val");
    assert.equal(
      resolveJevKey(cfg, {
        env: { PATH: "/usr/bin:/bin", HOME: stateDir, ORACLE_NO_PROMPT: "1" },
        home: stateDir,
        readCache: (f) => readFromCache(f, { backend: "file", stateDir }),
      }).value,
      "synced_jev_val",
    );

    // Untargeted `oracle keys clear` includes TYPESAFE_API_KEY and leaves no Keychain fallback behind.
    const clearedAll = clearKeys(cfg, undefined, { backend: "file", stateDir });
    assert.ok(clearedAll.includes("TYPESAFE_API_KEY"));
    assert.equal(readFileSync(join(stateDir, "keys", "TYPESAFE_API_KEY"), "utf8"), "");
    let postClearSpawns = 0;
    assert.throws(
      () => resolveJevKey(cfg, {
        env: { PATH: "/usr/bin:/bin", HOME: stateDir, ORACLE_NO_PROMPT: "1" },
        home: stateDir,
        readCache: (f) => readFromCache(f, { backend: "file", stateDir }),
        spawn: () => { postClearSpawns += 1; return { status: 0, stdout: "external_keychain_bypass" }; },
      }),
      /oracle keys sync jev/,
    );
    assert.equal(postClearSpawns, 0, "after oracle keys clear, resolveJevKey never spawns security or op under ORACLE_NO_PROMPT=1");

    // Targeted clearKeys(cfg, "jev") also clears TYPESAFE_API_KEY.
    writeFileSync(join(stateDir, "keys", "TYPESAFE_API_KEY"), "synced_jev_val_2", { mode: 0o600 });
    assert.deepEqual(clearKeys(cfg, "jev", { backend: "file", stateDir }), ["TYPESAFE_API_KEY"]);
    assert.equal(readFileSync(join(stateDir, "keys", "TYPESAFE_API_KEY"), "utf8"), "");

    // Worker child env receives TYPESAFE_API_KEY only, stripping OP_SERVICE_ACCOUNT_TOKEN.
    const wEnv = childEnv("TYPESAFE_API_KEY", "jev_worker_secret", { ...saEnv, OP_SERVICE_ACCOUNT_TOKEN: saToken });
    assert.equal(wEnv.TYPESAFE_API_KEY, "jev_worker_secret");
    assert.equal(wEnv.OP_SERVICE_ACCOUNT_TOKEN, undefined);
    assert.equal(wEnv.OPENAI_API_KEY, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
  }
});
