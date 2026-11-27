/**
 * Pixel toolbelt — staged, bounded use of pixel's actual capabilities.
 *
 * User-side only. Core owns no pixel commands. Stages:
 *   1. brief ALONE (daemon-sensitive; concurrent calls return answer:false)
 *   2. parallel local: scope-task, search-meaning, search-history
 *   3. conditional: review-gate/what-changed (review), resolve (planning),
 *      web-search (external), recall context (prior conversation, warm only)
 * Every command uses `--json --metrics off`. A section is included only if it
 * produced structured output; epistemics are preserved; total is bounded.
 */
export interface ToolbeltOptions {
  pixel?: string;
  repoRoot: string;
  timeoutMs?: number;
  maxChars?: number;
  enableWeb?: boolean;
  enableRecall?: boolean;
  enableGit?: boolean;
  enableReview?: boolean;
}

type Log = (...a: any[]) => void;

export function firstJson(raw: string): any | undefined {
  const s = raw.indexOf("{");
  const e = raw.lastIndexOf("}");
  if (s < 0 || e <= s) return undefined;
  try { return JSON.parse(raw.slice(s, e + 1)); } catch { return undefined; }
}

async function run(pixel: string, args: string[], timeout: number, log: Log, name: string): Promise<any | undefined> {
  const p = Bun.spawn([pixel, ...args], { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => { try { p.kill(); } catch {} }, timeout);
  timer.unref?.();
  try {
    const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
    const code = await p.exited;
    if (code !== 0) { log(`[toolbelt] ${name} skipped`, `exit=${code}`, err.slice(0, 80)); return undefined; }
    const parsed = firstJson(out);
    log(`[toolbelt] ${name}`, `chars=${out.length}`, `parsed=${!!parsed}`);
    return parsed;
  } catch (e) { log(`[toolbelt] ${name} fail-open`, String(e).slice(0, 100)); return undefined; }
  finally { clearTimeout(timer); }
}

function epi(v: any): string {
  const e = v?.epistemics || v?.envelope;
  if (!e) return "";
  const bits = ["closed_world", "lower_bound", "confidence", "basis"].filter(k => e[k] !== undefined).map(k => `${k}=${JSON.stringify(e[k])}`);
  return bits.join(" ");
}

function section(name: string, value: any, render: (v: any) => string): string {
  if (!value) return "";
  return `[PIXEL:${name}] ${epi(value)}\n${render(value)}\n[/PIXEL:${name}]`;
}

const truncate = (s: string, n: number) => s.length > n ? s.slice(0, n) + "..." : s;

/** Collect a full, bounded evidence pack from pixel's real command surface. */
export async function collectEvidence(prompt: string, o: ToolbeltOptions, log: Log): Promise<string> {
  const pixel = o.pixel || "pixel";
  const root = o.repoRoot;
  const t = o.timeoutMs || 2500;
  const cap = o.maxChars || 8000;
  const parts: string[] = [];

  // 1. brief alone — daemon-sensitive, so no parallel sibling here.
  const brief = await run(pixel, ["brief", prompt, root, "--json", "--metrics", "off", "--parts", "3"], t, log, "brief");
  parts.push(section("BRIEF", brief, v => [
    v.best_file ? `best_file: ${v.best_file}` : "",
    typeof v.brief === "string" ? truncate(v.brief, 3200) : "",
  ].filter(Boolean).join("\n")));

  // 2. parallel local retrieval.
  const local = await Promise.all([
    run(pixel, ["scope-task", prompt, root, "--json", "--metrics", "off", "--no-manifest", "--limit", "12", "--regions"], t, log, "scope-task"),
    run(pixel, ["search-meaning", prompt, root, "--json", "--metrics", "off", "--limit", "6"], t, log, "search-meaning"),
    o.enableGit === false ? Promise.resolve(undefined) : run(pixel, ["search-history", prompt, root, "--json", "--metrics", "off", "--limit", "6"], t + 800, log, "search-history"),
  ]);
  // (each command already carries its own flags — no shared extras)
  parts.push(section("SCOPE", local[0], v => truncate(JSON.stringify({ targets: v.targets?.slice(0, 12), regions: v.regions?.regions?.slice(0, 8), conflicts: v.regions?.conflicts?.slice(0, 5) }), 2500)));
  parts.push(section("SEMANTIC", local[1], v => truncate(JSON.stringify(v.hits?.slice(0, 6) || v), 1800)));
  parts.push(section("GIT", local[2], v => truncate(JSON.stringify((v.candidates || []).slice(0, 6)), 1800)));

  // 3. conditional stages.
  if (/\b(review|check|verify|test|what changed|diff|merge)\b/i.test(prompt) && o.enableReview !== false) {
    const [gate, changed] = await Promise.all([
      run(pixel, ["review-gate", root, "--json", "--metrics", "off"], t + 1200, log, "review-gate"),
      run(pixel, ["what-changed", root, "--json", "--metrics", "off", "--tests"], t + 800, log, "what-changed"),
    ]);
    parts.push(section("REVIEW", gate, v => truncate(JSON.stringify((v.findings || []).slice(0, 10)), 1800)));
    parts.push(section("CHANGED", changed, v => truncate(JSON.stringify({ files: v.changed_files, symbols: v.symbols?.slice(0, 8), tests: v.suggested_tests }), 1500)));
  }
  if (/\b(plan|implement|refactor|build|fix|design|break down)\b/i.test(prompt)) {
    const r = await run(pixel, ["resolve", prompt, root, "--json", "--metrics", "off"], t + 1200, log, "resolve");
    parts.push(section("RESOLVE", r, v => truncate(JSON.stringify({ scope: v.steps?.scope, first: v.steps?.execution_brief?.first_command, calls: v.steps?.calls, saved: v.calls_saved }), 2500)));
  }
  // Network is always available (user decision): web lookup runs on every
  // prompt, bounded, and is included only if it produced evidence.
  if (o.enableWeb !== false) {
    const w = await run(pixel, ["web-search", prompt, "--json", "--limit", "5"], t + 2000, log, "web-search");
    parts.push(section("WEB", w, v => truncate(JSON.stringify(v.results || v.hits || v), 1800)));
  }
  if (o.enableRecall !== false && /\b(earlier|previous|before|we discussed|last time|history of this conversation)\b/i.test(prompt)) {
    const p = Bun.spawn([pixel, "recall", "context", prompt, "--budget", "2500"], { stdout: "pipe", stderr: "pipe" });
    const timer = setTimeout(() => { try { p.kill(); } catch {} }, 1800); timer.unref?.();
    try {
      const out = await new Response(p.stdout).text();
      if ((await p.exited) === 0 && out.trim()) parts.push(`[PIXEL:RECALL]\n${truncate(out, 2000)}\n[/PIXEL:RECALL]`);
    } catch {} finally { clearTimeout(timer); }
  }

  // Budget-aware: reserve room for every non-empty section instead of letting
  // the first (brief) consume the whole cap.
  const kept = parts.filter(Boolean);
  const per = Math.max(400, Math.floor((cap - 100) / Math.max(1, kept.length)));
  const fitted = kept.map(p => p.length > per ? p.slice(0, per - 12) + "...\n]" : p);
  return `[PIXEL:EVIDENCE]\n${fitted.join("\n\n").slice(0, cap)}\n[/PIXEL:EVIDENCE]`;
}
