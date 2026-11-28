/**
 * Real-data replay for Tier 1 cache compaction.
 * Feeds the exact captured cache-miss response and the following real requests
 * through the real HookRegistry + cache-compaction extension.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRegistry } from "../packages/core/src/hooks.js";
import { FlowStore } from "../packages/core/src/flow.js";
import { DurableState } from "../packages/core/src/state.js";
import cacheCompaction, { usageFrom } from "../examples/extensions/cache-compaction.js";

const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const SESSION = "ses_e0b840ff1ffe7hJKJ1ERFDSTb6";

const reqs = new Map<string, any>();
const resps = new Map<string, string>();
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue; }
  const m = o.msg; if (!m) continue;
  if (m.t === "response") { resps.set(m.id, m.res?.body || ""); continue; }
  if (m.t !== "request" || m.req?.headers?.["x-opencode-session-id"] !== SESSION) continue;
  let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue; }
  reqs.set(m.id, { id: m.id, ts: o.ts || 0, body: b, headers: m.req.headers });
}

// The real miss: cached_tokens 2048 / prompt_tokens 226539.
const missId = [...reqs.keys()].find(id => {
  const u = usageFrom(resps.get(id));
  return u && u.cached === 2048 && u.prompt === 226539;
});
if (!missId) throw new Error("real cache-miss response not found");
const missReq = reqs.get(missId)!;
const ordered = [...reqs.values()].sort((a, b) => a.ts - b.ts);
const missIdx = ordered.findIndex(r => r.id === missId);
const following = ordered.slice(missIdx + 1, missIdx + 6);

const prefixHash = (msgs: any[]) => {
  const s = JSON.stringify(msgs.slice(0, 3));
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
};

async function main() {
  const dir = path.join(os.tmpdir(), `looper-cc-${Date.now()}`);
  const durable = new DurableState(dir);
  const hooks = new HookRegistry(new FlowStore(), durable);
  hooks.setLogger(() => {});
  const disposers: any[] = [];
  await cacheCompaction({
    on: (t: any, fn: any, n?: string) => { const d = hooks.on(t, fn, n || "cache-compaction.ts"); disposers.push(d); return d; },
    log: () => {},
    state: durable as any,
    config: { enabled: true, missRatio: 0.25, minPromptTokens: 20000, keepRecent: 20 },
    effect: (d: any) => disposers.push(d),
  } as any);

  const msg = (r: any, t: "request" | "response") => ({
    t, id: r.id, req: { method: "POST", url: "", headers: r.headers, body: JSON.stringify(r.body) },
    res: { body: resps.get(r.id) || "" },
  });

  // Record the real miss usage through the response hook.
  await hooks.dispatch(msg(missReq, "response") as any);

  // First request after the miss → compaction should fire.
  const first = following[0];
  const d1 = await hooks.dispatch(msg(first, "request") as any);
  const mutated = d1.action === "mutate" ? JSON.parse((d1 as any).request.body) : null;
  const hashes: string[] = [];
  if (mutated) hashes.push(prefixHash(mutated.messages));

  // Following requests → same anchor, stable prefix.
  const shapes: any[] = [];
  for (const r of following.slice(1)) {
    const d = await hooks.dispatch(msg(r, "request") as any);
    const b = d.action === "mutate" ? JSON.parse((d as any).request.body) : r.body;
    hashes.push(prefixHash(b.messages));
    shapes.push({ action: d.action, messages: b.messages.length });
  }

  // Control: a normal cache-hit turn with NO active anchor must pass untouched.
  const hit = ordered.slice(missIdx + 20).find(r => {
    const u = usageFrom(resps.get(r.id));
    return u && u.ratio > 0.9;
  });
  const ctrlHooks = new HookRegistry(new FlowStore(), new DurableState(path.join(os.tmpdir(), `looper-cc-ctrl-${Date.now()}`)));
  ctrlHooks.setLogger(() => {});
  await cacheCompaction({
    on: (t: any, fn: any, n?: string) => ctrlHooks.on(t, fn, n || "cache-compaction.ts"),
    log: () => {},
    state: new DurableState(path.join(os.tmpdir(), `looper-cc-ctrl-state-${Date.now()}`)) as any,
    config: { enabled: true, dedupeToolResults: false },
    effect: () => {},
  } as any);
  const dHit = hit ? await ctrlHooks.dispatch(msg(hit, "request") as any) : null;

  console.log(JSON.stringify({
    real_miss: { id: missId, prompt: 226539, cached: 2048, messages: missReq.body.messages.length },
    first_following_request: {
      id: first.id,
      decision: d1.action,
      messages_before: first.body.messages.length,
      messages_after: mutated?.messages.length ?? first.body.messages.length,
      chars_before: JSON.stringify(first.body.messages).length,
      chars_after: mutated ? JSON.stringify(mutated.messages).length : JSON.stringify(first.body.messages).length,
    },
    following: shapes,
    prefix_hashes: hashes,
    prefix_stable: new Set(hashes).size === 1,
    cache_hit_control: { decision: dHit?.action ?? "none", untouched: dHit?.action === "pass" },
  }, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
