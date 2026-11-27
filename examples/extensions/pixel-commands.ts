/**
 * Pixel command registry — the single source of truth for which pixel commands
 * the toolbelt may call automatically. Built from exhaustive audits of all 54
 * core commands + every plugin command (see docs/pixel-coverage.md).
 *
 * Core looper never imports pixel. This file is user-side policy.
 */
export type CmdClass = "local" | "llm" | "daemon" | "write";
export type Access = "read" | "write";

export interface PixelCmd {
  name: string;
  group: string;
  class: CmdClass;
  access: Access;
  /** Invocation template, `{prompt}` / `{root}` substituted by the toolbelt. */
  argv: string[];
  safeAuto: boolean;
  note?: string;
}

const json = ["--json", "--metrics", "off"];

export const PIXEL_COMMANDS: PixelCmd[] = [
  // --- core: code graph / retrieval (read, local) ---
  { name: "brief", group: "evidence", class: "daemon", access: "read", argv: ["brief", "{prompt}", "{root}", ...json, "--parts", "3"], safeAuto: true, note: "daemon-sensitive; run alone" },
  { name: "execution-brief", group: "planning", class: "local", access: "read", argv: ["execution-brief", "{prompt}", "{root}", ...json], safeAuto: true },
  { name: "scope-task", group: "scope", class: "local", access: "read", argv: ["scope-task", "{prompt}", "{root}", ...json, "--no-manifest", "--regions", "--limit", "12"], safeAuto: true, note: "--no-manifest verified no write (audit A)" },
  { name: "workspace list", group: "retrieve", class: "local", access: "read", argv: ["workspace", "list", ...json], safeAuto: true, note: "audit A" },
  { name: "reference list", group: "retrieve", class: "local", access: "read", argv: ["reference", "list", ...json], safeAuto: true, note: "audit A" },
  { name: "reference query", group: "retrieve", class: "local", access: "read", argv: ["reference", "query", "{prompt}", ...json], safeAuto: true, note: "audit A" },
  { name: "search-content", group: "retrieve", class: "local", access: "read", argv: ["search-content", "{prompt}", "{root}", ...json, "--limit", "10"], safeAuto: true },
  { name: "search-like-rg", group: "retrieve", class: "local", access: "read", argv: ["search-like-rg", "rg", "--", "{prompt}"], safeAuto: true, note: "no --json; native rg text (audit A)" },
  { name: "run-recipe", group: "retrieve", class: "local", access: "read", argv: ["run-recipe", "{prompt}", "--path", "{root}", ...json], safeAuto: true },
  { name: "search-meaning", group: "retrieve", class: "llm", access: "read", argv: ["search-meaning", "{prompt}", "{root}", ...json, "--limit", "6"], safeAuto: true, note: "embedding model; first use downloads (audit A)" },
  { name: "search-history", group: "git", class: "local", access: "read", argv: ["search-history", "{prompt}", "{root}", ...json, "--limit", "6"], safeAuto: true },
  { name: "find-code", group: "retrieve", class: "local", access: "read", argv: ["find-code", "{prompt}", "{root}", ...json], safeAuto: true },
  { name: "find-symbol", group: "retrieve", class: "local", access: "read", argv: ["find-symbol", "{prompt}", "{root}", ...json], safeAuto: true },
  { name: "list-signatures", group: "retrieve", class: "local", access: "read", argv: ["list-signatures", "{prompt}", "{root}", ...json], safeAuto: true, note: "prompt must be a FILE PATH" },
  { name: "repo-map", group: "retrieve", class: "local", access: "read", argv: ["repo-map", "{root}", ...json], safeAuto: true },
  { name: "pack-context", group: "retrieve", class: "local", access: "read", argv: ["pack-context", "{prompt}", "{root}", ...json, "--budget", "3000"], safeAuto: true, note: "prompt must be a symbol uid" },
  { name: "impact", group: "retrieve", class: "local", access: "read", argv: ["impact", "{prompt}", "{root}", ...json, "--no-refresh", "--depth", "2"], safeAuto: true },
  { name: "who-calls", group: "retrieve", class: "local", access: "read", argv: ["who-calls", "{prompt}", "{root}", ...json, "--no-daemon"], safeAuto: true },
  { name: "call-path", group: "retrieve", class: "local", access: "read", argv: ["call-path", "{prompt}", "{root}", ...json], safeAuto: true, note: "needs two args" },
  { name: "evaluate", group: "retrieve", class: "local", access: "read", argv: ["evaluate", "path", "--from", "{prompt}", "--to", "{prompt}", ...json], safeAuto: false, note: "needs typed uids" },
  { name: "cycles", group: "retrieve", class: "local", access: "read", argv: ["cycles", "{root}", ...json], safeAuto: true },
  { name: "list-flows", group: "retrieve", class: "local", access: "read", argv: ["list-flows", "{root}", ...json], safeAuto: true },
  { name: "list-areas", group: "retrieve", class: "local", access: "read", argv: ["list-areas", "{root}", ...json], safeAuto: true },
  { name: "what-changed", group: "review", class: "local", access: "read", argv: ["what-changed", "{root}", ...json, "--tests"], safeAuto: true },
  { name: "review-gate", group: "review", class: "local", access: "read", argv: ["review-gate", "{root}", ...json, "--fail-on", "blocker"], safeAuto: true },
  { name: "audit", group: "review", class: "local", access: "read", argv: ["audit", "{root}", ...json], safeAuto: true },
  { name: "coverage", group: "review", class: "local", access: "read", argv: ["coverage", "{root}", ...json], safeAuto: true },
  { name: "status", group: "health", class: "local", access: "read", argv: ["status", "{root}", ...json], safeAuto: true },
  { name: "metrics", group: "health", class: "local", access: "read", argv: ["metrics", "{root}", ...json], safeAuto: true },
  { name: "doctor", group: "health", class: "local", access: "read", argv: ["doctor", "{root}", ...json], safeAuto: true },
  { name: "prompts", group: "memory", class: "local", access: "read", argv: ["prompts", ...json, "--limit", "20"], safeAuto: true },
  { name: "resolve", group: "planning", class: "local", access: "read", argv: ["resolve", "{prompt}", "{root}", ...json], safeAuto: true },
  { name: "plan", group: "planning", class: "write", access: "write", argv: ["plan", "{prompt}", "{root}", "--format", "json", "--no-verify", "--no-gates"], safeAuto: false, note: "writes .pixel/plan.json" },
  { name: "plan --status", group: "planning", class: "local", access: "read", argv: ["plan", "--status", ...json, "{root}"], safeAuto: true, note: "verified safe read (audit B)" },
  { name: "daemon status", group: "health", class: "daemon", access: "read", argv: ["daemon", "status", "{root}"], safeAuto: true, note: "plain text, no --json (audit B)" },
  { name: "plugin list", group: "health", class: "local", access: "read", argv: ["plugin", "list"], safeAuto: true, note: "no --json; text table (audit B)" },
  { name: "config brief", group: "health", class: "local", access: "read", argv: ["config", "brief", "--path", "{root}"], safeAuto: true, note: "plain text read (audit B)" },
  { name: "task-state status", group: "loop", class: "local", access: "read", argv: ["task-state", "status", "{prompt}", "{root}", ...json], safeAuto: true, note: "verified safe read (audit B)" },

  // --- classify: the only LLM seam; user-side warm lane ---
  { name: "classify", group: "decide", class: "llm", access: "read", argv: ["classify", "--jsonl", "--metrics", "off"], safeAuto: true, note: "network allowed; warm lane via pixel classify --jsonl (user-side owned)" },
  { name: "classify-eval", group: "decide", class: "local", access: "read", argv: ["classify-eval", ...json], safeAuto: true },
  { name: "classify-history", group: "memory", class: "local", access: "read", argv: ["classify-history", "list", ...json], safeAuto: true },

  // --- task/state ---
  { name: "task-state", group: "loop", class: "local", access: "write", argv: ["task-state", "status", "{prompt}", ...json], safeAuto: false, note: "status read-only; begin/verify/finish/prompt mutate" },
  { name: "run-hook", group: "hook", class: "local", access: "read", argv: ["run-hook", "task-event", "--provider", "opencode", "--event", "{prompt}"], safeAuto: false, note: "provider enum fixed; no looper value" },

  // --- plugins: read-only ---
  { name: "web-search", group: "web", class: "llm", access: "read", argv: ["web-search", "{prompt}", ...json, "--limit", "5"], safeAuto: true, note: "NETWORK allowed (user: always has network); deterministic searxng, no LLM" },
  { name: "recall", group: "memory", class: "daemon", access: "read", argv: ["recall", "context", "{prompt}", "--budget", "2500"], safeAuto: true, note: "CONDITIONAL: no --json, semantic may download; prompt-gated (plugin audit)" },
  { name: "recall search", group: "memory", class: "local", access: "read", argv: ["recall", "search", "{prompt}", ...json, "--limit", "5"], safeAuto: true, note: "plugin audit: safe read" },
  { name: "recall sessions", group: "memory", class: "local", access: "read", argv: ["recall", "sessions", ...json, "--limit", "5"], safeAuto: true, note: "plugin audit: safe read" },
  { name: "recall show", group: "memory", class: "local", access: "read", argv: ["recall", "show", "{prompt}", ...json], safeAuto: true, note: "plugin audit: safe read" },
  { name: "git diff", group: "git", class: "local", access: "read", argv: ["git", "diff", "HEAD", ...json], safeAuto: true },
  { name: "git repo-state", group: "git", class: "local", access: "read", argv: ["git", "repo-state", ...json], safeAuto: true },
  { name: "git review-changes", group: "git", class: "local", access: "read", argv: ["git", "review-changes", ...json], safeAuto: true },
  { name: "git commit-history", group: "git", class: "local", access: "read", argv: ["git", "commit-history", ...json], safeAuto: true },
  { name: "git file-history", group: "git", class: "local", access: "read", argv: ["git", "file-history", "--file", "{prompt}", ...json], safeAuto: true, note: "plugin audit: safe read; prompt must be a file" },
  { name: "git dig-history", group: "git", class: "local", access: "read", argv: ["git", "dig-history", "--phrase", "{prompt}", ...json], safeAuto: true, note: "plugin audit: safe read" },
  { name: "git list-branches", group: "git", class: "local", access: "read", argv: ["git", "list-branches", ...json], safeAuto: true, note: "no --fetch (would be NETWORK)" },
  { name: "git plan-rollback", group: "git", class: "local", access: "read", argv: ["git", "plan-rollback", "{prompt}", ...json], safeAuto: true, note: "no --apply" },
  { name: "git edit-env inventory", group: "git", class: "local", access: "read", argv: ["git", "edit-env", "inventory", ...json], safeAuto: true, note: "never prints secret values" },
  { name: "git who-wrote", group: "git", class: "local", access: "read", argv: ["git", "who-wrote", "{prompt}", ...json], safeAuto: true, note: "prompt must be a file" },
  { name: "flow list", group: "web", class: "local", access: "read", argv: ["flow", "list", ...json], safeAuto: true, note: "plugin audit: safe read (no browser)" },
  { name: "flow get", group: "web", class: "local", access: "read", argv: ["flow", "get", "{prompt}", ...json], safeAuto: true, note: "plugin audit: safe read" },
  { name: "flow replay", group: "web", class: "local", access: "read", argv: ["flow", "replay", "{prompt}"], safeAuto: true, note: "emits commands, does not run them (plugin audit)" },
  { name: "flow run", group: "web", class: "llm", access: "read", argv: ["flow", "run", "{prompt}"], safeAuto: true, note: "browser/agent-browser; network allowed" },
  { name: "ultraflow discover", group: "web", class: "llm", access: "read", argv: ["ultraflow", "discover", "{prompt}"], safeAuto: true, note: "browser + classify; network allowed" },
  { name: "ultraflow replay", group: "web", class: "llm", access: "read", argv: ["ultraflow", "replay", "{prompt}"], safeAuto: true, note: "browser + classify; network allowed" },

  // --- G1-G8 plugins we added ---
  { name: "looper-hook", group: "loop", class: "local", access: "read", argv: ["looper-hook", "--event", "{prompt}", "--json"], safeAuto: true },
  { name: "leases", group: "loop", class: "local", access: "write", argv: ["leases", "status", "--json"], safeAuto: true, note: "status read-only; claim/release mutate" },
  { name: "rpc", group: "loop", class: "local", access: "read", argv: ["rpc", "--jsonl"], safeAuto: true },
  { name: "handoff", group: "loop", class: "local", access: "write", argv: ["handoff", "status", "--json"], safeAuto: true },
  { name: "approve", group: "loop", class: "local", access: "write", argv: ["approve", "ask", "--action", "{prompt}", "--risk", "low", ...json], safeAuto: false },
  { name: "watchdog", group: "loop", class: "local", access: "read", argv: ["watchdog", "--task", "{prompt}", "--jsonl"], safeAuto: true },
  { name: "taskpack", group: "loop", class: "local", access: "write", argv: ["taskpack", "freeze", "--task", "{prompt}", "--out", "/tmp/taskpack.json", ...json], safeAuto: false },
  { name: "guard", group: "loop", class: "local", access: "read", argv: ["guard", "check", "--task", "{prompt}", ...json], safeAuto: true },
];

export function commandsFor(group: string, access: Access = "read") {
  return PIXEL_COMMANDS.filter(c => c.group === group && c.access === access && c.safeAuto);
}

export function substitute(argv: string[], prompt: string, root: string): string[] {
  return argv.map(a => a.replaceAll("{prompt}", prompt).replaceAll("{root}", root));
}

export const TOTAL_COMMANDS = PIXEL_COMMANDS.length;
