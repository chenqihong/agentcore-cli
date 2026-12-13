import { describe, expect, test } from "bun:test";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { RegionUnsupportedFeatureError } from "../../errors";
import { FsProjectManager } from "../../core/project/manager";
import type { Project } from "../../handlers/project/types";
import type { DeployBackendInput, ProjectBackend } from "../../core/project/backends/types";
import { FakeBoxProfileResolver } from "../../core/project/boxProfileResolver-test-support";
import { resolveRuntimeTemplateShortcut } from "../../handlers/project/shortcuts";
import { createSilentLogger, inTempDirectory, TestIdentityClient } from "../../testing";
import { assertCodexDeployRegion, CODEX_REGION_MESSAGE } from "./region";
import { CODEX_TEMPLATE_NAME } from "./template";

// ca-central-1 has no Amazon Bedrock Mantle (region.ts); us-west-2 has it.
const NO_MANTLE = "ca-central-1";

/** A Codex project made by the real create, with a backend that only records deploys. */
async function codexProject(targets: unknown[]) {
  await inTempDirectory();
  const deployCalls: DeployBackendInput[] = [];
  const backend: ProjectBackend = {
    async *build() {},
    async *deploy(_project, input) {
      deployCalls.push(input);
      yield { type: "step", message: "Deployment started" };
      return { outputs: {} };
    },
    async resolveDeployedResources() {
      return [];
    },
    async resolveProjectResources() {
      return [];
    },
  };
  const subject = new FsProjectManager({
    logger: createSilentLogger(),
    identity: new TestIdentityClient(),
    enableTransactionSearch: async () => {},
    backends: { CDK: backend },
    boxProfileResolver: new FakeBoxProfileResolver(),
    runner: async () => {},
    checkTool: async () => {},
  });
  const create = subject.create({
    name: "Proj",
    region: "us-west-2",
    skipInstall: true,
    skipGit: true,
    scaffoldRuntimeInput: resolveRuntimeTemplateShortcut(CODEX_TEMPLATE_NAME, {
      runtimeName: "agent",
    }),
  });
  let next = await create.next();
  while (!next.done) next = await create.next();
  const project: Project = next.value;
  const targetsPath = join(project.rootPath, "agentcore", "aws-targets.json");
  await writeFile(targetsPath, JSON.stringify(targets));
  return { subject, project, deployCalls, targetsPath };
}

async function deploy(subject: FsProjectManager, project: Project, target: string, region: string) {
  const fresh = (await subject.resolve({ filePath: project.rootPath }))!;
  try {
    for await (const _event of subject.deploy(fresh, {
      target,
      region,
      confirmTeardown: async () => false,
    })) {
      // drain
    }
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("agentcore deploy checks the Region of a Codex project, as create does", () => {
  test("a new default target in a Region without Mantle: refused before the target is written", async () => {
    const { subject, project, deployCalls, targetsPath } = await codexProject([]);
    const error = await deploy(subject, project, "default", NO_MANTLE);
    expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
    expect(String(error)).toContain(
      `Cannot deploy Codex runtime 'agent' of project 'Proj' to target 'default' in ${NO_MANTLE}: ` +
        `${CODEX_REGION_MESSAGE}. Deploy with --region (or AWS_REGION) set to one of them.`,
    );
    // Stopped before STS and before aws-targets.json, so no account was looked up or written.
    expect(await readFile(targetsPath, "utf8")).toBe("[]");
    expect(deployCalls).toEqual([]);
  });

  test("a configured target in a Region without Mantle: refused, naming the target to change", async () => {
    const { subject, project, deployCalls } = await codexProject([
      { name: "primary", account: "111122223333", region: NO_MANTLE },
    ]);
    const error = await deploy(subject, project, "primary", "us-west-2");
    expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
    expect(String(error)).toContain(
      `to target 'primary' in ${NO_MANTLE}: ${CODEX_REGION_MESSAGE}. Change the region of ` +
        "target 'primary' in agentcore/aws-targets.json, or deploy with --target to a target in one of them.",
    );
    expect(deployCalls).toEqual([]);
  });

  test("a target in a Region with Mantle deploys", async () => {
    const { subject, project, deployCalls } = await codexProject([
      { name: "primary", account: "111122223333", region: "us-west-2" },
    ]);
    expect(await deploy(subject, project, "primary", NO_MANTLE)).toBeUndefined();
    expect(deployCalls).toHaveLength(1);
  });
});

describe("assertCodexDeployRegion", () => {
  const codex = { name: "agent", tags: { "agentcore:template": "Codex" } };
  const other = { name: "plain", tags: {} };
  const spec = (runtimes: unknown[]) => ({ name: "Proj", runtimes }) as never;

  test("a project without a Codex runtime passes anywhere: undeploy deploys an emptied project", () => {
    expect(() =>
      assertCodexDeployRegion(spec([]), { name: "default", region: NO_MANTLE }),
    ).not.toThrow();
    expect(() =>
      assertCodexDeployRegion(spec([other]), { name: "default", region: NO_MANTLE }),
    ).not.toThrow();
  });

  test("only the Codex runtimes are named", () => {
    expect(() =>
      assertCodexDeployRegion(spec([other, codex]), { name: "default", region: NO_MANTLE }),
    ).toThrow("Cannot deploy Codex runtime 'agent' of project 'Proj'");
  });

  test("every Region create accepts, deploy accepts", () => {
    for (const region of ["us-east-1", "us-west-2", "eu-west-1", "sa-east-1"]) {
      expect(() =>
        assertCodexDeployRegion(spec([codex]), { name: "default", region }),
      ).not.toThrow();
    }
  });
});
