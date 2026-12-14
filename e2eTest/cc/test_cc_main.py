"""The cc server (templates/cc/agent/main.py), with a fake `claude` that prints a stream-json run."""

import json
import os
import stat
from pathlib import Path

import pytest

from cc_main import (  # noqa: E402 - conftest.py loads it
    CC_VERSION,
    ConfigError,
    LOCAL_SETTINGS,
    SETTINGS,
    Paths,
    TaskHealth,
    cc_command,
    cc_env,
    load_config,
    local_binary,
    permission_mode_for,
    run_cc,
)
import cc_main

# What a user runs to install the cc that agentcore dev runs; create prints the same (cc.test.ts).
LOCAL_INSTALL = (
    'curl -fsSL -o /tmp/claude-2.1.346-darwin-arm64 https://downloads.claude.ai/claude-code-releases/2.1.346/darwin-arm64/claude && echo "65f4f3b6c732e4207d2aec33a56242f7d56174de531c76ac7ac5af402dc62136  /tmp/claude-2.1.346-darwin-arm64" | shasum -a 256 -c - && mkdir -p ~/.agentcore/cc/2.1.346-darwin-arm64/bin && install -m 755 /tmp/claude-2.1.346-darwin-arm64 ~/.agentcore/cc/2.1.346-darwin-arm64/bin/claude'
)

CONFIG = json.loads((Path(cc_main.__file__).parent / "agent-config.json").read_text())

FAKE = """#!/bin/bash
prompt=$(cat)
echo '{"type":"system","subtype":"init","model":"anthropic.claude-haiku-4-5","permissionMode":"bypassPermissions"}'
echo '{"type":"system","subtype":"thinking_tokens","estimated_tokens":3}'
echo '{"type":"system","subtype":"thinking_tokens","estimated_tokens":6}'
echo '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","input":{}}]}}'
echo '{"type":"user","message":{"content":[{"type":"tool_result","is_error":true,"content":"exit 1"}]}}'
echo "hello" > hello.txt
case "$FAKE_MODE" in
  noresult) ;;
  maxturns) echo '{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":9,"permission_denials":[]}' ;;
  denied) echo '{"type":"result","subtype":"success","is_error":false,"result":"could not run it","num_turns":2,"permission_denials":[{"tool_name":"Bash"}]}' ;;
  *) echo '{"type":"result","subtype":"success","is_error":false,"result":"done: '"${#prompt}"'","num_turns":2,"total_cost_usd":0.01,"stop_reason":"end_turn","permission_denials":[]}'
     echo '{"type":"system","subtype":"task_notification"}' ;;
esac
"""


def config(**changes):
    return {**json.loads(json.dumps(CONFIG)), **changes}


def where(tmp_path: Path, claude: str = "claude") -> Paths:
    return Paths(
        home=tmp_path / "home",
        cc_config=tmp_path / "home" / ".claude",
        workspaces=tmp_path / "ws",
        results=tmp_path / "results",
        manifests=tmp_path / "manifests",
        claude=claude,
    )


@pytest.fixture
def cloud(monkeypatch):
    monkeypatch.delenv("LOCAL_DEV", raising=False)
    monkeypatch.setenv("AWS_REGION", "us-west-2")


@pytest.fixture
def local(monkeypatch):
    monkeypatch.setenv("LOCAL_DEV", "1")
    monkeypatch.setenv("AWS_REGION", "us-west-2")


def test_the_command_has_verbose_the_tools_and_no_web(tmp_path, cloud):
    command = cc_command(CONFIG, where(tmp_path))
    assert command[1:5] == ["-p", "--output-format", "stream-json", "--verbose"]
    assert command[command.index("--tools") + 1] == "Bash,Read,Edit,Write,Glob,Grep"
    assert command[command.index("--disallowedTools") + 1] == "WebFetch,WebSearch"
    assert command[command.index("--permission-mode") + 1] == "bypassPermissions"
    assert command[command.index("--model") + 1] == "anthropic.claude-haiku-4-5"
    assert "--append-system-prompt-file" in command and "--no-session-persistence" in command
    # No user settings, and no attribution in commits and pull requests, in the cloud too.
    assert command[command.index("--setting-sources") + 1] == "project,local"
    assert json.loads(command[command.index("--settings") + 1]) == {"attribution": {"commit": "", "pr": ""}}


def test_local_runs_accept_edits_with_cc_sandbox(tmp_path, local):
    command = cc_command(CONFIG, where(tmp_path))
    assert command[command.index("--permission-mode") + 1] == "acceptEdits"
    settings = json.loads(command[command.index("--settings") + 1])
    # Bash runs without a prompt inside the sandbox (in -p mode nobody can answer one), cannot run
    # outside it, and cc refuses to start without it; Write and Edit stay in the workspace.
    assert settings["sandbox"] == {
        "enabled": True,
        "autoAllowBashIfSandboxed": True,
        "allowUnsandboxedCommands": False,
        "failIfUnavailable": True,
    }
    assert settings["permissions"] == {"blockWritesOutsideWorkingDirectories": True}
    assert settings["attribution"] == {"commit": "", "pr": ""}
    assert command[command.index("--setting-sources") + 1] == "project,local"


def test_bypass_permissions_never_runs_locally(tmp_path, local):
    bad = config(permissionMode={"cloud": "bypassPermissions", "local": "bypassPermissions"})
    path = tmp_path / "agent-config.json"
    path.write_text(json.dumps(bad))
    with pytest.raises(ConfigError, match="bypassPermissions never runs on your machine"):
        load_config(path)
    with pytest.raises(ConfigError, match="never runs on your machine"):
        permission_mode_for(bad)


@pytest.mark.parametrize("tools", [["Bash", "WebFetch"], ["WebSearch"], [], "Bash", ["rm -rf"]])
def test_tools_are_checked(tmp_path, cloud, tools):
    path = tmp_path / "agent-config.json"
    path.write_text(json.dumps(config(tools=tools)))
    with pytest.raises(ConfigError, match="tools"):
        load_config(path)


def test_web_search_must_stay_disabled(tmp_path, cloud):
    path = tmp_path / "agent-config.json"
    path.write_text(json.dumps(config(webSearch="enabled")))
    with pytest.raises(ConfigError, match='webSearch must be "disabled"'):
        load_config(path)


def test_env_mantle_aliases_and_home(tmp_path, cloud, monkeypatch):
    env = cc_env(CONFIG, where(tmp_path))
    assert env["CLAUDE_CODE_USE_MANTLE"] == "1" and env["DISABLE_UPDATES"] == "1"
    # In the cloud cc reads the workspace's own CLAUDE.md, as Codex reads its AGENTS.md; no auto memory.
    assert "CLAUDE_CODE_DISABLE_CLAUDE_MDS" not in env
    assert env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] == "1"
    for alias in ("OPUS", "SONNET", "HAIKU"):
        assert env[f"ANTHROPIC_DEFAULT_{alias}_MODEL"] == "anthropic.claude-haiku-4-5"
    assert env["HOME"] == str(tmp_path / "home")
    monkeypatch.setenv("AGENT_CC_PIN_ALIASES", "0")
    assert "ANTHROPIC_DEFAULT_OPUS_MODEL" not in cc_env(CONFIG, where(tmp_path))


def test_local_keeps_your_home_and_puts_cc_config_in_the_project(tmp_path, local, monkeypatch):
    monkeypatch.setenv("HOME", "/Users/someone")
    env = cc_env(CONFIG, where(tmp_path))
    assert env["HOME"] == "/Users/someone"
    # Locally no CLAUDE.md at all: the workspace is below your home folder, and its ~/.claude/CLAUDE.md.
    assert env["CLAUDE_CODE_DISABLE_CLAUDE_MDS"] == "1"
    assert env["CLAUDE_CODE_DISABLE_AUTO_MEMORY"] == "1"
    assert env["CLAUDE_CONFIG_DIR"] == str(tmp_path / "home" / ".claude")


def fake_claude(tmp_path: Path) -> str:
    path = tmp_path / "claude"
    path.write_text(FAKE)
    path.chmod(path.stat().st_mode | stat.S_IEXEC)
    return str(path)


def run(tmp_path, monkeypatch, mode="success"):
    monkeypatch.setenv("FAKE_MODE", mode)
    w = where(tmp_path, fake_claude(tmp_path))
    workspace = cc_main.workspace_for(w, "s1")
    return list(run_cc("write hello", CONFIG, w, workspace, "s1"))


def test_a_run_streams_events_without_thinking_tokens_and_ends_with_the_result(tmp_path, cloud, monkeypatch):
    events = run(tmp_path, monkeypatch)
    assert not any(e.get("subtype") == "thinking_tokens" for e in events)
    result = events[-1]
    assert result["type"] == "result" and result["run_ok"] is True
    assert result["final_message"] == "done: 11"  # the prompt reached cc on stdin
    assert result["failed_tool_calls"] == 1  # the tool_result error
    assert result["permission_denials"] == 0
    assert result["error_events"] == 0
    assert result["agent_details"]["thinking_token_events"] == 2
    assert result["agent_details"]["cost_basis"] == "list"
    assert result["agent_details"]["cc_version"] == CC_VERSION
    assert result["results"]["enabled"] is True and (tmp_path / "results" / "hello.txt").exists()


def test_an_error_result_is_not_run_ok(tmp_path, cloud, monkeypatch):
    result = run(tmp_path, monkeypatch, "maxturns")[-1]
    assert result["run_ok"] is False and result["error_events"] == 1
    assert any("error_max_turns" in error for error in result["errors"])


def test_no_result_event_is_not_run_ok(tmp_path, cloud, monkeypatch):
    result = run(tmp_path, monkeypatch, "noresult")[-1]
    assert result["run_ok"] is False
    assert "cc ended without a result event" in result["errors"]


def test_task_health_counts_only_what_it_should():
    health = TaskHealth()
    health.observe({"type": "system", "subtype": "thinking_tokens"})
    health.observe({"type": "assistant", "message": {"content": [{"type": "tool_result", "is_error": True}]}})
    health.observe({"type": "result", "subtype": "success", "is_error": False, "permission_denials": []})
    assert health.summary(0, False) == {
        "run_ok": True, "failed_tool_calls": 0, "permission_denials": 0, "error_events": 0, "errors": []
    }


def test_local_binary_is_the_pinned_one_or_agent_cc_bin(tmp_path, monkeypatch):
    monkeypatch.setenv("HOME", str(tmp_path))
    monkeypatch.delenv("AGENT_CC_BIN", raising=False)
    assert cc_main.LOCAL_INSTALL_COMMAND == LOCAL_INSTALL
    with pytest.raises(ConfigError) as missing:
        local_binary()
    # The Codex template's wording for a Codex not on PATH, with the command to copy.
    assert str(missing.value) == (
        "agentcore dev runs the cc 2.1.346 installed on this machine, and there is no `claude` at "
        f"~/.agentcore/cc/2.1.346-darwin-arm64/bin/claude: install it ({LOCAL_INSTALL}), then invoke again. "
        "To run another cc instead, set AGENT_CC_BIN to its path"
    )
    cached = tmp_path / ".agentcore" / "cc" / f"{CC_VERSION}-darwin-arm64" / "bin" / "claude"
    cached.parent.mkdir(parents=True)
    cached.write_text("not the pinned binary")
    with pytest.raises(ConfigError) as wrong:
        local_binary()
    assert "has SHA-256" in str(wrong.value) and "not the pinned" in str(wrong.value)
    assert f"install it again ({LOCAL_INSTALL}), then invoke again" in str(wrong.value)
    override = fake_claude(tmp_path)
    monkeypatch.setenv("AGENT_CC_BIN", override)
    assert local_binary() == override


def test_inherited_anthropic_and_claude_settings_do_not_reach_cc(tmp_path, local, monkeypatch):
    monkeypatch.setenv("ANTHROPIC_BASE_URL", "http://elsewhere.invalid")
    monkeypatch.setenv("CLAUDE_CODE_USE_BEDROCK", "1")
    monkeypatch.setenv("ANTHROPIC_DEFAULT_OPUS_MODEL", "some-other-model")
    # Inherited values of the server's own settings: the server's win (they are set after the filter).
    monkeypatch.setenv("CLAUDE_CONFIG_DIR", "/somewhere/else")
    monkeypatch.setenv("CLAUDE_CODE_USE_MANTLE", "0")
    monkeypatch.setenv("DISABLE_UPDATES", "0")
    monkeypatch.setenv("AWS_PROFILE", "kept")
    env = cc_env(CONFIG, where(tmp_path))
    assert "ANTHROPIC_BASE_URL" not in env and "CLAUDE_CODE_USE_BEDROCK" not in env
    assert env["ANTHROPIC_DEFAULT_OPUS_MODEL"] == "anthropic.claude-haiku-4-5"
    assert env["CLAUDE_CONFIG_DIR"] == str(tmp_path / "home" / ".claude")
    assert env["CLAUDE_CODE_USE_MANTLE"] == "1"
    assert env["DISABLE_UPDATES"] == "1"
    assert env["AWS_PROFILE"] == "kept"


def test_a_permission_denial_is_not_run_ok(tmp_path, cloud, monkeypatch):
    # In -p mode nobody can grant a denied call, so the task could not do what it set out to.
    result = run(tmp_path, monkeypatch, "denied")[-1]
    assert result["run_ok"] is False
    assert result["permission_denials"] == 1
    assert result["failed_tool_calls"] == 2  # the tool_result error and the denial
    assert any("permission denied" in error for error in result["errors"])


def test_every_run_hides_attribution_and_user_settings(tmp_path, monkeypatch):
    monkeypatch.setenv("AWS_REGION", "us-west-2")
    for local in (False, True):
        if local:
            monkeypatch.setenv("LOCAL_DEV", "1")
        else:
            monkeypatch.delenv("LOCAL_DEV", raising=False)
        command = cc_command(CONFIG, where(tmp_path))
        assert json.loads(command[command.index("--settings") + 1])["attribution"] == SETTINGS["attribution"]
        assert "user" not in command[command.index("--setting-sources") + 1].split(",")


def test_the_cloud_reads_the_workspace_claude_md_even_if_told_otherwise(tmp_path, cloud, monkeypatch):
    # An inherited switch cannot turn the workspace's CLAUDE.md off in the cloud.
    monkeypatch.setenv("CLAUDE_CODE_DISABLE_CLAUDE_MDS", "1")
    assert "CLAUDE_CODE_DISABLE_CLAUDE_MDS" not in cc_env(CONFIG, where(tmp_path))


def test_no_bytecode_is_written_into_the_template_folder():
    # create copies src/assets/templates/cc/agent/ into every new project: importing main.py and
    # sync.py from there must leave no __pycache__ (conftest.py sets sys.dont_write_bytecode).
    import importlib.util
    import sys

    import sync

    assert sys.dont_write_bytecode is True
    for module in (cc_main, sync):
        assert not os.path.exists(importlib.util.cache_from_source(module.__file__))
