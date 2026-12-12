import { createHash } from "node:crypto";
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runProcess, type ProcessRunner } from "../../io/exec";
import type { CodexRelease } from "./release";

/** The files of the fake package, in the layout of the real one, plus one the release leaves out. */
export const FAKE_FILES: CodexRelease["linux"]["files"] = [
  { path: "codex-package.json", executable: false },
  { path: "bin/codex", executable: true },
  { path: "bin/codex-code-mode-host", executable: true },
  { path: "codex-path/rg", executable: true },
];
export const LEFT_OUT = "codex-resources/voice/bin/codex-voice-host";

/**
 * A fake Codex package for tests: a real .tar.gz in the package layout, and a runner that serves it
 * for curl and runs tar for real. Nothing goes to the network.
 */
export async function fakeCodexRelease(options: { omit?: string } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "codex-release-"));
  const content = join(dir, "content");
  for (const path of [...FAKE_FILES.map((file) => file.path), LEFT_OUT]) {
    if (path === options.omit) continue;
    mkdirSync(dirname(join(content, path)), { recursive: true });
    // Written without the executable bit: the install sets the modes.
    writeFileSync(join(content, path), `#!/bin/sh\necho ${path}\n`, { mode: 0o600 });
  }
  const archive = join(dir, "codex.tar.gz");
  // Members named like the real archive's: "bin/codex", not "./bin/codex".
  const tops = [...new Set(readdirSync(content))];
  await runProcess(["tar", "-czf", archive, "-C", content, ...tops], { cwd: dir });
  const sha256 = createHash("sha256").update(readFileSync(archive)).digest("hex");
  const release: CodexRelease = {
    repo: "openai/codex",
    tag: "rust-v0.0.1-test",
    version: "0.0.1-test",
    linux: {
      target: "aarch64-unknown-linux-musl",
      asset: "codex-package-aarch64-unknown-linux-musl.tar.gz",
      sha256,
      files: FAKE_FILES,
    },
  };
  const calls: string[][] = [];
  const runner: ProcessRunner = async (command, runOptions) => {
    calls.push(command);
    if (command[0] === "curl") {
      copyFileSync(archive, command[command.indexOf("-o") + 1]!);
      return;
    }
    await runProcess(command, runOptions);
  };
  const home = mkdtempSync(join(tmpdir(), "codex-home-"));
  return {
    release,
    runner,
    calls,
    home,
    cleanup: () => {
      rmSync(dir, { recursive: true, force: true });
      rmSync(home, { recursive: true, force: true });
    },
  };
}
