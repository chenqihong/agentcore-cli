import type { ProjectRuntime } from "../projectSchemas/runtime";
import { TEMPLATE_TAG_KEY } from "../projectSchemas/tags";
import type { ThirdPartyAgent } from "./common/agent";
import { CODEX_AGENT } from "./codex/profile";

/** Every third-party agent template the CLI knows. Adding one adds its profile here. */
export const THIRD_PARTY_AGENTS: readonly ThirdPartyAgent[] = [CODEX_AGENT];

/** The agent whose runtimes use this `framework`, if any. */
export function agentForFramework(framework: string | undefined): ThirdPartyAgent | undefined {
  return THIRD_PARTY_AGENTS.find((agent) => agent.framework === framework);
}

/** The agent of this `--template` name, if any. */
export function agentForTemplate(template: string): ThirdPartyAgent | undefined {
  return THIRD_PARTY_AGENTS.find((agent) => agent.templateName === template);
}

/** The agent a runtime in agentcore.json belongs to, by its `agentcore:template` tag. */
export function agentOfRuntime(runtime: Pick<ProjectRuntime, "tags">): ThirdPartyAgent | undefined {
  const tag = runtime.tags?.[TEMPLATE_TAG_KEY];
  return THIRD_PARTY_AGENTS.find((agent) => agent.tagValue === tag);
}

/** Whether a runtime in agentcore.json is a third-party agent runtime. */
export function isThirdPartyRuntime(runtime: Pick<ProjectRuntime, "tags">): boolean {
  return agentOfRuntime(runtime) !== undefined;
}
