# agent-cc: Claude Code (cc) in an AgentCore Runtime CodeZip

`agentcore create --template agent-cc` makes a project whose one runtime runs the whole cc agent
loop (`claude -p --output-format stream-json --verbose`) in an AgentCore Runtime microVM, with
Amazon Bedrock Mantle for inference (`CLAUDE_CODE_USE_MANTLE=1`, model `anthropic.claude-haiku-4-5`
by default). It is the Codex template's twin: everything they share is in `../common/` (see
`../codex/README.md` for how create, deploy, view and undeploy work, and the hook table).

| File            | What it does                                                                                                                                                                       |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `profile.ts`    | `CC_AGENT`, the profile `../agents.ts` registers; where each config field takes effect                                                                                             |
| `template.ts`   | Template name `agent-cc`, the `ClaudeCode` tag, `.cc-dist`, the template table entry                                                                                               |
| `release.json`  | The pinned cc: version, and per platform (linux-arm64 for the Runtime, darwin-arm64 for `agentcore dev`) the SHA-256 and size from that version's official `manifest.json`         |
| `release.ts`    | Downloads `<baseUrl>/<version>/<platform>/claude` with curl, checks its SHA-256 and size, caches it in `~/.agentcore/cc/<version>-<platform>/bin/claude`. We never host the binary |
| `createNote.ts` | The next steps create prints                                                                                                                                                       |
| `cc.test.ts`    | Unit tests (`bun test src/thirdPartyAgents/cc`)                                                                                                                                    |

Copied into projects: `src/assets/templates/cc/agent/` (main.py, agent-config.json, AGENTS.md,
README.md, pyproject.toml), plus `sync.py` and the project CDK from `templates/thirdparty-shared/`.
The project CDK keys cc runtimes by the `ClaudeCode` tag and gives them the Codex role: Mantle
inference for the configured model only, own logs, own session prefix of the results bucket.

The server's tests are `e2eTest/cc/test_cc_main.py` (a fake `claude`), and the project CDK's is
`e2eTest/cc/synth.test.ts` (`agentcore build`, no AWS credentials needed).

## Upgrading cc

1. Read the new version's `manifest.json` (`<baseUrl>/<version>/manifest.json`) and verify its
   signature (`manifest.json.sig`, Anthropic's GPG key; see the "Binary integrity and code
   signing" section of code.claude.com/docs/en/setup.md).
2. Put the version and the linux-arm64 and darwin-arm64 `checksum` and `size` in `release.json`,
   and `CC_VERSION` and `LOCAL_SHA256` in `templates/cc/agent/main.py` (`cc.test.ts` checks they
   match).
3. Run the probe again (a CodeZip with the new binary): flags, events and the result can change.

## Local dev: the user installs cc, as for Codex

`agentcore dev` runs the darwin-arm64 build of the pinned version from
`~/.agentcore/cc/<version>-darwin-arm64/bin/claude`. The CLI does not download it (Codex users
install Codex themselves too): `agentcore create` prints the command, `ccLocalInstallCommand()` in
`release.ts` (download from the official release path, check the pinned SHA-256 with `shasum`,
install with mode 755), and main.py refuses to run without it, printing the same command, in the
Codex template's wording for a missing `codex`. `AGENT_CC_BIN` runs another cc instead.

## Before a release or an upstream pull request

- **The cc synth test downloads 327 MB.** `e2eTest/cc/synth.test.ts` runs `agentcore build`, which
  downloads the pinned linux-arm64 binary into `~/.agentcore/cc/` the first time. Before it runs in
  CI, cache that folder (keyed by `release.json`) or give the test a fake package, so a CI run does
  not download it every time.
- **Legal and trademark review of the "Claude Code" name.** The CLI says "Claude Code" in text:
  the template description, `view` and `undeploy` help and errors ("Codex or Claude Code"), the
  deploy Region error, and this folder's docs. The template itself is named `agent-cc`. Anthropic's
  terms (code.claude.com/docs/en/legal-and-compliance) allow saying in plain text that a product runs
  Claude Code, not using the name as part of a product or feature name; check every place against
  them, and the redistribution question (we never host the binary: the user's machine downloads it
  from Anthropic's release path at build), before anything is published.
