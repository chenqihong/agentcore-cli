import { describe, expect, test } from "bun:test";
// Loaded first, as every other test here does (createRootHandler): the modules then load in the
// CLI's order. Loading the registry first hits an import cycle (see the report on the cycle).
import "../../handlers";
import { FsAssetSource, type AssetSource } from "../../core/project/source";
import { FsTreeNode } from "../../core/project/templates/fsTree";
// Through the registry, as the CLI reaches the profiles.
import { THIRD_PARTY_AGENTS } from "../agents";
import { isTemplateFile, SHARED_CDK_ASSET_DIR } from "./agent";
import { addThirdPartyCdkFiles } from "./cdkFiles";
import { agentRuntimeResolver } from "./resolver";

/**
 * The real assets, plus the Python bytecode that running a template's tests or the build can leave
 * beside them (a __pycache__ folder, a stray .pyc), without writing any into src/assets/.
 */
class AssetsWithBytecode implements AssetSource {
  private readonly real = new FsAssetSource();
  readonly planted: string[] = [];

  async list(assetDir: string): Promise<string[]> {
    const extra = [`${assetDir}/__pycache__/main.cpython-313.pyc`, `${assetDir}/stray.pyc`];
    this.planted.push(...extra);
    return [...(await this.real.list(assetDir)), ...extra].sort();
  }

  read(assetPath: string): Promise<string> {
    return this.planted.includes(assetPath)
      ? Promise.resolve("bytecode")
      : this.real.read(assetPath);
  }
}

/** Every path below `node`, folders included. */
function paths(node: FsTreeNode, prefix = ""): string[] {
  return node.children.flatMap((child) => {
    const path = `${prefix}${child.name}`;
    return [path, ...paths(child, `${path}/`)];
  });
}

describe("create copies no Python bytecode into a project", () => {
  test("isTemplateFile skips __pycache__ folders and .pyc files only", () => {
    expect(isTemplateFile("__pycache__", true)).toBe(false);
    expect(isTemplateFile("main.cpython-313.pyc", false)).toBe(false);
    expect(isTemplateFile("main.py", false)).toBe(true);
    expect(isTemplateFile("agent", true)).toBe(true);
  });

  test.each([["codex"], ["cc"]])(
    "the %s agent folder: its files and sync.py, no bytecode",
    async (name) => {
      const agent = THIRD_PARTY_AGENTS.find((known) => known.name === name)!;
      const source = new AssetsWithBytecode();
      const resolve = agentRuntimeResolver(
        agent,
        { assetSource: source },
        (input) => ({ name: input.name }) as never,
      );
      const { tree } = await resolve({ name: "agent" } as never);
      const copied = paths(tree);
      expect(copied).toContain("main.py");
      expect(copied).toContain("sync.py");
      expect(copied).toContain("agent-config.json");
      // The bytecode was listed in both folders the resolver reads (the agent's and the shared one).
      expect(source.planted.length).toBe(4);
      expect(
        copied.filter((path) => path.includes("__pycache__") || path.endsWith(".pyc")),
      ).toEqual([]);
    },
  );

  test.each([["codex"], ["cc"]])(
    "the project CDK of a %s project: no bytecode",
    async (framework) => {
      const source = new AssetsWithBytecode();
      const lib = FsTreeNode.createDirectory("lib", []);
      const tree = FsTreeNode.createDirectory("Proj", [
        FsTreeNode.createDirectory("agentcore", [FsTreeNode.createDirectory("cdk", [lib])]),
      ]);
      await addThirdPartyCdkFiles(tree, source, { framework } as never);
      const copied = paths(lib);
      expect(copied).toEqual(
        expect.arrayContaining(["agent-resources.ts", "cdk-stack.ts", "ids.ts"]),
      );
      expect(source.planted.some((path) => path.startsWith(SHARED_CDK_ASSET_DIR))).toBe(true);
      expect(
        copied.filter((path) => path.includes("__pycache__") || path.endsWith(".pyc")),
      ).toEqual([]);
    },
  );
});
