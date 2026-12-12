import { readFileSync } from "node:fs";
import { join } from "node:path";
import z from "zod";
import { DEFAULT_ENDPOINT_QUALIFIER, runtimeLogGroup } from "../../core/observability/index";
import { InputValidationError, ResourceNotFoundError } from "../../errors";
import type { AppIO } from "../../io";
import { withProject } from "../../middleware";
import { DEFAULT_TARGET_NAME } from "../../projectSchemas/aws-targets";
import type { ProjectRuntime } from "../../projectSchemas/runtime";
import { createHandler, flag, ProjectKey, Router } from "../../router";
import type { Core } from "../../handlers/types";
import type { Project, ResolvedDeployedResource } from "../../handlers/project/types";
import { JsonKey } from "../../handlers/keys";
import { JsonRendererKey } from "../../tui";
import { CODEX_CONFIG_FILE, isCodexRuntime } from "./template";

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
    "sync and includeGit: next invoke; retainOnDelete: the results bucket, after agentcore deploy",
};

type AgentRuntime = Pick<ProjectRuntime, "name" | "codeLocation" | "tags">;

/** The third-party agent runtimes of the project. */
export function agentRuntimes(project: Pick<Project, "spec">): AgentRuntime[] {
  return project.spec.runtimes.filter(isCodexRuntime);
}

export function selectAgentRuntime(
  project: Pick<Project, "spec">,
  name: string | undefined,
): AgentRuntime {
  const runtimes = agentRuntimes(project);
  if (name !== undefined) {
    const runtime = runtimes.find((candidate) => candidate.name === name);
    if (runtime) return runtime;
    throw new ResourceNotFoundError(
      `no Codex runtime '${name}' in this project. Codex runtimes: ${runtimes.map((r) => r.name).join(", ") || "none"}.`,
    );
  }
  if (runtimes.length === 1) return runtimes[0]!;
  if (runtimes.length === 0) {
    throw new InputValidationError(
      "this project has no Codex runtime: 'agentcore view' shows the config and outputs of a project created with --template agent-codex",
    );
  }
  throw new InputValidationError(
    `the project has several Codex runtimes; pass --name: ${runtimes.map((r) => r.name).join(", ")}.`,
  );
}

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

export function configView(project: Pick<Project, "rootPath" | "spec">, name?: string) {
  const runtime = selectAgentRuntime(project, name);
  const { path, config } = readAgentConfig(project, runtime);
  return {
    runtime: runtime.name,
    agent: String(config.agent ?? "codex"),
    path,
    systemPrompt:
      typeof config.systemPromptFile === "string"
        ? `${runtime.codeLocation}/${config.systemPromptFile}`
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
) {
  const { runtime, agent, path, config } = configView(project, name);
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
      keptWhenProjectIsDeleted: results.retainOnDelete !== false,
      sessions:
        sessions && bucket && !("error" in sessions)
          ? {
              shown: sessions.ids.map((id) => `s3://${bucket}/sessions/${id}/`),
              total: sessions.total,
              more: sessions.more,
            }
          : undefined,
      sessionsError: sessions && "error" in sessions ? sessions.error : undefined,
      local: `.agentcore-dev/results/<session-id>/ (agentcore dev)`,
    },
    progress: {
      stream:
        'the events \'agentcore invoke\' streams back; the last one, {"type": "result"}, has run_ok, final_message and results',
      logGroup,
      logsCommand: `agentcore logs runtime --name ${runtime}`,
    },
    config: path,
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
    `  .git included: ${view.results.includesGit ? "yes" : "no"}; kept when the project is deleted: ${view.results.keptWhenProjectIsDeleted ? "yes" : "no"} (results.retainOnDelete)`,
    `  local: ${view.results.local}`,
    "",
    "Progress",
    `  ${view.progress.stream}`,
    ...(view.progress.logGroup ? [`  logs: ${view.progress.logGroup}`] : []),
    `  read them: ${view.progress.logsCommand}`,
    "",
    "Configuration",
    `  ${view.config} (agentcore view config)`,
    ...(view.executionRole ? ["", "Execution role", `  ${view.executionRole}`] : []),
    "",
    "Notes",
    ...view.notes.map((note) => `  - ${note}`),
    "",
  ];
  return lines.join("\n");
}

const nameFlag = flag("name", "the Codex runtime in this project", z.string().optional());

export type ViewDependencies = {
  /** The deployed runtime, or undefined when it is not deployed to the target. */
  resolveDeployed?: (
    project: Project,
    target: string,
    name: string,
  ) => Promise<ResolvedDeployedResource | undefined>;
  describe?: (deployed: ResolvedDeployedResource) => Promise<DeployedRuntimeDescription>;
  sessions?: (deployed: ResolvedDeployedResource, bucket: string) => Promise<SessionListing>;
};

export function createCodexViewHandler(
  core: Core,
  io: AppIO,
  dependencies: ViewDependencies = {},
): Router {
  const resolveDeployed =
    dependencies.resolveDeployed ??
    (async (project: Project, target: string, name: string) => {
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

  return new Router(
    "view",
    "show a Codex runtime's config, and where its results, progress and logs are",
  )
    .use(withProject({ projectManager: core.projectManager }))
    .handler(
      createHandler({
        name: "config",
        description:
          "show the agent's config file (agent-config.json) and where each setting takes effect",
        flags: [nameFlag],
        handle: async (ctx, flags) => {
          const view = configView(ctx.require(ProjectKey), flags.name);
          if (ctx.require(JsonKey)) ctx.require(JsonRendererKey).renderJson(view);
          else io.stdout.write(renderConfigView(view));
        },
      }),
    )
    .handler(
      createHandler({
        name: "outputs",
        description: "show where the agent's results, progress (events, logs), config and role are",
        flags: [
          nameFlag,
          flag(
            "target",
            "project deployment target",
            z.string().min(1).default(DEFAULT_TARGET_NAME),
          ),
        ],
        handle: async (ctx, flags) => {
          const project = ctx.require(ProjectKey);
          const runtime = selectAgentRuntime(project, flags.name);
          const deployed = await resolveDeployed(project, flags.target, runtime.name);
          const description = deployed ? await describe(deployed) : undefined;
          const bucket = resultsBucket(description);
          const sessions =
            deployed && bucket
              ? await (dependencies.sessions ?? listSessionsInS3)(deployed, bucket)
              : undefined;
          const view = outputsView(project, runtime.name, deployed, description, sessions);
          if (ctx.require(JsonKey)) ctx.require(JsonRendererKey).renderJson(view);
          else io.stdout.write(renderOutputsView(view));
        },
      }),
    );
}
