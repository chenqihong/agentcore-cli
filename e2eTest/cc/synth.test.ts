import { describe, expect, test } from "vitest";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import z from "zod";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult } from "../helpers/run";

/**
 * The cc project CDK, synthesized and never deployed: `agentcore create --template agent-cc` then
 * `agentcore build`, and checks on the CloudFormation template: the same project CDK as the Codex
 * template's (src/assets/templates/thirdparty-shared/cdk/), keyed by the ClaudeCode tag. `build`
 * needs no AWS credentials; it downloads the pinned cc binary once into ~/.agentcore/.
 */

type Resource = {
  Type: string;
  Properties?: Record<string, any>;
  DependsOn?: string[];
};
type Template = { Resources: Record<string, Resource> };

const TIMEOUT = 15 * 60 * 1000;

describe("the agent-cc project CDK", { tags: [TAGS.RUNTIME] }, () => {
  const cli = new CliRunner();

  test(
    "gives the runtime its own role: Mantle for the configured model only, no Bedrock InvokeModel",
    async () => {
      const parent = await mkdtemp(join(tmpdir(), "agentcore-cc-synth-"));
      const name = `${E2E_PREFIX}cc${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      try {
        const created = parseResult(
          z.object({ project: z.object({ path: z.string() }) }),
          await cli.run(
            [
              "create",
              "--name",
              name,
              "--template",
              "agent-cc",
              "--region",
              "us-west-2",
              "--skip-git",
              "--json",
            ],
            parent,
          ),
        );
        const project = created.project.path;
        const result = await cli.run(["build"], project);
        if (result.exitCode !== 0)
          throw new Error(`build failed\n${result.stdout}\n${result.stderr}`);
        const out = join(project, "agentcore", "cdk", "cdk.out");
        const [file] = (await readdir(out)).filter((entry) => entry.endsWith(".template.json"));
        const template: Template = JSON.parse(await readFile(join(out, file!), "utf8"));
        const ofType = (type: string) =>
          Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);

        const roles = ofType("AWS::IAM::Role");
        const policies = ofType("AWS::IAM::Policy");
        expect(roles).toHaveLength(1);
        expect(policies).toHaveLength(1);
        const [[, runtime]] = ofType("AWS::BedrockAgentCore::Runtime") as [[string, Resource]];
        expect(runtime.Properties!.RoleArn).toEqual({ "Fn::GetAtt": [roles[0]![0], "Arn"] });
        expect(runtime.DependsOn).toContain(policies[0]![0]);
        expect(runtime.Properties!.PlatformVersion).toBe("V2");

        const statements = policies[0]![1].Properties!.PolicyDocument.Statement as any[];
        const sid = (id: string) => statements.find((statement) => statement.Sid === id);
        expect(sid("MantleInferenceConfiguredModelOnly").Action).toBe(
          "bedrock-mantle:CreateInference",
        );
        expect(sid("MantleInferenceConfiguredModelOnly").Condition).toEqual({
          StringEquals: { "bedrock-mantle:Model": "anthropic.claude-haiku-4-5" },
        });
        expect(JSON.stringify(statements)).not.toContain("bedrock:InvokeModel");
        expect(JSON.stringify(statements)).not.toContain("bedrock-mantle:CountTokens");
        expect(ofType("AWS::S3::Bucket")).toHaveLength(1);

        // The pinned Linux binary went into the code folder, executable, for the zip.
        const binary = join(project, "app", "agent", ".cc-dist", "bin", "claude");
        const { stat } = await import("node:fs/promises");
        expect((await stat(binary)).mode & 0o777).toBe(0o755);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});
