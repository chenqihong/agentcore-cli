import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { AGENT_KINDS } from "../agents";
import { createInterface } from "node:readline/promises";
import { join, relative } from "node:path";
import z from "zod";
import { DEFAULT_ENDPOINT_QUALIFIER, runtimeLogGroup } from "../../core/observability/index";
import type { AwsCredentials } from "../../core/types";
import { InputValidationError, ProjectStateError } from "../../errors";
import { UserCancellationError } from "../../errors/errors";
import type { AppIO } from "../../io";
import { withProject } from "../../middleware";
import { createHandler, flag, ProjectKey, type Context } from "../../router";
import type { Core } from "../../handlers/types";
import { JsonKey, RegionKey } from "../../handlers/keys";
import { coreOptsFromCtx } from "../../handlers/utils";
import type { Project, ProjectManager } from "../../handlers/project/types";
import { JsonRendererKey } from "../../tui";
import { CONFIG_FILE } from "./agent";
import {
  agentRuntimes,
  chooseAcrossProjects,
  DEFAULT_SCAN_DEPTH,
  deployedTargets,
  isInside,
  MAX_SCAN_DEPTH,
  scanProjects,
  runtimeIdOf,
  type ArnLookup,
} from "./select";
import { lookupProjectArns, resultsBucket, type DeployedRuntimeDescription } from "./view";

/**
 * `agentcore undeploy`: deletes the cloud resources of Codex projects, and never their folders.
 * Registered in src/handlers/project/index.ts. Which projects: the view's rules (select.ts) — in a
 * project, that one; outside one, every Codex project below the folder, or the one --name / --arn
 * picks. For each project and each target it was deployed to, in this order:
 *  0. records the stack, the results bucket and the log groups in agentcore/.cli/codex-undeploy.json
 *     (after the stack is gone they cannot be looked up again; a rerun reads them from there);
 *  1. empties the results bucket (a bucket the stack deletes must be empty, or the stack fails);
 *  2. deletes the stack the CLI's way: `remove all` then a deploy that tears the stack down, which
 *     keeps agentcore/.cli/deployed-state.json right. CloudFormation deletes the runtime before the
 *     role and policy it uses. agentcore.json is backed up first and put back after, so the
 *     project folder is as before and `agentcore deploy` brings the agent back;
 *  3. empties the bucket again (writes during the teardown) and deletes it;
 *  4. deletes the runtime's log groups (the runtime is gone, so nothing writes to them any more).
 * Every step skips what is already gone, so a rerun after a failure finishes the job. A project
 * that fails does not stop the others; the summary lists each one and the exit code is non-zero
 * when any failed. Preview first, then the word `delete`; --dry-run only previews, --yes skips the
 * question, and without a terminal it needs --yes. --keep-results leaves the results bucket.
 */

export const CONFIRM_WORD = "delete";
const RECORD_PATH = join("agentcore", ".cli", "codex-undeploy.json");
const SPEC_PATH = join("agentcore", "agentcore.json");
const BACKUP_PATH = join("agentcore", "agentcore.json.undeploy-backup");
const COUNT_LIMIT = 10000;

/** The AWS calls undeploy makes beside the CLI's own. Tests replace them. */
export type UndeployAws = {
  /** Objects in the bucket, counted up to `limit`; undefined when the bucket does not exist. */
  countObjects(bucket: Where, limit: number): Promise<{ count: number; more: boolean } | undefined>;
  /** Deletes every object; the number deleted, or undefined when the bucket does not exist. */
  emptyBucket(bucket: Where): Promise<number | undefined>;
  /** "missing" when the bucket did not exist. */
  deleteBucket(bucket: Where): Promise<"deleted" | "missing">;
  /** The log groups whose names start with `prefix`. */
  findLogGroups(prefix: Where): Promise<string[]>;
  /** "missing" when the log group did not exist. */
  deleteLogGroup(group: Where): Promise<"deleted" | "missing">;
  /** The deployed runtime (its S3 mount names the results bucket). */
  describeRuntime(
    id: string,
    region: string,
    credentials?: AwsCredentials,
  ): Promise<DeployedRuntimeDescription>;
};
export type Where = { name: string; region: string; credentials?: AwsCredentials };

/** What step 0 records, per target. */
export type TargetRecord = {
  target: string;
  region: string;
  stackName?: string;
  bucket?: string;
  logGroupPrefixes: string[];
  /** The bucket is deleted with the stack (results.retainOnDelete false). */
  bucketInStack: boolean;
};

export type TargetPlan = TargetRecord & {
  /** The target's credentials, as the CLI verified them for its stack; the CLI's own otherwise. */
  credentials?: AwsCredentials;
  stackExists: boolean;
  runtimes: Array<{ name: string; arn?: string }>;
  /** Other deployed resources of the stack, which the teardown deletes too. */
  others: string[];
  bucketObjects?: { count: number; more: boolean };
  bucketExists: boolean;
  logGroups: string[];
};

export type ProjectPlan = {
  rootPath: string;
  name: string;
  path: string;
  targets: TargetPlan[];
  /** Why this project is left alone (for example --keep-results with a bucket in the stack). */
  refused?: string;
  /** Why it could not even be planned. */
  error?: string;
};

export type ProjectOutcome = {
  name: string;
  path: string;
  status: "deleted" | "nothing to delete" | "refused" | "failed";
  /** For a failure: the step and the reason. */
  reason?: string;
  deleted: string[];
};

function readJson<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

export function readRecord(rootPath: string): TargetRecord[] {
  return readJson<{ targets?: TargetRecord[] }>(join(rootPath, RECORD_PATH))?.targets ?? [];
}

function writeRecord(rootPath: string, targets: TargetRecord[]) {
  writeFileSync(join(rootPath, RECORD_PATH), `${JSON.stringify({ targets }, null, 2)}\n`);
}

/**
 * An agentcore.json backup left by an undeploy that was stopped between `remove all` and putting
 * the file back: put it back before anything else. Returns whether there was one.
 */
export function restoreSpecBackup(rootPath: string): boolean {
  const backup = join(rootPath, BACKUP_PATH);
  if (!existsSync(backup)) return false;
  copyFileSync(backup, join(rootPath, SPEC_PATH));
  rmSync(backup);
  return true;
}

function stackNameOf(rootPath: string, target: string): string | undefined {
  const state = readJson<{
    targets?: Record<string, { stackArn?: string; resources?: { stackName?: string } }>;
  }>(join(rootPath, "agentcore", ".cli", "deployed-state.json"));
  const entry = state?.targets?.[target];
  return entry?.stackArn?.split(":stack/")[1]?.split("/")[0] ?? entry?.resources?.stackName;
}

function bucketInStack(project: Project): boolean {
  return agentRuntimes(project).some((runtime) => {
    const config = readJson<{ results?: { retainOnDelete?: unknown } }>(
      join(project.rootPath, runtime.codeLocation, CONFIG_FILE),
    );
    return config?.results?.retainOnDelete === false;
  });
}

export type UndeployDeps = {
  projectManager: Pick<
    ProjectManager,
    | "resolve"
    | "resolveTarget"
    | "resolveDeployedResource"
    | "resolveProjectResources"
    | "removeAllResources"
    | "deploy"
  >;
  aws: UndeployAws;
  /** The credentials and Region the CLI resolved, for a target whose stack is gone. */
  credentials?: AwsCredentials;
  region: string;
};

/** Step 0's lookups and the preview's facts, read-only. */
export async function planProject(
  deps: UndeployDeps,
  rootPath: string,
  cwd: string,
  keepResults: boolean,
): Promise<ProjectPlan> {
  restoreSpecBackup(rootPath);
  const project = await deps.projectManager.resolve({ filePath: rootPath });
  const name = project?.name ?? rootPath;
  const plan: ProjectPlan = { rootPath, name, path: relative(cwd, rootPath) || ".", targets: [] };
  if (!project) return { ...plan, error: "not an AgentCore project" };
  const recorded = new Map(readRecord(rootPath).map((record) => [record.target, record]));
  const targets = [...new Set([...deployedTargets(project), ...recorded.keys()])];
  try {
    for (const targetName of targets) {
      const record = recorded.get(targetName);
      const target = await deps.projectManager.resolveTarget(project, { target: targetName });
      const region = target?.region ?? record?.region ?? deps.region;
      const stackName = stackNameOf(rootPath, targetName) ?? record?.stackName;
      const stackExists = deployedTargets(project).includes(targetName);
      const runtimes: TargetPlan["runtimes"] = [];
      const others: string[] = [];
      let bucket = record?.bucket;
      let credentials = deps.credentials;
      const prefixes = new Set(record?.logGroupPrefixes ?? []);
      if (stackExists) {
        const resources = await deps.projectManager.resolveProjectResources(project, {
          target: targetName,
        });
        for (const resource of resources.resources) {
          if (resource.deploymentState !== "deployed") continue;
          if (resource.resourceType === "runtime") {
            runtimes.push({ name: resource.name, ...("arn" in resource && { arn: resource.arn }) });
          } else {
            others.push(`${resource.resourceType} ${resource.name}`);
          }
        }
        for (const runtime of agentRuntimes(project)) {
          if (!runtimes.some((deployed) => deployed.name === runtime.name)) continue;
          const deployed = await deps.projectManager.resolveDeployedResource(project, {
            target: targetName,
            resourceType: "runtime",
            name: runtime.name,
          });
          credentials = deployed.credentialProvider;
          bucket ??= resultsBucket(
            await deps.aws.describeRuntime(deployed.id, region, credentials),
          );
          // runtimeLogGroup(id, endpoint) is <prefix><id>-<endpoint>: every endpoint's group shares the prefix.
          prefixes.add(
            runtimeLogGroup(deployed.id, DEFAULT_ENDPOINT_QUALIFIER).slice(
              0,
              -DEFAULT_ENDPOINT_QUALIFIER.length,
            ),
          );
        }
      }
      const where = (resource: string): Where => ({ name: resource, region, credentials });
      const bucketObjects = bucket
        ? await deps.aws.countObjects(where(bucket), COUNT_LIMIT)
        : undefined;
      const logGroups = (
        await Promise.all([...prefixes].map((prefix) => deps.aws.findLogGroups(where(prefix))))
      ).flat();
      plan.targets.push({
        target: targetName,
        region,
        stackName,
        bucket,
        logGroupPrefixes: [...prefixes],
        bucketInStack: record?.bucketInStack ?? bucketInStack(project),
        credentials,
        stackExists,
        runtimes,
        others,
        bucketObjects,
        bucketExists: bucketObjects !== undefined,
        logGroups,
      });
    }
  } catch (error) {
    return { ...plan, error: error instanceof Error ? error.message : String(error) };
  }
  if (
    keepResults &&
    plan.targets.some((target) => target.bucketInStack && target.bucketExists && target.stackExists)
  ) {
    plan.refused =
      "--keep-results, but its results bucket is part of the stack (results.retainOnDelete is false), " +
      "so deleting the stack deletes the bucket too, and fails while the bucket holds results. Set " +
      "results.retainOnDelete to true and run agentcore deploy first, or undeploy without --keep-results.";
  }
  return plan;
}

export function hasWork(plan: ProjectPlan, keepResults: boolean): boolean {
  return plan.targets.some(
    (target) =>
      target.stackExists || target.logGroups.length > 0 || (!keepResults && target.bucketExists),
  );
}

/** Steps 1-4 for one project. Never throws: a failure is in the outcome. */
export async function undeployProject(
  deps: UndeployDeps,
  plan: ProjectPlan,
  options: { keepResults: boolean; onStep?: (message: string) => void },
): Promise<ProjectOutcome> {
  const outcome: ProjectOutcome = {
    name: plan.name,
    path: plan.path,
    status: "deleted",
    deleted: [],
  };
  if (plan.error)
    return { ...outcome, status: "failed", reason: `reading the project: ${plan.error}` };
  if (plan.refused) return { ...outcome, status: "refused", reason: plan.refused };
  if (!hasWork(plan, options.keepResults)) {
    rmSync(join(plan.rootPath, RECORD_PATH), { force: true });
    return { ...outcome, status: "nothing to delete" };
  }
  const step = (message: string) => options.onStep?.(`${plan.name}: ${message}`);
  let current = "recording what to delete";
  try {
    // 0. Recorded first: once the stack is gone, the bucket and log groups cannot be looked up.
    writeRecord(
      plan.rootPath,
      plan.targets.map(
        ({ target, region, stackName, bucket, logGroupPrefixes, bucketInStack }) => ({
          target,
          region,
          stackName,
          bucket,
          logGroupPrefixes,
          bucketInStack,
        }),
      ),
    );
    for (const target of plan.targets) {
      const where = (name: string): Where => ({
        name,
        region: target.region,
        credentials: target.credentials ?? deps.credentials,
      });
      const deleteResults = !options.keepResults && target.bucket !== undefined;
      if (deleteResults) {
        current = `emptying bucket ${target.bucket}`;
        const removed = await deps.aws.emptyBucket(where(target.bucket!));
        if (removed !== undefined) step(`emptied bucket ${target.bucket} (${removed} objects)`);
      }
      if (target.stackExists) {
        current = `deleting stack ${target.stackName ?? `of target ${target.target}`}`;
        await tearDownStack(deps, plan.rootPath, target.target, step);
        outcome.deleted.push(`stack ${target.stackName ?? target.target}`);
      }
      if (deleteResults) {
        current = `deleting bucket ${target.bucket}`;
        await deps.aws.emptyBucket(where(target.bucket!));
        if ((await deps.aws.deleteBucket(where(target.bucket!))) === "deleted") {
          outcome.deleted.push(`bucket ${target.bucket}`);
          step(`deleted bucket ${target.bucket}`);
        }
      }
      current = "deleting log groups";
      for (const prefix of target.logGroupPrefixes) {
        for (const group of await deps.aws.findLogGroups(where(prefix))) {
          if ((await deps.aws.deleteLogGroup(where(group))) === "deleted") {
            outcome.deleted.push(`log group ${group}`);
            step(`deleted log group ${group}`);
          }
        }
      }
    }
    rmSync(join(plan.rootPath, RECORD_PATH), { force: true });
    return outcome;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ...outcome, status: "failed", reason: `${current}: ${message.split("\n")[0]}` };
  }
}

/**
 * The CLI's teardown: `remove all`, then a deploy that finds nothing to deploy and deletes the
 * stack (agreed here; the user agreed to the whole undeploy). agentcore.json is backed up before
 * and put back after, whatever happens.
 */
async function tearDownStack(
  deps: UndeployDeps,
  rootPath: string,
  target: string,
  step: (message: string) => void,
) {
  const backup = join(rootPath, BACKUP_PATH);
  if (!existsSync(backup)) copyFileSync(join(rootPath, SPEC_PATH), backup);
  try {
    const project = await deps.projectManager.resolve({ filePath: rootPath });
    if (!project) throw new ProjectStateError(`no AgentCore project at ${rootPath}`);
    const emptied = (await deps.projectManager.removeAllResources(project)).project;
    const resolved = await deps.projectManager.resolveTarget(emptied, { target });
    const deploy = deps.projectManager.deploy(emptied, {
      target,
      region: resolved?.region ?? deps.region,
      confirmTeardown: async () => true,
    });
    for (let next = await deploy.next(); !next.done; next = await deploy.next()) {
      const event = next.value as { type?: string; message?: string };
      if (event.type === "step" && event.message) step(event.message);
    }
  } finally {
    restoreSpecBackup(rootPath);
  }
}

/** The preview: every resource of every project, and what cannot be undone. */
export function renderPreview(plans: ProjectPlan[], keepResults: boolean): string {
  const lines: string[] = [];
  for (const plan of plans) {
    lines.push(`${plan.name} (${plan.path})`);
    if (plan.error) {
      lines.push(`  cannot read it: ${plan.error}`);
      continue;
    }
    if (plan.refused) {
      lines.push(`  left alone: ${plan.refused}`);
      continue;
    }
    if (!hasWork(plan, keepResults)) {
      lines.push("  nothing deployed: nothing to delete");
      continue;
    }
    for (const target of plan.targets) {
      lines.push(`  target ${target.target} (${target.region})`);
      if (target.stackExists) {
        lines.push(`    stack ${target.stackName ?? "?"}: runtime, execution role and policy`);
        for (const runtime of target.runtimes)
          lines.push(
            `      runtime ${runtime.name}${runtime.arn ? `  ${runtimeIdOf(runtime.arn)}` : ""}`,
          );
        for (const other of target.others) lines.push(`      also: ${other}`);
      } else if (target.stackName) {
        lines.push(`    stack ${target.stackName}: already deleted`);
      }
      if (target.bucket && target.bucketExists) {
        const objects = target.bucketObjects
          ? `${target.bucketObjects.count}${target.bucketObjects.more ? "+" : ""} objects`
          : "";
        lines.push(
          keepResults
            ? `    results bucket ${target.bucket} (${objects}): kept (--keep-results)`
            : `    results bucket ${target.bucket} (${objects}): emptied and deleted`,
        );
      }
      for (const group of target.logGroups) lines.push(`    log group ${group}`);
    }
  }
  lines.push("");
  lines.push(
    "Project folders are not deleted; agentcore.json is put back as it was, so 'agentcore deploy' brings an agent back.",
  );
  if (
    !keepResults &&
    plans.some((plan) => !plan.refused && plan.targets.some((target) => target.bucketExists))
  ) {
    lines.push("");
    lines.push("!!! The results buckets are deleted too: the results in them CANNOT be recovered.");
    lines.push("!!! To keep them, run again with --keep-results.");
  }
  return `${lines.join("\n")}\n`;
}

export function confirmQuestion(count: number): string {
  return (
    `Type '${CONFIRM_WORD}' to delete all ${count} project${count === 1 ? "" : "s"} listed above ` +
    "(to delete only one, run with --name <project> or --arn <runtime ID>): "
  );
}

export function renderSummary(outcomes: ProjectOutcome[]): string {
  const lines = ["", "Summary:"];
  for (const outcome of outcomes) {
    lines.push(
      `  ${outcome.status.padEnd(17)} ${outcome.name} (${outcome.path})${outcome.reason ? `: ${outcome.reason}` : ""}`,
    );
  }
  const failed = outcomes.filter((outcome) => outcome.status === "failed").length;
  lines.push(
    "",
    failed
      ? `${failed} of ${outcomes.length} failed. Run agentcore undeploy again: what is already deleted is skipped.`
      : `done: ${outcomes.length} project${outcomes.length === 1 ? "" : "s"}.`,
  );
  return `${lines.join("\n")}\n`;
}

/** The project roots to undeploy, by the view's rules. */
export async function undeployRoots(input: {
  cwd: string;
  inProject: Project | undefined;
  name?: string;
  arn?: string;
  depth?: number;
  target: string;
  lookupArns: (rootPath: string) => Promise<ArnLookup>;
}): Promise<string[]> {
  if (input.name !== undefined && input.arn !== undefined) {
    throw new InputValidationError("pass --name or --arn, not both");
  }
  if (input.inProject) {
    if (agentRuntimes(input.inProject).length === 0) {
      throw new InputValidationError(
        `this project has no ${AGENT_KINDS} runtime: agentcore undeploy only undeploys ${AGENT_KINDS} projects`,
      );
    }
    if (input.name !== undefined || input.arn !== undefined) {
      throw new InputValidationError(
        "--name and --arn pick a project from the folder above the projects; in a project, undeploy undeploys it",
      );
    }
    return [input.inProject.rootPath];
  }
  const scan = scanProjects(input.cwd, input.depth ?? DEFAULT_SCAN_DEPTH);
  const lookups =
    input.arn !== undefined
      ? Object.fromEntries(
          await Promise.all(
            scan.roots.map(async (root) => [root, await input.lookupArns(root)] as const),
          ),
        )
      : undefined;
  const selection = chooseAcrossProjects({
    cwd: input.cwd,
    name: input.name,
    arn: input.arn,
    target: input.target,
    depth: input.depth,
    scan,
    lookups,
  });
  if (selection.kind === "one") return [selection.rootPath];
  return [...new Set(selection.rows.map((row) => row.rootPath))];
}

/** The real AWS calls. Read-only except the delete methods, which only the execution uses. */
export function realUndeployAws(core: Core): UndeployAws {
  const s3 = async (where: Where) => {
    const { S3Client } = await import("@aws-sdk/client-s3");
    return new S3Client({ region: where.region, credentials: where.credentials });
  };
  const logs = async (where: Where) => {
    const { CloudWatchLogsClient } = await import("@aws-sdk/client-cloudwatch-logs");
    return new CloudWatchLogsClient({ region: where.region, credentials: where.credentials });
  };
  const missing = (error: unknown) =>
    error instanceof Error &&
    ["NoSuchBucket", "NotFound", "ResourceNotFoundException"].includes(error.name);
  return {
    async countObjects(where, limit) {
      const { ListObjectsV2Command } = await import("@aws-sdk/client-s3");
      const client = await s3(where);
      let count = 0;
      let token: string | undefined;
      try {
        do {
          const page = await client.send(
            new ListObjectsV2Command({ Bucket: where.name, ContinuationToken: token }),
          );
          count += page.KeyCount ?? 0;
          token = page.NextContinuationToken;
        } while (token && count < limit);
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
      return { count, more: token !== undefined };
    },
    async emptyBucket(where) {
      const { ListObjectsV2Command, DeleteObjectsCommand } = await import("@aws-sdk/client-s3");
      const client = await s3(where);
      let removed = 0;
      try {
        for (;;) {
          const page = await client.send(new ListObjectsV2Command({ Bucket: where.name }));
          const keys = (page.Contents ?? []).flatMap(({ Key }) => (Key ? [{ Key }] : []));
          if (keys.length === 0) return removed;
          await client.send(
            new DeleteObjectsCommand({
              Bucket: where.name,
              Delete: { Objects: keys, Quiet: true },
            }),
          );
          removed += keys.length;
        }
      } catch (error) {
        if (missing(error)) return undefined;
        throw error;
      }
    },
    async deleteBucket(where) {
      const { DeleteBucketCommand } = await import("@aws-sdk/client-s3");
      try {
        await (await s3(where)).send(new DeleteBucketCommand({ Bucket: where.name }));
        return "deleted";
      } catch (error) {
        if (missing(error)) return "missing";
        throw error;
      }
    },
    async findLogGroups(where) {
      const { DescribeLogGroupsCommand } = await import("@aws-sdk/client-cloudwatch-logs");
      const client = await logs(where);
      const names: string[] = [];
      let token: string | undefined;
      do {
        const page = await client.send(
          new DescribeLogGroupsCommand({ logGroupNamePrefix: where.name, nextToken: token }),
        );
        for (const group of page.logGroups ?? [])
          if (group.logGroupName) names.push(group.logGroupName);
        token = page.nextToken;
      } while (token);
      return names;
    },
    async deleteLogGroup(where) {
      const { DeleteLogGroupCommand } = await import("@aws-sdk/client-cloudwatch-logs");
      try {
        await (await logs(where)).send(new DeleteLogGroupCommand({ logGroupName: where.name }));
        return "deleted";
      } catch (error) {
        if (missing(error)) return "missing";
        throw error;
      }
    },
    describeRuntime: (id, region, credentials) =>
      core.runtime.getRuntime(id, {
        region,
        ...(credentials && { credentials }),
      }) as Promise<DeployedRuntimeDescription>,
  };
}

export type UndeployHandlerOptions = {
  aws?: UndeployAws;
  isTerminal?: () => boolean;
  ask?: (question: string) => Promise<string>;
};

async function askOnTerminal(io: AppIO, question: string): Promise<string> {
  const readline = createInterface({ input: io.stdin, output: io.stderr });
  try {
    const cancelled = new Promise<never>((_resolve, reject) => {
      const cancel = () => reject(new UserCancellationError());
      readline.once("SIGINT", cancel);
      readline.once("close", cancel);
    });
    return await Promise.race([readline.question(question), cancelled]);
  } finally {
    readline.close();
  }
}

export type UndeployFlags = {
  name?: string;
  arn?: string;
  depth?: number;
  dryRun: boolean;
  yes: boolean;
  keepResults: boolean;
};

/**
 * The whole command, with every dependency passed in: which projects, the preview, the question,
 * each project's undeploy, and the summary. Throws, for a non-zero exit, when a project was not
 * undeployed (after the others were).
 */
export async function runUndeploy(input: {
  deps: UndeployDeps;
  cwd: string;
  inProject: Project | undefined;
  flags: UndeployFlags;
  io: Pick<AppIO, "stdout" | "stderr">;
  /** Renders JSON instead of text (--json). */
  json?: (value: unknown) => void;
  isTerminal: () => boolean;
  ask: (question: string) => Promise<string>;
  lookupArns: (rootPath: string) => Promise<ArnLookup>;
}): Promise<ProjectOutcome[]> {
  const { deps, cwd, flags, io, json } = input;
  // First, put back any agentcore.json an interrupted undeploy left emptied: an emptied one has no
  // Codex runtime, so the project would not be found as a Codex project, and never be finished.
  let inProject =
    input.inProject && isInside(input.inProject.rootPath, cwd) ? input.inProject : undefined;
  const candidates = inProject
    ? [inProject.rootPath]
    : scanProjects(cwd, flags.depth ?? DEFAULT_SCAN_DEPTH).roots;
  for (const root of candidates) {
    if (!restoreSpecBackup(root)) continue;
    if (!json)
      io.stderr.write(
        `put back ${relative(cwd, root) || "."}/agentcore/agentcore.json from an interrupted undeploy\n`,
      );
    if (inProject) inProject = await deps.projectManager.resolve({ filePath: root });
  }
  const roots = await undeployRoots({
    cwd,
    inProject,
    name: flags.name,
    arn: flags.arn,
    depth: flags.depth,
    target: "default",
    lookupArns: input.lookupArns,
  });
  const plans: ProjectPlan[] = [];
  for (const root of roots) plans.push(await planProject(deps, root, cwd, flags.keepResults));
  const toDelete = plans.filter(
    (plan) => !plan.error && !plan.refused && hasWork(plan, flags.keepResults),
  );

  if (json && flags.dryRun) {
    json({
      dryRun: true,
      projects: plans.map(({ targets, ...plan }) => ({
        ...plan,
        targets: targets.map(({ credentials: _c, ...target }) => target),
      })),
    });
    return [];
  }
  if (!json) io.stdout.write(renderPreview(plans, flags.keepResults));
  if (flags.dryRun) return [];
  if (toDelete.length === 0) {
    if (!json) io.stdout.write("Nothing to delete.\n");
    if (plans.some((plan) => plan.error || plan.refused)) {
      throw new ProjectStateError("some projects could not be undeployed; see above");
    }
    return [];
  }
  if (!flags.yes) {
    if (!input.isTerminal()) {
      throw new InputValidationError(
        "agentcore undeploy deletes cloud resources and asks first; not on a terminal, pass --yes to confirm (or --dry-run to only list them)",
      );
    }
    const answer = await input.ask(confirmQuestion(toDelete.length));
    if (answer.trim() !== CONFIRM_WORD) throw new UserCancellationError();
  }
  const outcomes: ProjectOutcome[] = [];
  for (const plan of plans) {
    outcomes.push(
      await undeployProject(deps, plan, {
        keepResults: flags.keepResults,
        onStep: json ? undefined : (message) => io.stderr.write(`${message}\n`),
      }),
    );
  }
  if (json) json({ projects: outcomes });
  else io.stdout.write(renderSummary(outcomes));
  const failed = outcomes.filter(
    (outcome) => outcome.status === "failed" || outcome.status === "refused",
  );
  if (failed.length > 0) {
    throw new ProjectStateError(
      `${failed.length} of ${outcomes.length} projects were not undeployed; see the summary`,
    );
  }
  return outcomes;
}

export function createUndeployHandler(core: Core, io: AppIO, options: UndeployHandlerOptions = {}) {
  return createHandler({
    name: "undeploy",
    description: `delete the cloud resources of ${AGENT_KINDS} agent projects (this one, or every one below the folder); project folders stay`,
    middlewares: [withProject({ projectManager: core.projectManager, optional: true })],
    flags: [
      flag(
        "name",
        `only the ${AGENT_KINDS} project of this name (from the folder above the projects)`,
        z.string().optional(),
      ),
      flag(
        "arn",
        `only the ${AGENT_KINDS} project deployed with this runtime, by its ARN or its runtime ID (the last part of the ARN)`,
        z.string().min(1).optional(),
      ),
      flag(
        "depth",
        `outside a project, how many folder levels down to look for ${AGENT_KINDS} projects (default ${DEFAULT_SCAN_DEPTH}, at most ${MAX_SCAN_DEPTH})`,
        z.number().int().min(1).max(MAX_SCAN_DEPTH).optional(),
      ),
      flag("dry-run", "list what would be deleted, and delete nothing", z.boolean().default(false)),
      flag("yes", "do not ask for confirmation", z.boolean().default(false)),
      flag(
        "keep-results",
        "keep the results buckets and the results in them",
        z.boolean().default(false),
      ),
    ],
    handle: async (ctx: Context, flags) => {
      const coreOptions = coreOptsFromCtx(ctx);
      const json = ctx.require(JsonKey);
      await runUndeploy({
        deps: {
          projectManager: core.projectManager,
          aws: options.aws ?? realUndeployAws(core),
          credentials: coreOptions.credentials,
          region: ctx.value(RegionKey) ?? coreOptions.region,
        },
        cwd: process.cwd(),
        inProject: ctx.value(ProjectKey),
        flags: {
          name: flags.name,
          arn: flags.arn,
          depth: flags.depth,
          dryRun: flags["dry-run"],
          yes: flags.yes,
          keepResults: flags["keep-results"],
        },
        io,
        json: json ? (value) => ctx.require(JsonRendererKey).renderJson(value) : undefined,
        isTerminal: options.isTerminal ?? (() => process.stdin.isTTY === true && !json),
        ask: options.ask ?? ((question) => askOnTerminal(io, question)),
        lookupArns: (root) => lookupProjectArns(core.projectManager, root),
      });
    },
  });
}
