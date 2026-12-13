import { RegionUnsupportedFeatureError } from "../../errors";
import type { ProjectSpec } from "../../projectSchemas/project";
import type { ThirdPartyAgent } from "./agent";
import { agentForFramework, agentOfRuntime, THIRD_PARTY_AGENTS } from "../agents";

/**
 * Regions with Amazon Bedrock Mantle, which Codex's built-in `amazon-bedrock` provider calls
 * (openai/codex `codex-rs/model-provider/src/amazon_bedrock/mantle.rs`).
 */
export const MANTLE_REGIONS = [
  "us-east-2",
  "us-east-1",
  "us-west-2",
  "ap-southeast-3",
  "ap-south-1",
  "ap-northeast-1",
  "eu-central-1",
  "eu-west-1",
  "eu-west-2",
  "eu-south-1",
  "eu-north-1",
  "sa-east-1",
] as const;

export function isMantleRegion(region: string): boolean {
  return (MANTLE_REGIONS as readonly string[]).includes(region);
}

/** Why an agent's template cannot be used in a Region without Mantle. */
export function regionMessage(agent: Pick<ThirdPartyAgent, "templateName">): string {
  return (
    `the ${agent.templateName} template calls Amazon Bedrock Mantle, which is available in: ` +
    `${MANTLE_REGIONS.join(", ")}`
  );
}

/**
 * Called first in `validateCreateRegionSupport` (src/handlers/project/create/region.ts): it must run
 * before that function returns early for every non-China Region.
 */
export function assertThirdPartyRegion(
  input: { scaffoldRuntimeInput?: { framework: string } },
  region: string,
): void {
  const agent = agentForFramework(input.scaffoldRuntimeInput?.framework);
  if (agent && !isMantleRegion(region)) {
    throw new RegionUnsupportedFeatureError(regionMessage(agent));
  }
}

/**
 * The same check at deploy, which deploys to the Region of the target, not the one create checked.
 * Called in ProjectManager.deploy (src/core/project/manager.tsx) beside
 * assertRuntimeV2RegionSupported: before the default target is created (`provisioning`: `region`
 * is where it would be, from --region, AWS_REGION, ...), and once the target is known. A project
 * with no third-party runtime passes, so undeploy, which deploys an emptied project, is never
 * refused.
 */
export function assertThirdPartyDeployRegion(
  spec: Pick<ProjectSpec, "name" | "runtimes">,
  target: { name: string; region: string },
  { provisioning = false }: { provisioning?: boolean } = {},
): void {
  if (isMantleRegion(target.region)) return;
  for (const agent of THIRD_PARTY_AGENTS) {
    const names = spec.runtimes
      .filter((runtime) => agentOfRuntime(runtime) === agent)
      .map((runtime) => `'${runtime.name}'`);
    if (names.length === 0) continue;
    const wayOut = provisioning
      ? "Deploy with --region (or AWS_REGION) set to one of them."
      : `Change the region of target '${target.name}' in agentcore/aws-targets.json, or deploy ` +
        "with --target to a target in one of them.";
    throw new RegionUnsupportedFeatureError(
      `Cannot deploy ${agent.displayName} runtime ${names.join(", ")} of project '${spec.name}' to target ` +
        `'${target.name}' in ${target.region}: ${regionMessage(agent)}. ${wayOut}`,
    );
  }
}
