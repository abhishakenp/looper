/**
 * Real-data test of the built-in pixel brief injection.
 * For captured prompts followed by a real read tool call: run the exact
 * looper-hook -> pixel brief chain, check brief delivery and whether the file
 * the LLM actually read was already in the injected brief.
 */
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import { HookRegistry } from "../packages/core/src/hooks.js";
import { FlowStore } from "../packages/core/src/flow.js";
import { DurableState } from "../packages/core/src/state.js";
import { verifyCacheSafe, detectCacheBoundary } from "../packages/core/src/index.js";
import pixelBriefInject, { parseHook, actionArgs, briefText, lastPrompt } from "../examples/extensions/pixel-brief-inject.js";

const ROOT = "/Users/abhi/proj/looper";
const dir = process.env.HOME + "/.looper/traces";
const seen = new Set<string>();
const cases: any[] = [];
for (const f of fs.readdirSync(dir).filter(f => f.endsWith(".ndjson"))) {
  for (const line of fs.readFileSync(path.join(dir, f), "utf8").split("\n")) {
    if (!line.trim()) continue;
    let o: any; try { o = JSON.parse(line); } catch { continue }
    const m = o.msg; if (!m || m.t !== "request") continue;
    let b: any = m.req.body; try { b = typeof b === "string" ? JSON.parse(b) : b; } catch { continue }
    if (!b || !Array.isArray(b.messages)) continue;
    const sid = (m.req.headers || {})["x-opencode-session-id"] || f;
    const msgs = b.messages;
    for (let i = 0; i < msgs.length; i++) {
      if (msgs[i]?.role !== "assistant" || !Array.isArray(msgs[i].tool_calls)) continue;
      for (const tc of msgs[i].tool_calls) {
        const id = String(tc?.id || "");
        if (!id || seen.has(sid + id)) continue;
        seen.add(sid + id);
        if (String(tc?.function?.name) !== "read") continue;
        let args: any = {}; try { args = JSON.parse(tc.function?.arguments || "{}"); } catch {}
        const p = String(args.path || args.file_path || "");
        if (!p.startsWith(ROOT) || !fs.existsSync(p)) continue;
        const prompt = lastPrompt({ messages: msgs.slice(0, i) });
        if (!prompt || prompt.length < 12 || /conversation-checkpoint|You are a subagent|<system-reminder>/i.test(prompt)) continue;
        cases.push({ id, prompt: prompt.slice(0, 500), rel: path.relative(ROOT, p), body: b });
      }
    }
  }
}
const n = Math.min(10, cases.length);
const sample = Array.from({ length: n }, (_, k) => cases[Math.floor(k * cases.length / n)]);

const run = (args: string[]) => execFileSync("pixel", args, { encoding: "utf8", timeout: 30_000, maxBuffer: 6 * 1024 * 1024 });
const rows: any[] = [];
for (const c of sample) {
  try {
    const plan = parseHook(run(["looper-hook", "--event", "prompt-submit", "--json", "--metrics", "off"]))!;
    const args = actionArgs(plan, c.prompt)!;
    const raw = run(args);
    const j = JSON.parse(raw);
    const brief = briefText(raw);
    const before = detectCacheBoundary(c.body);
    const candidate = { ...c.body, messages: [...c.body.messages] };
    const last = candidate.messages[candidate.messages.length - 1];
    candidate.messages[candidate.messages.length - 1] = { ...last, content: String(last.content || "") + `\n\n<looper:pixel-brief>\n${brief}\n</looper:pixel-brief>` };
    rows.push({
      prompt: c.prompt.slice(0, 55), read_file: c.rel.slice(0, 50),
      gate: j.gate, signal: j.signal, brief_chars: brief.length,
      file_in_brief: brief.includes(c.rel),
      numbered_lines: (brief.match(/^\d+\| /gm) || []).length,
      cache_safe: verifyCacheSafe(before, candidate),
    });
  } catch (e) { rows.push({ prompt: c.prompt.slice(0, 55), error: String(e).slice(0, 100) }); }
}

// One full hook-driven dispatch to prove the extension path itself.
const durable = new DurableState(path.join(os.tmpdir(), `looper-brief-${Date.now()}`));
const hooks = new HookRegistry(new FlowStore(), durable);
hooks.setLogger(() => {});
await pixelBriefInject({ on: (t: any, fn: any, n?: string) => hooks.on(t, fn, n || "pixel-brief-inject.ts"), log: () => {}, config: {}, effect: () => {} } as any);
const d = await hooks.dispatch({ t: "request", id: "replay-brief", req: { method: "POST", url: "", body: JSON.stringify(sample[0].body) } } as any);

const delivered = rows.filter(r => r.brief_chars > 0).length;
const files = rows.filter(r => r.file_in_brief).length;
console.log(JSON.stringify({
  sampled: rows.length,
  brief_delivered: delivered,
  read_file_already_in_brief: `${files}/${rows.length} (${(100 * files / Math.max(1, rows.length)).toFixed(1)}%)`,
  all_cache_safe: rows.filter(r => r.cache_safe !== undefined).every(r => r.cache_safe),
  hook_decision: d.action,
  rows,
}, null, 2));
