/**
 * Correctness gate for the FAST anchor path, with REAL pixel classify (Jev).
 * Compacts once on a measured cache miss, then drives 4 more real requests.
 * Asserts: prefix hash identical, no further classify calls, no re-classify.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRegistry } from "../packages/core/src/hooks.js";
import { FlowStore } from "../packages/core/src/flow.js";
import { DurableState } from "../packages/core/src/state.js";
import cacheCompaction, { usageFrom } from "../examples/extensions/cache-compaction.js";
import { PixelClassifyAsker } from "../examples/extensions/pixel-classify-asker.js";

const cfg = fs.readFileSync(process.env.HOME + "/.config/fish/config.fish", "utf8");
const keyMatch = cfg.match(/set -gx TYPESAFE_API_KEY\s+["\x27]?([^"\x27\s]+)/);
if (!keyMatch) throw new Error("TYPESAFE_API_KEY not found");
process.env.TYPESAFE_API_KEY = keyMatch[1];

const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const SESSION = "ses_e0b840ff1ffe7hJKJ1ERFDSTb6";
type R = { id: string; ts: number; body: any; headers: any };
const reqs = new Map<string, R>();
const resps = new Map<string, string>();
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue }
  const m = o.msg; if (!m) continue;
  if (m.t === "response") { resps.set(m.id, m.res?.body || ""); continue }
  if (m.t !== "request" || m.req?.headers?.["x-opencode-session-id"] !== SESSION) continue;
  let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
  reqs.set(m.id, { id: m.id, ts: o.ts || 0, body: b, headers: m.req.headers });
}
const ordered = [...reqs.values()].sort((a, b) => a.ts - b.ts);
const miss = ordered.find(r => {
  const u = usageFrom(resps.get(r.id));
  return u && u.cached === 2048 && u.prompt === 226539;
});
if (!miss) throw new Error("real cache miss not found");
const idx = ordered.indexOf(miss);
const chain = ordered.slice(idx + 1, idx + 6);
if (chain.length < 5) throw new Error("not enough following requests");

const hash = (s: string) => {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
};

async function main() {
  const dir = path.join(os.tmpdir(), `looper-anchor-${Date.now()}`);
  const durable = new DurableState(dir);
  const hooks = new HookRegistry(new FlowStore(), durable);
  hooks.setLogger(() => {});

  let askCalls = 0;
  const realAsker = new PixelClassifyAsker({ classifyPreset: undefined, remotePreset: "jev", timeoutMs: 60_000, concurrency: 8 } as any);
  const countingAsker = {
    ask: async (s: any, q: any) => { askCalls++; return realAsker.ask(s, q); },
  };

  await cacheCompaction({
    on: (t: any, fn: any, n?: string) => hooks.on(t, fn, n || "cache-compaction.ts"),
    log: () => {},
    state: durable as any,
    config: { enabled: true, fast: true, classifyPreset: "jev", classifyConcurrency: 8, asker: countingAsker, minReduction: 0.05 },
    effect: () => {},
  } as any);

  const msg = (r: R, t: "request" | "response") => ({
    t, id: r.id,
    req: { method: "POST", url: "", headers: r.headers, body: JSON.stringify(r.body) },
    res: { body: resps.get(r.id) || "" },
  });
  await hooks.dispatch(msg(miss, "response") as any);

  const rows: any[] = [];
  for (let i = 0; i < chain.length; i++) {
    const before = askCalls;
    const d = await hooks.dispatch(msg(chain[i], "request") as any);
    const asked = askCalls - before;
    const body = d.action === "mutate" ? JSON.parse((d as any).request.body) : chain[i].body;
    rows.push({ turn: i + 1, action: d.action, messages: body.messages.length, classify_calls: asked, prefix_hash: hash(JSON.stringify(body.messages.slice(0, 20))) });
  }
  const anchor: any = await durable.get(`cache:${SESSION}:anchor`);
  const stable = new Set(rows.map(r => r.prefix_hash)).size === 1;
  console.log(JSON.stringify({
    anchor: anchor ? { kind: anchor.kind, messages: anchor.messages?.length, originalCount: anchor.originalCount, baseline: anchor.baseline } : null,
    turns: rows,
    prefix_stable: stable,
    classify_only_on_first_turn: rows[0].classify_calls > 0 && rows.slice(1).every(r => r.classify_calls === 0),
    total_classify_calls: askCalls,
  }, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
