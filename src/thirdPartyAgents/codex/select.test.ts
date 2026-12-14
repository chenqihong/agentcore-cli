import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootHandler } from "../../handlers";
import {
  createSilentLogger,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import {
  agentRows,
  arnCell,
  chooseAcrossProjects,
  chooseAgentRuntime,
  deployedTargets,
  renderAgentList,
  renderProjectList,
  runtimeIdOf,
  scanProjects,
  type ArnLookup,
} from "./select";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup();
});

async function run(args: string[], cwd: string) {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    const io = testIO();
    await createRootHandler(new TestCoreClient(), {
      io: io.io,
      globalConfigAccessor: new TestGlobalConfigAccessor(),
      logger: createSilentLogger(),
    }).route(["node", "agentcore", ...args]);
    return io;
  } finally {
    process.chdir(previous);
  }
}

const ARN = (name: string) =>
  `arn:aws:bedrock-agentcore:us-west-2:123456789012:runtime/${name}_default_agent-AbC`;

/** A real agentcore/.cli/deployed-state.json written by the v1.7.0 CLI (masked). */
const REAL_STATE = readFileSync(
  join(import.meta.dir, "__fixtures__", "deployed-state-v1.7.0.json"),
  "utf8",
);

/**
 * Records a deploy the way the CLI does: the stack only, under each target, as in the real file.
 * The runtime ARNs are not in it; they come from the stack (see lookup.test.ts).
 */
function deployState(root: string, targets: string[]) {
  const real = JSON.parse(REAL_STATE) as { targets: Record<string, unknown> };
  mkdirSync(join(root, "agentcore", ".cli"), { recursive: true });
  writeFileSync(
    join(root, "agentcore", ".cli", "deployed-state.json"),
    JSON.stringify({
      targets: Object.fromEntries(targets.map((target) => [target, real.targets.default])),
    }),
  );
}

/** What the stack lookup returns for a project: target -> runtime -> ARN. */
const lookup = (
  arns: Record<string, Record<string, string>>,
  errors: Record<string, string> = {},
): ArnLookup => ({ arns, errors });

function setCreatedAt(root: string, createdAt: string) {
  const path = join(root, "agentcore", "agentcore.json");
  const spec = JSON.parse(readFileSync(path, "utf8"));
  spec.runtimes[0].tags["agentcore:created-at"] = createdAt;
  writeFileSync(path, JSON.stringify(spec, null, 2));
}

const createArgs = (name: string, template = "agent-codex") => [
  "create",
  "--name",
  name,
  "--template",
  template,
  "--region",
  "us-west-2",
  "--skip-install",
  "--skip-git",
];

/**
 * my-agents/ with three Codex projects, created as mainAgent, subAgent2, subAgent1 but tagged so
 * that the oldest is subAgent1; mainAgent and subAgent2 have a recorded stack. Also a non-Codex
 * project, which the scan must leave out.
 */
async function myAgents() {
  const { path: parent, cleanup } = await inTempDirectory();
  cleanups.push(cleanup);
  for (const name of ["mainAgent", "subAgent2", "subAgent1"]) await run(createArgs(name), parent);
  await run(createArgs("plainAgent", "agent-python-minimal"), parent);
  setCreatedAt(join(parent, "mainAgent"), "2026-12-12T06:15:31Z");
  setCreatedAt(join(parent, "subAgent2"), "2026-12-12T06:15:32Z");
  setCreatedAt(join(parent, "subAgent1"), "2026-12-12T06:15:30Z");
  deployState(join(parent, "mainAgent"), ["default"]);
  deployState(join(parent, "subAgent2"), ["staging"]);
  const lookups = {
    [join(parent, "mainAgent")]: lookup({ default: { agent: ARN("mainAgent") } }),
    [join(parent, "subAgent2")]: lookup({ staging: { agent: ARN("subAgent2") } }),
  };
  return { parent, lookups };
}

describe("deployedTargets, on the real deployed-state.json", () => {
  test("is the targets with a recorded stack", () => {
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    deployState(root, ["default", "staging"]);
    expect(deployedTargets({ rootPath: root })).toEqual(["default", "staging"]);
  });

  test("does not take a runtimes record for a deploy: the CLI writes none", () => {
    // The shape an older CLI wrote, which the first version of this view read the ARNs from.
    const root = mkdtempSync(join(tmpdir(), "codex-state-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, "agentcore", ".cli"), { recursive: true });
    writeFileSync(
      join(root, "agentcore", ".cli", "deployed-state.json"),
      JSON.stringify({
        targets: { default: { resources: { runtimes: { agent: { runtimeArn: ARN("x") } } } } },
      }),
    );
    expect(deployedTargets({ rootPath: root })).toEqual([]);
    expect(JSON.parse(REAL_STATE).targets.default.resources.runtimes).toBeUndefined();
  });
});

describe("outside any project: the Codex projects below the folder", () => {
  test("several: the list, oldest first, with each one's ARN in the target and its path", async () => {
    const { parent, lookups } = await myAgents();
    const selection = chooseAcrossProjects({ cwd: parent, target: "default", lookups });
    expect(selection.kind).toBe("list");
    if (selection.kind !== "list") return;
    expect(
      selection.rows.map(({ name, createdAt, agent, arn, path }) => ({
        name,
        createdAt,
        agent,
        arn,
        path,
      })),
    ).toEqual([
      {
        name: "subAgent1",
        createdAt: "2026-12-12T06:15:30Z",
        agent: "codex",
        arn: undefined,
        path: "subAgent1",
      },
      {
        name: "mainAgent",
        createdAt: "2026-12-12T06:15:31Z",
        agent: "codex",
        arn: ARN("mainAgent"),
        path: "mainAgent",
      },
      // Deployed, but to another target than the one listed.
      {
        name: "subAgent2",
        createdAt: "2026-12-12T06:15:32Z",
        agent: "codex",
        arn: undefined,
        path: "subAgent2",
      },
    ]);
  });

  test("a stack that could not be read says so, instead of 'not deployed'", async () => {
    const { parent } = await myAgents();
    const lookups = { [join(parent, "mainAgent")]: lookup({}, { default: "ExpiredToken" }) };
    const selection = chooseAcrossProjects({ cwd: parent, target: "default", lookups });
    if (selection.kind !== "list") throw new Error("expected a list");
    const main = selection.rows.find((row) => row.name === "mainAgent")!;
    expect(arnCell(main, "default")).toBe(
      "unknown: could not read the stack of target default (ExpiredToken)",
    );
    expect(
      arnCell(
        selection.rows.find((row) => row.name === "subAgent1")!,
        "default",
      ),
    ).toBe("not deployed (target default)");
  });

  test("--arn: the project deployed with it, in whichever target", async () => {
    const { parent, lookups } = await myAgents();
    expect(
      chooseAcrossProjects({ cwd: parent, target: "default", arn: ARN("subAgent2"), lookups }),
    ).toMatchObject({
      kind: "one",
      rootPath: join(parent, "subAgent2"),
      runtime: "agent",
      target: "staging",
    });
    // The runtime ID (the last part of the ARN) finds it too.
    expect(
      chooseAcrossProjects({
        cwd: parent,
        target: "default",
        arn: "subAgent2_default_agent-AbC",
        lookups,
      }),
    ).toMatchObject({ kind: "one", rootPath: join(parent, "subAgent2"), target: "staging" });
    // Unknown: the message lists the runtime IDs that are deployed, not their ARNs.
    expect(() =>
      chooseAcrossProjects({
        cwd: parent,
        target: "default",
        arn: "nope_default_agent-AbC",
        lookups,
      }),
    ).toThrow("Deployed: mainAgent_default_agent-AbC, subAgent2_default_agent-AbC.");
    // The message names no ARN (it would show the account ID).
    let message = "";
    try {
      chooseAcrossProjects({ cwd: parent, target: "default", arn: ARN("nope"), lookups });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain("Deployed: ");
    expect(message.split("Deployed: ")[1]).not.toContain("arn:");
  });

  test("the project list shows runtime IDs and uses the first deployed one as the example", async () => {
    const { parent, lookups } = await myAgents();
    const selection = chooseAcrossProjects({ cwd: parent, target: "default", lookups });
    if (selection.kind !== "list") throw new Error("expected a list");
    const text = renderProjectList(selection, "agentcore view config", parent);
    expect(text).toContain("mainAgent_default_agent-AbC");
    expect(text).not.toContain("arn:");
    expect(text).toContain("Use 'agentcore view config --arn mainAgent_default_agent-AbC'");
  });

  test("runtimeIdOf: the part after the last slash", () => {
    expect(runtimeIdOf(ARN("x"))).toBe("x_default_agent-AbC");
  });

  test("--name: the project of that name; two folders with the same project name are refused", async () => {
    const { parent } = await myAgents();
    expect(
      chooseAcrossProjects({ cwd: parent, target: "default", name: "subAgent1" }),
    ).toMatchObject({ kind: "one", rootPath: join(parent, "subAgent1") });
    expect(() => chooseAcrossProjects({ cwd: parent, target: "default", name: "nope" })).toThrow(
      "Found: subAgent1, mainAgent, subAgent2",
    );
    mkdirSync(join(parent, "copies"));
    await run(createArgs("mainAgent"), join(parent, "copies"));
    expect(() =>
      chooseAcrossProjects({ cwd: parent, target: "default", name: "mainAgent" }),
    ).toThrow(
      "several Codex or Claude Code projects are named 'mainAgent': mainAgent, copies/mainAgent",
    );
  });

  test("--name and --arn together: refused", async () => {
    const { parent } = await myAgents();
    expect(() =>
      chooseAcrossProjects({
        cwd: parent,
        target: "default",
        name: "mainAgent",
        arn: ARN("mainAgent"),
      }),
    ).toThrow("pass --name or --arn, not both");
  });

  test("one Codex project: it; none: says where it looked", async () => {
    const { parent } = await myAgents();
    for (const name of ["subAgent1", "subAgent2"]) rmSync(join(parent, name), { recursive: true });
    expect(chooseAcrossProjects({ cwd: parent, target: "default" })).toMatchObject({
      kind: "one",
      rootPath: join(parent, "mainAgent"),
    });
    rmSync(join(parent, "mainAgent"), { recursive: true });
    expect(() => chooseAcrossProjects({ cwd: parent, target: "default" })).toThrow(
      `no Codex or Claude Code project found under ${parent}, 2 folder levels down`,
    );
  });
});

describe("scanProjects", () => {
  function tree() {
    const root = mkdtempSync(join(tmpdir(), "codex-scan-"));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const project = (path: string) => {
      mkdirSync(join(root, path, "agentcore"), { recursive: true });
      writeFileSync(join(root, path, "agentcore", "agentcore.json"), "{}");
    };
    return { root, project };
  }

  test("finds projects one and two levels down, and stops at a project", () => {
    const { root, project } = tree();
    project("a");
    project("group/b");
    project("a/inner"); // inside project a, within the depth: still not searched
    project("x/y/too-deep");
    expect(scanProjects(root).roots).toEqual([join(root, "a"), join(root, "group", "b")]);
    expect(scanProjects(root, 3).roots).toContain(join(root, "x", "y", "too-deep"));
    expect(scanProjects(root, 1).roots).toEqual([join(root, "a")]);
  });

  test("skips dot folders, node_modules and the like, and does not follow symlinks", () => {
    const { root, project } = tree();
    for (const skipped of [
      ".git",
      ".venv",
      "node_modules",
      "__pycache__",
      "dist",
      "build",
      "cdk.out",
      "venv",
    ]) {
      project(skipped);
    }
    project("real/p");
    symlinkSync(root, join(root, "loop"));
    symlinkSync(join(root, "real", "p"), join(root, "linked-project"));
    expect(scanProjects(root).roots).toEqual([join(root, "real", "p")]);
  });

  test("stops after the folder limit and says so", () => {
    const { root, project } = tree();
    for (let i = 0; i < 30; i++) mkdirSync(join(root, `empty${String(i).padStart(2, "0")}`));
    project("zz/p");
    const scan = scanProjects(root, 2, 10);
    expect(scan).toMatchObject({ stopped: true, visited: 10 });
    expect(scan.roots).toEqual([]);
  });
});

describe("in a project: its own Codex runtimes", () => {
  function threeRuntimes() {
    const rootPath = mkdtempSync(join(tmpdir(), "codex-project-"));
    cleanups.push(() => rmSync(rootPath, { recursive: true, force: true }));
    const runtime = (name: string, createdAt?: string) => ({
      name,
      codeLocation: `app/${name}`,
      tags: {
        "agentcore:template": "Codex",
        ...(createdAt && { "agentcore:created-at": createdAt }),
      },
    });
    const spec = {
      runtimes: [
        runtime("agent", "2026-12-12T06:15:31Z"),
        runtime("sub_b", "2026-12-12T06:15:32Z"),
        runtime("sub_a", "2026-12-12T06:15:30Z"),
        { name: "plain", codeLocation: "app/plain" },
      ],
    } as unknown as Parameters<typeof chooseAgentRuntime>[0]["spec"];
    deployState(rootPath, ["default", "staging"]);
    const arns = lookup({ default: { agent: ARN("agent") }, staging: { sub_b: ARN("sub_b") } });
    return { project: { rootPath, spec }, arns };
  }

  test("several at the project root: the list, oldest first, with the ARNs", () => {
    const { project, arns } = threeRuntimes();
    const selection = chooseAgentRuntime(project, {
      cwd: project.rootPath,
      target: "default",
      lookup: arns,
    });
    expect(selection.kind === "list" && selection.rows.map((row) => [row.name, row.arn])).toEqual([
      ["sub_a", undefined],
      ["agent", ARN("agent")],
      ["sub_b", undefined],
    ]);
  });

  test("in a runtime's code folder, or below it: that runtime", () => {
    const { project } = threeRuntimes();
    const below = join(project.rootPath, "app", "sub_b", "deeper");
    mkdirSync(below, { recursive: true });
    for (const cwd of [join(project.rootPath, "app", "sub_b"), below]) {
      const selection = chooseAgentRuntime(project, { cwd, target: "default" });
      expect(selection.kind === "one" && selection.runtime.name).toBe("sub_b");
    }
  });

  test("--arn finds the runtime and its target; --name and --arn together are refused", () => {
    const { project, arns } = threeRuntimes();
    expect(
      chooseAgentRuntime(project, {
        arn: ARN("sub_b"),
        cwd: project.rootPath,
        target: "default",
        lookup: arns,
      }),
    ).toMatchObject({ kind: "one", runtime: { name: "sub_b" }, target: "staging" });
    expect(
      chooseAgentRuntime(project, {
        arn: "sub_b_default_agent-AbC",
        cwd: project.rootPath,
        target: "default",
        lookup: arns,
      }),
    ).toMatchObject({ kind: "one", runtime: { name: "sub_b" }, target: "staging" });
    expect(() =>
      chooseAgentRuntime(project, {
        arn: "nope",
        cwd: project.rootPath,
        target: "default",
        lookup: arns,
      }),
    ).toThrow(
      "Deployed Codex or Claude Code runtimes: agent_default_agent-AbC, sub_b_default_agent-AbC.",
    );
    expect(() =>
      chooseAgentRuntime(project, {
        name: "agent",
        arn: ARN("agent"),
        cwd: project.rootPath,
        target: "default",
      }),
    ).toThrow("pass --name or --arn, not both");
  });

  test("a runtime without the created-at tag sorts after the others", () => {
    const { project } = threeRuntimes();
    delete (project.spec.runtimes[0] as { tags: Record<string, string> }).tags[
      "agentcore:created-at"
    ];
    expect(agentRows(project, "default").map((row) => row.name)).toEqual([
      "sub_a",
      "sub_b",
      "agent",
    ]);
  });

  test("the list names the way to pick one", () => {
    const text = renderAgentList(
      [
        {
          name: "agent",
          agent: "codex",
          createdAt: "2026-12-12T06:15:31Z",
          config: "app/agent/agent-config.json",
        },
      ],
      "default",
      "agentcore view config",
    );
    expect(text).toContain("not deployed (target default)");
    expect(text).toContain(
      "Use 'agentcore view config --arn <runtime ID>' (a runtime ID from the list, or its full ARN) to see one of them",
    );
  });

  test("a deployed runtime is listed by its runtime ID, never its ARN, and is the example", () => {
    const text = renderAgentList(
      [
        { name: "agent", agent: "codex", config: "app/agent/agent-config.json" },
        { name: "sub_b", agent: "codex", config: "app/sub_b/agent-config.json", arn: ARN("sub_b") },
      ],
      "default",
      "agentcore view config",
    );
    expect(text).toContain("RUNTIME ID");
    expect(text).toContain("sub_b_default_agent-AbC");
    expect(text).not.toContain("arn:");
    expect(text).not.toContain("123456789012");
    expect(text).toContain("Use 'agentcore view config --arn sub_b_default_agent-AbC'");
  });
});

describe("agentcore view, run in the folder that holds the projects", () => {
  // Projects never deployed: the view makes no AWS call for them (lookup.test.ts covers the lookup).
  async function notDeployed() {
    const { parent } = await myAgents();
    for (const name of ["mainAgent", "subAgent2"]) {
      rmSync(join(parent, name, "agentcore", ".cli"), { recursive: true });
    }
    return parent;
  }

  test("view config lists the projects; --name shows one; inside a project shows it", async () => {
    const parent = await notDeployed();
    const list = (await run(["view", "config"], parent)).stdout();
    expect(list).toContain("Codex or Claude Code projects under ");
    expect(list).toContain("(3), oldest first:");
    expect(list.indexOf("subAgent1")).toBeLessThan(list.indexOf("mainAgent"));
    expect(list).toContain("not deployed (target default)");
    expect(list).toContain(
      "Use 'agentcore view config --arn <runtime ID>' (a runtime ID from the list, or its full ARN) to see one of them, or 'agentcore view config --name <project>'.",
    );
    expect(list).not.toContain("plainAgent");
    expect((await run(["view", "config", "--name", "subAgent1"], parent)).stdout()).toContain(
      "Runtime 'agent' (codex)",
    );
    const inside = join(parent, "subAgent2", "app", "agent");
    expect((await run(["view", "config"], inside)).stdout()).toContain("Runtime 'agent' (codex)");
  });

  test("view config --json gives the rows; view outputs lists them the same way", async () => {
    const parent = await notDeployed();
    const json = JSON.parse((await run(["view", "config", "--json"], parent)).stdout());
    expect(json.projects.map((row: { name: string }) => row.name)).toEqual([
      "subAgent1",
      "mainAgent",
      "subAgent2",
    ]);
    const outputs = (await run(["view", "outputs"], parent)).stdout();
    expect(outputs).toContain("(3), oldest first:");
    expect(outputs).toContain("Use 'agentcore view outputs --arn <runtime ID>'");
  });

  test("--name from the folder above: paths and commands name the project folder", async () => {
    const parent = await notDeployed();
    const outputs = (await run(["view", "outputs", "--name", "subAgent1"], parent)).stdout();
    // Not deployed: no AWS call, and the view says so instead of failing.
    expect(outputs).toContain("not deployed to this target");
    expect(outputs).toContain("read them: cd subAgent1 && agentcore logs runtime --name agent");
    expect(outputs).toContain(
      "subAgent1/app/agent/agent-config.json (cd subAgent1 && agentcore view config)",
    );
    const config = (await run(["view", "config", "--name", "subAgent1"], parent)).stdout();
    expect(config).toContain("Runtime 'agent' (codex): subAgent1/app/agent/agent-config.json");
    expect(config).toContain("To change it, edit subAgent1/app/agent/agent-config.json.");
    // In the project, no folder in front.
    for (const folder of [join(parent, "subAgent1"), join(parent, "subAgent1", "app", "agent")]) {
      const inside = (await run(["view", "outputs"], folder)).stdout();
      expect(inside).toContain("read them: agentcore logs runtime --name agent");
    }
  });

  test("--depth 1 does not reach a project two levels down", async () => {
    const parent = await notDeployed();
    const group = join(parent, "group");
    mkdirSync(group);
    await run(createArgs("deepAgent"), group);
    expect((await run(["view", "config"], parent)).stdout()).toContain("deepAgent");
    expect((await run(["view", "config", "--depth", "1"], parent)).stdout()).not.toContain(
      "deepAgent",
    );
  });
});
