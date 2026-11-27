/**
 * Real-data replay proof for pixel-loop takeover.
 *
 * Drives the EXACT captured tool-result request(s) from the user's real session
 * through the real HookRegistry + BridgeServer respond path, with a mock
 * OpenAI-compatible upstream that COUNTS LLM calls. Two runs:
 *   baseline  — no takeover hook  → request forwarded to upstream (1 call)
 *   takeover  — pixel-loop hook   → synthetic respond (0 upstream calls)
 *
 * Also replays the session's longest real agentic burst (35 rounds) to measure
 * the takeover rate on real turns and derive maxRounds from observed data.
 *
 * Run: bun test/replay-pixel-loop.ts
 */
import http from "node:http";
import net from "node:net";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { HookRegistry } from "../packages/core/src/hooks.js";
import { BridgeServer } from "../packages/core/src/bridge-server.js";
import { DurableState } from "../packages/core/src/state.js";
import pixelLoop, { trailingToolResults, takeoverEligible } from "../examples/extensions/pixel-loop.js";

const TRACE = "/Users/abhi/.looper/traces/s_1795464246631_dv8u3s.ndjson";
const SESSION = "ses_e0b840ff1ffe7hJKJ1ERFDSTb6";
const TARGET_ID = "f_1795464539939_4484312304"; // (no output) tool result turn
const PIXEL = "/Users/abhi/.local/bin/pixel";
const REPO = "/Users/abhi/proj/looper";

interface Captured { id: string; ts: number; body: any; url: string; headers: any; usage?: { in: number; out: number } }

function loadTrace(): { all: Captured[]; responses: Map<string, string> } {
  const all: Captured[] = [];
  const responses = new Map<string, string>();
  const lines = fs.readFileSync(TRACE, "utf8").split("\n");
  for (const line of lines) {
    if (!line.trim()) continue;
    let o: any;
    try { o = JSON.parse(line); } catch { continue; }
    const m = o.msg;
    if (!m) continue;
    if (m.t === "response") { responses.set(m.id, m.res?.body || ""); continue; }
    if (m.t !== "request") continue;
    const h = m.req?.headers || {};
    if (h["x-opencode-session-id"] !== SESSION) continue;
    let body: any = m.req?.body;
    try { body = typeof body === "string" ? JSON.parse(body) : body; } catch { continue; }
    all.push({ id: m.id, ts: o.ts || 0, body, url: m.req?.url || "", headers: h });
  }
  return { all, responses };
}

function sseUsage(body: string): { in: number; out: number } {
  let inT = 0, outT = 0;
  for (const line of body.split("\n")) {
    if (!line.startsWith("data: ")) continue;
    let c: any;
    try { c = JSON.parse(line.slice(6)); } catch { continue; }
    const u = c.usage;
    if (u?.prompt_tokens) { inT = u.prompt_tokens; outT = u.completion_tokens || 0; }
  }
  return { in: inT, out: outT };
}

/** Longest consecutive burst of requests in one session (<30s gaps). */
function longestBurst(all: Captured[]): Captured[] {
  const rs = [...all].sort((a, b) => a.ts - b.ts);
  let best: Captured[] = [], cur: Captured[] = [];
  for (const r of rs) {
    if (cur.length && r.ts - cur[cur.length - 1].ts > 30_000) {
      if (cur.length > best.length) best = cur;
      cur = [r];
    } else cur.push(r);
  }
  return cur.length > best.length ? cur : best;
}

/** Mock OpenAI upstream. Counts every LLM call it receives. */
function mockUpstream(): { server: http.Server; count: () => number; port: () => number } {
  let calls = 0;
  const server = http.createServer((req, res) => {
    calls++;
    let body = "";
    req.on("data", c => body += c);
    req.on("end", () => {
      let stream = false;
      try { stream = !!JSON.parse(body).stream; } catch {}
      res.writeHead(200, { "content-type": stream ? "text/event-stream" : "application/json" });
      if (stream) {
        res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: { role: "assistant", content: "MOCK ANSWER" }, finish_reason: null }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ id: "mock", object: "chat.completion.chunk", created: 0, model: "mock", choices: [{ index: 0, delta: {}, finish_reason: "stop", usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }] })}\n\n`);
        res.end("data: [DONE]\n\n");
      } else {
        res.end(JSON.stringify({ id: "mock", object: "chat.completion", created: 0, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "MOCK ANSWER" }, finish_reason: "stop" }], usage: { prompt_tokens: 100, completion_tokens: 5, total_tokens: 105 } }));
      }
    });
  });
  return { server, count: () => calls, port: () => (server.address() as any)?.port || 0 };
}

/** Drive one request through the real bridge; return {decision, upstreamCalls}. */
async function drive(
  sock: string,
  captured: Captured,
  mock: ReturnType<typeof mockUpstream>,
): Promise<{ action: string; reason?: string; upstreamCalls: number; response: string }> {
  const id = captured.id;
  const decision = await new Promise<any>((resolve) => {
    const conn = net.createConnection(sock);
    let buf = "";
    conn.on("connect", () => {
      conn.write(JSON.stringify({ t: "request", id, req: { method: "POST", url: captured.url, headers: captured.headers, body: JSON.stringify(captured.body) } }) + "\n");
    });
    conn.on("data", (chunk: Buffer) => {
      buf += chunk.toString();
      if (buf.includes("\n")) { conn.end(); resolve(JSON.parse(buf.slice(0, buf.indexOf("\n"))).decision); }
    });
    conn.on("error", (e: any) => resolve({ action: "pass", error: String(e) }));
  });
  let response = "";
  if (decision.action === "respond") {
    response = decision.response?.body || "";
  } else {
    // Simulate harness forwarding to the LLM endpoint.
    await new Promise<void>((resolve) => {
      const req = http.request(`http://127.0.0.1:${mock.port()}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" } }, (res) => {
        res.on("data", () => {}); res.on("end", () => resolve());
      });
      req.end(JSON.stringify(captured.body));
    });
    response = "FORWARDED_TO_MOCK_UPSTREAM";
  }
  return { action: decision.action, reason: decision.reason, upstreamCalls: mock.count(), response };
}

async function runScenario(opts: { enableTakeover: boolean; request: Captured; burst?: Captured[]; mock: ReturnType<typeof mockUpstream> }) {
  const hooks = new HookRegistry(new (await import("../packages/core/src/flow.js")).FlowStore(), new DurableState(path.join(os.homedir(), ".looper", "replay-state")));
  hooks.setLogger(() => {});
  const sock = path.join(os.tmpdir(), `looper-replay-${Date.now()}-${Math.random().toString(36).slice(2, 6)}.sock`);
  const server = new BridgeServer(sock, async (msg: any) => hooks.dispatch(msg));
  await server.start();
  if (opts.enableTakeover) {
    const disposers: any[] = [];
    const ctx = {
      on: (t: any, fn: any, n?: string) => { const d = hooks.on(t, fn, n || "pixel-loop.ts"); disposers.push(d); return d; },
      log: () => {},
      state: { get: async (k: string) => (hooks as any).durable?.get?.(k), set: async (k: string, v: any) => (hooks as any).durable?.set?.(k, v) },
      config: { enabled: true, pixel: PIXEL, repoRoot: REPO, timeoutMs: 3500, confirmWrites: true },
      effect: (d: any) => disposers.push(d),
    };
    // Use a real durable state for round tracking.
    const durable = new DurableState(path.join(os.homedir(), ".looper", "replay-state"));
    ctx.state = durable as any;
    await pixelLoop(ctx as any);
  }

  const reqs = opts.burst && opts.burst.length ? opts.burst : [opts.request];
  let took = 0, passed = 0;
  const t0 = Date.now();
  for (const r of reqs) {
    const res = await drive(sock, r, opts.mock);
    if (res.action === "respond") took++; else passed++;
  }
  const ms = Date.now() - t0;
  for (const d of (server as any).pendingClaimIds || []) server.failOpenClaims();
  await server.stop();
  return { took, passed, ms, upstreamCalls: opts.mock.count() };
}

async function main() {
  const { all, responses } = loadTrace();
  const target = all.find(r => r.id === TARGET_ID);
  const burst = longestBurst(all);
  if (!target) throw new Error("target not found in trace");
  console.log(JSON.stringify({
    trace_requests_in_session: all.length,
    burst_rounds: burst.length,
    target_tool_results: trailingToolResults(target.body).map(r => r.content.slice(0, 60)),
    target_stream: !!target.body.stream,
  }, null, 2));

  // --- E2E single exact turn: baseline vs takeover ---
  const mockBase = mockUpstream(); await new Promise<void>(r => mockBase.server.listen(0, "127.0.0.1", r));
  const base = await runScenario({ enableTakeover: false, request: target, mock: mockBase });
  await new Promise<void>(r => mockBase.server.close(() => r()));

  const mockTake = mockUpstream(); await new Promise<void>(r => mockTake.server.listen(0, "127.0.0.1", r));
  const take = await runScenario({ enableTakeover: true, request: target, mock: mockTake });
  await new Promise<void>(r => mockTake.server.close(() => r()));

  // --- Full burst replay (action task: must stay with LLM) ---
  const mockBurst = mockUpstream(); await new Promise<void>(r => mockBurst.server.listen(0, "127.0.0.1", r));
  const burstTake = await runScenario({ enableTakeover: true, request: target, burst, mock: mockBurst });
  await new Promise<void>(r => mockBurst.server.close(() => r()));

  // --- Eligible cohort across the whole session (self-contained questions) ---
  const lastPrompt = (r: Captured) => {
    const us = (r.body.messages || []).filter((x: any) => x?.role === "user");
    return String(typeof us[us.length - 1]?.content === "string" ? us[us.length - 1].content : "");
  };
  const eligible = all.filter(r => trailingToolResults(r.body).length > 0 && takeoverEligible(lastPrompt(r)));
  const mockElig = mockUpstream(); await new Promise<void>(r => mockElig.server.listen(0, "127.0.0.1", r));
  const eligTake = await runScenario({ enableTakeover: true, request: target, burst: eligible, mock: mockElig });
  await new Promise<void>(r => mockElig.server.close(() => r()));

  // Baseline tokens/latency measured from the REAL captured responses.
  let realIn = 0, realOut = 0;
  for (const r of burst) {
    const u = sseUsage(responses.get(r.id) || "");
    realIn += u.in; realOut += u.out;
  }
  const realDur = burst.length > 1 ? burst[burst.length - 1].ts - burst[0].ts : 0;

  console.log(JSON.stringify({
    single_exact_turn: {
      baseline: { action: base.action, upstream_llm_calls: base.upstreamCalls },
      takeover: { action: take.action, upstream_llm_calls: take.upstreamCalls },
    },
    real_burst_comparison: {
      rounds: burst.length,
      baseline_real: { llm_calls: burst.length, input_tokens: realIn, output_tokens: realOut, duration_ms: realDur },
      takeover_replay: { pixel_answered: burstTake.took, llm_calls: burstTake.passed, upstream_calls: burstTake.upstreamCalls, replay_ms: burstTake.ms },
      derived_max_rounds_from_observed_burst: burst.length,
    },
    eligible_question_cohort: {
      total_tool_result_turns_in_session: all.length,
      eligible_turns: eligible.length,
      takeover_replay: { pixel_answered: eligTake.took, llm_calls: eligTake.passed, upstream_calls: eligTake.upstreamCalls, replay_ms: eligTake.ms },
    },
  }, null, 2));
}
main().catch(e => { console.error(e); process.exit(1); });
