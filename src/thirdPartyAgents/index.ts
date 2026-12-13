/**
 * What the hooks in the existing CLI code call (see the hook table in codex/README.md). Each works
 * for every agent registered in ./agents.ts.
 */
import { agentForTemplate } from "./agents";

export { addThirdPartyCdkFiles } from "./common/cdkFiles";
export { assertThirdPartyDeployRegion, assertThirdPartyRegion } from "./common/region";
export { thirdPartyRuntimeResolver } from "./common/resolver";
export { stageThirdPartyCodeZip } from "./common/stage";
export { createUndeployHandler } from "./common/undeploy";
export { createThirdPartyViewHandler } from "./common/view";

/**
 * What `agentcore create` prints after `created project ...` for a third-party agent's template,
 * in place of the default next steps (src/handlers/project/create/index.ts). undefined for every
 * other template, which keeps the default.
 */
export function thirdPartyNextSteps(
  template: string,
  projectName: string,
  runtimeName: string,
): string | undefined {
  return agentForTemplate(template)?.nextSteps(projectName, runtimeName);
}
