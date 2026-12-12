import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { InvalidEnvironmentError } from "../../errors/errors";
import { type ProcessRunner, runProcess } from "../../io/exec";
import { isFile } from "../../core/project/runtimeBuild";
import { publishInstall } from "../../core/project/backends/boxRelease";
import pinned from "./release.json";

/**
 * The Codex release the CLI ships to AgentCore Runtime: files taken from the official Linux ARM64
 * package (`codex-package-<target>.tar.gz`, the one OpenAI's installer installs), pinned by tag and
 * SHA-256 in release.json. Only the files a Runtime needs are kept, in the package's own layout, so
 * Codex finds its helpers where it looks for them (codex-rs/install-context/src/lib.rs):
 * - bin/codex-code-mode-host beside bin/codex: runs every local tool call;
 * - codex-path/rg: Codex's search, and prepended to the PATH of the commands it runs;
 * - codex-resources/bwrap: the Linux sandbox, for a cloud sandbox other than danger-full-access;
 * - codex-package.json: what makes Codex recognize the layout.
 * Left out: bin/codex-exec-server (remote environments only) and codex-resources/voice/ (voice mode).
 * The package downloads once with curl into ~/.agentcore/codex/<version>-<target>/ and is reused.
 * The download and the check follow box's (src/core/project/backends/boxRelease.ts), written again
 * here because box's URL assumes a `v<version>` tag and Codex tags are `rust-v<version>`.
 */
const CodexReleaseSchema = z.object({
  repo: z.string().min(1),
  tag: z.string().min(1),
  version: z.string().min(1),
  linux: z.object({
    target: z.string().min(1),
    asset: z.string().min(1),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    /** The files to keep, by their path in the archive. */
    files: z
      .array(
        z.object({
          path: z.string().regex(/^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/),
          executable: z.boolean(),
        }),
      )
      .min(1),
  }),
});
export type CodexRelease = z.infer<typeof CodexReleaseSchema>;
export type CodexReleaseFile = CodexRelease["linux"]["files"][number];

export const CODEX_RELEASE: CodexRelease = CodexReleaseSchema.parse(pinned);

/** The path of the Codex binary in the package layout. */
export const CODEX_ENTRYPOINT = "bin/codex";

/** Written beside an installed package; with this release's SHA-256 in it, the package is installed. */
const MARKER = ".agentcore-release.json";

export function codexReleaseAssetUrl(release: CodexRelease): string {
  return `https://github.com/${release.repo}/releases/download/${release.tag}/${release.linux.asset}`;
}

export function codexCachePath(home: string, release: CodexRelease): string {
  return join(home, ".agentcore", "codex", `${release.version}-${release.linux.target}`);
}

export type ResolveCodexOptions = {
  /** Runs curl and tar; tests inject one. */
  runner?: ProcessRunner;
  /** Called with a one-line message when a download starts. */
  onDownload?: (message: string) => void;
  /** The home folder the cache is in; HOME by default. */
  home?: string;
  release?: CodexRelease;
};

function installed(root: string, release: CodexRelease): boolean {
  if (!release.linux.files.every((file) => isFile(join(root, file.path)))) return false;
  try {
    const marker = JSON.parse(readFileSync(join(root, MARKER), "utf8")) as { sha256?: unknown };
    return marker.sha256 === release.linux.sha256;
  } catch {
    return false;
  }
}

/**
 * The folder of the cached Codex package (the files of release.json, in their layout), downloading
 * and checking it the first time.
 */
export async function resolveCodexLinuxPackage(
  env: NodeJS.ProcessEnv,
  options: ResolveCodexOptions = {},
): Promise<string> {
  const release = options.release ?? CODEX_RELEASE;
  const home = options.home ?? env.HOME ?? homedir();
  const runner = options.runner ?? runProcess;
  const root = codexCachePath(home, release);
  if (installed(root, release)) return root;

  const url = codexReleaseAssetUrl(release);
  options.onDownload?.(
    `downloading Codex ${release.version} for AgentCore Runtime from ${url} ` +
      "(once; later runs reuse ~/.agentcore/)",
  );
  const cache = join(home, ".agentcore", "codex");
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, ".download-"));
  try {
    const archive = join(work, release.linux.asset);
    try {
      await runner(["curl", "-fsSL", "--retry", "3", "-o", archive, url], { cwd: work, env });
      if (!isFile(archive)) throw new Error(`curl downloaded no ${release.linux.asset}`);
    } catch (error) {
      throw new InvalidEnvironmentError(
        `downloading Codex ${release.version} from ${url} failed. Check your network, then retry.` +
          `\n\n${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const digest = createHash("sha256").update(readFileSync(archive)).digest("hex");
    if (digest !== release.linux.sha256) {
      throw new InvalidEnvironmentError(
        `${release.linux.asset} from github.com/${release.repo} has SHA-256 ${digest}, not the ` +
          `pinned ${release.linux.sha256}. Nothing was installed.`,
      );
    }
    const payload = join(work, "payload");
    mkdirSync(payload);
    // Only the listed files: the package also holds voice mode (about 50 MB) and the exec server.
    try {
      await runner(
        ["tar", "-xzf", archive, "-C", payload, ...release.linux.files.map((file) => file.path)],
        {
          cwd: work,
          env,
        },
      );
    } catch (error) {
      throw new InvalidEnvironmentError(
        `${release.linux.asset} does not hold every file release.json lists.` +
          `\n\n${error instanceof Error ? error.message : String(error)}`,
      );
    }
    for (const file of release.linux.files) {
      const path = join(payload, file.path);
      if (!isFile(path))
        throw new InvalidEnvironmentError(`${release.linux.asset} has no ${file.path}.`);
      chmodSync(path, file.executable ? 0o755 : 0o644);
    }
    writeFileSync(
      join(payload, MARKER),
      `${JSON.stringify({ tag: release.tag, sha256: release.linux.sha256 }, null, 2)}\n`,
    );
    publishInstall(payload, root, () => installed(root, release));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return root;
}
