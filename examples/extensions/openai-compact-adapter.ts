/**
 * Bridge between OpenAI-shaped request messages and fast-jev-compaction's
 * Claude-Code-shaped Message. Nothing is rewritten except a reversible role
 * marker for system messages; all text stays verbatim.
 */
import type { Message } from "fast-jev-compaction";

const SYS = "\u0000looper:system\u0000";

export interface Packed {
  messages: Message[];
  originalCalls: Map<string, any>;
}

export function toPackageMessages(openai: any[]): Packed {
  const originalCalls = new Map<string, any>();
  const messages: Message[] = [];
  for (const m of openai || []) {
    if (m?.role === "assistant" && Array.isArray(m.tool_calls)) {
      const toolUses = m.tool_calls.map((tc: any) => {
        if (tc?.id) originalCalls.set(tc.id, tc);
        let input: Record<string, unknown> = {};
        try { input = JSON.parse(tc?.function?.arguments || "{}"); } catch {}
        return { tool_use_id: String(tc?.id || ""), tool: String(tc?.function?.name || "?"), input };
      });
      messages.push({ role: "assistant", text: typeof m.content === "string" ? m.content : "", toolUses });
    } else if (m?.role === "tool") {
      messages.push({
        role: "user",
        text: "",
        toolUses: [],
        toolResults: [{ tool_use_id: String(m.tool_call_id || ""), text: typeof m.content === "string" ? m.content : JSON.stringify(m.content || "") }],
      });
    } else if (m?.role === "system") {
      messages.push({ role: "user", text: SYS + String(m.content || ""), toolUses: [] });
    } else {
      messages.push({ role: "user", text: typeof m?.content === "string" ? m.content : "", toolUses: [] });
    }
  }
  return { messages, originalCalls };
}

export function fromPackageMessages(packed: Packed, compacted: Message[]): any[] {
  const out: any[] = [];
  for (const m of compacted) {
    const text = m.text || "";
    if (text.startsWith(SYS)) {
      out.push({ role: "system", content: text.slice(SYS.length) });
      continue;
    }
    if (m.toolUses?.length) {
      const toolCalls = m.toolUses.map(t => {
        const orig = packed.originalCalls.get(t.tool_use_id);
        if (orig) return { ...orig, function: { ...(orig.function || {}), arguments: JSON.stringify(t.input) } };
        return { id: t.tool_use_id, type: "function", function: { name: t.tool, arguments: JSON.stringify(t.input) } };
      });
      out.push({ role: "assistant", content: text || null, tool_calls: toolCalls });
      // Tool results that lost their call are dropped by applyDecisions; emit
      // only results whose call survived.
      const ids = new Set(m.toolUses.map(t => t.tool_use_id));
      for (const t of m.toolUses) {
        if (t.text === undefined) continue;
        if (!ids.has(t.tool_use_id)) continue;
        out.push({ role: "tool", content: t.text, tool_call_id: t.tool_use_id });
      }
      continue;
    }
    for (const r of m.toolResults || []) {
      out.push({ role: "tool", content: r.text, tool_call_id: r.tool_use_id });
    }
    if (!m.toolResults?.length && text) out.push({ role: m.role === "assistant" ? "assistant" : "user", content: text });
  }
  return out;
}
