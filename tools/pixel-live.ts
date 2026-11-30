#!/usr/bin/env bun
/**
 * pixel-live — pixel plugin: read-only snapshot of live machine state for a task.
 * Answers questions the repo index cannot: which processes run, what listens on which
 * port, which launchd jobs are loaded. Read-only: it never signals, starts or edits.
 *
 * Usage: pixel live [processes|ports|services|all] [--filter <regex>] [--limit N]  -> JSON
 */
import { execFileSync } from "node:child_process";

const run = (bin: string, args: string[]) => {
  try {
    return execFileSync(bin, args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 10_000, maxBuffer: 8 << 20 });
  } catch (e: any) {
    return e?.stdout ?? "";
  }
};

/** Secrets never leave this tool: arguments that look like credentials are masked. */
export const redact = (s: string): string =>
  s
    .replace(/(sk-[A-Za-z0-9_-]{8,}|hf_[A-Za-z0-9]{8,}|ghp_[A-Za-z0-9]{8,}|oat01-[A-Za-z0-9_-]{8,})/g, "<redacted>")
    .replace(/(--?(?:token|password|secret|key|api[-_]?key)[=\s]+)\S+/gi, "$1<redacted>");

export interface Proc { pid: number; ppid: number; cpu: number; rssKB: number; etime: string; cmd: string }

/** Parse `ps -axo pid,ppid,pcpu,rss,etime,command`, sorted by memory. */
export const parsePs = (out: string, filter?: RegExp): Proc[] =>
  out.split("\n").slice(1).map(l => l.trim()).filter(Boolean).map(l => {
    const m = l.match(/^(\d+)\s+(\d+)\s+([\d.]+)\s+(\d+)\s+(\S+)\s+(.*)$/);
    return m ? { pid: +m[1], ppid: +m[2], cpu: +m[3], rssKB: +m[4], etime: m[5], cmd: redact(m[6]).slice(0, 160) } : null;
  }).filter((p): p is Proc => !!p && (!filter || filter.test(p.cmd))).sort((a, b) => b.rssKB - a.rssKB);

/** Parse `lsof -iTCP -sTCP:LISTEN -P -n`: command, pid, user, address. */
export const parseListeners = (out: string): Array<{ cmd: string; pid: number; addr: string }> =>
  out.split("\n").slice(1).map(l => l.trim().split(/\s+/)).filter(c => c.length >= 9).map(c => ({ cmd: c[0], pid: +c[1], addr: c[8] }));

/** Parse `launchctl list`: pid, status, label. */
export const parseLaunchd = (out: string, filter?: RegExp): Array<{ pid: string; status: string; label: string }> =>
  out.split("\n").slice(1).map(l => l.trim().split(/\s+/)).filter(c => c.length >= 3).map(c => ({ pid: c[0], status: c[1], label: c[2] }))
    .filter(s => !filter || filter.test(s.label));

if (import.meta.main) {
  const args = process.argv.slice(2);
  const what = args.find(a => !a.startsWith("--")) ?? "all";
  const fi = args.indexOf("--filter");
  const filter = fi >= 0 ? new RegExp(args[fi + 1], "i") : undefined;
  const li = args.indexOf("--limit");
  const limit = li >= 0 ? Number(args[li + 1]) : 25;
  const out: Record<string, unknown> = { captured_at: new Date().toISOString(), read_only: true };
  if (what === "processes" || what === "all") out.processes = parsePs(run("ps", ["-axo", "pid,ppid,pcpu,rss,etime,command"]), filter).slice(0, limit);
  if (what === "ports" || what === "all") out.listening = parseListeners(run("lsof", ["-iTCP", "-sTCP:LISTEN", "-P", "-n"])).slice(0, limit);
  if (what === "services" || what === "all") out.launchd = parseLaunchd(run("launchctl", ["list"]), filter).slice(0, limit);
  process.stdout.write(JSON.stringify(out, null, 2) + "\n");
}
