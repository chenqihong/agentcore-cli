import { InputValidationError } from "../../errors";
import type { RuntimeResourceConfig } from "../../handlers/project/add/runtime/types";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { FsTreeNode } from "../../core/project/templates/fsTree";
import type { AssetSource } from "../../core/project/source";
import type { Template } from "../../core/project/templates/types";
import {
  CREATED_AT_TAG_KEY,
  createdAtTag,
  isTemplateFile,
  SHARED_AGENT_ASSET_DIR,
  type ThirdPartyAgent,
} from "./agent";
import { agentForFramework } from "../agents";

/** `buildRuntimeSpec` from src/core/project/templates/runtime.ts, passed in by the hook there. */
export type BuildRuntimeSpec = (input: RuntimeResourceConfig) => ProjectRuntime;

/**
 * The resolver of a third-party agent's runtime. Copies the agent's files
 * (templates/<agent>/agent/) and the files every agent shares (templates/thirdparty-shared/agent/, sync.py)
 * into app/<runtime>/ as is (no placeholder rendering: the Python files contain braces) and writes
 * the runtime spec:
 * - CodeZip on platform V2: the S3 bucket mount for the results needs V2.
 * - OTEL off: the server is not instrumented and the zip does not carry the OTEL distro.
 * The execution role and the S3 mount are not in agentcore.json: the project CDK
 * (templates/thirdparty-shared/cdk/) adds them at synth, so that removing the runtime removes them too.
 */
export function agentRuntimeResolver(
  agent: ThirdPartyAgent,
  config: { assetSource: AssetSource },
  buildRuntimeSpec: BuildRuntimeSpec,
  options: { now?: () => Date } = {},
) {
  return async (input: RuntimeResourceConfig): Promise<Template> => {
    if (input.executionRoleArn) {
      throw new InputValidationError(
        `the ${agent.templateName} template creates its own least-privilege execution role; ` +
          "an executionRoleArn cannot be set",
      );
    }
    if (input.platformVersion === "V1") {
      throw new InputValidationError(
        `the ${agent.templateName} template needs platformVersion V2 for its S3 results mount`,
      );
    }
    const tree = await FsTreeNode.fromAssetSource(
      { assetSource: config.assetSource },
      { assetDir: agent.agentAssetDir },
      { rootDirName: input.name, filter: isTemplateFile },
    );
    const shared = await FsTreeNode.fromAssetSource(
      { assetSource: config.assetSource },
      { assetDir: SHARED_AGENT_ASSET_DIR },
      { filter: isTemplateFile },
    );
    tree.replaceChildren(shared.children);
    const spec = buildRuntimeSpec(input);
    const runtime: ProjectRuntime = {
      ...spec,
      // When it was added: set once here, never changed, so the view can list runtimes in order.
      tags: { ...spec.tags, [CREATED_AT_TAG_KEY]: createdAtTag(options.now?.()) },
      protocol: "HTTP",
      platformVersion: "V2",
      instrumentation: { enableOtel: false },
    };
    return { tree, spec: { runtimes: [runtime] } };
  };
}

/**
 * Called from `getRuntimeTemplateResolver` (src/core/project/templates/runtime.ts): the resolver for
 * a third-party agent's framework, or undefined for every other framework.
 */
export function thirdPartyRuntimeResolver(
  framework: string | undefined,
  config: { assetSource: AssetSource },
  buildRuntimeSpec: BuildRuntimeSpec,
) {
  const agent = agentForFramework(framework);
  return agent && { resolve: agentRuntimeResolver(agent, config, buildRuntimeSpec) };
}
