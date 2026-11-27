import { test, expect } from "bun:test";
import { completionDecision, trailingToolResults, declaredTools } from "../examples/extensions/pixel-loop.js";
import { jsonResponse, sseResponse, syntheticResponse } from "../packages/core/src/workflows/sse-response.js";
import { stripInjectedResponseBlocks } from "../packages/core/src/workflows/channels.js";

const FULL_EVIDENCE = `[PIXEL:EVIDENCE]\nbest_file: packages/core/src/config.ts\n[PIXEL:SCOPE] {"targets":[{"path":"packages/core/src/config.ts"}]}\n[PIXEL:SEMANTIC] {"hits":[{"path":"packages/core/src/config.ts"}]}\n${"x".repeat(500)}`;

test("real retrieval question with full evidence → pixel decides", () => {
  const d = completionDecision("noice. beautiful. so now can we see these things in config from ~/.looper/ ?", FULL_EVIDENCE, true);
  expect(d.done).toBe(true);
});

test("action / planning prompts always stay with LLM (real burst task)", () => {
  for (const p of [
    "yes. then do what unblocked and all until u nail these all out and then improve the plan we were creating with learnings from pi-ultimate",
    "refactor the auth plugin",
    "fix the failing test",
    "what do you suggest",
  ]) {
    expect(completionDecision(p, FULL_EVIDENCE, true).done).toBe(false);
  }
});

test("thin evidence or dirty review passes to LLM", () => {
  expect(completionDecision("where is config", "short", true).done).toBe(false);
  expect(completionDecision("where is config", FULL_EVIDENCE, false).done).toBe(false);
});

test("tool-result detection and declared tools", () => {
  const body = { messages: [{ role: "user" }, { role: "tool", content: "(no output)", tool_call_id: "t1" }], tools: [{ type: "function", function: { name: "shell", parameters: {} } }] };
  expect(trailingToolResults(body)[0].tool_call_id).toBe("t1");
  expect(declaredTools(body).has("shell")).toBe(true);
});

test("synthetic responses mirror the captured harness shape", () => {
  const j = jsonResponse("answer", [{ id: "t1", name: "shell", arguments: "{}" }]);
  const parsed = JSON.parse(j.body as string);
  expect(parsed.choices[0].message.tool_calls[0].function.name).toBe("shell");
  expect(parsed.choices[0].finish_reason).toBe("tool_calls");
  const s = sseResponse("answer");
  expect(s.body).toContain("data: [DONE]");
  expect(s.headers?.["content-type"]).toBe("text/event-stream");
  expect(syntheticResponse({ text: "x", stream: true }).body).toContain("data:");
});

test("pixel-answer tag is stripped on the next request (cache preserved)", () => {
  const original = { messages: [{ role: "user", content: "question" }] };
  const echoed = {
    messages: [
      original.messages[0],
      { role: "assistant", content: "\n\n<looper-ui:pixel-answer>\nretrieval answer\n</looper-ui:pixel-answer>" },
    ],
  };
  const stripped = stripInjectedResponseBlocks(echoed as any, ["[A-Za-z0-9_-]+"]);
  expect(stripped.removed.length).toBe(1);
  expect(stripped.body.messages[1].content).toBe("");
  expect(JSON.stringify(stripped.body.messages[0])).toBe(JSON.stringify(original.messages[0]));
});
