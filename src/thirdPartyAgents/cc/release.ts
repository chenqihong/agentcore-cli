import { createHash } from "node:crypto";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { InvalidEnvironmentError } from "../../errors/errors";
import { type ProcessRunner, runProcess } from "../../io/exec";
import { isFile } from "../../core/project/runtimeBuild";
import { publishInstall } from "../../core/project/backends/boxRelease";
import pinned from "./release.json";

/**
 * The cc release the CLI ships to AgentCore Runtime: the official native binary (no Node), one file
 * per platform, at `<baseUrl>/<version>/<platform>/claude`. Each platform's SHA-256 and size are
 * pinned in release.json, taken from that version's official manifest.json
 * (`<baseUrl>/<version>/manifest.json`, `platforms.<platform>.checksum`). linux-arm64 goes into the
 * CodeZip for the Runtime; darwin-arm64 is the one `agentcore dev` runs, so local and cloud run the
 * same version. Each downloads once with curl into ~/.agentcore/cc/<version>-<platform>/bin/claude
 * and is reused; a file whose SHA-256 differs is not installed. We never host the binary.
 */
const PlatformSchema = z.object({
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  size: z.number().int().positive(),
});
const CcReleaseSchema = z.object({
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  baseUrl: z.string().url(),
  platforms: z.object({ "linux-arm64": PlatformSchema, "darwin-arm64": PlatformSchema }),
});
export type CcRelease = z.infer<typeof CcReleaseSchema>;
export type CcPlatform = keyof CcRelease["platforms"];

export const CC_RELEASE: CcRelease = CcReleaseSchema.parse(pinned);

/** The path of the binary in the cached layout, and in `.cc-dist/`. */
export const CC_ENTRYPOINT = "bin/claude";

/** Written beside an installed binary; with this release's SHA-256 in it, the binary is installed. */
const MARKER = ".agentcore-release.json";

export function ccBinaryUrl(release: CcRelease, platform: CcPlatform): string {
  return `${release.baseUrl}/${release.version}/${platform}/claude`;
}

export function ccCachePath(home: string, release: CcRelease, platform: CcPlatform): string {
  return join(home, ".agentcore", "cc", `${release.version}-${platform}`);
}

/**
 * The shell command that installs the darwin-arm64 binary where `agentcore dev` runs it: download
 * from the official release path, check the pinned SHA-256, install with mode 755. Printed by
 * create's next steps and, the same, by main.py when the binary is missing (a test keeps them equal).
 * Users run it themselves, as Codex users install Codex for `agentcore dev`.
 */
export function ccLocalInstallCommand(release: CcRelease = CC_RELEASE): string {
  const platform = "darwin-arm64";
  const download = `/tmp/claude-${release.version}-${platform}`;
  const folder = `~/.agentcore/cc/${release.version}-${platform}/bin`;
  return (
    `curl -fsSL -o ${download} ${ccBinaryUrl(release, platform)} && ` +
    `echo "${release.platforms[platform].sha256}  ${download}" | shasum -a 256 -c - && ` +
    `mkdir -p ${folder} && ` +
    `install -m 755 ${download} ${folder}/claude`
  );
}

export type ResolveCcOptions = {
  /** Runs curl; tests inject one. */
  runner?: ProcessRunner;
  /** Called with a one-line message when a download starts. */
  onDownload?: (message: string) => void;
  /** The home folder the cache is in; HOME by default. */
  home?: string;
  release?: CcRelease;
  platform?: CcPlatform;
};

function installed(root: string, sha256: string): boolean {
  if (!isFile(join(root, CC_ENTRYPOINT))) return false;
  try {
    const marker = JSON.parse(readFileSync(join(root, MARKER), "utf8")) as { sha256?: unknown };
    return marker.sha256 === sha256;
  } catch {
    return false;
  }
}

/**
 * The folder of the cached cc binary for `platform` (linux-arm64 by default), downloading and
 * checking it the first time. The folder holds `bin/claude`.
 */
export async function resolveCcBinary(
  env: NodeJS.ProcessEnv,
  options: ResolveCcOptions = {},
): Promise<string> {
  const release = options.release ?? CC_RELEASE;
  const platform = options.platform ?? "linux-arm64";
  const pin = release.platforms[platform];
  const home = options.home ?? env.HOME ?? homedir();
  const runner = options.runner ?? runProcess;
  const root = ccCachePath(home, release, platform);
  if (installed(root, pin.sha256)) return root;

  const url = ccBinaryUrl(release, platform);
  options.onDownload?.(
    `downloading cc ${release.version} for ${platform} from ${url} ` +
      "(once; later runs reuse ~/.agentcore/)",
  );
  const cache = join(home, ".agentcore", "cc");
  mkdirSync(cache, { recursive: true });
  const work = mkdtempSync(join(cache, ".download-"));
  try {
    const download = join(work, "claude");
    try {
      await runner(["curl", "-fsSL", "--retry", "3", "-o", download, url], { cwd: work, env });
      if (!isFile(download)) throw new Error("curl downloaded no file");
    } catch (error) {
      throw new InvalidEnvironmentError(
        `downloading cc ${release.version} from ${url} failed. Check your network, then retry.` +
          `\n\n${error instanceof Error ? error.message : String(error)}`,
      );
    }
    const size = statSync(download).size;
    const digest = createHash("sha256").update(readFileSync(download)).digest("hex");
    if (digest !== pin.sha256 || size !== pin.size) {
      throw new InvalidEnvironmentError(
        `${url} has SHA-256 ${digest} and ${size} bytes, not the pinned ${pin.sha256} and ` +
          `${pin.size} bytes. Nothing was installed.`,
      );
    }
    const payload = join(work, "payload");
    mkdirSync(join(payload, "bin"), { recursive: true });
    const binary = join(payload, CC_ENTRYPOINT);
    copyFileSync(download, binary);
    chmodSync(binary, 0o755);
    writeFileSync(
      join(payload, MARKER),
      `${JSON.stringify({ version: release.version, platform, sha256: pin.sha256 }, null, 2)}\n`,
    );
    publishInstall(payload, root, () => installed(root, pin.sha256));
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  return root;
}
