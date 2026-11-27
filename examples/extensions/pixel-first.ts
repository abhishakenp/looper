/**
 * Pixel-first request path — the product step.
 *
 * Core stays generic: it provides `safeAppendContext` (cache-safe mutation) and
 * `WarmProcess` (bounded child). This EXTENSION owns the pixel commands and the
 * routing policy. On each prompt it calls `pixel brief` (and optionally
 * `pixel resolve`), builds a compact evidence pack, and appends it AFTER the
 * cached prefix so the LLM sees evidence instead of a search problem.
 *
 * Fail-open: any pixel error/deadline → pass unchanged.
 * Default mode `augment` (LLM still answers). `skip` is opt-in for exact lists.
 */
import { parseBody, safeAppendContext } from "looper-core";

export const EVIDENCE_KEY = "pixel-evidence";
export const ANSWER_KEY = "pixel-answer";

export function textHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

/** Pure: last user message text from a decoded request body. */
export function lastPrompt(body: any): string {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    if (msgs[i]?.role === "user") {
      const c = msgs[i].content;
      if (typeof c === "string") return c;
      if (Array.isArray(c)) return c.map((p: any) => (typeof p?.text === "string" ? p.text : "")).join(" ");
    }
  }
  return "";
}

/** Pure: turn pixel JSON into a bounded evidence pack; epistemics preserved. */
export function evidencePack(brief: any, resolve?: any, maxChars = 8000): string {
  const parts: string[] = [];
  if (brief?.best_file) parts.push(`best_file: ${brief.best_file}`);
  if (typeof brief?.brief === "string") parts.push(brief.brief);
  if (resolve?.steps) {
    const s = resolve.steps;
    if (s.scope) parts.push(`scope:\n${String(s.scope).slice(0, 2000)}`);
    if (s.execution_brief) parts.push(`execution_brief:\n${JSON.stringify(s.execution_brief).slice(0, 1500)}`);
    if (s.calls) parts.push(`graph_calls: ${Object.keys(s.calls).join(", ")}`);
    if (typeof resolve.calls_saved === "number") parts.push(`calls_saved: ${resolve.calls_saved}`);
  }
  const epi = brief?.epistemics || resolve?.epistemics;
  if (epi) parts.push(`epistemics: ${JSON.stringify(epi).slice(0, 400)}`);
  return `[PIXEL:EVIDENCE]\n${parts.join("\n\n").slice(0, maxChars)}\n[/PIXEL:EVIDENCE]`;
}

export default function pixelFirst({ on, log, state, memo, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const mode = cfg.mode === "skip" ? "skip" : cfg.mode === "dry-run" ? "dry-run" : "augment";
  const timeoutMs = Number(cfg.timeoutMs) || 2500;
  const maxChars = Number(cfg.maxChars) || 8000;
  const pixel = cfg.pixel || "pixel";
  const briefParts = Number(cfg.briefParts) || 3;
  const useResolve = cfg.resolve !== false;
  const seen = { get: <T>(k: string) => state.get<T>(k), set: <T>(k: string, v: T) => state.set(k, v) };

  // pixel brief/resolve take the prompt as ARGV (not stdin), so each call is a
  // bounded one-shot. Only `classify --jsonl` supports warm/serve mode.
  const repoRoot = typeof cfg.repoRoot === "string" ? cfg.repoRoot : process.cwd();
  const active = new Set<any>();
  effect(() => { for (const p of active) { try { p.kill(); } catch {} } log("[pixel-first] unloaded"); });

  async function runPixel(sub: string, prompt: string, extra: string[]): Promise<any> {
    const proc = Bun.spawn([pixel, sub, prompt, repoRoot, ...extra, "--json", "--metrics", "off"], { stdout: "pipe", stderr: "pipe" });
    active.add(proc);
    const timer = setTimeout(() => { try { proc.kill(); } catch {} }, timeoutMs);
    timer.unref?.();
    try {
      const [out, err] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      const code = await proc.exited;
      if (code !== 0) throw new Error(`pixel ${sub} exited ${code}: ${err.slice(0, 120)}`);
      const start = out.indexOf("{");
      const end = out.lastIndexOf("}");
      const parsed = JSON.parse(out.slice(start, end + 1));
      log(`[pixel-first] ${sub}`, `keys=${Object.keys(parsed).length}`, `briefLen=${String(parsed.brief || "").length}`);
      return parsed;
    } finally { clearTimeout(timer); active.delete(proc); }
  }

  async function collect(prompt: string) {
    const key = `pixel-first:${textHash(prompt)}`;
    return memo(key, async () => {
      const brief = await runPixel("brief", prompt, ["--parts", String(briefParts)]);
      let resolved: any;
      if (useResolve && /plan|implement|refactor|build|fix|design/i.test(prompt)) {
        try { resolved = await runPixel("resolve", prompt, []); } catch (e) { log("[pixel-first] resolve fail-open", String(e).slice(0, 120)); }
      }
      return evidencePack(brief, resolved, maxChars);
    });
  }

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      const prompt = lastPrompt(body);
      if (!prompt || prompt.length < 4 || /^(hi|hello|ok|thanks|exit|quit)\b/i.test(prompt.trim())) return { action: "pass" };
      const pack = await collect(prompt);
      if (mode === "dry-run") {
        log("[pixel-first] dry-run", `prompt=${prompt.slice(0, 60)}`, `packChars=${pack.length}`);
        await state.set("pixel-first:last", { prompt: prompt.slice(0, 200), pack: pack.slice(0, 1000), at: Date.now() });
        return { action: "pass" };
      }
      if (mode === "skip" && /^(list|show|which files|what files)\b/i.test(prompt.trim())) {
        // Exact list: answer client-only, no LLM call.
        const r = await safeAppendContext({ body, context: pack, key: ANSWER_KEY, seen } as any);
        if (r.injected) {
          log("[pixel-first] skip-answer injected", `boundary=${r.boundary.boundaryIndex}`);
          return { action: "respond", response: { status: 200, headers: { "content-type": "text/plain" }, body: pack } };
        }
      }
      const r = await safeAppendContext({ body, context: pack, key: EVIDENCE_KEY, seen } as any);
      if (r.injected) log("[pixel-first] evidence appended", `boundary=${r.boundary.boundaryIndex}`, `safe=${r.safe}`);
      else log("[pixel-first] pass", r.reason || "not injected");
      return r.decision;
    } catch (e) {
      log("[pixel-first] fail-open", String(e).slice(0, 200));
      return { action: "pass" };
    }
  }, "pixel-first:request");
}
