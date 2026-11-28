/**
 * LIVE fast-compaction replay — real `pixel classify` via the Jev preset.
 * No fake asker. Reads TYPESAFE_API_KEY from fish config into the subprocess
 * env (never printed). Run: bun test/replay-fast-compaction-live.ts
 */
import fs from "node:fs";
import { fastCompact } from "../examples/extensions/cache-compaction.js";

const cfg = fs.readFileSync(process.env.HOME + "/.config/fish/config.fish", "utf8");
const m = cfg.match(/set -gx TYPESAFE_API_KEY\s+["\x27]?([^"\x27\s]+)/);
if (!m) throw new Error("TYPESAFE_API_KEY not found in fish config");
process.env.TYPESAFE_API_KEY = m[1];

const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const SESSION = "ses_e0b840ff1ffe7hJKJ1ERFDSTb6";
const reqs = new Map<string, any>();
const resps = new Map<string, string>();
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue }
  const msg = o.msg; if (!msg) continue;
  if (msg.t === "response") { resps.set(msg.id, msg.res?.body || ""); continue }
  if (msg.t !== "request" || msg.req?.headers?.["x-opencode-session-id"] !== SESSION) continue;
  let b: any = msg.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
  reqs.set(msg.id, { ts: o.ts || 0, body: b });
}
const ordered = [...reqs.values()].sort((a, b) => a.ts - b.ts);
const target = ordered.find((r) => r.body.messages?.length > 300 && r.body.messages?.length < 400);
if (!target) throw new Error("no suitable real request found");

const realText = target.body.messages
  .filter((x: any) => (x.role === "user" || x.role === "assistant") && typeof x.content === "string" && x.content.trim())
  .map((x: any) => x.content);

const started = Date.now();
const logs: string[] = [];
const result = await fastCompact(target.body, {
  classifyPreset: "jev",
  classifyTimeoutMs: 60_000,
  classifyConcurrency: 8,
  keepThreshold: 0.5,
  preserveRecentMessages: 6,
}, (...a: any[]) => logs.push(a.join(" ")));
const ms = Date.now() - started;

if (!result) {
  console.log(JSON.stringify({ result: "no reduction", ms, logs: logs.slice(0, 5) }, null, 2));
  process.exit(0);
}
const afterText = result.body.messages
  .filter((x: any) => typeof x.content === "string" && x.content.trim() && x.role !== "tool")
  .map((x: any) => x.content);
const preserved = realText.filter(t => afterText.some(x => x.includes(t))).length;

console.log(JSON.stringify({
  classify_engine: "jev-latest via pixel classify --remote-preset jev",
  real_request_messages: target.body.messages.length,
  reduction: Number(result.reduction.toFixed(3)),
  chars_before: JSON.stringify(target.body.messages).length,
  chars_after: JSON.stringify(result.body.messages).length,
  text_messages_preserved: `${preserved}/${realText.length}`,
  fitted_state_tokens: result.stats.stateTokens,
  classify_batches: result.stats.requests,
  decisions: { kept: result.stats.kept, results_dropped: result.stats.resultsDropped, calls_dropped: result.stats.callsDropped, pinned: result.stats.pinned },
  wall_ms: ms,
  log_tail: logs.slice(-3),
}, null, 2));
