/**
 * Pixel brief injection — the built-in anti-wandering layer, no fallback.
 *
 * Asks `pixel looper-hook --event prompt-submit` for the action list, executes
 * the returned pixel command (`brief <prompt> --json --parts 3`), and injects
 * the returned `brief` — exact HEAD source, line-numbered, with the directive
 * "Answer from this context. Use a tool only if something you need is not
 * shown above" — AFTER the cache boundary. No hand-rolled source supply.
 */
import { execFileSync } from "node:child_process";
import { parseBody, safeAppendContext } from "looper-core";

export const BRIEF_KEY = "pixel-brief";

/** Max characters of symbol packs appended after the brief (bounds tokens per prompt). */
export const SPAN_CAP_CHARS = 12_000;

/**
 * Identifiers the prompt names that can be symbols: camelCase or snake_case,
 * 5+ chars. Plain words ("default", "line") are not symbol names, so they are skipped.
 */
export const promptIdentifiers = (prompt: string): string[] => {
  const words = prompt.match(/[A-Za-z_][A-Za-z0-9_]*/g) ?? [];
  return [...new Set(words.filter(w => w.length >= 5 && /[a-z][A-Z]|_/.test(w)))];
};

/** Exact-name symbol uids from `pixel find-symbol <name>` rows: `kind  name  path:range  uid`. */
export const symbolUids = (name: string, findOutput: string): string[] =>
  findOutput
    .split("\n")
    .map(line => line.trim().split(/\s{2,}/))
    .filter(cols => cols[1] === name && cols[3])
    .map(cols => cols[3]);

/**
 * Symbol source packs for every prompt identifier that resolves exactly. Packs
 * are appended whole, in prompt order, until SPAN_CAP_CHARS. Empty when nothing resolves.
 */
export const spanPacks = (prompt: string, run: (args: string[]) => string): string => {
  const packs: string[] = [];
  let used = 0;
  for (const name of promptIdentifiers(prompt)) {
    for (const uid of symbolUids(name, run(["find-symbol", name]))) {
      const pack = run(["pack-context", uid]).trimEnd();
      if (!pack || used + pack.length > SPAN_CAP_CHARS) continue;
      packs.push(pack);
      used += pack.length;
    }
  }
  return packs.length ? `[PIXEL:SPANS] exact source for the symbols this prompt names\n\n${packs.join("\n\n")}` : "";
};

export interface HookPlan { actions: Array<{ type: string; args: string[] }>; injected?: string }

/** Parse the pure-local looper-hook response. */
export function parseHook(raw: string): HookPlan | undefined {
  try {
    const j = JSON.parse(raw);
    if (!Array.isArray(j.actions)) return undefined;
    return { actions: j.actions, injected: j.injected };
  } catch { return undefined }
}

/** Substitute the hook's `<prompt>` placeholder with the real prompt. */
export function actionArgs(plan: HookPlan, prompt: string): string[] | undefined {
  const a = plan.actions.find(x => x?.type === "pixel" && Array.isArray(x.args));
  if (!a) return undefined;
  const args = [...a.args];
  const i = args.indexOf("<prompt>");
  if (i >= 0) args[i] = prompt;
  return args;
}

/** The brief text from `pixel brief --json`. */
export function briefText(raw: string): string {
  try {
    const j = JSON.parse(raw);
    return typeof j.brief === "string" ? j.brief : "";
  } catch { return "" }
}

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

export default function pixelBriefInject({ on, log, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const pixel = cfg.pixel || process.env.PIXEL_BIN || "pixel";
  const timeoutMs = Number(cfg.timeoutMs) || 12_000;
  effect(() => log("[pixel-brief-inject] unloaded"));

  const run = (args: string[]) => execFileSync(pixel, args, {
    encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024,
  });

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg?.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      // prompt-submit semantics: only the turn that ends in a user message.
      // Tool-result turns belong to cache-compaction, not to the brief.
      const last = body.messages[body.messages.length - 1];
      if (last?.role !== "user") return { action: "pass" };
      const prompt = lastPrompt(body);
      if (!prompt || prompt.trim().length < 4) return { action: "pass" };

      const plan = parseHook(run(["looper-hook", "--event", "prompt-submit", "--json", "--metrics", "off"]));
      if (!plan) return { action: "pass" };
      const args = actionArgs(plan, prompt);
      if (!args) return { action: "pass" };
      const brief = briefText(run(args));
      if (!brief) return { action: "pass" };

      const seen = {
        get: async <T>(k: string) => undefined as T | undefined,
        set: async <T>(_k: string, _v: T) => {},
      };
      const spans = spanPacks(prompt, run);
      const context = spans ? `${brief}\n\n${spans}` : brief;
      const r = await safeAppendContext({ body, context, key: BRIEF_KEY, seen } as any);
      if (r.injected) log("[pixel-brief-inject] injected", `chars=${brief.length}`, `boundary=${r.boundary.boundaryIndex}`, `safe=${r.safe}`);
      return r.decision;
    } catch (e) {
      log("[pixel-brief-inject] fail-open", String(e).slice(0, 180));
      return { action: "pass" };
    }
  }, "pixel-brief-inject:request");
}
