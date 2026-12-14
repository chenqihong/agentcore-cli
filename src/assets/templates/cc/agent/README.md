# Claude Code (cc) on AgentCore Runtime

This folder is the code of a cc agent: `agentcore deploy` zips it, with the cc binary the CLI adds
in `.cc-dist/`, and runs it in an AgentCore Runtime microVM. Each invoke runs the whole cc agent
loop (`claude -p`) in that microVM; only model inference leaves it, to Amazon Bedrock Mantle
(`CLAUDE_CODE_USE_MANTLE=1`), signed with the Runtime's execution role.

## Files

| File | What it is |
| --- | --- |
| `agent-config.json` | The configuration: model, system prompt file, permission mode, tools, web search, session timeouts, results. `agentcore view config` shows it. |
| `AGENTS.md` | The system prompt, appended to cc's own (`--append-system-prompt-file`). |
| `main.py` | The server AgentCore Runtime runs: one invoke runs `claude -p` once and streams its events back. |
| `sync.py` | Copies the session's workspace to the results bucket after each invoke, writing only what changed. |
| `.cc-dist/` | Written by `agentcore build` and `agentcore deploy`: the pinned cc binary for Linux ARM64 (`bin/claude`). Not in git. |

## Changing the configuration

Edit `agent-config.json`. `agentcore dev` uses `model`, `systemPromptFile`, `permissionMode.local`,
`tools`, `results.sync` and `results.includeGit` on the next invoke; `session` and
`results.retainOnDelete` do not apply to it. The deployed Runtime uses every setting only after
`agentcore deploy`, because this file is packaged with the agent; a new `model` also updates the
execution role, which allows only the configured model.

`webSearch` must stay `"disabled"`, and `tools` cannot name `WebFetch` or `WebSearch`: they run
outside the microVM. The server and the deployment both refuse them.

## Local and cloud

| | Cloud (`agentcore deploy`) | Local (`agentcore dev`) |
| --- | --- | --- |
| cc binary | the Linux ARM64 build the CLI pins, from `.cc-dist/` | the macOS ARM64 build of the same version, which you install once: `agentcore create` prints the command (download, check the pinned SHA-256, install into `~/.agentcore/cc/2.1.346-darwin-arm64/bin/claude`), and `agentcore dev` prints it again while the binary is missing. The server checks its SHA-256. `AGENT_CC_BIN` runs another cc instead |
| Permission mode | `permissionMode.cloud`, `bypassPermissions` by default: the microVM is the isolation boundary | `permissionMode.local`, `acceptEdits`, with cc's sandbox on. The server never runs `bypassPermissions` on your machine. cc's sandbox is not a security boundary: its Read, Edit and Write tools are outside it |
| Credentials | the Runtime's execution role | your AWS credentials (`AWS_PROFILE`), which need `bedrock-mantle:CreateInference` |
| cc's config folder | `/tmp/agent-home/.claude` in the microVM | `.agentcore-dev/cc-home` in the project; your own `~/.claude` is not used |
| Results | synced to `s3://<bucket>/sessions/<session-id>/` | synced to `.agentcore-dev/results/<session-id>/` |

## What cc reads, and what it adds to commits

- **In the cloud, the workspace's own CLAUDE.md, as Codex reads the workspace's AGENTS.md.** A
  repository you work on in the session can bring its build commands and conventions in a
  `CLAUDE.md`. No user's CLAUDE.md can reach it: the workspace is `/tmp/workspace/<session-id>`
  and HOME is `/tmp/agent-home`, so no folder above the workspace holds one.
- **Locally, no CLAUDE.md at all** (`CLAUDE_CODE_DISABLE_CLAUDE_MDS=1`), not even the
  workspace's. Under `agentcore dev` the workspace is inside the project, below your home folder,
  and cc read your `~/.claude/CLAUDE.md` (your own instructions, not the agent's). So a local run
  and a cloud run can differ when the workspace has a CLAUDE.md.
- Both: the system prompt is this project's `AGENTS.md`; no user settings
  (`--setting-sources project,local`) and no auto memory (`CLAUDE_CODE_DISABLE_AUTO_MEMORY=1`).
- No attribution: the commits and pull requests cc makes carry no `Co-Authored-By` trailer or
  attribution line (`"attribution": {"commit": "", "pr": ""}`).
- Locally, Bash commands run without a prompt inside cc's sandbox and write only to the workspace
  and a temporary folder; cc's Write and Edit tools refuse paths outside the workspace. The sandbox
  allows no network host, so a command that needs the network is refused, as Codex's
  workspace-write sandbox has no network either. A command that starts with a variable
  (`FOO=bar make`) still asks for approval, which `-p` mode cannot give, so it is refused.

## Did it run

The last event, `{"type": "result"}`, has the Codex template's fields. `run_ok` is true when cc ran
without errors: exit code 0, no timeout, a result event that is a success, and no permission denial
(`permission_denials`: a tool call cc refused, which nobody can grant in `-p` mode). It does not say the
task was done: read `final_message`. `failed_tool_calls` and the first `errors` are hints.
`agent_details.total_cost_usd` is cc's own estimate at list price, not your bill.
