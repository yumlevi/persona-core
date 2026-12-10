#!/usr/bin/env python3
"""Unit smoke tests for PersonaHarborAgent (no Docker or live API required).

Verifies:
1. Valid harness profiles (`default`, `lean`, `triforce`) and rejection of invalid ones.
2. Environment variable propagation (`SPORE_HARNESS`, `PERSONA_HARNESS`, `SPORE_MODEL`, API keys).
3. `setup()` uploads Persona source (if provided), seed settings.db (if provided), and headless driver.
4. `run()` uploads instruction prompt, invokes the driver with the right env, downloads
   `persona_result.json`, and populates `AgentContext` token counts + metadata.
5. `persona_cmd` mode bypasses Node install & driver upload and invokes the custom CLI command.
"""

from __future__ import annotations

import asyncio
import json
import sqlite3
import sys
import tempfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any

# Allow running directly as `python3 /app/tests/evals/harbor-adapter/smoke_test.py`
sys.path.insert(0, str(Path(__file__).resolve().parent))

from persona_agent import (  # noqa: E402
    AgentContext,
    HEADLESS_DRIVER_JS,
    PersonaHarborAgent,
    VALID_HARNESS_PROFILES,
)


@dataclass
class FakeExecResult:
    stdout: str = ""
    stderr: str = ""
    return_code: int = 0


class FakeEnvironment:
    """In-memory mock of Harbor's BaseEnvironment."""

    def __init__(self, *, node_installed: bool = True, mock_result: dict[str, Any] | None = None) -> None:
        self.node_installed = node_installed
        self.mock_result = mock_result or {
            "harness": "triforce",
            "model": "anthropic/claude-sonnet-4-6",
            "elapsedMs": 4321,
            "iterations": 7,
            "input_tokens": 12400,
            "cache_read_input_tokens": 8100,
            "output_tokens": 1450,
            "toolUsage": {"read_file": 3, "exec": 4},
            "text": "Fixed and verified.",
            "error": None,
        }
        self.commands: list[tuple[str, dict[str, str] | None]] = []
        self.uploaded_files: dict[str, bytes] = {}
        self.uploaded_dirs: dict[str, Path] = {}

    async def exec(
        self,
        command: str,
        cwd: str | None = None,
        env: dict[str, str] | None = None,
        timeout_sec: int | None = None,
        user: str | int | None = None,
    ) -> FakeExecResult:
        self.commands.append((command, env))
        if "process.versions.node" in command:
            return FakeExecResult(return_code=0 if self.node_installed else 1)
        return FakeExecResult(stdout="[persona-harbor] completed\n", stderr="", return_code=0)

    async def upload_file(self, source_path: Path | str, target_path: str) -> None:
        self.uploaded_files[target_path] = Path(source_path).read_bytes()

    async def upload_dir(self, source_dir: Path | str, target_dir: str) -> None:
        self.uploaded_dirs[target_dir] = Path(source_dir)

    async def download_file(self, source_path: str, target_path: Path | str) -> None:
        Path(target_path).write_text(json.dumps(self.mock_result), encoding="utf-8")


async def run_tests() -> None:
    with tempfile.TemporaryDirectory(prefix="persona-harbor-smoke-") as tmp:
        tmp_path = Path(tmp)

        # 1. All 3 valid harness profiles initialize cleanly; invalid raises ValueError
        for profile in VALID_HARNESS_PROFILES:
            ag = PersonaHarborAgent(
                logs_dir=tmp_path / f"logs-{profile}",
                model_name="anthropic/claude-sonnet-4-6",
                harness=profile,
            )
            assert ag.name() == "persona"
            assert ag.harness == profile
            assert ag.version() and profile in ag.version()
            env = ag.build_env()
            assert env["SPORE_HARNESS"] == profile
            assert env["PERSONA_HARNESS"] == profile
            assert env["SPORE_MODEL"] == "anthropic/claude-sonnet-4-6"
            # DEFECT-S3: providers are plugins, so plugins MUST remain enabled
            assert env["SPORE_PLUGINS_ENABLED"] == "true"
            assert env["PERSONA_PLUGINS_ENABLED"] == "true"
            # Safety overrides: webPort disabled, background workers off
            assert env["PERSONA_WEB_PORT"] == "0"
            assert env["SPORE_WEB_PORT"] == "0"
            assert env["SPORE_LEARNING_MODE"] == "disabled"
            assert env["SPORE_JANITOR_ENABLED"] == "false"
            assert env["SPORE_GRAPH_MAINTENANCE_ENABLED"] == "false"
            assert env["SPORE_BACKUP_ENABLED"] == "false"

        try:
            PersonaHarborAgent(logs_dir=tmp_path / "bad", harness="bogus")
            raise AssertionError("Expected ValueError for invalid harness profile")
        except ValueError:
            pass

        # 2. Full setup + run lifecycle with persona_source + real SQLite seed_settings_db
        fake_src = tmp_path / "fake-persona-src"
        fake_src.mkdir()
        (fake_src / "app.js").write_text("// stub\n", encoding="utf-8")
        fake_seed = tmp_path / "settings.db"
        conn = sqlite3.connect(str(fake_seed))
        conn.execute(
            "CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT, type TEXT, updated_at INTEGER, updated_by TEXT)"
        )
        conn.executemany(
            "INSERT INTO settings(key, value, type, updated_at, updated_by) VALUES (?, ?, ?, 1, 'test')",
            [
                ("providers.openrouter.apiKey", "sk-or-keep-me", "secret"),
                ("models.planner", "openrouter/anthropic/claude-sonnet-4.6", "string"),
                ("plugins.telegram.botToken", "12345:LIVE-TOKEN-MUST-BE-STRIPPED", "secret"),
                ("plugins.telegram.enabled", "true", "boolean"),
                ("channels.discord.token", "discord-live-secret", "secret"),
                ("webPort", "18801", "integer"),
                ("workspacePath", "/workspace", "string"),
                ("learningMode", "always", "enum"),
                ("graphMaintenanceEnabled", "true", "boolean"),
            ],
        )
        conn.commit()
        conn.close()

        logs_dir = tmp_path / "trial-logs"
        agent = PersonaHarborAgent(
            logs_dir=logs_dir,
            model_name="anthropic/claude-sonnet-4-6",
            harness="triforce",
            persona_source=str(fake_src),
            seed_settings_db=str(fake_seed),
            extra_env={"ANTHROPIC_API_KEY": "sk-test-dummy"},
        )
        env_mock = FakeEnvironment(node_installed=True)
        await agent.setup(env_mock)

        assert "/opt/persona" in env_mock.uploaded_dirs
        assert "/tmp/persona-harbor-data/settings.db" in env_mock.uploaded_files
        assert "/tmp/persona-harbor-driver.js" in env_mock.uploaded_files
        assert env_mock.uploaded_files["/tmp/persona-harbor-driver.js"].decode("utf-8") == HEADLESS_DRIVER_JS

        # Verify uploaded settings.db was sanitized (stripped live tokens/webPort, kept LLM provider key)
        uploaded_db_path = tmp_path / "uploaded_settings.db"
        uploaded_db_path.write_bytes(env_mock.uploaded_files["/tmp/persona-harbor-data/settings.db"])
        uconn = sqlite3.connect(str(uploaded_db_path))
        urows = dict(uconn.execute("SELECT key, value FROM settings").fetchall())
        uconn.close()
        assert urows.get("providers.openrouter.apiKey") == "sk-or-keep-me"
        assert urows.get("models.planner") == "openrouter/anthropic/claude-sonnet-4.6"
        assert "plugins.telegram.botToken" not in urows
        assert "channels.discord.token" not in urows
        assert "webPort" not in urows
        assert "workspacePath" not in urows
        assert urows.get("plugins.telegram.enabled") == "false"
        assert urows.get("learningMode") == "disabled"
        assert urows.get("graphMaintenanceEnabled") == "false"
        assert urows.get("pluginsEnabled") == "true"

        # Original seed file must remain untouched
        oconn = sqlite3.connect(str(fake_seed))
        orows = dict(oconn.execute("SELECT key, value FROM settings").fetchall())
        oconn.close()
        assert orows.get("plugins.telegram.botToken") == "12345:LIVE-TOKEN-MUST-BE-STRIPPED"

        ctx = AgentContext()
        await agent.run("Fix the bug in /workspace/repo", env_mock, ctx)

        assert "/tmp/persona-harbor-prompt.txt" in env_mock.uploaded_files
        assert env_mock.uploaded_files["/tmp/persona-harbor-prompt.txt"].decode("utf-8") == "Fix the bug in /workspace/repo"

        # Verify run command received SPORE_HARNESS=triforce, SPORE_PLUGINS_ENABLED=true, and API key
        run_cmds = [(c, e) for c, e in env_mock.commands if "persona-harbor-driver.js" in c and e is not None]
        assert len(run_cmds) == 1, f"Expected 1 driver exec, got {run_cmds}"
        _, run_env = run_cmds[0]
        assert run_env is not None
        assert run_env["SPORE_HARNESS"] == "triforce"
        assert run_env["SPORE_PLUGINS_ENABLED"] == "true"
        assert run_env["PERSONA_WEB_PORT"] == "0"
        assert run_env["ANTHROPIC_API_KEY"] == "sk-test-dummy"

        # Verify AgentContext populated from persona_result.json
        assert ctx.n_input_tokens == 12400
        assert ctx.n_cache_tokens == 8100
        assert ctx.n_output_tokens == 1450
        assert ctx.metadata is not None
        assert ctx.metadata["harness"] == "triforce"
        assert ctx.metadata["iterations"] == 7
        assert ctx.metadata["return_code"] == 0
        assert (logs_dir / "persona_stdout.log").is_file()
        assert (logs_dir / "persona_result.json").is_file()

        # 3. Custom persona_cmd mode
        cli_agent = PersonaHarborAgent(
            logs_dir=tmp_path / "cli-logs",
            model_name="gemini/gemini-2.5-pro",
            harness="lean",
            persona_cmd="persona headless",
        )
        cli_env = FakeEnvironment(mock_result={"harness": "lean", "input_tokens": 500, "output_tokens": 100})
        await cli_agent.setup(cli_env)
        assert "/tmp/persona-harbor-driver.js" not in cli_env.uploaded_files
        cli_ctx = AgentContext()
        await cli_agent.run("Solve task", cli_env, cli_ctx)
        assert any(c.startswith("persona headless --prompt-file") for c, _ in cli_env.commands)
        assert cli_ctx.n_input_tokens == 500
        assert cli_ctx.n_output_tokens == 100

    print("smoke_test.py: ALL CHECKS PASSED")


if __name__ == "__main__":
    asyncio.run(run_tests())
