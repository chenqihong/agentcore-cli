import { afterEach, describe, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { createRootHandler } from "../../handlers";
import {
  createSilentLogger,
  inTempDirectory,
  matchGolden,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";

const FIXTURES = join(import.meta.dir, "__fixtures__");
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) await cleanups.pop()!();
});

/** Every file below `root`, by its path, with the sha256 of its content. */
function treeHashes(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else {
        let content = readFileSync(path, "utf8");
        // The one value that differs on every run: when the runtime was added.
        if (entry.name === "agentcore.json")
          content = content.replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z/g, "<created-at>");
        out[relative(root, path).split("\\").join("/")] = createHash("sha256")
          .update(content)
          .digest("hex");
      }
    }
  };
  walk(root);
  return Object.fromEntries(Object.entries(out).sort(([a], [b]) => (a < b ? -1 : 1)));
}

describe("agent-codex project files", () => {
  // Pins what `agentcore create --template agent-codex` writes, file by file, so a refactor of
  // the third-party agent code cannot change a generated Codex project unnoticed. Recorded from
  // the code before the refactor (RECORD=1); an intended change re-records it.
  test("create writes exactly the recorded files", async () => {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const io = testIO();
    const root = createRootHandler(new TestCoreClient(), {
      io: io.io,
      globalConfigAccessor: new TestGlobalConfigAccessor(),
      logger: createSilentLogger(),
    });
    const previous = process.cwd();
    process.chdir(directory);
    try {
      await root.route([
        "node",
        "agentcore",
        "create",
        "--name",
        "Proj",
        "--template",
        "agent-codex",
        "--region",
        "us-west-2",
        "--skip-install",
        "--skip-git",
      ]);
    } finally {
      process.chdir(previous);
    }
    matchGolden(
      FIXTURES,
      "agent-codex-project.golden.json",
      JSON.stringify(treeHashes(join(directory, "Proj")), null, 2),
    );
  });
});
