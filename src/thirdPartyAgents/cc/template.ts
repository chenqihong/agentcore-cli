import { TEMPLATE_TAG_KEY } from "../../projectSchemas/tags";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { RuntimeTemplateProfile } from "../../handlers/project/templateProfile";

/**
 * The `agent-cc` template: the whole Claude Code (cc) agent loop runs in an AgentCore Runtime
 * microVM, deployed as a CodeZip, with Bedrock Mantle for inference. Everything it shares with the
 * Codex template is in ../common/; see README.md in this folder.
 */
export const CC_TEMPLATE_NAME = "agent-cc";

/** The `agentcore:template` tag value that marks a cc runtime (tags spell the full name). */
export const CC_TEMPLATE_TAG_VALUE = "ClaudeCode";

/** Where the cc files copied into a new project live, under src/assets/. */
export const CC_AGENT_ASSET_DIR = "templates/cc/agent";

/** The folder in the code folder that holds the staged cc binary (rewritten on every build). */
export const CC_DIST = ".cc-dist";
export const CC_DIST_GITIGNORE =
  "# Written by agentcore build and deploy, which rewrite this folder.\n*\n";

/** Profile: the model is in agent-config.json, main.py is the entrypoint, and the tag. */
export const CC_TEMPLATE_PROFILE = {
  usesModel: false,
  runtime: {
    entrypoint: "main.py",
    tags: { [TEMPLATE_TAG_KEY]: CC_TEMPLATE_TAG_VALUE },
  },
} as const satisfies RuntimeTemplateProfile;

/** The entry in `RUNTIME_TEMPLATE_SHORTCUTS` (src/handlers/project/shortcuts.ts). */
export const CC_SHORTCUT = {
  runtimeName: "agent_cc",
  description:
    "Claude Code agent loop in the Runtime microVM (CodeZip), Bedrock Mantle for inference",
  build: "CodeZip",
  language: "Python",
  framework: "cc",
  protocol: "HTTP",
  includesMemory: false,
  box: false,
  supportsModelProviderOverride: false,
  runtimeVersion: "PYTHON_3_14",
  profile: CC_TEMPLATE_PROFILE,
} as const;

/** Whether a runtime in agentcore.json is a cc runtime. */
export function isCcRuntime(runtime: Pick<ProjectRuntime, "tags">): boolean {
  return runtime.tags?.[TEMPLATE_TAG_KEY] === CC_TEMPLATE_TAG_VALUE;
}
