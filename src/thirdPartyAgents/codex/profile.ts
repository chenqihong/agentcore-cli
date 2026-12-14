import type { ThirdPartyAgent } from "../common/agent";
import { codexNextSteps } from "./createNote";
import { CODEX_RELEASE, resolveCodexLinuxPackage, type CodexRelease } from "./release";
import {
  CODEX_AGENT_ASSET_DIR,
  CODEX_DIST,
  CODEX_DIST_GITIGNORE,
  CODEX_TEMPLATE_NAME,
  CODEX_TEMPLATE_TAG_VALUE,
} from "./template";

/** Where each field of a Codex agent-config.json takes effect (`agentcore view config`). */
export const CODEX_CONFIG_FIELD_EFFECTS: Record<string, string> = {
  model:
    "next invoke under agentcore dev; the deployed Runtime and its execution role after agentcore deploy",
  reasoningEffort: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  systemPromptFile: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  approval: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  sandbox:
    "cloud: the deployed Runtime after agentcore deploy; local: next invoke under agentcore dev",
  webSearch: 'must stay "disabled" (checked by the server and by the deployment)',
  session: "the deployed Runtime after agentcore deploy (idle timeout and maximum lifetime)",
  results:
    "sync, includeGit: agentcore dev uses them at the next invoke; the deployed Runtime after agentcore deploy. retainOnDelete: after agentcore deploy.",
};

/** The Codex agent, as ../agents.ts registers it. */
export const CODEX_AGENT: ThirdPartyAgent = {
  name: "codex",
  displayName: "Codex",
  templateName: CODEX_TEMPLATE_NAME,
  framework: "codex",
  tagValue: CODEX_TEMPLATE_TAG_VALUE,
  agentAssetDir: CODEX_AGENT_ASSET_DIR,
  configEffects: CODEX_CONFIG_FIELD_EFFECTS,
  nextSteps: (projectName, runtimeName) =>
    codexNextSteps(CODEX_TEMPLATE_NAME, projectName, runtimeName) ?? "",
  package: {
    distDir: CODEX_DIST,
    distGitignore: CODEX_DIST_GITIGNORE,
    // A getter: read when staging, not at load, because release.ts imports reach back here
    // (release.ts -> boxRelease -> ... -> the hooks -> ../agents.ts -> this file).
    get release() {
      return CODEX_RELEASE;
    },
    files: (release: CodexRelease) => release.linux.files,
    resolve: (env, options: { release: CodexRelease }) => resolveCodexLinuxPackage(env, options),
  },
};
