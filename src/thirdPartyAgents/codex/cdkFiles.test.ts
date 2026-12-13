import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createRootHandler } from "../../handlers";
import {
  createSilentLogger,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import { APPLICATION_LINE_START, CODEX_CDK_STACK_ADDED_LINES } from "./cdkFiles";

const ASSETS = join(import.meta.dir, "..", "..", "assets");
const DEFAULT_STACK = join(ASSETS, "cdk", "lib", "cdk-stack.ts");
const CODEX_STACK = join(ASSETS, "templates", "thirdparty-shared", "cdk", "cdk-stack.ts");

/**
 * Checks that `copy` is `original` plus exactly the three added lines, in their places. Returns the
 * problems found, empty when the copy is right.
 */
export function compareStackCopy(original: string, copy: string): string[] {
  const problems: string[] = [];
  const copyLines = copy.split("\n");
  const added = Object.values(CODEX_CDK_STACK_ADDED_LINES) as string[];
  for (const line of added) {
    const count = copyLines.filter((candidate) => candidate === line).length;
    if (count !== 1) problems.push(`the copy has ${count} of the added line: ${line}`);
  }
  const application = copyLines.findIndex((line) => line.startsWith(APPLICATION_LINE_START));
  if (application === -1) {
    problems.push(`the copy has no line starting with: ${APPLICATION_LINE_START.trim()}`);
  } else {
    if (copyLines[application - 1] !== CODEX_CDK_STACK_ADDED_LINES.before)
      problems.push("the prepare call is not right before the AgentCoreApplication line");
    if (copyLines[application + 1] !== CODEX_CDK_STACK_ADDED_LINES.after)
      problems.push("the finish call is not right after the AgentCoreApplication line");
  }
  const lastImport = copyLines.reduce(
    (last, line, index) => (line.startsWith("import ") ? index : last),
    -1,
  );
  if (copyLines[lastImport] !== CODEX_CDK_STACK_ADDED_LINES.import)
    problems.push("the agent-resources import is not the last import");

  const rest = copyLines.filter((line) => !added.includes(line));
  const originalLines = original.split("\n");
  const length = Math.max(rest.length, originalLines.length);
  for (let index = 0; index < length; index++) {
    if (rest[index] !== originalLines[index]) {
      problems.push(
        `without the three added lines, the copy differs from the default at line ${index + 1}:\n` +
          `  default: ${JSON.stringify(originalLines[index])}\n` +
          `  copy:    ${JSON.stringify(rest[index])}\n` +
          "upstream changed src/assets/cdk/lib/cdk-stack.ts: make the same change in " +
          "src/assets/templates/thirdparty-shared/cdk/cdk-stack.ts",
      );
      break;
    }
  }
  return problems;
}

describe("templates/codex/cdk/cdk-stack.ts", () => {
  test("is the default cdk-stack.ts plus exactly the three added lines", () => {
    expect(
      compareStackCopy(readFileSync(DEFAULT_STACK, "utf8"), readFileSync(CODEX_STACK, "utf8")),
    ).toEqual([]);
  });

  // The comparison itself: each kind of drift it must catch.
  const original = readFileSync(DEFAULT_STACK, "utf8");
  const copy = readFileSync(CODEX_STACK, "utf8");
  test.each([
    [
      "a change upstream in the default",
      original.replace("Add your own resources", "Add resources"),
      copy,
    ],
    ["a missing finish call", original, copy.replace(`${CODEX_CDK_STACK_ADDED_LINES.after}\n`, "")],
    [
      "the prepare call moved after the application",
      original,
      copy
        .replace(`${CODEX_CDK_STACK_ADDED_LINES.before}\n`, "")
        .replace(
          `${CODEX_CDK_STACK_ADDED_LINES.after}\n`,
          `${CODEX_CDK_STACK_ADDED_LINES.after}\n${CODEX_CDK_STACK_ADDED_LINES.before}\n`,
        ),
    ],
    ["an extra line in the copy", original, copy.replace("export class", "// extra\nexport class")],
  ])("catches %s", (_name, changedOriginal, changedCopy) => {
    expect(compareStackCopy(changedOriginal, changedCopy)).not.toEqual([]);
  });
});

describe("a created codex project's CDK", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

  async function create(template: string) {
    const { path: directory, cleanup } = await inTempDirectory();
    cleanups.push(cleanup);
    const io = testIO();
    await createRootHandler(new TestCoreClient(), {
      io: io.io,
      globalConfigAccessor: new TestGlobalConfigAccessor(),
      logger: createSilentLogger(),
    }).route([
      "node",
      "agentcore",
      "create",
      "--name",
      "Proj",
      "--template",
      template,
      "--region",
      "us-west-2",
      "--skip-install",
      "--skip-git",
    ]);
    return join(directory, "Proj", "agentcore", "cdk", "lib");
  }

  test("has the codex cdk-stack.ts, agent-resources.ts and ids.ts", async () => {
    const lib = await create("agent-codex");
    expect(readFileSync(join(lib, "cdk-stack.ts"), "utf8")).toBe(readFileSync(CODEX_STACK, "utf8"));
    expect(readFileSync(join(lib, "agent-resources.ts"), "utf8")).toBe(
      readFileSync(
        join(ASSETS, "templates", "thirdparty-shared", "cdk", "agent-resources.ts"),
        "utf8",
      ),
    );
    expect(readFileSync(join(lib, "ids.ts"), "utf8")).toBe(
      readFileSync(join(ASSETS, "templates", "thirdparty-shared", "cdk", "ids.ts"), "utf8"),
    );
  });

  test("leaves every other project's CDK as it is", async () => {
    const lib = await create("agent-python-minimal");
    expect(readFileSync(join(lib, "cdk-stack.ts"), "utf8")).toBe(
      readFileSync(DEFAULT_STACK, "utf8"),
    );
    expect(existsSync(join(lib, "agent-resources.ts"))).toBe(false);
  });
});
