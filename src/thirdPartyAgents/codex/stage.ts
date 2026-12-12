import { chmodSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { InputValidationError } from "../../errors";
import type { Project } from "../../handlers/project/types";
import type { ProcessRunner } from "../../io/exec";
import { isCodexRuntime } from "./template";
import { CODEX_RELEASE, resolveCodexLinuxPackage, type CodexRelease } from "./release";

/** The folder in the runtime's code folder that build and deploy rewrite; it goes into the zip. */
export const CODEX_DIST = ".codex-dist";
export const CODEX_DIST_GITIGNORE =
  "# Written by agentcore build and deploy, which rewrite this folder.\n*\n";

export type StageCodexOptions = {
  env: NodeJS.ProcessEnv;
  runner?: ProcessRunner;
  onDownload?: (message: string) => void;
  home?: string;
  release?: CodexRelease;
};

/**
 * Called from `ensureCdkDependencies` (src/core/project/backends/cdk.ts), before synth zips the
 * code, for build and deploy. Rewrites `<codeLocation>/.codex-dist/` of every Codex runtime with
 * the files of the pinned Codex package (release.json), in the package's layout: main.py runs
 * `.codex-dist/bin/codex`. Executables get mode 755, which the CodeZip packager keeps. Downloads
 * nothing when the project has no Codex runtime. Returns the names of the runtimes it staged.
 */
export async function stageCodexCodeZip(
  project: Pick<Project, "rootPath" | "spec">,
  options: StageCodexOptions,
): Promise<string[]> {
  const runtimes = project.spec.runtimes.filter(
    (runtime) => runtime.build === "CodeZip" && isCodexRuntime(runtime),
  );
  if (runtimes.length === 0) return [];
  for (const runtime of runtimes) {
    if (runtime.cpuConfigurations?.some((cpu) => cpu.architecture === "X86_64")) {
      throw new InputValidationError(
        `runtime '${runtime.name}' is a Codex runtime on X86_64; the CLI ships Codex for ARM64 only`,
      );
    }
  }
  const release = options.release ?? CODEX_RELEASE;
  const root = await resolveCodexLinuxPackage(options.env, { ...options, release });
  for (const runtime of runtimes) {
    const dist = join(project.rootPath, runtime.codeLocation, CODEX_DIST);
    // Rewritten every time, so no file of an earlier release or layout stays in the zip.
    rmSync(dist, { recursive: true, force: true });
    mkdirSync(dist, { recursive: true });
    writeFileSync(join(dist, ".gitignore"), CODEX_DIST_GITIGNORE);
    for (const file of release.linux.files) {
      const target = join(dist, file.path);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(root, file.path), target);
      chmodSync(target, file.executable ? 0o755 : 0o644);
    }
  }
  return runtimes.map((runtime) => runtime.name);
}
