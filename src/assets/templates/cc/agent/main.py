"""Claude Code (cc) on AgentCore Runtime: each invoke runs the whole cc agent loop in this microVM.

POST /invocations with {"prompt": "..."} runs `claude -p --output-format stream-json --verbose` in
the session's workspace and streams cc's events back (server-sent events), without its
`system/thinking_tokens` progress events. The last event, {"type": "result"}, has cc's final answer,
its exit code, the workspace's `git status`, and what was synced to the results folder; its fields
are the Codex template's. Only model inference leaves the microVM: cc calls Amazon Bedrock Mantle
(CLAUDE_CODE_USE_MANTLE=1), signed with the Runtime's execution role.

The configuration is agent-config.json beside this file, read on every invoke. agentcore dev runs
this file with LOCAL_DEV=1: the pinned cc for macOS arm64 (or AGENT_CC_BIN), folders under
<project>/.agentcore-dev/, and never the bypassPermissions mode.
"""

from __future__ import annotations

import hashlib
import json
import os
import re
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from bedrock_agentcore.runtime import BedrockAgentCoreApp

from sync import sync_tree

HERE = Path(__file__).resolve().parent
CONFIG_FILE = HERE / "agent-config.json"
# The cc release the AgentCore CLI pins (src/thirdPartyAgents/cc/release.json); a test keeps them equal.
CC_VERSION = "2.1.346"
LOCAL_PLATFORM = "darwin-arm64"
LOCAL_SHA256 = "65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136"
LOCAL_URL = f"https://downloads.claude.ai/claude-code-releases/{CC_VERSION}/{LOCAL_PLATFORM}/claude"
# Where agentcore dev looks for it, as you type it in a shell, and the command that puts it there:
# download from the official release path, check the pinned SHA-256, then install. Printed in the
# error below and, the same, in the next steps of agentcore create (src/thirdPartyAgents/cc/createNote.ts).
LOCAL_BINARY_SHELL_PATH = f"~/.agentcore/cc/{CC_VERSION}-{LOCAL_PLATFORM}/bin/claude"
_DOWNLOAD = f"/tmp/claude-{CC_VERSION}-{LOCAL_PLATFORM}"
LOCAL_INSTALL_COMMAND = (
    f"curl -fsSL -o {_DOWNLOAD} {LOCAL_URL} && "
    f'echo "{LOCAL_SHA256}  {_DOWNLOAD}" | shasum -a 256 -c - && '
    f"mkdir -p ~/.agentcore/cc/{CC_VERSION}-{LOCAL_PLATFORM}/bin && "
    f"install -m 755 {_DOWNLOAD} {LOCAL_BINARY_SHELL_PATH}"
)
# --permission-mode values (code.claude.com/docs/en/permission-modes). The cloud runs unattended in
# a microVM, the boundary; on your machine cc never runs with every check off.
CLOUD_PERMISSION_MODES = {"bypassPermissions", "dontAsk", "acceptEdits"}
LOCAL_PERMISSION_MODES = {"acceptEdits", "dontAsk", "plan"}
# Tools that would run outside the microVM, on the model service or the web.
REFUSED_TOOLS = {"WebFetch", "WebSearch"}
TOOL_NAME = re.compile(r"[A-Za-z]+")
# Settings for every run (code.claude.com/docs/en/settings-reference): no attribution in the commits
# and pull requests cc makes ("attribution.commit": "Change or hide the trailer Claude Code adds to
# commits"; an empty string hides it).
SETTINGS = {"attribution": {"commit": "", "pr": ""}}
# Added for local runs, the twin of Codex's workspace-write: cc's own sandbox (sandboxing.md), in
# which Bash commands run without a prompt ("sandbox.autoAllowBashIfSandboxed": default false, so
# without it every command asks, and nobody can answer in -p mode) and write only to the workspace
# and a temporary folder; a command that cannot run sandboxed is refused, and cc refuses to start
# without the sandbox. cc's Write and Edit tools are outside the sandbox, so they refuse paths
# outside the workspace ("permissions.blockWritesOutsideWorkingDirectories").
LOCAL_SETTINGS = {
    "sandbox": {
        "enabled": True,
        "autoAllowBashIfSandboxed": True,
        "allowUnsandboxedCommands": False,
        "failIfUnavailable": True,
    },
    "permissions": {"blockWritesOutsideWorkingDirectories": True},
}
# Only the settings files of the workspace itself, never the user's (cli-reference: --setting-sources
# takes "user", "project", "local"; leaving out user also leaves out the user CLAUDE.md and rules).
SETTING_SOURCES = "project,local"
# A streamed invoke may last 60 minutes; stop cc before that so the result still goes out.
CC_TIMEOUT_SECONDS = 3300
GIT_IDENTITY = {"user.name": "Claude Code on AgentCore", "user.email": "cc@agentcore.invalid"}
SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")
NOT_FORWARDED = ("system", "thinking_tokens")

app = BedrockAgentCoreApp()
_locks: dict[str, threading.Lock] = {}
_locks_lock = threading.Lock()
_checked_binaries: set[str] = set()


class ConfigError(ValueError):
    pass


def log(event: str, **fields) -> None:
    """One JSON line on stdout, which the Runtime sends to CloudWatch Logs."""
    print(json.dumps({"event": event, **fields}), flush=True)


def is_local() -> bool:
    return os.environ.get("LOCAL_DEV") == "1"


@dataclass(frozen=True)
class Paths:
    home: Path
    cc_config: Path
    workspaces: Path
    results: Path
    manifests: Path
    claude: str


def local_binary() -> str:
    """The cc that agentcore dev runs: AGENT_CC_BIN if set, else the pinned darwin-arm64 binary in
    the AgentCore CLI's cache, checked against its pinned SHA-256 once per process."""
    override = os.environ.get("AGENT_CC_BIN")
    if override:
        if not os.access(override, os.X_OK):
            raise ConfigError(f"AGENT_CC_BIN is {override}, which is not an executable file")
        return override
    cached = Path.home() / ".agentcore" / "cc" / f"{CC_VERSION}-{LOCAL_PLATFORM}" / "bin" / "claude"
    # The Codex template's wording for a Codex not installed, with the download in place of npm.
    if not cached.is_file():
        raise ConfigError(
            f"agentcore dev runs the cc {CC_VERSION} installed on this machine, and there is no "
            f"`claude` at {LOCAL_BINARY_SHELL_PATH}: install it ({LOCAL_INSTALL_COMMAND}), then invoke "
            "again. To run another cc instead, set AGENT_CC_BIN to its path"
        )
    if str(cached) not in _checked_binaries:
        digest = hashlib.sha256(cached.read_bytes()).hexdigest()
        if digest != LOCAL_SHA256:
            raise ConfigError(
                f"agentcore dev runs the cc {CC_VERSION} installed on this machine, and "
                f"{LOCAL_BINARY_SHELL_PATH} has SHA-256 {digest}, not the pinned {LOCAL_SHA256}: install "
                f"it again ({LOCAL_INSTALL_COMMAND}), then invoke again"
            )
        _checked_binaries.add(str(cached))
    return str(cached)


def paths() -> Paths:
    """Where everything lives. The code folder (/var/task in the cloud) is read-only and the
    Runtime sets no HOME, so the cloud uses /tmp; agentcore dev uses <project>/.agentcore-dev/ and
    keeps your HOME (for your AWS credentials), with cc's config folder in the project."""
    if is_local():
        base = Path(os.environ.get("AGENT_DEV_DIR", HERE.parent.parent / ".agentcore-dev"))
        base.mkdir(parents=True, exist_ok=True)
        (base / ".gitignore").write_text("# Written by the agent's main.py under agentcore dev.\n*\n")
        return Paths(
            home=Path.home(),
            cc_config=base / "cc-home",
            workspaces=base / "workspace",
            results=base / "results",
            manifests=base / "sync-manifest",
            claude=local_binary(),
        )
    home = Path(os.environ.get("AGENT_HOME", "/tmp/agent-home"))
    return Paths(
        home=home,
        cc_config=home / ".claude",
        workspaces=Path(os.environ.get("AGENT_WORKSPACES", "/tmp/workspace")),
        results=Path(os.environ.get("AGENT_RESULTS_DIR", "/mnt/results")),
        manifests=home / "sync-manifest",
        # The pinned linux-arm64 binary; agentcore build and deploy stage it.
        claude=str(HERE / ".cc-dist" / "bin" / "claude"),
    )


def load_config(path: Path = CONFIG_FILE) -> dict:
    """Reads and checks agent-config.json. Raises ConfigError naming the field that is wrong."""
    try:
        config = json.loads(path.read_text())
    except (OSError, json.JSONDecodeError) as error:
        raise ConfigError(f"{path.name} cannot be read: {error}") from error

    def need(condition: bool, message: str) -> None:
        if not condition:
            raise ConfigError(f"{path.name}: {message}")

    need(config.get("schemaVersion") == 1, "schemaVersion must be 1")
    need(config.get("agent") == "cc", 'agent must be "cc"')
    need(isinstance(config.get("model"), str) and config["model"], "model must be a model ID")
    prompt = config.get("systemPromptFile")
    need(isinstance(prompt, str) and prompt and "/" not in prompt and prompt not in (".", ".."), "systemPromptFile must be a file name in the agent folder")
    need((HERE / prompt).is_file(), f"systemPromptFile {prompt} does not exist beside {path.name}")
    modes = config.get("permissionMode") or {}
    need(modes.get("cloud") in CLOUD_PERMISSION_MODES, f"permissionMode.cloud must be one of {sorted(CLOUD_PERMISSION_MODES)}")
    need(
        modes.get("local") in LOCAL_PERMISSION_MODES,
        f"permissionMode.local must be one of {sorted(LOCAL_PERMISSION_MODES)}: bypassPermissions never runs on your machine",
    )
    tools = config.get("tools")
    need(isinstance(tools, list) and tools and all(isinstance(t, str) and TOOL_NAME.fullmatch(t) for t in tools), "tools must be a list of tool names")
    need(not REFUSED_TOOLS & set(tools), f"tools cannot include {sorted(REFUSED_TOOLS)}: they run outside the microVM")
    # Web search runs on the model service, outside the microVM.
    need(config.get("webSearch") == "disabled", 'webSearch must be "disabled"')
    results = config.get("results") or {}
    for key in ("sync", "includeGit", "retainOnDelete"):
        need(isinstance(results.get(key), bool), f"results.{key} must be true or false")
    return config


def permission_mode_for(config: dict) -> str:
    mode = config["permissionMode"]["local" if is_local() else "cloud"]
    if is_local() and mode == "bypassPermissions":  # load_config refuses it; never rely on one check
        raise ConfigError("bypassPermissions never runs on your machine")
    return mode


def region() -> str:
    value = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
    if not value:
        raise ConfigError("AWS_REGION is not set; agentcore dev needs it, the Runtime sets it")
    return value


def cc_command(config: dict, where: Paths) -> list[str]:
    """`claude -p`, reading the prompt on stdin. --verbose is required with stream-json in print
    mode (cc: "--output-format=stream-json requires --verbose")."""
    command = [
        where.claude, "-p", "--output-format", "stream-json", "--verbose",
        "--model", config["model"],
        "--permission-mode", permission_mode_for(config),
        "--tools", ",".join(config["tools"]),
        "--disallowedTools", ",".join(sorted(REFUSED_TOOLS)),
        "--append-system-prompt-file", str(HERE / config["systemPromptFile"]),
        "--no-session-persistence",
        "--setting-sources", SETTING_SOURCES,
        "--settings", json.dumps({**SETTINGS, **LOCAL_SETTINGS} if is_local() else SETTINGS),
    ]
    return command


# Inherited settings that would change where cc sends requests or how it runs (a terminal that
# runs agentcore dev inside another cc session has them): cc gets only the ones set below.
INHERITED_PREFIXES_DROPPED = ("ANTHROPIC_", "CLAUDE_", "CLAUDECODE", "AI_AGENT")


def cc_env(config: dict, where: Paths) -> dict:
    """cc's environment, in this order: 1. what this process inherited, without the ANTHROPIC_ and
    CLAUDE_ settings; 2. the server's own settings on top, so none of them can be inherited."""
    inherited = {k: v for k, v in os.environ.items() if not k.startswith(INHERITED_PREFIXES_DROPPED)}
    server = {
        "AWS_REGION": region(),
        "CLAUDE_CODE_USE_MANTLE": "1",
        "CLAUDE_CONFIG_DIR": str(where.cc_config),
        "DISABLE_UPDATES": "1",
        "DISABLE_AUTOUPDATER": "1",
        "DISABLE_TELEMETRY": "1",
        "DISABLE_ERROR_REPORTING": "1",
        "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC": "1",
        # No auto memory, in the cloud or locally: each invoke starts from the workspace only.
        "CLAUDE_CODE_DISABLE_AUTO_MEMORY": "1",
    }
    if is_local():
        # Locally, no CLAUDE.md at all (env-vars: "prevent loading any CLAUDE.md memory files into
        # context, including user, project, and auto memory files"): under agentcore dev the
        # workspace is below your home folder, and cc read your ~/.claude/CLAUDE.md. In the cloud cc
        # reads the workspace's own CLAUDE.md, as Codex reads its AGENTS.md: the workspace is
        # /tmp/workspace/<session> and HOME is /tmp/agent-home, so no user's CLAUDE.md is above it.
        server["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] = "1"
    # Every model alias resolves to the configured model, so cc does not probe for models the
    # execution role may not call. AGENT_CC_PIN_ALIASES=0 turns this off, to measure it.
    if os.environ.get("AGENT_CC_PIN_ALIASES") != "0":
        for alias in ("OPUS", "SONNET", "HAIKU"):
            server[f"ANTHROPIC_DEFAULT_{alias}_MODEL"] = config["model"]
    if not is_local():
        server["HOME"] = str(where.home)
    env = {**inherited, **server}
    return env


def session_folder(session_id: str | None) -> str:
    return session_id if session_id and SESSION_ID_PATTERN.fullmatch(session_id) else "default"


def workspace_for(where: Paths, name: str) -> Path:
    workspace = where.workspaces / name
    if not (workspace / ".git").is_dir():
        workspace.mkdir(parents=True, exist_ok=True)
        # No template: no sample hooks, which would only be synced to S3 (about 0.3 s a file).
        subprocess.run(["git", "init", "-q", "--template="], cwd=workspace, check=True)
        # An author in the workspace's own .git/config, so cc's first commit does not fail.
        for key, value in GIT_IDENTITY.items():
            subprocess.run(["git", "config", key, value], cwd=workspace, check=True)
    return workspace


def git_status(workspace: Path) -> list[str]:
    result = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all"], cwd=workspace, capture_output=True, text=True
    )
    return [line for line in result.stdout.splitlines() if line]


def results_location(where: Paths, name: str) -> str:
    if is_local():
        return str(where.results / name)
    bucket = os.environ.get("AGENT_RESULTS_BUCKET")
    return f"s3://{bucket}/sessions/{name}/" if bucket else str(where.results)


def sync_results(config: dict, where: Paths, workspace: Path, name: str) -> dict:
    """Syncs the workspace; never raises, so a failed sync cannot fail the invoke."""
    if not config["results"]["sync"]:
        return {"enabled": False}
    # The cloud mount is already the session's own prefix; locally each session gets a folder.
    destination = where.results / name if is_local() else where.results
    try:
        stats = sync_tree(workspace, destination, where.manifests / f"{name}.json", config["results"]["includeGit"])
    except Exception as error:  # noqa: BLE001 - reported in the result, logged
        stats = {"errors": [f"{type(error).__name__}: {error}"]}
    stats.update(enabled=True, location=results_location(where, name))
    log("results_synced", workspace=name, **{k: v for k, v in stats.items() if k != "errors"}, errors=len(stats.get("errors", [])))
    return stats


class TaskHealth:
    """Whether cc itself ran without errors, from its stream-json events (the Agent SDK's
    SDKResultMessage, code.claude.com/docs/en/agent-sdk/typescript):
    - error events: a result event that is an error (`is_error`, or a `subtype` other than
      "success"), or no result event at all. Any of them, a non-zero exit, or a timeout makes run_ok
      false. The result is found by its type: cc may send other events after it.
    - failed tool calls: a tool_result block with `is_error`, and each entry of the result's
      `permission_denials`. Reported only: an agent often runs a command that fails and then fixes
      the cause.
    - permission denials (`permission_denials`): a tool call cc refused for lack of permission. In
      -p mode nobody can grant it, so the task could not do what it set out to: run_ok is false.
    run_ok says the run went without errors, not that the task was done: read final_message.
    """

    KEEP = 5

    def __init__(self) -> None:
        self.failed_tool_calls = 0
        self.error_events = 0
        self.errors: list[str] = []
        self.result: dict | None = None
        self.thinking_token_events = 0
        self.permission_denials = 0

    def _note(self, message) -> None:
        if len(self.errors) < self.KEEP:
            self.errors.append(str(message)[:500])

    def observe(self, event) -> None:
        if not isinstance(event, dict):
            return
        if (event.get("type"), event.get("subtype")) == NOT_FORWARDED:
            self.thinking_token_events += 1
            return
        if event.get("type") == "result":
            self.result = event
            denials = event.get("permission_denials") or []
            self.failed_tool_calls += len(denials)
            self.permission_denials += len(denials)
            for denial in denials:
                self._note(f"permission denied: {denial}")
            if event.get("is_error") or event.get("subtype") != "success":
                self.error_events += 1
                self._note(f"result {event.get('subtype')}: {event.get('result') or event.get('api_error_status') or ''}".strip())
            return
        message = event.get("message")
        content = message.get("content") if isinstance(message, dict) else None
        if event.get("type") == "user" and isinstance(content, list):
            for block in content:
                if isinstance(block, dict) and block.get("type") == "tool_result" and block.get("is_error"):
                    self.failed_tool_calls += 1
                    self._note(f"tool_result error: {json.dumps(block.get('content'))[:400]}")

    def summary(self, exit_code: int, timed_out: bool) -> dict:
        error_events = self.error_events + (1 if self.result is None else 0)
        errors = self.errors + (["cc ended without a result event"] if self.result is None else [])
        return {
            "run_ok": exit_code == 0 and not timed_out and error_events == 0 and self.permission_denials == 0,
            "failed_tool_calls": self.failed_tool_calls,
            "permission_denials": self.permission_denials,
            "error_events": error_events,
            "errors": errors[: self.KEEP],
        }

    def details(self) -> dict:
        result = self.result or {}
        return {
            "num_turns": result.get("num_turns"),
            # cc's own estimate at list price (modelUsage costBasis "list"), not the Bedrock bill.
            "total_cost_usd": result.get("total_cost_usd"),
            "cost_basis": "list",
            "stop_reason": result.get("stop_reason"),
            "thinking_token_events": self.thinking_token_events,
        }


def run_cc(prompt: str, config: dict, where: Paths, workspace: Path, name: str):
    """Yields each cc event but the thinking-token ones, then the result. The workspace is synced
    whatever happens."""
    started = time.monotonic()
    command = cc_command(config, where)
    env = cc_env(config, where)
    where.cc_config.mkdir(parents=True, exist_ok=True)
    log("cc_start", workspace=name, command=command)
    process = subprocess.Popen(
        command, cwd=workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, bufsize=1,
    )
    stderr_tail: list[str] = []

    def read_stderr() -> None:
        for line in process.stderr:
            line = line.rstrip("\n")
            log("cc_stderr", line=line)
            stderr_tail[:] = (stderr_tail + [line])[-20:]

    reader = threading.Thread(target=read_stderr, daemon=True)
    reader.start()
    timer = threading.Timer(CC_TIMEOUT_SECONDS, process.kill)
    timer.start()
    synced = None
    health = TaskHealth()
    try:
        process.stdin.write(prompt)
        process.stdin.close()
        for line in process.stdout:
            line = line.rstrip("\n")
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                event = {"type": "cc_output", "line": line}
            health.observe(event)
            if isinstance(event, dict) and (event.get("type"), event.get("subtype")) == NOT_FORWARDED:
                continue
            log("cc_event", data=line)
            yield event
        exit_code = process.wait()
        timer.cancel()
        reader.join(timeout=5)
        synced = sync_results(config, where, workspace, name)
        result = {
            "type": "result",
            # run_ok: cc ran without errors (not: the task is done; see TaskHealth).
            **health.summary(exit_code, exit_code < 0),
            "exit_code": exit_code,
            "timed_out": exit_code < 0,
            "final_message": (health.result or {}).get("result"),
            "workspace_status": git_status(workspace),
            "duration_seconds": round(time.monotonic() - started, 1),
            "results": synced,
            "agent_details": {**health.details(), "model": config["model"], "cc_version": CC_VERSION},
        }
        if exit_code != 0:
            result["stderr_tail"] = stderr_tail
        log("cc_end", **{k: v for k, v in result.items() if k not in ("final_message", "results", "errors")})
        yield result
    finally:
        # A disconnected client or an error: stop cc, and still save the workspace.
        timer.cancel()
        if process.poll() is None:
            process.kill()
            process.wait()
        if synced is None:
            sync_results(config, where, workspace, name)


def lock_for(name: str) -> threading.Lock:
    with _locks_lock:
        return _locks.setdefault(name, threading.Lock())


def parse_prompt(payload) -> str:
    if isinstance(payload, dict) and isinstance(payload.get("prompt"), str) and payload["prompt"].strip():
        return payload["prompt"]
    raise ConfigError('the request needs a non-empty "prompt" string, e.g. {"prompt": "write hello.py"}')


@app.entrypoint
def invoke(payload, context):
    """Streams the run. Errors before cc starts come back as one {"type": "error"} event."""
    name = session_folder(getattr(context, "session_id", None))
    try:
        prompt = parse_prompt(payload)
        config = load_config()
        where = paths()
        region()
        workspace = workspace_for(where, name)
    except (ConfigError, OSError, subprocess.CalledProcessError) as error:
        log("invoke_refused", workspace=name, error=str(error))
        yield {"type": "error", "error": str(error)}
        return
    lock = lock_for(name)
    if not lock.acquire(blocking=False):
        yield {"type": "error", "error": f"session {name} is already running a task; wait for it to finish"}
        return
    try:
        yield from run_cc(prompt, config, where, workspace, name)
    finally:
        lock.release()


if __name__ == "__main__":
    if not is_local():
        # Every process cc starts inherits these; the Runtime sets no HOME.
        os.environ["HOME"] = str(paths().home)
        Path(os.environ["HOME"]).mkdir(parents=True, exist_ok=True)
    app.run()
