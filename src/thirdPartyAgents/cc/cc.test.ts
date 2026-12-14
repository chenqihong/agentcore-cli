import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRootHandler } from "../../handlers";
import { RegionUnsupportedFeatureError } from "../../errors";
import {
  createSilentLogger,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { assertThirdPartyDeployRegion } from "../common/region";
import { chooseAcrossProjects, renderProjectList } from "../common/select";
import { stageThirdPartyCodeZip } from "../common/stage";
import { undeployRoots } from "../common/undeploy";
import { configView } from "../common/view";
import { CC_RELEASE, ccLocalInstallCommand, resolveCcBinary, type CcRelease } from "./release";

/** What a user runs to install the cc that `agentcore dev` runs; main.py prints the same (test_cc_main.py). */
const LOCAL_INSTALL =
  'curl -fsSL -o /tmp/claude-2.1.346-darwin-arm64 https://downloads.claude.ai/claude-code-releases/2.1.346/darwin-arm64/claude && echo "65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136  /tmp/claude-2.1.346-darwin-arm64" | shasum -a 256 -c - && mkdir -p ~/.agentcore/cc/2.1.346-darwin-arm64/bin && install -m 755 /tmp/claude-2.1.346-darwin-arm64 ~/.agentcore/cc/2.1.346-darwin-arm64/bin/claude';

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

async function run(args: string[], cwd: string) {
  const io = testIO();
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  const previous = process.cwd();
  process.chdir(cwd);
  try {
    await root.route(["node", "agentcore", ...args]);
  } finally {
    process.chdir(previous);
  }
  return io;
}

async function createIn(directory: string, name: string, template: string, region = "us-west-2") {
  const io = await run(
    [
      "create",
      "--name",
      name,
      "--template",
      template,
      "--region",
      region,
      "--skip-install",
      "--skip-git",
    ],
    directory,
  );
  const rootPath = join(directory, name);
  const spec = existsSync(join(rootPath, "agentcore", "agentcore.json"))
    ? JSON.parse(readFileSync(join(rootPath, "agentcore", "agentcore.json"), "utf8"))
    : undefined;
  return { io, rootPath, spec };
}

async function folder() {
  const { path, cleanup } = await inTempDirectory();
  cleanups.push(cleanup);
  return path;
}

describe("agentcore create --template agent-cc", () => {
  test("writes the cc agent, the shared sync.py and the shared project CDK", async () => {
    const { rootPath, spec, io } = await createIn(await folder(), "Proj", "agent-cc");
    const agent = join(rootPath, "app", "agent");
    for (const file of [
      "main.py",
      "sync.py",
      "agent-config.json",
      "AGENTS.md",
      "README.md",
      "pyproject.toml",
    ]) {
      expect(existsSync(join(agent, file))).toBe(true);
    }
    for (const file of ["cdk-stack.ts", "agent-resources.ts", "ids.ts"]) {
      expect(existsSync(join(rootPath, "agentcore", "cdk", "lib", file))).toBe(true);
    }
    const shared = join(import.meta.dir, "..", "..", "assets", "templates", "thirdparty-shared");
    expect(readFileSync(join(agent, "sync.py"), "utf8")).toBe(
      readFileSync(join(shared, "agent", "sync.py"), "utf8"),
    );
    const runtime = spec.runtimes[0];
    expect(runtime).toMatchObject({
      name: "agent",
      build: "CodeZip",
      platformVersion: "V2",
      runtimeVersion: "PYTHON_3_14",
      entrypoint: "main.py",
    });
    expect(runtime.tags["agentcore:template"]).toBe("ClaudeCode");
    expect(runtime.executionRoleArn).toBeUndefined();
    const config = JSON.parse(readFileSync(join(agent, "agent-config.json"), "utf8"));
    expect(config).toMatchObject({
      agent: "cc",
      model: "anthropic.claude-haiku-4-5",
      permissionMode: { cloud: "bypassPermissions", local: "acceptEdits" },
      tools: ["Bash", "Read", "Edit", "Write", "Glob", "Grep"],
      webSearch: "disabled",
    });
    expect(config.tools).not.toContain("Task");
    const out = io.stderr();
    expect(out).toContain("created project 'Proj' in ./Proj");
    expect(out).toContain(
      `agentcore invoke --runtime agent --payload '{"prompt":"Write hello.py that prints Hello, world! and run it with python3."}'`,
    );
    // The Codex template's wording for a local install, with the command a user copies.
    expect(out).toContain(
      `optional, needs cc 2.1.346 installed on this machine (${LOCAL_INSTALL}):`,
    );
    expect(out).not.toContain("npm install -g @openai/codex");
  });

  test("is refused in a Region without Mantle, before any file is written", async () => {
    const directory = await folder();
    await expect(
      run(
        [
          "create",
          "--name",
          "Proj",
          "--template",
          "agent-cc",
          "--region",
          "ca-central-1",
          "--skip-install",
          "--skip-git",
        ],
        directory,
      ),
    ).rejects.toThrow("the agent-cc template calls Amazon Bedrock Mantle, which is available in:");
    expect(existsSync(join(directory, "Proj"))).toBe(false);
  });
});

describe("the deploy Region check covers cc runtimes", () => {
  const cc = { name: "agent", tags: { "agentcore:template": "ClaudeCode" } };
  test("names cc and its template", () => {
    expect(() =>
      assertThirdPartyDeployRegion({ name: "Proj", runtimes: [cc] } as never, {
        name: "default",
        region: "ca-central-1",
      }),
    ).toThrow(
      "Cannot deploy Claude Code runtime 'agent' of project 'Proj' to target 'default' in ca-central-1: the agent-cc template calls Amazon Bedrock Mantle",
    );
    expect(() =>
      assertThirdPartyDeployRegion({ name: "Proj", runtimes: [cc] } as never, {
        name: "default",
        region: "us-west-2",
      }),
    ).not.toThrow();
  });
  test("is a RegionUnsupportedFeatureError", () => {
    try {
      assertThirdPartyDeployRegion({ name: "P", runtimes: [cc] } as never, {
        name: "t",
        region: "ca-central-1",
      });
    } catch (error) {
      expect(error).toBeInstanceOf(RegionUnsupportedFeatureError);
    }
  });
});

describe("view and undeploy see cc projects", () => {
  test("view config shows where each cc setting takes effect", async () => {
    const { rootPath, spec } = await createIn(await folder(), "Proj", "agent-cc");
    const view = configView({ rootPath, spec });
    expect(view.agent).toBe("cc");
    expect(Object.keys(view.effects)).toEqual(
      expect.arrayContaining([
        "model",
        "permissionMode",
        "tools",
        "webSearch",
        "session",
        "results",
      ]),
    );
    expect(view.effects).not.toHaveProperty("reasoningEffort");
    const text = (await run(["view", "config"], rootPath)).stdout();
    expect(text).toContain("Runtime 'agent' (cc): app/agent/agent-config.json");
    expect(text).toMatch(/permissionMode\s+cloud: the deployed Runtime after agentcore deploy/);
  });

  test("the folder above a Codex and a cc project lists both, each with its agent", async () => {
    const directory = await folder();
    await createIn(directory, "CodexProj", "agent-codex");
    await createIn(directory, "CcProj", "agent-cc");
    const selection = chooseAcrossProjects({ cwd: directory, target: "default" });
    if (selection.kind !== "list") throw new Error("expected a list");
    expect(selection.rows.map((row) => [row.name, row.agent])).toEqual(
      expect.arrayContaining([
        ["CodexProj", "codex"],
        ["CcProj", "cc"],
      ]),
    );
    const text = renderProjectList(selection, "agentcore view config", directory);
    expect(text).toContain("Codex or Claude Code projects under");
    expect(text).toMatch(/CcProj\s+\S+\s+cc\s/);
  });

  test("undeploy finds a cc project below the folder", async () => {
    const directory = await folder();
    await createIn(directory, "CcProj", "agent-cc");
    const roots = await undeployRoots({
      cwd: directory,
      inProject: undefined,
      target: "default",
      lookupArns: async () => ({ arns: {}, errors: {} }),
    });
    expect(roots).toEqual([join(directory, "CcProj")]);
  });
});

/** A release whose linux-arm64 pin is `content`, served by a fake curl. */
function fakeRelease(content: string): {
  release: CcRelease;
  runner: (cmd: string[]) => Promise<void>;
  calls: string[][];
} {
  const sha256 = createHash("sha256").update(content).digest("hex");
  const release: CcRelease = {
    ...CC_RELEASE,
    platforms: {
      ...CC_RELEASE.platforms,
      "linux-arm64": { sha256, size: Buffer.byteLength(content) },
    },
  };
  const calls: string[][] = [];
  const runner = async (cmd: string[]) => {
    calls.push(cmd);
    writeFileSync(cmd[cmd.indexOf("-o") + 1]!, content);
  };
  return { release, runner, calls };
}

function tempHome() {
  const home = mkdtempSync(join(tmpdir(), "cc-home-"));
  cleanups.push(() => rmSync(home, { recursive: true, force: true }));
  return home;
}

describe("the pinned cc binary", () => {
  test("downloads from the official release path, installs bin/claude 755, then reuses it", async () => {
    const home = tempHome();
    const { release, runner, calls } = fakeRelease("#!/bin/sh\necho cc\n");
    const root = await resolveCcBinary({}, { home, release, runner });
    expect(calls[0]).toContain(
      `https://downloads.claude.ai/claude-code-releases/${CC_RELEASE.version}/linux-arm64/claude`,
    );
    expect(statSync(join(root, "bin", "claude")).mode & 0o777).toBe(0o755);
    await resolveCcBinary({}, { home, release, runner });
    expect(calls).toHaveLength(1);
  });

  test("a file whose SHA-256 is not the pinned one is not installed", async () => {
    const home = tempHome();
    const { release, runner } = fakeRelease("good");
    const bad = async (cmd: string[]) => {
      await runner(cmd);
      writeFileSync(cmd[cmd.indexOf("-o") + 1]!, "evil");
    };
    await expect(resolveCcBinary({}, { home, release, runner: bad })).rejects.toThrow(
      "Nothing was installed.",
    );
    expect(
      existsSync(
        join(home, ".agentcore", "cc", `${CC_RELEASE.version}-linux-arm64`, "bin", "claude"),
      ),
    ).toBe(false);
  });

  test("build stages it into .cc-dist/ of a cc project", async () => {
    const home = tempHome();
    const { rootPath, spec } = await createIn(await folder(), "Proj", "agent-cc");
    const { release, runner } = fakeRelease("binary");
    const staged = await stageThirdPartyCodeZip({ rootPath, spec }, {
      env: {},
      home,
      release,
      runner,
    } as never);
    expect(staged).toEqual(["agent"]);
    const dist = join(rootPath, "app", "agent", ".cc-dist");
    expect(readFileSync(join(dist, "bin", "claude"), "utf8")).toBe("binary");
    expect(statSync(join(dist, "bin", "claude")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(dist, ".gitignore"), "utf8")).toContain("*");
  });

  test("main.py runs the same version and darwin-arm64 SHA-256 that release.json pins", () => {
    const main = readFileSync(
      join(import.meta.dir, "..", "..", "assets", "templates", "cc", "agent", "main.py"),
      "utf8",
    );
    expect(main).toContain(`CC_VERSION = "${CC_RELEASE.version}"`);
    expect(main).toContain(`LOCAL_SHA256 = "${CC_RELEASE.platforms["darwin-arm64"].sha256}"`);
    const readme = readFileSync(
      join(import.meta.dir, "..", "..", "assets", "templates", "cc", "agent", "README.md"),
      "utf8",
    );
    expect(readme).toContain(`${CC_RELEASE.version}-darwin-arm64`);
  });

  test.each(["codex", "cc"])(
    "%s/release.ts loads on its own: the profiles read the release only when staging",
    (agent) => {
      // release.ts imports reach back to the registry and the profiles; a profile that read the
      // release at load would fail with "Cannot access ... before initialization".
      const result = Bun.spawnSync(
        [
          "bun",
          "-e",
          `await import(${JSON.stringify(join(import.meta.dir, "..", agent, "release.ts"))})`,
        ],
        { stderr: "pipe" },
      );
      expect(result.stderr.toString()).not.toContain("before initialization");
      expect(result.exitCode).toBe(0);
    },
  );

  test("the local install command downloads the pinned darwin-arm64 binary and checks it", () => {
    expect(ccLocalInstallCommand()).toBe(LOCAL_INSTALL);
  });

  test("release.json pins the values of the official 2.1.346 manifest", () => {
    expect(CC_RELEASE.platforms["linux-arm64"]).toEqual({
      sha256: "da5e5a2b886c5d1322ceaeb7f187007f7fb43bed5420e570d8de7f136d2f9efb",
      size: 327739136,
    });
    expect(CC_RELEASE.platforms["darwin-arm64"]).toEqual({
      sha256: "65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136",
      size: 319535184,
    });
  });
});
