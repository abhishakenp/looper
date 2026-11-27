import { test, expect } from "bun:test";
import { PIXEL_COMMANDS, commandsFor, substitute, TOTAL_COMMANDS } from "../examples/extensions/pixel-commands.js";

test("registry covers all audited core groups and plugins", () => {
  expect(TOTAL_COMMANDS).toBeGreaterThanOrEqual(55);
  const names = new Set(PIXEL_COMMANDS.map(c => c.name));
  for (const n of ["brief", "scope-task", "search-content", "search-meaning", "search-history",
    "find-symbol", "list-signatures", "repo-map", "pack-context", "impact", "who-calls",
    "what-changed", "review-gate", "resolve", "web-search", "recall",
    "task-state status", "classify", "leases", "guard", "approve"]) {
    expect(names.has(n), `missing ${n}`).toBe(true);
  }
});

test("never auto-call mutating or network-quota commands", () => {
  const bad = ["plan", "classify", "approve", "taskpack"];
  for (const c of PIXEL_COMMANDS) {
    if (bad.includes(c.name)) expect(c.safeAuto, `${c.name} must not be auto-safe`).toBe(false);
  }
});

test("argv substitution is deterministic and group filtering works", () => {
  const c = commandsFor("retrieve").find(x => x.argv.some(a => a.includes("{prompt}")))!;
  expect(substitute(c.argv, "auth", "/repo").join(" ")).toContain("auth");
  expect(commandsFor("nonexistent")).toEqual([]);
});
