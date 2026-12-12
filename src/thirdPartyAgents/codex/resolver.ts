import { InputValidationError } from "../../errors";
import type { RuntimeResourceConfig } from "../../handlers/project/add/runtime/types";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { FsTreeNode } from "../../core/project/templates/fsTree";
import type { AssetSource } from "../../core/project/source";
import type { Template } from "../../core/project/templates/types";
import { CODEX_AGENT_ASSET_DIR, CREATED_AT_TAG_KEY, createdAtTag } from "./template";

/** `buildRuntimeSpec` from src/core/project/templates/runtime.ts, passed in by the hook there. */
export type BuildRuntimeSpec = (input: RuntimeResourceConfig) => ProjectRuntime;

/**
 * Called from `getRuntimeTemplateResolver` (src/core/project/templates/runtime.ts) for the codex
 * framework. Copies templates/codex/agent/ into app/<runtime>/ as is (no placeholder rendering:
 * the Python files contain braces) and writes the runtime spec:
 * - CodeZip on platform V2: the S3 bucket mount for the results needs V2.
 * - OTEL off: the server is not instrumented and the zip does not carry the OTEL distro.
 * The execution role and the S3 mount are not in agentcore.json: the project CDK
 * (templates/codex/cdk/) adds them at synth, so that removing the runtime removes them too.
 */
export function codexRuntimeResolver(
  config: { assetSource: AssetSource },
  buildRuntimeSpec: BuildRuntimeSpec,
  options: { now?: () => Date } = {},
) {
  return async (input: RuntimeResourceConfig): Promise<Template> => {
    if (input.executionRoleArn) {
      throw new InputValidationError(
        "the agent-codex template creates its own least-privilege execution role; " +
          "an executionRoleArn cannot be set",
      );
    }
    if (input.platformVersion === "V1") {
      throw new InputValidationError(
        "the agent-codex template needs platformVersion V2 for its S3 results mount",
      );
    }
    const tree = await FsTreeNode.fromAssetSource(
      { assetSource: config.assetSource },
      { assetDir: CODEX_AGENT_ASSET_DIR },
      { rootDirName: input.name },
    );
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
