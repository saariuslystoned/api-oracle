// A stand-in repository for the feature map and verifier tests: a two-row
// map and the tree it describes exactly. Not a test file (npm test globs
// test/*.test.mjs), so it registers nothing.
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const HEADER =
  "| Surface ID | Responsibility | Owned paths | Entry points | Driver command | Observable success state | Quick verifier |\n" +
  "| --- | --- | --- | --- | --- | --- | --- |\n";
export const ALPHA_ROW = "| `oracle.lane-alpha` | The alpha lane | `config/lanes.json`; `src/alpha.mjs` | `src/alpha.mjs` | `oracle ask alpha [--now]` | a brief | `bin/verify-oracle quick` |\n";
export const CONTRACT_ROW =
  "| `oracle.repo-contract` | The contract | `bin/verify-oracle`; `scripts/`; `FEATURE_MAP.md`; `.github/workflows/`; `config/` | `bin/verify-oracle quick` | a pull request | `feature_map=clean` | `bin/verify-oracle quick` |\n";

/** A tree the map above describes exactly. */
export const BASE = {
  "FEATURE_MAP.md": HEADER + ALPHA_ROW + CONTRACT_ROW,
  "bin/verify-oracle": 'set -eu\ncase "$mode" in\n  quick)\n    node scripts/check-feature-map.mjs\n    ;;\n  live)\n    ;;\nesac\n',
  "scripts/check-feature-map.mjs": "// stand-in\n",
  ".github/workflows/tests.yml": "name: Tests\n",
  "config/lanes.json": JSON.stringify({ alpha: { primary: "openai", fallback: null } }),
  "config/providers.json": JSON.stringify({ openai: { keyField: "OPENAI_API_KEY" } }),
  "src/alpha.mjs": "export default 1;\n",
};

/** A temporary tree holding BASE with these files added, replaced, or (null) removed. */
export async function tree(changes = {}) {
  const root = await mkdtemp(join(tmpdir(), "oracle-feature-map-"));
  for (const [path, content] of Object.entries({ ...BASE, ...changes })) {
    if (content === null) continue;
    await mkdir(dirname(join(root, path)), { recursive: true });
    await writeFile(join(root, path), content);
  }
  return root;
}
