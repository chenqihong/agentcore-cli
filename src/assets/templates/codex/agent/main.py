"""Codex on AgentCore Runtime: each invoke runs the whole Codex agent loop in this microVM.

POST /invocations with {"prompt": "..."} runs `codex exec --json` in the session's workspace and
streams each Codex JSONL event back (server-sent events). The last event, {"type": "result"}, has
Codex's final answer, its exit code, the workspace's `git status`, and what was synced to the
results folder. Only model inference leaves the microVM: Codex calls Amazon Bedrock Mantle, signed
with the Runtime's execution role.

The configuration is agent-config.json beside this file, read on every invoke. agentcore dev runs
this file with LOCAL_DEV=1: Codex from PATH, folders under <project>/.agentcore-dev/, and never the
danger-full-access sandbox.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import threading
import time
from dataclasses import dataclass
from pathlib import Path

from bedrock_agentcore.runtime import BedrockAgentCoreApp

from sync import sync_tree

HERE = Path(__file__).resolve().parent
CONFIG_FILE = HERE / "agent-config.json"
CLOUD_SANDBOXES = {"read-only", "workspace-write", "danger-full-access"}
LOCAL_SANDBOXES = {"read-only", "workspace-write"}
# Codex 0.176.0 ReasoningEffort (codex-rs/protocol/src/openai_models.rs), the common values.
REASONING_EFFORTS = {"none", "minimal", "low", "medium", "high", "xhigh"}
# A streamed invoke may last 60 minutes; stop Codex before that so the result still goes out.
CODEX_TIMEOUT_SECONDS = 3300
GIT_IDENTITY = {"user.name": "Codex on AgentCore", "user.email": "codex@agentcore.invalid"}
SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9][A-Za-z0-9._-]{0,127}")

app = BedrockAgentCoreApp()
_locks: dict[str, threading.Lock] = {}
_locks_lock = threading.Lock()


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
    codex_home: Path
    workspaces: Path
    results: Path
    manifests: Path
    codex: str


def paths() -> Paths:
    """Where everything lives. The code folder (/var/task in the cloud) is read-only and the
    Runtime sets no HOME, so the cloud uses /tmp; agentcore dev uses <project>/.agentcore-dev/."""
    if is_local():
        base = Path(os.environ.get("AGENT_DEV_DIR", HERE.parent.parent / ".agentcore-dev"))
        base.mkdir(parents=True, exist_ok=True)
        (base / ".gitignore").write_text("# Written by the agent's main.py under agentcore dev.\n*\n")
        codex = shutil.which("codex")
        if codex is None:
            raise ConfigError(
                "agentcore dev runs the Codex installed on this machine, and there is no `codex` on "
                "PATH: install it (npm install -g @openai/codex), then invoke again"
            )
        return Paths(
            home=Path.home(),
            codex_home=base / "codex-home",
            workspaces=base / "workspace",
            results=base / "results",
            manifests=base / "sync-manifest",
            codex=codex,
        )
    home = Path(os.environ.get("AGENT_HOME", "/tmp/agent-home"))
    return Paths(
        home=home,
        codex_home=home / ".codex",
        workspaces=Path(os.environ.get("AGENT_WORKSPACES", "/tmp/workspace")),
        results=Path(os.environ.get("AGENT_RESULTS_DIR", "/mnt/results")),
        manifests=home / "sync-manifest",
        # The pinned package, in its own layout (bin/, codex-path/, codex-resources/), so Codex
        # finds its tool host and rg; agentcore build and deploy stage it.
        codex=str(HERE / ".codex-dist" / "bin" / "codex"),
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
    need(config.get("agent") == "codex", 'agent must be "codex"')
    need(isinstance(config.get("model"), str) and config["model"], "model must be a model ID")
    need(config.get("reasoningEffort") in REASONING_EFFORTS, f"reasoningEffort must be one of {sorted(REASONING_EFFORTS)}")
    prompt = config.get("systemPromptFile")
    need(isinstance(prompt, str) and prompt and "/" not in prompt and prompt not in (".", ".."), "systemPromptFile must be a file name in the agent folder")
    need((HERE / prompt).is_file(), f"systemPromptFile {prompt} does not exist beside {path.name}")
    # codex exec is non-interactive and rejects every approval request it receives.
    need(config.get("approval") == "never", 'approval must be "never": codex exec cannot ask for approval')
    sandbox = config.get("sandbox") or {}
    need(sandbox.get("cloud") in CLOUD_SANDBOXES, f"sandbox.cloud must be one of {sorted(CLOUD_SANDBOXES)}")
    need(
        sandbox.get("local") in LOCAL_SANDBOXES,
        f"sandbox.local must be one of {sorted(LOCAL_SANDBOXES)}: danger-full-access never runs on your machine",
    )
    # Web search runs on the model service, outside the microVM.
    need(config.get("webSearch") == "disabled", 'webSearch must be "disabled"')
    results = config.get("results") or {}
    for key in ("sync", "includeGit", "retainOnDelete"):
        need(isinstance(results.get(key), bool), f"results.{key} must be true or false")
    return config


def sandbox_for(config: dict) -> str:
    sandbox = config["sandbox"]["local" if is_local() else "cloud"]
    if is_local() and sandbox == "danger-full-access":  # load_config refuses it; never rely on one check
        raise ConfigError("danger-full-access never runs on your machine")
    return sandbox


def codex_config_toml(config: dict, region: str) -> str:
    """Codex's config.toml. json.dumps of a plain string is a valid TOML basic string."""
    return (
        'model_provider = "amazon-bedrock"\n'
        f"model = {json.dumps(config['model'])}\n"
        f"model_reasoning_effort = {json.dumps(config['reasoningEffort'])}\n"
        f"approval_policy = {json.dumps(config['approval'])}\n"
        # No server-side tools: every tool runs in the microVM. Codex 0.176.0 config_toml.rs
        # ConfigToml.web_search; "cached" (the default) turns into "live" under full access.
        'web_search = "disabled"\n'
        "\n"
        "[model_providers.amazon-bedrock.aws]\n"
        f"region = {json.dumps(region)}\n"
    )


def prepare_codex_home(config: dict, where: Paths) -> None:
    """Writes config.toml and the system prompt (Codex reads $CODEX_HOME/AGENTS.md as user instructions)."""
    region = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION")
    if not region:
        raise ConfigError("AWS_REGION is not set; agentcore dev needs it, the Runtime sets it")
    where.codex_home.mkdir(parents=True, exist_ok=True)
    (where.codex_home / "config.toml").write_text(codex_config_toml(config, region))
    shutil.copyfile(HERE / config["systemPromptFile"], where.codex_home / "AGENTS.md")


def session_folder(session_id: str | None) -> str:
    return session_id if session_id and SESSION_ID_PATTERN.fullmatch(session_id) else "default"


def workspace_for(where: Paths, name: str) -> Path:
    workspace = where.workspaces / name
    if not (workspace / ".git").is_dir():
        workspace.mkdir(parents=True, exist_ok=True)
        # No template: no sample hooks, which would only be synced to S3 (about 0.3 s a file).
        subprocess.run(["git", "init", "-q", "--template="], cwd=workspace, check=True)
        # An author in the workspace's own .git/config, so Codex's first commit does not fail.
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
    """Whether Codex itself ran without errors. Codex exits 0 even when its tool host fails, so the
    exit code alone does not say. Counted on completed items only, so an item is counted once
    (codex-rs/exec/src/exec_events.rs):
    - error events: a top-level "error" or "turn.failed" event, or a completed "error" item. Any of
      them, a non-zero exit, or a timeout makes run_ok false.
    - failed tool calls: a completed item whose status is "failed" or "declined" (a command, a file
      change, an MCP or collab tool call). Reported only: an agent often runs a command that fails
      and then fixes the cause, so they do not make run_ok false.
    run_ok says the run went without errors, not that the task was done: a Codex that tries, fails,
    and answers "I could not" has run_ok true. Whether the task was done is in final_message.
    """

    FAILED_STATUSES = {"failed", "declined"}
    KEEP = 5

    def __init__(self) -> None:
        self.failed_tool_calls = 0
        self.error_events = 0
        self.errors: list[str] = []

    def _note(self, message) -> None:
        if len(self.errors) < self.KEEP:
            self.errors.append(str(message)[:500])

    def observe(self, event) -> None:
        if not isinstance(event, dict):
            return
        kind = event.get("type")
        if kind in ("error", "turn.failed"):
            self.error_events += 1
            error = event.get("error")
            self._note(error.get("message", error) if isinstance(error, dict) else event.get("message", event))
            return
        item = event.get("item")
        if kind != "item.completed" or not isinstance(item, dict):
            return
        if item.get("type") == "error":
            self.error_events += 1
            self._note(item.get("message", item))
        elif item.get("status") in self.FAILED_STATUSES:
            self.failed_tool_calls += 1
            self._note(f"{item.get('type')} {item.get('status')}: {item.get('command') or item.get('tool') or ''}".strip())

    def summary(self, exit_code: int, timed_out: bool) -> dict:
        return {
            "run_ok": exit_code == 0 and not timed_out and self.error_events == 0,
            "failed_tool_calls": self.failed_tool_calls,
            "error_events": self.error_events,
            "errors": self.errors,
        }


def codex_command(where: Paths, sandbox: str, last_message: Path) -> list[str]:
    return [where.codex, "exec", "--json", "--sandbox", sandbox, "--output-last-message", str(last_message), "-"]


def run_codex(prompt: str, config: dict, where: Paths, workspace: Path, name: str):
    """Yields each Codex event, then the result. The workspace is synced whatever happens."""
    started = time.monotonic()
    last_message = where.workspaces / f".{name}-last-message.txt"
    last_message.unlink(missing_ok=True)
    command = codex_command(where, sandbox_for(config), last_message)
    env = {**os.environ, "HOME": str(where.home), "CODEX_HOME": str(where.codex_home)}
    log("codex_start", workspace=name, command=command[:-1])
    process = subprocess.Popen(
        command, cwd=workspace, env=env, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
        stderr=subprocess.PIPE, text=True, bufsize=1,
    )
    stderr_tail: list[str] = []

    def read_stderr() -> None:
        for line in process.stderr:
            line = line.rstrip("\n")
            log("codex_stderr", line=line)
            stderr_tail[:] = (stderr_tail + [line])[-20:]

    reader = threading.Thread(target=read_stderr, daemon=True)
    reader.start()
    timer = threading.Timer(CODEX_TIMEOUT_SECONDS, process.kill)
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
            log("codex_event", data=line)
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                event = {"type": "codex_output", "line": line}
            health.observe(event)
            yield event
        exit_code = process.wait()
        timer.cancel()
        reader.join(timeout=5)
        synced = sync_results(config, where, workspace, name)
        result = {
            "type": "result",
            # run_ok: Codex ran without errors (not: the task is done; see TaskHealth).
            **health.summary(exit_code, exit_code < 0),
            "exit_code": exit_code,
            "timed_out": exit_code < 0,
            "final_message": last_message.read_text() if last_message.exists() else None,
            "workspace_status": git_status(workspace),
            "duration_seconds": round(time.monotonic() - started, 1),
            "results": synced,
        }
        if exit_code != 0:
            result["stderr_tail"] = stderr_tail
        log("codex_end", **{k: v for k, v in result.items() if k not in ("final_message", "results", "errors")})
        yield result
    finally:
        # A disconnected client or an error: stop Codex, and still save the workspace.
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
    """Streams the run. Errors before Codex starts come back as one {"type": "error"} event."""
    name = session_folder(getattr(context, "session_id", None))
    try:
        prompt = parse_prompt(payload)
        config = load_config()
        where = paths()
        prepare_codex_home(config, where)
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
        yield from run_codex(prompt, config, where, workspace, name)
    finally:
        lock.release()


if __name__ == "__main__":
    if not is_local():
        # Every process Codex starts inherits these; the Runtime sets no HOME.
        os.environ["HOME"] = str(paths().home)
        Path(os.environ["HOME"]).mkdir(parents=True, exist_ok=True)
    app.run()
