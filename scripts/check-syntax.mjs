// Syntax-checks every source module one by one. `node --check a.mjs b.mjs`
// checks only the first file and passes the rest through as arguments (the
// oracle's third diff-audit of #6 asked; confirmed on Node 24.22.1 with a
// good file followed by a broken one: exit 0), so the old `check` script
// covered one file. `npm run check` now runs this; a line of
// `bin/verify-oracle quick`.
import { spawnSync } from "node:child_process";
import { readdirSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");
/** The directories whose .mjs files are checked (not recursive; each tier of src/ is listed). */
export const CHECKED_DIRECTORIES = ["src", "src/providers", "src/lanes", "src/diff-audit", "src/guards", "src/fix", "src/lessons", "src/gardener", "src/roundtable", "scripts", "bin"];

/** Every .mjs under the checked directories, plus the executables under bin/ (ES modules without an extension). */
export function sourceFiles(root = repositoryRoot) {
  const files = [];
  for (const directory of CHECKED_DIRECTORIES) {
    let entries = [];
    try {
      entries = readdirSync(join(root, directory), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (!entry.isFile()) continue;
      if (entry.name.endsWith(".mjs") || (directory === "bin" && entry.name === "oracle")) files.push(join(directory, entry.name));
    }
  }
  return files.sort();
}

/** One finding per file that does not parse; `files` are paths relative to root. node --check reads bin/oracle as an ES module too. */
export function auditSyntax(files, root = repositoryRoot) {
  const findings = [];
  for (const file of files) {
    const result = spawnSync(process.execPath, ["--check", join(root, file)], { encoding: "utf8" });
    if (result.status !== 0) {
      const line = (result.stderr || result.error?.message || "").split("\n").find((l) => /Error/.test(l)) ?? `exit ${result.status}`;
      findings.push(`${relative(root, join(root, file))}: ${line.trim()}`);
    }
  }
  return findings;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const files = sourceFiles();
  const findings = auditSyntax(files);
  if (findings.length) {
    for (const finding of findings) console.error(`syntax: ${finding}`);
    console.error(`syntax=drift findings=${findings.length}`);
    process.exitCode = 1;
  } else {
    console.log(`syntax=clean files=${files.length}`);
  }
}
