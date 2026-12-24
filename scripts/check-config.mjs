// Checks every config/*.json parses, validates oracle.schema.json when present,
// and verifies routing/grants/policy invariants: each lane's primary is a
// provider with a keyField, its fallback is such a provider or null (never
// missing), and every grant belongs to a known provider.
// Self-contained (zero src/ imports) so bin/verify-oracle quick works in bare
// verification trees as well as the full repository. Offline.
import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const repositoryRoot = join(dirname(fileURLToPath(import.meta.url)), "..");

export async function auditConfig(root = repositoryRoot) {
  const findings = [];
  const fullRepo = existsSync(join(root, "package.json"));
  let files = [];
  try {
    files = (await readdir(join(root, "config"))).filter((file) => file.endsWith(".json")).sort();
  } catch {
    findings.push("config/ is missing");
    return findings;
  }
  if (files.length === 0) findings.push("config/ holds no .json file");
  const parsed = {};
  for (const file of files) {
    try {
      parsed[file] = JSON.parse(await readFile(join(root, "config", file), "utf8"));
    } catch (error) {
      findings.push(`config/${file} does not parse: ${error.message}`);
    }
  }
  for (const required of ["providers.json", "lanes.json", "grants.json"]) {
    if (!files.includes(required)) findings.push(`config/${required} is missing`);
  }
  if (fullRepo && !files.includes("oracle.schema.json")) {
    findings.push("config/oracle.schema.json is missing");
  }
  if ("oracle.schema.json" in parsed) {
    const schema = parsed["oracle.schema.json"];
    if (!schema || typeof schema !== "object" || !schema.$schema || !schema.properties) {
      findings.push("config/oracle.schema.json is not a valid JSON Schema document");
    }
  }

  const providers = parsed["providers.json"];
  const known = Object.entries(providers && typeof providers === "object" ? providers : {})
    .filter(([, value]) => value && typeof value === "object" && typeof value.keyField === "string")
    .map(([name]) => name);
  if ("providers.json" in parsed && known.length === 0) {
    findings.push("config/providers.json names no provider (an object with a keyField)");
  }
  const describe = (value) => (value === undefined ? "missing" : JSON.stringify(value));

  if ("providers.json" in parsed && providers && typeof providers === "object") {
    if (providers.mode !== undefined && providers.mode !== "synthetic" && providers.mode !== "operator") {
      findings.push(`providers.mode ${describe(providers.mode)} must be "synthetic" or "operator" when present`);
    }
    if (fullRepo && providers.mode !== "synthetic") {
      findings.push(`tracked config/providers.json must set mode to "synthetic" (got ${describe(providers.mode)})`);
    }
  }

  const lanes = parsed["lanes.json"];
  const laneNames = lanes && typeof lanes === "object" && !Array.isArray(lanes) ? Object.keys(lanes).filter((key) => !key.startsWith("_")) : [];
  if ("lanes.json" in parsed && laneNames.length === 0) findings.push("config/lanes.json names no lane");
  for (const lane of laneNames) {
    const definition = lanes[lane];
    if (!definition || typeof definition !== "object") {
      findings.push(`lane ${lane}: definition is not an object`);
      continue;
    }
    if (!known.includes(definition.primary)) {
      findings.push(`lane ${lane}: primary ${describe(definition.primary)} is not a provider config/providers.json knows (${known.join(", ") || "none"})`);
    }
    if (definition.fallback !== null && !known.includes(definition.fallback)) {
      findings.push(`lane ${lane}: fallback ${describe(definition.fallback)} is neither null nor a provider config/providers.json knows (${known.join(", ") || "none"})`);
    }
    if (definition.fallbacks !== undefined) {
      if (!Array.isArray(definition.fallbacks) || definition.fallbacks.length === 0) {
        findings.push(`lane ${lane}: fallbacks ${describe(definition.fallbacks)} must be a non-empty array of known providers when present`);
      } else {
        if (definition.fallback === null) {
          findings.push(`lane ${lane}: fallbacks cannot be set when fallback is null`);
        }
        for (const fb of definition.fallbacks) {
          if (!known.includes(fb)) {
            findings.push(`lane ${lane}: fallbacks entry ${describe(fb)} is not a provider config/providers.json knows (${known.join(", ") || "none"})`);
          }
        }
      }
    }
  }

  if ("providers.json" in parsed && providers && typeof providers === "object") {
    if (providers.watch && typeof providers.watch === "object" && providers.watch.enabled !== undefined && typeof providers.watch.enabled !== "boolean") {
      findings.push(`watch.enabled ${describe(providers.watch.enabled)} must be a boolean when present`);
    }
    if (providers.comments && typeof providers.comments === "object") {
      if (providers.comments.enabled !== undefined && typeof providers.comments.enabled !== "boolean") {
        findings.push(`comments.enabled ${describe(providers.comments.enabled)} must be a boolean when present`);
      }
      if (providers.comments.lanes !== undefined) {
        if (!Array.isArray(providers.comments.lanes)) {
          findings.push(`comments.lanes ${describe(providers.comments.lanes)} must be an array when present`);
        } else {
          for (const lane of providers.comments.lanes) {
            if (!laneNames.includes(lane)) {
              findings.push(`comments.lanes entry ${describe(lane)} is not a lane config/lanes.json knows`);
            }
          }
        }
      }
    }
  }

  const grants = parsed["grants.json"]?.grants;
  if ("grants.json" in parsed) {
    if (!Array.isArray(grants) || grants.length === 0) findings.push("config/grants.json has no grants array with at least one grant");
    for (const grant of Array.isArray(grants) ? grants : []) {
      if (!known.includes(grant?.provider)) findings.push(`grant ${grant?.id ?? "(no id)"}: provider ${describe(grant?.provider)} is not a provider config/providers.json knows`);
    }
  }

  return findings.length ? findings : Object.assign([], { files: files.length, lanes: laneNames.length, providers: known });
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const findings = await auditConfig();
  if (findings.length) {
    for (const finding of findings) console.error(`config: ${finding}`);
    console.error(`config=drift findings=${findings.length}`);
    process.exitCode = 1;
  } else {
    console.log(`config=clean files=${findings.files} lanes=${findings.lanes} providers=${findings.providers.join(",")}`);
  }
}
