import { test, expect } from "bun:test";
import { usageFrom, shouldCompact, compactRequest, dedupeToolResults, fastCompact } from "../examples/extensions/cache-compaction.js";
import { toPackageMessages, fromPackageMessages } from "../examples/extensions/openai-compact-adapter.js";

const prefixHash = (msgs: any[]) => {
  const s = JSON.stringify(msgs.slice(0, 3));
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16);
};

const body = (n: number) => ({
  messages: [
    { role: "system", content: "SYS" },
    { role: "user", content: "the task" },
    ...Array.from({ length: n }, (_, i) => i % 3 === 0
      ? { role: "assistant", content: "", tool_calls: [{ id: `t${i}`, function: { name: "read", arguments: "{}" } }] }
      : { role: "tool", content: i % 6 === 1 ? "(no output)" : `result ${i} `.repeat(60), tool_call_id: `t${i - (i % 3 === 1 ? 1 : 2)}` }),
  ],
  tools: [{ type: "function", function: { name: "read" } }],
});

test("usageFrom reads real SSE usage shape", () => {
  const sse = [
    "data: " + JSON.stringify({ choices: [{ delta: { content: "x" } }] }) + "\n\n",
    "data: " + JSON.stringify({ choices: [{ delta: {} }], usage: { prompt_tokens: 226539, prompt_tokens_details: { cached_tokens: 2048 } } }) + "\n\n",
    "data: [DONE]\n\n",
  ].join("");
  const u = usageFrom(sse);
  expect(u?.prompt).toBe(226539);
  expect(u?.cached).toBe(2048);
  expect(u!.ratio).toBeLessThan(0.02);
});

test("shouldCompact fires on measured miss, not on normal cache hit", () => {
  expect(shouldCompact({ prompt: 226539, cached: 2048, ratio: 2048 / 226539, ts: 0 }, {})).toBe(true);
  expect(shouldCompact({ prompt: 226539, cached: 206048, ratio: 206048 / 226539, ts: 0 }, {})).toBe(false);
  expect(shouldCompact({ prompt: 461, cached: 0, ratio: 0, ts: 0 }, {})).toBe(false);
});

test("compacted prefix is stable across successive requests", () => {
  const b1 = body(60), b2 = body(64);
  const c1 = compactRequest(b1, 20)!;
  const anchor = { ledger: c1.stats.ledger, firstUserHash: "x", baseline: 226539, keepRecent: 20, dropped: c1.stats.dropped, at: 0 };
  const c2 = compactRequest(b2, 20, anchor)!;
  expect(prefixHash(c1.body.messages)).toBe(prefixHash(c2.body.messages));
  expect(c2.body.messages[2].content).toBe(c1.body.messages[2].content);
  expect(c2.stats.dropped).toBeGreaterThan(0);
  expect(c2.body.tools).toEqual(b2.tools);
});

test("tool-result dedupe removes repeats and leaves prefix untouched", () => {
  const b = body(30);
  const before = prefixHash(b.messages.slice(0, 3));
  const d = dedupeToolResults(b, 2);
  expect(d.removed).toBeGreaterThan(0);
  expect(prefixHash(d.body.messages.slice(0, 3))).toBe(before);
  expect(d.body.messages.some((m: any) => String(m.content || "").includes("looper:dedup"))).toBe(true);
});

test("adapter round-trips system text and tool call ids verbatim", () => {
  const b = body(4);
  const packed = toPackageMessages(b.messages);
  const out = fromPackageMessages(packed, packed.messages);
  expect(out[0]).toEqual(b.messages[0]);
  const tc = out.find((m: any) => m.tool_calls)?.tool_calls?.[0];
  expect(tc?.id).toBe("t0");
});

test("fast compaction preserves all text verbatim and drops stale results", async () => {
  const b = body(60);
  const asAny: any = {
    ask: async (_state: any, questions: Record<string, any>) => {
      const answers: Record<string, any> = {};
      for (const id of Object.keys(questions)) {
        // Keep every call, drop old results, keep recent ones (noul = p(yes)).
        const n = Number(id.match(/t(\d+)/)?.[1] || 0);
        answers[id] = { type: "noul", noul: id.startsWith("call_") ? 0.95 : (n < 40 ? 0.05 : 0.95) };
      }
      return { answers };
    },
  };
  const r = await fastCompact(b, { asker: asAny, preserveRecentMessages: 6 }, () => {});
  expect(r).toBeDefined();
  expect(r!.reduction).toBeGreaterThan(0);
  const originalText = b.messages.filter((m: any) => typeof m.content === "string" && m.content.length > 0 && m.role !== "tool").map((m: any) => m.content);
  const afterText = r!.body.messages.filter((m: any) => typeof m.content === "string" && m.content.length > 0 && m.role !== "tool").map((m: any) => m.content);
  for (const t of originalText) expect(afterText).toContain(t);
  expect(JSON.stringify(r!.body.tools)).toBe(JSON.stringify(b.tools));
});
