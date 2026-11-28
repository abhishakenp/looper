/**
 * Tier 1 waste cutters — both triggered by free structural signals, never by
 * prompt keywords and never by a per-turn Jev call.
 *
 * 1. Cache-miss compaction. The provider's own `cached_tokens` from the previous
 *    response says the prefix is cold. Compacting at that instant costs nothing:
 *    there is no cached prefix left to break. The compacted shape is anchored in
 *    durable state so every following request reuses the SAME prefix — that is
 *    what lets a new, smaller cache establish.
 * 2. Tool-result hash dedupe. Repeated tool results live after the cache
 *    boundary, so replacing a repeat with a reference to its first occurrence
 *    cannot change the cached prefix.
 *
 * The compaction ledger is computed (counts, roles, tool names), not prose.
 */
import crypto from "node:crypto";
import { parseBody, detectCacheBoundary } from "looper-core";

export interface CacheUsage { prompt: number; cached: number; ratio: number; ts: number }
export interface CompactAnchor {
  ledger: string;
  firstUserHash: string;
  baseline: number;
  keepRecent: number;
  dropped: number;
  at: number;
}
export interface CompactResult { body: any; stats: { dropped: number; kept: number; ledger: string } }
export interface DedupeResult { body: any; removed: number }

const sha = (s: string) => crypto.createHash("sha256").update(s).digest("hex").slice(0, 16);

/** Read prompt/cached tokens from an OpenAI-compatible SSE or JSON response. */
export function usageFrom(body: unknown): CacheUsage | undefined {
  const b = parseBody(body);
  const pick = (u: any): CacheUsage | undefined => {
    const p = Number(u?.prompt_tokens);
    const c = Number(u?.prompt_tokens_details?.cached_tokens);
    if (!Number.isFinite(p) || p <= 0 || !Number.isFinite(c)) return undefined;
    return { prompt: p, cached: c, ratio: c / p, ts: Date.now() };
  };
  if (b && (b as any).__sse) {
    let found: CacheUsage | undefined;
    for (const ch of (b as any).chunks) {
      const u = pick(ch?.usage);
      if (u) found = u; // the final usage chunk wins
    }
    return found;
  }
  if (b && typeof b === "object") return pick((b as any).usage);
  return undefined;
}

/** Free signal: the cache just collapsed on a non-trivial conversation. */
export function shouldCompact(usage: CacheUsage | undefined, cfg: Record<string, any>): boolean {
  if (!usage) return false;
  const missRatio = Number(cfg.missRatio ?? 0.25);
  const minTokens = Number(cfg.minPromptTokens ?? 20_000);
  return usage.ratio < missRatio && usage.prompt >= minTokens;
}

/**
 * Keep the stable prefix (leading system messages, first user message, computed
 * ledger) and the last `keepRecent` messages. Everything else is dropped.
 * The ledger is derived from the dropped messages — no hand-written facts.
 */
export function compactRequest(body: any, keepRecent: number, existing?: CompactAnchor): CompactResult | undefined {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  if (msgs.length <= keepRecent + 2) return undefined;
  const firstUserIdx = msgs.findIndex((m: any) => m?.role === "user");
  if (firstUserIdx < 0) return undefined;
  const systems = msgs.slice(0, firstUserIdx).filter((m: any) => m?.role === "system");
  const firstUser = msgs[firstUserIdx];
  const tail = msgs.slice(-keepRecent);
  const dropped = msgs.length - systems.length - 1 - tail.length;
  if (dropped <= 0) return undefined;

  const ledger = existing?.ledger || (() => {
    const roles: Record<string, number> = {};
    const tools: Record<string, number> = {};
    for (const m of msgs.slice(firstUserIdx + 1, msgs.length - keepRecent)) {
      roles[m?.role || "?"] = (roles[m?.role || "?"] || 0) + 1;
      for (const tc of m?.tool_calls || []) {
        const n = String(tc?.function?.name || "?");
        tools[n] = (tools[n] || 0) + 1;
      }
    }
    return `[looper:compacted dropped=${dropped} roles=${JSON.stringify(roles)} tools=${JSON.stringify(tools)}]`;
  })();

  const out = {
    ...body,
    messages: [...systems, firstUser, { role: "system", content: ledger }, ...tail],
  };
  return { body: out, stats: { dropped, kept: out.messages.length, ledger } };
}

/** Replace a repeated tool result with a reference to its first occurrence. */
export function dedupeToolResults(body: any, fromIndex: number): DedupeResult {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const seen = new Map<string, number>();
  let removed = 0;
  const out = msgs.map((m: any, i: number) => {
    if (m?.role !== "tool") return m;
    if (i < fromIndex) {
      const k = sha(typeof m.content === "string" ? m.content : JSON.stringify(m.content || ""));
      if (!seen.has(k)) seen.set(k, i);
      return m;
    }
    const raw = typeof m.content === "string" ? m.content : JSON.stringify(m.content || "");
    if (!raw) return m;
    const k = sha(raw);
    if (!seen.has(k)) { seen.set(k, i); return m; }
    removed++;
    return { ...m, content: `[looper:dedup ref=${seen.get(k)}]` };
  });
  return { body: { ...body, messages: out }, removed };
}

export default function cacheCompaction({ on, log, state, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const keepRecent = Number(cfg.keepRecent ?? 20);
  const dedupe = cfg.dedupeToolResults !== false;
  const compactEnabled = cfg.compact !== false;
  effect(() => log("[cache-compaction] unloaded"));

  const sessionKey = (msg: any) => {
    const h = msg?.req?.headers || {};
    const sid = h["x-opencode-session-id"] || h["x-session-id"];
    if (sid) return `cache:${sid}`;
    const b = parseBody(msg?.req?.body);
    const u = Array.isArray(b?.messages) ? b.messages.find((m: any) => m?.role === "user") : undefined;
    return `cache:${sha(u ? String(u.content || "") : "none")}`;
  };

  on("response", async (msg: any) => {
    try {
      const u = usageFrom(msg?.res?.body);
      if (u) await state.set(sessionKey(msg) + ":usage", u);
    } catch {}
    return { action: "pass" };
  }, "cache-compaction:usage");

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg?.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      const key = sessionKey(msg);
      const usage: CacheUsage | undefined = await state.get(key + ":usage");
      const anchor: CompactAnchor | undefined = await state.get(key + ":anchor");

      let next = body;
      // Re-anchor only on a NEW collapse substantially larger than the last one.
      if (compactEnabled && shouldCompact(usage, cfg) && (!anchor || usage.prompt > anchor.baseline * 2)) {
        const c = compactRequest(body, keepRecent);
        if (c) {
          next = c.body;
          await state.set(key + ":anchor", {
            ledger: c.stats.ledger,
            firstUserHash: sha(String(body.messages.find((m: any) => m?.role === "user")?.content || "")),
            baseline: usage.prompt,
            keepRecent,
            dropped: c.stats.dropped,
            at: Date.now(),
          } as CompactAnchor);
          log("[cache-compaction] compacted", `dropped=${c.stats.dropped}`, `prompt=${usage.prompt}`, `ratio=${usage.ratio.toFixed(3)}`);
        }
      } else if (compactEnabled && anchor) {
        const c = compactRequest(body, keepRecent, anchor);
        if (c) next = c.body;
      }

      // Dedupe only after the retained prefix — a cache miss makes this free too.
      if (dedupe) {
        // Everything before the ledger is the stable prefix; dedupe only after it.
        const ledgerIdx = Array.isArray(next.messages)
          ? next.messages.findIndex((m: any) => typeof m?.content === "string" && m.content.startsWith("[looper:compacted"))
          : -1;
        // Without an anchor, never touch the provider's cached prefix.
        const boundary = ledgerIdx >= 0
          ? ledgerIdx + 1
          : detectCacheBoundary(next).boundaryIndex;
        const d = dedupeToolResults(next, boundary);
        if (d.removed) {
          next = d.body;
          log("[cache-compaction] deduped tool results", `removed=${d.removed}`);
        }
      }

      if (next === body) return { action: "pass" };
      return { action: "mutate", request: { body: JSON.stringify(next) } };
    } catch (e) {
      log("[cache-compaction] fail-open", String(e).slice(0, 160));
      return { action: "pass" };
    }
  }, "cache-compaction:mutate");
}
