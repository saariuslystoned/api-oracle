import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

// Keep this offline and dependency-free. Balance calls rather than matching to
// the next ')' or ';': arguments can contain calls and multiline literals.
// A quote in a regex literal must not consume subsequent lines of code.
const token = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|"(?:\\.|[^"\\\r\n])*"|'(?:\\.|[^'\\\r\n])*'|`(?:\\.|[^`\\])*`|[\w$]+|\?\.|\S/g;
function timedSpawnLines(source) {
  const tokens = [...source.matchAll(token)].filter(([t]) => !t.startsWith("//") && !t.startsWith("/*"));
  const lines = [];
  for (let i = 0; i < tokens.length; i++) {
    if (tokens[i][0] !== "spawnSync") continue;
    const open = tokens[i + 1]?.[0] === "?." ? i + 2 : i + 1;
    if (tokens[open]?.[0] !== "(") continue;
    const stack = ["("];
    for (let j = open + 1; stack.length && j < tokens.length; j++) {
      const t = tokens[j][0];
      if (["(", "[", "{"].includes(t)) stack.push(t);
      if ([")", "]", "}"].includes(t)) stack.pop();
      if (!["timeout", '"timeout"', "'timeout'"].includes(t)) continue;
      const prev = tokens[j - 1][0], next = tokens[j + 1]?.[0];
      if ((stack.at(-1) === "{" && ["{", ","].includes(prev) && [":", ",", "}"].includes(next)) ||
          (prev === "[" && next === "]" && tokens[j + 2]?.[0] === ":")) {
        lines.push(source.slice(0, tokens[i].index).split("\n").length);
        break;
      }
    }
  }
  return lines;
}

export function checkSubprocessGuards(root) {
  const files = ["src/billing-collector.mjs"];
  for (const dir of ["src/gardener", "src/distill"]) {
    for (const file of readdirSync(join(root, dir), { recursive: true })) {
      if (/\.[cm]?[jt]s$/.test(file)) files.push(join(dir, file));
    }
  }
  const findings = [];
  for (const file of files.sort()) {
    const source = readFileSync(join(root, file), "utf8");
    for (const line of timedSpawnLines(source)) {
      findings.push(`${file}:${line}: raw spawnSync with timeout; use runSyncInProcessGroup from src/process-group.mjs`);
    }
  }
  return findings;
}

if (process.argv[1] === import.meta.filename) {
  const findings = checkSubprocessGuards(resolve(import.meta.dirname, ".."));
  for (const finding of findings) console.error(finding);
  if (findings.length) process.exitCode = 1;
  else console.log("subprocess_guards=clean");
}
