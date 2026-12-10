# Persona Design Evals

## BFL Brand Eval

Fetches `https://bfl.ai/brand`, uploads the brand rules plus discovered PNG/SVG brand assets into a Persona Design project, runs several new product and marketing design briefs, and checks that each turn creates a previewable code artifact with board metadata and linked source assets.

Offline deterministic run:

```sh
node tests/evals/spore-design-bfl-brand.eval.js --offline
```

Live run against the Docker deployment:

```sh
node tests/evals/spore-design-bfl-brand.eval.js --live --base http://127.0.0.1:18802
```

By default, live mode logs into the local test deployment using `PERSONA_DESIGN_EVAL_USERNAME` and `PERSONA_DESIGN_EVAL_PASSWORD` (or `SPORE_DESIGN_EVAL_*`). Override with `SPORE_DESIGN_EVAL_USERNAME` and `SPORE_DESIGN_EVAL_PASSWORD`, or pass `SPORE_DESIGN_EVAL_COOKIE` / `SPORE_DESIGN_EVAL_BEARER` to reuse an existing session.

The live mode uses the real `/api/plugins/spore-design` routes and the configured agent runtime.

## UI Recreation Eval

Uploads a saved Persona Core app page, asks Persona Design to recreate the app shell, and scores the artifact for fidelity to the source layout: desktop dock, graph canvas, floating chat, right panel, event log, settings, source theme, and absence of generic dashboard/landing-page substitutions.

```sh
node tests/evals/spore-design-ui-recreation.eval.js --offline
node tests/evals/spore-design-ui-recreation.eval.js --live --base http://127.0.0.1:18802
```

Set `SPORE_DESIGN_UI_FIXTURE=/path/to/saved-page-or-folder` or pass `--fixture` to test a specific uploaded/saved page fixture. If omitted, the eval uses the latest local `Spore_Design_Test_U00b7_Spore_Core.html` fixture when present, otherwise it falls back to an embedded mini fixture.
