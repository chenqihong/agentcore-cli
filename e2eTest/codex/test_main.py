"""main.py: config checks, the local sandbox, and a whole invoke against a fake `codex` on PATH.

Run: uv run --with pytest --with "bedrock-agentcore>=1.18.1,<2" python -m pytest e2eTest/codex
"""

import json
import os
import stat
import subprocess
import tomllib
from types import SimpleNamespace

import pytest

import main

FAKE_CODEX = r'''#!/usr/bin/env python3
import json, os, sys, time
args = sys.argv[1:]
with open(os.environ["FAKE_CODEX_ARGS"], "w") as f:
    json.dump({"args": args, "cwd": os.getcwd(), "codex_home": os.environ.get("CODEX_HOME")}, f)
prompt = sys.stdin.read()
print(json.dumps({"type": "thread.started"}), flush=True)
with open("out.txt", "w") as f:
    f.write(prompt)
print(json.dumps({"type": "item.completed", "item": {"type": "file_change", "status": "completed"}}), flush=True)
if os.environ.get("FAKE_CODEX_TOOL_ERROR"):
    # What Codex printed on the first deploy, when its tool host was missing; it still exited 0.
    print(json.dumps({"type": "item.completed", "item": {"id": "item_0", "type": "error", "message": "Code Mode is unavailable"}}), flush=True)
print("not json", flush=True)
time.sleep(float(os.environ.get("FAKE_CODEX_SLEEP", "0")))
with open(args[args.index("--output-last-message") + 1], "w") as f:
    f.write("done: " + prompt)
print("fake codex stderr", file=sys.stderr, flush=True)
print(json.dumps({"type": "turn.completed"}), flush=True)
sys.exit(int(os.environ.get("FAKE_CODEX_EXIT", "0")))
'''


@pytest.fixture
def local(tmp_path, monkeypatch):
    """agentcore dev: LOCAL_DEV=1, a fake codex on PATH, folders under tmp_path."""
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    codex = bin_dir / "codex"
    codex.write_text(FAKE_CODEX)
    codex.chmod(codex.stat().st_mode | stat.S_IXUSR)
    monkeypatch.setenv("PATH", f"{bin_dir}:{os.environ['PATH']}")
    monkeypatch.setenv("LOCAL_DEV", "1")
    monkeypatch.setenv("AGENT_DEV_DIR", str(tmp_path / "dev"))
    monkeypatch.setenv("AWS_REGION", "us-west-2")
    monkeypatch.setenv("FAKE_CODEX_ARGS", str(tmp_path / "args.json"))
    return tmp_path


def config_copy(tmp_path, **changes):
    config = json.loads(main.CONFIG_FILE.read_text())
    for dotted, value in changes.items():
        target = config
        *parents, last = dotted.split(".")
        for parent in parents:
            target = target[parent]
        target[last] = value
    path = tmp_path / "agent-config.json"
    path.write_text(json.dumps(config))
    return path


def run_invoke(prompt="write out.txt", session="session-0001"):
    return list(main.invoke({"prompt": prompt}, SimpleNamespace(session_id=session)))


class TestConfig:
    def test_the_template_config_is_valid(self):
        config = main.load_config()
        assert config["webSearch"] == "disabled"
        assert config["sandbox"] == {"cloud": "danger-full-access", "local": "workspace-write"}

    @pytest.mark.parametrize(
        "field, value, message",
        [
            ("webSearch", "live", "webSearch"),
            ("sandbox.local", "danger-full-access", "never runs on your machine"),
            ("approval", "on-request", "approval"),
            ("reasoningEffort", "extreme", "reasoningEffort"),
            ("agent", "claude-code", "agent"),
            ("results.sync", "yes", "results.sync"),
        ],
    )
    def test_refuses(self, tmp_path, field, value, message):
        with pytest.raises(main.ConfigError, match=message):
            main.load_config(config_copy(tmp_path, **{field: value}))

    def test_codex_config_toml(self):
        toml = tomllib.loads(main.codex_config_toml(main.load_config(), "us-west-2"))
        assert toml["web_search"] == "disabled"
        assert toml["model_provider"] == "amazon-bedrock"
        assert toml["model"] == "openai.gpt-5.6-luna"
        assert toml["model_reasoning_effort"] == "medium"
        assert toml["approval_policy"] == "never"
        assert toml["model_providers"]["amazon-bedrock"]["aws"]["region"] == "us-west-2"


class TestSandbox:
    def test_local_uses_the_local_sandbox(self, monkeypatch):
        monkeypatch.setenv("LOCAL_DEV", "1")
        assert main.sandbox_for(main.load_config()) == "workspace-write"

    def test_cloud_uses_the_cloud_sandbox(self, monkeypatch):
        monkeypatch.delenv("LOCAL_DEV", raising=False)
        assert main.sandbox_for(main.load_config()) == "danger-full-access"

    def test_local_never_runs_danger_full_access_even_past_load_config(self, monkeypatch):
        monkeypatch.setenv("LOCAL_DEV", "1")
        config = main.load_config()
        config["sandbox"]["local"] = "danger-full-access"
        with pytest.raises(main.ConfigError, match="never runs on your machine"):
            main.sandbox_for(config)


class TestInvoke:
    def test_streams_events_then_a_result_and_syncs_the_workspace(self, local):
        events = run_invoke("hello")
        assert events[0] == {"type": "thread.started"}
        assert {"type": "codex_output", "line": "not json"} in events
        result = events[-1]
        assert result["type"] == "result" and result["exit_code"] == 0
        assert result["final_message"] == "done: hello"
        assert "?? out.txt" in result["workspace_status"]
        assert result["results"]["written"] >= 1
        assert (local / "dev" / "results" / "session-0001" / "out.txt").read_text() == "hello"

        args = json.loads((local / "args.json").read_text())
        assert args["args"][args["args"].index("--sandbox") + 1] == "workspace-write"
        assert "danger-full-access" not in args["args"]
        assert args["codex_home"] == str(local / "dev" / "codex-home")
        home = local / "dev" / "codex-home"
        assert 'web_search = "disabled"' in (home / "config.toml").read_text()
        assert (home / "AGENTS.md").read_text() == (main.HERE / "AGENTS.md").read_text()

    def test_a_failing_codex_still_syncs(self, local, monkeypatch):
        monkeypatch.setenv("FAKE_CODEX_EXIT", "3")
        result = run_invoke("x")[-1]
        assert result["exit_code"] == 3
        assert "fake codex stderr" in result["stderr_tail"]
        assert (local / "dev" / "results" / "session-0001" / "out.txt").exists()

    def test_a_client_that_disconnects_still_gets_the_workspace_synced(self, local, monkeypatch):
        monkeypatch.setenv("FAKE_CODEX_SLEEP", "30")
        stream = main.invoke({"prompt": "x"}, SimpleNamespace(session_id="session-0002"))
        assert next(stream) == {"type": "thread.started"}
        # The fake writes out.txt before it prints the file_change event: wait for that event, so
        # the file exists when the client goes away (otherwise the test races the fake).
        assert next(stream)["item"]["type"] == "file_change"
        stream.close()  # what the SDK does when the client goes away
        assert (local / "dev" / "results" / "session-0002" / "out.txt").exists()

    def test_a_second_sync_of_the_same_session_writes_only_changes(self, local):
        run_invoke("same")
        second = run_invoke("same")[-1]["results"]
        # out.txt is rewritten with the same content; only Codex's own .git changes would be written.
        assert second["written"] == 0

    def test_refuses_a_request_without_a_prompt(self, local):
        events = list(main.invoke({"text": "x"}, SimpleNamespace(session_id="s")))
        assert len(events) == 1 and events[0]["type"] == "error" and '"prompt"' in events[0]["error"]

    def test_refuses_a_second_task_in_a_busy_session(self, local):
        lock = main.lock_for("session-0003")
        lock.acquire()
        try:
            events = run_invoke(session="session-0003")
        finally:
            lock.release()
        assert events[0]["type"] == "error" and "already running" in events[0]["error"]

    def test_says_how_to_install_codex_when_it_is_missing(self, local, monkeypatch):
        monkeypatch.setenv("PATH", "/usr/bin:/bin")
        events = run_invoke()
        assert events[0]["type"] == "error" and "install it" in events[0]["error"]

    def test_the_dev_folder_is_ignored_by_git(self, local):
        run_invoke()
        assert (local / "dev" / ".gitignore").read_text().endswith("*\n")


class TestTaskHealth:
    # The events of the first deploy's invoke: a tool host error item, then a normal turn.
    FIRST_DEPLOY = [
        {"type": "thread.started"},
        {"type": "item.completed", "item": {"id": "item_0", "type": "error", "message": "Code Mode is unavailable"}},
        {"type": "turn.started"},
        {"type": "item.completed", "item": {"type": "agent_message", "text": "I couldn't create hello.py"}},
        {"type": "turn.completed"},
    ]

    def health(self, events):
        health = main.TaskHealth()
        for event in events:
            health.observe(event)
        return health

    def test_an_error_item_makes_an_exit_code_0_run_not_ok(self):
        summary = self.health(self.FIRST_DEPLOY).summary(0, False)
        assert summary == {
            "run_ok": False,
            "failed_tool_calls": 0,
            "error_events": 1,
            "errors": ["Code Mode is unavailable"],
        }

    def test_a_failed_command_the_agent_recovers_from_is_reported_but_the_run_is_ok(self):
        # The third invoke: `git commit` failed (no author), Codex set one and committed.
        events = [
            {"type": "item.completed", "item": {"type": "command_execution", "command": "git commit -m greet", "status": "failed"}},
            {"type": "item.completed", "item": {"type": "command_execution", "command": "git config user.name x", "status": "completed"}},
            {"type": "item.completed", "item": {"type": "command_execution", "command": "git commit -m greet", "status": "completed"}},
            {"type": "turn.completed"},
        ]
        summary = self.health(events).summary(0, False)
        assert summary["run_ok"] is True
        assert summary["failed_tool_calls"] == 1 and summary["error_events"] == 0
        assert summary["errors"] == ["command_execution failed: git commit -m greet"]

    def test_failed_and_declined_tool_calls_are_counted_once(self):
        command = {"type": "command_execution", "command": "pytest", "status": "failed"}
        events = [
            {"type": "item.started", "item": {**command, "status": "in_progress"}},
            {"type": "item.updated", "item": command},
            {"type": "item.completed", "item": command},
            {"type": "item.completed", "item": {"type": "file_change", "status": "declined"}},
        ]
        summary = self.health(events).summary(0, False)
        assert summary["failed_tool_calls"] == 2 and summary["run_ok"] is True
        assert summary["errors"][0] == "command_execution failed: pytest"

    def test_top_level_error_and_turn_failed_are_error_events(self):
        events = [{"type": "error", "message": "stream lost"}, {"type": "turn.failed", "error": {"message": "quota"}}]
        summary = self.health(events).summary(1, False)
        assert summary["error_events"] == 2 and summary["errors"] == ["stream lost", "quota"]

    def test_a_clean_run_is_ok_and_a_timeout_or_a_non_zero_exit_is_not(self):
        clean = [e for e in self.FIRST_DEPLOY if e.get("item", {}).get("type") != "error"]
        assert self.health(clean).summary(0, False)["run_ok"] is True
        assert self.health(clean).summary(-9, True)["run_ok"] is False
        assert self.health(clean).summary(1, False)["run_ok"] is False

    def test_keeps_at_most_five_messages(self):
        events = [{"type": "item.completed", "item": {"type": "error", "message": str(i)}} for i in range(8)]
        summary = self.health(events).summary(0, False)
        assert summary["error_events"] == 8 and len(summary["errors"]) == 5


class TestInvokeHealth:
    def test_the_result_says_not_ok_on_an_error_event_with_exit_code_0(self, local, monkeypatch):
        monkeypatch.setenv("FAKE_CODEX_TOOL_ERROR", "1")
        result = run_invoke()[-1]
        assert result["exit_code"] == 0
        assert result["run_ok"] is False and result["error_events"] == 1

    def test_the_result_says_ok_for_a_clean_run(self, local):
        result = run_invoke()[-1]
        assert result["run_ok"] is True and result["failed_tool_calls"] == 0
        assert "succeeded" not in result


class TestWorkspace:
    def test_the_workspace_has_a_git_author_so_a_first_commit_works(self, local):
        run_invoke()
        workspace = local / "dev" / "workspace" / "session-0001"
        for key, value in main.GIT_IDENTITY.items():
            got = subprocess.run(["git", "config", "--local", key], cwd=workspace, capture_output=True, text=True)
            assert got.stdout.strip() == value
        subprocess.run(["git", "add", "-A"], cwd=workspace, check=True)
        commit = subprocess.run(["git", "commit", "-q", "-m", "x"], cwd=workspace, capture_output=True, text=True,
                                env={"PATH": os.environ["PATH"], "HOME": str(local / "nohome")})
        assert commit.returncode == 0, commit.stderr

    def test_git_init_writes_no_sample_hooks(self, local):
        run_invoke()
        git = local / "dev" / "workspace" / "session-0001" / ".git"
        assert (git / "HEAD").is_file()
        assert not list(git.glob("hooks/*.sample"))

    def test_the_cloud_runs_codex_from_the_package_layout(self, monkeypatch):
        monkeypatch.delenv("LOCAL_DEV", raising=False)
        assert main.paths().codex == str(main.HERE / ".codex-dist" / "bin" / "codex")


class TestEarlierMicroVm:
    def test_the_result_warns_when_the_results_folder_already_had_files(self, local):
        earlier = local / "dev" / "results" / "session-0009"
        earlier.mkdir(parents=True)
        (earlier / "old.txt").write_text("earlier microVM")
        result = run_invoke(session="session-0009")[-1]
        assert result["results"]["warnings"] and "nothing in it was deleted" in result["results"]["warnings"][0]
        assert (earlier / "old.txt").read_text() == "earlier microVM"
        # A sync warning does not touch run_ok: that is Codex's own run only.
        assert result["run_ok"] is True

    def test_no_warning_for_a_new_session(self, local):
        assert run_invoke(session="session-0010")[-1]["results"]["warnings"] == []


def test_no_bytecode_is_written_into_the_template_folder():
    # create copies src/assets/templates/codex/agent/ into every new project: importing main.py and
    # sync.py from there must leave no __pycache__ (conftest.py sets sys.dont_write_bytecode).
    import importlib.util
    import sys

    import sync

    assert sys.dont_write_bytecode is True
    for module in (main, sync):
        assert not os.path.exists(importlib.util.cache_from_source(module.__file__))
