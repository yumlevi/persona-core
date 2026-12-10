# Harness benchmark

Compares harness profiles (`default` against `SPORE_HARNESS=lean`) on the same
image, model and tasks. Each variant runs in its own throwaway container with a
fresh data directory, so nothing touches a live instance.

- `tasks.js`: the tasks. Each has a shell setup, one or more user turns and a
  shell check whose exit code is the verdict.
- `run.js`: boots the app in-process and sends each turn as a web direct
  message from the operator. Mount it over `/app/index.js`.

Results are one JSON line per task and round: pass, model calls, input, cached
and output tokens, and wall time.

## Running

The container needs a `settings.db` with a provider key. Copy one from an
instance and switch off gateways and background jobs in the copy first, so a
second process does not poll the same bot token.

```sh
docker run --rm \
  -e SESSION_DB_PATH=/data/sessions.db -e GRAPH_DB_PATH=/data/graph.db \
  -e SPORE_DATA_DIR=/data -e SPORE_WORKSPACE_PATH=/workspace \
  -e SPORE_PLUGINS_ENABLED=true -e SPORE_LEARNING_MODE=disabled \
  -e BENCH_ROUNDS=3 -e BENCH_LABEL=lean -e SPORE_HARNESS=lean \
  -e BENCH_OUT=/bench-out/lean.jsonl \
  -v <seed dir>:/seed:ro -v "$PWD":/bench:ro -v <out dir>:/bench-out \
  -v "$PWD/run.js":/app/index.js:ro \
  --entrypoint sh <image> -c 'cp /seed/settings.db /data/ && chown -R 2000:2000 /data && exec sh ./entrypoint.sh'
```

`BENCH_ONLY=a,b` limits the tasks; `BENCH_AUDIT=1` sends one trivial turn and
writes the system prompt it carried.
