'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');

const {
  OAICompatClient,
  toOAIRequest,
  fromOAIResponse,
  _toOAIToolChoice,
  _isForcedOAIToolChoice,
} = require('../../plugins/local-oai-provider/lib/oai-compat-client');
const { AgentLoop } = require('../../src/agent/loop');

const browserTool = {
  name: 'browser',
  description: 'Control a browser',
  input_schema: {
    type: 'object',
    properties: {
      action: { type: 'string' },
      url: { type: 'string' },
    },
    required: ['action'],
  },
};

test('oai compat uses auto tool choice by default when tools are present', () => {
  const body = toOAIRequest({
    model: 'openai/gpt-5.5',
    system: 'You are an agent.',
    messages: [{ role: 'user', content: 'hello' }],
    tools: [browserTool],
  }, { useMaxCompletionTokens: true });

  assert.equal(body.tool_choice, 'auto');
  assert.equal(body.tools.length, 1);
  assert.equal(body.tools[0].function.name, 'browser');
});

test('oai compat converts generic forced tool choice to OpenAI function shape', () => {
  assert.deepEqual(
    _toOAIToolChoice({ type: 'tool', name: 'browser' }),
    { type: 'function', function: { name: 'browser' } },
  );
  assert.equal(_isForcedOAIToolChoice({ type: 'function', function: { name: 'browser' } }), true);
  assert.equal(_isForcedOAIToolChoice('auto'), false);

  const body = toOAIRequest({
    model: 'openai/gpt-5.5',
    system: 'You are an agent.',
    messages: [{ role: 'user', content: 'browse ynet.co.il' }],
    tools: [browserTool],
    tool_choice: { type: 'tool', name: 'browser' },
  }, { useMaxCompletionTokens: true });

  assert.deepEqual(body.tool_choice, {
    type: 'function',
    function: { name: 'browser' },
  });
});

test('oai compat replays assistant thinking as reasoning_content for thinking-mode backends', () => {
  const body = toOAIRequest({
    model: 'local/qwen3',
    messages: [
      { role: 'user', content: 'make a plan' },
      {
        role: 'assistant',
        content: [
          { type: 'text', text: 'I will inspect first.' },
          { type: 'tool_use', id: 'call_1', name: 'browser', input: { action: 'navigate' } },
          { type: 'thinking', thinking: 'Need to inspect before answering.' },
        ],
      },
      {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'call_1', content: '{"ok":true}' }],
      },
    ],
    tools: [browserTool],
  });

  const assistant = body.messages.find(msg => msg.role === 'assistant');
  assert.equal(assistant.content, 'I will inspect first.');
  assert.equal(assistant.reasoning_content, 'Need to inspect before answering.');
  assert.equal(assistant.tool_calls[0].id, 'call_1');
  assert.equal(body.messages.find(msg => msg.role === 'tool')?.tool_call_id, 'call_1');
});

test('oai compat can disable reasoning_content replay for strict endpoints', () => {
  const body = toOAIRequest({
    model: 'strict/model',
    messages: [{
      role: 'assistant',
      content: [
        { type: 'text', text: 'Visible answer.' },
        { type: 'thinking', thinking: 'Hidden chain.' },
      ],
    }],
  }, { includeReasoningContent: false });

  assert.equal(body.messages[0].content, 'Visible answer.');
  assert.equal(Object.prototype.hasOwnProperty.call(body.messages[0], 'reasoning_content'), false);
});

test('oai compat backfills reasoning_content for older Qwen tool-call history', () => {
  const body = toOAIRequest({
    model: 'local/qwen3-coder',
    messages: [{
      role: 'assistant',
      content: [
        { type: 'tool_use', id: 'call_1', name: 'browser', input: { action: 'navigate' } },
      ],
    }],
    tools: [browserTool],
  });

  assert.match(body.messages[0].reasoning_content, /unavailable from earlier session storage/);
});

test('agent loop preserves unsigned thinking for OAI-compatible models only', () => {
  const content = [
    { type: 'text', text: 'Using a tool.' },
    { type: 'thinking', thinking: 'Provider reasoning without Anthropic signature.' },
    { type: 'tool_use', id: 'call_1', name: 'browser', input: { action: 'navigate' } },
  ];
  const loop = new AgentLoop({
    customProviders: { local: { url: 'http://localhost:8000/v1' } },
  }, console, null, null, null, null);

  assert.equal(loop._stripUnsignedThinkingBlocks(content, 'local/qwen3').some(b => b.type === 'thinking'), true);
  assert.equal(loop._stripUnsignedThinkingBlocks(content, 'claude-sonnet-4-6').some(b => b.type === 'thinking'), false);
});

test('oai compat forced tool-choice stream uses provider-owned non-stream request', async () => {
  const oldFetch = global.fetch;
  const calls = [];
  global.fetch = async (_url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push(body);
    return {
      ok: true,
      async text() {
        return JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [{
                id: 'call_1',
                type: 'function',
                function: {
                  name: 'browser',
                  arguments: '{"action":"navigate","url":"https://www.reddit.com"}',
                },
              }],
            },
            finish_reason: 'tool_calls',
          }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    };
  };

  try {
    const client = new OAICompatClient({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'test-key',
      useMaxCompletionTokens: true,
    });
    const stream = client.messages.stream({
      model: 'openai/gpt-5.5',
      messages: [{ role: 'user', content: 'browse reddit.com' }],
      tools: [browserTool],
      tool_choice: { type: 'tool', name: 'browser' },
      max_tokens: 256,
    });
    const final = await stream.finalMessage();

    assert.equal(calls.length, 1);
    assert.equal(calls[0].stream, undefined);
    assert.deepEqual(calls[0].tool_choice, { type: 'function', function: { name: 'browser' } });
    assert.equal(final.stop_reason, 'tool_use');
    assert.equal(final.content.find(b => b.type === 'tool_use')?.name, 'browser');
  } finally {
    global.fetch = oldFetch;
  }
});

test('oai compat streaming treats assembled tool calls as tool_use even when finish_reason is stop', async () => {
  const oldFetch = global.fetch;
  global.fetch = async () => {
    const encoder = new TextEncoder();
    const event = (obj) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
    const chunks = [
      event({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              id: 'call_1',
              type: 'function',
              function: { name: 'browser', arguments: '' },
            }],
          },
        }],
      }),
      event({
        choices: [{
          delta: {
            tool_calls: [{
              index: 0,
              function: { arguments: '{"action":"navigate"}' },
            }],
          },
        }],
      }),
      event({
        choices: [{ delta: {}, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 3 },
      }),
      encoder.encode('data: [DONE]\n\n'),
    ];
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          for (const chunk of chunks) controller.enqueue(chunk);
          controller.close();
        },
      }),
    };
  };

  try {
    const client = new OAICompatClient({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'test-key',
      useMaxCompletionTokens: true,
    });
    const stream = client.messages.stream({
      model: 'openai/gpt-5.5',
      messages: [{ role: 'user', content: 'browse reddit.com' }],
      tools: [browserTool],
      max_tokens: 256,
    });
    const final = await stream.finalMessage();

    assert.equal(final.stop_reason, 'tool_use');
    assert.deepEqual(final.usage, { input_tokens: 8, output_tokens: 3 });
    assert.deepEqual(final.content, [{
      type: 'tool_use',
      id: 'call_1',
      name: 'browser',
      input: { action: 'navigate' },
    }]);
  } finally {
    global.fetch = oldFetch;
  }
});

test('oai compat recovers tool calls serialized as named XML text', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: 'Trying.\n<tool_call name="browser">\n{"action":"navigate","url":"https://www.reddit.com"}\n</tool_call>',
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'browser');
  assert.deepEqual(tool.input, { action: 'navigate', url: 'https://www.reddit.com' });
});

test('oai compat recovers self-closing tool calls with arguments attribute', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: '<tool_call name="browser" arguments=\'{"action":"navigate","url":"https://www.ynet.co.il"}\' />',
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'browser');
  assert.deepEqual(tool.input, { action: 'navigate', url: 'https://www.ynet.co.il' });
});

test('oai compat recovers XML tool call accidentally placed in function arguments', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {
            name: 'browser',
            arguments: '<tool_call name="browser" arguments=\'{"action":"navigate","url":"https://www.reddit.com"}\' />',
          },
        }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'browser');
  assert.deepEqual(tool.input, { action: 'navigate', url: 'https://www.reddit.com' });
});

test('oai compat recovers bare Qwen function tags serialized as text', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: 'Checking the project.\n<function=list_dir><parameter=path>C:\Users\devuser\\repo</parameter></function>',
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  assert.equal(result.content.find(b => b.type === 'text')?.text, 'Checking the project.');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'list_dir');
  assert.deepEqual(tool.input, { path: 'C:\Users\devuser\\repo' });
});

test('oai compat recovers DeepSeek DSML tool calls serialized as text', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: `Creating options.
<｜｜DSML｜｜tool_calls>
<｜｜DSML｜｜invoke name="draft_design_slots">
<｜｜DSML｜｜parameter name="projectSlug" string="true">design-project-test</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="canvasTitle" string="true">Radical Layouts</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="layoutMode" string="true">options</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="executionMode" string="true">parallel</｜｜DSML｜｜parameter>
<｜｜DSML｜｜parameter name="slots" string="false">[{"id":"C1","direction":"Desk layout"},{"id":"C2","direction":"Gallery layout"}]</｜｜DSML｜｜parameter>
</｜｜DSML｜｜invoke>
</｜｜DSML｜｜tool_calls>`,
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  assert.equal(result.content.find(b => b.type === 'text')?.text, 'Creating options.');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'draft_design_slots');
  assert.equal(tool.input.projectSlug, 'design-project-test');
  assert.equal(tool.input.canvasTitle, 'Radical Layouts');
  assert.equal(tool.input.layoutMode, 'options');
  assert.equal(tool.input.executionMode, 'parallel');
  assert.deepEqual(tool.input.slots, [
    { id: 'C1', direction: 'Desk layout' },
    { id: 'C2', direction: 'Gallery layout' },
  ]);
});

test('oai compat recovers generic tool_invoke calls serialized as text', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: `Preparing draft_design_slots input...
<tool_calls>
<tool_invoke name="draft_design_slots" parameters='{"projectSlug":"design-project-test","canvasTitle":"Creator kit","layoutMode":"storyboard","slots":[{"id":"S1","direction":"Landing card"},{"id":"S2","direction":"Export state"}]}'></tool_invoke>
</tool_calls>`,
      },
      finish_reason: 'stop',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  assert.equal(result.content.find(b => b.type === 'text')?.text, 'Preparing draft_design_slots input...');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'draft_design_slots');
  assert.equal(tool.input.projectSlug, 'design-project-test');
  assert.equal(tool.input.canvasTitle, 'Creator kit');
  assert.deepEqual(tool.input.slots, [
    { id: 'S1', direction: 'Landing card' },
    { id: 'S2', direction: 'Export state' },
  ]);
});

test('oai compat recovers Qwen function tags placed in function arguments', () => {
  const result = fromOAIResponse({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{
          id: 'call_1',
          type: 'function',
          function: {
            name: 'exec',
            arguments: '<function=exec><parameter=command>npm start</parameter><parameter=workdir>C:\Users\devuser\\repo</parameter><parameter=background>true</parameter></function>',
          },
        }],
      },
      finish_reason: 'tool_calls',
    }],
    usage: { prompt_tokens: 12, completion_tokens: 10 },
  });

  assert.equal(result.stop_reason, 'tool_use');
  const tool = result.content.find(b => b.type === 'tool_use');
  assert.equal(tool.name, 'exec');
  assert.deepEqual(tool.input, {
    command: 'npm start',
    workdir: 'C:\Users\devuser\\repo',
    background: true,
  });
});

test('prompt caching keeps system cache breakpoints and adds an automatic one for Claude models', () => {
  const params = {
    model: 'openrouter/anthropic/claude-opus-5.5',
    system: [
      { type: 'text', text: 'static rules', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'turn context' },
    ],
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi', cache_control: { type: 'ephemeral' } }] }],
    max_tokens: 100,
  };

  const cached = toOAIRequest(params, { promptCaching: true });
  assert.deepEqual(cached.messages[0], {
    role: 'system',
    content: [
      { type: 'text', text: 'static rules', cache_control: { type: 'ephemeral' } },
      { type: 'text', text: 'turn context' },
    ],
  });
  assert.deepEqual(cached.cache_control, { type: 'ephemeral' });
  assert.deepEqual(cached.messages[1], { role: 'user', content: 'hi' });

  // Off by default, and never for models that do not take Anthropic breakpoints.
  const plain = toOAIRequest(params);
  assert.equal(plain.messages[0].content, 'static rules\n\nturn context');
  assert.equal(plain.cache_control, undefined);
  const other = toOAIRequest({ ...params, model: 'openrouter/openai/gpt-5' }, { promptCaching: true });
  assert.equal(typeof other.messages[0].content, 'string');
  assert.equal(other.cache_control, undefined);
});

test('cached-token usage is reported in Anthropic terms without double counting', () => {
  const { usageFromOAI } = require('../../plugins/local-oai-provider/lib/oai-compat-client');
  assert.deepEqual(
    usageFromOAI({ prompt_tokens: 10339, completion_tokens: 60, prompt_tokens_details: { cached_tokens: 10318, cache_write_tokens: 0 } }),
    { input_tokens: 21, output_tokens: 60, cache_read_input_tokens: 10318, cache_creation_input_tokens: 0 },
  );
  assert.deepEqual(
    usageFromOAI({ prompt_tokens: 5000, completion_tokens: 10, prompt_tokens_details: { cached_tokens: 0, cache_write_tokens: 4800 } }),
    { input_tokens: 200, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 4800 },
  );
  assert.deepEqual(usageFromOAI({ prompt_tokens: 12, completion_tokens: 3 }), { input_tokens: 12, output_tokens: 3 });

  const response = fromOAIResponse({
    choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 900 } },
  });
  assert.equal(response.usage.cache_read_input_tokens, 900);
  assert.equal(response.usage.input_tokens, 100);
});

test('oai compat stream stall during reasoning throws retryable error instead of promoting reasoning to text', async () => {
  const oldFetch = global.fetch;
  global.fetch = async () => {
    const encoder = new TextEncoder();
    const event = (obj) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(event({
            choices: [{ delta: { reasoning: '**Thinking about infrastructure**\nStill working...' } }],
          }));
          // Intentionally never enqueue content, finish_reason, or close (simulates mid-thought stall).
        },
      }),
    };
  };

  try {
    const client = new OAICompatClient({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'test-key',
      stallTimeoutMs: 50,
    });
    const stream = client.messages.stream({
      model: 'openrouter/google/gemini-neon-latest',
      messages: [{ role: 'user', content: 'where do they train models?' }],
      max_tokens: 256,
    });
    await assert.rejects(
      () => stream.finalMessage(),
      /OAI stream stalled.*network timeout/i,
    );
  } finally {
    global.fetch = oldFetch;
  }
});

test('oai compat stream premature close during reasoning throws instead of leaking reasoning as final text', async () => {
  const oldFetch = global.fetch;
  global.fetch = async () => {
    const encoder = new TextEncoder();
    const event = (obj) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(event({
            choices: [{ delta: { reasoning: '**Internal thoughts only**' } }],
          }));
          controller.close();
        },
      }),
    };
  };

  try {
    const client = new OAICompatClient({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'test-key',
    });
    const stream = client.messages.stream({
      model: 'openrouter/google/gemini-neon-latest',
      messages: [{ role: 'user', content: 'hello' }],
      max_tokens: 256,
    });
    await assert.rejects(
      () => stream.finalMessage(),
      /Premature close/i,
    );
  } finally {
    global.fetch = oldFetch;
  }
});

test('oai compat forwards reasoning_effort, thinking, and chat_template_kwargs without requiring useMaxCompletionTokens', () => {
  const openrouterBody = toOAIRequest({
    model: 'openrouter/openai/o4-mini',
    messages: [{ role: 'user', content: 'solve this' }],
    reasoning_effort: 'high',
  });
  assert.equal(openrouterBody.reasoning_effort, 'high');
  assert.equal(Object.prototype.hasOwnProperty.call(openrouterBody, 'thinking'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(openrouterBody, 'chat_template_kwargs'), false);

  const qwenBody = toOAIRequest({
    model: 'local/qwen3-32b',
    messages: [{ role: 'user', content: 'think carefully' }],
    chat_template_kwargs: { enable_thinking: true },
  });
  assert.deepEqual(qwenBody.chat_template_kwargs, { enable_thinking: true });
  assert.equal(Object.prototype.hasOwnProperty.call(qwenBody, 'reasoning_effort'), false);

  const glmBody = toOAIRequest({
    model: 'local/glm-4.6',
    messages: [{ role: 'user', content: 'analyze' }],
    thinking: { type: 'enabled' },
  });
  assert.deepEqual(glmBody.thinking, { type: 'enabled' });
  assert.equal(Object.prototype.hasOwnProperty.call(glmBody, 'reasoning_effort'), false);

  const plainBody = toOAIRequest({
    model: 'local/llama-3.3-70b',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(Object.prototype.hasOwnProperty.call(plainBody, 'reasoning_effort'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plainBody, 'thinking'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(plainBody, 'chat_template_kwargs'), false);
});

test('oai compat stream suppresses stray mid-text thinking deltas while keeping final thinking block', async () => {
  const oldFetch = global.fetch;
  global.fetch = async () => {
    const encoder = new TextEncoder();
    const event = (obj) => encoder.encode(`data: ${JSON.stringify(obj)}\n\n`);
    return {
      ok: true,
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(event({ choices: [{ delta: { reasoning: 'Initial thought.' } }] }));
          controller.enqueue(event({ choices: [{ delta: { content: 'Path (`/sn' } }] }));
          controller.enqueue(event({ choices: [{ delta: { reasoning: ' stray mid-word thought' } }] }));
          controller.enqueue(event({ choices: [{ delta: { content: 'ap/bin/gcloud`)' } }] }));
          controller.enqueue(event({ choices: [{ delta: {}, finish_reason: 'stop' }] }));
          controller.close();
        },
      }),
    };
  };

  try {
    const client = new OAICompatClient({
      baseURL: 'https://example.invalid/v1',
      apiKey: 'test-key',
    });
    const stream = client.messages.stream({
      model: 'openrouter/google/gemini-neon-latest',
      messages: [{ role: 'user', content: 'where is gcloud?' }],
      max_tokens: 256,
    });
    const events = [];
    stream.on('event', (ev) => events.push(ev));
    const msg = await stream.finalMessage();

    const thinkingDeltas = events.filter(e => e.type === 'content_block_delta' && e.delta?.type === 'thinking_delta');
    assert.equal(thinkingDeltas.length, 1);
    assert.equal(thinkingDeltas[0].delta.thinking, 'Initial thought.');
    const textJoined = events
      .filter(e => e.type === 'content_block_delta' && e.delta?.type === 'text_delta')
      .map(e => e.delta.text)
      .join('');
    assert.equal(textJoined, 'Path (`/snap/bin/gcloud`)');
    const thinkingBlock = msg.content.find(b => b.type === 'thinking');
    assert.equal(thinkingBlock?.thinking, 'Initial thought. stray mid-word thought');
  } finally {
    global.fetch = oldFetch;
  }
});

test('oai compat preserves sibling text and media blocks alongside tool_result blocks', () => {
  const textOnlyBody = toOAIRequest({
    model: 'openrouter/anthropic/claude-sonnet-4-6',
    messages: [{
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_1', content: '{"ok":true}' },
        { type: 'text', text: 'Wait — also check the staging branch.' },
      ],
    }],
  });
  assert.deepEqual(textOnlyBody.messages, [
    { role: 'tool', tool_call_id: 'call_1', content: '{"ok":true}' },
    { role: 'user', content: 'Wait — also check the staging branch.' },
  ]);

  const mixedBody = toOAIRequest({
    model: 'openrouter/anthropic/claude-sonnet-4-6',
    messages: [{
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_2', content: 'screenshot saved' },
        { type: 'text', text: 'Look at the red button in the corner.' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    }],
  });
  assert.equal(mixedBody.messages.length, 2);
  assert.deepEqual(mixedBody.messages[0], {
    role: 'tool',
    tool_call_id: 'call_2',
    content: 'screenshot saved',
  });
  assert.deepEqual(mixedBody.messages[1], {
    role: 'user',
    content: [
      { type: 'text', text: 'Look at the red button in the corner.' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ],
  });

  const imageOnlyBody = toOAIRequest({
    model: 'openrouter/anthropic/claude-sonnet-4-6',
    messages: [{
      role: 'user',
      content: [
        { type: 'tool_result', tool_use_id: 'call_3', content: 'screenshot saved' },
        { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' } },
      ],
    }],
  });
  assert.deepEqual(imageOnlyBody.messages[1], {
    role: 'user',
    content: [
      { type: 'text', text: '[Image from the tool result above]' },
      { type: 'image_url', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } },
    ],
  });
});


