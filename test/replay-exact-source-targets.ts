/**
 * Does pixel scope-task (the old binary's target oracle) name the files the LLM
 * actually read? Replays captured prompts from real sessions.
 */
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const ROOT = "/Users/abhi/proj/looper";
const dir = process.env.HOME + "/.looper/traces";
const seen = new Set<string>();
const reads: any[] = [];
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
        const lastUser = [...msgs.slice(0, i)].reverse().find((x: any) => x?.role === "user");
        const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
        if (prompt.trim().length < 8 || /conversation-checkpoint|You are a subagent|<system-reminder>/i.test(prompt)) continue;
        const lastTool = [...msgs.slice(0, i)].reverse().find((x: any) => x?.role === "tool");
        const toolText = typeof lastTool?.content === "string" ? lastTool.content.slice(0, 400) : "";
        reads.push({ id, rel: path.relative(ROOT, p), prompt: prompt.slice(0, 400), toolText });
      }
    }
  }
}
const n = Math.min(12, reads.length);
const sample = Array.from({ length: n }, (_, k) => reads[Math.floor(k * reads.length / n)]);
const rows: any[] = [];
for (const r of sample) {
  const ask = (text: string): string[] => {
    try {
      const raw = execFileSync("pixel", ["scope-task", text, ROOT, "--json", "--metrics", "off", "--no-manifest", "--limit", "25"], { encoding: "utf8", timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
      return ((JSON.parse(raw).targets || []) as any[]).map((t: any) => t.path);
    } catch { return [] }
  };
  const promptTargets = ask(r.prompt);
  const comboTargets = ask(`${r.prompt}\n${r.toolText}`);
  rows.push({
    prompt: r.prompt.slice(0, 70), actual: r.rel.slice(0, 55),
    prompt_hit: promptTargets.includes(r.rel), combo_hit: comboTargets.includes(r.rel),
    n_prompt: promptTargets.length, n_combo: comboTargets.length,
  });
}
const count = (k: string) => rows.filter(r => r[k]).length;
console.log(JSON.stringify({
  sampled_reads: rows.length,
  prompt_only_hit: count("prompt_hit"), prompt_pct: (100 * count("prompt_hit") / Math.max(1, rows.length)).toFixed(1) + "%",
  prompt_plus_tool_result_hit: count("combo_hit"), combo_pct: (100 * count("combo_hit") / Math.max(1, rows.length)).toFixed(1) + "%",
  rows,
}, null, 2));
