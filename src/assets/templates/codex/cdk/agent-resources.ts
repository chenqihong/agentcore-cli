/**
 * Resources this project owns for each third-party agent runtime (Codex today), created in the
 * project's own stack so that `agentcore remove` + `agentcore deploy` deletes them with the runtime.
 *
 * Copied into agentcore/cdk/lib/ by `agentcore create --template agent-codex`, from
 * src/assets/templates/codex/cdk/ in the AgentCore CLI. cdk-stack.ts calls the two functions:
 * prepareThirdPartyAgents before AgentCoreApplication reads the spec, finishThirdPartyAgents after.
 *
 * For each runtime tagged agentcore:template=Codex, reading <codeLocation>/agent-config.json:
 * - a results bucket (Block Public Access, S3-managed encryption, TLS only), kept or deleted with
 *   the stack as results.retainOnDelete says, mounted at /mnt/results with one prefix per session;
 * - a least-privilege execution role: Bedrock Mantle inference for the configured model only, this
 *   runtime's logs only, and only the invoking session's prefix of the results bucket;
 * - the session idle timeout and maximum lifetime.
 * The role is handed to the runtime as executionRoleArn, so the CDK library imports it and adds none
 * of its default permissions.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { CfnOutput, RemovalPolicy, Stack, aws_iam as iam, aws_s3 as s3 } from 'aws-cdk-lib';
import type { AgentCoreApplication, AgentCoreApplicationProps } from '@aws/agentcore-cdk';

const TEMPLATE_TAG_KEY = 'agentcore:template';
/** agentcore:template tag value -> the `agent` its agent-config.json must name. */
const AGENTS_BY_TAG: Record<string, string> = { Codex: 'codex' };
const CONFIG_FILE = 'agent-config.json';
export const RESULTS_MOUNT_PATH = '/mnt/results';
export const RESULTS_SESSION_PREFIX = 'sessions';
/** IAM policy variable: the invoking session's runtimeSessionId. A plain string, not a JS template. */
const SOURCE_SID = '${aws:AgentCoreRuntimeSourceSid}';

/** The fields of agent-config.json the deployment reads; the server reads the rest. */
export interface AgentDeploymentConfig {
  agent: string;
  model: string;
  session: { idleTimeoutSeconds: number; maxLifetimeSeconds: number };
  results: { sync: boolean; retainOnDelete: boolean };
}

export interface PreparedAgent {
  runtimeName: string;
  config: AgentDeploymentConfig;
  role: iam.Role;
  bucket?: s3.Bucket;
}

/** Session lifetimes the service accepts, in seconds. */
const MIN_SECONDS = 60;
const MAX_SECONDS = 28800;

export function readAgentConfig(path: string, agent: string): AgentDeploymentConfig {
  if (!existsSync(path)) throw new Error(`${path} is missing: the ${agent} runtime needs its config`);
  const raw = JSON.parse(readFileSync(path, 'utf8'));
  const fail = (message: string): never => {
    throw new Error(`${path}: ${message}`);
  };
  if (raw.schemaVersion !== 1) fail('schemaVersion must be 1');
  if (raw.agent !== agent) fail(`agent must be "${agent}"`);
  if (typeof raw.model !== 'string' || raw.model.length === 0) fail('model must be a model ID');
  // Server-side web search would run a tool outside the microVM.
  if (raw.webSearch !== 'disabled') fail('webSearch must be "disabled"');
  const seconds = (value: unknown, name: string): number => {
    if (!Number.isInteger(value) || (value as number) < MIN_SECONDS || (value as number) > MAX_SECONDS) {
      fail(`${name} must be a whole number of seconds from ${MIN_SECONDS} to ${MAX_SECONDS}`);
    }
    return value as number;
  };
  const idle = seconds(raw.session?.idleTimeoutSeconds, 'session.idleTimeoutSeconds');
  const max = seconds(raw.session?.maxLifetimeSeconds, 'session.maxLifetimeSeconds');
  if (idle > max) fail('session.idleTimeoutSeconds cannot exceed session.maxLifetimeSeconds');
  for (const key of ['sync', 'retainOnDelete'] as const) {
    if (typeof raw.results?.[key] !== 'boolean') fail(`results.${key} must be true or false`);
  }
  return {
    agent,
    model: raw.model,
    session: { idleTimeoutSeconds: idle, maxLifetimeSeconds: max },
    results: { sync: raw.results.sync, retainOnDelete: raw.results.retainOnDelete },
  };
}

/** A construct ID part from a runtime name (letters, digits and underscores). */
function idFor(runtimeName: string): string {
  return runtimeName.replace(/[^A-Za-z0-9]/g, '');
}

/**
 * Before AgentCoreApplication: creates each third-party agent runtime's bucket and role, and edits
 * its spec entry (the role, the mount, the lifetimes). With no such runtime it creates nothing, so
 * the stack of a project whose runtimes were all removed is empty and the CLI deletes it.
 */
export function prepareThirdPartyAgents(
  stack: Stack,
  application: AgentCoreApplicationProps,
): PreparedAgent[] {
  const prepared: PreparedAgent[] = [];
  for (const runtime of application.spec.runtimes ?? []) {
    const agent = AGENTS_BY_TAG[runtime.tags?.[TEMPLATE_TAG_KEY] ?? ''];
    if (!agent) continue;
    const config = readAgentConfig(join(application.projectRoot, runtime.codeLocation, CONFIG_FILE), agent);
    const id = idFor(runtime.name);

    const bucket = config.results.sync
      ? new s3.Bucket(stack, `${id}Results`, {
          blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
          encryption: s3.BucketEncryption.S3_MANAGED,
          enforceSSL: true,
          removalPolicy: config.results.retainOnDelete ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
        })
      : undefined;
    const role = new iam.Role(stack, `${id}ExecutionRole`, {
      description: `AgentCore Runtime ${runtime.name} (${agent}): model, own logs, own session results only`,
      assumedBy: new iam.ServicePrincipal('bedrock-agentcore.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': stack.account },
          ArnLike: { 'aws:SourceArn': `arn:${stack.partition}:bedrock-agentcore:${stack.region}:${stack.account}:*` },
        },
      }),
    });

    // The spec is plain data here; AgentCoreApplication validates and reads it next.
    const entry = runtime as {
      executionRoleArn?: string;
      filesystemConfigurations?: unknown[];
      lifecycleConfiguration?: { idleRuntimeSessionTimeout?: number; maxLifetime?: number };
    };
    entry.executionRoleArn = role.roleArn;
    entry.lifecycleConfiguration = {
      idleRuntimeSessionTimeout: config.session.idleTimeoutSeconds,
      maxLifetime: config.session.maxLifetimeSeconds,
    };
    if (bucket) {
      entry.filesystemConfigurations = [
        ...(entry.filesystemConfigurations ?? []),
        {
          s3BucketMount: {
            bucket: bucket.bucketName,
            mountPath: RESULTS_MOUNT_PATH,
            prefix: `${RESULTS_SESSION_PREFIX}/{runtimeSessionId}/`,
          },
        },
      ];
    }
    prepared.push({ runtimeName: runtime.name, config, role, bucket });
  }
  return prepared;
}

/**
 * After AgentCoreApplication: grants each role its permissions, now that the runtime's physical
 * name (which the log group name starts with, and which includes the target) is known, and makes
 * the runtime wait for them. Adds the outputs `agentcore view outputs` reads.
 */
export function finishThirdPartyAgents(prepared: PreparedAgent[], application: AgentCoreApplication): void {
  for (const { runtimeName, config, role, bucket } of prepared) {
    const runtime = application.runtime(runtimeName);
    const stack = Stack.of(runtime);
    const id = idFor(runtimeName);
    const logGroupPrefix = `/aws/bedrock-agentcore/runtimes/${runtime.runtimeName}-`;
    const logGroupArn = `arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:${logGroupPrefix}*`;
    const statements = [
      new iam.PolicyStatement({
        sid: 'MantleInferenceConfiguredModelOnly',
        actions: ['bedrock-mantle:CreateInference'],
        resources: [`arn:${stack.partition}:bedrock-mantle:${stack.region}:${stack.account}:project/default`],
        conditions: { StringEquals: { 'bedrock-mantle:Model': config.model } },
      }),
      new iam.PolicyStatement({
        sid: 'OwnLogGroup',
        actions: ['logs:CreateLogGroup', 'logs:DescribeLogStreams'],
        resources: [logGroupArn],
      }),
      new iam.PolicyStatement({
        sid: 'OwnLogStreams',
        actions: ['logs:CreateLogStream', 'logs:PutLogEvents'],
        resources: [`${logGroupArn}:log-stream:*`],
      }),
      new iam.PolicyStatement({
        sid: 'DescribeLogGroups',
        actions: ['logs:DescribeLogGroups'],
        resources: [`arn:${stack.partition}:logs:${stack.region}:${stack.account}:log-group:*`],
      }),
    ];
    if (bucket) {
      const sessionPrefix = `${RESULTS_SESSION_PREFIX}/${SOURCE_SID}`;
      statements.push(
        new iam.PolicyStatement({
          sid: 'ListOwnSessionResults',
          actions: ['s3:ListBucket'],
          resources: [bucket.bucketArn],
          conditions: { StringLike: { 's3:prefix': [`${sessionPrefix}/*`, sessionPrefix] } },
        }),
        new iam.PolicyStatement({
          sid: 'ReadWriteOwnSessionResults',
          actions: ['s3:GetObject', 's3:PutObject', 's3:DeleteObject', 's3:AbortMultipartUpload'],
          resources: [`${bucket.bucketArn}/${sessionPrefix}/*`],
        }),
      );
      new CfnOutput(stack, `${id}ResultsBucketName`, { value: bucket.bucketName });
      // main.py names the S3 location of the results in each invoke's result.
      runtime.addEnvironmentVariable('AGENT_RESULTS_BUCKET', bucket.bucketName);
    }
    const policy = new iam.Policy(stack, `${id}ExecutionPolicy`, { roles: [role], statements });
    runtime.resource.node.addDependency(policy);
    new CfnOutput(stack, `${id}ExecutionRoleName`, { value: role.roleName });
    new CfnOutput(stack, `${id}LogGroupPrefix`, { value: logGroupPrefix });
  }
}
