/**
 * Synthetic OpenAI-compatible responses for pixel-driven tool-result turns.
 * Generic: no pixel knowledge. The harness sees these as ordinary assistant
 * messages and continues its loop without calling the LLM.
 */
import type { ProxyResponse } from "@looper/sdk";

export interface ToolCallSpec { id: string; name: string; arguments: string }

let seq = 0;
const nextId = () => `pixel-${Date.now().toString(36)}-${(seq++).toString(36)}`;

export function jsonResponse(text: string, toolCalls: ToolCallSpec[] = [], model = "looper-pixel"): ProxyResponse {
  return {
    status: 200,
    headers: { "content-type": "application/json", "x-looper-synthetic": "1" },
    body: JSON.stringify({
      id: nextId(), object: "chat.completion", created: Math.floor(Date.now() / 1000), model,
      choices: [{
        index: 0,
        message: {
          role: "assistant",
          content: text || null,
          ...(toolCalls.length ? { tool_calls: toolCalls.map(tc => ({ id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } })) } : {}),
        },
        finish_reason: toolCalls.length ? "tool_calls" : "stop",
      }],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    }),
  };
}

export function sseResponse(text: string, toolCalls: ToolCallSpec[] = [], model = "looper-pixel"): ProxyResponse {
  const id = nextId();
  const created = Math.floor(Date.now() / 1000);
  const chunk = (delta: any, finish: string | null = null) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created, model, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
  let body = chunk({ role: "assistant", content: text || null });
  for (const tc of toolCalls) {
    body += chunk({ tool_calls: [{ index: 0, id: tc.id, type: "function", function: { name: tc.name, arguments: tc.arguments } }] });
  }
  body += chunk({}, toolCalls.length ? "tool_calls" : "stop");
  body += "data: [DONE]\n\n";
  return { status: 200, headers: { "content-type": "text/event-stream", "cache-control": "no-cache", "x-looper-synthetic": "1" }, body };
}

export function syntheticResponse(opts: { text: string; toolCalls?: ToolCallSpec[]; stream?: boolean; model?: string }): ProxyResponse {
  return opts.stream ? sseResponse(opts.text, opts.toolCalls || [], opts.model) : jsonResponse(opts.text, opts.toolCalls || [], opts.model);
}
