#!/usr/bin/env node
/**
 * codex-dsh-bridge — MCP stdio server that lets Codex drive DeepSeek Harness.
 *
 * Speaks the Model Context Protocol over stdin/stdout (one JSON object per
 * line) and proxies calls to a local `dsh-codex-bridge` DSH Host plugin, which
 * runs real DSH sessions. Discovery order:
 *
 *   1. DSH_CODEX_BRIDGE_URL + DSH_CODEX_BRIDGE_TOKEN environment variables
 *   2. DSH_CODEX_BRIDGE_FILE (JSON with {url, token})
 *   3. ~/.dsh/codex-bridge.json
 *   4. ~/.dsh-next/codex-bridge.json
 *
 * No third-party dependencies; Node.js >= 18 (fetch, AbortSignal.timeout).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';

const SERVER_NAME = 'dsh-codex-bridge';
const SERVER_VERSION = '1.1.0';
const PROTOCOL_VERSION = '2025-06-18';
const DEBUG = process.env.DSH_CODEX_BRIDGE_DEBUG === '1';

function log(message) {
  if (DEBUG) process.stderr.write(`[${SERVER_NAME}] ${message}\n`);
}

//#region bridge discovery and HTTP

const DISCOVERY_CANDIDATES = () => {
  const files = [];
  if (process.env.DSH_CODEX_BRIDGE_FILE) files.push(process.env.DSH_CODEX_BRIDGE_FILE);
  files.push(path.join(os.homedir(), '.dsh', 'codex-bridge.json'));
  files.push(path.join(os.homedir(), '.dsh-next', 'codex-bridge.json'));
  return files;
};

function readDiscoveryFile(file) {
  try {
    const stats = fs.statSync(file);
    if (!stats.isFile()) return undefined;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (typeof parsed?.url !== 'string' || typeof parsed?.token !== 'string') return undefined;
    return { url: parsed.url.replace(/\/+$/, ''), token: parsed.token, source: file, mtimeMs: stats.mtimeMs };
  } catch (error) {
    if (error?.code !== 'ENOENT') log(`cannot read discovery file ${file}: ${error?.message ?? error}`);
    return undefined;
  }
}

function discoverBridge() {
  if (process.env.DSH_CODEX_BRIDGE_URL && process.env.DSH_CODEX_BRIDGE_TOKEN) {
    return {
      url: process.env.DSH_CODEX_BRIDGE_URL.replace(/\/+$/, ''),
      token: process.env.DSH_CODEX_BRIDGE_TOKEN,
      source: 'environment',
      mtimeMs: 0,
    };
  }
  for (const file of DISCOVERY_CANDIDATES()) {
    const found = readDiscoveryFile(file);
    if (found !== undefined) return found;
  }
  return undefined;
}

let cachedBridge;

function currentBridge({ refresh = false } = {}) {
  if (refresh || cachedBridge === undefined) {
    cachedBridge = discoverBridge();
  }
  return cachedBridge;
}

function missingBridgeError() {
  return new Error(
    'DSH bridge not reachable: no discovery file was found. Start DSH (the "dsh-codex-bridge" Host plugin must be installed and enabled) so it writes ~/.dsh/codex-bridge.json, or set DSH_CODEX_BRIDGE_URL and DSH_CODEX_BRIDGE_TOKEN.',
  );
}

async function bridgeRequest(method, pathname, { body, timeoutMs = 30_000, retry = true } = {}) {
  const bridge = currentBridge();
  if (bridge === undefined) throw missingBridgeError();
  const url = new URL(pathname, bridge.url);
  const init = {
    method,
    headers: {
      authorization: `Bearer ${bridge.token}`,
      accept: 'application/json',
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
    },
    signal: AbortSignal.timeout(timeoutMs),
  };
  if (body !== undefined) init.body = JSON.stringify(body);

  let response;
  try {
    response = await fetch(url, init);
  } catch (error) {
    // The DSH host may have restarted on a different port: rediscover once.
    if (retry) {
      cachedBridge = discoverBridge();
      if (cachedBridge !== undefined) return bridgeRequest(method, pathname, { body, timeoutMs, retry: false });
    }
    throw new Error(`cannot reach DSH bridge at ${bridge.url}: ${error?.message ?? error}`);
  }

  const text = await response.text();
  let payload;
  try {
    payload = text.length === 0 ? {} : JSON.parse(text);
  } catch {
    payload = { ok: false, error: text.slice(0, 2000) };
  }
  if (!response.ok || payload.ok === false) {
    const detail = payload?.error ?? `HTTP ${response.status}`;
    if (response.status === 401) throw new Error('DSH bridge rejected the token (the discovery file may be stale; restart DSH or re-run the installer).');
    throw new Error(`DSH bridge ${method} ${pathname} failed: ${detail}`);
  }
  return payload;
}

//#endregion

//#region formatting helpers

const TERMINAL_STATES = new Set(['completed', 'error', 'cancelled', 'interrupted']);

function shorten(value, limit) {
  if (typeof value !== 'string') return value;
  if (value.length <= limit) return value;
  return `${value.slice(0, limit)}\n… [truncated ${value.length - limit} chars]`;
}

function formatSeconds(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms)) return 'n/a';
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTask(task, { maxChars = 12_000, includeTools = true } = {}) {  const lines = [];
  const state = String(task.state ?? 'unknown');
  lines.push(`DSH task ${task.task_id} — ${state}${task.error ? ` (${String(task.error).slice(0, 600)})` : ''}`);
  lines.push(`session: ${task.session_id}`);
  lines.push(`cwd: ${task.cwd}`);
  const facts = [];
  if (task.duration_ms !== null && task.duration_ms !== undefined) facts.push(`took ${formatSeconds(task.duration_ms)}`);
  if (typeof task.turns === 'number' && task.turns > 0) facts.push(`turns ${task.turns}`);
  if (typeof task.tool_call_count === 'number') facts.push(`tool calls ${task.tool_call_count}`);
  facts.push(`live in DSH: ${task.live === true ? 'yes' : 'no'}`);
  lines.push(facts.join(' · '));
  if (Array.isArray(task.pending_tool) && task.pending_tool.length > 0) {
    lines.push(`in-flight tool(s): ${task.pending_tool.join(', ')}`);
  }
  if (task.waiting_for_approval) {
    lines.push(`⚠ waiting for a DSH approval prompt: ${task.waiting_for_approval.tool} (blocked ${formatSeconds(task.waiting_for_approval.since_ms)}). Approve it in the DSH GUI, or start the task with auto_approve: true.`);
  }
  if (state === 'running' || state === 'starting') {
    lines.push('still running: call dsh_task with this task_id (wait: true) to block for the result, or dsh_cancel_task to stop it.');
  }
  const text = typeof task.text === 'string' && task.text.trim().length > 0 ? task.text.trim() : '';
  if (text.length > 0) {
    lines.push('');
    lines.push('--- assistant output ---');
    lines.push(shorten(text, maxChars));
  } else if (TERMINAL_STATES.has(state)) {
    lines.push('');
    lines.push('(no assistant text was produced)');
  }
  if (includeTools && Array.isArray(task.tool_calls) && task.tool_calls.length > 0) {
    lines.push('');
    lines.push('--- tool trail ---');
    for (const call of task.tool_calls.slice(-20)) {
      const bullet = `- ${call.name}${call.failed === true ? ' FAILED' : call.failed === false ? ' ok' : ''}${call.duration_ms ? ` (${formatSeconds(call.duration_ms)})` : ''}`;
      lines.push(bullet);
      if (call.args_preview) lines.push(`  args: ${shorten(call.args_preview, 300)}`);
      if (call.result_preview) lines.push(`  result: ${shorten(call.result_preview, 400)}`);
    }
  }
  return lines.join('\n');
}

function formatAgo(ts) {
  if (typeof ts !== 'number' || ts <= 0) return 'unknown';
  const diff = Date.now() - ts;
  if (diff < 0) return 'just now';
  if (diff < 60_000) return `${Math.round(diff / 1000)}s ago`;
  if (diff < 3_600_000) return `${Math.round(diff / 60_000)}m ago`;
  return `${Math.round(diff / 3_600_000)}h ago`;
}

function formatSessionList(sessions) {
  if (!Array.isArray(sessions) || sessions.length === 0) return 'No DSH sessions match that query.';
  return sessions.map((session) => {
    const facts = [];
    if (typeof session.turns === 'number' && session.turns > 0) facts.push(`turns ${session.turns}`);
    if (typeof session.tool_calls === 'number' && session.tool_calls > 0) facts.push(`tools ${session.tool_calls}`);
    if (session.waiting_for_approval) facts.push('WAITING FOR APPROVAL');
    if (session.error) facts.push('error');
    const title = session.title ?? (session.origin === 'bridge' ? 'bridge task' : 'untitled');
    return `- ${session.session_id} [${session.state}] ${title} — ${session.cwd ?? 'no cwd'}`
      + `${facts.length > 0 ? ` · ${facts.join(' · ')}` : ''}`
      + ` · updated ${formatAgo(session.updated_at)}`
      + `${session.task_id ? ` · task ${session.task_id}` : ''}`;
  }).join('\n');
}

function formatSession(session, { maxChars = 12_000 } = {}) {
  const lines = [];
  const state = String(session.state ?? 'unknown');
  const title = session.title ?? (session.origin === 'bridge' ? 'bridge task' : 'untitled session');
  lines.push(`DSH session ${session.session_id} — ${state}${state === 'running' ? ' (live turn in progress)' : ''} — ${title}`);
  lines.push(`origin: ${session.origin ?? 'external'}${session.task_id ? ` · bridge task ${session.task_id}` : ''}`);
  lines.push(`cwd: ${session.cwd ?? 'unknown'}`);
  const facts = [];
  if (typeof session.turns === 'number') facts.push(`turns ${session.turns}`);
  if (typeof session.tool_calls === 'number') facts.push(`tool calls ${session.tool_calls}${session.failed_tool_calls ? ` (${session.failed_tool_calls} failed)` : ''}`);
  if (typeof session.approvals === 'number' && session.approvals > 0) facts.push(`approvals ${session.approvals}`);
  if (typeof session.user_messages === 'number' && session.user_messages > 0) facts.push(`user messages ${session.user_messages}`);
  if (session.last_event) facts.push(`last event ${session.last_event} at ${new Date(session.last_event_at ?? Date.now()).toLocaleTimeString()}`);
  if (facts.length > 0) lines.push(facts.join(' · '));
  if (Array.isArray(session.pending_tools) && session.pending_tools.length > 0) {
    lines.push(`in-flight tool(s): ${session.pending_tools.map((item) => item.name).join(', ')}`);
  }
  if (session.waiting_for_approval) {
    lines.push(`⚠ waiting for a DSH approval prompt: ${session.waiting_for_approval.tool ?? 'tool'}. Approve it in the DSH GUI, or continue with auto_approve: true.`);
  }
  if (session.error) lines.push(`error: ${String(session.error).slice(0, 600)}`);
  if (state === 'running') {
    lines.push(`still running: call dsh_session {session_id: "${session.session_id}", wait: true} to block for the result, or dsh_session_events to peek at progress, dsh_cancel_session to stop it.`);
  } else if (session.origin === 'bridge') {
    lines.push(`finished: the full bridge task record is available via dsh_task {task_id: "${session.task_id}"}.`);
  } else {
    lines.push('external session: you can continue it with dsh_send_task {session_id: "..."} or watch it with dsh_session/dsh_session_events.');
  }
  const text = typeof session.final_text === 'string' && session.final_text.trim().length > 0
    ? session.final_text.trim()
    : (typeof session.text === 'string' ? session.text.trim() : '');
  if (text.length > 0) {
    lines.push('');
    lines.push('--- assistant output ---');
    lines.push(shorten(text, maxChars));
  }
  if (Array.isArray(session.recent_events) && session.recent_events.length > 0) {
    lines.push('');
    lines.push('--- recent events (oldest first) ---');
    for (const event of session.recent_events) {
      const at = event.at ? new Date(event.at).toLocaleTimeString() : '';
      const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
      const bits = [detail.name, detail.reason, detail.turn !== undefined ? `turn ${detail.turn}` : '', detail.failed ? 'FAILED' : '', detail.preview].filter(Boolean);
      lines.push(`- ${at} ${event.type}${bits.length > 0 ? ` · ${bits.join(' · ')}` : ''}`);
    }
  }
  return lines.join('\n');
}

function asTextResult(text, isError = false) {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

function requireString(args, key) {
  const value = args?.[key];
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`"${key}" is required and must be a non-empty string`);
  }
  return value;
}

function optionalInt(args, key, fallback, min, max) {
  const raw = args?.[key];
  if (raw === undefined || raw === null) return fallback;
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new Error(`"${key}" must be a number`);
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

//#endregion

//#region tool catalogue

const TOOLS = [
  {
    name: 'dsh_run_task',
    description:
      'Hand a task to DeepSeek Harness (DSH) and wait for the result. DSH runs it as a real persisted session in the DSH desktop app: full tool access, visible in the DSH GUI. Returns assistant text plus the tool trail. For long work prefer dsh_send_task and poll with dsh_task.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The complete task/instruction for the DSH agent.' },
        cwd: { type: 'string', description: 'Absolute working directory for the DSH session (defaults to the DSH default workspace).' },
        title: { type: 'string', description: 'Short label for the task card.' },
        session_id: { type: 'string', description: 'Reuse an existing DSH session id instead of starting a new one.' },
        auto_approve: {
          type: 'boolean',
          description: 'Answer DSH approval prompts with "allowed-once" for this task (needed for fully unattended runs). Default follows the DSH bridge configuration.',
        },
        model: { type: 'string', description: 'Model route as "provider/model" (optional; defaults to the DSH default model).' },
        reasoning_effort: { type: 'string', description: 'Reasoning effort override (optional).' },
        timeout_seconds: { type: 'integer', minimum: 10, maximum: 900, description: 'How long to wait for completion (default 600). Timeout does not cancel the DSH run.' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Cap on assistant text included in the response (default 12000).' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'dsh_send_task',
    description:
      'Start a DSH task without waiting. Returns the task_id and session_id immediately; poll with dsh_task, follow up with dsh_continue_task, stop it with dsh_cancel_task. Use this for work that takes minutes.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The complete task/instruction for the DSH agent.' },
        cwd: { type: 'string', description: 'Absolute working directory for the DSH session.' },
        title: { type: 'string', description: 'Short label for the task card.' },
        session_id: { type: 'string', description: 'Reuse an existing DSH session id instead of starting a new one.' },
        auto_approve: { type: 'boolean', description: 'Answer DSH approval prompts with "allowed-once" for this task.' },
        model: { type: 'string', description: 'Model route as "provider/model".' },
        reasoning_effort: { type: 'string', description: 'Reasoning effort override.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'dsh_task',
    description:
      'Read one DSH task: state, assistant text, tool trail, duration. With wait: true (default) blocks until the task reaches a terminal state or the timeout elapses, so you can poll for the result of a background task.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task id returned by dsh_run_task / dsh_send_task / dsh_continue_task.' },
        wait: { type: 'boolean', description: 'Block until terminal unless the timeout elapses (default true).' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Maximum wait (default 120).' },
        include_tools: { type: 'boolean', description: 'Include the tool trail (default true).' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Cap on assistant text (default 12000).' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'dsh_task_list',
    description: 'List recent DSH tasks started through this bridge with their states and short titles.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum tasks to list (default 10).' },
      },
    },
  },
  {
    name: 'dsh_continue_task',
    description:
      'Send a follow-up prompt to the same DSH session as an earlier task, keeping its context, files, and history. Waits for the new turn by default.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'The task whose session should continue.' },
        prompt: { type: 'string', description: 'The follow-up instruction.' },
        auto_approve: { type: 'boolean', description: 'Answer DSH approval prompts with "allowed-once".' },
        timeout_seconds: { type: 'integer', minimum: 10, maximum: 900, description: 'How long to wait (default 600).' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Cap on assistant text (default 12000).' },
      },
      required: ['task_id', 'prompt'],
    },
  },
  {
    name: 'dsh_cancel_task',
    description: 'Cancel a running DSH task (its session is kept and can be resumed later).',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task to cancel.' },
        reason: { type: 'string', description: 'Why the task is being cancelled.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'dsh_sessions',
    description:
      'List DSH sessions — including sessions the user started directly in the DSH desktop app, not only tasks sent through this bridge. Each row shows live state, title, cwd, turn/tool counters and last activity. Use dsh_session to read one in full, dsh_session_events for the live event tail, dsh_cancel_session to stop it, or dsh_send_task with its session_id to continue it.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Only sessions for this absolute directory.' },
        running: { type: 'boolean', description: 'Only sessions with a live turn right now.' },
        include_text: { type: 'boolean', description: 'Include the latest assistant text for every session (default false).' },
        tail: { type: 'integer', minimum: 0, maximum: 100, description: 'Include this many recent events per session (default 0).' },
        limit: { type: 'integer', minimum: 1, maximum: 100, description: 'Maximum sessions to list (default 20).' },
      },
    },
  },
  {
    name: 'dsh_session',
    description:
      'Read one DSH session (GUI-started or bridge-started): state, title, cwd, per-session turn/tool/approval counters, in-flight tools, error, latest assistant text and recent events. With wait: true (default) it blocks while the session has a live turn, then returns the finished result — this is how you watch a task the user started in the DSH desktop app.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'DSH session id, e.g. from dsh_sessions or dsh_status.' },
        wait: { type: 'boolean', description: 'Block until the session is idle (default true).' },
        timeout_seconds: { type: 'integer', minimum: 1, maximum: 900, description: 'Maximum wait (default 300).' },
        include_text: { type: 'boolean', description: 'Include assistant text (default true).' },
        tail: { type: 'integer', minimum: 0, maximum: 200, description: 'Recent events to include (default 20).' },
        max_chars: { type: 'integer', minimum: 1000, maximum: 200000, description: 'Cap on assistant text (default 12000).' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'dsh_session_events',
    description:
      'Return only the recent event tail of a DSH session (turn starts/ends, tool calls/results, approvals, errors) without assistant text. Cheap way to see live progress of a background task: call it repeatedly.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'DSH session id.' },
        tail: { type: 'integer', minimum: 1, maximum: 200, description: 'Number of recent events (default 40).' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'dsh_cancel_session',
    description: 'Cancel the live turn of any DSH session running in this DSH process (GUI-started or bridge-started). The session and its history are kept.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'DSH session id to cancel.' },
      },
      required: ['session_id'],
    },
  },
  {
    name: 'dsh_status',
    description: 'Report DSH bridge health, live DSH agents, task counters, and the default model.',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'dsh_health',
    description: 'Quick liveness check of the DSH bridge (no arguments).',
    inputSchema: { type: 'object', properties: {} },
  },
];

//#endregion

//#region tool implementations

async function callTool(name, args) {
  switch (name) {
    case 'dsh_run_task': {
      const prompt = requireString(args, 'prompt');
      const timeout = optionalInt(args, 'timeout_seconds', 600, 10, 900);
      const body = {
        prompt,
        ...(typeof args?.cwd === 'string' ? { cwd: args.cwd } : {}),
        ...(typeof args?.title === 'string' ? { title: args.title } : {}),
        ...(typeof args?.session_id === 'string' ? { session_id: args.session_id } : {}),
        ...(typeof args?.auto_approve === 'boolean' ? { auto_approve: args.auto_approve } : {}),
        ...(typeof args?.model === 'string' ? { model: args.model } : {}),
        ...(typeof args?.reasoning_effort === 'string' ? { reasoning_effort: args.reasoning_effort } : {}),
      };
      const payload = await bridgeRequest('POST', `/v1/tasks?wait=1&timeout_seconds=${timeout}`, {
        body,
        timeoutMs: (timeout + 45) * 1000,
      });
      return asTextResult(formatTask(payload.task, { maxChars: optionalInt(args, 'max_chars', 12_000, 1000, 200000) }));
    }
    case 'dsh_send_task': {
      const prompt = requireString(args, 'prompt');
      const body = {
        prompt,
        ...(typeof args?.cwd === 'string' ? { cwd: args.cwd } : {}),
        ...(typeof args?.title === 'string' ? { title: args.title } : {}),
        ...(typeof args?.session_id === 'string' ? { session_id: args.session_id } : {}),
        ...(typeof args?.auto_approve === 'boolean' ? { auto_approve: args.auto_approve } : {}),
        ...(typeof args?.model === 'string' ? { model: args.model } : {}),
        ...(typeof args?.reasoning_effort === 'string' ? { reasoning_effort: args.reasoning_effort } : {}),
      };
      const payload = await bridgeRequest('POST', '/v1/tasks', { body });
      const task = payload.task;
      return asTextResult(
        `Started DSH task ${task.task_id} (session ${task.session_id}, cwd ${task.cwd}).\nPoll with dsh_task {task_id: "${task.task_id}", wait: true} — or continue it with dsh_continue_task once it finishes.`,
      );
    }
    case 'dsh_task': {
      const taskId = requireString(args, 'task_id');
      const wait = args?.wait !== false;
      const timeout = optionalInt(args, 'timeout_seconds', 120, 1, 900);
      const query = wait
        ? `?wait=1&timeout_seconds=${timeout}`
        : '?max_chars=200000';
      const payload = await bridgeRequest('GET', `/v1/tasks/${encodeURIComponent(taskId)}${query}`, {
        timeoutMs: (timeout + 45) * 1000,
      });
      return asTextResult(
        formatTask(payload.task, {
          maxChars: optionalInt(args, 'max_chars', 12_000, 1000, 200000),
          includeTools: args?.include_tools !== false,
        }),
      );
    }
    case 'dsh_task_list': {
      const limit = optionalInt(args, 'limit', 10, 1, 100);
      const payload = await bridgeRequest('GET', `/v1/tasks?limit=${limit}`);
      if (!Array.isArray(payload.tasks) || payload.tasks.length === 0) {
        return asTextResult('No DSH tasks have been started through this bridge yet.');
      }
      const lines = payload.tasks.map((task) => {
        const when = task.created_at ? new Date(task.created_at).toLocaleTimeString() : '';
        return `- ${task.task_id} [${task.state}] ${when} — ${String(task.title ?? '').slice(0, 100)}${task.error ? ` — ${String(task.error).slice(0, 160)}` : ''}`;
      });
      return asTextResult(lines.join('\n'));
    }
    case 'dsh_continue_task': {
      const taskId = requireString(args, 'task_id');
      const prompt = requireString(args, 'prompt');
      const timeout = optionalInt(args, 'timeout_seconds', 600, 10, 900);
      const payload = await bridgeRequest(
        'POST',
        `/v1/tasks/${encodeURIComponent(taskId)}/continue?wait=1&timeout_seconds=${timeout}`,
        {
          body: { prompt, ...(typeof args?.auto_approve === 'boolean' ? { auto_approve: args.auto_approve } : {}) },
          timeoutMs: (timeout + 45) * 1000,
        },
      );
      return asTextResult(formatTask(payload.task, { maxChars: optionalInt(args, 'max_chars', 12_000, 1000, 200000) }));
    }
    case 'dsh_cancel_task': {
      const taskId = requireString(args, 'task_id');
      const payload = await bridgeRequest('POST', `/v1/tasks/${encodeURIComponent(taskId)}/cancel`, {
        body: typeof args?.reason === 'string' ? { reason: args.reason } : {},
      });
      return asTextResult(formatTask(payload.task, { includeTools: false, maxChars: 2000 }));
    }
    case 'dsh_sessions': {
      const limit = optionalInt(args, 'limit', 20, 1, 100);
      const search = new URLSearchParams({ limit: String(limit) });
      if (typeof args?.cwd === 'string' && args.cwd.length > 0) search.set('cwd', args.cwd);
      if (args?.running === true) search.set('running', '1');
      if (args?.include_text === true) search.set('text', '1');
      const tail = optionalInt(args, 'tail', 0, 0, 100);
      if (tail > 0) search.set('tail', String(tail));
      const payload = await bridgeRequest('GET', `/v1/sessions?${search.toString()}`);
      return asTextResult(formatSessionList(payload.sessions));
    }
    case 'dsh_session': {
      const sessionId = requireString(args, 'session_id');
      const wait = args?.wait !== false;
      const timeout = optionalInt(args, 'timeout_seconds', 300, 1, 900);
      const includeText = args?.include_text !== false;
      const tail = optionalInt(args, 'tail', 20, 0, 200);
      const query = new URLSearchParams({ text: includeText ? '1' : '0', tail: String(tail) });
      if (wait) {
        query.set('wait', '1');
        query.set('timeout_seconds', String(timeout));
      }
      const payload = await bridgeRequest(
        'GET',
        `/v1/sessions/${encodeURIComponent(sessionId)}?${query.toString()}`,
        { timeoutMs: (wait ? timeout + 45 : 30) * 1000 },
      );
      return asTextResult(formatSession(payload.session, { maxChars: optionalInt(args, 'max_chars', 12_000, 1000, 200000) }));
    }
    case 'dsh_session_events': {
      const sessionId = requireString(args, 'session_id');
      const tail = optionalInt(args, 'tail', 40, 1, 200);
      const query = new URLSearchParams({ text: '0', tail: String(tail) });
      const payload = await bridgeRequest('GET', `/v1/sessions/${encodeURIComponent(sessionId)}?${query.toString()}`, { timeoutMs: 30_000 });
      const session = payload.session ?? {};
      const lines = [
        `DSH session ${sessionId} — ${session.state ?? 'unknown'}${session.title ? ` — ${session.title}` : ''}`,
        `turns ${session.turns ?? 0} · tools ${session.tool_calls ?? 0} · in-flight ${Array.isArray(session.pending_tools) ? session.pending_tools.length : 0} · updated ${formatAgo(session.updated_at)}`,
      ];
      if (session.waiting_for_approval) lines.push(`⚠ waiting for approval: ${session.waiting_for_approval.tool ?? 'tool'}`);
      if (session.error) lines.push(`error: ${String(session.error).slice(0, 400)}`);
      lines.push('');
      if (Array.isArray(session.recent_events) && session.recent_events.length > 0) {
        for (const event of session.recent_events) {
          const at = event.at ? new Date(event.at).toLocaleTimeString() : '';
          const detail = event.detail && typeof event.detail === 'object' ? event.detail : {};
          const bits = [
            detail.name,
            detail.reason,
            detail.turn !== undefined ? `turn ${detail.turn}` : '',
            detail.failed ? 'FAILED' : '',
            detail.preview,
            detail.error,
          ].filter(Boolean);
          lines.push(`- ${at} ${event.type}${bits.length > 0 ? ` · ${bits.join(' · ')}` : ''}`);
        }
      } else {
        lines.push('(no events observed yet for this session in this DSH process)');
      }
      return asTextResult(lines.join('\n'));
    }
    case 'dsh_cancel_session': {
      const sessionId = requireString(args, 'session_id');
      const payload = await bridgeRequest('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, { body: {} });
      return asTextResult(`Cancelled DSH session ${sessionId}.\n${formatSession(payload.session ?? {}, { maxChars: 2000 })}`);
    }
    case 'dsh_status': {
      const payload = await bridgeRequest('GET', '/v1/status');
      const lines = [
        `DSH bridge ${payload.service} v${payload.version} — ${payload.ok ? 'ok' : 'degraded'} on port ${payload.port}`,
        `default model: ${payload.default_model ? `${payload.default_model.provider}/${payload.default_model.model}` : 'deployment default'}`,
        `auto-approve default: ${payload.auto_approve_default ? 'on' : 'off'}`,
        `tasks: ${payload.tasks?.total ?? 0} total · ${payload.tasks?.running ?? 0} running · ${payload.tasks?.completed ?? 0} completed · ${payload.tasks?.failed ?? 0} failed · ${payload.tasks?.cancelled ?? 0} cancelled`,
        `live agents: ${Array.isArray(payload.live_agents) ? payload.live_agents.length : 0}`,
      ];
      if (Array.isArray(payload.live_agents)) {
        for (const agent of payload.live_agents.slice(0, 15)) {
          lines.push(`  - ${agent.session_id} [${agent.status}] ${agent.cwd ?? ''}`);
        }
      }
      const observed = payload.sessions ?? {};
      lines.push(`observed DSH sessions: ${observed.observed ?? 0} (running ${observed.running ?? 0})`);
      if (Array.isArray(observed.running_sessions) && observed.running_sessions.length > 0) {
        lines.push('running right now — watch with dsh_session_events / dsh_session:');
        for (const session of observed.running_sessions) {
          lines.push(`  - ${session.session_id} ${session.title ?? '(untitled)'} · turns ${session.turns ?? 0} · pending tools ${session.pending_tools ?? 0}`);
        }
      } else {
        lines.push('nothing is running right now (this includes tasks the user started in the DSH desktop app).');
      }
      return asTextResult(lines.join('\n'));
    }
    case 'dsh_health': {
      const payload = await bridgeRequest('GET', '/v1/status', { timeoutMs: 8000 });
      return asTextResult(`DSH bridge is reachable on ${currentBridge()?.url ?? 'unknown url'}: ${payload.ok ? 'ok' : 'degraded'} (version ${payload.version}).`);
    }
    default:
      throw new Error(`unknown tool "${name}"`);
  }
}

//#endregion

//#region MCP stdio protocol

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function sendResult(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function sendError(id, code, message, data) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data === undefined ? {} : { data }) } });
}

const INSTRUCTIONS = [
  'DeepSeek Harness (DSH) bridge: this server delegates work to the local DSH desktop app, where a separate agent runs each task in a real persisted session (visible in the DSH GUI).',
  'Two ways to work: (a) tasks you launch — dsh_run_task for short work, dsh_send_task + dsh_task to poll, dsh_continue_task to keep a session\'s context, dsh_cancel_task to stop; (b) everything else in DSH — dsh_sessions lists ALL sessions including ones the user started in the desktop app, dsh_session reads one (wait: true blocks for the result), dsh_session_events shows live progress, dsh_cancel_session stops a live turn, and dsh_send_task with a session_id continues an existing session.',
  'Check dsh_status first when the user asks "what is DSH doing": it reports every observed session and what is running right now, not only bridge tasks.',
  'Always pass an absolute cwd for repository work so the DSH agent operates in the intended project. Unattended runs may block on DSH approval prompts: pass auto_approve: true when the user has authorized that, otherwise surface "waiting_for_approval" to the user.',
].join(' ');

async function handleMessage(message) {
  if (message === null || typeof message !== 'object') return;
  const { id, method, params } = message;
  const isNotification = id === undefined || id === null;
  try {
    switch (method) {
      case 'initialize': {
        const requested = typeof params?.protocolVersion === 'string' ? params.protocolVersion : PROTOCOL_VERSION;
        sendResult(id, {
          protocolVersion: requested,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: INSTRUCTIONS,
        });
        return;
      }
      case 'notifications/initialized':
      case 'notifications/cancelled':
        return;
      case 'ping':
        if (!isNotification) sendResult(id, {});
        return;
      case 'logging/setLevel':
        if (!isNotification) sendResult(id, {});
        return;
      case 'tools/list':
        sendResult(id, { tools: TOOLS });
        return;
      case 'tools/call': {
        const toolName = params?.name;
        if (typeof toolName !== 'string') {
          sendError(id, -32602, 'tools/call requires "name"');
          return;
        }
        try {
          const result = await callTool(toolName, params?.arguments ?? {});
          sendResult(id, result);
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          log(`tool ${toolName} failed: ${text}`);
          sendResult(id, asTextResult(`Error: ${text}`, true));
        }
        return;
      }
      case 'resources/list':
        sendResult(id, { resources: [] });
        return;
      case 'prompts/list':
        sendResult(id, { prompts: [] });
        return;
      default:
        if (!isNotification) sendError(id, -32601, `method not found: ${method}`);
    }
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    log(`handler failed for ${method}: ${text}`);
    if (!isNotification) sendError(id, -32603, text);
  }
}

function main() {
  const rl = createInterface({ input: process.stdin, terminal: false });
  rl.on('line', (line) => {
    const trimmed = line.trim();
    if (trimmed.length === 0) return;
    let message;
    try {
      message = JSON.parse(trimmed);
    } catch (error) {
      log(`ignoring malformed JSON-RPC line: ${error?.message ?? error}`);
      return;
    }
    if (Array.isArray(message)) {
      for (const item of message) void handleMessage(item);
      return;
    }
    void handleMessage(message);
  });
  rl.on('close', () => {
    log('stdin closed; exiting');
    process.exit(0);
  });
  process.stderr.write(`[${SERVER_NAME}] MCP stdio server ready (v${SERVER_VERSION}); ${DEBUG ? 'debug logging on' : 'debug logging off'}\n`);
}

main();

//#endregion
