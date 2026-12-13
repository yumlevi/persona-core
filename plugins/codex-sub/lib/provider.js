'use strict';

// Host contract: pass {authorizeInteractive} as the SECOND argument of
// messages.stream/create ONLY on a foreground web chat. The synchronous
// callback must re-check the authenticated live session and explicit model
// selection on every call, returning null or
// {userId:<configured chatgptSubUser>, platform:'web', interactive:true, sessionKey, authProfile, model}.
// It must not be built from a request body, _usageMeta, or a session key alone.
// Bypass cross-provider fallback and automatic modality adaptation upstream.
// Public model ID: chatgpt-sub/default (or chatgpt-sub/<exact Codex model slug>).

const { EventEmitter } = require('node:events');
const client = require('./client');
const { resolveSubUser } = require('./account');
const PREFIX = 'chatgpt-sub';
const WEBCHAT_ID_RE = /^[a-z0-9][a-z0-9-]{5,39}$/;
const capabilities = { tools: true, vision: true, audio: false, video: false };
// Host categorical effort levels → the wire values translate() accepts.
// `max` (what `/effort xhigh` normalizes to) has no Codex equivalent and maps
// to the strongest supported level.
const WIRE_EFFORTS = Object.freeze({
  off: 'none', none: 'none', minimal: 'minimal', low: 'low',
  medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'high',
});
const object = x => !!x && typeof x === 'object' && !Array.isArray(x);
function requireValue(ok, code = 'unsupported') {
  if (!ok) throw new client.ClientError(code);
}

// No ambient/auth context on cached clients. A live server function cannot be
// supplied through JSON. Fail closed on profile changes, expiry or DB errors.
function authorization(api, profile, model, read) {
  let key;
  return () => {
    try {
      const targetUser = resolveSubUser(api?.getHostConfig?.());
      if (!targetUser || typeof read !== 'function') return false;
      const ctx = read();
      if (ctx?.userId !== targetUser || ctx.platform !== 'web' || ctx.interactive !== true ||
          ctx.model !== model || ctx.authProfile !== profile ||
          !['personal', 'work'].includes(profile) || typeof ctx.sessionKey !== 'string') return false;
      key ??= ctx.sessionKey;
      const webchatPrefix = `webchat:${targetUser}:`;
      const validKey = key === `dm:${targetUser}` ||
        (key.startsWith(webchatPrefix) && WEBCHAT_ID_RE.test(key.slice(webchatPrefix.length)));
      if (ctx.sessionKey !== key || !validKey) return false;
      return api.getSessions().db.prepare('SELECT auth_profile FROM sessions WHERE key = ?').get(key)?.auth_profile === profile;
    } catch { return false; }
  };
}

function blocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  requireValue(Array.isArray(content) && content.length);
  return content;
}
function text(block) {
  requireValue(block?.type === 'text' && typeof block.text === 'string');
  return block.text;
}
function toolName(name) {
  requireValue(typeof name === 'string' && /^[a-zA-Z0-9_-]{1,56}$/.test(name));
  return `persona_${name}`;
}
function toolsFor(tools = []) {
  requireValue(Array.isArray(tools));
  const names = new Set();
  return tools.map(t => {
    const name = toolName(t?.name);
    requireValue(!names.has(name) && !t.type && object(t.input_schema) && t.input_schema.type === 'object' &&
      typeof t.description === 'string');
    names.add(name);
    return { type: 'function', name, description: t.description, inputSchema: t.input_schema, deferLoading: false };
  });
}

function translate(req) {
  const known = ['model', 'system', 'messages', 'tools', 'tool_choice', 'max_tokens', 'reasoning_effort'];
  requireValue(Object.keys(req).every(k => known.includes(k)) &&
    (req.tool_choice == null || req.tool_choice === 'auto' ||
      (req.tool_choice.type === 'auto' && Object.keys(req.tool_choice).length === 1)));
  requireValue(typeof req.model === 'string' && /^chatgpt-sub\/[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(req.model));
  requireValue(Array.isArray(req.messages) && req.messages.at(-1)?.role === 'user');
  const effort = req.reasoning_effort;
  requireValue(effort == null || ['none', 'minimal', 'low', 'medium', 'high', 'xhigh'].includes(effort));
  const history = [], input = [], pending = new Set(), seen = new Set();
  const tools = toolsFor(req.tools);
  const instructions = req.system == null ? [] : blocks(req.system).map(text);
  if (req.max_tokens != null) {
    // app-server has no hard per-turn output cap. Persona always sends this
    // hint. Pass the target explicitly instead of claiming an enforced limit.
    requireValue(Number.isSafeInteger(req.max_tokens) && req.max_tokens > 0);
    instructions.push(`Keep the response within ${req.max_tokens} tokens.`);
  }
  if (instructions.length) history.push({ type: 'message', role: 'developer',
    content: instructions.map(value => ({ type: 'input_text', text: value })) });
  let images = false;
  function media(block) {
    if (block?.type === 'image') {
      const s = block.source;
      requireValue(s?.type === 'base64' && ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(s.media_type) &&
        typeof s.data === 'string' && s.data.length <= 7 * 1024 * 1024 && s.data.length % 4 === 0 &&
        /^[A-Za-z0-9+/]+={0,2}$/.test(s.data));
      images = true;
      return { type: 'input_image', image_url: `data:${s.media_type};base64,${s.data}` };
    }
    return { type: 'input_text', text: text(block) };
  }
  for (const [i, msg] of req.messages.entries()) {
    const role = msg?.role;
    const last = i === req.messages.length - 1;
    requireValue(role === 'user' || role === 'assistant');
    let content = [];
    function flush() {
      if (content.length) history.push({ type: 'message', role, content });
      content = [];
    }
    for (const block of blocks(msg.content)) {
      if (role === 'assistant' && block?.type === 'tool_use') {
        flush();
        requireValue(typeof block.id === 'string' && block.id.length > 0 && block.id.length <= 256 &&
          !seen.has(block.id) && object(block.input));
        pending.add(block.id);
        seen.add(block.id);
        history.push({ type: 'function_call', call_id: block.id, name: toolName(block.name), arguments: JSON.stringify(block.input) });
      } else if (role === 'user' && block?.type === 'tool_result') {
        flush();
        requireValue(!input.length && pending.delete(block.tool_use_id));
        const output = blocks(block.content).map(media);
        if (block.is_error) output.unshift({ type: 'input_text', text: 'Tool error:' });
        history.push({ type: 'function_call_output', call_id: block.tool_use_id, output });
      } else if (role === 'assistant') {
        content.push({ type: 'output_text', text: text(block) });
      } else {
        const part = media(block);
        if (!last) content.push(part);
        else input.push(part.type === 'input_image' ? { type: 'image', url: part.image_url } :
          { type: 'text', text: part.text, text_elements: [] });
      }
    }
    flush();
  }
  requireValue(pending.size === 0);
  // turn/start needs a real UserInput, not a Responses function_call_output.
  if (!input.length) input.push({ type: 'text', text: 'Continue from the preceding tool result.', text_elements: [] });
  requireValue(input.some(item => item.type === 'image' || item.text.trim()));
  return { model: req.model.slice(PREFIX.length + 1), effort, tools, history, input, images };
}

function response(model, result) {
  const content = [];
  if (result.text) content.push({ type: 'text', text: result.text });
  if (result.call) content.push({ type: 'tool_use', ...result.call });
  const u = result.usage;
  const count = n => Number.isSafeInteger(n) && n >= 0 ? n : 0;
  const cached = count(u?.cachedInputTokens);
  return { role: 'assistant', type: 'message', model, content,
    stop_reason: result.call ? 'tool_use' : 'end_turn',
    usage: { input_tokens: Math.max(0, count(u?.inputTokens) - cached), cache_read_input_tokens: cached,
      output_tokens: count(u?.outputTokens) } };
}

function messagesFor(api, profile, shutdown) {
  async function create(req, opts, stream) {
    const model = req?.model;
    const authorize = authorization(api, profile, model, opts?.authorizeInteractive);
    requireValue(authorize(), 'forbidden');
    const signal = opts?.signal ? AbortSignal.any([shutdown, opts.signal]) : shutdown;
    let chat;
    try { chat = translate(req); } catch { throw new client.ClientError('unsupported'); }
    const event = e => stream?.emit('event', e);
    let started = false;
    function onText(delta) {
      if (!started) event({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      started = true;
      event({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } });
      stream.emit('text', delta);
    }
    const result = await client.runChat({ chat, signal, authorize, onText: stream ? onText : undefined, config: api?.getHostConfig?.() });
    requireValue(!signal.aborted, 'aborted');
    requireValue(authorize(), 'forbidden');
    const message = response(model, result);
    if (started) event({ type: 'content_block_stop', index: 0 });
    if (result.call) {
      const index = message.content.length - 1;
      event({ type: 'content_block_start', index, content_block: { ...message.content[index], input: {} } });
      event({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(result.call.input) } });
      event({ type: 'content_block_stop', index });
    }
    return message;
  }
  return {
    create: (req, opts) => create(req, opts),
    stream(req, opts) {
      const stream = new EventEmitter();
      const controller = new AbortController();
      stream.abort = () => controller.abort();
      const signal = opts?.signal ? AbortSignal.any([controller.signal, opts.signal]) : controller.signal;
      const result = Promise.resolve().then(() => create(req, { ...opts, signal }, stream)).finally(() => stream.emit('end'));
      result.catch(() => {}); // finalMessage may be awaited after cancellation
      stream.finalMessage = () => result;
      return stream;
    },
  };
}

function registerProvider(api) {
  const shutdown = new AbortController();
  // PluginAPI supports a single onShutdown handler; let the plugin entry
  // point combine this cleanup with the account controller's shutdown.
  api.registerProvider(PREFIX, config => {
    const profile = config?._profileScoped ? config._profile : 'personal';
    return { messages: messagesFor(api, profile, shutdown.signal) };
  }, {
    prefixes: [PREFIX], label: 'ChatGPT (private interactive subscription)',
    modelsPlaceholder: `${PREFIX}/default`, capabilities,
    // Global probes/listing lack identity. Authenticated account UI owns discovery.
    isConfigured: () => false,
    listModels: async () => ({ ok: false, models: [], error: 'Use the private ChatGPT account picker.' }),
    // Host effort levels → the wire values translate() accepts. `/effort max`
    // (and `xhigh`, which normalizes to it) has no Codex equivalent: send the
    // strongest supported level instead of an effort every turn would reject.
    // An effort this provider cannot express is dropped rather than sent, so a
    // pinned chat never dies on a host-side knob.
    applyReasoningEffort: (req, _model, effort) => {
      const wire = WIRE_EFFORTS[String(effort ?? '').trim().toLowerCase()];
      if (!wire) {
        const { reasoning_effort: _dropped, ...rest } = req;
        return rest;
      }
      return { ...req, reasoning_effort: wire };
    },
  });
  return () => shutdown.abort();
}
module.exports = { registerProvider };
