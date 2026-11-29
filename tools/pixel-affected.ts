#!/usr/bin/env bun
/**
 * pixel-affected — pixel plugin: which tests and packages does the working-tree
 * diff reach? Pixel's call graph has no file-import edges, so `what-changed --tests`
 * finds nothing for re-exports and module-level dependencies. This computes the
 * transitive import closure of every test file (TypeScript AST, workspace packages
 * resolved through their package.json names) and reports the tests whose closure
 * contains a changed file.
 *
 * Usage: pixel-affected [repo-root]  -> JSON on stdout
 */
import ts from "typescript";
import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";

const git = (cwd: string, args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8" });

export const SKIP = /(^|\/)(node_modules|dist|\.claude|\.looper|\.worktrees|\.git)(\/|$)/;

/** Workspace package name -> entry file, from each package.json under the root's workspace globs. */
export const workspacePackages = (root: string): Map<string, string> => {
  const map = new Map<string, string>();
  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
  const dirs = new Set<string>();
  for (const glob of rootPkg.workspaces ?? []) {
    const base = glob.replace(/\/\*$/, "");
    const abs = path.join(root, base);
    if (!fs.existsSync(abs)) continue;
    for (const d of fs.readdirSync(abs)) dirs.add(path.join(abs, d));
  }
  for (const dir of dirs) {
    const pj = path.join(dir, "package.json");
    if (!fs.existsSync(pj)) continue;
    const name = JSON.parse(fs.readFileSync(pj, "utf8")).name;
    for (const entry of ["src/index.ts", "index.ts"]) {
      if (name && fs.existsSync(path.join(dir, entry))) { map.set(name, path.join(dir, entry)); break; }
    }
  }
  return map;
};

/** Module specifiers a source file imports, read from the AST (not text matching). */
export const specsOf = (file: string): string[] => {
  const sf = ts.createSourceFile(file, fs.readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
  const out: string[] = [];
  const visit = (n: ts.Node) => {
    if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier && ts.isStringLiteral(n.moduleSpecifier)) out.push(n.moduleSpecifier.text);
    else if (ts.isCallExpression(n) && (n.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(n.expression) && n.expression.text === "require")) && n.arguments[0] && ts.isStringLiteral(n.arguments[0])) out.push(n.arguments[0].text);
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return out;
};

/** Resolve one specifier from `from`: relative files, index files, workspace packages. */
export const resolve = (from: string, spec: string, pkgs: Map<string, string>): string | undefined => {
  if (pkgs.has(spec)) return pkgs.get(spec);
  if (!spec.startsWith(".")) return undefined;
  const base = path.resolve(path.dirname(from), spec.replace(/\.js$/, ""));
  for (const c of [base + ".ts", base + ".tsx", base + ".js", path.join(base, "index.ts")]) if (fs.existsSync(c)) return c;
  return undefined;
};

/** Every file reachable from `start` through imports (the file itself included). */
export const closure = (start: string, pkgs: Map<string, string>): Set<string> => {
  const seen = new Set<string>();
  const stack = [start];
  while (stack.length) {
    const f = stack.pop()!;
    if (seen.has(f)) continue;
    seen.add(f);
    for (const s of specsOf(f)) { const r = resolve(f, s, pkgs); if (r) stack.push(r); }
  }
  return seen;
};

/** Test files: *.test.ts / *.test.tsx anywhere in the repo outside skipped trees. */
export const testFiles = (root: string): string[] => {
  const out = git(root, ["ls-files", "--cached", "--others", "--exclude-standard"]).split("\n").filter(Boolean);
  return out.filter(f => /\.test\.tsx?$/.test(f) && !SKIP.test(f)).map(f => path.join(root, f));
};

/** Changed TypeScript files: tracked diffs against HEAD plus untracked files. */
export const changedFiles = (root: string): { ts: string[]; other: string[] } => {
  const names = [
    ...git(root, ["diff", "--name-only", "HEAD"]).split("\n"),
    ...git(root, ["ls-files", "--others", "--exclude-standard"]).split("\n"),
  ].filter(Boolean).filter(f => !SKIP.test(f));
  const unique = [...new Set(names)];
  return {
    ts: unique.filter(f => /\.tsx?$/.test(f)).map(f => path.join(root, f)).filter(f => fs.existsSync(f)),
    other: unique.filter(f => !/\.tsx?$/.test(f)),
  };
};

/** Workspace package name -> the names of workspace packages it depends on. */
export const workspaceDeps = (root: string, pkgs: Map<string, string>): Map<string, string[]> => {
  const names = new Set(pkgs.keys());
  const deps = new Map<string, string[]>();
  for (const [name, entry] of pkgs) {
    const pj = path.join(path.dirname(path.dirname(entry)), "package.json");
    const json = JSON.parse(fs.readFileSync(pj, "utf8"));
    const all = { ...(json.dependencies ?? {}), ...(json.devDependencies ?? {}), ...(json.peerDependencies ?? {}) };
    deps.set(name, Object.keys(all).filter(d => names.has(d) && d !== name));
  }
  return deps;
};

/** Packages that depend, directly or transitively, on any of `seeds` (seeds included). */
export const dependentsClosure = (seeds: string[], deps: Map<string, string[]>): string[] => {
  const out = new Set(seeds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [name, ds] of deps) if (!out.has(name) && ds.some(d => out.has(d))) { out.add(name); grew = true; }
  }
  return [...out].sort();
};

export const affected = (root: string) => {
  const pkgs = workspacePackages(root);
  const changed = changedFiles(root);
  const changedSet = new Set(changed.ts);
  const tests = testFiles(root);
  const affectedTests = tests.filter(t => [...closure(t, pkgs)].some(f => changedSet.has(f)));
  // A package is changed when one of its TypeScript files changed (its src/ or any sibling file).
  const pkgDir = (entry: string) => path.dirname(path.dirname(entry)) + "/";
  const changedPkgs = [...pkgs.entries()].filter(([, entry]) => [...changedSet].some(f => f.startsWith(pkgDir(entry)))).map(([name]) => name);
  const deps = workspaceDeps(root, pkgs);
  const typecheckPkgs = dependentsClosure(changedPkgs, deps);
  return {
    method: "import-closure (TypeScript AST, workspace packages resolved by package.json name)",
    changed_ts: changed.ts.map(f => path.relative(root, f)),
    changed_other: changed.other,
    affected_tests: affectedTests.map(f => path.relative(root, f)),
    affected_packages: changedPkgs,
    typecheck_packages: typecheckPkgs,
    typecheck_projects: typecheckPkgs.map(p => path.relative(root, path.join(pkgDir(pkgs.get(p)!), "tsconfig.json"))).filter(p => fs.existsSync(path.join(root, p))),
    tests_total: tests.length,
  };
};

if (import.meta.main) {
  const root = path.resolve(process.argv[2] ?? git(process.cwd(), ["rev-parse", "--show-toplevel"]).trim());
  process.stdout.write(JSON.stringify(affected(root), null, 2) + "\n");
}
