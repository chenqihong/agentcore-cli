import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import ts from "typescript";

// The registry, the profiles, the release.ts files and common/ are imported from src/core/ (the
// hooks), so an import of theirs that leads back into src/core/ can close a cycle; a module read on
// such a cycle while it loads fails with a ReferenceError (TDZ), depending on which module loads
// first. These keep every module here off any cycle, and loadable on its own.

const SRC = resolve(import.meta.dir, "..");
const HERE = import.meta.dir;

function sourceFiles(folder: string): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const path = join(folder, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    const shipped =
      /\.tsx?$/.test(entry.name) &&
      !/\.test\.tsx?$/.test(entry.name) &&
      !entry.name.includes("test-support");
    return shipped ? [path] : [];
  });
}

const MODULES = sourceFiles(HERE).sort();
const name = (path: string) => relative(SRC, path).split("\\").join("/");

function resolveImport(from: string, specifier: string): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const base = resolve(dirname(from), specifier);
  const candidates = [
    base,
    `${base}.ts`,
    `${base}.tsx`,
    join(base, "index.ts"),
    join(base, "index.tsx"),
  ];
  return candidates.find(
    (path) => /\.tsx?$/.test(path) && existsSync(path) && statSync(path).isFile(),
  );
}

/** The modules `file` loads when it loads: its imports and re-exports, less the type-only ones. */
function runtimeImports(file: string): string[] {
  const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest);
  const found: string[] = [];
  for (const node of source.statements) {
    let specifier: ts.Expression | undefined;
    if (ts.isImportDeclaration(node)) {
      const clause = node.importClause;
      const typeOnly =
        clause !== undefined &&
        (clause.isTypeOnly ||
          (clause.name === undefined &&
            clause.namedBindings !== undefined &&
            ts.isNamedImports(clause.namedBindings) &&
            clause.namedBindings.elements.length > 0 &&
            clause.namedBindings.elements.every((element) => element.isTypeOnly)));
      if (!typeOnly) specifier = node.moduleSpecifier;
    } else if (ts.isExportDeclaration(node) && !node.isTypeOnly) {
      specifier = node.moduleSpecifier;
    }
    if (specifier && ts.isStringLiteral(specifier)) {
      const target = resolveImport(file, specifier.text);
      if (target) found.push(target);
    }
  }
  return found;
}

const graph = new Map<string, string[]>();
function importsOf(file: string): string[] {
  let found = graph.get(file);
  if (!found) {
    found = runtimeImports(file);
    graph.set(file, found);
  }
  return found;
}

/** An import path from `start` back to itself, or undefined. */
function cycleThrough(start: string): string[] | undefined {
  const parent = new Map<string, string>();
  const queue = [start];
  const seen = new Set<string>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    for (const next of importsOf(file)) {
      if (next === start) {
        // Walk back from `file` to `start`, then read it forwards: start -> ... -> file -> start.
        const back = [file];
        while (back[back.length - 1] !== start) back.push(parent.get(back[back.length - 1]!)!);
        return [...back.reverse(), start].map(name);
      }
      if (seen.has(next)) continue;
      seen.add(next);
      parent.set(next, file);
      queue.push(next);
    }
  }
  return undefined;
}

describe("thirdPartyAgents modules and import cycles", () => {
  test("the modules checked include the registry, both profiles, both release.ts and common/", () => {
    const names = MODULES.map(name);
    for (const expected of [
      "thirdPartyAgents/agents.ts",
      "thirdPartyAgents/index.ts",
      "thirdPartyAgents/handlers.ts",
      "thirdPartyAgents/codex/profile.ts",
      "thirdPartyAgents/cc/profile.ts",
      "thirdPartyAgents/codex/release.ts",
      "thirdPartyAgents/cc/release.ts",
      "thirdPartyAgents/common/agent.ts",
      "thirdPartyAgents/common/view.ts",
    ])
      expect(names).toContain(expected);
    expect(names.filter((n) => n.startsWith("thirdPartyAgents/common/")).length).toBe(
      readdirSync(join(HERE, "common")).filter((f) => f.endsWith(".ts") && !f.endsWith(".test.ts"))
        .length,
    );
  });

  test.each(MODULES.map(name))("%s is on no import cycle", (module) => {
    const cycle = cycleThrough(join(SRC, module));
    expect(cycle === undefined ? "no cycle" : cycle.join(" -> ")).toBe("no cycle");
  });

  test.each(MODULES.map(name))(
    "%s loads on its own, in a new process",
    (module) => {
      const run = spawnSync(
        process.execPath,
        ["-e", `await import(${JSON.stringify(join(SRC, module))});`],
        { encoding: "utf8", cwd: resolve(SRC, "..") },
      );
      expect(run.status === 0 ? "loaded" : `exit ${run.status}: ${run.stderr}`).toBe("loaded");
    },
    30_000,
  );
});
