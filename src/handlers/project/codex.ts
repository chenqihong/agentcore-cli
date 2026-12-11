import type { RuntimeTemplateProfile } from "./templateProfile";
import { TEMPLATE_TAG_KEY } from "../../projectSchemas/tags";

/**
 * The codex template: the whole Codex agent loop runs in the Runtime's container. The Runtime
 * deploys a pre-built image (containerUri) and a pre-created execution role, so `agentcore deploy`
 * builds nothing and creates no role.
 */
export const CODEX_TEMPLATE_NAME = "agent-codex-container";
export const CODEX_TEMPLATE_TAG_VALUE = "Codex";

/** The ECR repository and tag of the pre-built Codex image in the caller's account. */
export const CODEX_DEFAULT_REPOSITORY = "agentcore-codex-runtime";
export const CODEX_DEFAULT_IMAGE_TAG = "v1";
/**
 * The pre-created execution role in the caller's account. Codex runs every command with full
 * access in the container, and any code there can read the role's credentials, so the role must
 * allow only Bedrock Mantle inference, this Runtime's logs, and pulling this image.
 */
export const CODEX_DEFAULT_EXECUTION_ROLE_NAME = "agentcore-codex-runtime-exec";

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

export type CodexSettings = {
  containerUri?: string;
  executionRoleArn?: string;
  region?: string;
};

/** Fills the settings the user left out with the defaults in `account` and `region`. */
export function resolveCodexSettings(
  settings: CodexSettings | undefined,
  account: string,
  region: string,
): Required<CodexSettings> {
  return {
    containerUri:
      settings?.containerUri ??
      `${account}.dkr.ecr.${region}.amazonaws.com/${CODEX_DEFAULT_REPOSITORY}:${CODEX_DEFAULT_IMAGE_TAG}`,
    executionRoleArn:
      settings?.executionRoleArn ??
      `arn:aws:iam::${account}:role/${CODEX_DEFAULT_EXECUTION_ROLE_NAME}`,
    region: settings?.region ?? region,
  };
}

export const CODEX_TEMPLATE_PROFILE = {
  usesModel: false,
  dependencySetup: "deferred",
  runtime: {
    entrypoint: "server.py",
    tags: { [TEMPLATE_TAG_KEY]: CODEX_TEMPLATE_TAG_VALUE },
  },
} as const satisfies RuntimeTemplateProfile;
