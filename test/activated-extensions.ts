/**
 * Exercise the EXACT extension set the CLI would load from ~/.looper/extensions.
 * No live rig needed: same HookRegistry + hook order, real captured request.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRegistry } from "../packages/core/src/hooks.js";
import { FlowStore } from "../packages/core/src/flow.js";
import { DurableState } from "../packages/core/src/state.js";
import { detectCacheBoundary, verifyCacheSafe } from "../packages/core/src/index.js";

const EXT_DIR = path.join(os.homedir(), ".looper", "extensions");
const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const dir = path.join(os.tmpdir(), `looper-activated-${Date.now()}`);
const durable = new DurableState(dir);
const hooks = new HookRegistry(new FlowStore(), durable);
hooks.setLogger(() => {});

const decisions: string[] = [];
const globalCfg = JSON.parse(fs.readFileSync(path.join(os.homedir(), ".looper", "config.json"), "utf8"));
const order: string[] = globalCfg.extensions || [];
let files = fs.readdirSync(EXT_DIR).filter(f => /\.(ts|js|mjs)$/.test(f));
if (order.length) files = files.filter(f => order.includes(f.replace(/\.(ts|js|mjs)$/, "")));
files.sort((a, b) => order.indexOf(a.replace(/\.(ts|js|mjs)$/, "")) - order.indexOf(b.replace(/\.(ts|js|mjs)$/, "")));
for (const file of files) {
  const fp = path.join(EXT_DIR, file);
  const stem = file.replace(/\.(ts|js|mjs)$/, "");
  const disposers: any[] = [];
  const ctx: any = {
    on: (t: string, fn: any, n?: string) => {
      const wrapped = async (msg: any, api: any) => {
        const d = await fn(msg, api);
        if (d && d.action && d.action !== "pass") decisions.push(`${stem}:${t}:${d.action}`);
        return d;
      };
      const off = hooks.on(t as any, wrapped, n || file);
      disposers.push(off);
      return off;
    },
    flows: new FlowStore(),
    log: () => {},
    state: durable,
    proc: {},
    memo: <T>(_k: string, fn: () => Promise<T> | T) => fn(),
    requestId: () => "req_replay",
    hold: () => ({ claim: { action: "claim" }, resolve: () => {} }),
    effect: (d: any) => disposers.push(d),
    config: (globalCfg.extensionsConfig || {})[file] || {},
    resources: { agents: [], skills: [], prompts: [] },
    wake: { drain: () => [] },
    ownership: {},
    verify: {},
  };
  try {
    const mod = await import(new URL(`file://${fp}?t=${Date.now()}`).href);
    const ext = mod.default || mod.extension || mod;
    if (typeof ext === "function") await ext(ctx);
    else if (ext?.setup) await ext.setup(ctx);
  } catch (e) {
    decisions.push(`${stem}:LOAD_ERROR:${String(e).slice(0, 80)}`);
  }
}

// Smallest real request with a genuine user prompt and tool result context.
let target: any;
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue }
  const m = o.msg; if (!m || m.t !== "request") continue;
  let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
  const n = b?.messages?.length || 0;
  const users = (b?.messages || []).filter((x: any) => x?.role === "user");
  if (n > 3 && n < 80 && users.length && b.messages[n - 1]?.role === "user") { target = b; break; }
}
if (!target) throw new Error("no suitable real request");

const before = detectCacheBoundary(target);
const d = await hooks.dispatch({ t: "request", id: "activated-replay", req: { method: "POST", url: "", body: JSON.stringify(target) } } as any);
const body = d.action === "mutate" ? JSON.parse((d as any).request.body) : target;
const text = JSON.stringify(body.messages);
const count = (tag: string) => (text.match(new RegExp(tag, "g")) || []).length;

// Tool-result turn: brief must skip, cache-compaction must be able to run.
const hooks2 = new HookRegistry(new FlowStore(), new DurableState(path.join(os.tmpdir(), `looper-activated2-${Date.now()}`)));
hooks2.setLogger(() => {});
const cfg2 = { ...(globalCfg.extensionsConfig || {}), "cache-compaction.ts": { enabled: true, fast: false } };
for (const file of files.slice(0, 2)) {
  const fp = path.join(EXT_DIR, file);
  const disposers: any[] = [];
  const ctx: any = {
    on: (t: string, fn: any, n?: string) => { const off = hooks2.on(t as any, fn, n || file); disposers.push(off); return off; },
    log: () => {}, state: (hooks2 as any).durable, flows: new FlowStore(), proc: {}, memo: (_k: string, fn: any) => fn(),
    requestId: () => "r", hold: () => ({}), effect: (d: any) => disposers.push(d), config: cfg2[file] || {},
    resources: {}, wake: {}, ownership: {}, verify: {},
  };
  const mod = await import(new URL(`file://${fp}?t=${Date.now()}`).href);
  await (mod.default || mod)(ctx);
}
let toolReq: any, toolHeaders: any;
for (const line of fs.readFileSync(TRACE, "utf8").split("\n")) {
  if (!line.trim()) continue;
  let o: any; try { o = JSON.parse(line); } catch { continue }
  const m = o.msg; if (!m || m.t !== "request") continue;
  let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
  if (b?.messages?.length > 50 && b.messages[b.messages.length - 1]?.role === "tool") { toolReq = b; toolHeaders = m.req.headers; break; }
}
if (toolReq) {
  await hooks2.dispatch({ t: "response", id: "warm", req: { body: "" }, res: { body: "data: " + JSON.stringify({ usage: { prompt_tokens: 226539, prompt_tokens_details: { cached_tokens: 2048 } } }) + "\n\n" } } as any);
  // usage state is keyed by session header; the response used no header, so set it directly.
  await (hooks2 as any).durable.set("cache:" + (toolHeaders["x-opencode-session-id"] || "") + ":usage", { prompt: 226539, cached: 2048, ratio: 2048 / 226539, ts: Date.now() });
  const d2 = await hooks2.dispatch({ t: "request", id: "tool-turn", req: { method: "POST", url: "", headers: toolHeaders, body: JSON.stringify(toolReq) } } as any);
  const b2 = d2.action === "mutate" ? JSON.parse((d2 as any).request.body) : toolReq;
  (globalCfg as any).tool_turn = { decision: d2.action, brief_tags: (JSON.stringify(b2.messages).match(/<looper:pixel-brief>/g) || []).length, messages_before: toolReq.messages.length, messages_after: b2.messages.length };
}

console.log(JSON.stringify({
  extensions_loaded: files,
  hook_decisions: decisions,
  final_decision: d.action,
  brief_tags: count("<looper:pixel-brief>"),
  legacy_evidence_tags: count("<looper:pixel-evidence>"),
  cache_safe: verifyCacheSafe(before, body),
  messages_before: target.messages.length,
  messages_after: body.messages.length,
  tool_turn: (globalCfg as any).tool_turn || "no tool-result turn found",
}, null, 2));
