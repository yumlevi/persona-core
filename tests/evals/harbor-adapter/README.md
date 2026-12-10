# Persona Harbor Adapter

Harbor custom agent adapter (`persona_agent:PersonaHarborAgent`) for benchmarking
Persona's harness profiles (`default` vs `lean` vs `triforce`) on external
Harbor container suites including **Terminal-Bench 2.0** (`terminal-bench@2.0`)
and **SWE-bench Pro V2** (`swebench-pro-v2` / HARD-51).

## Prerequisites (on the Docker benchmark host)

1. Docker daemon running (`docker info` succeeds).
2. Python 3.11+ with `harbor` installed:
   ```bash
   uv tool install harbor
   # or: pip install harbor
   ```
3. Provider API key exported in the host shell (e.g. `ANTHROPIC_API_KEY`,
   `GEMINI_API_KEY`, or `OPENAI_API_KEY`), OR a read-only Persona `settings.db`
   passed via `--ak seed_settings_db=/path/to/settings.db`.
4. Add this directory to `PYTHONPATH` so Harbor can import `persona_agent`:
   ```bash
   export PYTHONPATH="/path/to/repo/tests/evals/harbor-adapter:${PYTHONPATH:-}"
   ```

## Running A/B Comparisons

### 1. Terminal-Bench 2.0 (`default` vs `lean` vs `triforce`)

```bash
PERSONA_SRC="/path/to/persona/src"
MODEL="anthropic/claude-sonnet-4-6"

for HARNESS in default lean triforce; do
  harbor run \
    -d terminal-bench@2.0 \
    --agent-import-path persona_agent:PersonaHarborAgent \
    -m "$MODEL" \
    --ak "harness=${HARNESS}" \
    --ak "persona_source=${PERSONA_SRC}" \
    --n-concurrent 4 \
    --n-attempts 3 \
    --job-name "tb2-${HARNESS}"
done
```

### 2. SWE-bench Pro V2 (HARD-51 slice)

```bash
PERSONA_SRC="/path/to/persona/src"
MODEL="anthropic/claude-sonnet-4-6"

for HARNESS in default lean triforce; do
  harbor run \
    -d swebench-pro-v2 \
    --agent-import-path persona_agent:PersonaHarborAgent \
    -m "$MODEL" \
    --ak "harness=${HARNESS}" \
    --ak "persona_source=${PERSONA_SRC}" \
    --ak "turn_limit_sec=2400" \
    --n-concurrent 4 \
    --n-attempts 1 \
    --job-name "swebench-pro-v2-${HARNESS}"
done
```

### 3. Using a pre-baked container image or custom CLI binary

If your Docker image already contains Persona at `/opt/persona` (skipping
`upload_dir` per trial), omit `persona_source`:

```bash
harbor run \
  -d terminal-bench@2.0 \
  --agent-import-path persona_agent:PersonaHarborAgent \
  -m "$MODEL" \
  --ak harness=triforce \
  --ak persona_app_dir=/opt/persona
```

If you have a standalone Persona CLI binary inside the image:

```bash
harbor run \
  -d terminal-bench@2.0 \
  --agent-import-path persona_agent:PersonaHarborAgent \
  -m "$MODEL" \
  --ak harness=triforce \
  --ak "persona_cmd=persona headless"
```

## Supported `--ak` Agent Kwargs

| Kwarg | Default | Description |
|---|---|---|
| `harness` | `SPORE_HARNESS` env or `default` | Harness profile (`default`, `lean`, `triforce`) |
| `persona_source` | `PERSONA_SOURCE_DIR` env | Host path to Persona `src/` directory to upload into each trial container |
| `persona_app_dir` | `/opt/persona` | Container path where Persona lives |
| `persona_cmd` | `None` | Optional CLI command override inside the container |
| `seed_settings_db` | `PERSONA_SEED_SETTINGS_DB` env | Optional host `settings.db` uploaded to the trial's isolated data dir |
| `turn_limit_sec` | `1800` | Per-trial wall-time budget in seconds |
| `node_major` | `22` | Node.js major version auto-installed if missing in container |

## Local Smoke Test (no Docker required)

```bash
python3 smoke_test.py
```
