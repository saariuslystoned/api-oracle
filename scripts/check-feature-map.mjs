// Checks FEATURE_MAP.md against the tree and config/lanes.json, so the map an
// agent navigates by cannot drift from what the repository holds. It is the
// first line of `bin/verify-oracle quick`, which .github/workflows/tests.yml
// runs on every pull request and push to main.
//
// Each of these is a finding, and one finding fails the run:
// - a verification asset is missing (the map, the verifier, this check, the
//   workflow, config/lanes.json);
// - FEATURE_MAP.md is empty, has no table, its columns are not the seven the
//   map promises, a row has the wrong cell count, or there are no rows;
// - a Surface ID is not one backticked `oracle.<kind>-<name>`, or is repeated;
// - a lane in config/lanes.json has no `oracle.lane-<lane>` row, or a lane row
//   names a lane config/lanes.json does not have;
// - a backticked tree path in any cell names something the tree does not have,
//   or a directory written without its trailing slash; in a git repository a
//   named file must be one git tracks or would add (an ignored or merely
//   local file passes nowhere else, so it is drift here too);
// - a file under a verified root (src/, test/, bin/, scripts/, config/,
//   templates/, .github/workflows/) is owned by no row; in a git repository
//   the tree is what git tracks or would add, so ignored files do not count;
// - a row's Quick verifier is not one backticked `bin/verify-oracle <tier>`
//   naming a tier the verifier declares as a case label.
//
// Ownership is coverage, not exclusivity: lanes share the router, the hooks
// share src/hooks.mjs, so a file may appear in several rows but never in none.
// The script decides only what needs no shell semantics. Whether the verifier
// really runs it is proved outside: by the `bin/verify-oracle quick` job being
// a required status check on main, and by test/verify-oracle.test.mjs executing
// the real verifier against a drifted map.
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export const COLUMNS = [
  "Surface ID",
  "Responsibility",
  "Owned paths",
  "Entry points",
  "Driver command",
  "Observable success state",
  "Quick verifier",
];
/** Every file under these roots must have at least one owning row. */
export const VERIFIED_ROOTS = ["src", "test", "bin", "scripts", "config", "templates", ".github/workflows"];
/** The verification assets a repository with this map keeps. */
export const REQUIRED_FILES = [
  "FEATURE_MAP.md",
  "bin/verify-oracle",
  "scripts/check-feature-map.mjs",
  ".github/workflows/tests.yml",
  "config/lanes.json",
];
export const VERIFIER_SCRIPT = "bin/verify-oracle";
export const LANES_FILE = "config/lanes.json";
export const LANE_ID_PREFIX = "oracle.lane-";
/** Machine-local state and installs, never owned. */
const SKIPPED = new Set([".git", "node_modules", "state", "runs"]);
const SURFACE_ID = /^oracle\.[a-z0-9]+(?:-[a-z0-9]+)*$/;
const VERIFIER_COMMAND = /^bin\/verify-oracle (\S+)$/;
/**
 * A backticked token that names a file or directory in this tree, as opposed to
 * a command, flag, lane, JSON key or machine-local path (state/, runs/, ~/…).
 */
export const TREE_PATH =
  /^(?:(?:src|test|bin|scripts|config|templates|docs|decisions|proof|\.github|\.claude)(?:\/[^\s`]*)?|[A-Za-z0-9_.-]+\.(?:md|json|mjs|yml|sh))$/;

const tokens = (cell) => Array.from(cell.matchAll(/`([^`]+)`/g), (match) => match[1]);

/** The map's one table as rows keyed by column, or why it cannot be read. */
export function parseFeatureMap(markdown) {
  const lines = markdown
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.startsWith("|"));
  if (lines.length < 2) return { error: "FEATURE_MAP.md has no table" };
  // GitHub-flavored tables split on `|`; an escaped `\|` stays inside its cell.
  const ESCAPED_PIPE = "\u0000";
  const cells = (line) =>
    line
      .replaceAll("\\|", ESCAPED_PIPE)
      .replace(/^\|/, "")
      .replace(/\|$/, "")
      .split("|")
      .map((cell) => cell.replaceAll(ESCAPED_PIPE, "\\|").trim());
  const header = cells(lines[0]);
  if (header.join(" | ") !== COLUMNS.join(" | ")) {
    return { error: `FEATURE_MAP.md columns must be: ${COLUMNS.join(" | ")} (found: ${header.join(" | ")})` };
  }
  if (!/^\|(\s*:?-+:?\s*\|)+$/.test(lines[1])) return { error: "FEATURE_MAP.md table has no separator row under its header" };
  const rows = [];
  for (const [index, line] of lines.slice(2).entries()) {
    const values = cells(line);
    if (values.length !== COLUMNS.length) {
      return { error: `FEATURE_MAP.md row ${index + 1} has ${values.length} cells, not ${COLUMNS.length}` };
    }
    rows.push(Object.fromEntries(COLUMNS.map((column, position) => [column, values[position]])));
  }
  return { rows };
}

/**
 * The files under a verified root. In a git repository that is the files git
 * tracks or would add (`ls-files --cached --others --exclude-standard`), so
 * ignored junk such as .DS_Store, editor swap files or a local *.log never
 * counts as the tree, while a new file not yet added does. A tree that is not
 * a git repository (the tests' stand-in trees) is walked as it is.
 */
async function filesUnder(root, directory, listed = gitListed(root)) {
  if (listed) {
    const files = [];
    for (const file of listed) {
      if (file.startsWith(`${directory}/`) && (await kind(root, file)) === "file") files.push(file);
    }
    return files;
  }
  return walk(root, join(root, directory));
}

function gitListed(root) {
  const env = { PATH: process.env.PATH, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
  const top = spawnSync("git", ["-C", root, "rev-parse", "--show-toplevel"], { encoding: "utf8", env });
  if (top.status !== 0) return null;
  try {
    if (realpathSync(top.stdout.trim()) !== realpathSync(root)) return null;
  } catch {
    return null;
  }
  const list = spawnSync("git", ["-C", root, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], { encoding: "utf8", env, maxBuffer: 64 * 1024 * 1024 });
  if (list.status !== 0) return null;
  return list.stdout.split("\0").filter(Boolean);
}

async function walk(root, directory) {
  let entries;
  try {
    entries = await readdir(directory, { withFileTypes: true });
  } catch {
    return [];
  }
  const files = [];
  for (const entry of entries) {
    if (SKIPPED.has(entry.name)) continue;
    const absolute = join(directory, entry.name);
    if (entry.isDirectory()) files.push(...(await walk(root, absolute)));
    else files.push(relative(root, absolute));
  }
  return files;
}

async function kind(root, path) {
  try {
    return (await stat(join(root, path))).isDirectory() ? "directory" : "file";
  } catch {
    return null;
  }
}

const read = async (root, path) => {
  try {
    return await readFile(join(root, path), "utf8");
  } catch {
    return "";
  }
};

/** A row owns a file it names, or every file under a directory it names with its trailing slash. */
const owns = (path, file) => (path.endsWith("/") ? file.startsWith(path) : file === path);

/** Lane names from config/lanes.json (top-level keys, `_`-prefixed notes aside), or null when it does not parse. */
export function laneNames(lanesJson) {
  try {
    const parsed = JSON.parse(lanesJson);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return Object.keys(parsed).filter((key) => !key.startsWith("_"));
  } catch {
    return null;
  }
}

export async function auditFeatureMap(root = repositoryRoot) {
  const findings = [];
  for (const required of REQUIRED_FILES) {
    if ((await kind(root, required)) !== "file") findings.push(`missing verification asset: ${required}`);
  }
  if ((await kind(root, "FEATURE_MAP.md")) !== "file") return findings;
  const parsed = parseFeatureMap(await read(root, "FEATURE_MAP.md"));
  if (parsed.error) {
    findings.push(parsed.error);
    return findings;
  }

  // The tiers a row may name are the verifier's case labels (quick, live).
  const tiers = new Set(Array.from((await read(root, VERIFIER_SCRIPT)).matchAll(/^\s*([a-z]+)\)\s*$/gm), (match) => match[1]));
  if (tiers.size === 0) findings.push(`${VERIFIER_SCRIPT} declares no tier (expected case labels such as quick) and live))`);

  /** What git sees under this root, or null when the root is not a repository (then the filesystem is the tree). */
  const listed = gitListed(root);
  const ids = new Set();
  /** Owned path to the ids of the rows that claim it. */
  const owners = new Map();
  for (const [index, row] of parsed.rows.entries()) {
    const idTokens = tokens(row["Surface ID"]);
    const id = idTokens[0];
    const label = id && SURFACE_ID.test(id) ? id : `row ${index + 1}`;
    if (idTokens.length !== 1 || !SURFACE_ID.test(id) || row["Surface ID"] !== `\`${id}\``) {
      findings.push(`${label}: Surface ID must be one backticked oracle.<kind>-<name> id (found: ${row["Surface ID"]})`);
    } else if (ids.has(id)) findings.push(`${label}: duplicate surface id ${id}`);
    else ids.add(id);

    for (const column of ["Responsibility", "Driver command", "Observable success state"]) {
      if (!row[column]) findings.push(`${label}: ${column} is empty`);
    }

    const owned = tokens(row["Owned paths"]);
    if (owned.length === 0) findings.push(`${label}: Owned paths names nothing`);
    for (const path of owned) {
      if (!TREE_PATH.test(path)) findings.push(`${label}: Owned paths holds something that is not a tree path: ${path}`);
      owners.set(path, [...(owners.get(path) ?? []), label]);
    }

    // Every tree path in every cell exists, written as a file, or as a directory with its slash,
    // and in a git repository is part of the tree git sees (tracked or would be added).
    for (const column of COLUMNS.slice(1)) {
      for (const token of tokens(row[column])) {
        if (!TREE_PATH.test(token)) continue;
        const found = await kind(root, token);
        if (found === null) findings.push(`${label}: ${column} names a path the tree does not have: ${token}`);
        else if (found === "directory" && !token.endsWith("/")) findings.push(`${label}: ${column} names a directory without its trailing slash: ${token}`);
        else if (found === "file" && token.endsWith("/")) findings.push(`${label}: ${column} names a file as a directory: ${token}`);
        else if (listed && !(found === "file" ? listed.includes(token) : listed.some((file) => file.startsWith(token)))) {
          findings.push(`${label}: ${column} names a path git ignores or does not see: ${token}`);
        }
      }
    }

    const command = VERIFIER_COMMAND.exec(tokens(row["Quick verifier"])[0] ?? "");
    if (!command || row["Quick verifier"] !== `\`${command[0]}\``) {
      findings.push(`${label}: Quick verifier must be one backticked bin/verify-oracle <tier> command (found: ${row["Quick verifier"]})`);
    } else if (!tiers.has(command[1])) {
      findings.push(`${label}: Quick verifier tier "${command[1]}" is not one ${VERIFIER_SCRIPT} accepts (${[...tiers].join(", ") || "none"})`);
    }
  }
  if (parsed.rows.length === 0) findings.push("FEATURE_MAP.md has no surface rows");

  // Every lane in config/lanes.json has its row, and every lane row names a real lane.
  const lanes = laneNames(await read(root, LANES_FILE));
  if (lanes === null) findings.push(`${LANES_FILE} does not parse as a JSON object`);
  else {
    if (lanes.length === 0) findings.push(`${LANES_FILE} names no lane`);
    for (const lane of lanes) {
      if (!ids.has(`${LANE_ID_PREFIX}${lane}`)) findings.push(`lane ${lane} in ${LANES_FILE} has no row (expected surface id ${LANE_ID_PREFIX}${lane})`);
    }
    for (const id of ids) {
      if (!id.startsWith(LANE_ID_PREFIX)) continue;
      const lane = id.slice(LANE_ID_PREFIX.length);
      if (!lanes.includes(lane)) findings.push(`${id}: no lane named ${lane} in ${LANES_FILE}`);
    }
  }

  // Every file under a verified root has at least one owner.
  let verified = 0;
  for (const rootDirectory of VERIFIED_ROOTS) {
    for (const file of (await filesUnder(root, rootDirectory, listed)).sort()) {
      verified += 1;
      if (![...owners.keys()].some((path) => owns(path, file))) findings.push(`no row owns ${file}`);
    }
  }

  return findings.length ? findings : Object.assign([], { surfaces: parsed.rows.length, lanes: lanes?.length ?? 0, verified });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = await auditFeatureMap();
  if (findings.length) {
    for (const finding of findings) console.error(`feature_map: ${finding}`);
    console.error(`feature_map=drift findings=${findings.length}`);
    process.exitCode = 1;
  } else {
    console.log(`feature_map=clean surfaces=${findings.surfaces} lanes=${findings.lanes} verified_files=${findings.verified}`);
  }
}
