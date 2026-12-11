"""AgentCore Runtime HTTP server that runs the whole Codex agent loop in this container.

Contract (HTTP protocol): 0.0.0.0:8080, POST /invocations, GET /ping.

POST /invocations takes {"prompt": "..."} or a plain-text body as the prompt. The server runs
`codex exec --json` in the session's workspace and streams each Codex JSONL event back as a
server-sent event. The last event has type "result": the final message, the exit code, and the
workspace's `git status`. Send {"prompt": "...", "stream": false} for a single JSON response
instead (synchronous requests end after 15 minutes; a stream may last 60 minutes).

Codex calls the model through its built-in `amazon-bedrock` provider (Amazon Bedrock Mantle,
SigV4) with the AWS credentials of this container, so no API key is needed.

Standard library only. Every log line is one JSON object on stdout, for `agentcore logs`.
"""

import json
import os
import re
import subprocess
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

PORT = int(os.environ.get("PORT", "8080"))
CODEX_BINARY = os.environ.get("CODEX_BINARY", "/opt/codex/bin/codex")
CODEX_HOME = Path(os.environ.get("CODEX_HOME", Path.home() / ".codex"))
CODEX_MODEL = os.environ.get("CODEX_MODEL", "openai.gpt-5.6-luna")
WORKSPACE_ROOT = Path(os.environ.get("CODEX_WORKSPACE_ROOT", Path.home() / "workspace"))
# Below the 60 minute limit of a streaming response, so the result event still gets out.
CODEX_TIMEOUT_SECONDS = int(os.environ.get("CODEX_TIMEOUT_SECONDS", "3300"))
SESSION_HEADER = "X-Amzn-Bedrock-AgentCore-Runtime-Session-Id"
SESSION_ID_PATTERN = re.compile(r"[A-Za-z0-9_-]{1,128}")

_active = 0
_active_lock = threading.Lock()
_workspace_locks: dict[str, threading.Lock] = {}
_workspace_locks_lock = threading.Lock()


def log(event: str, **fields: object) -> None:
    print(json.dumps({"event": event, **fields}), flush=True)


def aws_region() -> str:
    # CODEX_AWS_REGION is set explicitly in the Runtime's envVars; AWS_REGION is the fallback.
    region = (
        os.environ.get("CODEX_AWS_REGION")
        or os.environ.get("AWS_REGION")
        or os.environ.get("AWS_DEFAULT_REGION")
    )
    if not region:
        raise RuntimeError("set CODEX_AWS_REGION (or AWS_REGION) to the Runtime's Region")
    return region


def write_codex_config() -> None:
    """Points Codex at Amazon Bedrock Mantle in this Runtime's Region."""
    CODEX_HOME.mkdir(parents=True, exist_ok=True)
    # json.dumps of a plain string is a valid TOML basic string.
    config = (
        'model_provider = "amazon-bedrock"\n'
        f"model = {json.dumps(CODEX_MODEL)}\n"
        # codex exec runs non-interactively and rejects every approval request, so never ask.
        # The sandbox stays explicit: --sandbox danger-full-access (the microVM is the boundary).
        'approval_policy = "never"\n'
        # No server-side tools: every tool runs in this container. On Bedrock Mantle the default
        # (cached, promoted to live under full access) offers the model a web_search tool that
        # runs in the service. Codex 0.176.0: config_toml.rs ConfigToml.web_search,
        # core/src/config/mod.rs resolve_web_search_mode_for_turn.
        'web_search = "disabled"\n'
        "\n"
        "[model_providers.amazon-bedrock.aws]\n"
        f"region = {json.dumps(aws_region())}\n"
    )
    (CODEX_HOME / "config.toml").write_text(config)
    log("codex_config_written", model=CODEX_MODEL, region=aws_region())


def workspace_for(session_id: str | None) -> Path:
    name = session_id if session_id and SESSION_ID_PATTERN.fullmatch(session_id) else "default"
    workspace = WORKSPACE_ROOT / name
    if not (workspace / ".git").is_dir():
        workspace.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "init", "-q"], cwd=workspace, check=True)
    return workspace


def workspace_lock(workspace: Path) -> threading.Lock:
    with _workspace_locks_lock:
        return _workspace_locks.setdefault(str(workspace), threading.Lock())


def git_status(workspace: Path) -> list[str]:
    result = subprocess.run(
        ["git", "status", "--porcelain", "--untracked-files=all"],
        cwd=workspace,
        capture_output=True,
        text=True,
    )
    return [line for line in result.stdout.splitlines() if line]


def parse_request(body: bytes) -> tuple[str, bool]:
    """Returns the prompt and whether to stream. A body that is not a JSON object is the prompt."""
    text = body.decode("utf-8", errors="replace")
    try:
        data = json.loads(text)
    except json.JSONDecodeError:
        data = None
    if isinstance(data, dict):
        prompt = data.get("prompt")
        if not isinstance(prompt, str) or not prompt.strip():
            raise ValueError('the request needs a non-empty "prompt" string')
        return prompt, data.get("stream", True) is not False
    if not text.strip():
        raise ValueError("the request has no prompt")
    return text, True


def run_codex(prompt: str, workspace: Path, emit) -> dict:
    """Runs one Codex task to the end. Calls emit(line) for each JSONL event."""
    started = time.monotonic()
    last_message_file = workspace.parent / f".{workspace.name}-last-message.txt"
    last_message_file.unlink(missing_ok=True)
    command = [
        CODEX_BINARY,
        "exec",
        "--json",
        # The microVM is the isolation boundary; Codex's own Linux sandbox may not start in it.
        "--sandbox",
        "danger-full-access",
        "--output-last-message",
        str(last_message_file),
        "-",  # read the prompt from stdin
    ]
    log("codex_start", workspace=workspace.name, command=command[:-1])
    process = subprocess.Popen(
        command,
        cwd=workspace,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        bufsize=1,
    )

    def forward_stderr() -> None:
        assert process.stderr is not None
        for line in process.stderr:
            log("codex_stderr", line=line.rstrip("\n"))

    stderr_thread = threading.Thread(target=forward_stderr, daemon=True)
    stderr_thread.start()
    timer = threading.Timer(CODEX_TIMEOUT_SECONDS, process.kill)
    timer.start()
    try:
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(prompt)
        process.stdin.close()
        for line in process.stdout:
            line = line.rstrip("\n")
            if not line:
                continue
            log("codex_event", data=line)
            emit(line)
        exit_code = process.wait()
    finally:
        timer.cancel()
        stderr_thread.join(timeout=5)
    final_message = (
        last_message_file.read_text() if last_message_file.exists() else None
    )
    result = {
        "type": "result",
        "exit_code": exit_code,
        "timed_out": exit_code is not None and exit_code < 0,
        "final_message": final_message,
        "workspace_status": git_status(workspace),
        "duration_seconds": round(time.monotonic() - started, 1),
    }
    log("codex_end", **{k: v for k, v in result.items() if k != "final_message"})
    return result


class Handler(BaseHTTPRequestHandler):
    server_version = "codex-agentcore/0.1"

    def log_message(self, format: str, *args: object) -> None:
        log("http", line=format % args)

    def send_json(self, status: int, payload: dict) -> None:
        body = json.dumps(payload).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_GET(self) -> None:
        if self.path != "/ping":
            self.send_json(404, {"error": "not found"})
            return
        with _active_lock:
            busy = _active > 0
        # No time_of_last_update: the platform tracks status changes itself.
        self.send_json(200, {"status": "HealthyBusy" if busy else "Healthy"})

    def do_POST(self) -> None:
        global _active
        if self.path != "/invocations":
            self.send_json(404, {"error": "not found"})
            return
        length = int(self.headers.get("Content-Length") or 0)
        try:
            prompt, stream = parse_request(self.rfile.read(length))
        except ValueError as error:
            self.send_json(400, {"error": str(error)})
            return
        workspace = workspace_for(self.headers.get(SESSION_HEADER))
        lock = workspace_lock(workspace)
        if not lock.acquire(blocking=False):
            self.send_json(409, {"error": "a Codex task is already running in this session"})
            return
        with _active_lock:
            _active += 1
        try:
            if stream:
                self.send_response(200)
                self.send_header("Content-Type", "text/event-stream")
                self.send_header("Cache-Control", "no-cache")
                self.end_headers()
                client = {"connected": True}

                def emit(line: str) -> None:
                    if not client["connected"]:
                        return
                    try:
                        self.wfile.write(f"data: {line}\n\n".encode())
                        self.wfile.flush()
                    except (BrokenPipeError, ConnectionResetError):
                        # Keep running Codex; its events are still in the logs.
                        client["connected"] = False
                        log("client_disconnected")

                result = run_codex(prompt, workspace, emit)
                emit(json.dumps(result))
            else:
                result = run_codex(prompt, workspace, lambda line: None)
                self.send_json(200, result)
        except Exception as error:  # noqa: BLE001 - report every failure to the caller
            log("invocation_failed", error=repr(error))
            if not stream:
                self.send_json(500, {"error": repr(error)})
        finally:
            with _active_lock:
                _active -= 1
            lock.release()


def main() -> None:
    write_codex_config()
    WORKSPACE_ROOT.mkdir(parents=True, exist_ok=True)
    server = ThreadingHTTPServer(("0.0.0.0", PORT), Handler)
    log("listening", port=PORT)
    server.serve_forever()


if __name__ == "__main__":
    main()
