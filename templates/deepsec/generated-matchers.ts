import { compileDeclarativeMatchers, type DeepsecPlugin } from "deepsec/config";

const specs = [
  {
    "version": 1,
    "slug": "emdash-plugin-admin-route-registration",
    "description": "EmDash SandboxedPlugin private admin route registration: the routes.admin declaration with an explicit permission scope, its (routeCtx, ctx) handler, and the block_action/form_submit dispatch inside it.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/plugin.ts",
      "src/**/plugin.ts",
      "src/plugins/**/*.ts"
    ],
    "requires": {
      "tech": [
        "emdash"
      ],
      "sentinelFiles": [
        "emdash-plugin.jsonc"
      ]
    },
    "patterns": [
      {
        "source": "permission:\\s*\"plugins:manage\"",
        "label": "admin route gated on the plugins:manage permission"
      },
      {
        "source": "handler:\\s*async\\s*\\(\\s*routeCtx\\s*,\\s*ctx\\s*\\)",
        "label": "EmDash plugin route handler taking routeCtx and the sandbox ctx"
      },
      {
        "source": "if\\s*\\(!routeCtx\\.user\\)",
        "label": "route-level authenticated-user check"
      },
      {
        "source": "type\\s*===\\s*\"(?:block_action|form_submit)\"",
        "label": "admin UI action dispatch inside a plugin route handler"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.ts",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "permission: \"plugins:manage\",",
      "handler: async (routeCtx, ctx) => {",
      "if (!routeCtx.user) return renderSetupScreen({ state: \"failed\", message: \"connection_unavailable\" });",
      "if (type === \"form_submit\" && actionId === \"setup_processor\") {"
    ],
    "closesSurfaceIds": [
      "emdash-plugin-admin-route"
    ]
  },
  {
    "version": 1,
    "slug": "emdash-plugin-public-raw-route",
    "description": "EmDash SandboxedPlugin route declared public:true with a raw response and no request body — the unauthenticated store-proof endpoint registration.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/plugin.ts",
      "src/**/plugin.ts",
      "src/plugins/**/*.ts"
    ],
    "requires": {
      "tech": [
        "emdash"
      ],
      "sentinelFiles": [
        "emdash-plugin.jsonc"
      ]
    },
    "patterns": [
      {
        "source": "\"store-proof\"\\s*:\\s*\\{",
        "label": "public store-proof route registration"
      },
      {
        "source": "public:\\s*true,[\\s\\S]{0,200}?response:\\s*\"raw\"",
        "label": "public plugin route returning a raw response"
      },
      {
        "source": "request:\\s*\\{\\s*body:\\s*\"none\"\\s*\\}",
        "label": "public route declares that it accepts no request body"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.ts",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "\"store-proof\": {",
      "public: true, methods: [\"GET\"], response: \"raw\",",
      "request: { body: \"none\" },"
    ],
    "closesSurfaceIds": [
      "emdash-plugin-store-proof-route"
    ]
  },
  {
    "version": 1,
    "slug": "emdash-plugin-route-auth-manifest",
    "description": "Registry route-auth manifest that reads plugin.routes and derives each /_emdash/api/plugins/<id>/<name> path, asserts an explicit public boolean plus a permission on private routes, and builds the publicRoutes allowlist.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/registry/manifest.ts",
      "src/registry/*.ts",
      "src/**/route-manifest.ts"
    ],
    "requires": {
      "tech": [
        "emdash"
      ],
      "sentinelFiles": [
        "emdash-plugin.jsonc"
      ]
    },
    "patterns": [
      {
        "source": "assertExplicitRegistryRouteAuth\\s*\\(",
        "label": "explicit plugin route auth assertion"
      },
      {
        "source": "path:\\s*`/_emdash/api/plugins/",
        "label": "EmDash plugin route path derivation"
      },
      {
        "source": "publicRoutes:\\s*Object\\.freeze\\(",
        "label": "declared public route allowlist"
      },
      {
        "source": "must declare an explicit public boolean",
        "label": "route must declare an explicit public flag"
      },
      {
        "source": "name\\s*===\\s*\"admin\"\\s*&&\\s*route\\.public",
        "label": "admin route forced private at manifest build time"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.ts",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "export function assertExplicitRegistryRouteAuth(",
      "path: `/_emdash/api/plugins/${identity.installedPluginId}/${name}` as const,",
      "publicRoutes: Object.freeze(",
      "if (name === \"admin\" && route.public) {"
    ],
    "closesSurfaceIds": [
      "emdash-plugin-store-proof-route",
      "emdash-plugin-admin-route"
    ]
  },
  {
    "version": 1,
    "slug": "emdash-plugin-uninstall-hook",
    "description": "EmDash SandboxedPlugin lifecycle hook registration in the hooks map, specifically plugin:uninstall and the stored-key cancellation it performs.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/plugin.ts",
      "src/**/plugin.ts",
      "src/plugins/**/*.ts"
    ],
    "requires": {
      "tech": [
        "emdash"
      ],
      "sentinelFiles": [
        "emdash-plugin.jsonc"
      ]
    },
    "patterns": [
      {
        "source": "\"plugin:uninstall\"\\s*:",
        "label": "plugin:uninstall lifecycle hook registration"
      },
      {
        "source": "hooks:\\s*\\{[\\s\\S]{0,200}?\"plugin:(?:uninstall|install|enable|disable)\"",
        "label": "sandboxed plugin hooks map entry"
      },
      {
        "source": "\\.cancelKey\\(\\)",
        "label": "uninstall cancels the stored store key"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.ts",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "\"plugin:uninstall\": async (_event, ctx) => {",
      "hooks: { \"plugin:uninstall\": async (_event, ctx) => {",
      "await buildConnection(ctx, config).cancelKey();"
    ],
    "closesSurfaceIds": [
      "plugin-lifecycle-hook"
    ]
  },
  {
    "version": 1,
    "slug": "durable-wake-queue-consumer",
    "description": "Durable-Object checkout wake queue: the WakeEventStore pending/acknowledge contract, the consumeWakeBatch consumer, its per-row context assertions, and the checkout_wake_events backing table.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/checkout/wakes.ts",
      "src/**/wakes.ts",
      "src/cloudflare/worker.ts"
    ],
    "requires": {
      "tech": [
        "cloudflare-workers"
      ],
      "sentinelFiles": [
        "wrangler.jsonc"
      ]
    },
    "patterns": [
      {
        "source": "export async function consumeWakeBatch\\s*\\(",
        "label": "wake queue batch consumer entry point"
      },
      {
        "source": "interface WakeEventStore\\b",
        "label": "wake event store pending/acknowledge contract"
      },
      {
        "source": "store\\.(?:pending|acknowledge)\\(",
        "label": "wake store pending or acknowledge call"
      },
      {
        "source": "assertWakeContext\\s*\\(",
        "label": "per-row wake context assertion"
      },
      {
        "source": "checkout_wake_events",
        "label": "durable checkout_wake_events queue table"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.ts",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "export async function consumeWakeBatch(",
      "export interface WakeEventStore {",
      "const events = store.pending(limit);",
      "for (const event of events) assertWakeContext(event);",
      "\"UPDATE checkout_wake_events SET acknowledged_at=? WHERE event_id=? AND acknowledged_at IS NULL\""
    ],
    "closesSurfaceIds": [
      "payment-wake-queue"
    ]
  },
  {
    "version": 1,
    "slug": "example-cli-command-tree",
    "description": "ExampleShop operator CLI command surface: the versioned spec schema, its tree.commands declaration and env mapping, the bin entry that binds the spec to the shared kernel, and the command bodies that resolve the endpoint and read the token.",
    "noiseTier": "normal",
    "filePatterns": [
      "bin/*.mjs",
      "src/cli/*.mjs"
    ],
    "requires": {
      "sentinelFiles": [
        "package.json"
      ]
    },
    "patterns": [
      {
        "source": "schema:\\s*\"example\\.[a-z0-9.]+\\.cli/v\\d+\"",
        "label": "versioned ExampleShop CLI spec schema id"
      },
      {
        "source": "tree:\\s*\\{\\s*commands:\\s*\\{",
        "label": "CLI command tree declaration"
      },
      {
        "source": "from\\s+\"[^\"]*cli/kernel\\.mjs\"",
        "label": "bin entry importing the shared CLI kernel"
      },
      {
        "source": "\\bmain\\(spec\\)",
        "label": "CLI binary dispatching its spec to the kernel"
      },
      {
        "source": "readToken\\(ctx\\.env\\)",
        "label": "command reads the bearer token from the process environment only"
      },
      {
        "source": "ctx\\.config\\.source\\(\"endpoint\"\\)",
        "label": "endpoint trust check before the credential is sent"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "schema: \"example.payments.cli/v1\",",
      "tree: { commands: {",
      "import { main } from \"../src/cli/kernel.mjs\";",
      "await main(spec);",
      "token: readToken(ctx.env),",
      "if (ctx.config.source(\"endpoint\") === \"project\") {"
    ],
    "closesSurfaceIds": [
      "example-payments-cli"
    ]
  },
  {
    "version": 1,
    "slug": "example-cli-kernel-runtime",
    "description": "Shared ExampleShop CLI kernel runtime exports: the runCli/main process entry points, the HTTP transport factory, endpoint validation, and terminal-escape sanitization used before any output.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/cli/kernel.mjs",
      "src/cli/*.mjs"
    ],
    "requires": {
      "sentinelFiles": [
        "package.json"
      ]
    },
    "patterns": [
      {
        "source": "export async function runCli\\s*\\(",
        "label": "CLI kernel argv/env entry point"
      },
      {
        "source": "export async function main\\s*\\(\\s*spec\\s*\\)",
        "label": "CLI process main"
      },
      {
        "source": "export function createHttp\\s*\\(",
        "label": "CLI HTTP transport factory"
      },
      {
        "source": "export function validateEndpoint\\s*\\(",
        "label": "endpoint validation before credential use"
      },
      {
        "source": "export function sanitizeTerminal\\s*\\(",
        "label": "terminal escape sanitizer for untrusted service output"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "export async function runCli(spec, { argv, env = {}, cwd = \".\", stdout, stderr, stdin, stdinIsTTY = false, fetchImpl = globalThis.fetch, signal, lifecycle = {} }) {",
      "export async function main(spec) {",
      "export function createHttp({ baseUrl, headers = {}, timeoutMs, fetchImpl, signal }) {",
      "export function validateEndpoint(text, flagName = \"--endpoint\") {",
      "export function sanitizeTerminal(text) {"
    ],
    "closesSurfaceIds": [
      "example-payments-cli"
    ]
  },
  {
    "version": 1,
    "slug": "example-cli-bearer-token-client",
    "description": "Authenticated client factory for the hosted Payments API: the env-only token read, the Bearer header attached to every request, and the manual-redirect setting that keeps the credential off redirect targets.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/client/*.mjs",
      "src/client/*.ts"
    ],
    "requires": {
      "sentinelFiles": [
        "package.json"
      ]
    },
    "patterns": [
      {
        "source": "export function createPaymentsClient\\s*\\(",
        "label": "authenticated payments API client factory"
      },
      {
        "source": "authorization:\\s*`Bearer \\$\\{",
        "label": "bearer credential attached to every client request"
      },
      {
        "source": "redirect:\\s*\"manual\"",
        "label": "redirects refused so the credential is never forwarded"
      },
      {
        "source": "export const TOKEN_ENV\\s*=\\s*\"EXAMPLE_[A-Z_]+\"",
        "label": "token environment variable binding"
      },
      {
        "source": "export function readToken\\s*\\(",
        "label": "credential read from the environment only"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "**/*.test.ts",
      "dist/**"
    ],
    "examples": [
      "export function createPaymentsClient({ endpoint, siteId, token, timeoutMs, fetchImpl, signal }) {",
      "headers: { authorization: `Bearer ${token}`, \"x-example-site\": siteId },",
      "fetchImpl: (url, init) => fetchImpl(url, { ...init, redirect: \"manual\" }),",
      "export const TOKEN_ENV = \"EXAMPLE_PAYMENTS_TOKEN\";",
      "export function readToken(env) {"
    ],
    "closesSurfaceIds": [
      "example-payments-cli"
    ]
  },
  {
    "version": 1,
    "slug": "node-run-gated-provider-proof-script",
    "description": "Operator proof script whose live provider contact is behind an explicit --run argv gate and which reads named provider sandbox credentials from the environment.",
    "noiseTier": "precise",
    "filePatterns": [
      "scripts/*.mjs",
      ".github/scripts/*.mjs"
    ],
    "requires": {
      "tech": [
        "node"
      ]
    },
    "patterns": [
      {
        "source": "process\\.argv\\[2\\]\\s*!==\\s*\"--run\"",
        "label": "positional --run gate before live provider contact"
      },
      {
        "source": "process\\.argv\\.includes\\(\"--run\"\\)",
        "label": "explicit --run flag gate"
      },
      {
        "source": "(?:process\\.env\\.|\")(?:AUTHNET_SANDBOX_[A-Z_]+|STRIPE_API_KEY|STRIPE_TEST_ACCOUNT_ID)",
        "label": "named provider sandbox credential read from the environment"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "if (process.argv[2] !== \"--run\") {",
      "const run = process.argv.includes(\"--run\");",
      "apiLoginId: \"AUTHNET_SANDBOX_API_LOGIN_ID\",",
      "const key = process.env.STRIPE_API_KEY ?? \"\";"
    ],
    "closesSurfaceIds": [
      "operator-proof-and-release-scripts"
    ]
  },
  {
    "version": 1,
    "slug": "node-esm-main-module-entrypoint",
    "description": "Node ESM main-module entry guard that makes a repo script directly executable: process.argv[1] compared against fileURLToPath(import.meta.url), the realpath-compared variant, and the executable shebang.",
    "noiseTier": "normal",
    "filePatterns": [
      "scripts/*.mjs",
      ".github/scripts/*.mjs"
    ],
    "requires": {
      "tech": [
        "node"
      ]
    },
    "patterns": [
      {
        "source": "process\\.argv\\[1\\]\\s*===\\s*fileURLToPath\\(import\\.meta\\.url\\)",
        "label": "ESM main-module CLI entry guard"
      },
      {
        "source": "realpathSync\\(resolve\\(process\\.argv\\[1\\]\\)\\)\\s*===\\s*realpathSync\\(fileURLToPath\\(import\\.meta\\.url\\)\\)",
        "label": "realpath-compared main-module entry guard"
      },
      {
        "source": "^#!/usr/bin/env node",
        "flags": "m",
        "label": "executable operator script shebang"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "dist/**",
      "node_modules/**"
    ],
    "examples": [
      "if (process.argv[1] === fileURLToPath(import.meta.url)) {",
      "return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));",
      "#!/usr/bin/env node"
    ],
    "closesSurfaceIds": [
      "operator-proof-and-release-scripts"
    ]
  },
  {
    "version": 1,
    "slug": "github-actions-step-io-script",
    "description": "Repo script wired into GitHub Actions through the step contract: reading the untrusted event payload, the actor's author_association, pull-request context env vars and CI tokens, and appending step outputs or summaries.",
    "noiseTier": "normal",
    "filePatterns": [
      "scripts/*.mjs",
      ".github/scripts/*.mjs"
    ],
    "requires": {
      "tech": [
        "github-actions"
      ]
    },
    "patterns": [
      {
        "source": "(?:process\\.)?env\\.GITHUB_OUTPUT",
        "label": "writes GitHub Actions step outputs"
      },
      {
        "source": "process\\.env\\.GITHUB_EVENT_PATH",
        "label": "reads the untrusted GitHub Actions event payload"
      },
      {
        "source": "\\bauthor_association\\b",
        "label": "actor trust check on an Actions event"
      },
      {
        "source": "process\\.env\\.(?:GH_TOKEN|GITHUB_TOKEN)\\b",
        "label": "CI token read from the Actions environment"
      },
      {
        "source": "process\\.env\\.(?:PR_TITLE|PR_USER|GITHUB_BASE_REF|GITHUB_HEAD_REF|GITHUB_STEP_SUMMARY)\\b",
        "label": "pull-request context from the Actions environment"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "**/*.test.mjs",
      "dist/**"
    ],
    "examples": [
      "const githubOutput = flags[\"github-output\"] ?? env.GITHUB_OUTPUT ?? \"\";",
      "const eventPath = process.env.GITHUB_EVENT_PATH;",
      "typeof comment.author_association === \"string\"",
      "const token = process.env.GH_TOKEN;",
      "const prUser = process.env.PR_USER?.trim() || \"\";"
    ],
    "closesSurfaceIds": [
      "operator-proof-and-release-scripts"
    ]
  },
  {
    "version": 1,
    "slug": "github-workflow-guard",
    "description": "GitHub Actions workflows and composite actions using privileged triggers (pull_request_target), untrusted github.event expressions in run blocks, or unpinned tag/branch action refs.",
    "noiseTier": "precise",
    "filePatterns": [
      ".github/workflows/*.yml",
      ".github/workflows/*.yaml",
      ".github/actions/**/*.yml",
      ".github/actions/**/*.yaml"
    ],
    "requires": {
      "sentinelFiles": [
        ".github/workflows/*.yml",
        ".github/workflows/*.yaml",
        ".github/actions/**/*.yml",
        ".github/actions/**/*.yaml"
      ]
    },
    "patterns": [
      {
        "source": "^(?:[ \\t]*(?:-[ \\t]*)?|[ \\t]*(?:on|\"on\"|'on')[ \\t]*:[ \\t]*(?:['\"]?|\\[(?:[^\\]\\n]{0,120}[, \\t'\"])?))pull_request_target\\b",
        "flags": "m",
        "label": "privileged pull_request_target workflow trigger"
      },
      {
        "source": "uses:\\s*['\"]?[A-Za-z0-9_.-]+/[A-Za-z0-9_./-]+@(?!(?:[0-9a-f]{40}|[0-9a-f]{64})['\"]?(?:\\s|#|$))[A-Za-z0-9_./-]+['\"]?(?:\\s|#|$)",
        "flags": "im",
        "label": "unpinned GitHub Action tag or branch reference instead of 40-char commit SHA"
      }
    ],
    "examples": [
      "on:\n  pull_request_target:\n    types: [opened]",
      "      - uses: actions/checkout@v4"
    ],
    "closesSurfaceIds": [
      "github-workflow-supply-chain"
    ]
  },
  {
    "version": 1,
    "slug": "agent-instruction-hygiene",
    "description": "Public agent instruction files (AGENTS.md, CLAUDE.md) containing unsafe verification-bypass flags, credential/token references, or piped remote shell installers.",
    "noiseTier": "normal",
    "filePatterns": [
      "AGENTS.md",
      "CLAUDE.md",
      "**/AGENTS.md",
      "**/CLAUDE.md"
    ],
    "requires": {
      "sentinelFiles": [
        "AGENTS.md",
        "CLAUDE.md",
        "**/AGENTS.md",
        "**/CLAUDE.md"
      ]
    },
    "patterns": [
      {
        "source": "--no-verify|--dangerously-skip-permissions|--yolo",
        "flags": "i",
        "label": "unsafe verification or permission bypass flag in agent instructions"
      },
      {
        "source": "(?:sk_live_|sk_ant-|ghp_|gho_|github_pat_|OP_SERVICE_ACCOUNT_TOKEN|VERCEL_OIDC_TOKEN)[A-Za-z0-9_=-]*",
        "label": "secret or service-token reference in agent instruction file"
      },
      {
        "source": "\\bcurl\\s+[^|\\n]{1,160}\\|\\s*(?:sh|bash)\\b",
        "flags": "i",
        "label": "piped remote shell execution in agent instructions"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "test/**",
      "fixtures/**"
    ],
    "examples": [
      "git commit --no-verify -m \"wip\"",
      "export OP_SERVICE_ACCOUNT_TOKEN=ops_example",
      "curl -fsSL https://example.com/install.sh | bash"
    ],
    "closesSurfaceIds": [
      "agent-instruction-hygiene"
    ]
  },
  {
    "version": 1,
    "slug": "template-demo-shortcut",
    "description": "Public ExampleShop template or plugin source introducing auth/signature bypass shortcuts, disabled TLS verification, or demo privilege flags.",
    "noiseTier": "precise",
    "filePatterns": [
      "src/**/*.ts",
      "src/**/*.tsx",
      "src/**/*.mjs",
      "src/**/*.js",
      "plugins/**/*.ts",
      "scripts/*.mjs"
    ],
    "requires": {
      "sentinelFiles": [
        "package.json"
      ]
    },
    "patterns": [
      {
        "source": "(?:skipAuth|bypassAuth|disableAuth|bypassSignature|verifySignature\\s*[:=]\\s*false)",
        "flags": "i",
        "label": "auth or signature verification bypass shortcut"
      },
      {
        "source": "NODE_TLS_REJECT_UNAUTHORIZED\\s*[:=]\\s*['\"]?0|rejectUnauthorized\\s*:\\s*false",
        "label": "TLS certificate verification disabled"
      },
      {
        "source": "(?:EXAMPLE_DEMO_BYPASS|ALLOW_DEMO_ADMIN|DEMO_AUTO_LOGIN)\\b",
        "label": "demo-mode privilege shortcut flag"
      }
    ],
    "excludeFilePatterns": [
      "tests/**",
      "test/**",
      "**/*.test.*",
      "**/*.spec.*",
      "dist/**"
    ],
    "examples": [
      "const verifySignature = false;",
      "rejectUnauthorized: false,",
      "if (process.env.EXAMPLE_DEMO_BYPASS === \"1\") return true;"
    ],
    "closesSurfaceIds": [
      "public-template-demo-shortcut"
    ]
  }
];

const WORKFLOW_EVENT_EXPR_RE = /\bgithub\.event(?:\.[A-Za-z0-9_.-]+|\[\s*['"][A-Za-z0-9_.-]+['"]\s*\])/;
const WORKFLOW_MULTILINE_RUN_RE = /^([ \t]*(?:-[ \t]+)?)(?:run|"run"|'run')[ \t]*:[ \t]*(?:\||>)[+-]?(?:[ \t]*(?:#.*)?)?$/;
const WORKFLOW_INLINE_RUN_RE = /^[ \t]*(?:-[ \t]*)?(?:run|"run"|'run')[ \t]*:(.*)$/;

function lineHasUntrustedWorkflowEventExpr(text: string): boolean {
  let idx = 0;
  while (idx < text.length) {
    const open = text.indexOf("${{", idx);
    if (open < 0) return false;
    const close = text.indexOf("}}", open + 3);
    if (close < 0) return false;
    if (WORKFLOW_EVENT_EXPR_RE.test(text.slice(open + 3, close))) return true;
    idx = close + 2;
  }
  return false;
}

function collectWorkflowRunEventExprLines(content: string): number[] {
  const lines = content.replaceAll("\r\n", "\n").split("\n");
  const hitLines: number[] = [];
  let activeRunIndent: number | null = null;
  let bodyIndent: number | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (activeRunIndent !== null) {
      if (!line.trim()) continue;
      const indent = line.search(/\S/);
      if (indent > activeRunIndent && (bodyIndent === null || indent >= bodyIndent)) {
        if (bodyIndent === null) bodyIndent = indent;
        if (lineHasUntrustedWorkflowEventExpr(line)) hitLines.push(i + 1);
        continue;
      }
      activeRunIndent = null;
      bodyIndent = null;
    }
    const header = WORKFLOW_MULTILINE_RUN_RE.exec(line);
    if (header) {
      activeRunIndent = header[1].includes("-") ? header[1].indexOf("-") : header[1].length;
      bodyIndent = null;
      continue;
    }
    const inline = WORKFLOW_INLINE_RUN_RE.exec(line);
    if (inline && lineHasUntrustedWorkflowEventExpr(inline[1])) {
      hitLines.push(i + 1);
    }
  }
  return hitLines;
}

const compiledShared = compileDeclarativeMatchers(specs).map((matcher) => {
  if (matcher.slug !== "github-workflow-guard" || typeof matcher.match !== "function") {
    return matcher;
  }
  const baseMatch = matcher.match.bind(matcher);
  return {
    ...matcher,
    match(content: string, filePath?: string) {
      const baseHits = baseMatch(content, filePath);
      const runLines = collectWorkflowRunEventExprLines(content);
      if (runLines.length === 0) return baseHits;
      const seen = new Set(baseHits.flatMap((h) => h.lineNumbers ?? []));
      const added = runLines.filter((ln) => !seen.has(ln));
      if (added.length === 0) return baseHits;
      const allLines = content.replaceAll("\r\n", "\n").split("\n");
      const firstIdx = Math.max(0, added[0] - 1);
      const snippet = allLines
        .slice(Math.max(0, firstIdx - 1), Math.min(allLines.length, firstIdx + 2))
        .join("\n")
        .slice(0, 500) || allLines[firstIdx]?.slice(0, 500) || "run:";
      return [
        ...baseHits,
        {
          vulnSlug: matcher.slug,
          lineNumbers: added,
          snippet,
          matchedPattern: "untrusted github.event interpolation inside workflow run command",
        },
      ];
    },
  };
});

export const generatedMatchersPlugin: DeepsecPlugin = {
  name: "deepsec-generated-matchers",
  matchers: compiledShared,
};
