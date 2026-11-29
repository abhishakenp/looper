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
import { parseBody, detectCacheBoundary, verifyCacheSafe } from "looper-core";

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
 * Source for every prompt identifier, in prompt order, until SPAN_CAP_CHARS:
 * - a symbol that resolves exactly -> its whole pack (`pack-context`);
 * - no symbol (top-level code, config keys) -> text windows around each hit
 *   (`search-content -F --context`), so the code is shown, not silently absent;
 * - no hit at all -> an explicit NOT FOUND line. Silence read as "not in the code".
 */
export const SPAN_CONTEXT_LINES = 8;
export const spanPacks = (prompt: string, run: (args: string[]) => string): string => {
  const parts: string[] = [];
  let used = 0;
  const add = (text: string) => {
    if (!text || used + text.length > SPAN_CAP_CHARS) return;
    parts.push(text);
    used += text.length;
  };
  for (const name of promptIdentifiers(prompt)) {
    const uids = symbolUids(name, run(["find-symbol", name]));
    if (uids.length) {
      for (const uid of uids) add(run(["pack-context", uid]).trimEnd());
      continue;
    }
    const hits = run(["search-content", "-F", name, "--context", String(SPAN_CONTEXT_LINES), "--limit", "40"]).trimEnd();
    add(hits ? `[search ${name}]\n${hits}` : `[search ${name}] NOT FOUND in the index`);
  }
  return parts.length ? `[PIXEL:SPANS] exact source for the identifiers this prompt names\n\n${parts.join("\n\n")}` : "";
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

/**
 * The prompt the user typed: the last non-empty text block of the last user
 * message. Harnesses put system reminders in earlier blocks of that message.
 * A tool-result turn is not a prompt, even though its user message still carries
 * reminder text: it yields "". Injecting there re-sent the brief every tool round
 * and stalled the run (captured: 2 injections, 3 tool calls, then hang).
 */
export const lastPrompt = (body: any): string => {
  const user = [...(Array.isArray(body?.messages) ? body.messages : [])].reverse().find((m: any) => m?.role === "user");
  if (Array.isArray(user?.content) && user.content.some((p: any) => p?.type === "tool_result")) return "";
  const texts: string[] = typeof user?.content === "string"
    ? [user.content]
    : (Array.isArray(user?.content) ? user.content : []).map((p: any) => p?.text);
  return texts.filter((t): t is string => typeof t === "string" && t.trim().length > 0).at(-1) ?? "";
};

/**
 * The injected brief as a NEW trailing message. Appending a message never changes
 * the cached prefix, so the cache check holds for any role/format; the role is
 * config (`cfg.role`), tested rather than assumed.
 */
export const briefMessage = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });

export default function pixelBriefInject({ on, log, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const pixel = cfg.pixel || process.env.PIXEL_BIN || "pixel";
  const timeoutMs = Number(cfg.timeoutMs) || 12_000;
  effect(() => log("[pixel-brief-inject] unloaded"));

  const run = (args: string[]) => execFileSync(pixel, args, {
    encoding: "utf8", timeout: timeoutMs, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 4 * 1024 * 1024,
  });
  // One brief per prompt. The harness never stores what the proxy injected, so the
  // prompt re-appears in later requests of the same turn; the tag check can't see it.
  const briefed = new Set<string>();

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg?.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      // prompt-submit semantics: a turn that carries typed text. Tool-result turns have none.
      const prompt = lastPrompt(body);
      if (!prompt || prompt.trim().length < 4 || briefed.has(prompt)) return { action: "pass" };

      const plan = parseHook(run(["looper-hook", "--event", "prompt-submit", "--json", "--metrics", "off"]));
      if (!plan) return { action: "pass" };
      const args = actionArgs(plan, prompt);
      if (!args) return { action: "pass" };
      const brief = briefText(run(args));
      if (!brief) return { action: "pass" };

      const spans = spanPacks(prompt, run);
      const context = spans ? `${brief}\n\n${spans}` : brief;
      const tag = `<looper:${BRIEF_KEY}>`;
      if (JSON.stringify(body.messages).includes(tag)) return { action: "pass" };
      const block = `${tag}\n${context}\n</looper:${BRIEF_KEY}>`;
      // The API rejects a system message that is not followed by an assistant turn
      // (captured: [user, system, user] -> 400). The ack turn is synthetic; it is
      // appended after the cached prefix, so the prefix bytes are unchanged.
      const ack = { role: "assistant", content: [{ type: "text", text: cfg.ack ?? "Noted." }] };
      const candidate = { ...body, messages: [...body.messages, ack, briefMessage(cfg.role ?? "user", block)] };
      if (!verifyCacheSafe(detectCacheBoundary(body), candidate)) return { action: "pass" };
      briefed.add(prompt);
      log("[pixel-brief-inject] injected", `role=${cfg.role ?? "user"}`, `chars=${context.length}`);
      return { action: "mutate", request: { body: JSON.stringify(candidate) } } as any;
    } catch (e) {
      log("[pixel-brief-inject] fail-open", String(e).slice(0, 180));
      return { action: "pass" };
    }
  }, "pixel-brief-inject:request");
}
