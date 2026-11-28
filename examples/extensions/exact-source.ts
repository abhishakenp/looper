/**
 * Exact source, fresh, only the lines needed.
 *
 * Ported from the pre-proxy looper.ts (lines 316-432), the implementation that
 * fed the LLM verified line-numbered source so it never had to go wandering.
 * Pixel supplies symbol ranges and task-relevant line numbers; every range is
 * checked against disk because the index can lag an unsaved edit.
 */
import { execSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";

export interface SourceSlice {
  file: string;
  name: string;
  start: number;
  end: number;
  /** The index range did not match disk and was re-located by scanning the file. */
  relocated: boolean;
}

export interface SourceOptions {
  pixel?: string;
  budgetChars?: number;
  keywords?: string[];
  perFile?: number;
}

const SIGS_LINE_CAP = 200;
const SOURCE_CHAR_BUDGET = 30_000;

const normLine = (s: string): string => s.replace(/\s+/g, " ").trim().toLowerCase();

const diskLines = (cwd: string, file: string): string[] | null => {
  try { return readFileSync(join(cwd, file), "utf8").split("\n"); } catch { return null }
};

function indexSymbols(pixel: string, cwd: string, file: string): { name: string; sig: string; start: number; end: number }[] {
  try {
    const raw = execSync(`${pixel} list-signatures "${file}" --json 2>/dev/null`, { cwd, encoding: "utf8", timeout: 20_000, stdio: ["ignore", "pipe", "ignore"] });
    const parsed = JSON.parse(raw);
    return (parsed.symbols || []).slice(0, SIGS_LINE_CAP).map((s: any) => ({ name: s.name, sig: s.sig || "", start: s.start_line, end: s.end_line }));
  } catch { return [] }
}

/** Symbol ranges for these files, each verified against the current bytes. */
export function symbolSlices(files: string[], cwd: string, opts: SourceOptions = {}): SourceSlice[] {
  const pixel = opts.pixel || process.env.PIXEL_BIN || "pixel";
  const perFile = opts.perFile ?? 4;
  const out: SourceSlice[] = [];
  for (const file of files) {
    const lines = diskLines(cwd, file);
    if (!lines) continue;
    for (const s of indexSymbols(pixel, cwd, file).slice(0, perFile)) {
      const onDisk = lines[s.start - 1];
      const declared = normLine(s.sig).slice(0, 40) || normLine(s.name);
      const trustworthy = Boolean(onDisk) && declared.length > 0 && normLine(onDisk).includes(declared.replace(/[({<].*$/, ""));
      if (trustworthy) { out.push({ file, name: s.name, start: s.start, end: s.end, relocated: false }); continue }
      const at = lines.findIndex((l) => new RegExp(`\\b${s.name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`).test(l));
      if (at >= 0) out.push({ file, name: s.name, start: at + 1, end: Math.min(lines.length, at + 1 + (s.end - s.start)), relocated: true });
    }
  }
  return out;
}

/** Line-numbered exact source for the symbols in these files, fresh from disk. */
export function freshSource(files: string[], cwd: string, opts: SourceOptions = {}): string {
  const pixel = opts.pixel || process.env.PIXEL_BIN || "pixel";
  const budget = opts.budgetChars ?? SOURCE_CHAR_BUDGET;
  const keywords = opts.keywords || [];
  const slices = symbolSlices(files, cwd, { pixel, perFile: opts.perFile });
  const blocks: string[] = [];
  let used = 0;
  for (const slice of slices) {
    if (used >= budget) break;
    const lines = diskLines(cwd, slice.file);
    if (!lines) continue;
    const relevant = new Set<number>();
    for (const kw of keywords) {
      try {
        const result = execSync(`${pixel} search-content "${kw}" "${slice.file}" 2>/dev/null`, { cwd, encoding: "utf8", timeout: 10_000, stdio: ["ignore", "pipe", "ignore"] });
        for (const line of result.split("\n")) {
          const match = line.match(/:(\d+):/);
          if (match) {
            const ln = parseInt(match[1], 10);
            if (ln >= slice.start && ln <= slice.end) relevant.add(ln);
          }
        }
      } catch {}
    }
    const lineNums = relevant.size > 0 ? [...relevant].sort((a, b) => a - b) : [slice.start];
    const body = lineNums.map(ln => `${ln}| ${lines[ln - 1]}`).join("\n");
    const note = slice.relocated ? " (lines re-located on disk: the index was behind the file)" : "";
    const block = `${slice.file} — ${slice.name}${note}\n${body}`;
    if (used + block.length > budget) {
      blocks.push(`${slice.file} — ${slice.name}${note}\n… ${slice.end - slice.start + 1} line(s) elided by the context budget`);
      break;
    }
    blocks.push(block);
    used += block.length;
  }
  const covered = new Set(slices.map(s => s.file));
  for (const file of files) {
    if (covered.has(file) || used >= budget) continue;
    const lines = diskLines(cwd, file);
    if (!lines) continue;
    const head = lines.slice(0, 60).map((l, i) => `${i + 1}| ${l}`).join("\n");
    const block = `${file} — no symbols in the graph; ${lines.length} line(s) total, opening lines shown\n${head}${lines.length > 60 ? `\n… ${lines.length - 60} more line(s)` : ""}`;
    if (used + block.length > budget) break;
    blocks.push(block);
    used += block.length;
  }
  return blocks.join("\n\n");
}

/** What the spawn messages get instead of "go read these files". */
export function sourceSection(files: string[], cwd: string, opts: SourceOptions = {}): string {
  const src = freshSource(files, cwd, opts);
  if (!src) return "";
  return `## Exact source (fresh from disk, line-numbered; this IS the file — no need to read it again)\n${src}\n`;
}
