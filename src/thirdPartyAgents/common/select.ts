import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { AGENT_KINDS, AGENT_TEMPLATE_COMMANDS } from "../agents";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
  DEPLOYED_STATE_RELATIVE_PATH,
  stackReferenceOf,
} from "../../core/project/backends/cdk/deployedState";
import { InputValidationError, ResourceNotFoundError } from "../../errors";
import type { Project } from "../../handlers/project/types";
import { TEMPLATE_TAG_KEY } from "../../projectSchemas/tags";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { CONFIG_FILE, CREATED_AT_TAG_KEY } from "./agent";
import { isThirdPartyRuntime, THIRD_PARTY_AGENTS } from "../agents";

/**
 * Which third-party agent runtime `agentcore view config` and `view outputs` show. Nothing is
 * stored for this: the runtimes, their agent type (the `agentcore:template` tag) and their
 * creation time (the `agentcore:created-at` tag) come from agentcore.json, their config file from
 * their code folder. Their ARNs are in the deployed stack's outputs, not in a local file: deploy
 * records only the stack (`stackArn` in agentcore/.cli/deployed-state.json), and the CLI reads the
 * runtime ARN from the stack (src/core/project/backends/cdk.ts, resolveProjectResources). The
 * view looks them up (read-only) through ArnLookup, only for targets the state records a stack for.
 */

export type AgentRuntime = Pick<ProjectRuntime, "name" | "codeLocation" | "tags">;

/** agentcore:template tag value -> agent type, the same names agent-config.json uses. */
const AGENT_BY_TAG: Record<string, string> = Object.fromEntries(
  THIRD_PARTY_AGENTS.map((agent) => [agent.tagValue, agent.name]),
);

/** Per project: target -> runtime name -> ARN, and target -> why the lookup failed. */
export type ArnLookup = {
  arns: Record<string, Record<string, string>>;
  errors: Record<string, string>;
};
const NO_ARNS: ArnLookup = { arns: {}, errors: {} };

export type AgentRow = {
  name: string;
  agent: string;
  /** UTC, to the second; undefined for a runtime added before the tag existed. */
  createdAt?: string;
  config: string;
  /** In the given target; undefined when not deployed there, or when the lookup failed. */
  arn?: string;
  /** Why the ARN could not be read, for a target that has a deployed stack. */
  arnError?: string;
};

export type ViewSelection =
  | { kind: "one"; runtime: AgentRuntime; target?: string }
  | { kind: "list"; rows: AgentRow[]; target: string };

export function agentRuntimes(project: Pick<Project, "spec">): AgentRuntime[] {
  return project.spec.runtimes.filter(isThirdPartyRuntime);
}

/**
 * The targets this project was deployed to: those its deployed state records a stack for
 * (stackReferenceOf, the CLI's own test). Empty before the first deploy. Only reads the file.
 */
export function deployedTargets(project: Pick<Project, "rootPath">): string[] {
  const path = join(project.rootPath, DEPLOYED_STATE_RELATIVE_PATH);
  if (!existsSync(path)) return [];
  try {
    const state = JSON.parse(readFileSync(path, "utf8")) as {
      targets?: Record<string, Parameters<typeof stackReferenceOf>[0]>;
    };
    return Object.entries(state.targets ?? {})
      .filter(([, entry]) => stackReferenceOf(entry) !== undefined)
      .map(([target]) => target);
  } catch {
    return [];
  }
}

/**
 * Oldest first, by the created-at tag (an ISO UTC timestamp, so plain string order is time order;
 * not localeCompare, whose locale rules reorder punctuation and digits); a runtime without the tag
 * after the others; then by name.
 */
export function byCreatedThenName(a: AgentRow, b: AgentRow): number {
  if (a.createdAt !== b.createdAt) {
    if (a.createdAt === undefined) return 1;
    if (b.createdAt === undefined) return -1;
    return a.createdAt < b.createdAt ? -1 : 1;
  }
  return a.name < b.name ? -1 : a.name > b.name ? 1 : 0;
}

export function agentRows(
  project: Pick<Project, "rootPath" | "spec">,
  target: string,
  lookup: ArnLookup = NO_ARNS,
): AgentRow[] {
  const arns = lookup.arns[target] ?? {};
  const error = lookup.errors[target];
  return agentRuntimes(project)
    .map((runtime) => ({
      name: runtime.name,
      agent: AGENT_BY_TAG[runtime.tags?.[TEMPLATE_TAG_KEY] ?? ""] ?? "unknown",
      createdAt: runtime.tags?.[CREATED_AT_TAG_KEY],
      config: `${runtime.codeLocation}/${CONFIG_FILE}`,
      arn: arns[runtime.name],
      ...(arns[runtime.name] === undefined && error !== undefined && { arnError: error }),
    }))
    .sort(byCreatedThenName);
}

/** The real path, so a symlinked folder (/var vs /private/var on macOS) still compares equal. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return resolve(path);
  }
}

export function isInside(folder: string, path: string): boolean {
  const rel = relative(real(folder), real(path));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

/**
 * - `--name` and `--arn` together: refused;
 * - `--name`: that runtime;
 * - `--arn`: the runtime the deployed state records with that ARN, in any target;
 * - run in a runtime's code folder (or below it): that runtime;
 * - one runtime in the project: it;
 * - several: the list, oldest first.
 */
export function chooseAgentRuntime(
  project: Pick<Project, "rootPath" | "spec">,
  options: { name?: string; arn?: string; cwd: string; target: string; lookup?: ArnLookup },
): ViewSelection {
  const lookup = options.lookup ?? NO_ARNS;
  const runtimes = agentRuntimes(project);
  if (options.name !== undefined && options.arn !== undefined) {
    throw new InputValidationError("pass --name or --arn, not both");
  }
  if (options.name !== undefined) {
    const runtime = runtimes.find((candidate) => candidate.name === options.name);
    if (runtime) return { kind: "one", runtime };
    throw new ResourceNotFoundError(
      `no ${AGENT_KINDS} runtime '${options.name}' in this project. ${AGENT_KINDS} runtimes: ${runtimes.map((r) => r.name).join(", ") || "none"}.`,
    );
  }
  if (options.arn !== undefined) {
    const known: string[] = [];
    for (const [target, arns] of Object.entries(lookup.arns)) {
      for (const [name, arn] of Object.entries(arns)) {
        const runtime = runtimes.find((candidate) => candidate.name === name);
        if (!runtime) continue;
        if (matchesArn(arn, options.arn)) return { kind: "one", runtime, target };
        known.push(runtimeIdOf(arn));
      }
    }
    throw new ResourceNotFoundError(
      `no ${AGENT_KINDS} runtime of this project was deployed with ARN or runtime ID ${options.arn}. ` +
        (known.length
          ? `Deployed ${AGENT_KINDS} runtimes: ${known.join(", ")}.`
          : "None is deployed yet."),
    );
  }
  if (runtimes.length === 0) {
    throw new InputValidationError(
      `this project has no ${AGENT_KINDS} runtime: 'agentcore view' shows the config and outputs of projects made with ${AGENT_TEMPLATE_COMMANDS}`,
    );
  }
  const here = runtimes.find((runtime) =>
    isInside(resolve(project.rootPath, runtime.codeLocation), options.cwd),
  );
  if (here) return { kind: "one", runtime: here };
  if (runtimes.length === 1) return { kind: "one", runtime: runtimes[0]! };
  return { kind: "list", rows: agentRows(project, options.target, lookup), target: options.target };
}

/**
 * The runtime ID: the last part of a runtime ARN (`arn:aws:bedrock-agentcore:<region>:<account>:
 * runtime/<id>`). Text output shows it instead of the ARN, which holds the account ID, so lists
 * can be shown on screen; --json keeps the full ARN.
 */
export function runtimeIdOf(arn: string): string {
  return arn.slice(arn.lastIndexOf("/") + 1);
}

/** Whether `wanted` (from --arn) names this runtime: its full ARN, or its runtime ID. */
export function matchesArn(arn: string, wanted: string): boolean {
  return arn === wanted || runtimeIdOf(arn) === wanted;
}

/** The runtime ID, or why there is none. */
export function arnCell(row: Pick<AgentRow, "arn" | "arnError">, target: string): string {
  if (row.arn) return runtimeIdOf(row.arn);
  if (row.arnError)
    return `unknown: could not read the stack of target ${target} (${row.arnError})`;
  return `not deployed (target ${target})`;
}

/**
 * The last line of a list: how to pick one, with a runtime ID from the list as the example when
 * one is deployed (--arn takes a runtime ID as well as an ARN).
 */
export function pickHint(
  command: string,
  rows: Array<Pick<AgentRow, "arn">>,
  nameIs: string,
): string {
  const deployed = rows.find((row) => row.arn !== undefined);
  const example = deployed ? runtimeIdOf(deployed.arn!) : "<runtime ID>";
  return `Use '${command} --arn ${example}' (a runtime ID from the list, or its full ARN) to see one of them, or '${command} --name <${nameIs}>'.`;
}

export function renderAgentList(rows: AgentRow[], target: string, command: string): string {
  const cells = rows.map((row) => [
    row.name,
    row.createdAt ?? "unknown",
    row.agent,
    arnCell(row, target),
  ]);
  const header = ["NAME", "CREATED (UTC)", "AGENT", "RUNTIME ID"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((cell) => cell[column]!.length)),
  );
  const line = (cell: string[]) =>
    `  ${cell
      .map((value, i) => value.padEnd(widths[i]!))
      .join("  ")
      .trimEnd()}`;
  return [
    `${AGENT_KINDS} runtimes in this project (${rows.length}), oldest first:`,
    line(header),
    ...cells.map(line),
    "",
    pickHint(command, rows, "name"),
    "",
  ].join("\n");
}

/*
 * Outside any project: the folder that holds the agents, one project each (an agent that starts a
 * sub-agent creates another project beside it):
 *
 *   my-agents/          <- view here: every Codex project below
 *   ├── mainAgent/      <- view here, or below: mainAgent only (the per-project rules above)
 *   └── subAgent1/
 */

/** How many folder levels below the current one are searched, by default and at most. */
export const DEFAULT_SCAN_DEPTH = 2;
export const MAX_SCAN_DEPTH = 5;
/** The scan stops after this many folders, so a view run in ~ or / still returns quickly. */
export const MAX_SCANNED_FOLDERS = 2000;
/** Folders that never hold a project: dependencies, caches, build output. Dot folders too. */
const SKIPPED_FOLDERS = new Set([
  "node_modules",
  "__pycache__",
  "dist",
  "build",
  "cdk.out",
  "venv",
]);

export type ProjectScan = { roots: string[]; visited: number; stopped: boolean };

/**
 * The project roots (folders with agentcore/agentcore.json) under `start`, breadth first, at most
 * `depth` levels down. A project is not searched inside (projects do not nest, and that skips its
 * app/ and CDK dependencies). Dot folders, SKIPPED_FOLDERS and symlinks are skipped; unreadable
 * folders are ignored. Only reads the file system.
 */
export function scanProjects(
  start: string,
  depth: number = DEFAULT_SCAN_DEPTH,
  limit: number = MAX_SCANNED_FOLDERS,
): ProjectScan {
  const roots: string[] = [];
  const queue: Array<{ folder: string; level: number }> = [{ folder: start, level: 0 }];
  let visited = 0;
  while (queue.length > 0) {
    if (visited >= limit) return { roots, visited, stopped: true };
    const { folder, level } = queue.shift()!;
    visited += 1;
    let entries;
    try {
      entries = readdirSync(folder, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      // A Dirent of a symlink is not a directory, so links are never followed.
      if (!entry.isDirectory() || entry.name.startsWith(".") || SKIPPED_FOLDERS.has(entry.name)) {
        continue;
      }
      const child = join(folder, entry.name);
      if (existsSync(join(child, "agentcore", "agentcore.json"))) roots.push(child);
      else if (level + 1 < depth) queue.push({ folder: child, level: level + 1 });
    }
  }
  return { roots, visited, stopped: false };
}

export type ProjectRow = AgentRow & {
  project: string;
  /** The project folder, relative to where the scan started. */
  path: string;
  rootPath: string;
  /** The runtime name inside the project. */
  runtime: string;
};

type ProjectSpecLite = { name?: string; runtimes?: AgentRuntime[] };

function readSpec(rootPath: string): ProjectSpecLite | undefined {
  try {
    return JSON.parse(readFileSync(join(rootPath, "agentcore", "agentcore.json"), "utf8"));
  } catch {
    return undefined;
  }
}

/** One row per Codex runtime of the scanned projects, oldest first. */
export function projectRows(
  start: string,
  roots: string[],
  target: string,
  lookups: Record<string, ArnLookup> = {},
): ProjectRow[] {
  return roots
    .flatMap((rootPath) => {
      const spec = readSpec(rootPath);
      if (!spec?.runtimes) return [];
      const project = { rootPath, spec: { runtimes: spec.runtimes } } as Pick<
        Project,
        "rootPath" | "spec"
      >;
      const rows = agentRows(project, target, lookups[rootPath]);
      const projectName = spec.name ?? rootPath;
      return rows.map((row) => ({
        ...row,
        // One agent, one project: a second Codex runtime in a project is named after it.
        name: rows.length === 1 ? projectName : `${projectName}/${row.name}`,
        project: projectName,
        runtime: row.name,
        path: relative(start, rootPath) || ".",
        rootPath,
      }));
    })
    .sort(byCreatedThenName);
}

export type ScanSelection =
  | { kind: "one"; rootPath: string; runtime: string; target?: string }
  | { kind: "list"; rows: ProjectRow[]; target: string; scan: ProjectScan };

/**
 * Outside any project:
 * - `--name` and `--arn` together: refused;
 * - `--name <project>` (or `<project>/<runtime>`): that project; refused when two folders hold a
 *   project of that name;
 * - `--arn`: the project whose deployed state records that ARN, in any target;
 * - one Codex project found: it;
 * - several: the list, oldest first.
 */
export function chooseAcrossProjects(options: {
  cwd: string;
  name?: string;
  arn?: string;
  target: string;
  depth?: number;
  /** The scan, when the caller already ran it (to look up the ARNs of its projects first). */
  scan?: ProjectScan;
  /** Project root -> its ARNs. */
  lookups?: Record<string, ArnLookup>;
}): ScanSelection {
  if (options.name !== undefined && options.arn !== undefined) {
    throw new InputValidationError("pass --name or --arn, not both");
  }
  const depth = options.depth ?? DEFAULT_SCAN_DEPTH;
  const scan = options.scan ?? scanProjects(options.cwd, depth);
  const lookups = options.lookups ?? {};
  const rows = projectRows(options.cwd, scan.roots, options.target, lookups);
  const where =
    `under ${options.cwd}, ${depth} folder level${depth === 1 ? "" : "s"} down` +
    (scan.stopped
      ? ` (the scan stopped after ${scan.visited} folders; cd closer, or pass a smaller --depth)`
      : "");
  if (rows.length === 0) {
    throw new ResourceNotFoundError(
      `no ${AGENT_KINDS} project found ${where}. Run this in a project made with ${AGENT_TEMPLATE_COMMANDS}, or in the folder above it.`,
    );
  }
  const one = (row: ProjectRow, target?: string): ScanSelection => ({
    kind: "one",
    rootPath: row.rootPath,
    runtime: row.runtime,
    ...(target !== undefined && { target }),
  });
  if (options.arn !== undefined) {
    const known: string[] = [];
    for (const row of rows) {
      for (const [target, arns] of Object.entries(lookups[row.rootPath]?.arns ?? {})) {
        const arn = arns[row.runtime];
        if (arn && matchesArn(arn, options.arn)) return one(row, target);
        if (arn) known.push(runtimeIdOf(arn));
      }
    }
    throw new ResourceNotFoundError(
      `no ${AGENT_KINDS} project ${where} was deployed with ARN or runtime ID ${options.arn}. ` +
        (known.length
          ? `Deployed: ${[...new Set(known)].join(", ")}.`
          : "None of them is deployed yet."),
    );
  }
  if (options.name !== undefined) {
    // The list's name: the project, or <project>/<runtime> for a project with several Codex runtimes.
    const matches = rows.filter((row) => row.name === options.name);
    if (matches.length === 1) return one(matches[0]!);
    if (matches.length === 0) {
      throw new ResourceNotFoundError(
        `no ${AGENT_KINDS} project '${options.name}' ${where}. Found: ${[...new Set(rows.map((row) => row.name))].join(", ")}.`,
      );
    }
    throw new InputValidationError(
      `several ${AGENT_KINDS} projects are named '${options.name}': ${matches.map((row) => row.path).join(", ")}. Pass --arn, or cd into one of them.`,
    );
  }
  if (rows.length === 1) return one(rows[0]!);
  return { kind: "list", rows, target: options.target, scan };
}

export function renderProjectList(
  selection: Extract<ScanSelection, { kind: "list" }>,
  command: string,
  cwd: string,
): string {
  const cells = selection.rows.map((row) => [
    row.name,
    row.createdAt ?? "unknown",
    row.agent,
    arnCell(row, selection.target),
    row.path,
  ]);
  const header = ["PROJECT", "CREATED (UTC)", "AGENT", "RUNTIME ID", "PATH"];
  const widths = header.map((title, column) =>
    Math.max(title.length, ...cells.map((cell) => cell[column]!.length)),
  );
  const line = (cell: string[]) =>
    `  ${cell
      .map((value, i) => value.padEnd(widths[i]!))
      .join("  ")
      .trimEnd()}`;
  return [
    `${AGENT_KINDS} projects under ${cwd} (${selection.rows.length}), oldest first:`,
    line(header),
    ...cells.map(line),
    ...(selection.scan.stopped
      ? [
          `  (the scan stopped after ${selection.scan.visited} folders; cd closer, or pass a smaller --depth)`,
        ]
      : []),
    "",
    pickHint(command, selection.rows, "project"),
    "",
  ].join("\n");
}
