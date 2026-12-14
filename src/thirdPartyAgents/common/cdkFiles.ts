import { ProjectStateError } from "../../errors/errors";
import { AGENT_KINDS } from "../agents";
import type { AssetSource } from "../../core/project/source";
import { FsTreeNode } from "../../core/project/templates/fsTree";
import type { ScaffoldRuntimeInput } from "../../handlers/project/types";
import { isTemplateFile, SHARED_CDK_ASSET_DIR } from "./agent";
import { agentForFramework } from "../agents";

/**
 * The three lines templates/thirdparty-shared/cdk/cdk-stack.ts adds to the default src/assets/cdk/lib/cdk-stack.ts.
 * cdkFiles.test.ts checks that the copy is the default plus exactly these lines, so a change to the
 * default fails the test until the copy follows it.
 */
export const THIRD_PARTY_CDK_STACK_ADDED_LINES = {
  /** After the last import. */
  import: "import { finishThirdPartyAgents, prepareThirdPartyAgents } from './agent-resources';",
  /** Right before `this.application = new AgentCoreApplication(`: edits the spec it reads. */
  before: "    const agents = prepareThirdPartyAgents(this, props.application);",
  /** Right after it: needs the runtime's physical name, which the application decides. */
  after: "    finishThirdPartyAgents(agents, this.application);",
} as const;

/** The line of the default cdk-stack.ts the two calls go around. */
export const APPLICATION_LINE_START = "    this.application = new AgentCoreApplication(";

/**
 * Called from `createProjectTree` (src/core/project/templates/project.ts) before it returns: for a
 * third-party agent's project, puts every file of templates/thirdparty-shared/cdk/ into agentcore/cdk/lib/,
 * replacing the default cdk-stack.ts. Leaves every other project as it is.
 */
export async function addThirdPartyCdkFiles(
  tree: FsTreeNode,
  assetSource: AssetSource,
  runtime: Pick<ScaffoldRuntimeInput, "framework"> | undefined,
): Promise<void> {
  if (!agentForFramework(runtime?.framework)) return;
  const lib = tree.children
    .find((node) => node.name === "agentcore")
    ?.children.find((node) => node.name === "cdk")
    ?.children.find((node) => node.name === "lib");
  if (!lib)
    throw new ProjectStateError(
      `the project tree has no agentcore/cdk/lib to add the ${AGENT_KINDS} CDK files to`,
    );
  const files = await FsTreeNode.fromAssetSource(
    { assetSource },
    { assetDir: SHARED_CDK_ASSET_DIR },
    { filter: isTemplateFile },
  );
  lib.replaceChildren(files.children);
}
