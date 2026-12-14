# Codex on AgentCore Runtime (`--template agent-codex`)

Start here to read this feature. Everything it adds lives in two folders:

- `src/thirdPartyAgents/codex/` (this folder): the TypeScript the CLI runs, and its tests.
- `src/assets/templates/codex/`: the files `agentcore create` copies into a new project,
  `agent/` into `app/<runtime>/` and `cdk/` into `agentcore/cdk/lib/`.

The rest of the CLI only calls in, at the hook points listed below.

## How it works, from `create` to `invoke`

```
agentcore create --name P --template agent-codex
agentcore deploy
agentcore invoke --payload '{"prompt":"..."}'
agentcore view config | agentcore view outputs
```

1. **`create`**
   - `--template agent-codex` is one entry of the template table (`template.ts`, `CODEX_SHORTCUT`).
   - The Region is checked first: it must have Amazon Bedrock Mantle (`region.ts`). `deploy` checks
     it again (`assertCodexDeployRegion`), since it deploys to the target's Region, which can differ.
   - The resolver (`resolver.ts`) copies `templates/codex/agent/` into `app/agent/` and writes the
     runtime to `agentcore.json`: CodeZip, `PYTHON_3_14`, platform V2, OTEL off, and the tag
     `agentcore:template=Codex`. Everything else keys off that tag.
   - `cdkFiles.ts` puts `templates/codex/cdk/cdk-stack.ts` (the default stack plus three lines) and
     `agent-resources.ts` into the project's `agentcore/cdk/lib/`.
   - `createNote.ts` prints this template's next steps in place of the default ones: `deploy`, a
     complete `invoke --runtime agent` example, `view outputs`, then `dev` as optional (it needs
     Codex on the machine), and where the config is and how to view and change it.
2. **`build` / `deploy`**
   - Before synth zips the code, `stage.ts` copies the pinned Codex package into
     `app/agent/.codex-dist/`. The package is downloaded and checked once by `release.ts`, using
     the tag and SHA-256 in `release.json`, and cached in `~/.agentcore/codex/`.
   - Then synth runs the project's CDK. `agent-resources.ts` reads `app/agent/agent-config.json`,
     creates the results bucket and a least-privilege execution role in the project's own stack, and
     edits the runtime's spec before `AgentCoreApplication` reads it. The edits are:
     - `executionRoleArn` = our role, so the CDK library adds none of its default permissions;
     - the S3 bucket mount at `/mnt/results`, prefix `sessions/{runtimeSessionId}/`;
     - the session idle timeout and maximum lifetime.
   - After `AgentCoreApplication` it grants the role its permissions:
     - Mantle inference for the configured model only;
     - this runtime's logs only;
     - the invoking session's S3 prefix only (`${aws:AgentCoreRuntimeSourceSid}`).
   - It also adds the bucket name as `AGENT_RESULTS_BUCKET`, and stack outputs.
3. **`invoke`**
   - The runtime runs `app/agent/main.py` (a `BedrockAgentCoreApp`). It writes Codex's
     `config.toml` and the system prompt into `$CODEX_HOME`, then runs
     `.codex-dist/bin/codex exec --json` in `/tmp/workspace/<session-id>` and streams every event
     back.
   - When the run ends, whatever the outcome, `sync.py` copies the workspace to the S3 mount,
     writing only what changed.
   - The last event is `{"type": "result"}`, with `run_ok`, `final_message` and `results`.
4. **`view config` / `view outputs`** (`view.ts`, which runtime: `select.ts`)
   - One agent is one project, in its own folder; a main agent that starts a sub-agent creates
     another project (`agentcore create`) beside its own. The view works on projects:
     - in a project, or any folder below it: that project. With one Codex runtime (the usual case)
       it is shown; with several, the one whose code folder you are in, or `--name` / `--arn`, or
       a list;
     - outside any project (the folder that holds the agents, say `my-agents/`): the Codex projects
       below it, found by `scanProjects` (2 levels down by default, `--depth 1-5`; never inside a
       project; dot folders, `node_modules`, `__pycache__`, `dist`, `build`, `cdk.out` and `venv`
       skipped; symlinks not followed; at most 2000 folders). One is shown; several are listed by
       creation time (the runtime's `agentcore:created-at` tag, UTC to the second) with their
       agent type, runtime ID and path, and `--name <project>` or `--arn <runtime ID>` picks one.
       `--name` and `--arn` exclude each other. Nothing is stored for this: it is read from each
       project every time.
     - Text output shows no account ID, so a list can be shown on screen: a runtime by its runtime
       ID (the last part of its ARN, `runtimeIdOf` in `select.ts`), the execution role by its name.
       `--json` keeps the full ARNs. `--arn` takes the full ARN or the runtime ID.
     - The ARNs come from each project's deployed stack, read-only (`lookupProjectArns` in
       `view.ts`, the same lookup as `agentcore status`: STS and CloudFormation `DescribeStacks`).
       `agentcore/.cli/deployed-state.json` records only the stack (`stackArn`), not the runtime
       ARN; it only tells which targets to look up, so a project never deployed costs no AWS
       call. The lookup runs only for a list and for `--arn`; a stack that cannot be read shows as
       `unknown: could not read the stack ...`, not as `not deployed`.
     - Shown from outside the project (with `--name` or `--arn`, or the one project found), the
       paths it prints get the project folder in front, and the commands that must run in the
       project (`agentcore logs`, `agentcore view config`) a `cd <folder> &&`.
   - `view config` reads `agent-config.json`.
   - `view outputs` also reads the deployed runtime (read-only `GetAgentRuntime`, and the stack
     through the CLI's own resolver) and names the results location, the log group, the config and
     the role, and lists the sessions that have results (up to ten, by name, with the total; a
     listing that fails is only a hint).
5. **Deleting the cloud resources: `agentcore undeploy`** (`undeploy.ts`)
   - Which projects: the view's rules. In a project, that one; outside one, every Codex project
     below the folder (the same scan), or only the one `--name <project>` or `--arn <runtime ID>`
     picks. The preview names each runtime by its runtime ID.
     Other projects are never touched, and no project folder is deleted.
   - It previews every resource of every project, says in capitals that the results buckets are
     deleted and cannot be recovered (`--keep-results` keeps them), and asks for the word
     `delete` ("Type 'delete' to delete all N projects listed above"). `--dry-run` only
     previews; `--yes` does not ask; off a terminal it needs `--yes`.
   - For each project and each target it was deployed to: 0. records the stack, the bucket and
     the log groups in `agentcore/.cli/codex-undeploy.json` (once the stack is gone they cannot be
     looked up); 1. empties the results bucket (a bucket in the stack must be empty for the stack
     to go); 2. deletes the stack the CLI's way, `remove all` then a deploy that tears it down,
     which keeps the deployed state right (CloudFormation deletes the runtime before its role and
     policy); `agentcore.json` is backed up first and put back after, so `agentcore deploy`
     brings the agent back; 3. empties the bucket again and deletes it; 4. deletes the runtime's
     log groups (they exist from the deploy on, invoked or not).
   - Every step skips what is gone, so running it again finishes an earlier run; a backup left by
     an interrupted run is put back first. A failed project does not stop the others: the
     summary gives each one's status and reason, and the exit code is non-zero.
   - `--keep-results` refuses a project whose bucket is in its stack (`results.retainOnDelete`
     false): deleting the stack would delete the bucket, and fail while it holds results.

`agentcore dev` needs no hook point: the CLI's CodeZip dev runner runs `uvicorn main:app`, and
`main.py` switches to local mode on `LOCAL_DEV=1`:

- Codex from PATH;
- the `workspace-write` sandbox, never `danger-full-access`;
- folders under `<project>/.agentcore-dev/`.

## Hook points in the existing code

Each one only imports and calls `src/thirdPartyAgents/index.ts`, or for hooks 9 and 10 (the two commands) `src/thirdPartyAgents/handlers.ts`; both serve every registered agent. Line numbers are on branch `codex-codezip`, based on
upstream `v1.x` `efe9c22` (v1.7.0).

| #   | File:line                                           | Change                                                                                                                                                                       | Why it has to be there                                                                                                                                              |
| --- | --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | `src/handlers/project/types.ts:93`                  | `"codex"` and `"cc"` added to the `framework` enum                                                                                                                           | The CLI picks a template's resolver by framework; the schema refuses any other value                                                                                |
| 2   | `src/handlers/project/shortcuts.ts:19, 269`         | imports, and `[CODEX_TEMPLATE_NAME]: CODEX_SHORTCUT`, `[CC_TEMPLATE_NAME]: CC_SHORTCUT` in `RUNTIME_TEMPLATE_SHORTCUTS`                                                      | `--template` accepts only the names in this table                                                                                                                   |
| 3   | `src/handlers/project/shortcuts.ts:306`             | `codex: 5`, `cc: 6` in `FRAMEWORK_ORDER`                                                                                                                                     | The record must name every framework (tsc); it orders the template list                                                                                             |
| 4   | `src/core/project/templates/runtime.ts:22, 609-610` | import, and an early return of `thirdPartyRuntimeResolver(framework, config, buildRuntimeSpec)` in `getRuntimeTemplateResolver`                                              | Every runtime template resolves through this function. The early return follows the Bedrock Agent import's; `buildRuntimeSpec` is passed in, so nothing is exported |
| 5   | `src/handlers/project/create/region.ts:11, 15`      | import, and `assertThirdPartyRegion(input, region)` first in `validateCreateRegionSupport`                                                                                   | All create-time Region checks are here. It must come before the early return for non-China Regions                                                                  |
| 6   | `src/handlers/project/create/index.ts:48, 215-216`  | import, and `thirdPartyNextSteps(...) ??` in front of the default next steps: the codex template prints its own, every other template the default                            | Where create prints what to do next. The default starts with `agentcore dev`, which needs Codex installed locally, and its invoke needs `--runtime`                 |
| 7   | `src/core/project/templates/project.ts:24, 111`     | import, and `await addThirdPartyCdkFiles(...)` before `createProjectTree` returns                                                                                            | Where the new project's file tree, its CDK app included, is put together before it is written                                                                       |
| 8   | `src/core/project/backends/cdk.ts:23, 402-406`      | import, and one `stageThirdPartyCodeZip(...)` call (5 lines as formatted) after the box staging                                                                              | The binary must be in the code folder before synth zips it; box stages its binary at the same point                                                                 |
| 9   | `src/handlers/project/index.ts:31, 92`              | import from `src/thirdPartyAgents/handlers.ts`, and `createThirdPartyViewHandler(core, io)` in the project command list                                                      | Where the project commands are registered                                                                                                                           |
| 10  | `src/handlers/project/index.ts:31, 85`              | import from `src/thirdPartyAgents/handlers.ts`, and `createUndeployHandler(core, io)` in the project command list, after deploy                                              | Same: `agentcore undeploy` is a project command                                                                                                                     |
| 11  | `src/core/project/manager.tsx:100, 2103, 2138`      | import, and `assertThirdPartyDeployRegion(...)` beside each `assertRuntimeV2RegionSupported` in `deploy`: before the default target is created, and once the target is known | Every deploy path comes through `ProjectManager.deploy`. The first call stops before STS and `aws-targets.json`; undeploy deploys an emptied project, which passes  |

Existing tests changed because the lists they pin grew: `src/handlers/project/shortcuts.test.ts:28-29`
(the template order, now with `agent-cc`) and `:125-127` (templates that tag their runtime, now with
`ClaudeCode`), `src/handlers/project/create/create.screen.test.tsx:967` (the wizard walks at most 20
templates down to `agent-typescript-strands`, not 10: `agent-cc` sorts before it), and
`src/handlers/root.test.tsx:17, 21` (the Project commands in help order, now with `undeploy` and `view`). `src/core/project/runtimeBuild.ts` (`isFile`) and `src/core/project/backends/boxRelease.ts`
(`publishInstall`) now import those two from `src/io/installCache.ts` and export them as before, so
the release.ts files can import them without importing `src/core/` (which would close a cycle back
to `../agents.ts`). No other existing file changed.

## Files in this folder

Since the shared code moved out (phase 1 of adding a second agent), this folder holds only what is
Codex's own; everything every third-party agent shares is in `../common/`, and `../agents.ts` lists
the agents. The other files here re-export the common code under their Codex names, so imports and
tests stay as they were.

| File                                                                                         | What it does                                                                                                |
| -------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `profile.ts`                                                                                 | `CODEX_AGENT`, the profile `../agents.ts` registers; `CODEX_CONFIG_FIELD_EFFECTS` (`view config`)           |
| `template.ts`                                                                                | Template name, the `Codex` tag, the asset folder, `.codex-dist`, the template table entry, `isCodexRuntime` |
| `createNote.ts`                                                                              | The next steps and the config note create prints for this template                                          |
| `release.json`                                                                               | The pinned Codex package: tag, asset, SHA-256, and the files kept from it                                   |
| `release.ts`                                                                                 | Downloads the package with curl, checks its SHA-256, keeps the listed files with their modes, caches them   |
| `region.ts`, `resolver.ts`, `stage.ts`, `cdkFiles.ts`, `view.ts`, `select.ts`, `undeploy.ts` | Codex names for the code in `../common/`                                                                    |
| `*.test.ts`, `release-test-support.ts`                                                       | Unit tests (`bun test src/thirdPartyAgents`); the fake package they use                                     |
| `projectGolden.test.ts`, `__fixtures__/agent-codex-project.golden.json`                      | Every file `create --template agent-codex` writes, by sha256, recorded before the refactor                  |

In `../common/` (shared by every third-party agent):

| File          | What it does                                                                                                                               |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
| `agent.ts`    | The `ThirdPartyAgent` profile type; `agent-config.json`, the created-at tag, the shared asset folders                                      |
| `region.ts`   | The Regions with Bedrock Mantle; the create and deploy checks                                                                              |
| `resolver.ts` | Writes the runtime spec, copies the agent's folder and `templates/thirdparty-shared/agent/`; refuses an `executionRoleArn` and platform V1 |
| `cdkFiles.ts` | Adds `templates/thirdparty-shared/cdk/` to a new project's CDK app; the three lines the stack copy adds                                    |
| `stage.ts`    | Rewrites `<codeLocation>/<distDir>/` with an agent's cached package for each of its runtimes                                               |
| `view.ts`     | `agentcore view config` and `agentcore view outputs`                                                                                       |
| `select.ts`   | Which runtime the view shows: in a project, or across the projects below the folder (the scan)                                             |
| `undeploy.ts` | `agentcore undeploy`: which projects, the preview, the question, each project's undeploy, the summary                                      |

`../index.ts` is what the hooks call (`thirdPartyRuntimeResolver`, `assertThirdPartyRegion`,
`assertThirdPartyDeployRegion`, `thirdPartyNextSteps`, `addThirdPartyCdkFiles`, `stageThirdPartyCodeZip`);
`../handlers.ts` holds the two commands (`createThirdPartyViewHandler`, `createUndeployHandler`), apart
because they import the TUI and middleware, which import `src/core/`, and `src/core/` imports `../index.ts`.

Copied into projects: `src/assets/templates/codex/agent/` (Codex's own) and
`src/assets/templates/thirdparty-shared/` (every agent's). The shared folder is ours, not upstream's
`templates/shared/`.

| File                                                  | What it does                                                                                   |
| ----------------------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `codex/agent/main.py`                                 | The server the runtime runs; see its docstring                                                 |
| `codex/agent/agent-config.json`                       | The config, with its defaults                                                                  |
| `codex/agent/AGENTS.md`                               | The default system prompt                                                                      |
| `codex/agent/pyproject.toml`, `codex/agent/README.md` | The agent's dependencies; the user's guide to the folder                                       |
| `thirdparty-shared/agent/sync.py`                     | Workspace to S3 mount, writing only changes                                                    |
| `thirdparty-shared/cdk/cdk-stack.ts`                  | The default `src/assets/cdk/lib/cdk-stack.ts` plus three lines (checked by `cdkFiles.test.ts`) |
| `thirdparty-shared/cdk/agent-resources.ts`            | Bucket, role, mount, lifetimes, outputs                                                        |
| `thirdparty-shared/cdk/ids.ts`                        | `idFor`: a construct ID per runtime name, never the same for two names (`ids.test.ts`)         |

## Tests

| What                     | Where                                  | How to run                                                                                                                   |
| ------------------------ | -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| CLI side                 | `src/thirdPartyAgents/codex/*.test.ts` | `bun test src/thirdPartyAgents/codex`                                                                                        |
| Server and sync          | `e2eTest/codex/test_*.py`              | `uv run --no-project --with pytest --with "bedrock-agentcore>=1.18.1,<2" python -m pytest e2eTest/codex -p no:cacheprovider` |
| Project CDK (synth only) | `e2eTest/codex/synth.test.ts`          | see below                                                                                                                    |

The synth test creates a project, runs `agentcore build`, and checks the CloudFormation template.
It is what notices a change inside `@aws/agentcore-cdk` that `agent-resources.ts` relies on. Run it
after every change to `templates/codex/cdk/` and after every bump of the `@aws/agentcore-cdk` pin.

It needs AWS credentials, because `build` resolves the account. Through `bun run test:e2e` it also
runs `e2eTest/setup.ts`, which **deletes stale `AgentCore-e2e*` stacks in the Region**. Run it only
in an account where that is fine:

```bash
bun run build && AGENTCORE_CLI_PATH="node $PWD/dist/index.js" bun run test:e2e -- e2eTest/codex
```

## Upgrading

- **Codex:** in the new release, check the file list of the `codex-package-<target>.tar.gz` asset.
  Update `release.json`: the tag, the SHA-256 (GitHub shows it as the asset's digest), and the files
  if the layout changed. Run the tests, then one invoke whose `run_ok` is true and whose tools ran.
- **`@aws/agentcore-cdk`:** run the synth test.
- **Upstream changed `src/assets/cdk/lib/cdk-stack.ts`:** `cdkFiles.test.ts` fails until the same
  change is made in `templates/codex/cdk/cdk-stack.ts`.
