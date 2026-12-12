import { RegionUnsupportedFeatureError } from "../../errors";
import { CODEX_TEMPLATE_NAME } from "./template";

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
