/**
 * Tier 1 waste cutters — both triggered by free structural signals, never by
 * prompt keywords and never by a per-turn LLM call.
 *
 * 1. Cache-miss compaction. The provider's own `cached_tokens` from the previous
 *    response says the prefix is cold. Compacting at that instant costs nothing:
 *    there is no cached prefix left to break. A snapshot of the compacted
 *    messages is anchored in durable state, so every following request reuses
 *    the SAME prefix — that is what lets a new, smaller cache establish.
 *
 *    Fast path (default): fast-jev-compaction scoring every tool call/result
 *    through `pixel classify` — a ~25k-token fitted state, yes/no keep/drop
 *    probabilities, and ALL remaining text verbatim. No LLM summarization.
 *    Fallback: bounded blunt compaction when classify fails or saves too little.
 *
 * 2. Tool-result hash dedupe on the tail only, gated on the cache boundary.
 */
import crypto from "node:crypto";
import { compact, collectToolCalls, reductionRatio } from "fast-jev-compaction";
import { parseBody, detectCacheBoundary } from "looper-core";
import { PixelClassifyAsker } from "./pixel-classify-asker.js";
import { toPackageMessages, fromPackageMessages } from "./openai-compact-adapter.js";

export interface CacheUsage { prompt: number; cached: number; ratio: number; ts: number }
export interface CompactAnchor {
  kind: "fast" | "blunt";
  ledger: string;
  messages?: any[];
  originalCount?: number;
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
      if (u) found = u;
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

/** Bounded blunt fallback — keeps a stable prefix and the newest messages. */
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
  const out = { ...body, messages: [...systems, firstUser, { role: "system", content: ledger }, ...tail] };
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

/** Score every tool call/result with pixel classify; keep all other text verbatim. */
export async function fastCompact(body: any, cfg: Record<string, any>, log: (...a: any[]) => void): Promise<{ body: any; reduction: number; stats: any } | undefined> {
  const packed = toPackageMessages(body.messages);
  const resultHeads = new Map<string, string>();
  for (const c of collectToolCalls(packed.messages, Number(cfg.preserveRecentMessages ?? 6))) {
    const msg = body.messages.find((m: any) => m?.role === "tool" && m.tool_call_id === c.tool_use_id);
    if (msg) resultHeads.set(c.id, String(msg.content || "").slice(0, Number(cfg.resultExcerptChars ?? 300)));
  }
  const asker = cfg.asker || new PixelClassifyAsker({
    pixel: cfg.pixel || process.env.PIXEL_BIN || "pixel",
    remotePreset: cfg.classifyPreset ?? "jev",
    timeoutMs: Number(cfg.classifyTimeoutMs) || 90_000,
    concurrency: Number(cfg.classifyConcurrency) || 4,
    resultHeads,
    log,
  });
  const result = await compact(packed.messages, asker, {
    keepThreshold: Number(cfg.keepThreshold ?? 0.5),
    preserveRecentMessages: Number(cfg.preserveRecentMessages ?? 6),
    maxStateTokens: Number(cfg.maxStateTokens ?? 25_000),
    maxRequestTokens: Number(cfg.maxRequestTokens ?? 30_000),
    truncateHeadChars: Number(cfg.truncateHeadChars ?? 300),
  });
  const reduction = reductionRatio(result);
  if (reduction < Number(cfg.minReduction ?? 0.1)) return undefined;
  return { body: { ...body, messages: fromPackageMessages(packed, result.messages) }, reduction, stats: result.stats };
}

export default function cacheCompaction({ on, log, state, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const keepRecent = Number(cfg.keepRecent ?? 20);
  const dedupe = cfg.dedupeToolResults !== false;
  const compactEnabled = cfg.compact !== false;
  const useFast = cfg.fast !== false;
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
      let anchor: CompactAnchor | undefined = await state.get(key + ":anchor");

      // A shorter history means a new task/session — drop the stale anchor.
      if (anchor && body.messages.length < (anchor.originalCount ?? 0)) {
        await state.set(key + ":anchor", undefined);
        anchor = undefined;
      }

      let next = body;
      if (compactEnabled && shouldCompact(usage, cfg) && (!anchor || usage.prompt > anchor.baseline * 2)) {
        let made = false;
        if (useFast) {
          try {
            const f = await fastCompact(body, cfg, log);
            if (f) {
              next = f.body;
              await state.set(key + ":anchor", {
                kind: "fast", messages: f.body.messages, originalCount: body.messages.length,
                firstUserHash: sha(String(body.messages.find((m: any) => m?.role === "user")?.content || "")),
                baseline: usage.prompt, keepRecent, dropped: body.messages.length - f.body.messages.length, at: Date.now(),
              } as CompactAnchor);
              log("[cache-compaction] fast compacted", `reduction=${f.reduction.toFixed(3)}`, `requests=${f.stats.requests}`, `stateTokens=${f.stats.stateTokens}`);
              made = true;
            }
          } catch (e) { log("[cache-compaction] fast compact failed, using blunt fallback", String(e).slice(0, 200)); }
        }
        if (!made) {
          const c = compactRequest(body, keepRecent);
          if (c) {
            next = c.body;
            await state.set(key + ":anchor", {
              kind: "blunt", ledger: c.stats.ledger,
              firstUserHash: sha(String(body.messages.find((m: any) => m?.role === "user")?.content || "")),
              baseline: usage.prompt, keepRecent, dropped: c.stats.dropped, at: Date.now(),
            } as CompactAnchor);
            log("[cache-compaction] blunt compacted", `dropped=${c.stats.dropped}`, `prompt=${usage.prompt}`);
          }
        }
      } else if (compactEnabled && anchor?.kind === "blunt") {
        const c = compactRequest(body, keepRecent, anchor);
        if (c) next = c.body;
      } else if (compactEnabled && anchor?.kind === "fast" && anchor.messages && anchor.originalCount !== undefined) {
        // Reuse the compacted prefix verbatim; append only NEW harness messages.
        const tail = body.messages.slice(anchor.originalCount);
        next = { ...body, messages: [...anchor.messages, ...tail] };
      }

      if (dedupe) {
        const ledgerIdx = Array.isArray(next.messages)
          ? next.messages.findIndex((m: any) => typeof m?.content === "string" && m.content.startsWith("[looper:compacted"))
          : -1;
        const boundary = ledgerIdx >= 0
          ? ledgerIdx + 1
          : (anchor?.kind === "fast" && anchor.messages ? anchor.messages.length : detectCacheBoundary(next).boundaryIndex);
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
