// OAI-compatible chat-completion client + every helper used to build
// requests, parse responses, and recover from vLLM tool-parser failures.
//
// Was previously defined in `src/providers/index.js` and re-exported
// from this file as a transitional shim. Phase E of the provider
// extraction moves the source here so vendor-specific request/response
// transformation lives next to the plugin that owns the wire shape.
// Sibling provider plugins (openai-provider, openrouter-provider) wrap
// this same client; core no longer references it.
//
// Usage:
//   const { OAICompatClient } = require('./lib/oai-compat-client');           // local-oai-provider
//   const { OAICompatClient } = require('../local-oai-provider/lib/oai-compat-client'); // siblings

const { coreRequire } = require('../../core-require');
const { stripPrefix } = coreRequire('providers');

// ───────────────────────────────────────────────────────────────────
// Tool-name aliasing + JSON repair (vLLM tool parsers occasionally
// emit malformed JSON or an alias like 'graph' instead of
// 'graph_update'; these helpers normalize back to the agent's tool
// schema).
// ───────────────────────────────────────────────────────────────────

const _TOOL_NAME_ALIASES = new Map([
  ['graph', 'graph_update'],
  ['analyze', 'analyze_media'],
]);

function normalizeToolName(name) {
  if (!name) return name;
  const trimmed = String(name).trim();
  return _TOOL_NAME_ALIASES.get(trimmed.toLowerCase()) || trimmed;
}

function _trimRepeatedTail(value) {
  if (typeof value !== 'string' || value.length < 2) return value;
  const last = value[value.length - 1];
  const prev = value[value.length - 2];
  if (last !== prev) return value;
  if (!/[A-Za-z0-9_-]/.test(last)) return value;
  return value.slice(0, -1);
}

function _repairGraphToolInput(value, key = '') {
  if (Array.isArray(value)) return value.map(item => _repairGraphToolInput(item, key));
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      value[childKey] = _repairGraphToolInput(childValue, childKey);
    }
    return value;
  }
  if (typeof value === 'string' && ['nodeId', 'type', 'target', 'project'].includes(key)) {
    return _trimRepeatedTail(value);
  }
  return value;
}

function _repairAnalyzeMediaToolInput(value, key = '') {
  if (Array.isArray(value)) return value.map(item => _repairAnalyzeMediaToolInput(item, key));
  if (value && typeof value === 'object') {
    for (const [childKey, childValue] of Object.entries(value)) {
      value[childKey] = _repairAnalyzeMediaToolInput(childValue, childKey);
    }
    return value;
  }
  if (typeof value === 'string' && ['path', 'prompt', 'kind'].includes(key)) {
    const trimmed = _trimRepeatedTail(value.trim());
    return key === 'kind' ? trimmed.toLowerCase() : trimmed;
  }
  return value;
}

function _postProcessToolInput(toolName, input) {
  if (!input || typeof input !== 'object') return input;
  switch (normalizeToolName(toolName)) {
    case 'graph_update':
      return _repairGraphToolInput(input);
    case 'analyze_media':
    case 'analyze_image':
    case 'analyze_video':
    case 'analyze_audio':
      return _repairAnalyzeMediaToolInput(input);
    default:
      return input;
  }
}

function _repairToolJson(raw) {
  let repaired = String(raw || '').trim();
  if (!repaired) return repaired;
  repaired = repaired
    .replace(/^```(?:json)?\s*([\s\S]*?)\s*```$/i, '$1')
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, '\'')
    .replace(/,\s*([}\]])/g, '$1');
  repaired = repaired.replace(/([{,]\s*)([A-Za-z_][A-Za-z0-9_-]*)(\s*:)/g, '$1"$2"$3');
  repaired = repaired.replace(
    /(:\s*)([A-Za-z_./:-][A-Za-z0-9_./:-]*)(\")(\s*[,}\]])/g,
    '$1"$2"$4',
  );
  repaired = repaired.replace(/(:\s*)([A-Za-z_./:-][A-Za-z0-9_./:-]*)(\s*[,}\]])/g, (match, prefix, value, suffix) => {
    if (/^(true|false|null)$/i.test(value)) return match;
    if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return match;
    return `${prefix}"${value}"${suffix}`;
  });
  repaired = repaired.replace(/([\[,]\s*)([A-Za-z_./:-][A-Za-z0-9_./:-]*)(\s*[,]\s*|\s*\])/g, (match, prefix, value, suffix) => {
    if (/^(true|false|null)$/i.test(value)) return match;
    if (/^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/.test(value)) return match;
    return `${prefix}"${value}"${suffix}`;
  });
  return repaired;
}

function _decodeXmlAttr(value) {
  return String(value || '')
    .replace(/&quot;/g, '"')
    .replace(/&#34;/g, '"')
    .replace(/&apos;/g, '\'')
    .replace(/&#39;/g, '\'')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

function _extractXmlStyleToolArguments(rawArgs, toolName) {
  const raw = String(rawArgs || '').trim();
  if (!/^<tool_call\b/i.test(raw)) return null;

  const openTag = raw.match(/^<tool_call\b([^>]*)>/i) || raw.match(/^<tool_call\b([^>]*)\/>/i);
  const attrs = openTag?.[1] || '';
  const readAttr = (key) => {
    const re = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`, 'i');
    const m = re.exec(attrs);
    return m ? _decodeXmlAttr(m[1] || m[2] || m[3] || '') : '';
  };

  const inlineName = normalizeToolName(readAttr('name'));
  const expectedName = normalizeToolName(toolName);
  if (inlineName && expectedName && inlineName !== expectedName) return null;

  const attrArgs = readAttr('arguments') || readAttr('input') || readAttr('args');
  if (attrArgs) return attrArgs.trim();

  const body = raw.match(/^<tool_call\b[^>]*>\s*([\s\S]*?)\s*<\/tool_call>$/i);
  return body ? body[1].trim() : null;
}

function _parseFunctionStyleToolInput(rawArgs, toolName) {
  const raw = String(rawArgs || '').trim();
  const match = raw.match(/^<function=([^>]+)>\s*([\s\S]*?)\s*<\/function>\s*$/i);
  if (!match) return null;
  const name = normalizeToolName(match[1].trim());
  const expectedName = normalizeToolName(toolName);
  if (name && expectedName && name !== expectedName) return null;

  const input = {};
  const paramRe = /<parameter=([^>]+)>([\s\S]*?)<\/parameter>/gi;
  let paramCount = 0;
  let pm;
  while ((pm = paramRe.exec(match[2])) !== null) {
    const key = _decodeXmlAttr(pm[1].trim());
    const val = _decodeXmlAttr(pm[2].trim());
    if (!key) continue;
    try { input[key] = JSON.parse(val); } catch { input[key] = val; }
    paramCount++;
  }
  return paramCount > 0 ? input : {};
}

function _parseToolInput(rawArgs, toolName) {
  const raw = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs || {});
  const xmlArgs = _extractXmlStyleToolArguments(raw, toolName);
  if (xmlArgs && xmlArgs !== raw) return _parseToolInput(xmlArgs, toolName);
  const functionArgs = _parseFunctionStyleToolInput(raw, toolName);
  if (functionArgs) return _postProcessToolInput(toolName, functionArgs);
  try {
    return _postProcessToolInput(toolName, JSON.parse(raw || '{}'));
  } catch (e) { console.warn('[oai-compat] _postProcessToolInput failed: ' + e.message); }
  const repaired = _repairToolJson(raw);
  if (repaired && repaired !== raw) {
    try {
      return _postProcessToolInput(toolName, JSON.parse(repaired || '{}'));
    } catch (e) { console.warn('[oai-compat] _postProcessToolInput failed: ' + e.message); }
  }
  return {
    _parse_error: `Tool arguments were malformed JSON and could not be parsed. Raw args (first 500 chars): ${(raw || '').substring(0, 500)}`,
  };
}

function _toOAIToolChoice(choice) {
  if (!choice) return null;
  if (typeof choice === 'string') return choice;
  if (choice.type === 'function' && choice.function?.name) return choice;
  if ((choice.type === 'tool' || choice.type === 'function') && choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  if (choice.name) {
    return { type: 'function', function: { name: choice.name } };
  }
  return null;
}

function _isForcedOAIToolChoice(choice) {
  if (!choice) return false;
  if (typeof choice === 'string') return !['auto', 'none', 'required'].includes(choice);
  return !!(choice.type === 'function' && choice.function?.name);
}

// ───────────────────────────────────────────────────────────────────
// Multimodal block conversion (Anthropic-shape → OAI parts).
// ───────────────────────────────────────────────────────────────────

const _EXT_BY_MEDIA_TYPE = {
  'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/png': 'png', 'image/gif': 'gif',
  'image/webp': 'webp', 'image/bmp': 'bmp', 'image/avif': 'avif', 'image/heic': 'heic',
  'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/wav': 'wav', 'audio/x-wav': 'wav',
  'audio/mp4': 'm4a', 'audio/ogg': 'ogg', 'audio/webm': 'webm', 'audio/flac': 'flac',
  'video/mp4': 'mp4', 'video/webm': 'webm', 'video/quicktime': 'mov',
  'video/x-matroska': 'mkv', 'video/x-msvideo': 'avi',
};

function _sanitizeFilename(name) {
  const base = String(name || '').split(/[\\/]/).pop();
  return base.replace(/[^a-zA-Z0-9._-]/g, '_');
}

function _extensionFromMediaType(mediaType, fallback = 'bin') {
  const key = String(mediaType || '').toLowerCase();
  if (_EXT_BY_MEDIA_TYPE[key]) return _EXT_BY_MEDIA_TYPE[key];
  const tail = key.split('/')[1] || fallback;
  const clean = tail.replace(/[^a-z0-9]/gi, '');
  return clean || fallback;
}

function _oaiFilePartFromSource(source, prefix) {
  if (source?.type !== 'base64' || !source?.data) return null;
  const ext = _extensionFromMediaType(source.media_type, 'bin');
  const filename = _sanitizeFilename(source.filename) || `${prefix}.${ext}`;
  return { type: 'file', file: { filename, file_data: source.data } };
}

function _oaiAudioPartFromSource(source) {
  if (source?.type !== 'base64' || !source?.data) return null;
  const mediaType = String(source.media_type || '').toLowerCase();
  const format = mediaType === 'audio/wav' || mediaType === 'audio/x-wav'
    ? 'wav'
    : mediaType === 'audio/mpeg' || mediaType === 'audio/mp3'
      ? 'mp3'
      : null;
  if (!format) return null;
  return { type: 'input_audio', input_audio: { data: source.data, format } };
}

function _oaiVideoUrlPartFromSource(source) {
  if (source?.type !== 'base64' || !source?.data) return null;
  const mediaType = String(source.media_type || '').toLowerCase() || 'video/mp4';
  return { type: 'video_url', video_url: { url: `data:${mediaType};base64,${source.data}` } };
}

// ───────────────────────────────────────────────────────────────────
// Anthropic-shape ↔ OAI request/response transformer.
// ───────────────────────────────────────────────────────────────────

/** Models whose provider honours Anthropic-style cache_control breakpoints. */
function isPromptCacheModel(model) {
  return /(^|\/)anthropic\/|claude/i.test(String(model || ''));
}

/**
 * Usage in Anthropic terms. OpenAI-style `prompt_tokens` counts cached
 * tokens too; Anthropic's `input_tokens` does not, and callers add the three
 * numbers together, so the cached share is taken out here.
 */
function usageFromOAI(oaiUsage, previous = null) {
  const out = previous ? { ...previous } : { input_tokens: 0, output_tokens: 0 };
  if (!oaiUsage || typeof oaiUsage !== 'object') return out;
  const details = oaiUsage.prompt_tokens_details || {};
  const read = Number(details.cached_tokens) || 0;
  const write = Number(details.cache_write_tokens) || 0;
  if (oaiUsage.prompt_tokens != null) out.input_tokens = Math.max(0, (Number(oaiUsage.prompt_tokens) || 0) - read - write);
  if (oaiUsage.completion_tokens != null) out.output_tokens = Number(oaiUsage.completion_tokens) || 0;
  if (read || write || out.cache_read_input_tokens != null) {
    out.cache_read_input_tokens = read;
    out.cache_creation_input_tokens = write;
  }
  return out;
}

function toOAIRequest(params, opts = {}) {
  // opts.useMaxCompletionTokens — true for true OpenAI (api.openai.com)
  // chat completions with newer reasoning-model field name. vLLM/Ollama/
  // OpenRouter etc. accept the legacy `max_tokens` so default to that.
  const useMaxCompletionTokens = !!opts.useMaxCompletionTokens;
  const includeReasoningContent = opts.includeReasoningContent !== false;
  const maxTokenField = useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens';

  const oaiMessages = [];
  const modelNeedsReasoningContent = /qwen-?3|qwen3|deepseek|(^|\/)glm[-_a-z0-9.]*|glm-?4\.[56]|glm-z\d|glm-zero|thinking/i.test(String(params.model || ''));

  const reasoningContentFromBlocks = (blocks) => {
    if (!Array.isArray(blocks)) return '';
    return blocks
      .filter(b => b?.type === 'thinking')
      .map(b => String(b.thinking || b.reasoning_content || b.reasoning || b.text || '').trim())
      .filter(Boolean)
      .join('\n\n');
  };

  const attachReasoningContent = (oaiMsg, reasoningText, fallbackForToolCall = false) => {
    let text = String(reasoningText || '').trim();
    if (!text && fallbackForToolCall && modelNeedsReasoningContent) {
      text = 'Reasoning content unavailable from earlier session storage.';
    }
    if (!includeReasoningContent || !text || oaiMsg.role !== 'assistant') return oaiMsg;
    return { ...oaiMsg, reasoning_content: text };
  };

  // Prompt caching (opts.promptCaching, Claude models only). Anthropic-format
  // requests mark cache breakpoints with cache_control on content blocks.
  // Flattening the system prompt to one string dropped them, so every call
  // was billed at the full input price. Here the system blocks stay separate
  // parts with their markers, and a top-level cache_control asks the router
  // to place one more breakpoint on the last cacheable block of the
  // conversation and move it forward as the conversation grows.
  const cacheable = !!opts.promptCaching && isPromptCacheModel(params.model);
  if (params.system) {
    const sysBlocks = Array.isArray(params.system) ? params.system.filter(b => b.type === 'text' && String(b.text || '').trim()) : null;
    if (cacheable && sysBlocks && sysBlocks.some(b => b.cache_control)) {
      oaiMessages.push({
        role: 'system',
        content: sysBlocks.map(b => (b.cache_control
          ? { type: 'text', text: b.text, cache_control: b.cache_control }
          : { type: 'text', text: b.text })),
      });
    } else {
      const sysText = Array.isArray(params.system)
        ? params.system.filter(b => b.type === 'text').map(b => b.text).join('\n\n')
        : params.system;
      if (sysText.trim()) oaiMessages.push({ role: 'system', content: sysText });
    }
  }

  for (const msg of params.messages || []) {
    const role = msg.role;
    if (typeof msg.content === 'string') {
      oaiMessages.push({ role, content: msg.content });
      continue;
    }
    if (!Array.isArray(msg.content)) continue;

    const textBlocks = msg.content.filter(b => b.type === 'text');
    const toolUseBlocks = msg.content.filter(b => b.type === 'tool_use');
    const toolResultBlocks = msg.content.filter(b => b.type === 'tool_result');
    const reasoningText = reasoningContentFromBlocks(msg.content);

    if (toolResultBlocks.length > 0) {
      for (const tr of toolResultBlocks) {
        const content = typeof tr.content === 'string'
          ? tr.content
          : Array.isArray(tr.content)
            ? tr.content.filter(b => b.type === 'text').map(b => b.text).join('\n')
            : JSON.stringify(tr.content);
        oaiMessages.push({ role: 'tool', tool_call_id: tr.tool_use_id, content });
      }
      // A tool message cannot carry images, attachments, or sibling user text
      // (e.g. merged interjections or notes alongside tool results). Preserve
      // any non-tool_result blocks on this message as a follow-up user message.
      const siblingBlocks = msg.content.filter(b => b.type !== 'tool_result');
      const siblingParts = [];
      let hasStructuredSibling = false;
      let hasSiblingText = false;
      let siblingImageCount = 0;
      for (const b of siblingBlocks) {
        if (b.type === 'text' && b.text) {
          siblingParts.push({ type: 'text', text: b.text });
          hasSiblingText = true;
        } else if (b.type === 'image' && b.source?.type === 'base64') {
          siblingParts.push({
            type: 'image_url',
            image_url: { url: `data:${b.source.media_type || 'image/png'};base64,${b.source.data}` },
          });
          hasStructuredSibling = true;
          siblingImageCount++;
        } else if ((b.type === 'audio' || b.type === 'input_audio') && b.source?.type === 'base64') {
          const audioPart = _oaiAudioPartFromSource(b.source) || _oaiFilePartFromSource(b.source, 'input-audio');
          if (audioPart) { siblingParts.push(audioPart); hasStructuredSibling = true; }
        } else if (b.type === 'video' && b.source?.type === 'base64') {
          const videoPart = _oaiVideoUrlPartFromSource(b.source);
          if (videoPart) { siblingParts.push(videoPart); hasStructuredSibling = true; }
        } else if (b.type === 'file' && b.source?.type === 'base64') {
          const filePart = _oaiFilePartFromSource(b.source, 'input-file');
          if (filePart) { siblingParts.push(filePart); hasStructuredSibling = true; }
        }
      }
      if (hasStructuredSibling) {
        if (siblingImageCount > 0 && !hasSiblingText) {
          siblingParts.unshift({
            type: 'text',
            text: siblingImageCount === 1 ? '[Image from the tool result above]' : `[${siblingImageCount} images from the tool results above]`,
          });
        }
        oaiMessages.push({ role: 'user', content: siblingParts });
      } else if (hasSiblingText) {
        const siblingText = siblingParts.map(p => p.text).join('');
        if (siblingText) oaiMessages.push({ role: 'user', content: siblingText });
      }
      continue;
    }
    if (toolUseBlocks.length > 0) {
      const oaiMsg = {
        role: 'assistant',
        content: textBlocks.map(b => b.text).join('') || null,
        tool_calls: toolUseBlocks.map(tu => ({
          id: tu.id,
          type: 'function',
          function: { name: normalizeToolName(tu.name), arguments: JSON.stringify(tu.input || {}) },
        })),
      };
      oaiMessages.push(attachReasoningContent(oaiMsg, reasoningText, true));
      continue;
    }

    const parts = [];
    let hasStructuredInput = false;
    for (const b of msg.content) {
      if (b.type === 'text') {
        parts.push({ type: 'text', text: b.text });
      } else if (b.type === 'image' && b.source?.type === 'base64') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${b.source.media_type || 'image/png'};base64,${b.source.data}` },
        });
        hasStructuredInput = true;
      } else if ((b.type === 'audio' || b.type === 'input_audio') && b.source?.type === 'base64') {
        const audioPart = _oaiAudioPartFromSource(b.source) || _oaiFilePartFromSource(b.source, 'input-audio');
        if (audioPart) { parts.push(audioPart); hasStructuredInput = true; }
      } else if (b.type === 'video' && b.source?.type === 'base64') {
        const videoPart = _oaiVideoUrlPartFromSource(b.source);
        if (videoPart) { parts.push(videoPart); hasStructuredInput = true; }
      } else if (b.type === 'file' && b.source?.type === 'base64') {
        const filePart = _oaiFilePartFromSource(b.source, 'input-file');
        if (filePart) { parts.push(filePart); hasStructuredInput = true; }
      }
    }
    if (hasStructuredInput) {
      if (parts.length > 0) oaiMessages.push({ role, content: parts });
      continue;
    }
    const text = textBlocks.map(b => b.text).join('');
    if (text || reasoningText) oaiMessages.push(attachReasoningContent({ role, content: text || null }, reasoningText));
  }

  let oaiTools;
  if (params.tools && params.tools.length > 0) {
    oaiTools = params.tools.map(t => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description || '',
        parameters: t.input_schema || { type: 'object', properties: {} },
      },
    }));
  }

  const strippedModel = stripPrefix(params.model);
  const body = { messages: oaiMessages };
  if (params.max_tokens != null) body[maxTokenField] = params.max_tokens;
  if (params.reasoning_effort) body.reasoning_effort = params.reasoning_effort;
  if (params.thinking != null) body.thinking = params.thinking;
  if (params.chat_template_kwargs != null) body.chat_template_kwargs = params.chat_template_kwargs;
  if (strippedModel) body.model = strippedModel;
  if (cacheable) body.cache_control = { type: 'ephemeral' };
  if (oaiTools) {
    body.tools = oaiTools;
    body.tool_choice = _toOAIToolChoice(params.tool_choice || params.toolChoice) || 'auto';
  }
  return body;
}

// Extract tool calls embedded as text tags when vLLM's tool parser fails.
// Handles Qwen-style (<function=name><parameter=k>v</parameter></function>),
// Hermes-style (JSON inside <tool_call> tags), generic tool_invoke tags,
// and DeepSeek DSML tags.
function _extractInlineToolCalls(text) {
  if (!text || !/(<tool_call\b|<tool_calls\b|<tool_invoke\b|<function=|<[\|｜]{2}DSML[\|｜]{2}(?:tool_calls|invoke|parameter)\b)/i.test(text)) return null;
  const toolBlocks = [];
  const readAttr = (attrs, key) => {
    const re = new RegExp(`${key}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s/>]+))`, 'i');
    const m = re.exec(attrs || '');
    return _decodeXmlAttr((m && (m[1] || m[2] || m[3]) || '').trim());
  };
  const parseParamValue = (rawValue, forceString = false) => {
    const value = _decodeXmlAttr(String(rawValue || '').trim());
    if (forceString) return value;
    try { return JSON.parse(value); } catch { return value; }
  };
  const pushJsonToolCall = (attrName, rawJson) => {
    const jsonTrimmed = String(rawJson || '').trim();
    if (jsonTrimmed.startsWith('{')) {
      try {
        const parsed = JSON.parse(jsonTrimmed);
        const name = normalizeToolName(parsed.name || attrName);
        if (!name) return false;
        const input = parsed.arguments && typeof parsed.arguments === 'object'
          ? parsed.arguments
          : parsed.name
            ? (parsed.arguments || {})
            : parsed;
        toolBlocks.push({
          type: 'tool_use',
          id: `tc_${toolBlocks.length}`,
          name,
          input: _postProcessToolInput(name, input),
        });
        return true;
      } catch { /* silent: malformed JSON → fallback */ }
    }
    return false;
  };
  const pushFunctionStyleToolCall = (rawFunction) => {
    const match = String(rawFunction || '').trim().match(/^<function=([^>]+)>[\s\S]*<\/function>$/i);
    if (!match) return false;
    const name = normalizeToolName(match[1].trim());
    if (!name) return false;
    const input = _parseFunctionStyleToolInput(rawFunction, name);
    if (!input) return false;
    toolBlocks.push({
      type: 'tool_use',
      id: `tc_${toolBlocks.length}`,
      name,
      input: _postProcessToolInput(name, input),
    });
    return true;
  };
  const pushGenericToolInvoke = (rawInvoke) => {
    const raw = String(rawInvoke || '').trim();
    const match = raw.match(/^<tool_invoke\b([^>]*)\/>$/i)
      || raw.match(/^<tool_invoke\b([^>]*)>\s*([\s\S]*?)\s*<\/tool_invoke>$/i);
    if (!match) return false;
    const attrs = match[1] || '';
    const body = match[2] || '';
    const name = normalizeToolName(readAttr(attrs, 'name') || readAttr(attrs, 'tool'));
    if (!name) return false;
    const attrArgs = readAttr(attrs, 'parameters')
      || readAttr(attrs, 'arguments')
      || readAttr(attrs, 'input')
      || readAttr(attrs, 'args');
    let input = {};
    if (attrArgs) {
      input = _parseToolInput(attrArgs, name);
    } else {
      const paramInput = {};
      let paramCount = 0;
      const paramRe = /<parameter\b([^>]*)>\s*([\s\S]*?)\s*<\/parameter>/gi;
      let pm;
      while ((pm = paramRe.exec(body)) !== null) {
        const key = readAttr(pm[1], 'name');
        if (!key) continue;
        const asString = /^(true|1|yes)$/i.test(readAttr(pm[1], 'string'));
        paramInput[key] = parseParamValue(pm[2], asString);
        paramCount++;
      }
      input = paramCount ? paramInput : (body.trim() ? _parseToolInput(body.trim(), name) : {});
    }
    toolBlocks.push({
      type: 'tool_use',
      id: `tc_${toolBlocks.length}`,
      name,
      input: _postProcessToolInput(name, input),
    });
    return true;
  };
  const dsml = '[\\|｜]{2}DSML[\\|｜]{2}';
  const dsmlInvokeRe = () => new RegExp(`<${dsml}invoke\\b([^>]*)>\\s*([\\s\\S]*?)\\s*</${dsml}invoke>`, 'gi');
  const dsmlInvokeFullRe = new RegExp(`^<${dsml}invoke\\b([^>]*)>\\s*([\\s\\S]*?)\\s*</${dsml}invoke>$`, 'i');
  const dsmlParamRe = () => new RegExp(`<${dsml}parameter\\b([^>]*)>\\s*([\\s\\S]*?)\\s*</${dsml}parameter>`, 'gi');
  const pushDsmlInvoke = (rawInvoke) => {
    const match = String(rawInvoke || '').trim().match(dsmlInvokeFullRe);
    if (!match) return false;
    const name = normalizeToolName(readAttr(match[1], 'name'));
    if (!name) return false;
    const input = {};
    let paramCount = 0;
    let pm;
    const paramRe = dsmlParamRe();
    while ((pm = paramRe.exec(match[2])) !== null) {
      const key = readAttr(pm[1], 'name');
      if (!key) continue;
      const asString = /^(true|1|yes)$/i.test(readAttr(pm[1], 'string'));
      input[key] = parseParamValue(pm[2], asString);
      paramCount++;
    }
    toolBlocks.push({
      type: 'tool_use',
      id: `tc_${toolBlocks.length}`,
      name,
      input: _postProcessToolInput(name, paramCount ? input : {}),
    });
    return true;
  };

  let cleanText = text.replace(/<tool_call\b([^>]*)\/>/gi, (_, attrs) => {
    const attrName = readAttr(attrs, 'name');
    const attrArgs = readAttr(attrs, 'arguments') || readAttr(attrs, 'input');
    return pushJsonToolCall(attrName, attrArgs) ? '' : '';
  });

  cleanText = cleanText.replace(/<tool_call(?:\s+name=(?:"([^"]+)"|'([^']+)'|([^\s>]+)))?[^>]*>\s*([\s\S]*?)\s*<\/tool_call>/gi, (_, dqName, sqName, bareName, body) => {
    const attrName = (dqName || sqName || bareName || '').trim();
    if (pushJsonToolCall(attrName, body)) return '';
    const fnMatch = body.match(/<function=([^>]+)>([\s\S]*?)<\/function>/);
    if (fnMatch) {
      return pushFunctionStyleToolCall(fnMatch[0]) ? '' : '';
    }
    return '';
  });

  const genericInvokeRe = () => /<tool_invoke\b[^>]*\/>|<tool_invoke\b[^>]*>[\s\S]*?<\/tool_invoke>/gi;
  cleanText = cleanText.replace(/<tool_calls\b[^>]*>\s*([\s\S]*?)\s*<\/tool_calls>/gi, (rawBlock, body) => {
    let extractedAny = false;
    String(body || '').replace(genericInvokeRe(), (rawInvoke) => {
      if (pushGenericToolInvoke(rawInvoke)) extractedAny = true;
      return '';
    });
    return extractedAny ? '' : rawBlock;
  });

  cleanText = cleanText.replace(genericInvokeRe(), rawInvoke => (
    pushGenericToolInvoke(rawInvoke) ? '' : rawInvoke
  )).trim();

  cleanText = cleanText.replace(/<function=([^>]+)>[\s\S]*?<\/function>/gi, rawFunction => (
    pushFunctionStyleToolCall(rawFunction) ? '' : rawFunction
  )).trim();

  cleanText = cleanText.replace(new RegExp(`<${dsml}tool_calls>\\s*([\\s\\S]*?)\\s*</${dsml}tool_calls>`, 'gi'), (rawBlock, body) => {
    let extractedAny = false;
    String(body || '').replace(dsmlInvokeRe(), (rawInvoke) => {
      if (pushDsmlInvoke(rawInvoke)) extractedAny = true;
      return '';
    });
    return extractedAny ? '' : rawBlock;
  });

  cleanText = cleanText.replace(dsmlInvokeRe(), rawInvoke => (
    pushDsmlInvoke(rawInvoke) ? '' : rawInvoke
  )).trim();
  return toolBlocks.length > 0 ? { cleanText, toolBlocks } : null;
}

function fromOAIResponse(oaiResp) {
  const choice = oaiResp.choices?.[0];
  if (!choice) {
    return {
      content: [{ type: 'text', text: '' }],
      usage: { input_tokens: 0, output_tokens: 0 },
      stop_reason: 'end_turn',
    };
  }

  const msg = choice.message;
  const content = [];

  let reasoningText = msg.reasoning_content || msg.reasoning || msg.thinking || '';
  let text = msg.content || '';

  if (text) {
    const thinkRe = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi;
    let m;
    while ((m = thinkRe.exec(text)) !== null) {
      reasoningText += (reasoningText ? '\n' : '') + m[1].trim();
    }
    text = text.replace(thinkRe, '').trim();
    const openOnly = text.match(/<think(?:ing)?>([\s\S]*)$/i);
    if (openOnly) {
      reasoningText += (reasoningText ? '\n' : '') + openOnly[1].trim();
      text = text.replace(/<think(?:ing)?>[\s\S]*$/i, '').trim();
    }
  }

  if (!text && reasoningText && choice.finish_reason !== 'length') {
    text = reasoningText;
    reasoningText = '';
  }

  if (msg.tool_calls && msg.tool_calls.length > 0) {
    if (text) content.push({ type: 'text', text });
    for (const tc of msg.tool_calls) {
      content.push({
        type: 'tool_use',
        id: tc.id,
        name: normalizeToolName(tc.function.name),
        input: _parseToolInput(tc.function.arguments || '{}', tc.function.name),
      });
    }
  } else {
    const extracted = _extractInlineToolCalls(text);
    if (extracted) {
      if (extracted.cleanText) content.push({ type: 'text', text: extracted.cleanText });
      content.push(...extracted.toolBlocks);
    } else if (text) {
      content.push({ type: 'text', text });
    }
  }

  if (reasoningText) content.push({ type: 'thinking', thinking: reasoningText });
  if (content.length === 0) content.push({ type: 'text', text: '' });

  const hasToolUse = content.some(b => b.type === 'tool_use');
  const stopReason = (choice.finish_reason === 'tool_calls' || hasToolUse) ? 'tool_use'
    : choice.finish_reason === 'length' ? 'max_tokens'
    : 'end_turn';

  return {
    content,
    usage: usageFromOAI(oaiResp.usage),
    stop_reason: stopReason,
  };
}

// ───────────────────────────────────────────────────────────────────
// Client.
// ───────────────────────────────────────────────────────────────────

class OAICompatClient {
  /**
   * @param {object} opts
   * @param {string} opts.baseURL              — full base URL, e.g. https://openrouter.ai/api/v1
   * @param {string} [opts.apiKey]             — API key / token
   * @param {string} [opts.authHeader]         — header name for auth: 'bearer' (default) → Authorization: Bearer <key>;
   *                                             anything else (e.g. 'x-api-key') → <header>: <key>
   * @param {object} [opts.headers]            — extra headers
   * @param {number} [opts.timeoutMs]
   * @param {boolean} [opts.useMaxCompletionTokens] — true for api.openai.com (newer reasoning models require
   *                                                  `max_completion_tokens` instead of `max_tokens`)
   * @param {boolean} [opts.includeReasoningContent] — replay assistant thinking blocks as `reasoning_content`.
   * @param {Function} [opts.onCapability]     — (model, cap, val) => void; called when server responses
   *                                              imply a capability (no tools support, etc.)
   */
  constructor(opts) {
    this.baseURL = opts.baseURL.replace(/\/$/, '');
    this.apiKey = opts.apiKey || '';
    this.authHeader = (opts.authHeader || 'bearer').toLowerCase();
    this.extraHeaders = opts.headers || {};
    this.timeoutMs = opts.timeoutMs || 120000;
    this.firstContactTimeoutMs = opts.firstContactTimeoutMs || this.timeoutMs;
    this.stallTimeoutMs = opts.stallTimeoutMs || Math.max(60000, Math.min(this.timeoutMs, 120000));
    this._contactedModels = new Set();
    this.useMaxCompletionTokens = !!opts.useMaxCompletionTokens;
    this.includeReasoningContent = opts.includeReasoningContent !== false;
    // Send Anthropic cache breakpoints (routers that pass them through, e.g. OpenRouter).
    this.promptCaching = !!opts.promptCaching;
    /** @type {((model:string, cap:string, val:boolean) => void)|null} */
    this.onCapability = opts.onCapability || null;
    this.messages = {
      create: this._create.bind(this),
      stream: this._stream.bind(this),
    };
  }

  _maxTokenField() {
    return this.useMaxCompletionTokens ? 'max_completion_tokens' : 'max_tokens';
  }

  _buildAuthHeaders() {
    if (!this.apiKey) return {};
    if (this.authHeader === 'bearer') return { Authorization: `Bearer ${this.apiKey}` };
    return { [this.authHeader]: this.apiKey };
  }

  _buildHeaders() {
    return {
      'Content-Type': 'application/json',
      ...this._buildAuthHeaders(),
      ...this.extraHeaders,
    };
  }

  _timeoutFor(model) {
    if (this._contactedModels.has(model)) return this.timeoutMs;
    return this.firstContactTimeoutMs;
  }

  _markContacted(model) { this._contactedModels.add(model); }

  _isContextLengthError(err) {
    return err.status === 400 && /context length|max.*token|maximum.*length|too many tokens/i.test(err.message);
  }

  async _fetchJSON(body, timeoutMs) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetch(`${this.baseURL}/chat/completions`, {
        method: 'POST',
        headers: this._buildHeaders(),
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        const err = new Error(`OAI provider HTTP ${res.status}: ${errText.substring(0, 300)}`);
        err.status = res.status;
        throw err;
      }
      const rawText = await res.text();
      try { return JSON.parse(rawText); }
      catch { throw new Error(`OAI provider returned non-JSON: ${rawText.substring(0, 200)}`); }
    } finally {
      clearTimeout(timer);
    }
  }

  async _create(params, _opts) {
    const body = toOAIRequest(params, {
      useMaxCompletionTokens: this.useMaxCompletionTokens,
      includeReasoningContent: this.includeReasoningContent,
      promptCaching: this.promptCaching,
    });
    return this._createFromBody(body, params.model);
  }

  async _createFromBody(body, paramsModel) {
    const model = body.model || '';
    const timeout = this._timeoutFor(model);
    const maxTokenField = this._maxTokenField();

    try {
      const oaiResp = await this._fetchJSON(body, timeout);
      this._markContacted(model);
      const result = fromOAIResponse(oaiResp);
      if (result.stop_reason === 'tool_use'
          && body.tools?.length
          && !result.content.some(b => b.type === 'tool_use' && b.name)) {
        if (this.onCapability) this.onCapability(paramsModel, 'tools', false);
        delete body.tools;
        delete body.tool_choice;
        const retry = await this._fetchJSON(body, timeout);
        return fromOAIResponse(retry);
      }
      if (body.tools?.length && this.onCapability) this.onCapability(paramsModel, 'tools', true);
      return result;
    } catch (err) {
      if (err.status === 400 && body.tools?.length && !this._isContextLengthError(err)) {
        if (this.onCapability) this.onCapability(paramsModel, 'tools', false);
        delete body.tools;
        delete body.tool_choice;
        const oaiResp = await this._fetchJSON(body, timeout);
        this._markContacted(model);
        return fromOAIResponse(oaiResp);
      }
      if (this._isContextLengthError(err) && body[maxTokenField] > 512) {
        body[maxTokenField] = Math.floor(body[maxTokenField] / 2);
        const oaiResp = await this._fetchJSON(body, timeout);
        this._markContacted(model);
        return fromOAIResponse(oaiResp);
      }
      throw err;
    }
  }

  /**
   * SSE streaming — returns an object matching the Anthropic SDK stream shape:
   *   .on('text', cb)   — text deltas
   *   .on('event', cb)  — structured events
   *   .on('end', cb)    — stream finished
   *   .abort()           — cancel
   *   .finalMessage()    — Promise<AnthropicMessage>
  */
  _stream(params, _opts) {
    const self = this;
    const origBody = {
      ...toOAIRequest(params, {
        useMaxCompletionTokens: this.useMaxCompletionTokens,
        includeReasoningContent: this.includeReasoningContent,
        promptCaching: this.promptCaching,
      }),
      stream: true,
      stream_options: { include_usage: true },
    };
    const model = origBody.model || '';
    const timeout = this._timeoutFor(model);
    const maxTokenField = this._maxTokenField();

    const listeners = { text: [], event: [], end: [] };
    const emit = (type, data) => {
      for (const fn of listeners[type] || []) { try { fn(data); } catch (e) { console.warn('[oai-compat] listener failed: ' + e.message); } }
    };

    const abortCtrl = new AbortController();

    const done = (async () => {
      let body = origBody;
      let retried = false;

      if (body.tools?.length && _isForcedOAIToolChoice(body.tool_choice)) {
        const { stream, stream_options, ...nonStreamBody } = body;
        return await self._createFromBody(nonStreamBody, params.model);
      }

      const runStream = async (streamBody) => {
        let inactivityTimer = setTimeout(() => abortCtrl.abort(), timeout);
        const resetInactivityTimer = () => {
          clearTimeout(inactivityTimer);
          inactivityTimer = setTimeout(() => abortCtrl.abort(), timeout);
        };
        let fullText = '';
        let reasoningText = '';
        let toolCalls = {};
        let usage = { input_tokens: 0, output_tokens: 0 };
        let stopReason = 'end_turn';
        let sawFinishReason = false;
        let sawDone = false;
        let stalled = false;

        try {
          const res = await fetch(`${self.baseURL}/chat/completions`, {
            method: 'POST',
            headers: self._buildHeaders(),
            body: JSON.stringify(streamBody),
            signal: abortCtrl.signal,
          });

          if (!res.ok) {
            const errText = await res.text().catch(() => '');
            const err = new Error(`OAI provider HTTP ${res.status}: ${errText.substring(0, 300)}`);
            err.status = res.status;
            throw err;
          }

          self._markContacted(model);
          resetInactivityTimer();

          const reader = res.body.getReader?.();
          if (!reader) {
            const rawText = await res.text();
            return fromOAIResponse(JSON.parse(rawText));
          }

          const decoder = new TextDecoder();
          let buffer = '';
          let sentBlockStart = false;
          let sentThinkingStart = false;
          const stallMs = self.stallTimeoutMs;

          while (true) {
            let stallTimer = null;
            const readResult = await Promise.race([
              reader.read(),
              new Promise(resolve => {
                stallTimer = setTimeout(() => resolve({ stalled: true }), stallMs);
                stallTimer.unref?.();
              }),
            ]);
            clearTimeout(stallTimer);
            if (readResult.stalled) {
              stalled = true;
              try { reader.cancel().catch(() => {}); } catch { /* ignore */ }
              break;
            }
            const { done: readerDone, value } = readResult;
            if (readerDone) break;
            resetInactivityTimer();

            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() || '';

            for (const line of lines) {
              const trimmed = line.trim();
              if (!trimmed || !trimmed.startsWith('data:')) continue;
              const payload = trimmed.slice(5).trim();
              if (payload === '[DONE]') {
                sawDone = true;
                continue;
              }

              let chunk;
              try { chunk = JSON.parse(payload); } catch { continue; }

              if (chunk.usage) {
                const prevInput = usage.input_tokens;
                const prevOutput = usage.output_tokens;
                usage = usageFromOAI(chunk.usage, usage);
                if (!chunk.usage.prompt_tokens) usage.input_tokens = prevInput;
                if (!chunk.usage.completion_tokens) usage.output_tokens = prevOutput;
              }

              if (chunk.error) {
                throw new Error(`OAI stream error: ${JSON.stringify(chunk.error).substring(0, 300)}`);
              }

              const delta = chunk.choices?.[0]?.delta;
              if (!delta) continue;

              const reasoning = delta.reasoning || delta.reasoning_content || delta.thinking || '';
              if (reasoning) {
                reasoningText += reasoning;
                // Once visible text has started streaming in this iteration, do not emit
                // stray mid-sentence thinking_start/thinking_delta interrupts into the UI
                // (some OpenRouter / Gemini reasoning models interleave reasoning chunks
                // mid-word, which would split the live message stream). Still accumulate
                // reasoningText above so the final response preserves it.
                if (!sentBlockStart) {
                  if (!sentThinkingStart) {
                    emit('event', { type: 'content_block_start', content_block: { type: 'thinking' } });
                    sentThinkingStart = true;
                  }
                  emit('event', { type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: reasoning } });
                }
              }

              const textPart = delta.content || '';
              if (textPart) {
                if (sentThinkingStart) {
                  emit('event', { type: 'content_block_stop' });
                  sentThinkingStart = false;
                }
                if (!sentBlockStart) {
                  emit('event', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
                  sentBlockStart = true;
                }
                fullText += textPart;
                emit('text', textPart);
                emit('event', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: textPart } });
              }

              if (delta.tool_calls) {
                if (sentThinkingStart) {
                  emit('event', { type: 'content_block_stop' });
                  sentThinkingStart = false;
                }
                if (sentBlockStart) {
                  emit('event', { type: 'content_block_stop' });
                  sentBlockStart = false;
                }
                for (const tc of delta.tool_calls) {
                  const idx = tc.index ?? 0;
                  if (!toolCalls[idx]) toolCalls[idx] = { id: tc.id || `tc_${idx}`, name: '', args: '' };
                  if (tc.id) toolCalls[idx].id = tc.id;
                  if (tc.function?.name) {
                    toolCalls[idx].name = tc.function.name;
                    emit('event', { type: 'content_block_start', content_block: { type: 'tool_use', id: toolCalls[idx].id, name: tc.function.name } });
                  }
                  if (tc.function?.arguments) {
                    toolCalls[idx].args += tc.function.arguments;
                    if (toolCalls[idx].args.length % 200 < tc.function.arguments.length) {
                      emit('event', { type: 'tool_use_delta', index: idx, name: toolCalls[idx].name, argsLength: toolCalls[idx].args.length });
                    }
                  }
                }
              }

              const fr = chunk.choices?.[0]?.finish_reason;
              if (fr === 'tool_calls') {
                sawFinishReason = true;
                stopReason = 'tool_use';
                for (const tc of Object.values(toolCalls)) {
                  if (tc.name) emit('event', { type: 'content_block_stop' });
                }
              } else if (fr === 'length') {
                sawFinishReason = true;
                stopReason = 'max_tokens';
              } else if (fr === 'stop') {
                sawFinishReason = true;
                stopReason = 'end_turn';
              } else if (fr) {
                sawFinishReason = true;
              }
            }
          }

          if (sentThinkingStart) emit('event', { type: 'content_block_stop' });
          if (sentBlockStart) emit('event', { type: 'content_block_stop' });
        } finally {
          clearTimeout(inactivityTimer);
        }

        // Pull <think>...</think> blocks out of inline content (Kimi K2 / DeepSeek variants).
        {
          const thinkRe = /<think(?:ing)?>([\s\S]*?)<\/think(?:ing)?>/gi;
          let m;
          let stripped = fullText;
          while ((m = thinkRe.exec(fullText)) !== null) {
            reasoningText += (reasoningText ? '\n' : '') + m[1].trim();
          }
          stripped = fullText.replace(thinkRe, '').trim();
          const openOnly = stripped.match(/<think(?:ing)?>([\s\S]*)$/i);
          if (openOnly) {
            reasoningText += (reasoningText ? '\n' : '') + openOnly[1].trim();
            stripped = stripped.replace(/<think(?:ing)?>[\s\S]*$/i, '').trim();
          }
          fullText = stripped;
        }

        const serverToolCalls = Object.values(toolCalls);
        const incomplete = stalled || (!sawFinishReason && !sawDone);

        // If the stream stalled or dropped mid-thought before any visible text
        // or tool calls arrived, surface a retryable stream error instead of
        // promoting internal reasoning into the user-visible reply.
        if (incomplete && !fullText && serverToolCalls.length === 0) {
          const reason = stalled
            ? `OAI stream stalled after ${self.stallTimeoutMs}ms with no visible output (network timeout)`
            : 'OAI stream terminated prematurely with no visible output (Premature close)';
          throw new Error(reason);
        }

        if (!fullText && reasoningText && stopReason === 'end_turn' && sawFinishReason) {
          fullText = reasoningText;
          reasoningText = '';
        }

        const content = [];

        if (serverToolCalls.length > 0) {
          if (fullText) content.push({ type: 'text', text: fullText });
          for (const tc of serverToolCalls) {
            content.push({
              type: 'tool_use',
              id: tc.id,
              name: normalizeToolName(tc.name),
              input: _parseToolInput(tc.args || '{}', tc.name),
            });
          }
          // Some local OpenAI-compatible servers stream delta.tool_calls but
          // still finish with finish_reason="stop". The agent loop must treat
          // any assembled tool call as actionable so it can execute it or feed
          // a parse error back to the model for correction.
          stopReason = stopReason === 'max_tokens' ? 'max_tokens' : 'tool_use';
        } else {
          const extracted = _extractInlineToolCalls(fullText);
          if (extracted) {
            if (extracted.cleanText) content.push({ type: 'text', text: extracted.cleanText });
            content.push(...extracted.toolBlocks);
            stopReason = 'tool_use';
            for (const tb of extracted.toolBlocks) {
              emit('event', { type: 'content_block_start', content_block: { type: 'tool_use', id: tb.id, name: tb.name } });
              emit('event', { type: 'content_block_stop' });
            }
          } else if (fullText) {
            content.push({ type: 'text', text: fullText });
          }
        }

        if (reasoningText) content.push({ type: 'thinking', thinking: reasoningText });
        if (content.length === 0) content.push({ type: 'text', text: '' });
        if (streamBody.tools?.length && self.onCapability) self.onCapability(params.model, 'tools', true);

        return { content, usage, stop_reason: stopReason };
      };

      try {
        const result = await runStream(body);
        if (result.stop_reason === 'tool_use'
            && body.tools?.length
            && !result.content.some(b => b.type === 'tool_use' && b.name)) {
          if (self.onCapability) self.onCapability(params.model, 'tools', false);
          const { tools, tool_choice, ...rest } = body;
          return await runStream(rest);
        }
        return result;
      } catch (err) {
        if (err.status === 400 && body.tools?.length && !retried && !self._isContextLengthError(err)) {
          retried = true;
          if (self.onCapability) self.onCapability(params.model, 'tools', false);
          const { tools, tool_choice, ...rest } = body;
          return await runStream(rest);
        }
        if (self._isContextLengthError(err) && body[maxTokenField] > 512) {
          body[maxTokenField] = Math.floor(body[maxTokenField] / 2);
          return await runStream(body);
        }
        throw err;
      } finally {
        emit('end', undefined);
      }
    })();

    return {
      on(event, cb) { (listeners[event] || []).push(cb); return this; },
      abort() { abortCtrl.abort(); },
      async finalMessage() { return done; },
    };
  }
}

// ───────────────────────────────────────────────────────────────────
// /models probe (used by the wizard's "populate models" button + the
// per-tier ctx auto-enrichment in /api/onboarding/complete and
// /api/settings).
// ───────────────────────────────────────────────────────────────────

async function listOaiCompatModels({ baseUrl, apiKey, authHeader, headers: extraHeaders, transform } = {}) {
  if (!baseUrl) return { ok: false, error: 'missing baseUrl' };
  const url = baseUrl.replace(/\/$/, '') + '/models';
  const headers = { ...(extraHeaders || {}) };
  if (apiKey) {
    if (authHeader === 'x-api-key')      headers['x-api-key']  = apiKey;
    else if (authHeader === 'x-key')     headers['x-key']      = apiKey;
    else                                 headers['Authorization'] = `Bearer ${apiKey}`;
  }
  try {
    const r = await fetch(url, { headers, signal: AbortSignal.timeout(15000) });
    if (!r.ok) {
      const txt = await r.text().catch(() => '');
      return { ok: false, error: `HTTP ${r.status}${txt ? ': ' + txt.slice(0, 160) : ''}` };
    }
    const d = await r.json().catch(() => null);
    if (!d) return { ok: false, error: 'invalid JSON response' };
    const arr = Array.isArray(d?.data) ? d.data : (Array.isArray(d?.models) ? d.models : null);
    if (!arr) return { ok: false, error: 'no `data` or `models` array in response' };
    const ctxFields = ['context_length', 'context_window', 'max_context_length', 'max_model_len', 'max_position_embeddings', 'max_input_tokens'];
    const outFields = ['max_completion_tokens', 'max_output_tokens', 'max_response_tokens'];
    const readField = (obj, names) => {
      for (const f of names) {
        const v = Number(obj?.[f]);
        if (Number.isFinite(v) && v > 0) return Math.floor(v);
      }
      return null;
    };
    const models = arr.map(m => {
      if (typeof m === 'string') return { id: m, contextLength: null };
      const id = m.id || m.name || '';
      if (!id) return null;
      const ctx = readField(m, ctxFields) ?? readField(m.top_provider, ctxFields);
      const out = readField(m, outFields) ?? readField(m.top_provider, outFields);
      const base = {
        id,
        contextLength: ctx,
        ...(out ? { maxOutput: out } : {}),
        ...(m.display_name || m.name ? { displayName: m.display_name || (m.id ? null : m.name) } : {}),
      };
      return transform ? transform(m, base) : base;
    }).filter(Boolean);
    return { ok: true, models };
  } catch (e) {
    return { ok: false, error: (e?.message || String(e)).slice(0, 200) };
  }
}

// Longest-prefix-wins lookup for vendor metadata tables.
function resolveByPrefix(modelId, table) {
  if (!modelId) return null;
  let best = null;
  for (const row of table || []) {
    if (modelId.startsWith(row.prefix)) {
      if (!best || row.prefix.length > best.prefix.length) best = row;
    }
  }
  return best;
}

module.exports = {
  OAICompatClient,
  toOAIRequest,
  fromOAIResponse,
  usageFromOAI,
  isPromptCacheModel,
  listOaiCompatModels,
  resolveByPrefix,
  // Helpers exposed for any plugin that needs them (e.g. when a future
  // backend uses an OAI-shape request-builder but bypasses the client).
  normalizeToolName,
  _postProcessToolInput,
  _parseToolInput,
  _toOAIToolChoice,
  _isForcedOAIToolChoice,
};
