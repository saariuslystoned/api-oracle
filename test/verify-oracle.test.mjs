// Whether bin/verify-oracle quick really runs its checks is proved by running
// it, not by reading it (example-org/ship#83). The real verifier and the real
// check scripts are copied byte for byte into a tree whose map or config
// drifts; the verifier must exit non-zero on that line's findings, naming the
// lane, and run nothing after it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { repositoryRoot } from "../scripts/check-feature-map.mjs";
import { tree } from "./fixtures/feature-map-tree.mjs";

const REAL = ["bin/verify-oracle", "scripts/check-feature-map.mjs", "scripts/check-config.mjs"];
const GRANTS = JSON.stringify({ grants: [{ id: "g", provider: "openai" }] });

async function runRealVerifier(changes, mode = "quick", env = {}) {
  const root = await tree({ "config/grants.json": GRANTS, ...changes });
  try {
    for (const path of REAL) {
      await mkdir(dirname(join(root, path)), { recursive: true });
      await copyFile(join(repositoryRoot, path), join(root, path));
    }
    const run = spawnSync("sh", [join(root, "bin/verify-oracle"), mode], { cwd: root, encoding: "utf8", env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
    return { status: run.status, stdout: run.stdout, stderr: run.stderr };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("bin/verify-oracle quick, executed against a map missing a lane, exits non-zero naming the lane and runs nothing after the map check", async () => {
  const drifted = await runRealVerifier({ "config/lanes.json": JSON.stringify({ alpha: { primary: "openai", fallback: null }, beta: { primary: "openai", fallback: null } }) });
  assert.notEqual(drifted.status, 0, `exit ${drifted.status}\n${drifted.stdout}${drifted.stderr}`);
  assert.match(drifted.stderr, /feature_map: lane beta in config\/lanes\.json has no row \(expected surface id oracle\.lane-beta\)/);
  assert.match(drifted.stderr, /feature_map=drift findings=1/);
  assert.doesNotMatch(drifted.stdout + drifted.stderr, /config=|npm|hooks=|verify-oracle: quick passed/, "the verifier stopped at the map check");
});

test("bin/verify-oracle quick, executed against a lane whose primary is no provider, exits non-zero at the config line naming the lane", async () => {
  const drifted = await runRealVerifier({ "config/lanes.json": JSON.stringify({ alpha: { primary: "nowhere", fallback: null } }) });
  assert.notEqual(drifted.status, 0, `exit ${drifted.status}\n${drifted.stdout}${drifted.stderr}`);
  assert.match(drifted.stdout, /feature_map=clean surfaces=2 lanes=1 verified_files=/);
  assert.match(drifted.stderr, /config: lane alpha: primary "nowhere" is not a provider config\/providers\.json knows \(openai\)/);
  assert.match(drifted.stderr, /config=drift findings=1/);
  assert.doesNotMatch(drifted.stdout + drifted.stderr, /npm|hooks=|verify-oracle: quick passed/, "the verifier stopped at the config check");
});

test("the same verifier on a clean map and config gets past both checks (and then fails on this bare tree's missing package.json, not on them)", async () => {
  const clean = await runRealVerifier({});
  assert.match(clean.stdout, /feature_map=clean surfaces=2 lanes=1 verified_files=/);
  assert.match(clean.stdout, /config=clean files=3 lanes=1 providers=openai/);
  assert.doesNotMatch(clean.stderr, /feature_map=drift|config=drift/);
  assert.notEqual(clean.status, 0);
  assert.doesNotMatch(clean.stdout, /verify-oracle: quick passed/);
});

test("the live tier refuses to run under CI before touching a key, and an unknown tier is usage error 64", async () => {
  for (const env of [{ CI: "true" }, { GITHUB_ACTIONS: "true" }]) {
    const live = await runRealVerifier({}, "live", env);
    assert.equal(live.status, 64, `${JSON.stringify(env)}: exit ${live.status}\n${live.stdout}${live.stderr}`);
    assert.match(live.stderr, /live tier is operator-only and never runs in CI/);
    assert.equal(live.stdout, "");
  }
  const unknown = await runRealVerifier({}, "nightly");
  assert.equal(unknown.status, 64);
  assert.match(unknown.stderr, /Usage: bin\/verify-oracle \[quick\|live\]/);
});
