import { readFileSync } from "node:fs";
import { join, relative } from "node:path";
import z from "zod";
import { DEFAULT_ENDPOINT_QUALIFIER, runtimeLogGroup } from "../../core/observability/index";
import { InputValidationError, ResourceNotFoundError } from "../../errors";
import type { AppIO } from "../../io";
import { withProject } from "../../middleware";
import { DEFAULT_TARGET_NAME } from "../../projectSchemas/aws-targets";
import { createHandler, flag, ProjectKey, Router, type Context } from "../../router";
import type { Core } from "../../handlers/types";
import type {
  Project,
  ProjectManager,
  ResolvedDeployedResource,
} from "../../handlers/project/types";
import { JsonKey } from "../../handlers/keys";
import { JsonRendererKey } from "../../tui";
import { CODEX_CONFIG_FILE } from "./template";
import {
  agentRuntimes,
  chooseAcrossProjects,
  chooseAgentRuntime,
  DEFAULT_SCAN_DEPTH,
  MAX_SCAN_DEPTH,
  renderAgentList,
  renderProjectList,
  scanProjects,
  deployedTargets,
  type AgentRuntime,
  isInside,
  type ArnLookup,
} from "./select";

/**
 * `agentcore view config` and `agentcore view outputs`, registered in
 * src/handlers/project/index.ts. Both read the project; `view outputs` also reads the deployed
 * Runtime (GetAgentRuntime, read-only). The output shape is the same for every third-party agent
 * (`agent` says which), so another agent can reuse it.
 */

/** Where each field of agent-config.json takes effect. */
export const CONFIG_FIELD_EFFECTS: Record<string, string> = {
  model:
    "next invoke under agentcore dev; the deployed Runtime and its execution role after agentcore deploy",
  reasoningEffort: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  systemPromptFile: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  approval: "next invoke under agentcore dev; the deployed Runtime after agentcore deploy",
  sandbox:
    "cloud: the deployed Runtime after agentcore deploy; local: next invoke under agentcore dev",
  webSearch: 'must stay "disabled" (checked by the server and by the deployment)',
  session: "the deployed Runtime after agentcore deploy (idle timeout and maximum lifetime)",
  results:
    "sync, includeGit: agentcore dev uses them at the next invoke; the deployed Runtime after agentcore deploy. retainOnDelete: after agentcore deploy.",
};

export function readAgentConfig(project: Pick<Project, "rootPath">, runtime: AgentRuntime) {
  const relative = `${runtime.codeLocation}/${CODEX_CONFIG_FILE}`;
  let config: Record<string, unknown>;
  try {
    config = JSON.parse(readFileSync(join(project.rootPath, relative), "utf8"));
  } catch (error) {
    throw new ResourceNotFoundError(
      `${relative} cannot be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  return { path: relative, config };
}

/** A path for a shell command: as is when plain, else single-quoted. */
export function shellPath(path: string): string {
  return /^[A-Za-z0-9_./-]+$/.test(path) ? path : `'${path.replace(/'/g, "'\\''")}'`;
}

/**
 * Where the shown project is, from the folder the view runs in: undefined when the view runs in
 * the project (or below it), else the relative path. The paths and commands the view prints are
 * relative to the project, so outside it they get this folder in front, and commands that must run
 * in the project (agentcore logs, agentcore view config) a `cd` to it.
 */
export type ViewPlace = { projectDir?: string };

const inProject = (place: ViewPlace, path: string) =>
  place.projectDir ? `${place.projectDir}/${path}` : path;
const runInProject = (place: ViewPlace, command: string) =>
  place.projectDir ? `cd ${shellPath(place.projectDir)} && ${command}` : command;

export function configView(
  project: Pick<Project, "rootPath" | "spec">,
  name?: string,
  place: ViewPlace = {},
) {
  const runtimes = agentRuntimes(project);
  const runtime =
    name === undefined ? runtimes[0] : runtimes.find((candidate) => candidate.name === name);
  if (!runtime) {
    throw new ResourceNotFoundError(
      `no Codex runtime ${name === undefined ? "" : `'${name}' `}in this project`,
    );
  }
  const { path, config } = readAgentConfig(project, runtime);
  return {
    runtime: runtime.name,
    agent: String(config.agent ?? "codex"),
    path: inProject(place, path),
    systemPrompt:
      typeof config.systemPromptFile === "string"
        ? inProject(place, `${runtime.codeLocation}/${config.systemPromptFile}`)
        : undefined,
    config,
    effects: CONFIG_FIELD_EFFECTS,
  };
}

export function renderConfigView(view: ReturnType<typeof configView>): string {
  const width = Math.max(...Object.keys(view.effects).map((key) => key.length));
  return [
    `Runtime '${view.runtime}' (${view.agent}): ${view.path}`,
    ...(view.systemPrompt ? [`System prompt: ${view.systemPrompt}`] : []),
    "",
    JSON.stringify(view.config, null, 2),
    "",
    `To change it, edit ${view.path}. Where each setting takes effect:`,
    ...Object.entries(view.effects).map(([key, effect]) => `  ${key.padEnd(width)}  ${effect}`),
    "",
  ].join("\n");
}

/** What `GetAgentRuntime` returns that this view reads. */
export type DeployedRuntimeDescription = {
  roleArn?: string;
  filesystemConfigurations?: Array<{ s3BucketMount?: { bucket?: string; prefix?: string } }>;
  environmentVariables?: Record<string, string>;
  lifecycleConfiguration?: { idleRuntimeSessionTimeout?: number; maxLifetime?: number };
};

/** At most this many session IDs are shown; the total is counted up to MAX_SESSION_PAGES pages. */
export const SESSIONS_SHOWN = 10;
const MAX_SESSION_PAGES = 10;
const SESSIONS_PREFIX = "sessions/";

export type SessionListing = { ids: string[]; total: number; more: boolean } | { error: string };

/** One ListObjectsV2 page: the session folders under sessions/ and the next token. */
export type ListSessionsPage = (
  token: string | undefined,
) => Promise<{ prefixes: string[]; next?: string }>;

/**
 * The session IDs that have results, by name (S3 lists folders in key order; it has no time for a
 * folder). Counts every page up to MAX_SESSION_PAGES (1000 folders a page); `more` says the count
 * stopped there. Never throws: a listing that fails (no s3:ListBucket, say) comes back as an error
 * the view prints as a hint.
 */
export async function listSessions(page: ListSessionsPage): Promise<SessionListing> {
  try {
    const ids: string[] = [];
    let token: string | undefined;
    let pages = 0;
    do {
      const result = await page(token);
      for (const prefix of result.prefixes) {
        const id = prefix.slice(SESSIONS_PREFIX.length).replace(/\/$/, "");
        if (id) ids.push(id);
      }
      token = result.next;
      pages += 1;
    } while (token && pages < MAX_SESSION_PAGES);
    return { ids: ids.slice(0, SESSIONS_SHOWN), total: ids.length, more: token !== undefined };
  } catch (error) {
    return { error: error instanceof Error ? error.message : String(error) };
  }
}

/** listSessions over the S3 API, with the credentials of the deployment target (read-only). */
async function listSessionsInS3(
  deployed: ResolvedDeployedResource,
  bucket: string,
): Promise<SessionListing> {
  const { S3Client, ListObjectsV2Command } = await import("@aws-sdk/client-s3");
  const client = new S3Client({
    region: deployed.target.region,
    credentials: deployed.credentialProvider,
  });
  return listSessions(async (token) => {
    const response = await client.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: SESSIONS_PREFIX,
        Delimiter: "/",
        ContinuationToken: token,
      }),
    );
    return {
      prefixes: (response.CommonPrefixes ?? []).flatMap(({ Prefix }) => (Prefix ? [Prefix] : [])),
      next: response.NextContinuationToken,
    };
  });
}

/** The results bucket of a deployed runtime: its S3 mount, or the variable the CDK sets. */
export function resultsBucket(
  description: DeployedRuntimeDescription | undefined,
): string | undefined {
  const mount = description?.filesystemConfigurations?.find(
    (fc) => fc.s3BucketMount,
  )?.s3BucketMount;
  return mount?.bucket ?? description?.environmentVariables?.AGENT_RESULTS_BUCKET;
}

export function outputsView(
  project: Pick<Project, "rootPath" | "spec">,
  name: string | undefined,
  deployed:
    | (Pick<ResolvedDeployedResource, "id"> & { target: { name: string; region: string } })
    | undefined,
  description: DeployedRuntimeDescription | undefined,
  sessions?: SessionListing,
  place: ViewPlace = {},
) {
  const { runtime, agent, path, config } = configView(project, name, place);
  const results = (config.results ?? {}) as {
    sync?: boolean;
    retainOnDelete?: boolean;
    includeGit?: boolean;
  };
  const bucket = resultsBucket(description);
  const idle =
    description?.lifecycleConfiguration?.idleRuntimeSessionTimeout ??
    (config.session as { idleTimeoutSeconds?: number } | undefined)?.idleTimeoutSeconds ??
    900;
  const logGroup = deployed ? runtimeLogGroup(deployed.id, DEFAULT_ENDPOINT_QUALIFIER) : undefined;
  return {
    runtime,
    agent,
    deployed: deployed !== undefined,
    target: deployed?.target.name,
    region: deployed?.target.region,
    results: {
      enabled: results.sync !== false,
      location: bucket ? `s3://${bucket}/sessions/<session-id>/` : undefined,
      bucket,
      includesGit: results.includeGit !== false,
      keptWhenStackIsDeleted: results.retainOnDelete !== false,
      sessions:
        sessions && bucket && !("error" in sessions)
          ? {
              shown: sessions.ids.map((id) => `s3://${bucket}/sessions/${id}/`),
              total: sessions.total,
              more: sessions.more,
            }
          : undefined,
      sessionsError: sessions && "error" in sessions ? sessions.error : undefined,
      local: `${inProject(place, ".agentcore-dev/results/<session-id>/")} (agentcore dev)`,
    },
    progress: {
      stream:
        'the events \'agentcore invoke\' streams back; the last one, {"type": "result"}, has run_ok, final_message and results',
      logGroup,
      logsCommand: runInProject(place, `agentcore logs runtime --name ${runtime}`),
    },
    config: path,
    configCommand: runInProject(place, "agentcore view config"),
    executionRole: description?.roleArn,
    notes: [
      "Each invoke syncs the session's workspace to the results location when it ends, writing only what changed; empty folders do not appear in S3.",
      `A session idle for ${idle} seconds is stopped: its microVM, workspace and sync manifest are gone, the results in S3 stay. A later invoke with the same session ID starts with an empty workspace, and its result warns that the S3 folder mixes earlier and new files.`,
      "run_ok says Codex ran without errors, not that the task was done: read final_message.",
    ],
  };
}

function renderSessions(results: ReturnType<typeof outputsView>["results"]): string[] {
  if (results.sessionsError !== undefined) {
    return [`  (could not list the sessions: ${results.sessionsError})`];
  }
  const sessions = results.sessions;
  if (!sessions) return [];
  if (sessions.total === 0) return ["  no session has results yet"];
  const total = `${sessions.total}${sessions.more ? "+" : ""}`;
  const heading =
    sessions.total > sessions.shown.length
      ? `  sessions (${sessions.shown.length} of ${total}, by name):`
      : `  sessions (${total}):`;
  return [heading, ...sessions.shown.map((path) => `    ${path}`)];
}

/** A role name from its ARN (`arn:aws:iam::<account>:role/<path/><name>`). */
export function roleNameOf(arn: string): string {
  return arn.slice(arn.lastIndexOf("/") + 1);
}

/**
 * What happens to the results bucket. results.retainOnDelete is only the bucket's removal policy
 * when CloudFormation deletes the stack (templates/codex/cdk/agent-resources.ts); agentcore
 * undeploy deletes the bucket either way, unless --keep-results (undeploy.ts).
 */
export function bucketWhenDeleted(keptWhenStackIsDeleted: boolean): string {
  return keptWhenStackIsDeleted
    ? "results.retainOnDelete true: deleting the stack another way keeps the bucket; agentcore undeploy deletes it unless --keep-results"
    : "results.retainOnDelete false: the bucket is deleted with the stack (only when empty); agentcore undeploy empties and deletes it, and refuses --keep-results";
}

export function renderOutputsView(view: ReturnType<typeof outputsView>): string {
  const lines = [
    view.deployed
      ? `Runtime '${view.runtime}' (${view.agent}) on target '${view.target}' (${view.region})`
      : `Runtime '${view.runtime}' (${view.agent}): not deployed to this target; run 'agentcore deploy' for the cloud locations`,
    "",
    "Final results",
    view.results.enabled
      ? `  ${view.results.location ?? "s3://<bucket>/sessions/<session-id>/ (after agentcore deploy)"}`
      : "  not synced (results.sync is false): they stay in the microVM until the session stops",
    ...renderSessions(view.results),
    ...(view.results.bucket
      ? [`  list the sessions: aws s3 ls s3://${view.results.bucket}/sessions/`]
      : []),
    `  .git included: ${view.results.includesGit ? "yes" : "no"}`,
    `  ${bucketWhenDeleted(view.results.keptWhenStackIsDeleted)}`,
    `  local: ${view.results.local}`,
    "",
    "Progress",
    `  ${view.progress.stream}`,
    ...(view.progress.logGroup ? [`  logs: ${view.progress.logGroup}`] : []),
    `  read them: ${view.progress.logsCommand}`,
    "",
    "Configuration",
    `  ${view.config} (${view.configCommand})`,
    // The role name only: its ARN holds the account ID (--json has it).
    ...(view.executionRole ? ["", "Execution role", `  ${roleNameOf(view.executionRole)}`] : []),
    "",
    "Notes",
    ...view.notes.map((note) => `  - ${note}`),
    "",
  ];
  return lines.join("\n");
}

const nameFlag = flag(
  "name",
  "the Codex runtime in this project, or outside a project the Codex project",
  z.string().optional(),
);
const arnFlag = flag(
  "arn",
  "the Codex runtime to show, by its ARN or its runtime ID (the last part of the ARN, as the lists show it); instead of --name",
  z.string().min(1).optional(),
);
const targetFlag = flag(
  "target",
  "project deployment target",
  z.string().min(1).default(DEFAULT_TARGET_NAME),
);
const depthFlag = flag(
  "depth",
  `outside a project, how many folder levels down to look for Codex projects (default ${DEFAULT_SCAN_DEPTH}, at most ${MAX_SCAN_DEPTH})`,
  z.number().int().min(1).max(MAX_SCAN_DEPTH).optional(),
);
const viewFlags = [nameFlag, arnFlag, targetFlag, depthFlag];
export type ViewFlags = { name?: string; arn?: string; target: string; depth?: number };

export type ViewDependencies = {
  /** The deployed runtime, or undefined when it is not deployed to the target. */
  resolveDeployed?: (
    project: Project,
    target: string,
    name: string,
  ) => Promise<ResolvedDeployedResource | undefined>;
  describe?: (deployed: ResolvedDeployedResource) => Promise<DeployedRuntimeDescription>;
  sessions?: (deployed: ResolvedDeployedResource, bucket: string) => Promise<SessionListing>;
  /** The ARNs of one project's runtimes, by target. */
  lookupArns?: (rootPath: string) => Promise<ArnLookup>;
};

/**
 * The deployed ARNs of a project's runtimes, from its stacks: the same read-only lookup as
 * `agentcore status` (resolveProjectResources: STS, CloudFormation DescribeStacks). The ARN is not
 * in agentcore/.cli/deployed-state.json, which records only the stack. Only the targets that file
 * records a stack for are looked up, so a project never deployed costs no AWS call. A failed lookup
 * is recorded per target and shown in the list, never thrown.
 */
export async function lookupProjectArns(
  projectManager: Pick<ProjectManager, "resolve" | "resolveProjectResources">,
  rootPath: string,
): Promise<ArnLookup> {
  const lookup: ArnLookup = { arns: {}, errors: {} };
  const targets = deployedTargets({ rootPath });
  if (targets.length === 0) return lookup;
  const project = await projectManager.resolve({ filePath: rootPath });
  if (!project) return lookup;
  for (const target of targets) {
    try {
      const resolved = await projectManager.resolveProjectResources(project, { target });
      for (const resource of resolved.resources) {
        if (resource.resourceType !== "runtime" || resource.deploymentState !== "deployed")
          continue;
        if (!("arn" in resource)) continue;
        (lookup.arns[target] ??= {})[resource.name] = resource.arn;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      lookup.errors[target] = message.split("\n")[0]!.slice(0, 160);
    }
  }
  return lookup;
}

/**
 * What a view shows: one runtime, or a list. In a project, the per-project rules
 * (chooseAgentRuntime); outside one, the scan (chooseAcrossProjects). The ARNs are looked up only
 * when they are needed: for --arn, and for a list; never for a single runtime shown by --name or by
 * the folder it is run in.
 */
export async function selectForView(input: {
  cwd: string;
  flags: ViewFlags;
  inProject: Project | undefined;
  lookupArns: (rootPath: string) => Promise<ArnLookup>;
  resolveProject: (rootPath: string) => Promise<Project | undefined>;
}): Promise<
  | { kind: "one"; project: Project; runtime: string; target?: string }
  | {
      kind: "runtimes";
      selection: Extract<ReturnType<typeof chooseAgentRuntime>, { kind: "list" }>;
    }
  | {
      kind: "projects";
      selection: Extract<ReturnType<typeof chooseAcrossProjects>, { kind: "list" }>;
    }
> {
  const { cwd, flags, inProject, lookupArns } = input;
  if (inProject) {
    let lookup = flags.arn !== undefined ? await lookupArns(inProject.rootPath) : undefined;
    let selection = chooseAgentRuntime(inProject, { ...flags, cwd, lookup });
    if (selection.kind === "list" && lookup === undefined) {
      lookup = await lookupArns(inProject.rootPath);
      selection = chooseAgentRuntime(inProject, { ...flags, cwd, lookup });
    }
    return selection.kind === "one"
      ? {
          kind: "one",
          project: inProject,
          runtime: selection.runtime.name,
          target: selection.target,
        }
      : { kind: "runtimes", selection };
  }
  const scan = scanProjects(cwd, flags.depth ?? DEFAULT_SCAN_DEPTH);
  const lookupAll = async () =>
    Object.fromEntries(
      await Promise.all(scan.roots.map(async (root) => [root, await lookupArns(root)] as const)),
    );
  let lookups = flags.arn !== undefined ? await lookupAll() : undefined;
  let selection = chooseAcrossProjects({ ...flags, cwd, scan, lookups });
  if (selection.kind === "list" && lookups === undefined) {
    lookups = await lookupAll();
    selection = chooseAcrossProjects({ ...flags, cwd, scan, lookups });
  }
  if (selection.kind === "list") return { kind: "projects", selection };
  const project = await input.resolveProject(selection.rootPath);
  if (!project) throw new ResourceNotFoundError(`no AgentCore project at ${selection.rootPath}`);
  return { kind: "one", project, runtime: selection.runtime, target: selection.target };
}

export function createCodexViewHandler(
  core: Core,
  io: AppIO,
  dependencies: ViewDependencies = {},
): Router {
  const resolveDeployed =
    dependencies.resolveDeployed ??
    (async (project: Project, target: string, name: string) => {
      // No stack recorded for the target: not deployed, and no AWS call (the resolver would throw).
      if (!deployedTargets(project).includes(target)) return undefined;
      try {
        return await core.projectManager.resolveDeployedResource(project, {
          target,
          resourceType: "runtime",
          name,
        });
      } catch (error) {
        if (error instanceof ResourceNotFoundError || error instanceof InputValidationError)
          return undefined;
        throw error;
      }
    });
  const describe =
    dependencies.describe ??
    ((deployed: ResolvedDeployedResource) =>
      core.runtime.getRuntime(deployed.id, {
        region: deployed.target.region,
        credentials: deployed.credentialProvider,
      }) as Promise<DeployedRuntimeDescription>);

  const lookupArns =
    dependencies.lookupArns ??
    ((rootPath: string) => lookupProjectArns(core.projectManager, rootPath));

  async function pick(
    ctx: Context,
    flags: ViewFlags,
    command: string,
  ): Promise<{ project: Project; runtime: string; target?: string; place: ViewPlace } | undefined> {
    const cwd = process.cwd();
    const selected = await selectForView({
      cwd,
      flags,
      inProject: ctx.value(ProjectKey),
      lookupArns,
      resolveProject: (rootPath) => core.projectManager.resolve({ filePath: rootPath }),
    });
    if (selected.kind === "one") {
      const place: ViewPlace = isInside(selected.project.rootPath, cwd)
        ? {}
        : { projectDir: relative(cwd, selected.project.rootPath) };
      return { ...selected, place };
    }
    const json = ctx.require(JsonKey);
    if (selected.kind === "runtimes") {
      if (json) ctx.require(JsonRendererKey).renderJson({ runtimes: selected.selection.rows });
      else
        io.stdout.write(
          renderAgentList(selected.selection.rows, selected.selection.target, command),
        );
    } else {
      if (json) ctx.require(JsonRendererKey).renderJson({ projects: selected.selection.rows });
      else io.stdout.write(renderProjectList(selected.selection, command, cwd));
    }
    return undefined;
  }

  return (
    new Router(
      "view",
      "show a Codex runtime's config, and where its results, progress and logs are",
    )
      // Optional: outside a project, the view looks for the Codex projects below the folder.
      .use(withProject({ projectManager: core.projectManager, optional: true }))
      .handler(
        createHandler({
          name: "config",
          description:
            "show the agent's config file (agent-config.json) and where each setting takes effect",
          flags: viewFlags,
          handle: async (ctx, flags) => {
            const picked = await pick(ctx, flags, "agentcore view config");
            if (!picked) return;
            const view = configView(picked.project, picked.runtime, picked.place);
            if (ctx.require(JsonKey)) ctx.require(JsonRendererKey).renderJson(view);
            else io.stdout.write(renderConfigView(view));
          },
        }),
      )
      .handler(
        createHandler({
          name: "outputs",
          description:
            "show where the agent's results, progress (events, logs), config and role are",
          flags: viewFlags,
          handle: async (ctx, flags) => {
            const picked = await pick(ctx, flags, "agentcore view outputs");
            if (!picked) return;
            const { project } = picked;
            // An --arn names the target it was deployed to.
            const target = picked.target ?? flags.target;
            const deployed = await resolveDeployed(project, target, picked.runtime);
            const description = deployed ? await describe(deployed) : undefined;
            const bucket = resultsBucket(description);
            const sessions =
              deployed && bucket
                ? await (dependencies.sessions ?? listSessionsInS3)(deployed, bucket)
                : undefined;
            const view = outputsView(
              project,
              picked.runtime,
              deployed,
              description,
              sessions,
              picked.place,
            );
            if (ctx.require(JsonKey)) ctx.require(JsonRendererKey).renderJson(view);
            else io.stdout.write(renderOutputsView(view));
          },
        }),
      )
  );
}
