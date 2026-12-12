import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Project } from "../../handlers/project/types";
import { lookupProjectArns, selectForView } from "./view";

// The view's ARNs come from the deployed stack, through the CLI's own read-only resolver: the
// deployed-state.json the CLI writes (v1.7.0) records only the stack. The first version read a
// runtimes record from that file, which the CLI does not write, and listed every deployed project
// as "not deployed"; its tests used a state file written by hand in the shape it expected.

const REAL_STATE = readFileSync(
  join(import.meta.dir, "__fixtures__", "deployed-state-v1.7.0.json"),
  "utf8",
);
const ARN = "arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/Proj_default_agent-AbC";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

function projectFolder(state?: string) {
  const rootPath = mkdtempSync(join(tmpdir(), "codex-lookup-"));
  cleanups.push(() => rmSync(rootPath, { recursive: true, force: true }));
  if (state !== undefined) {
    mkdirSync(join(rootPath, "agentcore", ".cli"), { recursive: true });
    writeFileSync(join(rootPath, "agentcore", ".cli", "deployed-state.json"), state);
  }
  return rootPath;
}

/** A project manager that answers the stack lookup as resolveProjectResources would. */
function fakeManager(answer: (target: string) => unknown) {
  const calls: string[] = [];
  const project = { name: "Proj" } as Project;
  return {
    calls,
    manager: {
      resolve: async () => project,
      resolveProjectResources: async (_project: Project, input: { target: string }) => {
        calls.push(input.target);
        const result = answer(input.target);
        if (result instanceof Error) throw result;
        return result as Awaited<ReturnType<typeof lookupProjectArns>> & never;
      },
    },
  };
}

describe("lookupProjectArns, with the real deployed-state.json", () => {
  test("reads the runtime ARN from the stack of each recorded target", async () => {
    const rootPath = projectFolder(REAL_STATE);
    const { manager, calls } = fakeManager(() => ({
      target: { name: "default" },
      resources: [
        { resourceType: "runtime", name: "agent", deploymentState: "deployed", arn: ARN },
        { resourceType: "runtime", name: "later", deploymentState: "local-only" },
        { resourceType: "memory", name: "mem", deploymentState: "deployed", arn: "arn:mem" },
      ],
    }));
    expect(await lookupProjectArns(manager as never, rootPath)).toEqual({
      arns: { default: { agent: ARN } },
      errors: {},
    });
    expect(calls).toEqual(["default"]);
  });

  test("makes no call for a project never deployed", async () => {
    const { manager, calls } = fakeManager(() => {
      throw new Error("must not be called");
    });
    expect(await lookupProjectArns(manager as never, projectFolder())).toEqual({
      arns: {},
      errors: {},
    });
    expect(calls).toEqual([]);
  });

  test("records a failed lookup for its target, without throwing", async () => {
    const rootPath = projectFolder(REAL_STATE);
    const { manager } = fakeManager(
      () => new Error("ExpiredToken: the security token included in the request is expired\nmore"),
    );
    expect(await lookupProjectArns(manager as never, rootPath)).toEqual({
      arns: {},
      errors: { default: "ExpiredToken: the security token included in the request is expired" },
    });
  });
});

describe("selectForView: the view looks the ARNs up from the stacks when it needs them", () => {
  /** Two Codex projects deployed the way v1.7.0 records it: a stack, no runtime ARN. */
  function twoDeployedProjects() {
    const parent = mkdtempSync(join(tmpdir(), "codex-view-"));
    cleanups.push(() => rmSync(parent, { recursive: true, force: true }));
    const arns: Record<string, string> = {};
    for (const [name, createdAt] of [
      ["mainAgent", "2026-12-12T06:51:43Z"],
      ["subAgent1", "2026-12-12T06:51:52Z"],
    ] as const) {
      const root = join(parent, name);
      mkdirSync(join(root, "agentcore", ".cli"), { recursive: true });
      writeFileSync(
        join(root, "agentcore", "agentcore.json"),
        JSON.stringify({
          name,
          runtimes: [
            {
              name: "agent",
              codeLocation: "app/agent",
              tags: { "agentcore:template": "Codex", "agentcore:created-at": createdAt },
            },
          ],
        }),
      );
      writeFileSync(join(root, "agentcore", ".cli", "deployed-state.json"), REAL_STATE);
      arns[root] =
        `arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/${name}_default_agent-AbC`;
    }
    const looked: string[] = [];
    const lookupArns = async (rootPath: string) => {
      looked.push(rootPath);
      return { arns: { default: { agent: arns[rootPath]! } }, errors: {} };
    };
    const resolved: string[] = [];
    const resolveProject = async (rootPath: string) => {
      resolved.push(rootPath);
      return { rootPath, name: rootPath } as unknown as Project;
    };
    return { parent, arns, looked, resolved, lookupArns, resolveProject };
  }

  test("the list of projects shows the ARN of each deployed one", async () => {
    const { parent, arns, looked, lookupArns, resolveProject } = twoDeployedProjects();
    const selected = await selectForView({
      cwd: parent,
      flags: { target: "default" },
      inProject: undefined,
      lookupArns,
      resolveProject,
    });
    if (selected.kind !== "projects") throw new Error(`expected a list, got ${selected.kind}`);
    expect(selected.selection.rows.map((row) => [row.name, row.arn])).toEqual([
      ["mainAgent", arns[join(parent, "mainAgent")]],
      ["subAgent1", arns[join(parent, "subAgent1")]],
    ]);
    expect(looked.toSorted()).toEqual([join(parent, "mainAgent"), join(parent, "subAgent1")]);
  });

  test("--arn picks the project deployed with it", async () => {
    const { parent, arns, resolved, lookupArns, resolveProject } = twoDeployedProjects();
    const selected = await selectForView({
      cwd: parent,
      flags: { target: "default", arn: arns[join(parent, "subAgent1")] },
      inProject: undefined,
      lookupArns,
      resolveProject,
    });
    expect(selected).toMatchObject({ kind: "one", runtime: "agent", target: "default" });
    expect(resolved).toEqual([join(parent, "subAgent1")]);
  });

  test("--name shows one without looking any ARN up", async () => {
    const { parent, looked, lookupArns, resolveProject } = twoDeployedProjects();
    const selected = await selectForView({
      cwd: parent,
      flags: { target: "default", name: "mainAgent" },
      inProject: undefined,
      lookupArns,
      resolveProject,
    });
    expect(selected.kind).toBe("one");
    expect(looked).toEqual([]);
  });
});
