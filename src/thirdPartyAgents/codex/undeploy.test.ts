import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRootHandler } from "../../handlers";
import type { Project } from "../../handlers/project/types";
import {
  createSilentLogger,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { runtimeLogGroup } from "../../core/observability/index";
import {
  CONFIRM_WORD,
  confirmQuestion,
  readRecord,
  runUndeploy,
  type UndeployAws,
  type UndeployDeps,
  type UndeployFlags,
} from "./undeploy";

// No AWS call is made here: the CLI's project manager and the S3 and Logs calls are replaced by a
// small in-memory account, whose deploy behaves as the CLI's teardown and CloudFormation do.

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

async function cli(args: string[], cwd: string) {
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    await createRootHandler(new TestCoreClient(), {
      io: testIO().io,
      globalConfigAccessor: new TestGlobalConfigAccessor(),
      logger: createSilentLogger(),
    }).route(["node", "agentcore", ...args]);
  } finally {
    process.chdir(previous);
  }
}

const REAL_STATE = JSON.parse(
  readFileSync(join(import.meta.dir, "__fixtures__", "deployed-state-v1.7.0.json"), "utf8"),
);
const statePath = (root: string) => join(root, "agentcore", ".cli", "deployed-state.json");
const specPath = (root: string) => join(root, "agentcore", "agentcore.json");
const runtimeId = (project: string) => `${project}_default_agent-AbC`;
const bucketOf = (project: string) => `results-${project.toLowerCase()}`;
const logGroupOf = (project: string) => runtimeLogGroup(runtimeId(project), "DEFAULT");

function readProject(filePath: string): Project | undefined {
  let root = filePath;
  while (!existsSync(specPath(root))) {
    if (dirname(root) === root) return undefined;
    root = dirname(root);
  }
  const spec = JSON.parse(readFileSync(specPath(root), "utf8"));
  return {
    name: spec.name,
    rootPath: root,
    spec: { ...spec, runtimes: spec.runtimes ?? [] },
  } as Project;
}

/** An in-memory account: stacks (in each project's deployed-state.json), buckets, log groups. */
function account() {
  const buckets = new Map<string, Set<string>>();
  const logGroups = new Set<string>();
  const ops: string[] = [];
  const failDeploy = new Set<string>();
  const failDeleteBucket = new Set<string>();

  const deploy = (root: string, project: string, results = ["a.txt", ".git/HEAD"]) => {
    mkdirSync(dirname(statePath(root)), { recursive: true });
    writeFileSync(statePath(root), JSON.stringify(REAL_STATE));
    buckets.set(bucketOf(project), new Set(results));
    logGroups.add(logGroupOf(project));
  };
  const stackExists = (root: string, target: string) =>
    existsSync(statePath(root)) &&
    JSON.parse(readFileSync(statePath(root), "utf8")).targets?.[target] !== undefined;
  const retainOnDelete = (root: string) =>
    JSON.parse(readFileSync(join(root, "app", "agent", "agent-config.json"), "utf8")).results
      .retainOnDelete;

  const projectManager: UndeployDeps["projectManager"] = {
    resolve: async ({ filePath }) => readProject(filePath),
    resolveTarget: async (_project, { target }) =>
      ({ name: target, account: "123456789012", region: "us-west-2" }) as never,
    resolveProjectResources: async (project, { target }) =>
      ({
        target,
        resources: project.spec.runtimes.map((runtime) => ({
          resourceType: "runtime",
          name: runtime.name,
          ...(stackExists(project.rootPath, target)
            ? { deploymentState: "deployed", arn: `arn:runtime/${runtimeId(project.name)}` }
            : { deploymentState: "local-only" }),
        })),
      }) as never,
    resolveDeployedResource: async (project, { name }) =>
      ({ resourceType: "runtime", name, id: runtimeId(project.name) }) as never,
    removeAllResources: async (project) => {
      ops.push(`remove all ${project.name}`);
      const spec = JSON.parse(readFileSync(specPath(project.rootPath), "utf8"));
      writeFileSync(specPath(project.rootPath), JSON.stringify({ ...spec, runtimes: [] }));
      return {
        project: { ...project, spec: { ...project.spec, runtimes: [] } },
        removedEnvKeys: [],
      };
    },
    // The CLI's teardown deploy, and CloudFormation deleting the stack.
    deploy: async function* (project, input) {
      ops.push(`deploy ${project.name}`);
      if (project.spec.runtimes.length > 0) throw new Error("deploy would deploy, not tear down");
      if (failDeploy.has(project.name))
        throw new Error("stack DELETE_FAILED: something in the way");
      if (!(await input.confirmTeardown({} as never))) throw new Error("teardown not agreed");
      const bucket = buckets.get(bucketOf(project.name));
      if (retainOnDelete(project.rootPath) === false && bucket) {
        // The bucket is in the stack: CloudFormation cannot delete it while it holds objects.
        if (bucket.size > 0) throw new Error("stack DELETE_FAILED: bucket is not empty");
        buckets.delete(bucketOf(project.name));
      }
      yield { type: "step", message: `removing stack AgentCore-${project.name}-${input.target}` };
      const state = JSON.parse(readFileSync(statePath(project.rootPath), "utf8"));
      delete state.targets[input.target];
      writeFileSync(statePath(project.rootPath), JSON.stringify(state));
      return { outputs: {}, tornDown: true } as never;
    },
  };

  const aws: UndeployAws = {
    describeRuntime: async (id) => ({
      filesystemConfigurations: [{ s3BucketMount: { bucket: bucketOf(id.split("_")[0]!) } }],
    }),
    countObjects: async ({ name }) =>
      buckets.has(name) ? { count: buckets.get(name)!.size, more: false } : undefined,
    emptyBucket: async ({ name }) => {
      ops.push(`empty ${name}`);
      const bucket = buckets.get(name);
      if (!bucket) return undefined;
      const count = bucket.size;
      bucket.clear();
      return count;
    },
    deleteBucket: async ({ name }) => {
      ops.push(`delete bucket ${name}`);
      if (failDeleteBucket.has(name)) throw new Error("AccessDenied");
      const bucket = buckets.get(name);
      if (!bucket) return "missing";
      if (bucket.size > 0) throw new Error("BucketNotEmpty");
      buckets.delete(name);
      return "deleted";
    },
    findLogGroups: async ({ name }) => [...logGroups].filter((group) => group.startsWith(name)),
    deleteLogGroup: async ({ name }) => {
      ops.push(`delete log group ${name}`);
      return logGroups.delete(name) ? "deleted" : "missing";
    },
  };
  const deps: UndeployDeps = { projectManager, aws, region: "us-west-2" };
  return { deps, ops, buckets, logGroups, deploy, failDeploy, failDeleteBucket, stackExists };
}

/** my-agents/ with mainAgent and subAgent1 (Codex, deployed) and plainAgent (not Codex). */
async function myAgents() {
  const { path: parent, cleanup } = await inTempDirectory();
  cleanups.push(cleanup);
  for (const [name, template] of [
    ["mainAgent", "agent-codex"],
    ["subAgent1", "agent-codex"],
    ["plainAgent", "agent-python-minimal"],
  ] as const) {
    await cli(
      [
        "create",
        "--name",
        name,
        "--template",
        template,
        "--region",
        "us-west-2",
        "--skip-install",
        "--skip-git",
      ],
      parent,
    );
  }
  const world = account();
  world.deploy(join(parent, "mainAgent"), "mainAgent");
  world.deploy(join(parent, "subAgent1"), "subAgent1");
  return { parent, world };
}

async function undeploy(
  world: ReturnType<typeof account>,
  cwd: string,
  flags: Partial<UndeployFlags> = {},
  answer = CONFIRM_WORD,
) {
  const io = testIO();
  const questions: string[] = [];
  const run = runUndeploy({
    deps: world.deps,
    cwd,
    inProject: readProject(cwd),
    flags: { dryRun: false, yes: false, keepResults: false, ...flags },
    io: io.io,
    isTerminal: () => true,
    ask: async (question) => {
      questions.push(question);
      return answer;
    },
    lookupArns: async (root) => {
      const project = readProject(root)!;
      return { arns: { default: { agent: `arn:runtime/${runtimeId(project.name)}` } }, errors: {} };
    },
  });
  return { run, io, questions };
}

describe("agentcore undeploy, run in the folder that holds the projects", () => {
  test("deletes every Codex project's stack, bucket and log group, in a safe order", async () => {
    const { parent, world } = await myAgents();
    const { run } = await undeploy(world, parent);
    const outcomes = await run;
    expect(outcomes.map((outcome) => [outcome.name, outcome.status])).toEqual([
      ["mainAgent", "deleted"],
      ["subAgent1", "deleted"],
    ]);
    // Per project: empty, tear the stack down, empty again, delete the bucket, then the logs.
    expect(world.ops.slice(0, 6)).toEqual([
      "empty results-mainagent",
      "remove all mainAgent",
      "deploy mainAgent",
      "empty results-mainagent",
      "delete bucket results-mainagent",
      `delete log group ${logGroupOf("mainAgent")}`,
    ]);
    expect(world.buckets.size).toBe(0);
    expect(world.logGroups.size).toBe(0);
    for (const name of ["mainAgent", "subAgent1"]) {
      expect(world.stackExists(join(parent, name), "default")).toBe(false);
    }
    // plainAgent is not a Codex project: never touched.
    expect(world.ops.some((op) => op.includes("plainAgent"))).toBe(false);
  });

  test("puts agentcore.json back as it was, and leaves no backup or record", async () => {
    const { parent, world } = await myAgents();
    const before = readFileSync(specPath(join(parent, "mainAgent")), "utf8");
    await (
      await undeploy(world, parent)
    ).run;
    expect(readFileSync(specPath(join(parent, "mainAgent")), "utf8")).toBe(before);
    expect(
      existsSync(join(parent, "mainAgent", "agentcore", "agentcore.json.undeploy-backup")),
    ).toBe(false);
    expect(readRecord(join(parent, "mainAgent"))).toEqual([]);
    expect(existsSync(join(parent, "mainAgent", "app", "agent", "main.py"))).toBe(true);
  });

  test("asks for the word, naming the number of projects and how to pick one", async () => {
    const { parent, world } = await myAgents();
    const { run, questions, io } = await undeploy(world, parent);
    await run;
    expect(questions).toEqual([confirmQuestion(2)]);
    expect(questions[0]).toContain("Type 'delete' to delete all 2 projects listed above");
    expect(questions[0]).toContain("--name <project> or --arn <runtime ID>");
    expect(io.stdout()).toContain(
      "The results buckets are deleted too: the results in them CANNOT be recovered.",
    );
  });

  test("any other answer deletes nothing", async () => {
    const { parent, world } = await myAgents();
    await expect((await undeploy(world, parent, {}, "yes")).run).rejects.toThrow();
    expect(world.ops).toEqual([]);
  });

  test("--dry-run lists everything and deletes nothing, without asking", async () => {
    const { parent, world } = await myAgents();
    const { run, io, questions } = await undeploy(world, parent, { dryRun: true });
    await run;
    expect(world.ops).toEqual([]);
    expect(questions).toEqual([]);
    const preview = io.stdout();
    for (const line of [
      "mainAgent (mainAgent)",
      "stack AgentCore-Proj-default: runtime, execution role and policy",
      "results bucket results-mainagent (2 objects): emptied and deleted",
      `log group ${logGroupOf("subAgent1")}`,
      "CANNOT be recovered",
      `runtime agent  ${runtimeId("mainAgent")}`,
    ]) {
      expect(preview).toContain(line);
    }
    expect(preview).not.toContain("arn:");
    expect(preview).not.toContain("plainAgent");
  });

  test("off a terminal it needs --yes; --yes does not ask", async () => {
    const { parent, world } = await myAgents();
    const offTerminal = runUndeploy({
      ...(await undeployInput(world, parent)),
      isTerminal: () => false,
    });
    await expect(offTerminal).rejects.toThrow("pass --yes");
    expect(world.ops).toEqual([]);
    const { run, questions } = await undeploy(world, parent, { yes: true });
    await run;
    expect(questions).toEqual([]);
    expect(world.buckets.size).toBe(0);
  });

  test("--name: only that project", async () => {
    const { parent, world } = await myAgents();
    const { run, questions } = await undeploy(world, parent, { name: "subAgent1" });
    await run;
    expect(questions[0]).toContain("delete all 1 project listed above");
    expect(world.ops.some((op) => op.includes("mainAgent") || op.includes("mainagent"))).toBe(
      false,
    );
    expect(world.buckets.has(bucketOf("mainAgent"))).toBe(true);
  });

  test("a failed project does not stop the others; the summary says why, and the run fails", async () => {
    const { parent, world } = await myAgents();
    world.failDeploy.add("mainAgent");
    const { run, io } = await undeploy(world, parent);
    await expect(run).rejects.toThrow("1 of 2 projects were not undeployed");
    expect(io.stdout()).toContain("failed            mainAgent (mainAgent): deleting stack");
    expect(io.stdout()).toContain("stack DELETE_FAILED");
    expect(io.stdout()).toContain("deleted           subAgent1 (subAgent1)");
    expect(world.buckets.has(bucketOf("subAgent1"))).toBe(false);
    // The failed one: agentcore.json is back, and the record stays for the next run.
    expect(
      JSON.parse(readFileSync(specPath(join(parent, "mainAgent")), "utf8")).runtimes,
    ).toHaveLength(1);
    expect(readRecord(join(parent, "mainAgent"))[0]).toMatchObject({
      bucket: bucketOf("mainAgent"),
    });
  });

  test("running again skips what is gone: nothing to delete, nothing called", async () => {
    const { parent, world } = await myAgents();
    await (
      await undeploy(world, parent)
    ).run;
    world.ops.length = 0;
    const { run, io, questions } = await undeploy(world, parent);
    expect(await run).toEqual([]);
    expect(io.stdout()).toContain("Nothing to delete.");
    expect(questions).toEqual([]);
    expect(world.ops).toEqual([]);
  });

  test("after a failure past the stack, a rerun finds the bucket and log group in the record", async () => {
    const { parent, world } = await myAgents();
    world.failDeleteBucket.add(bucketOf("subAgent1"));
    await expect((await undeploy(world, parent, { name: "subAgent1" })).run).rejects.toThrow();
    expect(world.stackExists(join(parent, "subAgent1"), "default")).toBe(false);
    expect(world.logGroups.has(logGroupOf("subAgent1"))).toBe(true);
    world.failDeleteBucket.clear();
    world.ops.length = 0;
    // The stack is gone, so only the record can name what is left.
    const outcomes = await (await undeploy(world, parent, { name: "subAgent1" })).run;
    expect(outcomes[0]).toMatchObject({ status: "deleted" });
    expect(world.ops).not.toContain("deploy subAgent1");
    expect(world.ops).toContain(`delete log group ${logGroupOf("subAgent1")}`);
    expect(world.buckets.has(bucketOf("subAgent1"))).toBe(false);
  });

  test("a backup left by a stopped run is put back before anything else", async () => {
    const { parent, world } = await myAgents();
    const root = join(parent, "mainAgent");
    const original = readFileSync(specPath(root), "utf8");
    writeFileSync(join(root, "agentcore", "agentcore.json.undeploy-backup"), original);
    writeFileSync(specPath(root), JSON.stringify({ ...JSON.parse(original), runtimes: [] }));
    await (
      await undeploy(world, parent, { dryRun: true })
    ).run;
    expect(readFileSync(specPath(root), "utf8")).toBe(original);
    expect(existsSync(join(root, "agentcore", "agentcore.json.undeploy-backup"))).toBe(false);
  });
});

describe("agentcore undeploy --keep-results", () => {
  test("leaves the results buckets, and still deletes the stacks and logs", async () => {
    const { parent, world } = await myAgents();
    const { run, io } = await undeploy(world, parent, { keepResults: true });
    await run;
    expect(world.ops.some((op) => op.startsWith("empty") || op.startsWith("delete bucket"))).toBe(
      false,
    );
    expect(world.buckets.get(bucketOf("mainAgent"))?.size).toBe(2);
    expect(world.logGroups.size).toBe(0);
    expect(io.stdout()).not.toContain("CANNOT be recovered");
    expect(io.stdout()).toContain("kept (--keep-results)");
  });

  test("refuses a project whose bucket is in its stack (retainOnDelete false)", async () => {
    const { parent, world } = await myAgents();
    const config = join(parent, "mainAgent", "app", "agent", "agent-config.json");
    const raw = JSON.parse(readFileSync(config, "utf8"));
    writeFileSync(
      config,
      JSON.stringify({ ...raw, results: { ...raw.results, retainOnDelete: false } }),
    );
    const { run, io } = await undeploy(world, parent, { keepResults: true });
    await expect(run).rejects.toThrow("1 of 2 projects were not undeployed");
    expect(io.stdout()).toContain("refused           mainAgent");
    expect(world.ops.some((op) => op.includes("mainAgent"))).toBe(false);
  });
});

test("a bucket in the stack (retainOnDelete false) is emptied before the stack is deleted", async () => {
  const { parent, world } = await myAgents();
  const config = join(parent, "subAgent1", "app", "agent", "agent-config.json");
  const raw = JSON.parse(readFileSync(config, "utf8"));
  writeFileSync(
    config,
    JSON.stringify({ ...raw, results: { ...raw.results, retainOnDelete: false } }),
  );
  const outcomes = await (await undeploy(world, parent, { name: "subAgent1" })).run;
  expect(outcomes[0]).toMatchObject({ status: "deleted" });
  expect(world.ops.indexOf("empty results-subagent1")).toBeLessThan(
    world.ops.indexOf("deploy subAgent1"),
  );
});

describe("agentcore undeploy, run in a project", () => {
  test("undeploys only that project, from any folder in it", async () => {
    const { parent, world } = await myAgents();
    const outcomes = await (await undeploy(world, join(parent, "subAgent1", "app", "agent"))).run;
    expect(outcomes.map((outcome) => outcome.name)).toEqual(["subAgent1"]);
    expect(world.buckets.has(bucketOf("mainAgent"))).toBe(true);
  });

  test("an agentcore.json an interrupted run emptied is put back, and the project undeployed", async () => {
    const { parent, world } = await myAgents();
    const root = join(parent, "mainAgent");
    const original = readFileSync(specPath(root), "utf8");
    writeFileSync(join(root, "agentcore", "agentcore.json.undeploy-backup"), original);
    writeFileSync(specPath(root), JSON.stringify({ ...JSON.parse(original), runtimes: [] }));
    const { run, io } = await undeploy(world, root);
    expect((await run).map((outcome) => [outcome.name, outcome.status])).toEqual([
      ["mainAgent", "deleted"],
    ]);
    expect(io.stderr()).toContain(
      "put back ./agentcore/agentcore.json from an interrupted undeploy",
    );
    expect(readFileSync(specPath(root), "utf8")).toBe(original);
  });

  test("refuses a project that is not a Codex project", async () => {
    const { parent, world } = await myAgents();
    await expect((await undeploy(world, join(parent, "plainAgent"))).run).rejects.toThrow(
      "only undeploys Codex or Claude Code projects",
    );
  });
});

async function undeployInput(world: ReturnType<typeof account>, cwd: string) {
  return {
    deps: world.deps,
    cwd,
    inProject: readProject(cwd),
    flags: { dryRun: false, yes: false, keepResults: false },
    io: testIO().io,
    isTerminal: () => true,
    ask: async () => CONFIRM_WORD,
    lookupArns: async () => ({ arns: {}, errors: {} }),
  };
}
