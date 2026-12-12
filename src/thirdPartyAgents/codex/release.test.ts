import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import {
  CODEX_ENTRYPOINT,
  CODEX_RELEASE,
  codexCachePath,
  codexReleaseAssetUrl,
  resolveCodexLinuxPackage,
} from "./release";
import { fakeCodexRelease, FAKE_FILES, LEFT_OUT } from "./release-test-support";

const cleanups: Array<() => void> = [];
afterEach(() => cleanups.splice(0).forEach((cleanup) => cleanup()));

async function fixture(options?: { omit?: string }) {
  const fake = await fakeCodexRelease(options);
  cleanups.push(fake.cleanup);
  return fake;
}

describe("the pinned Codex release", () => {
  test("is the official Linux ARM64 package of 0.176.0, from its rust-v tag", () => {
    expect(codexReleaseAssetUrl(CODEX_RELEASE)).toBe(
      "https://github.com/openai/codex/releases/download/rust-v0.176.0/codex-package-aarch64-unknown-linux-musl.tar.gz",
    );
    expect(CODEX_RELEASE.linux.sha256).toBe(
      "82936ea0fba969859d5e8f44573317f893891aa11d6ee7334116400d4f9b3807",
    );
  });

  test("keeps Codex, its tool host, rg, bwrap and the package manifest, executables as such", () => {
    // bin/codex-code-mode-host runs every local tool call: without it no tool works (first deploy).
    expect(CODEX_RELEASE.linux.files).toEqual([
      { path: "codex-package.json", executable: false },
      { path: CODEX_ENTRYPOINT, executable: true },
      { path: "bin/codex-code-mode-host", executable: true },
      { path: "codex-path/rg", executable: true },
      { path: "codex-resources/bwrap", executable: true },
    ]);
  });
});

describe("resolveCodexLinuxPackage", () => {
  test("downloads once, checks the SHA-256, and installs only the listed files with their modes", async () => {
    const { release, runner, calls, home } = await fixture();
    const messages: string[] = [];
    const root = await resolveCodexLinuxPackage(
      {},
      { release, runner, home, onDownload: (message) => messages.push(message) },
    );
    expect(root).toBe(codexCachePath(home, release));
    for (const file of FAKE_FILES) {
      expect(statSync(join(root, file.path)).mode & 0o777).toBe(file.executable ? 0o755 : 0o644);
    }
    expect(existsSync(join(root, LEFT_OUT))).toBe(false);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toContain(codexReleaseAssetUrl(release));

    // A second run reuses the cache: no curl, no message.
    const curls = calls.filter((call) => call[0] === "curl").length;
    expect(
      await resolveCodexLinuxPackage(
        {},
        { release, runner, home, onDownload: (m) => messages.push(m) },
      ),
    ).toBe(root);
    expect(calls.filter((call) => call[0] === "curl").length).toBe(curls);
    expect(messages).toHaveLength(1);
  });

  test("refuses an archive whose SHA-256 is not the pinned one, and installs nothing", async () => {
    const { release, runner, home } = await fixture();
    const wrong = { ...release, linux: { ...release.linux, sha256: "0".repeat(64) } };
    await expect(resolveCodexLinuxPackage({}, { release: wrong, runner, home })).rejects.toThrow(
      "Nothing was installed",
    );
    expect(existsSync(codexCachePath(home, wrong))).toBe(false);
    expect(readdirSync(join(home, ".agentcore", "codex"))).toEqual([]);
  });

  test("refuses an archive without one of the listed files", async () => {
    const { release, runner, home } = await fixture({ omit: "bin/codex-code-mode-host" });
    await expect(resolveCodexLinuxPackage({}, { release, runner, home })).rejects.toThrow(
      "does not hold every file",
    );
    expect(existsSync(codexCachePath(home, release))).toBe(false);
  });

  test("says what failed when the download fails", async () => {
    const { release, home } = await fixture();
    const failing = async () => {
      throw new Error("curl: (6) Could not resolve host");
    };
    await expect(resolveCodexLinuxPackage({}, { release, runner: failing, home })).rejects.toThrow(
      "Check your network, then retry",
    );
  });
});
