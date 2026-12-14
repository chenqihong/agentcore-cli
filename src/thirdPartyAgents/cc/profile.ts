import type { ThirdPartyAgent } from "../common/agent";
import { ccNextSteps } from "./createNote";
import { CC_ENTRYPOINT, CC_RELEASE, resolveCcBinary, type CcRelease } from "./release";
import {
  CC_AGENT_ASSET_DIR,
  CC_DIST,
  CC_DIST_GITIGNORE,
  CC_TEMPLATE_NAME,
  CC_TEMPLATE_TAG_VALUE,
} from "./template";

/** Where each field of a cc agent-config.json takes effect (`agentcore view config`). */
export const CC_CONFIG_FIELD_EFFECTS: Record<string, string> = {
  model:
    "next invoke under agentcore dev; the deployed Runtime and its execution role after agentcore deploy",
  systemPromptFile: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  permissionMode:
    "cloud: the deployed Runtime after agentcore deploy; local: next invoke under agentcore dev",
  tools: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  webSearch: 'must stay "disabled" (checked by the server and by the deployment)',
  session: "the deployed Runtime after agentcore deploy (idle timeout and maximum lifetime)",
  results:
    "sync, includeGit: agentcore dev uses them at the next invoke; the deployed Runtime after agentcore deploy. retainOnDelete: after agentcore deploy.",
};

/** The cc agent (Claude Code), as ../agents.ts registers it. */
export const CC_AGENT: ThirdPartyAgent = {
  name: "cc",
  displayName: "Claude Code",
  templateName: CC_TEMPLATE_NAME,
  framework: "cc",
  tagValue: CC_TEMPLATE_TAG_VALUE,
  agentAssetDir: CC_AGENT_ASSET_DIR,
  configEffects: CC_CONFIG_FIELD_EFFECTS,
  nextSteps: (projectName, runtimeName) =>
    ccNextSteps(CC_TEMPLATE_NAME, projectName, runtimeName) ?? "",
  package: {
    distDir: CC_DIST,
    distGitignore: CC_DIST_GITIGNORE,
    // A getter: read when staging, not at load, because release.ts imports reach back here
    // (release.ts -> boxRelease -> ... -> the hooks -> ../agents.ts -> this file).
    get release() {
      return CC_RELEASE;
    },
    files: () => [{ path: CC_ENTRYPOINT, executable: true }],
    // The Runtime's binary; agentcore dev runs the darwin-arm64 one (main.py).
    resolve: (env, options: { release: CcRelease }) =>
      resolveCcBinary(env, { ...options, platform: "linux-arm64" }),
  },
};
