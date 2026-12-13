import { RegionUnsupportedFeatureError } from "../../errors";
import type { ProjectSpec } from "../../projectSchemas/project";
import { CODEX_TEMPLATE_NAME, isCodexRuntime } from "./template";

/**
 * Regions with Amazon Bedrock Mantle, which Codex's built-in `amazon-bedrock` provider calls
 * (openai/codex `codex-rs/model-provider/src/amazon_bedrock/mantle.rs`).
 */
export const CODEX_SUPPORTED_REGIONS = [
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

export function isCodexRegionSupported(region: string): boolean {
  return (CODEX_SUPPORTED_REGIONS as readonly string[]).includes(region);
}

export const CODEX_REGION_MESSAGE =
  `the ${CODEX_TEMPLATE_NAME} template calls Amazon Bedrock Mantle, which is available in: ` +
  `${CODEX_SUPPORTED_REGIONS.join(", ")}`;

/**
 * Called first in `validateCreateRegionSupport` (src/handlers/project/create/region.ts): it must run
 * before that function returns early for every non-China Region.
 */
export function assertCodexRegion(
  input: { scaffoldRuntimeInput?: { framework: string } },
  region: string,
): void {
  if (input.scaffoldRuntimeInput?.framework === "codex" && !isCodexRegionSupported(region)) {
    throw new RegionUnsupportedFeatureError(CODEX_REGION_MESSAGE);
  }
}

/**
 * The same check at deploy, which deploys to the Region of the target, not the one create checked.
 * Called in ProjectManager.deploy (src/core/project/manager.tsx) beside
 * assertRuntimeV2RegionSupported: before the default target is created (`provisioning`: `region`
 * is where it would be, from --region, AWS_REGION, ...), and once the target is known. A project
 * with no Codex runtime passes, so undeploy, which deploys an emptied project, is never refused.
 */
export function assertCodexDeployRegion(
  spec: Pick<ProjectSpec, "name" | "runtimes">,
  target: { name: string; region: string },
  { provisioning = false }: { provisioning?: boolean } = {},
): void {
  if (isCodexRegionSupported(target.region)) return;
  const codex = spec.runtimes.filter(isCodexRuntime).map((runtime) => `'${runtime.name}'`);
  if (codex.length === 0) return;
  const wayOut = provisioning
    ? "Deploy with --region (or AWS_REGION) set to one of them."
    : `Change the region of target '${target.name}' in agentcore/aws-targets.json, or deploy ` +
      "with --target to a target in one of them.";
  throw new RegionUnsupportedFeatureError(
    `Cannot deploy Codex runtime ${codex.join(", ")} of project '${spec.name}' to target ` +
      `'${target.name}' in ${target.region}: ${CODEX_REGION_MESSAGE}. ${wayOut}`,
  );
}
