/**
 * Threshold tuning from REAL pixel classify (Jev) probabilities.
 * Collects the noul distribution over several captured turns, counts how many
 * calls/results would drop at each threshold, and blind-checks dropped results
 * against later user/assistant text in the same request.
 */
import fs from "node:fs";
import { compact, collectToolCalls, type JevState, type JevQuestions } from "fast-jev-compaction";
import { PixelClassifyAsker } from "../examples/extensions/pixel-classify-asker.js";
import { toPackageMessages } from "../examples/extensions/openai-compact-adapter.js";

const cfg = fs.readFileSync(process.env.HOME + "/.config/fish/config.fish", "utf8");
const keyMatch = cfg.match(/set -gx TYPESAFE_API_KEY\s+["\x27]?([^"\x27\s]+)/);
if (!keyMatch) throw new Error("TYPESAFE_API_KEY not found");
process.env.TYPESAFE_API_KEY = keyMatch[1];

const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const requests: any[] = [];
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue }
  const m = o.msg; if (!m || m.t !== "request") continue;
  const sid = m.req?.headers?.["x-opencode-session-id"];
  if (sid !== "ses_e0b840ff1ffe7hJKJ1ERFDSTb6") continue;
  let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
  const n = b.messages?.length || 0;
  if (n >= 40 && n <= 360 && (b.messages || []).some((x: any) => x?.role === "tool")) {
    requests.push({ id: m.id, ts: o.ts || 0, body: b });
  }
}
requests.sort((a, b) => a.ts - b.ts);
// Spread across the session: early, middle, late.
const picks = [requests[Math.floor(requests.length * 0.2)], requests[Math.floor(requests.length * 0.6)], requests[Math.floor(requests.length * 0.9)]].filter(Boolean);

const THRESHOLDS = [0.3, 0.4, 0.5, 0.6, 0.7];
const allProbs: number[] = [];
const perThreshold: Record<string, { drop: number; keep: number; referenced: number }> = Object.fromEntries(THRESHOLDS.map(t => [String(t), { drop: 0, keep: 0, referenced: 0 }]));
const blind = { checked: 0, referenced: 0, examples: [] as string[] };

for (const pick of picks) {
  const packed = toPackageMessages(pick.body.messages);
  const answers: Record<string, number> = {};
  const heads = new Map<string, string>();
  for (const c of collectToolCalls(packed.messages, 6)) {
    const tm = pick.body.messages.find((x: any) => x?.role === "tool" && x.tool_call_id === c.tool_use_id);
    if (tm) heads.set(c.id, String(tm.content || "").slice(0, 300));
  }
  const real = new PixelClassifyAsker({ remotePreset: "jev", timeoutMs: 60_000, concurrency: 8, resultHeads: heads } as any);
  const recorder = {
    ask: async (state: JevState, questions: JevQuestions) => {
      const res = await real.ask(state, questions);
      for (const [id, a] of Object.entries(res.answers || {})) {
        if ((a as any).type === "noul") answers[id] = (a as any).noul;
      }
      return res;
    },
  };
  await compact(packed.messages, recorder as any, { keepThreshold: 0.5, preserveRecentMessages: 6 });
  for (const p of Object.values(answers)) allProbs.push(p);

  const calls = collectToolCalls(packed.messages, 6).filter(c => !c.pinned);
  for (const c of calls) {
    const cp = answers[`call_${c.id}`] ?? 1;
    const rp = answers[`result_${c.id}`] ?? 1;
    const toolMsg = pick.body.messages.find((x: any) => x?.role === "tool" && x.tool_call_id === c.tool_use_id);
    const result = String(toolMsg?.content || "").slice(0, 600);
    const tokens = new Set<string>();
    for (const m of result.match(/\/[\w./-]{12,}/g) || []) tokens.add(m);
    for (const m of result.match(/\b[A-Za-z_][A-Za-z0-9_]{9,}\b/g) || []) tokens.add(m);
    const later = pick.body.messages.slice(c.resultIndex + 1)
      .filter((x: any) => x?.role === "user" || x?.role === "assistant")
      .map((x: any) => typeof x.content === "string" ? x.content : JSON.stringify(x.content || "")).join("\n");
    const hits = [...tokens].filter(t => later.includes(t));
    for (const t of THRESHOLDS) {
      const drop = rp < t && cp < t;
      perThreshold[String(t)][drop ? "drop" : "keep"]++;
      if (drop && hits.length) perThreshold[String(t)].referenced++;
    }
    if (rp < 0.5 && cp < 0.5) {
      blind.checked++;
      if (hits.length) {
        blind.referenced++;
        if (blind.examples.length < 5) blind.examples.push(`t${c.id} ${c.tool}: ${hits.slice(0, 2).join(", ")}`);
      }
    }
  }
}

const sorted = [...allProbs].sort((a, b) => a - b);
const q = (p: number) => sorted[Math.floor(sorted.length * p)];
const buckets: Record<string, number> = {};
for (const p of sorted) {
  const k = (Math.floor(p * 10) / 10).toFixed(1);
  buckets[k] = (buckets[k] || 0) + 1;
}
console.log(JSON.stringify({
  sampled_requests: picks.map(p => ({ id: p.id, messages: p.body.messages.length })),
  noul_answers: allProbs.length,
  distribution: { min: sorted[0], p10: q(0.1), p25: q(0.25), p50: q(0.5), p75: q(0.75), p90: q(0.9), max: sorted[sorted.length - 1] },
  buckets,
  decisions_by_threshold: perThreshold,
  blind_check_dropped_results: blind,
}, null, 2));
