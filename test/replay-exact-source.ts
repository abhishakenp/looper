/**
 * Does the ported exact-source layer eliminate real reads?
 * Replays captured read tool calls; for each, builds the source section from
 * only the context available BEFORE the call, then checks whether the lines the
 * tool actually returned were already present.
 */
import fs from "node:fs";
import path from "node:path";
import { freshSource } from "../examples/extensions/exact-source.js";

const ROOTS = ["/Users/abhi/proj/looper", "/Users/abhi/proj/sensei/iris-mama"];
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
      const msg = msgs[i];
      if (msg?.role !== "assistant" || !Array.isArray(msg.tool_calls)) continue;
      for (const tc of msg.tool_calls) {
        const id = String(tc?.id || "");
        if (!id || seen.has(sid + id)) continue;
        seen.add(sid + id);
        if (!/^(read|grep)$/.test(String(tc?.function?.name || ""))) continue;
        let args: any = {}; try { args = JSON.parse(tc.function?.arguments || "{}"); } catch {}
        const p = String(args.path || args.file_path || "");
        if (!p) continue;
        const root = ROOTS.find(r => p.startsWith(r));
        if (!root || !fs.existsSync(p)) continue;
        const resultMsg = msgs.slice(i + 1).find((x: any) => x?.role === "tool" && x.tool_call_id === id);
        if (!resultMsg) continue;
        const prior = msgs.slice(0, i)
          .map((x: any) => typeof x.content === "string" ? x.content : JSON.stringify(x.content || "")).join("\n");
        const lastUser = [...msgs.slice(0, i)].reverse().find((x: any) => x?.role === "user");
        const prompt = typeof lastUser?.content === "string" ? lastUser.content : "";
        reads.push({ id, root, path: p, rel: path.relative(root, p), result: String(resultMsg.content || ""), prior, prompt, tool: tc.function.name });
      }
    }
  }
}

// Hand-picked spread: early/middle/late from each repo, bounded pixel work.
const byRoot: Record<string, any[]> = {};
for (const r of reads) (byRoot[r.root] ||= []).push(r);
const sample: any[] = [];
for (const [, rs] of Object.entries(byRoot)) {
  const n = Math.min(10, rs.length);
  for (let k = 0; k < n; k++) sample.push(rs[Math.floor(k * rs.length / n)]);
}

const rows: any[] = [];
for (const r of sample) {
  const priorPaths = [...new Set(r.prior.match(/\/Users\/abhi\/proj\/[\w./-]+/g) || [])]
    .filter((p: string) => ROOTS.some(root => p.startsWith(root)) && fs.existsSync(p))
    .slice(0, 3).map((p: string) => {
      const root = ROOTS.find(x => p.startsWith(x))!;
      return { root, rel: path.relative(root, p) };
    });
  const keywords = [...new Set((r.prompt.match(/\b[A-Za-z][A-Za-z0-9_-]{4,}\b/g) || []))].slice(0, 2);
  const build = (files: string[]) => freshSource(files, r.root, { keywords, perFile: 2, budgetChars: 30_000 });

  const upper = build([r.rel]);
  const realisticFiles = priorPaths.filter(x => x.root === r.root).map(x => x.rel);
  const realistic = build(realisticFiles);

  const resultLines = r.result.split("\n").map((x: string) => x.trim()).filter((x: string) => x.length > 20).slice(0, 8);
  const overlap = (src: string) => resultLines.filter((ln: string) => src.includes(ln)).length;
  rows.push({
    tool: r.tool, file: r.rel.slice(0, 50), keywords,
    prior_files: realisticFiles.length,
    upper_path: upper.includes(r.rel), upper_lines: overlap(upper),
    realistic_path: realistic.includes(r.rel), realistic_lines: overlap(realistic),
  });
}

const avg = (k: string) => (rows.reduce((s, r) => s + r[k], 0) / Math.max(1, rows.length)).toFixed(2);
console.log(JSON.stringify({
  sampled_reads: rows.length,
  upper_bound_actual_path: { source_mentions_file: rows.filter(r => r.upper_path).length, avg_result_lines_present: avg("upper_lines") },
  realistic_from_prior_context: { source_mentions_file: rows.filter(r => r.realistic_path).length, avg_result_lines_present: avg("realistic_lines") },
  rows,
}, null, 2));
