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
import { fileURLToPath } from 'node:url';

const SERVER_NAME = 'dsh-codex-bridge';
const SERVER_VERSION = '1.3.1';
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
  if (Array.isArray(session.live_jobs) && session.live_jobs.length > 0) {
    lines.push(`background jobs still running (session idle does not stop them): ${session.live_jobs.map((job) => `${job.job_id} ${job.label ?? ''}`).join('; ')}`);
    lines.push('  use dsh_job {job_id: "..."} for progress/output and dsh_job_cancel to stop.');
  }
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

function formatWatch(watch) {
  const lines = [];
  const state = String(watch.state ?? 'unknown');
  const verdict = String(watch.verdict ?? 'unconfirmed');
  const verdictText = verdict === 'alive'
    ? 'alive — a matching process is running right now'
    : verdict === 'active_but_unconfirmed'
      ? 'active_but_unconfirmed — files moved, but that does not prove the work is still progressing'
      : 'unconfirmed — no evidence either way; do NOT read this as stopped';
  lines.push(`DSH background watch ${watch.id} — ${state} — ${watch.name ?? ''}`);
  if (watch.summary) lines.push(watch.summary);
  if (watch.session_id) lines.push(`session: ${watch.session_id}`);
  lines.push(`verdict: ${verdictText}`);
  lines.push(`process: ${watch.process_state ?? 'unknown'} · stale window ${watch.stale_seconds ?? 120}s · last checked ${watch.last_checked_at ? formatAgo(Date.parse(watch.last_checked_at)) : 'never'}`);
  for (const file of Array.isArray(watch.files) ? watch.files : []) {
    const bits = [file.exists === true ? `${file.size ?? 0} bytes` : 'missing'];
    if (file.updated_at) bits.push(`updated ${formatAgo(Date.parse(file.updated_at))}`);
    if (Number.isFinite(file.rows)) bits.push(`progress ${file.rows} rows${Number.isFinite(file.progress_total) ? ` (${file.progress_total} lines total)` : ''}${file.changed_since_last_check ? ' (advanced since last check)' : ''}`);
    else if (file.progress) bits.push(`progress ${file.progress}${file.changed_since_last_check ? ' (changed since last check)' : ''}`);
    else if (file.progress_error) bits.push(`no progress reading: ${String(file.progress_error).slice(0, 200)}`);
    if (file.encoding) bits.push(`encoding ${file.encoding}`);
    if (file.error) bits.push(`error ${String(file.error).slice(0, 200)}`);
    lines.push(`- file ${file.path} — ${bits.join(' · ')}`);
  }
  for (const proc of Array.isArray(watch.process) ? watch.process : []) {
    lines.push(`- process ${proc.name || 'unknown'}(${proc.pid})${proc.created_at ? ` created ${formatAgo(Date.parse(proc.created_at))}` : ''} ${proc.commandline ?? ''}`);
  }
  if (watch.process_scan_error) lines.push(`note: process query unavailable — ${String(watch.process_scan_error).slice(0, 200)} (absence of a process match means nothing here)`);
  if (watch.process_since) lines.push(`match window: only processes created after ${watch.process_since} are considered (from the launch that created this watch)`);
  if (state === 'running') lines.push('hint: process confirmed alive; poll dsh_watch {action: "status", watch_id: "..."} again for progress.');
  if (state === 'progress_advanced') lines.push('hint: progress advanced between checks — the work moved forward, but liveness is not proven by file movement alone.');
  if (state === 'file_touched') lines.push('hint: the file was written recently; that is activity, not proof the job is still progressing.');
  if (state === 'quiet') lines.push('hint: quiet — no file update within the stale window and no matching process. This can be a silent step or a finished run; check result files/checkpoints before concluding.');
  if (state === 'unknown') lines.push('hint: nothing at the watched paths yet and no process matched; re-check when the job starts writing.');
  return lines.join('\n');
}

function formatWatchList(watches) {
  if (!Array.isArray(watches) || watches.length === 0) {
    return 'No background watches. For an experiment already running, add one on its checkpoint: dsh_watch {action: "add", files: [{path: "D:\\\\exp\\\\contriever_partial.jsonl", progress: {kind: "lines", skip: 1}}], process: {cmdline: "python", pid: 1234}} — no start-time restriction applies to manual watches.';
  }
  return watches.map((watch) => {
    const summary = watch.summary ? ` — ${watch.summary}` : '';
    return `- ${watch.id} [${watch.state}/${watch.verdict ?? 'unconfirmed'}] ${watch.name ?? ''}${summary} · checked ${formatAgo(watch.last_checked_at ? Date.parse(watch.last_checked_at) : undefined)}`;
  }).join('\n');
}

function formatJob(job, { includeOutput = true } = {}) {
  const lines = [];
  const running = job.running === true;
  lines.push(`DSH job ${job.job_id} — ${job.status ?? 'unknown'}${running ? ' (live)' : ''} — ${job.kind ?? ''}: ${job.label ?? ''}`);
  if (job.progress) lines.push(`progress: ${job.progress}`);
  if (job.owner_session) lines.push(`owner session: ${job.owner_session}`);
  lines.push(`started: ${job.started_at ? formatAgo(Date.parse(job.started_at)) : 'unknown'}${job.finished_at ? ` · finished ${formatAgo(Date.parse(job.finished_at))}` : ''}`);
  if (job.detail) lines.push(`detail: ${job.detail}`);
  if (includeOutput && job.text) {
    lines.push('--- output (tail) ---');
    lines.push(job.text);
  }
  if (running) lines.push(`hint: still running; poll dsh_job {job_id: "${job.job_id}"} or stop it with dsh_job_cancel.`);
  else lines.push('hint: finished; the output above is the retained tail of its ring.');
  return lines.join('\n');
}

function formatJobList(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) {
    return 'No DSH background jobs. Jobs appear when DSH itself runs work as a job (terminal tool background mode, workflow runs). Ephemeral detached processes that DSH did not register as jobs need dsh_watch instead.';
  }
  return jobs.map((job) => {
    const bits = [job.status ?? 'unknown'];
    if (job.progress) bits.push(`progress ${job.progress}`);
    if (job.owner_session) bits.push(`session ${job.owner_session}`);
    if (job.started_at) bits.push(`started ${formatAgo(Date.parse(job.started_at))}`);
    return `- ${job.job_id} ${job.kind ?? ''} ${job.label ?? ''} — ${bits.join(' · ')}`;
  }).join('\n');
}

function asTextResult(text, isError = false) {  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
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
    name: 'dsh_watch',
    description:
      'Track background work that DSH launched outside its job registry (Start-Process / Start-Job / nohup): the session goes idle when the tool call returns, but the script keeps running. A watch reports three separate facts — whether a matching process is confirmed alive (pid + creation time, cmdline, or both), whether the watched files update, and a progress value read from a log or checkpoint — as `verdict: alive | active_but_unconfirmed | unconfirmed`. Manual watches have no start-time restriction, so they can attach to work that started hours ago. progress is {kind:"lines", skip?:1} for a JSONL checkpoint (rows = total lines − skip), {kind:"json_rows", key?} for a JSON array/object, or {kind:"regex", regex} for a log line such as "14/100". action=add|list|status|remove.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['add', 'list', 'status', 'remove'], description: 'Operation to perform (default: list).' },
        watch_id: { type: 'string', description: 'Watch id, for action=status/remove.' },
        name: { type: 'string', description: 'Human label for the watch, e.g. "group 4 training".' },
        session_id: { type: 'string', description: 'DSH session that launched the job (optional context).' },
        cwd: { type: 'string', description: 'Base directory for relative file paths.' },
        files: {
          type: 'array',
          description: 'Files to watch: paths, or {path, progress?: {kind, skip?, key?, regex?}} objects (progress_regex inside an object still works).',
          items: { type: 'string' },
        },
        progress: {
          type: 'object',
          description: 'Progress reader shared by all watched files: {kind:"lines", skip:1} | {kind:"json_rows", key?} | {kind:"regex", regex:"(\\\\d+/\\\\d+)"}.',
          properties: {
            kind: { type: 'string', enum: ['lines', 'json_rows', 'regex'] },
            skip: { type: 'integer', minimum: 0 },
            key: { type: 'string' },
            regex: { type: 'string' },
          },
        },
        progress_regex: { type: 'string', description: 'Shorthand for progress: {kind:"regex", regex}. Applied to the tail of each watched file.' },
        process: {
          type: 'object',
          description: 'Process matcher: pid (optionally with pid_created_at to reject pid reuse), or command-line substrings (cmdline / cmdlines[]).',
          properties: {
            pid: { type: 'integer' },
            pid_created_at: { type: 'integer', description: 'Process creation time in ms (from Start-Process -PassThru `.StartTime`), used to verify pid identity.' },
            cmdline: { type: 'string' },
            cmdlines: { type: 'array', items: { type: 'string' } },
          },
        },
        stale_seconds: { type: 'integer', minimum: 10, maximum: 86400, description: 'Quiet window: no file update for this long makes the state "quiet" (default 120). Quiet is not proof of stopping.' },
      },
    },
  },
  {
    name: 'dsh_jobs',
    description: 'List DSH managed background jobs (DSH terminal background mode, workflow runs): id, kind, label, owner session, live status and the producer-written progress line such as "14/100". This is the authoritative "is my background work still running" view — a session going idle does not stop a job.',
    inputSchema: {
      type: 'object',
      properties: {
        session_id: { type: 'string', description: 'Only jobs owned by this DSH session.' },
        live: { type: 'boolean', description: 'Only jobs that are still running.' },
        limit: { type: 'integer', minimum: 1, maximum: 200, description: 'Max jobs to return (default 30).' },
      },
    },
  },
  {
    name: 'dsh_job',
    description: 'Show one DSH managed job: status, producer progress line, start/finish times, and the retained tail of its output ring.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id from dsh_jobs (or from a DSH notice such as "pwsh-<uuid>").' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_job_cancel',
    description: 'Ask DSH to kill one managed background job (uses the DSH jobs registry, not an OS signal guess).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to stop.' },
        reason: { type: 'string', description: 'Reason recorded in the job detail.' },
      },
      required: ['job_id'],
    },
  },
  {
    name: 'dsh_status',
    description: 'Report DSH bridge health, live DSH agents, task counters, observed sessions and background watches, plus the default model.',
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
    case 'dsh_watch': {
      const action = typeof args?.action === 'string' ? args.action : 'list';
      if (action === 'add') {
        const sharedProgress = args?.progress !== null && typeof args?.progress === 'object'
          ? args.progress
          : typeof args?.progress_regex === 'string'
            ? { kind: 'regex', regex: args.progress_regex }
            : undefined;
        const fileSpecs = Array.isArray(args?.files)
          ? args.files
            .map((item) => {
              if (typeof item === 'string') {
                return sharedProgress === undefined ? { path: item } : { path: item, progress: sharedProgress };
              }
              if (item !== null && typeof item === 'object' && typeof item.path === 'string') {
                if (item.progress !== undefined || sharedProgress === undefined) return item;
                return { ...item, progress: sharedProgress };
              }
              return undefined;
            })
            .filter(Boolean)
          : [];
        const body = {
          ...(typeof args?.name === 'string' ? { name: args.name } : {}),
          ...(typeof args?.session_id === 'string' ? { session_id: args.session_id } : {}),
          ...(typeof args?.cwd === 'string' ? { cwd: args.cwd } : {}),
          ...(fileSpecs.length > 0 ? { files: fileSpecs } : {}),
          ...(args?.process !== null && typeof args?.process === 'object' ? { process: args.process } : {}),
          ...(Number.isInteger(args?.stale_seconds) ? { stale_seconds: args.stale_seconds } : {}),
        };
        const payload = await bridgeRequest('POST', '/v1/watches', { body });
        return asTextResult(formatWatch(payload.watch));
      }
      if (action === 'list') {
        const payload = await bridgeRequest('GET', '/v1/watches');
        return asTextResult(formatWatchList(payload.watches));
      }
      if (action === 'status') {
        const watchId = requireString(args, 'watch_id');
        const payload = await bridgeRequest('GET', `/v1/watches/${encodeURIComponent(watchId)}`);
        return asTextResult(formatWatch(payload.watch));
      }
      if (action === 'remove') {
        const watchId = requireString(args, 'watch_id');
        await bridgeRequest('DELETE', `/v1/watches/${encodeURIComponent(watchId)}`);
        return asTextResult(`Removed background watch ${watchId}.`);
      }
      throw new Error(`unknown dsh_watch action "${action}" (use add | list | status | remove)`);
    }
    case 'dsh_jobs': {
      const params = [];
      if (typeof args?.session_id === 'string' && args.session_id.length > 0) params.push(`session=${encodeURIComponent(args.session_id)}`);
      if (args?.live === true) params.push('live=1');
      params.push(`limit=${optionalInt(args, 'limit', 30, 1, 200)}`);
      const payload = await bridgeRequest('GET', `/v1/jobs?${params.join('&')}`);
      const header = payload.available === false
        ? 'DSH jobs service is not registered in this deployment; job events come from the session log only.\n'
        : '';
      return asTextResult(header + formatJobList(payload.jobs));
    }
    case 'dsh_job': {
      const jobId = requireString(args, 'job_id');
      const payload = await bridgeRequest('GET', `/v1/jobs/${encodeURIComponent(jobId)}`);
      return asTextResult(formatJob(payload.job));
    }
    case 'dsh_job_cancel': {
      const jobId = requireString(args, 'job_id');
      const payload = await bridgeRequest('POST', `/v1/jobs/${encodeURIComponent(jobId)}/cancel`, {
        body: { ...(typeof args?.reason === 'string' ? { reason: args.reason } : {}) },
      });
      return asTextResult(`Asked DSH to stop job ${jobId}: ${payload.result}. Poll dsh_job to see it settle.`);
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
        lines.push('no DSH session has a live turn right now (this includes tasks the user started in the DSH desktop app).');
      }
      const watchesInfo = payload.watches ?? {};
      lines.push(`background watches: ${watchesInfo.total ?? 0} tracked · ${watchesInfo.running ?? 0} process-alive · ${watchesInfo.active ?? 0} active`);
      if (Array.isArray(watchesInfo.items)) {
        for (const item of watchesInfo.items.slice(0, 10)) {
          lines.push(`  - ${item.id} [${item.state}] ${item.name ?? ''}`);
        }
      }
      if ((watchesInfo.active ?? 0) === 0) {
        lines.push('tip: when DSH starts a detached script (Start-Process / nohup), the session goes idle while the script keeps running — add dsh_watch on its log/checkpoint files to see real progress.');
      }
      const jobsInfo = payload.jobs ?? {};
      lines.push(`managed DSH jobs: ${jobsInfo.total ?? 0} tracked · ${jobsInfo.live ?? 0} live${jobsInfo.available === false ? ' (jobs service unavailable)' : ''}`);
      if (Array.isArray(jobsInfo.live_jobs)) {
        for (const job of jobsInfo.live_jobs.slice(0, 10)) {
          lines.push(`  - ${job.job_id} ${job.kind ?? ''} ${job.label ?? ''}${job.progress ? ` · progress ${job.progress}` : ''}`);
        }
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
  'Check dsh_status first when the user asks "what is DSH doing": it reports every observed session, what is running right now, background watches, and the live managed jobs, not only bridge tasks.',
  'DSH managed jobs (terminal background runs, workflows) are the authoritative answer for "is my background work still running": a session going idle does not stop them. Use dsh_jobs to list them (id, label, live status, producer progress line like "14/100"), dsh_job for one job\'s progress plus the retained output tail, dsh_job_cancel to stop one.',
  'A session going idle does NOT mean background work stopped: if the DSH agent launched a detached script that DSH did not register as a job (Start-Process / nohup), use dsh_watch. It can attach to work that started hours ago (manual watches have no start-time limit) and reports process_state (matched / not_found / unavailable / not_configured), per-file progress, and a verdict: alive only when a process is confirmed, active_but_unconfirmed when files moved, unconfirmed otherwise. Prefer a checkpoint over a log for progress: {kind: "lines", skip: 1} on a JSONL partial file, {kind: "json_rows"} for JSON, {kind: "regex", regex: "(\\\\d+/\\\\d+)"} for a log line. Never treat quiet files or a missing process as proof that it stopped.',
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

const invokedDirectly = process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) main();

export { formatSession, formatWatch, formatWatchList };

//#endregion
