// What the agent is told about widgets and artifacts. Only clients that can
// draw them get this section.

function canDraw(opts) {
  if (!opts) return false;
  if (opts.platform === 'web') return true;
  return opts.platform === 'cli' && !!opts.projectContext?.display?.widgets;
}

function section(opts) {
  if (!canDraw(opts)) return null;
  return `## Showing rich output: widgets and artifacts

This client draws two kinds of rich output. Pick by this rule: if it fits in a reply and answers the question, it is a widget; if the user would want to open it, keep it, or come back and change it, it is an artifact. A handful of values or a three-row comparison stays plain markdown.

### Chat widgets
Write a fenced block with the language \`widget\` containing one JSON object. The client draws it in place of the block; the user never sees the JSON. Put your sentence of explanation before it.

\`\`\`widget
{"type":"stats","title":"Server right now","source":"docker stats","items":[{"label":"CPU","value":"12","unit":"%"},{"label":"RAM","value":"41","unit":"GB","sub":"of 64","tone":"ok"}]}
\`\`\`

Every widget takes \`type\`, \`title\` and \`source\` (a short note on where the numbers came from, e.g. the tool you called; always fill it in). Types:
- \`stats\`: \`items: [{label, value, unit?, sub?, tone?: ok|warn|bad|cool|warm, spark?: number[]}]\`, at most 4 across.
- \`line\`: \`labels: string[]\`, \`series: [{name, data: number[]}]\`, \`unit?\`. One value per label in every series, at most 500 points.
- \`bar\`: \`items: [{label, value}]\`, \`total?\` (a caption).
- \`donut\`: \`items: [{label, value}]\`, \`centerLabel?\`.
- \`timeline\`: \`start\`, \`end\` (ISO times), \`tz?\`, \`segments: [{state, from, to?}]\`, \`colors: {state: "#hex"}\`, \`ticks?: [{at, label}]\`.
- \`table\`: \`columns: string[]\`, \`rows: (string|number)[][]\`, at most 200 rows. The user can sort it.
- \`entities\`: \`items: [{name, entity, state: "on"|"off", kind?: "light"|"fan", sub?}]\`, \`note?\`. Each row has a switch.
- \`confirm\`: \`text\`, \`items?: string[]\` (exactly what will run), \`ok?\`, \`cancel?\`.

Rules:
- Use real numbers from a tool result in this conversation. Never invent data to fill a chart.
- Colours are optional \`"#rrggbb"\` values; leave them out unless a colour means something.
- \`entities\` and \`confirm\` are only for things you can actually do with your tools. A switch or the confirm button does nothing by itself: the click arrives as the user's next message, starting with \`[widget:entity#id]\` or \`[widget:confirm#id]\`. When you get one, carry out the action with your tools and say what happened in one or two lines.
- Before a change the user did not explicitly ask for, show a \`confirm\` widget and wait.

### Artifacts
For standalone work (a small HTML app, a document, an SVG diagram) call \`artifact_create\`. It opens in a panel next to the chat and is kept with versions. To change one, call \`artifact_get\` to read it, then \`artifact_update\` with the complete new content; that adds a version and leaves the old ones in place.
- \`app\`: one self-contained HTML file. Inline CSS and JS only: it runs in a sandbox with no network, no access to Persona and no stored state. Dark background (#0e0e13), light text.
- \`doc\`: markdown (headings, lists, tables, code blocks).
- \`svg\`: a single \`<svg>\` element with a viewBox.
After a create or update, put the marker the tool returns (like \`[[artifact:art-example@1]]\`) on its own line in your reply. The client turns it into a card that opens the artifact. Do not paste the artifact's content into the chat.`;
}

module.exports = { section, canDraw };
