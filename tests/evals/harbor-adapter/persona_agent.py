"""Harbor custom agent adapter for Persona (default | lean | triforce).

Drives Persona inside a Harbor trial container (e.g. Terminal-Bench 2.0 or
SWE-bench Pro V2 HARD-51) so `SPORE_HARNESS=default|lean|triforce` can be
benchmarked externally on any Docker host via `harbor run`.

Design notes:
- Inherits from `harbor.agents.base.BaseAgent` when `harbor` is installed, and
  falls back to a minimal compatible protocol shim when imported outside a
  Harbor environment (e.g. local unit smoke tests).
- Supports two execution modes inside the Harbor container:
  1. `persona_dir` (default `/opt/persona` or uploaded from host): boots Persona
     headlessly via a tiny generated Node driver that invokes `boot()` and
     `agent.processMessage()` directly against the Harbor task's working directory.
  2. `persona_cmd` override: invokes a pre-installed Persona CLI command inside
     the container (e.g. `persona run --prompt-file ...`).
- Passes `SPORE_HARNESS` (`default` | `lean` | `triforce`), model selection,
  and provider API keys cleanly into the container environment.
- Parses Persona's structured JSON telemetry output to populate Harbor's
  `AgentContext` (`n_input_tokens`, `n_cache_tokens`, `n_output_tokens`,
  `metadata`).
"""

from __future__ import annotations

import json
import logging
import os
import shlex
import shutil
import sqlite3
import tempfile
from pathlib import Path, PurePosixPath
from typing import Any

try:
    from harbor.agents.base import BaseAgent  # type: ignore[import-not-found]
    from harbor.environments.base import BaseEnvironment  # type: ignore[import-not-found]
    from harbor.models.agent.context import AgentContext  # type: ignore[import-not-found]
    HARBOR_INSTALLED = True
except ImportError:
    HARBOR_INSTALLED = False

    class BaseAgent:  # type: ignore[no-redef]
        """Minimal Harbor BaseAgent protocol shim for offline unit testing."""

        def __init__(
            self,
            logs_dir: Path,
            model_name: str | None = None,
            logger: logging.Logger | None = None,
            *args: Any,
            extra_env: dict[str, str] | None = None,
            **kwargs: Any,
        ) -> None:
            self.logs_dir = Path(logs_dir)
            self.environment_logs_dir = PurePosixPath("/logs/agent")
            self.model_name = model_name
            self.logger = logger or logging.getLogger(__name__)
            self._extra_env: dict[str, str] = dict(extra_env) if extra_env else {}
            self._kwargs = kwargs

        @staticmethod
        def name() -> str:
            raise NotImplementedError

        def version(self) -> str | None:
            return None

        async def setup(self, environment: Any) -> None:
            raise NotImplementedError

        async def run(self, instruction: str, environment: Any, context: Any) -> None:
            raise NotImplementedError

    BaseEnvironment = Any  # type: ignore[misc,assignment]

    class AgentContext:  # type: ignore[no-redef]
        """Minimal Harbor AgentContext shim for offline unit testing."""

        def __init__(
            self,
            n_input_tokens: int | None = None,
            n_cache_tokens: int | None = None,
            n_output_tokens: int | None = None,
            cost_usd: float | None = None,
            metadata: dict[str, Any] | None = None,
        ) -> None:
            self.n_input_tokens = n_input_tokens
            self.n_cache_tokens = n_cache_tokens
            self.n_output_tokens = n_output_tokens
            self.cost_usd = cost_usd
            self.metadata = metadata


VALID_HARNESS_PROFILES = ("default", "lean", "triforce")

# Provider API key environment variables forwarded from host into the trial container.
PROVIDER_ENV_KEYS = (
    "ANTHROPIC_API_KEY",
    "OPENAI_API_KEY",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "OPENROUTER_API_KEY",
    "XAI_API_KEY",
    "GROQ_API_KEY",
    "DEEPSEEK_API_KEY",
    "FIREWORKS_API_KEY",
    "TOGETHER_API_KEY",
    "MISTRAL_API_KEY",
    "OPENAI_BASE_URL",
    "ANTHROPIC_BASE_URL",
)

# Headless Node.js driver uploaded to the trial container when driving Persona's
# /app/app.js directly (no separate CLI binary required).
HEADLESS_DRIVER_JS = r"""#!/usr/bin/env node
'use strict';

const fs = require('fs');
const net = require('net');
const path = require('path');

function getFreePort(host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on('error', reject);
    srv.listen(0, host, () => {
      const addr = srv.address();
      const port = addr && typeof addr === 'object' ? addr.port : 0;
      srv.close(() => resolve(port));
    });
  });
}

function sanitizeSettingsDb(dbPath, workspacePath) {
  if (!dbPath || !fs.existsSync(dbPath)) return;
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(dbPath);
  try {
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='settings'").get();
    if (!hasTable) return;
    db.exec('BEGIN');
    try {
      const delExact = db.prepare('DELETE FROM settings WHERE key = ?');
      for (const k of [
        'webPort', 'publicUrl', 'ingressMode', 'ingressDomain', 'ingressPath',
        'ingressHttps', 'webAuthUser', 'webAuthPass', 'inviteKey', 'workspacePath',
        'managerUrl', 'managerServiceKey', 'tailscaleHostname', 'hostReadPaths',
        'extraPaths', 'clusterUsername', 'clusterLoginHost', 'clusterHosts',
      ]) {
        delExact.run(k);
      }
      const delPrefix = db.prepare('DELETE FROM settings WHERE key LIKE ?');
      for (const prefix of [
        'plugins.telegram.', 'plugins.discord.', 'plugins.slack.', 'plugins.email.',
        'plugins.tailscale.', 'plugins.cron.', 'plugins.ssh-sidecar.',
        'channels.telegram.', 'channels.discord.', 'channels.slack.', 'voice.',
      ]) {
        delPrefix.run(prefix + '%');
      }
      const upsert = db.prepare(`
        INSERT INTO settings(key, value, type, updated_at, updated_by)
        VALUES (?, ?, ?, ?, 'harbor-sanitize')
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          type = excluded.type,
          updated_at = excluded.updated_at,
          updated_by = excluded.updated_by
      `);
      const now = Date.now();
      for (const [k, v, t] of [
        ['plugins.telegram.enabled', 'false', 'boolean'],
        ['plugins.discord.enabled', 'false', 'boolean'],
        ['plugins.slack.enabled', 'false', 'boolean'],
        ['channels.telegram.enabled', 'false', 'boolean'],
        ['channels.slack.enabled', 'false', 'boolean'],
        ['learningMode', 'disabled', 'enum'],
        ['janitorEnabled', 'false', 'boolean'],
        ['channelDistillerEnabled', 'false', 'boolean'],
        ['graphMaintenanceEnabled', 'false', 'boolean'],
        ['generalKbResearchEnabled', 'false', 'boolean'],
        ['graphBackupEnabled', 'false', 'boolean'],
        ['proactive.enabled', 'false', 'boolean'],
        ['tailscaleEnabled', 'false', 'boolean'],
        ['voice.enabled', 'false', 'boolean'],
        ['pluginsEnabled', 'true', 'boolean'],
      ]) {
        upsert.run(k, v, t, now);
      }
      if (workspacePath) {
        upsert.run('workspacePath', String(workspacePath), 'string', now);
      }
      const pinnedModel = process.env.SPORE_MODEL || process.env.PERSONA_MODEL;
      if (pinnedModel) {
        for (const tier of ['models.casual', 'models.normal', 'models.planner', 'models.subagent', 'models.recall', 'models.learner']) {
          upsert.run(tier, String(pinnedModel), 'string', now);
        }
      }
      db.exec('COMMIT');
    } catch (e) {
      try { db.exec('ROLLBACK'); } catch {}
      throw e;
    }
  } finally {
    db.close();
  }
}

async function main() {
  const personaDir = process.env.PERSONA_APP_DIR || '/opt/persona';
  const promptFile = process.env.PERSONA_PROMPT_FILE;
  const resultFile = process.env.PERSONA_RESULT_FILE || '/tmp/persona-harbor-result.json';
  const turnLimitMs = Math.max(60_000, Number(process.env.PERSONA_TURN_LIMIT_MS) || 30 * 60_000);

  if (!promptFile || !fs.existsSync(promptFile)) {
    throw new Error('PERSONA_PROMPT_FILE missing or unreadable: ' + promptFile);
  }
  const instruction = fs.readFileSync(promptFile, 'utf8');

  // Ensure isolated ephemeral data dir for this Harbor trial
  const dataDir = process.env.SPORE_DATA_DIR || '/tmp/persona-harbor-data';
  const workspacePath = process.env.SPORE_WORKSPACE_PATH || process.cwd();
  const emptyUserPlugins = path.join(dataDir, 'empty-user-plugins');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(emptyUserPlugins, { recursive: true });

  // Sanitize any uploaded seed settings.db before booting Persona
  sanitizeSettingsDb(path.join(dataDir, 'settings.db'), workspacePath);

  const healthPort = await getFreePort('127.0.0.1');
  process.env.SPORE_DATA_DIR = dataDir;
  process.env.PERSONA_DATA_DIR = dataDir;
  process.env.GRAPH_DB_PATH = path.join(dataDir, 'graph.db');
  process.env.SESSION_DB_PATH = path.join(dataDir, 'sessions.db');
  process.env.SETTINGS_DB_PATH = path.join(dataDir, 'settings.db');
  process.env.SPORE_WORKSPACE_PATH = workspacePath;
  process.env.PERSONA_WORKSPACE_PATH = workspacePath;
  // All LLM providers in Persona are plugins, so plugins MUST remain enabled
  process.env.SPORE_PLUGINS_ENABLED = 'true';
  process.env.PERSONA_PLUGINS_ENABLED = 'true';
  process.env.SPORE_PLUGINS_USER_DIR = emptyUserPlugins;
  process.env.PERSONA_PLUGINS_USER_DIR = emptyUserPlugins;
  // Disable web server, use ephemeral localhost health port, disable background workers
  process.env.PERSONA_WEB_PORT = '0';
  process.env.SPORE_WEB_PORT = '0';
  process.env.PERSONA_HEALTH_PORT = String(healthPort);
  process.env.SPORE_HEALTH_PORT = String(healthPort);
  process.env.HEALTH_BIND_ADDR = '127.0.0.1';
  for (const [suffix, val] of [
    ['LEARNING_MODE', 'disabled'],
    ['JANITOR_ENABLED', 'false'],
    ['CHANNEL_DISTILLER_ENABLED', 'false'],
    ['GRAPH_MAINTENANCE_ENABLED', 'false'],
    ['GENERAL_KB_RESEARCH_ENABLED', 'false'],
    ['BACKUP_ENABLED', 'false'],
    ['PROACTIVE_ENABLED', 'false'],
    ['TAILSCALE_ENABLED', 'false'],
    ['VOICE_ENABLED', 'false'],
    ['MAINTAINER_IDLE_ONLY', 'true'],
    ['HEARTBEAT_MINUTES', '1440'],
  ]) {
    process.env['PERSONA_' + suffix] = val;
    process.env['SPORE_' + suffix] = val;
  }
  for (const key of [
    'TELEGRAM_BOT_TOKEN', 'DISCORD_TOKEN', 'SLACK_BOT_TOKEN', 'SLACK_APP_TOKEN',
    'MANAGER_URL', 'MANAGER_SERVICE_KEY', 'SIDECAR_SOCKET',
  ]) {
    delete process.env[key];
  }

  const { boot } = require(path.join(personaDir, 'app.js'));
  const app = await boot();
  const { agent } = app;

  const started = Date.now();
  const sessionKey = `harbor:${Date.now().toString(36)}`;
  let result = null;
  let error = null;

  try {
    result = await Promise.race([
      agent.processMessage({
        content: instruction,
        sessionKey,
        channelId: sessionKey,
        channelName: 'harbor',
        userId: 'harbor-eval',
        userName: 'Harbor',
        userRole: 'creator',
        trigger: 'dm',
        platform: 'web',
        isDm: true,
      }),
      new Promise((_, reject) => setTimeout(() => reject(new Error('turn time limit exceeded')), turnLimitMs)),
    ]);
  } catch (e) {
    error = e.message || String(e);
    try { agent.abort?.(sessionKey); } catch {}
  }

  const usage = result?.usage || {};
  const payload = {
    harness: process.env.SPORE_HARNESS || process.env.PERSONA_HARNESS || 'default',
    model: process.env.SPORE_MODEL || process.env.PERSONA_MODEL || null,
    cwd: process.cwd(),
    elapsedMs: Date.now() - started,
    iterations: result?.iterations || 0,
    input_tokens: Number(usage.input_tokens || 0),
    cache_read_input_tokens: Number(usage.cache_read_input_tokens || 0),
    output_tokens: Number(usage.output_tokens || 0),
    toolUsage: result?.toolUsage || {},
    text: String(result?.text || ''),
    error,
  };

  fs.mkdirSync(path.dirname(resultFile), { recursive: true });
  fs.writeFileSync(resultFile, JSON.stringify(payload, null, 2));

  try { await app.shutdown?.(); } catch {}
  try { app.tools?._killAllTracked?.(); } catch {}
  try { app.tools?._jobQueue?.stop?.(); } catch {}
  try { await app.tools?._pluginManager?.shutdownAll?.(); } catch {}
  try { await app.graph?._gatewayManager?.disconnectAll?.(); } catch {}
  try { app.learner?.close?.(); } catch {}
  try { app.graph?.close?.(); } catch {}
  try { app.sessions?.close?.(); } catch {}
  try { app.healthServer?.close?.(); } catch {}

  if (error) {
    console.error('[persona-harbor] error:', error);
    process.exit(1);
  }
  console.log('[persona-harbor] completed in', payload.elapsedMs, 'ms');
  process.exit(0);
}

main().catch((err) => {
  console.error('[persona-harbor] fatal:', err);
  process.exit(1);
});
"""


class PersonaHarborAgent(BaseAgent):
    """Harbor custom agent that runs Persona with configurable SPORE_HARNESS.

    Example CLI usage:
        harbor run -d terminal-bench@2.0 \\
          --agent-import-path persona_agent:PersonaHarborAgent \\
          -m anthropic/claude-sonnet-4-6 \\
          --ak harness=triforce \\
          --ak persona_source=/path/to/persona/src
    """

    ADAPTER_VERSION = "0.2.0"

    def __init__(
        self,
        logs_dir: Path,
        model_name: str | None = None,
        logger: logging.Logger | None = None,
        *args: Any,
        harness: str | None = None,
        persona_source: str | None = None,
        persona_app_dir: str = "/opt/persona",
        persona_cmd: str | None = None,
        seed_settings_db: str | None = None,
        turn_limit_sec: int = 1800,
        node_major: int = 22,
        extra_env: dict[str, str] | None = None,
        **kwargs: Any,
    ) -> None:
        super().__init__(
            logs_dir=logs_dir,
            model_name=model_name,
            logger=logger,
            *args,
            extra_env=extra_env,
            **kwargs,
        )
        resolved_harness = (
            harness
            or (extra_env or {}).get("SPORE_HARNESS")
            or (extra_env or {}).get("PERSONA_HARNESS")
            or os.environ.get("SPORE_HARNESS")
            or os.environ.get("PERSONA_HARNESS")
            or "default"
        ).strip().lower()
        if resolved_harness not in VALID_HARNESS_PROFILES:
            raise ValueError(
                f"Invalid SPORE_HARNESS profile '{resolved_harness}'. "
                f"Expected one of: {', '.join(VALID_HARNESS_PROFILES)}"
            )
        self.harness = resolved_harness
        self.persona_source = persona_source or os.environ.get("PERSONA_SOURCE_DIR")
        self.persona_app_dir = persona_app_dir
        self.persona_cmd = persona_cmd or os.environ.get("PERSONA_HARBOR_CMD")
        self.seed_settings_db = seed_settings_db or os.environ.get("PERSONA_SEED_SETTINGS_DB")
        self.turn_limit_sec = max(60, int(turn_limit_sec))
        self.node_major = int(node_major)
        self._driver_remote_path = "/tmp/persona-harbor-driver.js"
        self._result_remote_path = "/tmp/persona-harbor-result.json"
        self._prompt_remote_path = "/tmp/persona-harbor-prompt.txt"
        self._data_remote_dir = "/tmp/persona-harbor-data"

    @staticmethod
    def name() -> str:
        return "persona"

    def version(self) -> str | None:
        return f"{self.ADAPTER_VERSION}-{self.harness}"

    def build_env(self) -> dict[str, str]:
        """Construct the environment variables injected into the Harbor container."""
        env: dict[str, str] = {
            "SPORE_HARNESS": self.harness,
            "PERSONA_HARNESS": self.harness,
            "SPORE_DATA_DIR": self._data_remote_dir,
            "PERSONA_DATA_DIR": self._data_remote_dir,
            # All LLM providers in Persona are plugins (anthropic-provider,
            # openai-provider, openrouter-provider, gemini-provider, etc.),
            # so SPORE_PLUGINS_ENABLED MUST stay true. Safety is enforced by
            # disabling webPort, background workers, and sanitizing settings.db.
            "SPORE_PLUGINS_ENABLED": "true",
            "PERSONA_PLUGINS_ENABLED": "true",
            "PERSONA_WEB_PORT": "0",
            "SPORE_WEB_PORT": "0",
            "HEALTH_BIND_ADDR": "127.0.0.1",
            "SPORE_LEARNING_MODE": "disabled",
            "PERSONA_LEARNING_MODE": "disabled",
            "SPORE_JANITOR_ENABLED": "false",
            "PERSONA_JANITOR_ENABLED": "false",
            "SPORE_CHANNEL_DISTILLER_ENABLED": "false",
            "PERSONA_CHANNEL_DISTILLER_ENABLED": "false",
            "SPORE_GRAPH_MAINTENANCE_ENABLED": "false",
            "PERSONA_GRAPH_MAINTENANCE_ENABLED": "false",
            "SPORE_GENERAL_KB_RESEARCH_ENABLED": "false",
            "PERSONA_GENERAL_KB_RESEARCH_ENABLED": "false",
            "SPORE_BACKUP_ENABLED": "false",
            "PERSONA_BACKUP_ENABLED": "false",
            "SPORE_PROACTIVE_ENABLED": "false",
            "PERSONA_PROACTIVE_ENABLED": "false",
            "SPORE_TAILSCALE_ENABLED": "false",
            "PERSONA_TAILSCALE_ENABLED": "false",
            "SPORE_VOICE_ENABLED": "false",
            "PERSONA_VOICE_ENABLED": "false",
            "PERSONA_APP_DIR": self.persona_app_dir,
            "PERSONA_PROMPT_FILE": self._prompt_remote_path,
            "PERSONA_RESULT_FILE": self._result_remote_path,
            "PERSONA_TURN_LIMIT_MS": str(self.turn_limit_sec * 1000),
        }
        if self.model_name:
            env["SPORE_MODEL"] = self.model_name
            env["PERSONA_MODEL"] = self.model_name

        # Forward provider API keys from host environment
        for key in PROVIDER_ENV_KEYS:
            val = (self._extra_env or {}).get(key) or os.environ.get(key)
            if val:
                env[key] = val

        # Merge any additional caller-supplied extra_env (explicit overrides win,
        # except SPORE_HARNESS/PERSONA_HARNESS which stay pinned to self.harness)
        for key, val in (self._extra_env or {}).items():
            if key not in ("SPORE_HARNESS", "PERSONA_HARNESS"):
                env[key] = val
        return env

    async def _ensure_node(self, environment: BaseEnvironment) -> None:
        """Ensure Node.js >= 22 (with built-in node:sqlite) is installed."""
        verify_cmd = (
            "node -e '"
            "const maj = Number(process.versions.node.split(\".\")[0]); "
            "require(\"node:sqlite\"); "
            "process.exit(maj >= 22 ? 0 : 1)"
            "'"
        )
        check = await environment.exec(verify_cmd)
        if getattr(check, "return_code", 1) == 0:
            return

        install_cmd = (
            "set -e; "
            "if command -v apt-get >/dev/null 2>&1; then "
            "  export DEBIAN_FRONTEND=noninteractive; "
            "  apt-get update -qq && apt-get install -y -qq curl ca-certificates gnupg xz-utils; "
            f"  if curl -fsSL https://deb.nodesource.com/setup_{self.node_major}.x | bash - && apt-get install -y -qq nodejs; then "
            "    true; "
            "  fi; "
            "elif command -v apk >/dev/null 2>&1; then "
            "  apk add --no-cache nodejs npm curl xz; "
            "fi; "
            # Verify node:sqlite actually loads; if distro/nodesource gave an older
            # binary (or failed silently), install official Node 22 tarball into /usr/local.
            "if ! node -e 'require(\"node:sqlite\")' >/dev/null 2>&1; then "
            "  ARCH=$(uname -m); "
            "  case \"$ARCH\" in x86_64) NARCH=x64;; aarch64|arm64) NARCH=arm64;; *) echo \"Unsupported arch $ARCH\" >&2; exit 1;; esac; "
            f"  VER=$(curl -fsSL https://nodejs.org/dist/latest-v{self.node_major}.x/SHASUMS256.txt | grep -m1 \"linux-${{NARCH}}.tar.xz\" | sed -E \"s/.*node-(v[0-9.]+)-linux.*/\\1/\"); "
            "  test -n \"$VER\"; "
            "  curl -fsSL \"https://nodejs.org/dist/${VER}/node-${VER}-linux-${NARCH}.tar.xz\" | tar -xJ -C /usr/local --strip-components=1; "
            "  hash -r; "
            "fi; "
            "node -v && node -e 'require(\"node:sqlite\"); console.log(\"node:sqlite ok\")'"
        )
        res = await environment.exec(install_cmd, timeout_sec=300)
        if getattr(res, "return_code", 1) != 0:
            raise RuntimeError(
                f"Failed to install Node.js {self.node_major}+ with node:sqlite in container: "
                f"{getattr(res, 'stderr', '') or getattr(res, 'stdout', '')}"
            )

    @staticmethod
    def sanitize_settings_db(db_path: Path) -> None:
        """Sanitize a copied settings.db before uploading it to a Harbor container.

        Strips live channel tokens (Telegram/Discord/Slack/email), clears
        webPort/publicUrl/workspacePath, and disables background workers while
        preserving LLM provider keys and model tiers.
        """
        if str(db_path.resolve()) == "/data/settings.db":
            raise ValueError("Refusing to sanitize live /data/settings.db in-place")
        conn = sqlite3.connect(str(db_path))
        try:
            cur = conn.cursor()
            row = cur.execute(
                "SELECT name FROM sqlite_master WHERE type='table' AND name='settings'"
            ).fetchone()
            if not row:
                return
            delete_exact = (
                "webPort", "publicUrl", "ingressMode", "ingressDomain", "ingressPath",
                "ingressHttps", "webAuthUser", "webAuthPass", "inviteKey", "workspacePath",
                "managerUrl", "managerServiceKey", "tailscaleHostname", "hostReadPaths",
                "extraPaths", "clusterUsername", "clusterLoginHost", "clusterHosts",
            )
            cur.executemany("DELETE FROM settings WHERE key = ?", [(k,) for k in delete_exact])
            delete_prefixes = (
                "plugins.telegram.", "plugins.discord.", "plugins.slack.", "plugins.email.",
                "plugins.tailscale.", "plugins.cron.", "plugins.ssh-sidecar.",
                "channels.telegram.", "channels.discord.", "channels.slack.", "voice.",
            )
            cur.executemany("DELETE FROM settings WHERE key LIKE ?", [(p + "%",) for p in delete_prefixes])
            overrides = (
                ("plugins.telegram.enabled", "false", "boolean"),
                ("plugins.discord.enabled", "false", "boolean"),
                ("plugins.slack.enabled", "false", "boolean"),
                ("channels.telegram.enabled", "false", "boolean"),
                ("channels.slack.enabled", "false", "boolean"),
                ("learningMode", "disabled", "enum"),
                ("janitorEnabled", "false", "boolean"),
                ("channelDistillerEnabled", "false", "boolean"),
                ("graphMaintenanceEnabled", "false", "boolean"),
                ("generalKbResearchEnabled", "false", "boolean"),
                ("graphBackupEnabled", "false", "boolean"),
                ("proactive.enabled", "false", "boolean"),
                ("tailscaleEnabled", "false", "boolean"),
                ("voice.enabled", "false", "boolean"),
                ("pluginsEnabled", "true", "boolean"),
            )
            cur.executemany(
                """
                INSERT INTO settings(key, value, type, updated_at, updated_by)
                VALUES (?, ?, ?, strftime('%s','now') * 1000, 'harbor-sanitize')
                ON CONFLICT(key) DO UPDATE SET
                  value = excluded.value,
                  type = excluded.type,
                  updated_at = excluded.updated_at,
                  updated_by = excluded.updated_by
                """,
                overrides,
            )
            conn.commit()
        finally:
            conn.close()

    async def setup(self, environment: BaseEnvironment) -> None:
        """Prepare the container: ensure Node 22+, upload Persona runtime & driver."""
        await environment.exec(f"mkdir -p {shlex.quote(self._data_remote_dir)}")

        if self.seed_settings_db:
            seed_path = Path(self.seed_settings_db)
            if not seed_path.is_file():
                raise FileNotFoundError(f"seed_settings_db not found: {seed_path}")
            # Copy to a temp file and sanitize before uploading so live
            # channel tokens / webPort / background workers never enter the container.
            with tempfile.NamedTemporaryFile(suffix=".db", delete=False) as tmp:
                tmp_seed = Path(tmp.name)
            try:
                shutil.copy2(seed_path, tmp_seed)
                try:
                    self.sanitize_settings_db(tmp_seed)
                except sqlite3.DatabaseError:
                    # Non-SQLite stub file in unit tests; upload as-is.
                    pass
                await environment.upload_file(
                    tmp_seed,
                    f"{self._data_remote_dir}/settings.db",
                )
            finally:
                tmp_seed.unlink(missing_ok=True)

        if self.persona_cmd:
            # Caller provided a pre-installed CLI command inside the container
            return

        await self._ensure_node(environment)

        if self.persona_source:
            src_path = Path(self.persona_source)
            if not src_path.is_dir():
                raise FileNotFoundError(f"persona_source directory not found: {src_path}")
            await environment.exec(f"mkdir -p {shlex.quote(self.persona_app_dir)}")
            await environment.upload_dir(src_path, self.persona_app_dir)

        # Upload headless driver script
        with tempfile.NamedTemporaryFile("w", suffix=".js", delete=False, encoding="utf-8") as tmp:
            tmp.write(HEADLESS_DRIVER_JS)
            tmp_driver = Path(tmp.name)
        try:
            await environment.upload_file(tmp_driver, self._driver_remote_path)
        finally:
            tmp_driver.unlink(missing_ok=True)

        await environment.exec(f"chmod +x {shlex.quote(self._driver_remote_path)}")

    def build_run_command(self) -> str:
        """Return the shell command executed inside the container for a trial."""
        if self.persona_cmd:
            return (
                f"{self.persona_cmd} "
                f"--prompt-file {shlex.quote(self._prompt_remote_path)} "
                f"--result-file {shlex.quote(self._result_remote_path)}"
            )
        return f"node --no-warnings {shlex.quote(self._driver_remote_path)}"

    async def run(
        self,
        instruction: str,
        environment: BaseEnvironment,
        context: AgentContext,
    ) -> None:
        """Execute Persona on the Harbor task instruction and populate AgentContext."""
        self.logs_dir.mkdir(parents=True, exist_ok=True)

        # Write instruction to temp file and upload (avoids shell quoting/length limits)
        with tempfile.NamedTemporaryFile("w", suffix=".txt", delete=False, encoding="utf-8") as tmp:
            tmp.write(instruction)
            tmp_prompt = Path(tmp.name)
        try:
            await environment.upload_file(tmp_prompt, self._prompt_remote_path)
        finally:
            tmp_prompt.unlink(missing_ok=True)

        env = self.build_env()
        cmd = self.build_run_command()
        exec_res = await environment.exec(
            cmd,
            env=env,
            timeout_sec=self.turn_limit_sec + 60,
        )

        # Save raw stdout/stderr into logs_dir for post-mortem inspection
        (self.logs_dir / "persona_stdout.log").write_text(
            str(getattr(exec_res, "stdout", "") or ""),
            encoding="utf-8",
        )
        (self.logs_dir / "persona_stderr.log").write_text(
            str(getattr(exec_res, "stderr", "") or ""),
            encoding="utf-8",
        )

        # Download structured result JSON and populate AgentContext
        local_result = self.logs_dir / "persona_result.json"
        try:
            await environment.download_file(self._result_remote_path, local_result)
        except Exception as exc:  # noqa: BLE001
            self.logger.warning("Could not download %s: %s", self._result_remote_path, exc)

        self._populate_context_from_result(local_result, context, exec_res)

    def _populate_context_from_result(
        self,
        result_path: Path,
        context: AgentContext,
        exec_res: Any = None,
    ) -> None:
        """Parse Persona telemetry JSON into Harbor's AgentContext fields."""
        payload: dict[str, Any] = {}
        if result_path.is_file():
            try:
                payload = json.loads(result_path.read_text(encoding="utf-8"))
            except json.JSONDecodeError as exc:
                self.logger.warning("Malformed persona_result.json: %s", exc)

        if payload:
            context.n_input_tokens = int(payload.get("input_tokens") or 0)
            context.n_cache_tokens = int(payload.get("cache_read_input_tokens") or 0)
            context.n_output_tokens = int(payload.get("output_tokens") or 0)

        context.metadata = {
            "harness": payload.get("harness", self.harness),
            "model": payload.get("model", self.model_name),
            "elapsed_ms": payload.get("elapsedMs"),
            "iterations": payload.get("iterations"),
            "tool_usage": payload.get("toolUsage") or {},
            "return_code": getattr(exec_res, "return_code", None),
            "error": payload.get("error"),
        }
