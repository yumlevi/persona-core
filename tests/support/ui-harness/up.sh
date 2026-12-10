#!/bin/bash
# (Re)create the throwaway UI test instance with repo code mounted.
R="${PERSONA_REPO_DIR:-$(cd "$(dirname "$0")/../../.." && pwd)}"
docker rm -f spore-ui-mock spore-ui-test >/dev/null 2>&1
docker run -d --name spore-ui-test -p 18811:18801 \
  -e AGENT_ID=spore -e SPORE_WEB_PORT=18801 -e SPORE_HEALTH_PORT=18790 -e GRAPH_DB_PATH=/data/graph.db -e SESSION_DB_PATH=/data/sessions.db \
  -e SPORE_DATA_DIR=/data -e SPORE_WORKSPACE_PATH=/workspace -e SPORE_PLUGINS_ENABLED=true \
  -e LOCAL_MODEL_BASE_URL=http://127.0.0.1:9911/v1 -e LOCAL_MODEL_API_KEY=x -e SPORE_MODEL=local/mock-model \
  --tmpfs /data:exec --tmpfs /workspace \
  -v $R/src/static:/app/static:ro -v $R/src/gateways:/app/gateways:ro -v $R/src/agent:/app/agent:ro -v $R/src/runtime:/app/runtime:ro \
  --memory 3g --cpus 2 spore:latest >/dev/null 2>&1
for i in $(seq 1 40); do curl -s -o /dev/null http://127.0.0.1:18811/ && break; sleep 2; done
sleep 3
curl -s -X POST -H 'Content-Type: application/json' -d '{"username":"tester","password":"uitest-pass-1"}' http://127.0.0.1:18811/api/webapp/users; echo
docker exec spore-ui-test sh -c 'echo "{\"onboardingCompleted\":true,\"onboardingCompletedAt\":1,\"tester\":{\"wizardCompleted\":true,\"tourSeen\":true}}" > /data/preferences.json'
docker rm -f spore-ui-mock >/dev/null 2>&1
docker run -d --name spore-ui-mock --network container:spore-ui-test -v $(dirname "$(readlink -f "$0")")/mock.js:/mock.js:ro --entrypoint node spore:latest /mock.js >/dev/null
