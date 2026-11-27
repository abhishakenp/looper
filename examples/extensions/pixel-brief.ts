/**
 * Pixel coverage brief — user-side use of `pixel classify`.
 *
 * No decision client in looper core: the `classify --jsonl` call below is a
 * plain pixel CLI invocation owned by this extension and disposed on reload.
 * The hard deadline keeps a stuck pixel child from stalling a proxy hook.
 *
 *  - Internal verdict goes response-only (UI tag, stripped next request).
 *  - The brief the LLM needs goes request+response, after the cache boundary.
 *  - ctx.memo dedupes by exact hash; failures are never memoised.
 */
import { parseBody, augment, WarmProcess } from "looper-core";

export const VERDICT_KEY = "pixel-brief-verdict";
export const BRIEF_KEY = "pixel-brief-context";
export const DEFAULT_BRIEF = "[looper brief] Cover the missing parts of the task explicitly before answering.";

export interface CoverageVerdict {
  via: "pixel" | "unavailable" | "deadline";
  winner?: string;
  probabilities: Record<string, number>;
}

export function textHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export async function withDeadline<T>(p: Promise<T>, ms: number, fallback: T): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<T>((_r, reject) => { timer = setTimeout(() => reject(new Error("deadline")), Math.max(1, ms)); timer.unref?.(); })]);
  } catch { return fallback; } finally { if (timer) clearTimeout(timer); }
}

export function coverageGate(verdict: CoverageVerdict, threshold = 0.6): boolean {
  const p = verdict.probabilities?.covered ?? 0;
  return Number.isFinite(p) && p >= threshold;
}

/** One pixel classify --jsonl child, owned by this extension. */
function pixelDecider(cfg: Record<string, any>, log: (...a: any[]) => void) {
  const child = new WarmProcess({
    cmd: cfg.pixel || "pixel",
    args: ["classify", "--jsonl", "--metrics", "off", "--remote-preset", cfg.preset || "jev"],
    timeoutMs: Number(cfg.timeoutMs) || 1500,
    rawLine: true,
    log: (m) => log("[pixel:classify]", m),
  });
  return {
    async decide(text: string, context: string, labels: string[], criteria: Record<string, string>) {
      const line = await child.request(JSON.stringify({ text, context, labels, criteria }));
      const out = JSON.parse(line);
      if (!out.ok) throw new Error(out.error || "pixel classify refused");
      return { winner: out.predicted as string | undefined, probabilities: out.probs || {} };
    },
    close() { child.close(); },
  };
}

export default function pixelBrief({ on, log, state, memo, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const deadlineMs = Number(cfg.deadlineMs) || 2500;
  const threshold = Number(cfg.coverageThreshold ?? 0.6);
  const maxChars = Number(cfg.maxChars) || 2000;
  const brief = typeof cfg.brief === "string" && cfg.brief.trim() ? cfg.brief : DEFAULT_BRIEF;
  const seen = { get: <T>(k: string) => state.get<T>(k), set: <T>(k: string, v: T) => state.set(k, v) };
  const decider = pixelDecider(cfg, log);
  effect(() => { decider.close(); log("[pixel-brief] unloaded"); });

  on("response", async (msg: any) => {
    let verdict: CoverageVerdict = { via: "unavailable", probabilities: {} };
    try {
      const raw = typeof msg.res?.body === "string" ? msg.res.body : JSON.stringify(msg.res?.body || "");
      const text = raw.slice(0, maxChars);
      if (!text || text === "{}") return { action: "pass" };
      verdict = await withDeadline(
        memo(`pixel-brief:coverage:${textHash(text)}`, async () => {
          const out = await decider.decide(text,
            "Does this response fully cover the task it was asked to do? Judge the visible text only.",
            ["covered", "partial", "missing"],
            { covered: "answers the whole task with concrete evidence", partial: "answers some", missing: "does not answer" });
          return { via: "pixel" as const, winner: out.winner, probabilities: out.probabilities };
        }), deadlineMs, { via: "deadline" as const, probabilities: {} });
      const covered = coverageGate(verdict, threshold);
      log("[pixel-brief] verdict", verdict.via, verdict.winner || "none", `gate=${covered ? "pass" : "open"}`);
      const internal = await augment({ requestBody: {}, responseBody: msg.res?.body,
        text: `[pixel-brief] coverage=${verdict.winner || "unknown"} via=${verdict.via}`, key: VERDICT_KEY, channel: "response-only" });
      await state.set("pixel-brief:pending", covered ? null : { text: brief });
      if (!covered) {
        const echo = await augment({ requestBody: {}, responseBody: internal.response?.response?.body ?? msg.res?.body,
          text: brief, key: BRIEF_KEY, channel: "response-only" });
        return echo.response || internal.response || { action: "pass" };
      }
      return internal.response || { action: "pass" };
    } catch (e) { log("[pixel-brief] fail-open", String(e).slice(0, 200)); return { action: "pass" }; }
  }, "pixel-brief:coverage");

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      const pending: any = await state.get("pixel-brief:pending");
      if (!pending?.text) return { action: "pass" };
      const r = await augment({ requestBody: body, text: pending.text, key: BRIEF_KEY, channel: "request+response", seen });
      if (r.channelsApplied.includes("request+response")) { log("[pixel-brief] injected request+response"); await state.set("pixel-brief:pending", null); }
      return r.request;
    } catch (e) { log("[pixel-brief] request fail-open", String(e).slice(0, 200)); return { action: "pass" }; }
  }, "pixel-brief:inject");
}
