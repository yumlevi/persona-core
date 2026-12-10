#!/usr/bin/env node
'use strict';

// Inert stdio MCP server for claude-code-provider.
// Advertises Persona's tool schemas to the unmodified `claude` CLI so the
// model can emit real `tool_use` blocks, while refusing any native execution
// so Persona's own agent loop remains the sole tool runner.

const fs = require('fs');
const readline = require('readline');

const manifestPath = process.argv[2];
let manifest = [];
try {
  manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest)) manifest = [];
} catch {
  manifest = [];
}

const rl = readline.createInterface({
  input: process.stdin,
  crlfDelay: Infinity,
});

rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let req;
  try {
    req = JSON.parse(trimmed);
  } catch {
    return;
  }

  let result = {};
  switch (req.method) {
    case 'initialize':
      result = {
        protocolVersion: '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'persona-inert-inventory', version: '1.0.0' },
      };
      break;
    case 'tools/list':
      result = { tools: manifest };
      break;
    case 'tools/call':
      result = {
        isError: true,
        content: [{
          type: 'text',
          text: 'Denied: native tools are inert; only Persona executes tools.',
        }],
      };
      break;
    case 'ping':
      result = {};
      break;
    default:
      result = {};
      break;
  }

  if (Object.prototype.hasOwnProperty.call(req, 'id')) {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result }) + '\n');
  }
});
