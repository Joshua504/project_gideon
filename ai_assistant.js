/**
 * Local AI Assistant Engine (Ollama)
 * ==================================
 * Implements a tool-calling agentic loop backed by a local Ollama server.
 * Supports native Ollama `/api/chat` tool calling as well as a JSON prompt
 * fallback for models without native tool-calling support.
 *
 * Every tool execution is gated behind an explicit user approval callback.
 */

const fs = require('fs');
const path = require('path');
const http = require('http');
const https = require('https');
const os = require('os');
const { exec } = require('child_process');

const DEFAULT_OLLAMA_URL = 'http://127.0.0.1:11434';
const DEFAULT_MODEL = 'qwen2.5:7b';
const MAX_AGENT_STEPS = 10;
const MAX_OUTPUT_CHARS = 12000;
const REQUEST_TIMEOUT_MS = 120000;
const COMMAND_TIMEOUT_MS = 30000;

const SYSTEM_TOOLS = new Set([
  'run_command',
  'read_file',
  'write_file',
  'edit_file',
  'list_directory',
  'open_target',
  'clipboard',
]);

const MASCOT_TOOLS = new Set([
  'control_timer',
  'set_mascot_appearance',
  'manage_task_and_pocket',
]);

const TOOL_DEFINITIONS = [
  {
    type: 'function',
    function: {
      name: 'run_command',
      description: 'Execute a bash shell command on the user machine and return stdout/stderr/exitCode.',
      parameters: {
        type: 'object',
        properties: {
          command: { type: 'string', description: 'The shell command to run.' },
          cwd: { type: 'string', description: 'Optional working directory path.' },
        },
        required: ['command'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'read_file',
      description: 'Read text contents of a file on disk (optionally specifying 1-based line range).',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path (absolute or relative to working directory).' },
          start_line: { type: 'integer', description: 'Optional 1-based start line.' },
          end_line: { type: 'integer', description: 'Optional 1-based end line.' },
        },
        required: ['path'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'write_file',
      description: 'Create or overwrite a file with the given text content.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to write.' },
          content: { type: 'string', description: 'Full text content to write.' },
        },
        required: ['path', 'content'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'edit_file',
      description: 'Replace an exact target string in an existing file with replacement text.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'File path to modify.' },
          target: { type: 'string', description: 'Exact existing text to replace.' },
          replacement: { type: 'string', description: 'New text to insert instead.' },
        },
        required: ['path', 'target', 'replacement'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_directory',
      description: 'List files and subdirectories inside a directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Directory path (defaults to working directory).' },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'open_target',
      description: 'Open a URL in the default browser or open a local file/folder with the desktop handler.',
      parameters: {
        type: 'object',
        properties: {
          target: { type: 'string', description: 'URL (https://...) or local file/directory path.' },
        },
        required: ['target'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'clipboard',
      description: 'Read from or write text to the system clipboard.',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['read', 'write'], description: 'Clipboard action.' },
          text: { type: 'string', description: 'Text to copy when action is write.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'control_timer',
      description: 'Control the mascot Pomodoro, countdown timer, or daily alarm.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['start', 'pause', 'resume', 'reset', 'set_mode'],
            description: 'Timer action to perform.',
          },
          mode: { type: 'string', enum: ['pomodoro', 'countdown', 'alarm'] },
          minutes: { type: 'integer', description: 'Duration in minutes for countdown or focus.' },
          alarm_time: { type: 'string', description: 'HH:MM 24h alarm time.' },
          alarm_label: { type: 'string', description: 'Optional alarm note.' },
        },
        required: ['action'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_mascot_appearance',
      description: 'Change mascot shape, accessory, expression, size, or ambient focus audio.',
      parameters: {
        type: 'object',
        properties: {
          shape: {
            type: 'string',
            enum: ['ears', 'clover', 'splat', 'snowman', 'jelly', 'pillow', 'kite', 'topknot', 'ufo', 'hourglass', 'sub', 'cookie'],
          },
          accessory: {
            type: 'string',
            enum: ['none', 'sprout', 'crown', 'party', 'headphones', 'sunglasses', 'nightcap'],
          },
          expression: {
            type: 'string',
            enum: ['happy', 'wink', 'sleepy', 'surprised', 'dizzy', 'angry', 'sad'],
          },
          size: { type: 'string', enum: ['small', 'medium', 'large'] },
          ambient_sound: { type: 'string', enum: ['off', 'lofi', 'rain', 'brown'] },
        },
        required: [],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_task_and_pocket',
      description: 'Update the mascot pinned focus goal or clipboard pocket snippets.',
      parameters: {
        type: 'object',
        properties: {
          action: {
            type: 'string',
            enum: ['set_goal', 'complete_goal', 'clear_goal', 'add_pocket', 'clear_pocket'],
          },
          text: { type: 'string', description: 'Goal text or pocket snippet text.' },
        },
        required: ['action'],
      },
    },
  },
];

function normalizeBaseUrl(rawUrl) {
  const cleaned = String(rawUrl || DEFAULT_OLLAMA_URL).trim().replace(/\/+$/, '');
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
      return parsed.toString().replace(/\/+$/, '');
    }
  } catch (_err) {
    // Fall back to default URL
  }
  return DEFAULT_OLLAMA_URL;
}

function truncateText(text, maxLen = MAX_OUTPUT_CHARS) {
  const str = String(text || '');
  if (str.length <= maxLen) return str;
  return `${str.slice(0, maxLen)}\n...[truncated ${str.length - maxLen} chars]`;
}

function resolveUserPath(targetPath, baseDir) {
  const raw = String(targetPath || '').trim();
  const expanded = raw.startsWith('~')
    ? path.join(os.homedir(), raw.slice(1))
    : raw;
  if (!expanded) return baseDir;
  return path.isAbsolute(expanded) ? path.normalize(expanded) : path.resolve(baseDir, expanded);
}

/**
 * Performs a JSON HTTP(S) request with timeout and optional abort signal.
 */
function requestJson(urlString, { method = 'GET', body = null, timeoutMs = REQUEST_TIMEOUT_MS, signal = null } = {}) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(urlString);
    } catch (_e) {
      reject(new Error(`Invalid URL: ${urlString}`));
      return;
    }

    const transport = parsed.protocol === 'https:' ? https : http;
    const payload = body !== null ? JSON.stringify(body) : null;

    const req = transport.request(
      {
        hostname: parsed.hostname,
        port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: payload
          ? {
              'Content-Type': 'application/json',
              'Content-Length': Buffer.byteLength(payload),
            }
          : {},
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf-8');
          let json = null;
          try {
            json = raw ? JSON.parse(raw) : {};
          } catch (_err) {
            if (res.statusCode >= 400) {
              reject(new Error(`Ollama HTTP ${res.statusCode}: ${raw.slice(0, 300)}`));
              return;
            }
            reject(new Error(`Invalid JSON from Ollama: ${raw.slice(0, 200)}`));
            return;
          }

          if (res.statusCode >= 400) {
            const msg = json.error || json.message || raw || `HTTP ${res.statusCode}`;
            const err = new Error(msg);
            err.statusCode = res.statusCode;
            reject(err);
            return;
          }
          resolve(json);
        });
      }
    );

    const onAbort = () => {
      req.destroy(new Error('Task cancelled by user'));
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
        return;
      }
      signal.addEventListener('abort', onAbort, { once: true });
    }

    req.setTimeout(timeoutMs, () => {
      req.destroy(new Error(`Ollama request timed out after ${Math.round(timeoutMs / 1000)}s`));
    });

    req.on('error', (err) => {
      if (err.code === 'ECONNREFUSED') {
        reject(new Error(`Cannot reach Ollama at ${parsed.origin}. Start it with "ollama serve".`));
        return;
      }
      reject(err);
    });

    if (payload) {
      req.write(payload);
    }
    req.end();
  });
}

async function listModels(ollamaUrl) {
  const base = normalizeBaseUrl(ollamaUrl);
  try {
    const data = await requestJson(`${base}/api/tags`, { method: 'GET', timeoutMs: 5000 });
    const models = Array.isArray(data.models)
      ? data.models.map((m) => m.name || m.model).filter(Boolean)
      : [];
    return { ok: true, models, url: base };
  } catch (err) {
    return { ok: false, models: [], url: base, error: err.message };
  }
}

function buildSystemPrompt(context = {}, includeJsonToolInstructions = false) {
  const mascotName = context.mascotName || 'Otto';
  const cwd = context.workingDir || process.cwd();
  const appInfo = context.focusedApp && context.focusedApp.name
    ? `${context.focusedApp.name} (${context.focusedApp.category})`
    : 'unknown';

  const basePrompt = [
    `You are ${mascotName}, a helpful, concise desktop AI assistant living on the user's screen.`,
    'You comprehend user tasks, inspect the environment when needed, and carry out the task step by step using your tools.',
    'Important rules:',
    '- Always use tools to perform actions or inspect files/system state; never claim you ran a command or edited a file unless the tool succeeded.',
    '- The user will be asked to approve every tool call before it runs. Keep tool calls focused, minimal, and safe.',
    '- If a tool call is denied by the user, respect their decision and propose an alternative or stop cleanly.',
    '- Keep final replies clear, accurate, and concise so they fit nicely in a compact desktop companion panel.',
    '',
    'Current context:',
    `- OS: ${process.platform} (${os.arch()})`,
    `- Working directory: ${cwd}`,
    `- Home directory: ${os.homedir()}`,
    `- Active focused app: ${appInfo}`,
    `- Mascot timer status: ${context.timerStatus || 'idle'}`,
    `- Pinned focus goal: ${context.stickyGoal || '(none)'}`,
  ];

  if (includeJsonToolInstructions) {
    const toolSummaries = TOOL_DEFINITIONS.map((t) => {
      const fn = t.function;
      const props = Object.keys((fn.parameters && fn.parameters.properties) || {}).join(', ');
      return `- ${fn.name}(${props}): ${fn.description}`;
    }).join('\n');

    basePrompt.push(
      '',
      'To call a tool, respond ONLY with a single JSON code block in this exact format:',
      '```json',
      '{"tool": "tool_name", "arguments": {"key": "value"}}',
      '```',
      'Available tools:',
      toolSummaries,
      'If no tool is needed, reply normally in plain text.'
    );
  }

  return basePrompt.join('\n');
}

/**
 * Extracts fallback JSON tool calls from text when a model lacks native tool support.
 */
function parseFallbackToolCalls(content) {
  const text = String(content || '').trim();
  if (!text) return [];

  const candidates = [];
  const fencedRegex = /```(?:json)?\s*([\s\S]*?)```/gi;
  let match;
  while ((match = fencedRegex.exec(text)) !== null) {
    candidates.push(match[1].trim());
  }

  const tagMatch = text.match(/<tool_call>\s*([\s\S]*?)\s*<\/tool_call>/i);
  if (tagMatch) {
    candidates.push(tagMatch[1].trim());
  }

  if (candidates.length === 0 && text.startsWith('{') && text.endsWith('}')) {
    candidates.push(text);
  }

  const parsedCalls = [];
  for (const raw of candidates) {
    try {
      const obj = JSON.parse(raw);
      const list = Array.isArray(obj) ? obj : [obj];
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const name = item.tool || item.name || (item.function && item.function.name);
        const args = item.arguments || item.args || (item.function && item.function.arguments) || {};
        if (typeof name === 'string' && (SYSTEM_TOOLS.has(name) || MASCOT_TOOLS.has(name))) {
          parsedCalls.push({
            name,
            arguments: typeof args === 'string' ? safeJsonParse(args, {}) : args,
          });
        }
      }
    } catch (_err) {
      // Not valid JSON tool call
    }
  }
  return parsedCalls;
}

function safeJsonParse(str, fallback = {}) {
  try {
    return JSON.parse(str);
  } catch (_e) {
    return fallback;
  }
}

function normalizeNativeToolCalls(rawCalls) {
  if (!Array.isArray(rawCalls)) return [];
  return rawCalls
    .map((call, idx) => {
      const fn = call && call.function ? call.function : call;
      if (!fn || !fn.name) return null;
      const rawArgs = fn.arguments;
      const parsedArgs =
        typeof rawArgs === 'string'
          ? safeJsonParse(rawArgs, {})
          : rawArgs && typeof rawArgs === 'object'
            ? rawArgs
            : {};
      return {
        id: call.id || `call_${Date.now()}_${idx}`,
        name: fn.name,
        arguments: parsedArgs,
      };
    })
    .filter(Boolean);
}

/**
 * Formats a human-readable confirmation card payload for the UI.
 */
function formatActionPreview(toolName, args = {}, workingDir = process.cwd()) {
  const preview = {
    toolName,
    arguments: args,
    category: SYSTEM_TOOLS.has(toolName) ? 'system' : 'mascot',
    title: toolName,
    detail: '',
    risk: 'medium',
  };

  switch (toolName) {
    case 'run_command':
      preview.title = 'Run Shell Command';
      preview.detail = `${args.command || ''}${args.cwd ? `\n(in ${args.cwd})` : `\n(in ${workingDir})`}`;
      preview.risk = 'high';
      break;
    case 'write_file': {
      const content = String(args.content || '');
      const snippet = content.length > 280 ? `${content.slice(0, 280)}...` : content;
      preview.title = 'Write File';
      preview.detail = `${args.path || ''}\n\n${snippet}`;
      preview.risk = 'high';
      break;
    }
    case 'edit_file':
      preview.title = 'Edit File';
      preview.detail = `${args.path || ''}\nReplace:\n${String(args.target || '').slice(0, 140)}\nWith:\n${String(args.replacement || '').slice(0, 140)}`;
      preview.risk = 'high';
      break;
    case 'read_file':
      preview.title = 'Read File';
      preview.detail = String(args.path || '');
      preview.risk = 'low';
      break;
    case 'list_directory':
      preview.title = 'List Directory';
      preview.detail = String(args.path || workingDir);
      preview.risk = 'low';
      break;
    case 'open_target':
      preview.title = 'Open URL / File';
      preview.detail = String(args.target || '');
      preview.risk = 'medium';
      break;
    case 'clipboard':
      preview.title = args.action === 'write' ? 'Copy to Clipboard' : 'Read Clipboard';
      preview.detail = args.action === 'write' ? String(args.text || '').slice(0, 200) : 'Read current clipboard text';
      preview.risk = 'low';
      break;
    case 'control_timer':
      preview.title = 'Control Mascot Timer';
      preview.detail = JSON.stringify(args);
      preview.risk = 'low';
      break;
    case 'set_mascot_appearance':
      preview.title = 'Change Mascot Appearance';
      preview.detail = JSON.stringify(args);
      preview.risk = 'low';
      break;
    case 'manage_task_and_pocket':
      preview.title = 'Update Goal / Pocket';
      preview.detail = JSON.stringify(args);
      preview.risk = 'low';
      break;
    default:
      preview.detail = JSON.stringify(args);
      break;
  }
  return preview;
}

/**
 * Executes a system-level tool in the main process.
 */
async function executeSystemTool(toolName, args = {}, workingDir = process.cwd(), hostDeps = {}) {
  const baseDir = workingDir && fs.existsSync(workingDir) ? workingDir : process.cwd();

  switch (toolName) {
    case 'run_command': {
      const command = String(args.command || '').trim();
      if (!command) return { ok: false, error: 'Missing command' };
      const cwd = args.cwd ? resolveUserPath(args.cwd, baseDir) : baseDir;
      return new Promise((resolve) => {
        exec(
          command,
          {
            cwd,
            shell: '/bin/bash',
            timeout: COMMAND_TIMEOUT_MS,
            maxBuffer: 1024 * 1024,
          },
          (error, stdout, stderr) => {
            resolve({
              ok: !error,
              exitCode: error && typeof error.code === 'number' ? error.code : 0,
              cwd,
              stdout: truncateText(stdout),
              stderr: truncateText(stderr),
              error: error ? error.message : undefined,
            });
          }
        );
      });
    }

    case 'read_file': {
      const targetPath = resolveUserPath(args.path, baseDir);
      if (!fs.existsSync(targetPath)) {
        return { ok: false, error: `File not found: ${targetPath}` };
      }
      const stat = fs.statSync(targetPath);
      if (stat.isDirectory()) {
        return { ok: false, error: `Path is a directory: ${targetPath}` };
      }
      const raw = fs.readFileSync(targetPath, 'utf-8');
      const lines = raw.split('\n');
      const start = Math.max(1, parseInt(args.start_line, 10) || 1);
      const end = Math.min(lines.length, parseInt(args.end_line, 10) || lines.length);
      const slice = lines.slice(start - 1, end).join('\n');
      return {
        ok: true,
        path: targetPath,
        totalLines: lines.length,
        startLine: start,
        endLine: end,
        content: truncateText(slice),
      };
    }

    case 'write_file': {
      const targetPath = resolveUserPath(args.path, baseDir);
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const content = String(args.content ?? '');
      fs.writeFileSync(targetPath, content, 'utf-8');
      return {
        ok: true,
        path: targetPath,
        bytesWritten: Buffer.byteLength(content, 'utf-8'),
      };
    }

    case 'edit_file': {
      const targetPath = resolveUserPath(args.path, baseDir);
      if (!fs.existsSync(targetPath)) {
        return { ok: false, error: `File not found: ${targetPath}` };
      }
      const existing = fs.readFileSync(targetPath, 'utf-8');
      const target = String(args.target || '');
      if (!target || !existing.includes(target)) {
        return { ok: false, error: 'Target text not found in file' };
      }
      const updated = existing.replace(target, String(args.replacement ?? ''));
      fs.writeFileSync(targetPath, updated, 'utf-8');
      return { ok: true, path: targetPath };
    }

    case 'list_directory': {
      const dirPath = resolveUserPath(args.path || '.', baseDir);
      if (!fs.existsSync(dirPath)) {
        return { ok: false, error: `Directory not found: ${dirPath}` };
      }
      const entries = fs.readdirSync(dirPath, { withFileTypes: true }).slice(0, 120);
      return {
        ok: true,
        path: dirPath,
        entries: entries.map((e) => ({
          name: e.name,
          type: e.isDirectory() ? 'dir' : 'file',
        })),
      };
    }

    case 'open_target': {
      const target = String(args.target || '').trim();
      if (!target) return { ok: false, error: 'Missing target' };
      if (/^https?:\/\//i.test(target)) {
        if (hostDeps.openExternal) {
          await hostDeps.openExternal(target);
          return { ok: true, opened: target };
        }
        return { ok: false, error: 'openExternal unavailable' };
      }
      const resolved = resolveUserPath(target, baseDir);
      if (hostDeps.openPath) {
        const errStr = await hostDeps.openPath(resolved);
        return errStr ? { ok: false, error: errStr } : { ok: true, opened: resolved };
      }
      return { ok: false, error: 'openPath unavailable' };
    }

    case 'clipboard': {
      if (args.action === 'write') {
        const text = String(args.text || '');
        if (hostDeps.writeClipboard) {
          hostDeps.writeClipboard(text);
          return { ok: true, action: 'write', length: text.length };
        }
        return { ok: false, error: 'Clipboard write unavailable' };
      }
      if (hostDeps.readClipboard) {
        return { ok: true, action: 'read', text: truncateText(hostDeps.readClipboard(), 4000) };
      }
      return { ok: false, error: 'Clipboard read unavailable' };
    }

    default:
      return { ok: false, error: `Unknown system tool: ${toolName}` };
  }
}

/**
 * Manages conversation state and agentic execution for the mascot assistant.
 */
class AssistantSession {
  constructor() {
    this.messages = [];
    this.running = false;
    this.abortController = null;
    this.supportsNativeTools = new Map(); // modelName -> boolean
  }

  reset() {
    this.cancel();
    this.messages = [];
  }

  cancel() {
    if (this.abortController) {
      this.abortController.abort();
      this.abortController = null;
    }
    this.running = false;
  }

  async callOllamaChat({ ollamaUrl, model, messages, useTools, signal }) {
    const base = normalizeBaseUrl(ollamaUrl);
    const body = {
      model,
      messages,
      stream: false,
    };
    if (useTools) {
      body.tools = TOOL_DEFINITIONS;
    }

    return requestJson(`${base}/api/chat`, {
      method: 'POST',
      body,
      timeoutMs: REQUEST_TIMEOUT_MS,
      signal,
    });
  }

  async runTask({
    userText,
    ollamaUrl = DEFAULT_OLLAMA_URL,
    model = DEFAULT_MODEL,
    workingDir = process.cwd(),
    context = {},
    hostDeps = {},
    onEvent = () => {},
    requestApproval,
    executeMascotTool,
  }) {
    if (this.running) {
      throw new Error('Assistant is already working on a task.');
    }

    const prompt = String(userText || '').trim();
    if (!prompt) {
      throw new Error('Task cannot be empty.');
    }

    this.running = true;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;

    this.messages.push({ role: 'user', content: prompt });
    // Keep conversation bounded so local models stay fast
    if (this.messages.length > 24) {
      this.messages = this.messages.slice(-24);
    }

    try {
      let steps = 0;
      while (steps < MAX_AGENT_STEPS) {
        if (signal.aborted) {
          throw new Error('Task cancelled by user');
        }
        steps += 1;

        const knownSupport = this.supportsNativeTools.get(model);
        let useNativeTools = knownSupport !== false;
        let systemPrompt = buildSystemPrompt({ ...context, workingDir }, !useNativeTools);

        onEvent({ type: 'thinking', step: steps, model });

        let response;
        try {
          response = await this.callOllamaChat({
            ollamaUrl,
            model,
            messages: [{ role: 'system', content: systemPrompt }, ...this.messages],
            useTools: useNativeTools,
            signal,
          });
          if (useNativeTools) {
            this.supportsNativeTools.set(model, true);
          }
        } catch (err) {
          const msg = String(err.message || '').toLowerCase();
          if (useNativeTools && (msg.includes('does not support tools') || msg.includes('tool'))) {
            this.supportsNativeTools.set(model, false);
            useNativeTools = false;
            systemPrompt = buildSystemPrompt({ ...context, workingDir }, true);
            response = await this.callOllamaChat({
              ollamaUrl,
              model,
              messages: [{ role: 'system', content: systemPrompt }, ...this.messages],
              useTools: false,
              signal,
            });
          } else {
            throw err;
          }
        }

        const assistantMsg = (response && response.message) || {};
        const content = String(assistantMsg.content || '').trim();
        let toolCalls = normalizeNativeToolCalls(assistantMsg.tool_calls);

        if (toolCalls.length === 0 && !useNativeTools) {
          toolCalls = parseFallbackToolCalls(content).map((c, idx) => ({
            id: `fallback_${Date.now()}_${idx}`,
            name: c.name,
            arguments: c.arguments || {},
          }));
        }

        // Preserve assistant message in history
        this.messages.push({
          role: 'assistant',
          content,
          ...(assistantMsg.tool_calls ? { tool_calls: assistantMsg.tool_calls } : {}),
        });

        if (toolCalls.length === 0) {
          onEvent({ type: 'reply', content, steps });
          return { ok: true, reply: content, steps };
        }

        // Execute each proposed tool ONLY after explicit user approval
        for (const call of toolCalls) {
          if (signal.aborted) {
            throw new Error('Task cancelled by user');
          }

          const preview = formatActionPreview(call.name, call.arguments, workingDir);
          const approved = await requestApproval({
            id: call.id,
            ...preview,
          });

          if (signal.aborted) {
            throw new Error('Task cancelled by user');
          }

          let toolResult;
          if (!approved) {
            toolResult = {
              ok: false,
              denied_by_user: true,
              message: 'User declined to execute this action.',
            };
            onEvent({
              type: 'tool-result',
              id: call.id,
              toolName: call.name,
              approved: false,
              result: toolResult,
            });
          } else {
            onEvent({
              type: 'executing',
              id: call.id,
              toolName: call.name,
            });

            try {
              if (SYSTEM_TOOLS.has(call.name)) {
                toolResult = await executeSystemTool(call.name, call.arguments, workingDir, hostDeps);
              } else if (MASCOT_TOOLS.has(call.name) && typeof executeMascotTool === 'function') {
                toolResult = await executeMascotTool(call.name, call.arguments);
              } else {
                toolResult = { ok: false, error: `Unsupported tool: ${call.name}` };
              }
            } catch (execErr) {
              toolResult = { ok: false, error: execErr.message };
            }

            onEvent({
              type: 'tool-result',
              id: call.id,
              toolName: call.name,
              approved: true,
              result: toolResult,
            });
          }

          this.messages.push({
            role: 'tool',
            content: JSON.stringify(toolResult),
            ...(call.name ? { name: call.name } : {}),
          });
        }
      }

      const maxMsg = 'Reached the maximum number of steps for this task. Let me know if you want me to continue!';
      this.messages.push({ role: 'assistant', content: maxMsg });
      onEvent({ type: 'reply', content: maxMsg, steps: MAX_AGENT_STEPS });
      return { ok: true, reply: maxMsg, steps: MAX_AGENT_STEPS };
    } finally {
      this.running = false;
      this.abortController = null;
    }
  }
}

module.exports = {
  DEFAULT_OLLAMA_URL,
  DEFAULT_MODEL,
  TOOL_DEFINITIONS,
  SYSTEM_TOOLS,
  MASCOT_TOOLS,
  AssistantSession,
  normalizeBaseUrl,
  listModels,
  parseFallbackToolCalls,
  formatActionPreview,
  executeSystemTool,
};
