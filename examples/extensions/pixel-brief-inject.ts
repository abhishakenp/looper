/**
 * Pixel context injection for the model's request — the context-engineering layer.
 *
 * For each user turn (a request whose last user message carries typed text), the
 * extension gathers pixel evidence in parallel (Promise.all) and appends ONE block
 * after the cache boundary:
 *   brief (pixel looper-hook -> pixel brief --json)
 *   + exact source for prompt identifiers (find-symbol / pack-context / search-content)
 *   + chained retrieval (search-meaning -> list-signatures on its files;
 *     search-history; git status).
 * The block ends with the user's request verbatim, so the model sees the request last.
 *
 * Every later request of the SAME turn (tool-result rounds) re-sends the identical
 * block: Claude Code rebuilds each request from its own history, which never holds
 * the proxy's insertion, so a once-only injection vanishes after the first tool call.
 */
import { execFile } from "node:child_process";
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

export type Run = (args: string[]) => Promise<string>;

/**
 * Source for every prompt identifier, in parallel, then assembled in prompt order
 * until SPAN_CAP_CHARS:
 * - a symbol that resolves exactly -> its whole pack (`pack-context`);
 * - no symbol (top-level code, config keys) -> text windows around each hit
 *   (`search-content -F --context`);
 * - no hit at all -> an explicit NOT FOUND line.
 */
export const SPAN_CONTEXT_LINES = 8;
export const spanPacks = async (prompt: string, run: Run): Promise<string> => {
  const names = promptIdentifiers(prompt);
  const perName = await Promise.all(names.map(async name => {
    const uids = symbolUids(name, await run(["find-symbol", name]));
    if (uids.length) {
      const packs = await Promise.all(uids.map(uid => run(["pack-context", uid])));
      return packs.map(p => p.trimEnd()).filter(Boolean);
    }
    const hits = (await run(["search-content", "-F", name, "--context", String(SPAN_CONTEXT_LINES), "--limit", "40"])).trimEnd();
    return [hits ? `[search ${name}]\n${hits}` : `[search ${name}] NOT FOUND in the index`];
  }));
  const parts: string[] = [];
  let used = 0;
  for (const text of perName.flat()) {
    if (!text || used + text.length > SPAN_CAP_CHARS) continue;
    parts.push(text);
    used += text.length;
  }
  return parts.length ? `[PIXEL:SPANS] exact source for the identifiers this prompt names\n\n${parts.join("\n\n")}` : "";
};

/** Uniform retrieval, no routing: the same chain runs for every prompt. */
export const RETRIEVAL_HOPS = 3;
export const RETRIEVAL_CAP_CHARS = 8_000;

/** File paths from `pixel search-meaning` hit rows: `  n. RRF x  cosine y  path : "..."`. */
export const meaningFiles = (out: string): string[] =>
  [...new Set(out.split("\n").map(l => l.match(/^\s*\d+\.\s+RRF [\d.]+\s+cosine [\d.]+\s+(\S+)\s+:/)?.[1]).filter((p): p is string => !!p))];

/** Commit rows from `pixel search-history`: `sha date subject`. */
export const historyRows = (out: string): string[] =>
  out.split("\n").filter(l => /^[0-9a-f]{7,}\s+\d{4}-\d{2}-\d{2}\s/.test(l));

/**
 * Chained retrieval: hop 1 = meaning search over the prompt, and independently
 * history + working-tree state; hop 2 = skeletons of hop 1's files, in parallel.
 * Each section is capped to its own budget, bounded by RETRIEVAL_CAP_CHARS.
 */
export const retrievalPack = async (prompt: string, run: Run, git: (args: string[]) => Promise<string>): Promise<string> => {
  const [meaning, historyOut, status] = await Promise.all([
    run(["search-meaning", prompt, "--limit", "8"]),
    run(["search-history", prompt, "--limit", "6"]),
    git(["status", "--short"]),
  ]);
  const files = meaningFiles(meaning).slice(0, RETRIEVAL_HOPS);
  const signatures = await Promise.all(files.map(f => run(["list-signatures", f])));
  const sections: Array<[string, string, number]> = [
    ["search-meaning", meaning, 2_000],
    ...files.map((f, i): [string, string, number] => [`signatures ${f}`, signatures[i], 1_500]),
    ["search-history", historyRows(historyOut).join("\n"), 1_200],
    ["git status", status, 800],
  ];
  const parts: string[] = [];
  let used = 0;
  for (const [title, body, own] of sections) {
    const left = Math.min(own, RETRIEVAL_CAP_CHARS - used);
    const text = body.trimEnd().slice(0, Math.max(0, left));
    if (!text) continue;
    parts.push(`[${title}]\n${text}`);
    used += text.length;
  }
  return parts.length ? `[PIXEL:RETRIEVAL] uniform retrieval for this prompt\n\n${parts.join("\n\n")}` : "";
};

/**
 * Past-conversation memory: `pixel recall context` over every indexed transcript on the
 * machine, token-budgeted (1000 tokens = about 4 KB measured). Credential-shaped strings
 * are masked before anything reaches the model.
 */
export const MEMORY_BUDGET_TOKENS = 1000;
export const redactSecrets = (s: string): string =>
  s
    .replace(/(sk-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|oat01-[A-Za-z0-9_-]{8,})/g, "<redacted>")
    .replace(/(--?(?:token|password|secret|key|api[-_]?key)[=\s]+)\S+/gi, "$1<redacted>");
export const memoryPack = async (prompt: string, run: Run): Promise<string> => {
  const out = redactSecrets((await run(["recall", "context", prompt, "--budget", String(MEMORY_BUDGET_TOKENS)])).trimEnd());
  return out ? `[PIXEL:MEMORY] past conversations relevant to this prompt (machine-wide, budgeted)\n${out}` : "";
};

/**
 * Live machine state (`pixel live`, read-only ps/lsof/launchctl), added only when the
 * prompt is about running things: a deterministic pattern decides, configurable via
 * cfg.livePattern. Capped so a process list cannot flood the block.
 */
export const LIVE_PATTERN = "\\b(process(es)?|ports?|listen(ing)?|services?|daemons?|launchd|memory|ram|cpu|resources?|running|duplicates?|zombies?|leaks?)\\b";
export const LIVE_CAP_CHARS = 4_000;
export const LIVE_HINT = "[PIXEL:LIVE] this prompt is about running machine state. Read-only tool: `pixel live processes|ports|services [--filter <regex>] [--limit N]` returns the live snapshot as JSON.";
export const livePack = async (prompt: string, run: Run, pattern: string = LIVE_PATTERN, mode: "data" | "hint" = "data"): Promise<string> => {
  if (!new RegExp(pattern, "i").test(prompt)) return "";
  if (mode === "hint") return LIVE_HINT;
  const out = (await run(["live", "all", "--limit", "8"])).trimEnd().slice(0, LIVE_CAP_CHARS);
  return out ? `[PIXEL:LIVE] live machine state, read-only snapshot\n${out}` : "";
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
 * A tool-result turn is not a new prompt; it yields "" and reuses the turn's block.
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
 * The injected block as a NEW trailing message. Appending a message never changes
 * the cached prefix, so the cache check holds for any role/format; the role is
 * config (`cfg.role`), tested rather than assumed.
 */
export const briefMessage = (role: string, text: string) => ({ role, content: [{ type: "text", text }] });

/** The block the model reads: evidence first, the user's request verbatim last. */
export const turnBlock = (context: string, prompt: string): string =>
  `<looper:${BRIEF_KEY}>\n${context}\n</looper:${BRIEF_KEY}>\n\nRequest: ${prompt}`;

export default function pixelBriefInject({ on, log, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const pixel = cfg.pixel || process.env.PIXEL_BIN || "pixel";
  const timeoutMs = Number(cfg.timeoutMs) || 12_000;
  effect(() => log("[pixel-brief-inject] unloaded"));

  // Failures must say why, and stdin is closed at once: pixel waits for EOF on an open
  // stdin and hangs until the timeout (measured: 12009 ms open vs 62 ms closed).
  const exec = (bin: string, args: string[], timeout: number) => new Promise<string>((resolve, reject) => {
    const child = execFile(bin, args, { encoding: "utf8", timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      const why = err.killed ? `timeout ${timeout}ms` : `exit ${(err as any).code ?? (err as any).signal}`;
      reject(new Error(`${bin} ${args[0]} ${why}: ${String(stderr || err.message).trim().slice(0, 300)}`));
    });
    child.stdin?.end();
  });
  const run: Run = args => exec(pixel, args, timeoutMs);
  // Retrieval runs cold embeddings and history indexes on first use: allow longer.
  const runSlow: Run = args => exec(pixel, args, Number(cfg.retrievalTimeoutMs) || 60_000);
  const git = (args: string[]) => exec("git", args, timeoutMs);

  // The current turn: its prompt and the block every request of that turn carries.
  let turn: { prompt: string; block: string } | undefined;

  const buildBlock = async (prompt: string): Promise<string | undefined> => {
    const plan = parseHook(await run(["looper-hook", "--event", "prompt-submit", "--json", "--metrics", "off"]));
    const args = plan && actionArgs(plan, prompt);
    if (!args) { log("[pixel-brief-inject] no brief action", `plan=${!!plan}`); return undefined; }
    // `pixel brief` has an internal 750 ms deadline and returns brief: null when it
    // misses it. That happens under concurrent load (measured 0/10 with three other
    // pixel calls running; 10/10 alone). So the brief is optional, and the parts with
    // no deadline (spans, retrieval, history, git) carry the block.
    const [brief, spans, retrieval, memory, live] = await Promise.all([
      run(args).then(briefText).catch(() => ""),
      // Each section fails alone: one pixel error must not drop the whole block.
      spanPacks(prompt, run).catch(e => { log("[pixel-brief-inject] spans failed", String(e).slice(0, 180)); return ""; }),
      cfg.retrieval === false ? Promise.resolve("") : retrievalPack(prompt, runSlow, git).catch(e => { log("[pixel-brief-inject] retrieval failed", String(e).slice(0, 180)); return ""; }),
      cfg.memory === false ? Promise.resolve("") : memoryPack(prompt, runSlow).catch(() => ""),
      cfg.live === true ? livePack(prompt, run, cfg.livePattern ?? LIVE_PATTERN, cfg.liveMode ?? "data").catch(() => "") : Promise.resolve(""),
    ]);
    if (!brief) log("[pixel-brief-inject] brief null (deadline)", `spans=${spans.length}`, `retrieval=${retrieval.length}`, `memory=${memory.length}`);
    const context = [brief, spans, retrieval, memory, live].filter(Boolean).join("\n\n");
    if (!context) { log("[pixel-brief-inject] no context from pixel", `prompt=${prompt.slice(0, 40)}`); return undefined; }
    return turnBlock(context, prompt);
  };

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg?.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      const typed = lastPrompt(body);
      if (typed && typed.trim().length >= 4 && turn?.prompt !== typed) {
        const block = await buildBlock(typed);
        if (!block) { turn = undefined; return { action: "pass" }; }
        turn = { prompt: typed, block };
      }
      if (!turn) return { action: "pass" };
      // Claude Code never stores the injection, so the tag check can only guard the
      // single request it is sent on.
      if (JSON.stringify(body.messages).includes(`<looper:${BRIEF_KEY}>`)) return { action: "pass" };
      // The API rejects a system message that is not followed by an assistant turn
      // (captured: [user, system, user] -> 400). The ack turn is synthetic; it is
      // appended after the cached prefix, so the prefix bytes are unchanged.
      const ack = { role: "assistant", content: [{ type: "text", text: cfg.ack ?? "Noted." }] };
      const candidate = { ...body, messages: [...body.messages, ack, briefMessage(cfg.role ?? "user", turn.block)] };
      if (!verifyCacheSafe(detectCacheBoundary(body), candidate)) return { action: "pass" };
      log("[pixel-brief-inject] injected", `role=${cfg.role ?? "user"}`, `chars=${turn.block.length}`, `turnRequest=${typed ? "new" : "reused"}`);
      return { action: "mutate", request: { body: JSON.stringify(candidate) } } as any;
    } catch (e) {
      log("[pixel-brief-inject] fail-open", String(e).slice(0, 180));
      return { action: "pass" };
    }
  }, "pixel-brief-inject:request");
}
