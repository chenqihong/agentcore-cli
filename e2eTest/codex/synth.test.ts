import { describe, expect, test } from "vitest";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import z from "zod";
import { E2E_PREFIX, TAGS } from "../constants";
import { CliRunner, parseResult } from "../helpers/run";

/**
 * The codex project CDK, synthesized and never deployed: `agentcore create --template agent-codex`
 * then `agentcore build`, and checks on the CloudFormation template. It covers what
 * src/assets/templates/thirdparty-shared/cdk/agent-resources.ts relies on inside @aws/agentcore-cdk: that a
 * runtime given an executionRoleArn gets no role or policy of the library's, that the spec edits
 * (role, S3 mount, lifetimes) reach the template, and that runtime.runtimeName is the name the log
 * group starts with. Run it after every change to the codex CDK files or to the @aws/agentcore-cdk
 * pin (src/assets/cdk/package.json):
 *
 *   bun run build && AGENTCORE_CLI_PATH="node $PWD/dist/index.js" bun run test:e2e -- e2eTest/codex
 *
 * It needs AWS credentials (build resolves the account) and downloads Codex once into ~/.agentcore/.
 */

type Resource = {
  Type: string;
  Properties?: Record<string, any>;
  DeletionPolicy?: string;
  DependsOn?: string[];
};
type Template = { Resources: Record<string, Resource>; Outputs?: Record<string, unknown> };

const TIMEOUT = 15 * 60 * 1000;

describe("the agent-codex project CDK", { tags: [TAGS.RUNTIME] }, () => {
  const cli = new CliRunner();

  async function build(project: string): Promise<Template> {
    const result = await cli.run(["build"], project);
    if (result.exitCode !== 0) throw new Error(`build failed\n${result.stdout}\n${result.stderr}`);
    const out = join(project, "agentcore", "cdk", "cdk.out");
    const [file] = (await readdir(out)).filter((name) => name.endsWith(".template.json"));
    return JSON.parse(await readFile(join(out, file!), "utf8"));
  }

  const ofType = (template: Template, type: string) =>
    Object.entries(template.Resources).filter(([, resource]) => resource.Type === type);

  async function editConfig(project: string, edit: (config: any) => void) {
    const path = join(project, "app", "agent", "agent-config.json");
    const config = JSON.parse(await readFile(path, "utf8"));
    edit(config);
    await writeFile(path, JSON.stringify(config, null, 2));
  }

  test(
    "creates the role, the bucket and the mount for the runtime, and nothing once it is removed",
    async () => {
      const parent = await mkdtemp(join(tmpdir(), "agentcore-codex-synth-"));
      const name = `${E2E_PREFIX}cx${randomUUID().replaceAll("-", "").slice(0, 12)}`;
      try {
        const created = parseResult(
          z.object({ project: z.object({ path: z.string() }) }),
          await cli.run(
            [
              "create",
              "--name",
              name,
              "--template",
              "agent-codex",
              "--region",
              "us-west-2",
              "--skip-git",
              "--json",
            ],
            parent,
          ),
        );
        const project = created.project.path;
        let template = await build(project);

        // One role and one policy, both ours: the library added no role of its own.
        const roles = ofType(template, "AWS::IAM::Role");
        const policies = ofType(template, "AWS::IAM::Policy");
        expect(roles).toHaveLength(1);
        expect(policies).toHaveLength(1);
        const [roleId] = roles[0]!;
        const [policyId, policy] = policies[0]!;

        const [[, runtime]] = ofType(template, "AWS::BedrockAgentCore::Runtime") as [
          [string, Resource],
        ];
        const props = runtime.Properties!;
        expect(props.RoleArn).toEqual({ "Fn::GetAtt": [roleId, "Arn"] });
        expect(runtime.DependsOn).toContain(policyId);
        expect(props.PlatformVersion).toBe("V2");
        expect(props.LifecycleConfiguration).toEqual({
          IdleRuntimeSessionTimeout: 900,
          MaxLifetime: 28800,
        });
        expect(props.AgentRuntimeArtifact.CodeConfiguration.EntryPoint).toEqual(["main.py"]);

        // The bucket: Block Public Access, default encryption, TLS only, kept with the stack.
        const [[bucketId, bucket]] = ofType(template, "AWS::S3::Bucket") as [[string, Resource]];
        expect(bucket.Properties!.PublicAccessBlockConfiguration).toEqual({
          BlockPublicAcls: true,
          BlockPublicPolicy: true,
          IgnorePublicAcls: true,
          RestrictPublicBuckets: true,
        });
        expect(
          bucket.Properties!.BucketEncryption.ServerSideEncryptionConfiguration[0]
            .ServerSideEncryptionByDefault.SSEAlgorithm,
        ).toBe("AES256");
        expect(bucket.DeletionPolicy).toBe("Retain");
        const bucketPolicy = JSON.stringify(ofType(template, "AWS::S3::BucketPolicy")[0]![1]);
        expect(bucketPolicy).toContain("aws:SecureTransport");
        expect(props.FilesystemConfigurations).toEqual([
          {
            S3BucketMount: {
              Bucket: { Ref: bucketId },
              MountPath: "/mnt/results",
              Prefix: "sessions/{runtimeSessionId}/",
            },
          },
        ]);

        // The role: the configured model only, this runtime's logs only, its own session's prefix only.
        const statements = policy.Properties!.PolicyDocument.Statement as any[];
        const sid = (id: string) => statements.find((statement) => statement.Sid === id);
        expect(sid("MantleInferenceConfiguredModelOnly").Condition).toEqual({
          StringEquals: { "bedrock-mantle:Model": "openai.gpt-5.6-luna" },
        });
        const runtimeName = props.AgentRuntimeName as string;
        expect(JSON.stringify(sid("OwnLogGroup").Resource)).toContain(
          `:log-group:/aws/bedrock-agentcore/runtimes/${runtimeName}-*`,
        );
        expect(JSON.stringify(sid("ReadWriteOwnSessionResults").Resource)).toContain(
          "/sessions/${aws:AgentCoreRuntimeSourceSid}/*",
        );
        expect(statements.flatMap((statement) => [statement.Action].flat())).not.toContain(
          "s3:GetObject*",
        );
        expect(JSON.stringify(statements)).not.toContain("bedrock:InvokeModel");
        expect(Object.keys(template.Outputs ?? {})).toEqual(
          expect.arrayContaining([
            "agentResultsBucketName",
            "agentExecutionRoleName",
            "agentLogGroupPrefix",
          ]),
        );

        // agent-config.json drives the deployment: model, lifetimes, retention, sync.
        await editConfig(project, (config) => {
          config.model = "openai.gpt-5.6-terra";
          config.session.idleTimeoutSeconds = 600;
          config.results.retainOnDelete = false;
        });
        template = await build(project);
        const statement = (
          ofType(template, "AWS::IAM::Policy")[0]![1].Properties!.PolicyDocument.Statement as any[]
        )[0];
        expect(statement.Condition.StringEquals["bedrock-mantle:Model"]).toBe(
          "openai.gpt-5.6-terra",
        );
        expect(
          ofType(template, "AWS::BedrockAgentCore::Runtime")[0]![1].Properties!
            .LifecycleConfiguration.IdleRuntimeSessionTimeout,
        ).toBe(600);
        expect(ofType(template, "AWS::S3::Bucket")[0]![1].DeletionPolicy).toBe("Delete");

        await editConfig(project, (config) => {
          config.results.sync = false;
        });
        template = await build(project);
        expect(ofType(template, "AWS::S3::Bucket")).toHaveLength(0);
        expect(
          ofType(template, "AWS::BedrockAgentCore::Runtime")[0]![1].Properties!
            .FilesystemConfigurations,
        ).toBeUndefined();

        // No runtime, no resources: deploy would delete the stack and the role with it.
        expect((await cli.run(["remove", "all", "--yes"], project)).exitCode).toBe(0);
        template = await build(project);
        expect(
          Object.values(template.Resources).filter(
            (resource) => resource.Type !== "AWS::CDK::Metadata",
          ),
        ).toEqual([]);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    },
    TIMEOUT,
  );
});
