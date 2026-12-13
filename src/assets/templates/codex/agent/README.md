# Codex on AgentCore Runtime

This folder is the code of a Codex agent: `agentcore deploy` zips it, with the Codex binary the CLI
adds in `.codex-dist/`, and runs it in an AgentCore Runtime microVM. Each invoke runs the whole
Codex agent loop (`codex exec`) in that microVM; only model inference leaves it, to Amazon Bedrock
Mantle, signed with the Runtime's execution role.

## Files

| File | What it is |
| --- | --- |
| `agent-config.json` | The configuration: model, reasoning effort, system prompt file, approval, sandbox, web search, session timeouts, results. `agentcore view config` shows it. |
| `AGENTS.md` | The system prompt Codex reads in every session. |
| `main.py` | The server AgentCore Runtime runs: one invoke runs `codex exec` once and streams its events back. |
| `sync.py` | Copies the session's workspace to the results bucket after each invoke, writing only what changed. |
| `.codex-dist/` | Written by `agentcore build` and `agentcore deploy`: the pinned Linux Codex package (`bin/codex`, its tool host `bin/codex-code-mode-host`, `codex-path/rg`, `codex-resources/bwrap`). Not in git. |

## Changing the configuration

Edit `agent-config.json`. `agentcore dev` uses `model`, `reasoningEffort`, `systemPromptFile`,
`results.sync` and `results.includeGit` on the next invoke; `session` and `results.retainOnDelete`
do not apply to it. The deployed Runtime uses every setting only after `agentcore deploy`, because
this file is packaged with the agent; a new `model` also updates the execution role, which allows
only the configured model. `agentcore view config` lists this setting by setting.

`webSearch` must stay `"disabled"`: Codex's web search runs on the model service, outside the
microVM, and the server and the deployment both refuse any other value.

## Local and cloud differ in one way: the sandbox

| | Cloud (`agentcore deploy`) | Local (`agentcore dev`) |
| --- | --- | --- |
| Codex binary | the Linux build the CLI pins, from `.codex-dist/` | the `codex` on your PATH: install it first with `npm install -g @openai/codex@0.176.0`. Codex's own docs say `npm install -g @openai/codex` (https://github.com/openai/codex); the version is pinned here so that local runs use the same Codex as the cloud |
| Sandbox | `sandbox.cloud`, `danger-full-access` by default: the microVM is the isolation boundary | `sandbox.local`, `workspace-write`. The server never runs `danger-full-access` on your machine, whatever the config says. |
| Credentials | the Runtime's execution role | your AWS credentials (`AWS_PROFILE`), which need `bedrock-mantle:CreateInference` |
| Workspace | `/tmp/workspace/<session-id>` in the microVM | `.agentcore-dev/workspace/<session-id>` in the project |
| Results | synced to `s3://<bucket>/sessions/<session-id>/` | synced to `.agentcore-dev/results/<session-id>/` (`default/` when the session ID is not 1 to 128 letters, digits, `.`, `_` or `-` starting with a letter or digit) |

## Running locally with `agentcore dev`

- The server uses the AWS credentials and Region of the terminal that starts it. Set them first:
  `export AWS_PROFILE=<profile> AWS_REGION=<region>`. Without `AWS_PROFILE` it uses your default
  identity, and Mantle can refuse it with 403. Without `AWS_REGION` it uses your profile's Region,
  or `us-east-1`.
- Stop the server with Ctrl-C. Closing the terminal does not stop it, and it keeps its port. Check
  the port with `lsof -nP -iTCP:8080 -sTCP:LISTEN`.
- When 8080 is taken, `agentcore dev` prints `Port 8080 is in use; using 8081.` and listens on
  8081, but `agentcore invoke --local` still calls 8080, which may be an old server. Either invoke
  with `agentcore invoke --local --port 8081 ...`, or stop the old server and start `agentcore dev`
  again.

## Where things are

`agentcore view outputs` prints the bucket, the log group and the role of the deployed Runtime.
Run it in this project, or in the folder that holds several agent projects: there it lists them
by creation time with their runtime IDs (the last part of the runtime ARN), and `--name <project>`
or `--arn <runtime ID>` picks one (`--arn` also takes the full ARN). Text output shows no account
ID; `--json` has the full ARNs. `agentcore view config` works the same way.

- Final results: the session's workspace, synced to `s3://<bucket>/sessions/<session-id>/` after each
  invoke, `.git` included. Empty folders do not appear in S3.
- Progress: the events `agentcore invoke` streams back, and the Runtime's logs (`agentcore logs runtime`).
- Did it run: the last event, `{"type": "result"}`. `run_ok` is true when Codex ran without errors: exit code 0, no timeout, and no error event (`error_events`). It does not say the task was done: Codex can try, fail, and answer that it could not; read `final_message` for that. `failed_tool_calls` and the first `errors` are there as hints: a command that fails and is then fixed is normal.
- The results bucket: `results.retainOnDelete` is only what CloudFormation does with it when the
  stack is deleted (`true`: keep it; `false`: delete it, which works only when it is empty).
  `agentcore undeploy` empties and deletes it either way, unless `--keep-results`, which needs
  `results.retainOnDelete` to be `true`.
- To delete the agent's cloud resources (stack, results bucket, log groups) and keep this folder: `agentcore undeploy` (it previews and asks first; `--keep-results` keeps the bucket). Run in the folder above several agent projects, it deletes all of them: use `--name` or `--arn` for one.

## Sessions stop when idle

A session that gets no invoke for `session.idleTimeoutSeconds` (900 by default, at most 28800) is
stopped, and so is one that reaches `session.maxLifetimeSeconds`. Its microVM goes away with the
workspace and the sync manifest in `/tmp`; what was synced to S3 stays. A later invoke with the same
session ID starts a new microVM with an empty workspace. Its sync writes the new files next to the
earlier ones and deletes none of them, and every result of that microVM says so in
`results.warnings`. To keep working on the same files, invoke again before the session is idle for
that long, or raise `session.idleTimeoutSeconds` and deploy.
