import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createRootHandler } from "../../handlers";
import {
  createSilentLogger,
  inTempDirectory,
  TestCoreClient,
  TestGlobalConfigAccessor,
  testIO,
} from "../../testing";
import {
  configView,
  listSessions,
  outputsView,
  renderOutputsView,
  roleNameOf,
  shellPath,
} from "./view";

const cleanups: Array<() => Promise<void>> = [];
afterEach(() => Promise.all(cleanups.splice(0).map((cleanup) => cleanup())));

async function run(args: string[], cwd?: string) {
  const io = testIO();
  const root = createRootHandler(new TestCoreClient(), {
    io: io.io,
    globalConfigAccessor: new TestGlobalConfigAccessor(),
    logger: createSilentLogger(),
  });
  const previous = process.cwd();
  if (cwd) process.chdir(cwd);
  try {
    await root.route(["node", "agentcore", ...args]);
  } finally {
    process.chdir(previous);
  }
  return io;
}

async function create(template: string) {
  const { path: directory, cleanup } = await inTempDirectory();
  cleanups.push(cleanup);
  await run(
    [
      "create",
      "--name",
      "Proj",
      "--template",
      template,
      "--region",
      "us-west-2",
      "--skip-install",
      "--skip-git",
    ],
    directory,
  );
  const rootPath = join(directory, "Proj");
  const spec = JSON.parse(readFileSync(join(rootPath, "agentcore", "agentcore.json"), "utf8"));
  return { rootPath, project: { rootPath, spec } };
}

describe("agentcore view config", () => {
  test("prints the config file, its path, and where each setting takes effect", async () => {
    const { rootPath } = await create("agent-codex");
    const out = (await run(["view", "config"], rootPath)).stdout();
    expect(out).toContain("Runtime 'agent' (codex): app/agent/agent-config.json");
    expect(out).toContain("System prompt: app/agent/AGENTS.md");
    expect(out).toContain('"model": "openai.gpt-5.6-luna"');
    expect(out).toContain('"webSearch": "disabled"');
    expect(out).toContain("To change it, edit app/agent/agent-config.json.");
    expect(out).toMatch(
      /model\s+next invoke under agentcore dev; the deployed Runtime and its execution role/,
    );
    // The config is packaged with the agent: the deployed Runtime sees no edit before a deploy.
    expect(out).toMatch(
      /results\s+sync, includeGit: agentcore dev uses them at the next invoke; the deployed Runtime after agentcore deploy\. retainOnDelete: after agentcore deploy\./,
    );
  });

  test("shows an edit at once, with nothing to deploy", async () => {
    const { rootPath } = await create("agent-codex");
    const path = join(rootPath, "app", "agent", "agent-config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(path, JSON.stringify({ ...config, reasoningEffort: "high" }));
    expect((await run(["view", "config"], rootPath)).stdout()).toContain(
      '"reasoningEffort": "high"',
    );
  });

  test("--json prints the same view as JSON", async () => {
    const { rootPath } = await create("agent-codex");
    const view = JSON.parse((await run(["view", "config", "--json"], rootPath)).stdout());
    expect(view).toMatchObject({
      runtime: "agent",
      agent: "codex",
      path: "app/agent/agent-config.json",
    });
    expect(view.config.sandbox).toEqual({ cloud: "danger-full-access", local: "workspace-write" });
  });

  test("says so in a project without a Codex runtime", async () => {
    const { rootPath } = await create("agent-python-minimal");
    await expect(run(["view", "config"], rootPath)).rejects.toThrow(
      "this project has no Codex or Claude Code runtime",
    );
  });
});

describe("agentcore view outputs", () => {
  const deployed = {
    id: "Proj_default_agent-AbCdEf1234",
    target: { name: "default", region: "us-west-2" },
  };
  const description = {
    roleArn: "arn:aws:iam::123456789012:role/proj-agentExecutionRole",
    filesystemConfigurations: [
      { s3BucketMount: { bucket: "proj-results-bucket", prefix: "sessions/{runtimeSessionId}/" } },
    ],
    lifecycleConfiguration: { idleRuntimeSessionTimeout: 600 },
  };

  test("names the results location, the log group, the config and the role of the deployed runtime", async () => {
    const { project } = await create("agent-codex");
    const view = outputsView(project, undefined, deployed, description);
    expect(view.results.location).toBe("s3://proj-results-bucket/sessions/<session-id>/");
    expect(view.results.keptWhenStackIsDeleted).toBe(true);
    expect(view.progress.logGroup).toBe(
      "/aws/bedrock-agentcore/runtimes/Proj_default_agent-AbCdEf1234-DEFAULT",
    );
    expect(view.progress.logsCommand).toBe("agentcore logs runtime --name agent");
    expect(view.config).toBe("app/agent/agent-config.json");
    expect(view.executionRole).toBe(description.roleArn);
    expect(view.notes.join("\n")).toContain("A session idle for 600 seconds is stopped");

    const text = renderOutputsView(view);
    expect(text).toContain("Runtime 'agent' (codex) on target 'default' (us-west-2)");
    // retainOnDelete is only the stack's removal policy; undeploy deletes the bucket anyway.
    expect(text).toContain(
      "  results.retainOnDelete true: deleting the stack another way keeps the bucket; agentcore undeploy deletes it unless --keep-results",
    );
    expect(text).not.toContain("kept when the project is deleted");
    expect(text).toContain("aws s3 ls s3://proj-results-bucket/sessions/");
    expect(text).toContain("empty folders do not appear in S3");
    // Text shows the role name only; the ARN (with the account ID) stays in --json.
    expect(text).toContain("Execution role\n  proj-agentExecutionRole");
    expect(text).not.toContain("arn:");
    expect(text).not.toContain("123456789012");
  });

  test("roleNameOf keeps only the name, also for a role with a path", () => {
    expect(roleNameOf("arn:aws:iam::123456789012:role/service-role/my-role")).toBe("my-role");
  });

  test("falls back to the results bucket variable when the mount is not reported", async () => {
    const { project } = await create("agent-codex");
    const view = outputsView(project, undefined, deployed, {
      environmentVariables: { AGENT_RESULTS_BUCKET: "env-bucket" },
    });
    expect(view.results.location).toBe("s3://env-bucket/sessions/<session-id>/");
  });

  test("before deploy, says it is not deployed and still names the local places", async () => {
    const { project } = await create("agent-codex");
    const view = outputsView(project, undefined, undefined, undefined);
    expect(view.deployed).toBe(false);
    expect(view.results.location).toBeUndefined();
    const text = renderOutputsView(view);
    expect(text).toContain("not deployed to this target; run 'agentcore deploy'");
    expect(text).toContain("app/agent/agent-config.json");
  });

  test("follows agent-config.json: no sync, and a bucket deleted with the project", async () => {
    const { rootPath, project } = await create("agent-codex");
    const path = join(rootPath, "app", "agent", "agent-config.json");
    const config = JSON.parse(readFileSync(path, "utf8"));
    writeFileSync(
      path,
      JSON.stringify({
        ...config,
        results: { sync: false, includeGit: true, retainOnDelete: false },
      }),
    );
    const view = outputsView(project, undefined, deployed, description);
    expect(view.results.enabled).toBe(false);
    expect(view.results.keptWhenStackIsDeleted).toBe(false);
    expect(renderOutputsView(view)).toContain("not synced (results.sync is false)");
    expect(renderOutputsView(view)).toContain(
      "  results.retainOnDelete false: the bucket is deleted with the stack (only when empty); agentcore undeploy empties and deletes it, and refuses --keep-results",
    );
  });

  test("the config view and the outputs view agree on the runtime", async () => {
    const { project } = await create("agent-codex");
    expect(outputsView(project, undefined, undefined, undefined).runtime).toBe(
      configView(project).runtime,
    );
  });
});

describe("the sessions in view outputs", () => {
  const prefixes = (from: number, count: number) =>
    Array.from({ length: count }, (_, i) => `sessions/s-${String(from + i).padStart(3, "0")}/`);

  test("lists every page, shows the first ten by name, and counts them all", async () => {
    const pages: Record<string, { prefixes: string[]; next?: string }> = {
      first: { prefixes: prefixes(0, 7), next: "page-2" },
      "page-2": { prefixes: prefixes(7, 5) },
    };
    const tokens: Array<string | undefined> = [];
    const listing = await listSessions(async (token) => {
      tokens.push(token);
      return pages[token ?? "first"]!;
    });
    expect(tokens).toEqual([undefined, "page-2"]);
    expect(listing).toEqual({
      ids: prefixes(0, 10).map((p) => p.slice(9, -1)),
      total: 12,
      more: false,
    });
  });

  test("stops counting after ten pages and says there are more", async () => {
    let calls = 0;
    const listing = await listSessions(async () => {
      calls += 1;
      return { prefixes: prefixes(calls * 1000, 1000), next: "again" };
    });
    expect(calls).toBe(10);
    expect(listing).toMatchObject({ total: 10000, more: true });
  });

  test("turns a failed listing into an error, without throwing", async () => {
    const listing = await listSessions(async () => {
      throw new Error("AccessDenied: not authorized to perform s3:ListBucket");
    });
    expect(listing).toEqual({ error: "AccessDenied: not authorized to perform s3:ListBucket" });
  });

  const deployedRuntime = {
    id: "Proj_default_agent-AbC",
    target: { name: "default", region: "us-west-2" },
  };
  const bucketDescription = { filesystemConfigurations: [{ s3BucketMount: { bucket: "b1" } }] };

  test("prints the real paths of the sessions, and how many there are", async () => {
    const { project } = await create("agent-codex");
    const ids = ["s-000", "s-001"];
    const text = renderOutputsView(
      outputsView(project, undefined, deployedRuntime, bucketDescription, {
        ids,
        total: 12,
        more: false,
      }),
    );
    expect(text).toContain(
      "  sessions (2 of 12, by name):\n    s3://b1/sessions/s-000/\n    s3://b1/sessions/s-001/",
    );
  });

  test("says when there is no session yet, and when the listing failed", async () => {
    const { project } = await create("agent-codex");
    expect(
      renderOutputsView(
        outputsView(project, undefined, deployedRuntime, bucketDescription, {
          ids: [],
          total: 0,
          more: false,
        }),
      ),
    ).toContain("no session has results yet");
    const failed = renderOutputsView(
      outputsView(project, undefined, deployedRuntime, bucketDescription, {
        error: "AccessDenied",
      }),
    );
    expect(failed).toContain("(could not list the sessions: AccessDenied)");
    // The way to list them by hand stays.
    expect(failed).toContain("list the sessions: aws s3 ls s3://b1/sessions/");
  });

  test("lists nothing before deploy", async () => {
    const { project } = await create("agent-codex");
    expect(renderOutputsView(outputsView(project, undefined, undefined, undefined))).not.toContain(
      "sessions (",
    );
  });
});

describe("the view, shown from outside the project", () => {
  const deployed = {
    id: "Proj_default_agent-AbC",
    target: { name: "default", region: "us-west-2" },
  };

  test("puts the project folder in front of paths, and a cd in front of project commands", async () => {
    const { project } = await create("agent-codex");
    const view = outputsView(project, undefined, deployed, undefined, undefined, {
      projectDir: "subAgent1",
    });
    expect(view.progress.logsCommand).toBe("cd subAgent1 && agentcore logs runtime --name agent");
    expect(view.config).toBe("subAgent1/app/agent/agent-config.json");
    expect(view.configCommand).toBe("cd subAgent1 && agentcore view config");
    expect(view.results.local).toBe(
      "subAgent1/.agentcore-dev/results/<session-id>/ (agentcore dev)",
    );
    const text = renderOutputsView(view);
    expect(text).toContain("  read them: cd subAgent1 && agentcore logs runtime --name agent");
    expect(text).toContain(
      "  subAgent1/app/agent/agent-config.json (cd subAgent1 && agentcore view config)",
    );
  });

  test("in the project, everything stays relative to it", async () => {
    const { project } = await create("agent-codex");
    const view = outputsView(project, undefined, deployed, undefined);
    expect(view.progress.logsCommand).toBe("agentcore logs runtime --name agent");
    expect(view.config).toBe("app/agent/agent-config.json");
    expect(configView(project).path).toBe("app/agent/agent-config.json");
  });

  test("quotes a folder a shell would split", () => {
    expect(shellPath("subAgent1")).toBe("subAgent1");
    expect(shellPath("my agents/sub")).toBe("'my agents/sub'");
    expect(shellPath("it's")).toBe("'it'\\''s'");
  });
});
