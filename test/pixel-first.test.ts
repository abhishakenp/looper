import { test, expect } from "bun:test";
import { lastPrompt, evidencePack, textHash } from "../examples/extensions/pixel-first.js";

test("lastPrompt finds the final user message in OpenAI body", () => {
  expect(lastPrompt({ messages: [
    { role: "system", content: "sys" },
    { role: "user", content: "first" },
    { role: "assistant", content: "a" },
    { role: "user", content: "where is auth" },
  ] })).toBe("where is auth");
});

test("evidencePack includes best file, brief, and epistemics, bounded", () => {
  const pack = evidencePack({ best_file: "a.ts", brief: "exact lines", epistemics: { closed_world: true } },
    { steps: { scope: "P0 a.ts" }, calls_saved: 3 }, 500);
  expect(pack).toContain("best_file: a.ts");
  expect(pack).toContain("exact lines");
  expect(pack).toContain("call");
  expect(pack).toContain("[/PIXEL:EVIDENCE]");
  expect(pack.length).toBeLessThan(600);
});

test("stable hash", () => {
  expect(textHash("abc")).toBe(textHash("abc"));
  expect(textHash("abc")).not.toBe(textHash("abd"));
});
