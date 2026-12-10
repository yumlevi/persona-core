'use strict';

/**
 * persona-companion plugin
 *
 * Registers:
 *  - WS frame handlers for companion presence & tool results:
 *      companion:register, companion:unregister, companion:status,
 *      companion:panic, companion:tool_ack, companion:tool_result
 *  - HTTP status endpoint:
 *      GET /api/plugins/persona-companion/nodes
 *  - Full `pc_*` desktop tool suite (dynamic: only exposed when a companion
 *    node is online for the current user/operator).
 *  - System prompt section telling Persona which desktop machine(s)
 *    (Windows, macOS, or Linux) are attached and how to choose the fastest
 *    rung (CLI/files -> Accessibility tree -> screenshot vision fallback).
 */

const fs = require('fs');
const path = require('path');
const { CompanionHub } = require('./lib/companion-hub');

const PC_TOOL_DEFS = [
  {
    name: 'pc_exec',
    description:
      'Run a shell command (cmd.exe on Windows, /bin/zsh or /bin/sh on macOS, /bin/sh on Linux) directly on the user\'s connected computer. ' +
      'On Windows, prefer pc_powershell for PowerShell pipelines/objects/Win32 automation; on any OS, prefer pc_read_file/pc_write_file/pc_edit_file/pc_list_dir/pc_grep/pc_glob for file operations.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Shell command to execute on the computer.' },
        workdir: { type: 'string', description: 'Optional working directory on the computer.' },
        timeout: { type: 'number', description: 'Timeout in ms (default 60000, max 600000).' },
        background: { type: 'boolean', description: 'Run detached and return a bg id for pc_bg_tail/pc_bg_kill.' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId when multiple computers are connected.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'pc_powershell',
    description:
      'Run raw PowerShell code on the user\'s Windows PC (uses pwsh if installed, else powershell.exe with -EncodedCommand so quoting never breaks; on macOS/Linux only works if pwsh is installed). ' +
      'Ideal for Windows automation, registry, services, COM/WMI, window queries, and multiline scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        command: { type: 'string', description: 'Raw PowerShell script/command.' },
        workdir: { type: 'string', description: 'Optional working directory on the computer.' },
        timeout: { type: 'number', description: 'Timeout in ms (default 60000, max 600000).' },
        background: { type: 'boolean', description: 'Run detached and return a bg id.' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['command'],
    },
  },
  {
    name: 'pc_read_file',
    description: 'Read a text file from the user\'s connected computer. Supports line offset and limit.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Absolute or ~-relative path on the user\'s PC (e.g. C:\\Users\\...\\file.txt).' },
        offset: { type: 'number', description: '0-based starting line number.' },
        limit: { type: 'number', description: 'Maximum lines to return (default 400).' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['path'],
    },
  },
  {
    name: 'pc_write_file',
    description: 'Create or overwrite a file on the user\'s connected computer. Creates parent directories if needed.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Destination path on the user\'s PC.' },
        content: { type: 'string', description: 'File contents.' },
        append: { type: 'boolean', description: 'Append instead of overwrite.' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['path', 'content'],
    },
  },
  {
    name: 'pc_edit_file',
    description: 'Find and replace exact text in an existing file on the user\'s connected computer.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Path on the user\'s PC.' },
        old_text: { type: 'string', description: 'Exact text to find.' },
        new_text: { type: 'string', description: 'Replacement text.' },
        all: { type: 'boolean', description: 'Replace all occurrences (default false).' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['path', 'old_text', 'new_text'],
    },
  },
  {
    name: 'pc_list_dir',
    description: 'List directory entries (files, folders, sizes) on the user\'s connected computer.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', description: 'Directory path (defaults to user home directory).' },
        include_hidden: { type: 'boolean', description: 'Include dotfiles / hidden entries.' },
        max_entries: { type: 'number', description: 'Max entries to return (default 200).' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
    },
  },
  {
    name: 'pc_grep',
    description: 'Recursively search file contents on the user\'s connected computer by regex (skips .git, node_modules, target, etc.).',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Regex pattern to search for.' },
        path: { type: 'string', description: 'Directory or file to search (defaults to user home).' },
        glob: { type: 'string', description: 'Optional filename glob filter (e.g. *.ts).' },
        ignore_case: { type: 'boolean', description: 'Case-insensitive search.' },
        max_hits: { type: 'number', description: 'Max hits (default 100).' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'pc_glob',
    description: 'Find files matching a filename glob pattern on the user\'s connected computer.',
    inputSchema: {
      type: 'object',
      properties: {
        pattern: { type: 'string', description: 'Filename glob (e.g. *.pdf, *invoice*, **/*.tsx).' },
        path: { type: 'string', description: 'Root directory to search (defaults to user home).' },
        max_results: { type: 'number', description: 'Max paths to return (default 200).' },
        node: { type: 'string', description: 'Optional target machine hostname or nodeId.' },
      },
      required: ['pattern'],
    },
  },
  {
    name: 'pc_bg_list',
    description: 'List managed background processes started by pc_exec/pc_powershell on the user\'s PC.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string' },
      },
    },
  },
  {
    name: 'pc_bg_tail',
    description: 'Read recent stdout/stderr lines from a background process on the user\'s PC.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Background process ID.' },
        lines: { type: 'number', description: 'Number of recent lines (default 80).' },
        node: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'pc_bg_kill',
    description: 'Terminate a managed background process on the user\'s PC.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'number', description: 'Background process ID.' },
        node: { type: 'string' },
      },
      required: ['id'],
    },
  },
  {
    name: 'pc_apps',
    description: 'List running GUI applications, launch a program, focus an app, or quit/kill an app on the user\'s PC.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'launch', 'focus', 'quit'], description: 'Operation to perform.' },
        name: { type: 'string', description: 'App name, executable path, or process name (e.g. "notepad", "chrome", "Spotify", or full .exe path).' },
        args: { type: 'array', items: { type: 'string' }, description: 'Optional launch arguments.' },
        pid: { type: 'number', description: 'Optional target PID for focus/quit.' },
        node: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pc_windows',
    description: 'List open desktop windows (with title, process, pid, hwnd/id, bounds), or focus/minimize/maximize/restore/close a window.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'focus', 'minimize', 'maximize', 'restore', 'close'], description: 'Window action.' },
        window_id: { type: 'string', description: 'Window handle / ID from pc_windows list.' },
        title: { type: 'string', description: 'Substring match on window title if window_id omitted.' },
        app: { type: 'string', description: 'Optional process/app name filter.' },
        node: { type: 'string' },
      },
      required: ['action'],
    },
  },
  {
    name: 'pc_ui_snapshot',
    description:
      'Read the native UI accessibility tree (Windows UI Automation / macOS Accessibility) of a desktop app via bundled agent-desktop. ' +
      'Returns structured JSON with element refs (e.g. @s8f3k2p9:e8) for buttons, menus, tabs, inputs, and text — faster and more accurate than screenshots.',
    inputSchema: {
      type: 'object',
      properties: {
        app: { type: 'string', description: 'App/process name (e.g. "Notepad", "Safari", "Code", "Chrome", "Finder", "Explorer"). Omit for active/focused window.' },
        window_id: { type: 'string', description: 'Optional specific window id.' },
        interactive: { type: 'boolean', description: 'Return only interactive elements (default true).' },
        compact: { type: 'boolean', description: 'Compact output to save tokens (default true).' },
        skeleton: { type: 'boolean', description: 'High-level structural skeleton for dense apps.' },
        root: { type: 'string', description: 'Optional ref id from a prior snapshot to drill into.' },
        max_depth: { type: 'number', description: 'Optional tree depth limit.' },
        node: { type: 'string' },
      },
    },
  },
  {
    name: 'pc_ui_click',
    description: 'Click or invoke a UI element ref from pc_ui_snapshot (headless via UI Automation by default, or physical cursor with headed:true).',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: { type: 'string', description: 'Element ref from pc_ui_snapshot (e.g. "@s8f3k2p9:e8").' },
        double_click: { type: 'boolean', description: 'Perform double-click.' },
        right_click: { type: 'boolean', description: 'Perform right-click.' },
        headed: { type: 'boolean', description: 'Use physical pointer input if headless invoke is ignored.' },
        node: { type: 'string' },
      },
      required: ['ref_id'],
    },
  },
  {
    name: 'pc_ui_type',
    description: 'Type text into or set the value of a UI element ref from pc_ui_snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: { type: 'string', description: 'Element ref from pc_ui_snapshot.' },
        text: { type: 'string', description: 'Text to type or set.' },
        clear: { type: 'boolean', description: 'Use set-value / replace existing value instead of appending keystrokes.' },
        headed: { type: 'boolean', description: 'Use physical keyboard input if headless fails.' },
        node: { type: 'string' },
      },
      required: ['ref_id', 'text'],
    },
  },
  {
    name: 'pc_ui_press',
    description: 'Send a key or hotkey chord (e.g. "Return", "Escape", "Control+s", "Alt+F4") via agent-desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        key: { type: 'string', description: 'Key or shortcut chord (e.g. "Return", "Tab", "Control+c", "Control+l").' },
        app: { type: 'string', description: 'Optional app name to target.' },
        window_id: { type: 'string', description: 'Optional window id.' },
        headed: { type: 'boolean', description: 'Force foreground physical key delivery.' },
        node: { type: 'string' },
      },
      required: ['key'],
    },
  },
  {
    name: 'pc_ui_scroll',
    description: 'Scroll a UI element ref or window via agent-desktop.',
    inputSchema: {
      type: 'object',
      properties: {
        ref_id: { type: 'string', description: 'Element ref to scroll.' },
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Scroll direction (default down).' },
        amount: { type: 'number', description: 'Scroll clicks/steps (default 3).' },
        node: { type: 'string' },
      },
      required: ['ref_id'],
    },
  },
  {
    name: 'pc_screenshot',
    description:
      'Capture a screenshot of the PC monitor (or a specific window by title/app) and attach it directly to your vision context so you can see what is on screen. ' +
      'Use when pc_ui_snapshot omits canvas/game/custom UI or when the user asks you to look at their screen.',
    inputSchema: {
      type: 'object',
      properties: {
        window_title: { type: 'string', description: 'Optional window title substring to capture instead of full display.' },
        monitor: { type: 'number', description: '0-based monitor index (default 0 / primary).' },
        max_width: { type: 'number', description: 'Downscale width in pixels (default 1440 for fast vision).' },
        node: { type: 'string' },
      },
    },
  },
  {
    name: 'pc_mouse_click',
    description: 'Fallback coordinate mouse click/move/scroll on the user\'s PC screen (in screen pixels). Use pc_ui_click first whenever an accessibility ref exists.',
    inputSchema: {
      type: 'object',
      properties: {
        x: { type: 'number', description: 'Screen X coordinate.' },
        y: { type: 'number', description: 'Screen Y coordinate.' },
        button: { type: 'string', enum: ['left', 'right', 'middle'], description: 'Mouse button (default left).' },
        double_click: { type: 'boolean', description: 'Double click.' },
        node: { type: 'string' },
      },
      required: ['x', 'y'],
    },
  },
  {
    name: 'pc_key_press',
    description: 'Fallback physical keyboard typing or hotkey press on the active foreground window (SendInput/SendKeys on Windows, AppleScript/System Events on macOS).',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Literal text to type.' },
        keys: { type: 'string', description: 'Hotkey/key sequence (e.g. "Ctrl+s", "Cmd+s", "Alt+Tab", "Enter", "Win+d").' },
        node: { type: 'string' },
      },
    },
  },
  {
    name: 'pc_clipboard_read',
    description: 'Read current plain text from the user\'s clipboard.',
    inputSchema: {
      type: 'object',
      properties: {
        node: { type: 'string' },
      },
    },
  },
  {
    name: 'pc_clipboard_write',
    description: 'Copy text to the user\'s clipboard.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to place on the clipboard.' },
        node: { type: 'string' },
      },
      required: ['text'],
    },
  },
  {
    name: 'pc_open',
    description: 'Open a file, folder, or URL with the OS default application (ShellExecute/Start-Process on Windows, open on macOS, xdg-open on Linux).',
    inputSchema: {
      type: 'object',
      properties: {
        target: { type: 'string', description: 'File path, folder path, or URL (e.g. "https://...", "C:\\Users\\...\\report.pdf", "/Users/.../report.pdf").' },
        node: { type: 'string' },
      },
      required: ['target'],
    },
  },
  {
    name: 'pc_notify',
    description: 'Show a native desktop notification via the connected companion host (Persona Desktop / Persona Companion).',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Notification title.' },
        body: { type: 'string', description: 'Notification body text.' },
        node: { type: 'string' },
      },
      required: ['title', 'body'],
    },
  },
];

function normalizeOsFamily(os) {
  const s = String(os || '').trim().toLowerCase();
  if (s === 'darwin' || s === 'macos' || s === 'osx' || s === 'mac') return 'macos';
  if (s === 'win32' || s === 'windows' || s === 'win') return 'windows';
  if (s === 'linux') return 'linux';
  return s || 'desktop';
}

function formatOsLabel(os, osVersion, arch) {
  const family = normalizeOsFamily(os);
  const name = family === 'macos' ? 'macOS' : family === 'windows' ? 'Windows' : family === 'linux' ? 'Linux' : (os || 'Desktop');
  const detail = [osVersion, arch].filter(Boolean).join(' ').trim();
  return detail ? `${name} (${detail})` : name;
}

function resolveCliUserRole(api, userId) {
  const uid = String(userId || '').trim();
  if (!uid) return 'cli';
  const host = api?.getHostConfig?.() || api?._appContext?.config || {};
  if (host.webAuthUser && uid === String(host.webAuthUser).trim()) {
    return 'creator';
  }
  const dataDir = host.dataDir || process.env.PERSONA_DATA_DIR || process.env.SPORE_DATA_DIR || '/data';
  let users = null;
  try {
    const file = path.join(dataDir, 'webapp-users.json');
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(parsed)) users = parsed;
  } catch { /* absent/unreadable webapp-users.json */ }
  if (users) {
    const found = users.find(u => String(u?.username || '').trim() === uid);
    if (found) {
      const role = String(found.role || '').trim().toLowerCase();
      if (role === 'creator' || role === 'admin') return role;
      if (role === 'webapp') return 'webapp';
    }
    // webapp-users.json exists with registered accounts, and this username
    // is not a creator/admin: keep scoped as 'cli' (same-user only).
    if (users.length > 0) return 'cli';
  }
  // Single-operator instances without webAuthUser or webapp-users.json still
  // authenticate CLI clients via invite key or local token; keep 'cli' when
  // webAuthUser is configured so non-matching usernames stay scoped.
  return host.webAuthUser ? 'cli' : 'creator';
}

function buildCompanionPromptSection(hub, opts = {}) {
  const nodes = hub.listForContext({
    userId: opts.userId,
    userRole: opts.userRole,
  });
  if (!nodes.length) return null;

  const families = new Set(nodes.map(n => normalizeOsFamily(n.os)));
  const hasWindows = families.has('windows');
  const hasMac = families.has('macos');

  const lines = [
    '## Connected Desktop Companion (`pc_*` tools)',
    'The user has Computer Use enabled on their computer(s) and connected live over WebSocket. ' +
    'Normal tools (`exec`, `read_file`, etc.) still operate on the Persona Linux server/container; **`pc_*` tools operate directly on the user\'s computer** (even when the user is chatting remotely from phone, web, or Telegram).',
    '',
    'Connected machine(s):',
  ];
  for (const n of nodes) {
    const family = normalizeOsFamily(n.os);
    const osLabel = formatOsLabel(n.os, n.osVersion, n.arch);
    const a11yLabel = family === 'macos' ? 'macOS Accessibility' : (family === 'windows' ? 'UI Automation' : 'Accessibility');
    const hostApp = n.clientName
      ? `${n.clientName}${n.appVersion ? ` v${n.appVersion}` : ''}`
      : (n.appVersion ? `Persona Companion v${n.appVersion}` : 'Persona Companion');
    lines.push(
      `- **${n.hostname}** (nodeId: \`${n.nodeId}\`, OS: ${osLabel}, host: ${hostApp}, user: ${n.username || 'unknown'}, home: \`${n.homeDir || 'unknown'}\`, ` +
      `${a11yLabel}: ${n.agentDesktop ? 'ready (agent-desktop)' : 'fallback'}, state: ${n.paused ? 'PAUSED' : 'active / auto-allowed'})`
    );
  }

  let cliNote;
  if (hasWindows && hasMac) {
    cliNote = '`pc_exec` runs `cmd.exe` on Windows and `/bin/zsh` or `/bin/sh` on macOS; `pc_powershell` is Windows-native (only available on macOS if `pwsh` is installed).';
  } else if (hasMac) {
    cliNote = '`pc_exec` runs `/bin/zsh` or `/bin/sh` on macOS; `pc_powershell` is Windows-only unless PowerShell (`pwsh`) is installed.';
  } else if (hasWindows) {
    cliNote = '`pc_exec` runs `cmd.exe` on Windows; prefer `pc_powershell` for PowerShell pipelines, Win32/COM/WMI, and multiline Windows scripts.';
  } else {
    cliNote = '`pc_exec` runs the system shell (`/bin/sh`); `pc_powershell` requires `pwsh` if not on Windows.';
  }

  lines.push(
    '',
    'Control ladder (always pick the fastest reliable rung):',
    `1. **Files / CLI**: \`pc_read_file\`, \`pc_write_file\`, \`pc_edit_file\`, \`pc_list_dir\`, \`pc_grep\`, \`pc_glob\`, \`pc_exec\`${hasWindows ? ', `pc_powershell`' : ''}, \`pc_open\`, \`pc_apps\`, \`pc_windows\`. (${cliNote})`,
    '2. **GUI via Accessibility Tree**: `pc_ui_snapshot` → `pc_ui_click` / `pc_ui_type` / `pc_ui_press` / `pc_ui_scroll` (works via `agent-desktop` on native/Electron apps).',
    '3. **Vision Fallback**: `pc_screenshot` (attaches the image directly to your turn) + `pc_mouse_click` / `pc_key_press` for canvas/game/custom renderers.'
  );
  return lines.join('\n');
}

module.exports = function register(api) {
  const log = api.getLogger();
  const hub = new CompanionHub(log, {
    resolveUserRole: (userId) => resolveCliUserRole(api, userId),
  });

  // Expose hub for tests and cross-component inspection
  api._companionHub = hub;

  // ── WebSocket handlers (bare namespaced frames routed by gateways/web.js) ──
  api.registerWsHandler('companion:register', (ws, msg) => {
    const rec = hub.register(ws, msg);
    if (!rec) {
      try { ws.send(JSON.stringify({ type: 'companion:registered', ok: false, error: 'Authentication required' })); } catch {}
      return;
    }
    try {
      ws.send(JSON.stringify({
        type: 'companion:registered',
        ok: true,
        nodeId: rec.nodeId,
        hostname: rec.hostname,
        tools: [...rec.tools],
        paused: rec.paused,
        autoAllow: rec.autoAllow,
      }));
    } catch {}
  });

  api.registerWsHandler('companion:unregister', (ws, msg) => {
    const nodeId = ws?._companionNodeId || null;
    const reason = msg?.reason || 'Computer Use was turned off on the connected device.';
    const removed = hub.unregisterWs(ws, reason);
    try {
      ws.send(JSON.stringify({
        type: 'companion:unregistered',
        ok: true,
        removed,
        nodeId,
      }));
    } catch {}
  });

  api.registerWsHandler('companion:status', (ws, msg) => {
    const rec = hub.updateStatus(ws, msg);
    try {
      ws.send(JSON.stringify({
        type: 'companion:status_ack',
        ok: !!rec,
        nodeId: rec?.nodeId || null,
        paused: !!rec?.paused,
      }));
    } catch {}
  });

  api.registerWsHandler('companion:tool_ack', (ws, msg) => {
    hub.handleAck(ws, msg);
  });

  api.registerWsHandler('companion:tool_result', (ws, msg) => {
    hub.handleResult(ws, msg);
  });

  api.registerWsHandler('companion:panic', (ws, msg) => {
    const aborted = hub.abortAllForWs(ws, msg?.reason || 'Aborted by user panic hotkey (Ctrl+Shift+Esc).');
    hub.updateStatus(ws, { paused: msg?.pause === true });
    try {
      ws.send(JSON.stringify({ type: 'companion:panic_ack', ok: true, aborted }));
    } catch {}
  });

  // Clean up disconnected companion sockets
  api.registerLifecycleHook('wsClose', ({ ws }) => {
    hub.unregisterWs(ws);
  });

  // HTTP endpoint to inspect connected companion nodes (for UI/debugging)
  api.registerWebRoute('GET', '/nodes', (req, res, _parsed, auth) => {
    const ctx = { userId: auth?.user || auth?.username || null, userRole: auth?.role || 'creator' };
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, nodes: hub.publicSummary(ctx) }));
  });

  // Register every pc_* tool dynamically based on live companion connectivity
  for (const def of PC_TOOL_DEFS) {
    api.registerTool(def.name, {
      namespaced: false,
      description: def.description,
      inputSchema: def.inputSchema,
      available: (ctx) => hub.hasToolAvailable(def.name, ctx),
      execute: (input, ctx) => hub.executeTool(def.name, input, ctx),
    });
  }

  // Tell Persona about connected PCs in every turn where one is online
  api.registerPromptSection('*', 'Connected Desktop Companion', ({ opts }) => buildCompanionPromptSection(hub, opts));

  log.info(`[persona-companion] Plugin ready — ${PC_TOOL_DEFS.length} pc_* tools registered (dynamic per connected companion)`);
};

module.exports.CompanionHub = CompanionHub;
module.exports.PC_TOOL_DEFS = PC_TOOL_DEFS;
module.exports.buildCompanionPromptSection = buildCompanionPromptSection;
module.exports.resolveCliUserRole = resolveCliUserRole;
