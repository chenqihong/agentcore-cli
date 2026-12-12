import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { CODEX_DIST, CODEX_DIST_GITIGNORE, stageCodexCodeZip } from "./stage";
import { fakeCodexRelease, FAKE_FILES, LEFT_OUT } from "./release-test-support";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

const codex = (name: string, extra: Partial<ProjectRuntime> = {}) =>
  ({
    name,
    build: "CodeZip",
    entrypoint: "main.py",
    codeLocation: `app/${name}`,
    runtimeVersion: "PYTHON_3_14",
    tags: { "agentcore:template": "Codex" },
    ...extra,
  }) as ProjectRuntime;

const minimal = (name: string) =>
  ({
    name,
    build: "CodeZip",
    entrypoint: "main.py",
    codeLocation: `app/${name}`,
    runtimeVersion: "PYTHON_3_14",
  }) as ProjectRuntime;

async function setup(runtimes: ProjectRuntime[]) {
  const fake = await fakeCodexRelease();
  cleanups.push(fake.cleanup);
  const rootPath = mkdtempSync(join(tmpdir(), "codex-project-"));
  cleanups.push(() => rmSync(rootPath, { recursive: true, force: true }));
  const project = { rootPath, spec: { runtimes } } as Parameters<typeof stageCodexCodeZip>[0];
  const options = { env: {}, runner: fake.runner, home: fake.home, release: fake.release };
  return { ...fake, rootPath, project, options };
}

describe("stageCodexCodeZip", () => {
  test("copies every file of the package, in its layout and modes, into each Codex runtime only", async () => {
    const { project, options, rootPath } = await setup([codex("agent"), minimal("other")]);
    expect(await stageCodexCodeZip(project, options)).toEqual(["agent"]);

    const dist = join(rootPath, "app", "agent", CODEX_DIST);
    for (const file of FAKE_FILES) {
      expect(statSync(join(dist, file.path)).mode & 0o777).toBe(file.executable ? 0o755 : 0o644);
    }
    expect(readFileSync(join(dist, "bin", "codex"), "utf8")).toContain("bin/codex");
    expect(existsSync(join(dist, LEFT_OUT))).toBe(false);
    expect(readFileSync(join(dist, ".gitignore"), "utf8")).toBe(CODEX_DIST_GITIGNORE);
    expect(existsSync(join(rootPath, "app", "other", CODEX_DIST))).toBe(false);
  });

  test("removes what an earlier build left in .codex-dist", async () => {
    const { project, options, rootPath } = await setup([codex("agent")]);
    const dist = join(rootPath, "app", "agent", CODEX_DIST);
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, "codex"), "the flat layout of the first release");
    await stageCodexCodeZip(project, options);
    expect(existsSync(join(dist, "codex"))).toBe(false);
    expect(existsSync(join(dist, "bin", "codex"))).toBe(true);
  });

  test("downloads nothing when the project has no Codex runtime", async () => {
    const { project, options, calls } = await setup([minimal("other")]);
    expect(await stageCodexCodeZip(project, options)).toEqual([]);
    expect(calls).toEqual([]);
  });

  test("refuses a Codex runtime on X86_64: only the ARM64 build is pinned", async () => {
    const { project, options, calls } = await setup([
      codex("agent", {
        cpuConfigurations: [{ architecture: "X86_64" }],
      } as Partial<ProjectRuntime>),
    ]);
    await expect(stageCodexCodeZip(project, options)).rejects.toThrow("ARM64 only");
    expect(calls).toEqual([]);
  });
});
