<p align="center">
  <img src="assets/hero.webp" alt="Persona Core — Persistent AI agent runtime with scoped SQLite knowledge graphs and Lumina WebUI" width="100%">
</p>

<p align="center">
  <img alt="Node.js 22+" src="https://img.shields.io/badge/Node.js-22%2B-0b0d14?style=for-the-badge&logo=node.js&logoColor=34d399">
  <img alt="SQLite Graphs" src="https://img.shields.io/badge/Memory-Scoped%20SQLite%20Graphs-0b0d14?style=for-the-badge&logo=sqlite&logoColor=38bdf8">
  <img alt="Lumina OLED" src="https://img.shields.io/badge/UI-Lumina%20OLED-0b0d14?style=for-the-badge&logoColor=a855f7">
  <img alt="Docker" src="https://img.shields.io/badge/Docker-Ready-0b0d14?style=for-the-badge&logo=docker&logoColor=22d3ee">
</p>

# Persona Core

Persona Core is a persistent AI agent runtime with scoped SQLite knowledge graphs, a Lumina web control panel, multi-channel gateways (Telegram, Slack, Discord), model/profile routing, local and remote tools, and a hot-reloadable plugin system.

## Memory Graph Explorer

<p align="center">
  <img src="assets/graph-explorer.png" alt="Persona Core Scoped Memory Graph Explorer" width="100%">
</p>

## Highlights

- **Web Control Panel (Lumina + OLED)** — Real-time streaming chat, per-chat Personal/Work auth profiles, inline chat widgets, versioned HTML/Markdown/SVG artifacts, interactive memory graph explorer, and settings UI.
- **Scoped Knowledge Graphs** — Separate per-user, per-project, and shared General Knowledge Base graphs backed by SQLite with automatic learning, distillation, rollback journal, and memory auditing.
- **Persona Code & Persona Desktop Bridge** — Authenticated WebSocket gateway supporting local tool execution, remote session discovery, per-message delete/rewind, and Computer Use companion nodes (`plugins/persona-companion`).
- **Extensible Plugins** — Provider plugins (Anthropic, Claude Code subscription, optional ChatGPT subscription via `codex-sub`, OpenAI, Gemini, OpenRouter, Z.ai, local OpenAI-compatible), voice (ElevenLabs, Deepgram, Whisper), browser automation (Zendriver, Playwright), SSH sidecar, cron, compute clusters, and chat channels.
- **Standalone Encrypted Credential Vault** — Encrypted-at-rest API credential storage (`src/vault.js`) with origin-bound server-side secret injection for `web_fetch` and Settings UI management.
- **Self-Edit Supervisor** — Safe checkpointed runtime updates with automatic rollback if a restart fails health checks.

## Quick Start

### Node.js (22+)
```bash
npm --prefix src install
node --test tests/**/*.test.js
npm --prefix src start
```

### Docker
```bash
docker build -t persona:latest -f src/Dockerfile .
docker run -d --name persona \
  -p 18801:18801 \
  -v persona-data:/data \
  -v persona-workspace:/workspace \
  persona:latest
```

Copy `.env.example` to `.env` (or configure providers in the Web UI under Settings → Providers).

## Repository Layout

- `src/app.js` / `src/index.js` — Runtime bootstrap for config, graphs, sessions, tools, agent loop, workers, plugins, and gateways.
- `src/agent/` — Agent loop, sessions, compaction, verification harnesses, and untrusted-content guards.
- `src/gateways/` — Web HTTP/WebSocket gateway, chat session storage, pairing, and channel management.
- `src/graph/` — SQLite knowledge graph engine, scoped retrieval, history/rollback, and General KB distillation.
- `src/providers/` — Multi-provider registry and Personal/Work auth profile routing.
- `plugins/` — Bundled provider, channel, voice, browser, companion, and workflow plugins.
- `src/static/` — Lumina WebUI frontend assets.
- `src/settings/` — Canonical settings registry, validators, and model routing presets.
- `src/tools/` — Built-in tool implementations, delegation, package vetting, and SSH management.
- `src/workers/` — Learner, maintainer, janitor, backup, and distillation background workers.
- `tests/` — Node test suite (`node --test`).

## Companion Clients

- **Terminal CLI**: [`persona-code`](https://github.com/yumlevi/persona-code)
- **Desktop App**: [`persona-desktop`](https://github.com/yumlevi/persona-desktop)
- **Android App**: [`persona-android`](https://github.com/yumlevi/persona-android)
