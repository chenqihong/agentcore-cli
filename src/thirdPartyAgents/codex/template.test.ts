import { afterEach, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createRootHandler } from "../../handlers";
import { toAddRuntimeInput, type RuntimeInput } from "../../handlers/project/add/runtime";
import { resolveRuntimeTemplateShortcut } from "../../handlers/project/shortcuts";
import {
  createSilentLogger,
  initProject,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { assertCodexRegion, CODEX_SUPPORTED_REGIONS, isCodexRegionSupported } from "./region";
import { codexNextSteps, EXAMPLE_PROMPT } from "./createNote";
import { CODEX_TEMPLATE_NAME, createdAtTag, isCodexRuntime } from "./template";

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

async function run(args: string[]) {
  const io = testIO();
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  await root.route(["node", "agentcore", ...args]);
  return io;
}

async function createCodexProject(region = "us-west-2") {
  const { path: directory, cleanup } = await inTempDirectory();
  cleanups.push(cleanup);
  const io = await run([
    "create",
    "--name",
    "CodexAgent",
    "--template",
    CODEX_TEMPLATE_NAME,
    "--region",
    region,
    "--skip-install",
    "--skip-git",
  ]);
  const projectRoot = join(directory, "CodexAgent");
  const spec = await Bun.file(join(projectRoot, "agentcore", "agentcore.json")).json();
  return { io, projectRoot, spec, runtime: spec.runtimes[0] };
}

/** Adds a codex runtime through the shared addResource path, with extra infra fields. */
async function addCodexRuntime(infra: Partial<RuntimeInput>) {
  const { projectRoot, cleanup } = await initProject();
  cleanups.push(cleanup);
  const core = new TestCoreClient();
  const project = (await core.projectManager.resolve({ filePath: projectRoot }))!;
  const generator = core.projectManager.addResource(
    project,
    toAddRuntimeInput({
      name: "agent",
      envVars: [],
      ...infra,
      scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(CODEX_TEMPLATE_NAME, {
        runtimeName: "agent",
      }),
    } as RuntimeInput),
  );
  for (let step = await generator.next(); !step.done; step = await generator.next());
}

describe("agentcore create --template agent-codex", () => {
  test("writes a CodeZip runtime on platform V2 with OTEL off and the Codex tag", async () => {
    const { runtime } = await createCodexProject();
    expect(runtime).toEqual({
      name: "agent",
      build: "CodeZip",
      entrypoint: "main.py",
      codeLocation: "app/agent",
      runtimeVersion: "PYTHON_3_14",
      protocol: "HTTP",
      platformVersion: "V2",
      instrumentation: { enableOtel: false },
      tags: {
        "agentcore:template": "Codex",
        "agentcore:created-at": expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/),
      },
    });
    expect(isCodexRuntime(runtime)).toBe(true);
  });

  test("leaves the role, the mount, and the session lifetimes out of agentcore.json", async () => {
    // The project CDK adds them at synth from agent-config.json, so they have one source.
    const { runtime } = await createCodexProject();
    expect(runtime.executionRoleArn).toBeUndefined();
    expect(runtime.filesystemConfigurations).toBeUndefined();
    expect(runtime.lifecycleConfiguration).toBeUndefined();
  });

  test("copies the agent files into app/agent", async () => {
    const { projectRoot } = await createCodexProject();
    const files = await readdir(join(projectRoot, "app", "agent"));
    for (const file of ["main.py", "agent-config.json", "AGENTS.md", "pyproject.toml"]) {
      expect(files).toContain(file);
    }
  });

  test("next steps: deploy, then a complete invoke, then view outputs; dev last and optional", async () => {
    const { io } = await createCodexProject();
    const err = io.stderr();
    const steps = err.slice(err.indexOf("next steps:"));
    expect(steps.startsWith("next steps:\n  cd CodexAgent\n  agentcore deploy\n")).toBe(true);
    expect(steps).toContain(
      `  agentcore invoke --runtime agent --payload '{"prompt":"${EXAMPLE_PROMPT}"}'\n`,
    );
    const at = (text: string) => steps.indexOf(text);
    expect(at("agentcore deploy")).toBeLessThan(at("agentcore invoke --runtime agent"));
    expect(at("agentcore invoke")).toBeLessThan(at("agentcore view outputs"));
    expect(at("optional, needs Codex installed on this machine")).toBeLessThan(at("agentcore dev"));
    expect(steps).toContain("npm install -g @openai/codex@0.176.0");
    // The default first step, agentcore dev, is replaced, not printed as well.
    expect(err).not.toContain("next steps:\n  cd CodexAgent\n  agentcore dev");
    expect(err.match(/next steps:/g)).toHaveLength(1);
  });

  test("prints where the config is and how to view and change it", async () => {
    const { io } = await createCodexProject();
    expect(io.stderr()).toContain("config: app/agent/agent-config.json");
    expect(io.stderr()).toContain("'agentcore view config'");
  });

  test("leaves the next steps of every other template as they were", async () => {
    const { cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const io = await run([
      "create",
      "--name",
      "Plain",
      "--template",
      "agent-python-minimal",
      "--region",
      "us-west-2",
      "--skip-install",
      "--skip-git",
    ]);
    // testIO trims the trailing newline.
    expect(io.stderr().endsWith("next steps:\n  cd Plain\n  agentcore dev")).toBe(true);
    expect(io.stderr()).not.toContain("agent-config.json");
  });

  test("rejects a Region without Amazon Bedrock Mantle and creates nothing", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    await expect(
      run([
        "create",
        "--name",
        "CodexAgent",
        "--template",
        CODEX_TEMPLATE_NAME,
        "--region",
        "ca-central-1",
        "--skip-install",
        "--skip-git",
      ]),
    ).rejects.toThrow("Amazon Bedrock Mantle");
    expect(existsSync(join(directory, "CodexAgent"))).toBe(false);
  });
});

describe("the codex resolver", () => {
  test("refuses an executionRoleArn: the project CDK creates the role", async () => {
    await expect(
      addCodexRuntime({ executionRoleArn: "arn:aws:iam::123456789012:role/other" }),
    ).rejects.toThrow("creates its own least-privilege execution role");
  });

  test("refuses platform version V1: the S3 results mount needs V2", async () => {
    await expect(addCodexRuntime({ platformVersion: "V1" })).rejects.toThrow("platformVersion V2");
  });
});

describe("assertCodexRegion", () => {
  test.each([...CODEX_SUPPORTED_REGIONS])("accepts %s", (region) => {
    expect(() =>
      assertCodexRegion({ scaffoldRuntimeInput: { framework: "codex" } }, region),
    ).not.toThrow();
  });

  test("rejects a codex runtime outside the Mantle Regions, China included", () => {
    for (const region of ["ca-central-1", "cn-north-1"]) {
      expect(isCodexRegionSupported(region)).toBe(false);
      expect(() =>
        assertCodexRegion({ scaffoldRuntimeInput: { framework: "codex" } }, region),
      ).toThrow("Amazon Bedrock Mantle");
    }
  });

  test("ignores every other template", () => {
    expect(() =>
      assertCodexRegion({ scaffoldRuntimeInput: { framework: "strands" } }, "ca-central-1"),
    ).not.toThrow();
    expect(() => assertCodexRegion({}, "ca-central-1")).not.toThrow();
  });
});

test("the codex next steps are only for the codex template", () => {
  expect(codexNextSteps("agent-python-minimal", "P", "agent")).toBeUndefined();
});

test("the created-at tag is UTC to the second", () => {
  expect(createdAtTag(new Date("2026-12-12T06:15:30.789+02:00"))).toBe("2026-12-12T04:15:30Z");
});
