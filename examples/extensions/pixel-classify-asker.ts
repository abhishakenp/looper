/**
 * JevAsker backed by `pixel classify` — the sanctioned cheap Jev seam.
 *
 * Ported from the local pixel-classify-files extension: one classify call per
 * `noul` question, yes/no labels, `noul = probs.yes`. No TypeSafe/OpenRouter key
 * is needed beyond pixel's own configured engine.
 */
import { execFile } from "node:child_process";
import type { JevAsker, JevQuestions, JevResponse, JevState } from "fast-jev-compaction";

export interface ClassifyResult { predicted: string; probs: Record<string, number>; confidence: number; model?: string; provider?: string; ms: number }

const asText = (v: unknown): string => (typeof v === "string" ? v : JSON.stringify(v));

export class PixelClassifyAsker implements JevAsker {
  private pixel: string;
  private timeoutMs: number;
  private concurrency: number;
  private preset?: string;
  private resultHeads: Map<string, string>;
  private log: (...a: any[]) => void;

  constructor(o: { pixel?: string; timeoutMs?: number; concurrency?: number; remotePreset?: string; resultHeads?: Map<string, string>; log?: (...a: any[]) => void } = {}) {
    this.pixel = o.pixel || process.env.PIXEL_BIN || "pixel";
    this.timeoutMs = o.timeoutMs || 90_000;
    this.concurrency = o.concurrency || 4;
    this.preset = o.remotePreset;
    this.resultHeads = o.resultHeads || new Map();
    this.log = o.log || (() => {});
  }

  async classify(stateText: string, context: string, criteria: Record<string, string | null>): Promise<ClassifyResult> {
    const args = ["classify", `--context=${context}`, "--json", "--metrics=off"];
    if (this.preset) args.push(`--remote-preset=${this.preset}`);
    for (const label of Object.keys(criteria)) args.push(`--label=${label}`);
    for (const [label, criterion] of Object.entries(criteria)) if (criterion) args.push(`--criterion=${label}=${criterion}`);
    args.push("--", stateText);
    const started = performance.now();
    return new Promise<ClassifyResult>((resolve, reject) => {
      execFile(this.pixel, args, { timeout: this.timeoutMs, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
        if (err) return reject(new Error(`pixel classify failed: ${(stderr || err.message).trim().slice(0, 300)}`));
        let parsed: any;
        try { parsed = JSON.parse(stdout); } catch { return reject(new Error(`pixel classify returned non-JSON: ${stdout.slice(0, 200)}`)); }
        if (parsed.ok === false || parsed.error) return reject(new Error(`pixel classify: ${parsed.error?.message ?? "error"}`));
        const probs: Record<string, number> = parsed.probs ?? {};
        resolve({
          predicted: parsed.predicted,
          probs,
          confidence: parsed.snapshot?.confidence ?? probs[parsed.predicted] ?? 0,
          model: parsed.snapshot?.model,
          provider: parsed.snapshot?.provider,
          ms: Math.round(performance.now() - started),
        });
      });
    });
  }

  /** State is the package's fitted {context, goal, history}; render it as text. */
  private stateText(state: JevState): string {
    if (typeof state === "string") return state;
    const s: any = state;
    return `${s.context || ""}\n\ngoal: ${s.goal || ""}\n\nhistory:\n${JSON.stringify(s.history || state)}`;
  }

  async ask(state: JevState, questions: JevQuestions): Promise<JevResponse> {
    // Measured: passing the fitted history as `text` and the question as
    // `--context` made Jev answer ~0.01 for every question (all calls dropped,
    // including results still quoted by later turns). pixel classify judges the
    // `text`; so the QUESTION must be in the state, with the rubric in context.
    const history = this.stateText(state);
    const entries = Object.entries(questions);
    const answers: Record<string, any> = {};
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const [id, q] = entries[next++];
        try {
          if (q.type !== "noul") throw new Error(`unsupported question type ${q.type}`);
          // fast-jev-compaction's Jev asker uses native noul probabilities and
          // sends no criteria. pixel classify is label-based: without a rubric
          // it returned near-zero for `yes` on every question (measured: median
          // 0.03, max 0.33) and dropped results still referenced later. Supply
          // the missing rubric explicitly.
          const criteria: Record<string, string | null> = q.criteria?.true || q.criteria?.false
            ? { yes: q.criteria.true ?? "the statement is true", no: q.criteria.false ?? "the statement is false" }
            : { yes: "Yes — the statement is true; keep this information", no: "No — the statement is false; it is safe to discard" };
          const question = asText(q.instructions);
          // fitState replaces tool outputs with "ok, N chars (omitted)". For
          // result questions that hides the very evidence needed to judge.
          // Add a bounded excerpt for THIS call only — a few hundred chars,
          // not the full history.
          const callId = id.match(/^(?:call|result)_(t\d+)$/)?.[1];
          const excerpt = callId && this.resultHeads.get(callId);
          const text = excerpt ? `${question}\n\nresult excerpt (${callId}):\n${excerpt}\n\n${history}` : `${question}\n\n${history}`;
          const r = await this.classify(text, "Judge whether the statement at the top is true using the history below. Answer yes or no.", criteria);
          answers[id] = { type: "noul", noul: r.probs.yes ?? (r.predicted === "yes" ? 1 : 0) };
        } catch (e) {
          this.log("[pixel-classify-asker] question failed", id, String(e).slice(0, 160));
          // Fail closed for this question: keep the call and its result verbatim.
          answers[id] = { type: "noul", noul: 1 };
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(this.concurrency, entries.length) }, worker));
    return { answers, usage: {} };
  }
}
