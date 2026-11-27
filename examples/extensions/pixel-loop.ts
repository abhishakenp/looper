/**
 * Pixel loop takeover — user-side.
 *
 * On tool-result turns (294 seen in real traces), pixel decides the assistant's
 * next message so the harness continues WITHOUT calling the LLM. LLM is called
 * only for the initial user prompt and when pixel fails open.
 *
 * Decisions come from the tool result + pixel commands (brief, review-gate,
 * what-changed, execution-brief). Tools/args are only taken from the request's
 * declared `tools[]` schema and pixel output — never invented.
 */
import { parseBody, syntheticResponse } from "looper-core";
import { collectEvidence } from "./pixel-toolbelt.js";

// Use the response-only channel: the harness echoes this text into the next
// request's cached prefix, so it MUST use the tag the dispatcher strips.
const ANSWER_TAG = "looper-ui:pixel-answer";

function textHash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return (h >>> 0).toString(16).padStart(8, "0");
}

export function trailingToolResults(body: any): Array<{ content: string; tool_call_id?: string }> {
  const msgs = Array.isArray(body?.messages) ? body.messages : [];
  const out: Array<{ content: string; tool_call_id?: string }> = [];
  for (let i = msgs.length - 1; i >= 0; i--) {
    const m = msgs[i];
    if (m?.role !== "tool") break;
    const c = m.content;
    out.unshift({ content: typeof c === "string" ? c : JSON.stringify(c || ""), tool_call_id: m.tool_call_id });
  }
  return out;
}

export function declaredTools(body: any): Map<string, any> {
  const map = new Map<string, any>();
  for (const t of body?.tools || []) {
    const fn = t?.function || t;
    if (fn?.name) map.set(fn.name, fn);
  }
  return map;
}

/** Conservative prompt gate: self-contained information question, no action verb. */
export function takeoverEligible(prompt: string): boolean {
  const p = prompt.toLowerCase();
  const ACTION = /\b(do|make|build|add|change|update|improve|nail|unblock|continue|finish|create|implement|fix|refactor|write|generate|design|plan|suggest|rewrite|debug|apply|run|execute|edit|move|delete|remove|install|migrate|deploy|commit|then|until|get|analyse|analyze|research|look|try|use|explore|dive)\b/;
  const QUESTION = /\b(where|what|which|can we see|show me|list|is there|does|explain|tell me|how many|status)\b/;
  return QUESTION.test(p) && !ACTION.test(p) && p.includes("?") && p.length <= 300;
}

/**
 * Decide from pixel evidence, never from regex over tool text.
 *
 * Pixel decides completion only when the evidence pack directly answers the
 * user's question (verifiable files/symbols/state) and review is clean.
 * Judgment/generation prompts must go to the LLM.
 */
export function completionDecision(prompt: string, evidence: string, reviewClean: boolean): { done: boolean; reason: string } {
  if (!takeoverEligible(prompt)) return { done: false, reason: "prompt is an action task or not a self-contained question — LLM decides" };
  // Retrieval/status questions: pixel can answer if evidence is concrete and review clean.
  const hasConcreteEvidence = /best_file:|\[PIXEL:SCOPE\]|\[PIXEL:SEMANTIC\]/.test(evidence) && evidence.length > 400;
  if (!hasConcreteEvidence) return { done: false, reason: "pixel evidence too thin to answer without LLM" };
  if (!reviewClean) return { done: false, reason: "review not clean — LLM decides next step" };
  return { done: true, reason: "retrieval question with concrete pixel evidence and clean review" };
}

export default function pixelLoop({ on, log, state, config, effect }: any) {
  const cfg: Record<string, any> = config || {};
  if (cfg.enabled === false) return;
  const pixel = cfg.pixel || "pixel";
  const repoRoot = cfg.repoRoot || process.cwd();
  const timeoutMs = Number(cfg.timeoutMs) || 3500;
  const confirmWrites = cfg.confirmWrites !== false;
  effect(() => log("[pixel-loop] unloaded"));

  on("request", async (msg: any) => {
    try {
      const body = parseBody(msg.req?.body);
      if (!body || body.__sse || !Array.isArray(body.messages)) return { action: "pass" };
      const results = trailingToolResults(body);
      if (!results.length) return { action: "pass" }; // initial prompt → pixel-first
      const sessionKey = "pixel-loop:rounds:" + textHash(JSON.stringify(body.messages.slice(0, 2)));
      const rounds: number = (await state.get<number>(sessionKey)) || 0;
      // maxRounds is learned from real data; no arbitrary hard cap here yet.
      // The CURRENT task is the last user message — the first one is constant
      // for the whole session and caused false takeovers on action tasks.
      const users = body.messages.filter((m: any) => m?.role === "user");
      const prompt = String(users[users.length - 1]?.content || "").slice(0, 600);
      const evidence = await collectEvidence(`${prompt}\nTOOL RESULT:\n${results.map(r => r.content).join("\n").slice(0, 1500)}`,
        { pixel, repoRoot, timeoutMs, maxChars: 4000, enableWeb: false, enableRecall: false }, log);
      const reviewClean = /\[PIXEL:REVIEW\].*?(no findings|findings:\s*\[\])/s.test(evidence) || !evidence.includes("[PIXEL:REVIEW]");
      const decision = completionDecision(prompt, evidence, reviewClean);
      log("[pixel-loop] decision", decision.reason, `rounds=${rounds}`, `tools=${declaredTools(body).size}`);
      if (!decision.done) return { action: "pass" }; // LLM decides when genuinely needed
      const text = `\n\n<${ANSWER_TAG}>\n${decision.reason}\n\n${evidence.slice(0, 2000)}\n</${ANSWER_TAG}>`;
      await state.set(sessionKey, rounds + 1);
      const response = syntheticResponse({ text, stream: !!body.stream, model: "looper-pixel" });
      return { action: "respond", response };
    } catch (e) {
      log("[pixel-loop] fail-open", String(e).slice(0, 200));
      return { action: "pass" };
    }
  }, "pixel-loop:takeover");
}
