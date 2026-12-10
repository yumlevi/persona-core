# Contributing to Persona Core

Persona Core is a Node.js 22 runtime packaged as a Docker image. It uses SQLite for settings, sessions, runtime jobs, and knowledge graphs. Most extension points are plugins.

## Development Setup

```bash
npm --prefix src install
npm --prefix src test
```

Build the container image:

```bash
docker build -t persona:latest -f src/Dockerfile .
```

## Repository Layout

- `src/app.js`: bootstraps config, graphs, sessions, tools, agent, workers, plugins, gateways, and health.
- `src/gateways/`: web, channel, pairing, privacy, and gateway manager code.
- `src/agent/`: session manager, agent loop, and verification harnesses.
- `src/tools/`: built-in tool registry, tool implementations, delegation, package vetting, SSH manager, and skills.
- `src/graph/`: graph context, multi-graph registry, scopes, export/import, retrieval, events, and General Knowledge helpers.
- `src/settings/`: canonical settings registry, loader, store, validators, and model routing presets.
- `src/workers/`: learner, maintainer, janitor, backup, channel distiller, and maintenance workers.
- `src/runtime/`: persistent runtime job queue.
- `plugins/`: bundled plugin packages.
- `tests/`: focused Node test suite.

## Tests

Run focused tests while developing:

```bash
node --test tests/settings/registry.test.js
node --test tests/graph/scoped-memory.test.js
node --test tests/runtime/job-queue.test.js
```

## Security Considerations

Persona can execute tools, load plugins, store secrets, proxy webapp requests, and connect to private networks. Security-sensitive changes should include tests covering:

- web auth and WebSocket auth,
- webapp user isolation,
- CLI session and local tool boundaries,
- graph scope reads/writes,
- plugin install/uninstall and reference-node routing,
- SSH key storage and sidecar fallback,
- settings secret redaction.
