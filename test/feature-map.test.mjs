// The feature map check bin/verify-oracle quick runs first: this repository's
// map is clean, and a map that drifts from its tree or from config/lanes.json,
// in either direction, is reported by name. Whether the verifier really runs
// the check is proved by executing it in test/verify-oracle.test.mjs.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { auditFeatureMap, laneNames, parseFeatureMap, repositoryRoot, TREE_PATH } from "../scripts/check-feature-map.mjs";

import { ALPHA_ROW, CONTRACT_ROW, HEADER, tree } from "./fixtures/feature-map-tree.mjs";

async function audit(changes = {}) {
  const root = await tree(changes);
  try {
    return [...(await auditFeatureMap(root))];
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const has = (findings, text) => assert.ok(findings.some((finding) => finding.includes(text)), `expected a finding with "${text}" in:\n${findings.join("\n")}`);

test("this repository's feature map names only what the tree has, covers every verified file, and has a row per lane", async () => {
  const findings = await auditFeatureMap(repositoryRoot);
  assert.deepEqual([...findings], []);
  assert.ok(findings.surfaces >= 12 && findings.lanes >= 12 && findings.verified >= 1, JSON.stringify(findings));
});

test("a map that matches its tree and its lanes is clean", async () => {
  assert.deepEqual(await audit(), []);
});

test("a lane in config/lanes.json without a row, and a lane row for a lane the config lost, are both named", async () => {
  has(await audit({ "config/lanes.json": JSON.stringify({ alpha: {}, beta: {} }) }), "lane beta in config/lanes.json has no row (expected surface id oracle.lane-beta)");
  has(await audit({ "config/lanes.json": JSON.stringify({ gamma: {} }) }), "oracle.lane-alpha: no lane named gamma in config/lanes.json".replace("gamma", "alpha"));
  has(await audit({ "config/lanes.json": "{not json" }), "config/lanes.json does not parse as a JSON object");
  has(await audit({ "config/lanes.json": "{}" }), "config/lanes.json names no lane");
});

test("a path the tree lost and a verified file no row owns are both reported", async () => {
  const findings = await audit({ "src/alpha.mjs": null, "src/beta.mjs": "export default 2;\n" });
  has(findings, "oracle.lane-alpha: Owned paths names a path the tree does not have: src/alpha.mjs");
  has(findings, "oracle.lane-alpha: Entry points names a path the tree does not have: src/alpha.mjs");
  has(findings, "no row owns src/beta.mjs");
});

test("ownership is coverage: a file in two rows is fine, a file in none is not", async () => {
  const twin = ALPHA_ROW.replace("oracle.lane-alpha", "oracle.cmd-alpha").replace("`config/lanes.json`; `src/alpha.mjs`", "`src/`");
  assert.deepEqual(await audit({ "FEATURE_MAP.md": HEADER + ALPHA_ROW + twin + CONTRACT_ROW }), []);
  has(await audit({ "test/alpha.test.mjs": "// stand-in\n" }), "no row owns test/alpha.test.mjs");
});

test("a verifier tier bin/verify-oracle does not declare, or a verifier that is not one command, is reported", async () => {
  has(await audit({ "FEATURE_MAP.md": HEADER + ALPHA_ROW.replace("`bin/verify-oracle quick` |\n", "`bin/verify-oracle nightly` |\n") + CONTRACT_ROW }), 'tier "nightly" is not one bin/verify-oracle accepts (quick, live)');
  has(await audit({ "FEATURE_MAP.md": HEADER + ALPHA_ROW.replace("`bin/verify-oracle quick` |\n", "`npm test` |\n") + CONTRACT_ROW }), "Quick verifier must be one backticked bin/verify-oracle <tier> command");
  has(await audit({ "bin/verify-oracle": "set -eu\nnpm test\n" }), "bin/verify-oracle declares no tier");
});

test("a repeated id, a malformed id, and a directory named without its slash are reported", async () => {
  const findings = await audit({ "FEATURE_MAP.md": HEADER + ALPHA_ROW + ALPHA_ROW.replace("`config/lanes.json`; `src/alpha.mjs`", "`src`") + CONTRACT_ROW });
  has(findings, "duplicate surface id oracle.lane-alpha");
  has(findings, "names a directory without its trailing slash: src");
  has(await audit({ "FEATURE_MAP.md": HEADER + ALPHA_ROW.replace("`oracle.lane-alpha`", "`Alpha Lane`") + CONTRACT_ROW }), "Surface ID must be one backticked oracle.<kind>-<name> id");
});

test("the columns stay the seven the map promises", async () => {
  has(await audit({ "FEATURE_MAP.md": (HEADER + ALPHA_ROW + CONTRACT_ROW).replace("| Quick verifier |", "| Verifier |") }), "columns must be");
  has(await audit({ "FEATURE_MAP.md": HEADER + "| `oracle.lane-alpha` | two |\n" }), "row 1 has 2 cells, not 7");
});

test("an escaped pipe stays inside its cell", () => {
  const row = ALPHA_ROW.replace("`oracle ask alpha [--now]`", "`oracle rate <id> useful\\|noise`");
  const { rows } = parseFeatureMap(HEADER + row);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]["Driver command"], "`oracle rate <id> useful\\|noise`");
});

test("the verification assets must exist", async () => {
  has(await audit({ ".github/workflows/tests.yml": null }), "missing verification asset: .github/workflows/tests.yml");
  has(await audit({ "bin/verify-oracle": null }), "missing verification asset: bin/verify-oracle");
  has(await audit({ "config/lanes.json": null }), "missing verification asset: config/lanes.json");
});

test("an empty, table-less or row-less FEATURE_MAP.md is drift, not a pass", async () => {
  has(await audit({ "FEATURE_MAP.md": "" }), "FEATURE_MAP.md has no table");
  has(await audit({ "FEATURE_MAP.md": "# Feature map\n\nProse only.\n" }), "FEATURE_MAP.md has no table");
  const rowless = await audit({ "FEATURE_MAP.md": HEADER });
  has(rowless, "FEATURE_MAP.md has no surface rows");
  has(rowless, "lane alpha in config/lanes.json has no row");
});

test("tree-path tokens are files and directories of this tree, not commands, lanes or machine-local paths", () => {
  for (const token of ["src/hooks.mjs", "src/providers/", "config/lanes.json", ".github/workflows/tests.yml", "FEATURE_MAP.md", "package.json", "scripts/"]) assert.ok(TREE_PATH.test(token), token);
  for (const token of ["oracle ask diff-audit", "diff-audit", "state/guards/ledger.json", "runs/<slug>/brief.md", "~/.claude/settings.json", "ORACLE_NO_PROMPT=1", "feature_map=clean"]) assert.ok(!TREE_PATH.test(token), token);
});

test("laneNames reads the lanes and skips note keys", () => {
  assert.deepEqual(laneNames(JSON.stringify({ _note: "x", a: {}, b: {} })), ["a", "b"]);
  assert.equal(laneNames("[]"), null);
  assert.equal(laneNames("nope"), null);
});


test("in a git repository the tree is what git tracks or would add: ignored files are not reported, an untracked new file is", async () => {
  const root = await tree({ ".gitignore": "*.log\n.DS_Store\n", "src/.DS_Store": "junk", "src/debug.log": "x\n", "src/beta.mjs": "export default 2;\n" });
  try {
    execFileSync("git", ["init", "-q"], { cwd: root, env: { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" }, stdio: "ignore" });
    const findings = [...(await auditFeatureMap(root))];
    has(findings, "no row owns src/beta.mjs");
    assert.ok(!findings.some((finding) => finding.includes(".DS_Store") || finding.includes("debug.log")), findings.join("\n"));
    // A cell naming an ignored file exists on disk but is not the tree git sees: drift here, not only on a fresh checkout.
    const ignoredNamed = ALPHA_ROW.replace("`config/lanes.json`; `src/alpha.mjs`", "`config/lanes.json`; `src/alpha.mjs`; `src/debug.log`");
    await writeFile(join(root, "FEATURE_MAP.md"), HEADER + ignoredNamed + CONTRACT_ROW);
    has([...(await auditFeatureMap(root))], "oracle.lane-alpha: Owned paths names a path git ignores or does not see: src/debug.log");
    // Without git the same tree is walked as it is, junk included.
    await writeFile(join(root, "FEATURE_MAP.md"), HEADER + ALPHA_ROW + CONTRACT_ROW);
    await rm(join(root, ".git"), { recursive: true, force: true });
    const walked = [...(await auditFeatureMap(root))];
    has(walked, "no row owns src/.DS_Store");
    has(walked, "no row owns src/debug.log");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
