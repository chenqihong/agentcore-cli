import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { InputValidationError } from "../../errors";
import type { Project } from "../../handlers/project/types";
import type { ProcessRunner } from "../../io/exec";
import type { ThirdPartyAgent } from "./agent";
import { THIRD_PARTY_AGENTS, agentOfRuntime } from "../agents";

export type StageOptions = {
  env: NodeJS.ProcessEnv;
  runner?: ProcessRunner;
  onDownload?: (message: string) => void;
  home?: string;
  /** Overrides the agent's pinned release (tests). */
  release?: unknown;
};

/**
 * Called before CodeZip packaging (src/core/project/backends/cdk.ts): for every third-party agent
 * with CodeZip runtimes in the project, stages its pinned Linux package into each such runtime's
 * code folder. Returns the names of the runtimes staged.
 */
export async function stageThirdPartyCodeZip(
  project: Pick<Project, "rootPath" | "spec">,
  options: StageOptions,
): Promise<string[]> {
  const staged: string[] = [];
  for (const agent of THIRD_PARTY_AGENTS) {
    staged.push(...(await stageAgentCodeZip(agent, project, options)));
  }
  return staged;
}

/**
 * Rewrites `<codeLocation>/<distDir>/` of every CodeZip runtime of `agent` with the files of its
 * pinned package, in the package's layout (Codex: main.py runs `.codex-dist/bin/codex`).
 * Executables get mode 755, which the CodeZip packager keeps. Downloads nothing when the project
 * has no runtime of `agent`. Returns the names of the runtimes it staged.
 */
export async function stageAgentCodeZip(
  agent: ThirdPartyAgent,
  project: Pick<Project, "rootPath" | "spec">,
  options: StageOptions,
): Promise<string[]> {
  const runtimes = project.spec.runtimes.filter(
    (runtime) => runtime.build === "CodeZip" && agentOfRuntime(runtime) === agent,
  );
  if (runtimes.length === 0) return [];
  for (const runtime of runtimes) {
    if (runtime.cpuConfigurations?.some((cpu) => cpu.architecture === "X86_64")) {
      throw new InputValidationError(
        `runtime '${runtime.name}' is a ${agent.displayName} runtime on X86_64; the CLI ships ${agent.displayName} for ARM64 only`,
      );
    }
  }
  const release = options.release ?? agent.package.release;
  const root = await agent.package.resolve(options.env, { ...options, release });
  for (const runtime of runtimes) {
    const dist = join(project.rootPath, runtime.codeLocation, agent.package.distDir);
    // Rewritten every time, so no file of an earlier release or layout stays in the zip.
    rmSync(dist, { recursive: true, force: true });
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, ".gitignore"), agent.package.distGitignore);
    for (const file of agent.package.files(release)) {
      const target = join(dist, file.path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, file.path), target);
      chmodSync(target, file.executable ? 0o755 : 0o644);
    }
  }
  return runtimes.map((runtime) => runtime.name);
}
