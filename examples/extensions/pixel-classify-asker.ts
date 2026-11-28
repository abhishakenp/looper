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
  private log: (...a: any[]) => void;

  constructor(o: { pixel?: string; timeoutMs?: number; concurrency?: number; remotePreset?: string; log?: (...a: any[]) => void } = {}) {
    this.pixel = o.pixel || process.env.PIXEL_BIN || "pixel";
    this.timeoutMs = o.timeoutMs || 90_000;
    this.concurrency = o.concurrency || 4;
    this.preset = o.remotePreset;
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
    const text = this.stateText(state);
    const entries = Object.entries(questions);
    const answers: Record<string, any> = {};
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const [id, q] = entries[next++];
        try {
          if (q.type !== "noul") throw new Error(`unsupported question type ${q.type}`);
          const criteria = { yes: q.criteria?.true ?? null, no: q.criteria?.false ?? null };
          const r = await this.classify(text, `${asText(q.instructions)} Answer yes or no.`, criteria);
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
