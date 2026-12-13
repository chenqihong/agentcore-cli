import { TEMPLATE_TAG_KEY } from "../../projectSchemas/tags";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import type { RuntimeTemplateProfile } from "../../handlers/project/templateProfile";
import {
  CONFIG_FILE,
  CREATED_AT_TAG_KEY,
  createdAtTag,
  SHARED_CDK_ASSET_DIR,
} from "../common/agent";

/**
 * The `agent-codex` template: the whole Codex agent loop runs in an AgentCore Runtime microVM,
 * deployed as a CodeZip. See README.md in this folder for how the pieces fit together.
 */
export const CODEX_TEMPLATE_NAME = "agent-codex";

/** The `agentcore:template` tag value that marks a Codex runtime. Everything else keys off it. */
export const CODEX_TEMPLATE_TAG_VALUE = "Codex";

/** Where the Codex files copied into a new project live, under src/assets/ (sync.py and the
 * project CDK are shared by every agent: ../common/agent.ts). */
export const CODEX_AGENT_ASSET_DIR = "templates/codex/agent";
export const CODEX_CDK_ASSET_DIR = SHARED_CDK_ASSET_DIR;

export { CREATED_AT_TAG_KEY, createdAtTag };

/** The per-project config file (the "配置单"), in the runtime's code folder. */
export const CODEX_CONFIG_FILE = CONFIG_FILE;

/** The folder in the code folder that holds the staged Codex package (rewritten on every build). */
export const CODEX_DIST = ".codex-dist";
export const CODEX_DIST_GITIGNORE =
  "# Written by agentcore build and deploy, which rewrite this folder.\n*\n";

/**
 * Profile: no CLI model choice (the model is in agent-config.json), main.py as entrypoint, and the
 * tag. Session lifetimes are not here on purpose: agent-config.json is their only source, and the
 * project CDK reads them from it at synth.
 */
export const CODEX_TEMPLATE_PROFILE = {
  usesModel: false,
  runtime: {
    entrypoint: "main.py",
    tags: { [TEMPLATE_TAG_KEY]: CODEX_TEMPLATE_TAG_VALUE },
  },
} as const satisfies RuntimeTemplateProfile;

/** The entry in `RUNTIME_TEMPLATE_SHORTCUTS` (src/handlers/project/shortcuts.ts). */
export const CODEX_SHORTCUT = {
  runtimeName: "agent_codex",
  description: "Codex agent loop in the Runtime microVM (CodeZip), Bedrock Mantle for inference",
  build: "CodeZip",
  language: "Python",
  framework: "codex",
  protocol: "HTTP",
  includesMemory: false,
  box: false,
  supportsModelProviderOverride: false,
  runtimeVersion: "PYTHON_3_14",
  profile: CODEX_TEMPLATE_PROFILE,
} as const;

/** Whether a runtime in agentcore.json is a Codex runtime. */
export function isCodexRuntime(runtime: Pick<ProjectRuntime, "tags">): boolean {
  return runtime.tags?.[TEMPLATE_TAG_KEY] === CODEX_TEMPLATE_TAG_VALUE;
}
