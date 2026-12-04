/**
 * dsh-codex-bridge — Host-side loopback bridge for Codex.
 *
 * DeepSeek Harness exposes its Web API only to its own desktop shell (the auth
 * token is minted inside the host process), so an external agent host cannot
 * drive DSH through the Web server. This plugin opens a dedicated loopback
 * HTTP endpoint instead and drives real DSH sessions through
 * `ctx.agents.create()` / `ctx.agents.resume()`, the same service the GUI uses.
 *
 * Every task is a persisted DSH session, so it shows up in the DSH GUI (history
 * and live view) and survives DSH restarts. The bridge only ever listens on
 * 127.0.0.1 and requires a bearer token written to a private discovery file.
 *
 * Companion Codex plugin: `codex-dsh-bridge` (MCP stdio server + skill).
 */
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const name = 'dsh-codex-bridge';
export const inject = ['agents'];

const VERSION = '1.3.1';
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const MAX_PORT_ATTEMPTS = 20;
const TERMINAL_STATES = new Set(['completed', 'error', 'cancelled', 'interrupted']);
const WAIT_TIMEOUT_MS = 15 * 60 * 1000;

export function apply(ctx, config = {}) {
  const settings = {
    enabled: config.enabled !== false,
    host: typeof config.host === 'string' && config.host.length > 0 ? config.host : '127.0.0.1',
    port: Number.isInteger(config.port) && config.port > 0 ? config.port : Number(process.env.DSH_CODEX_BRIDGE_PORT || 45871),
    autoApprove: config.autoApprove === true,
    observeAll: config.observeAll !== false,
    defaultCwd: typeof config.defaultCwd === 'string' && config.defaultCwd.length > 0
      ? config.defaultCwd
      : os.homedir(),
    model: normalizeModel(config.model),
    preset: typeof config.preset === 'string' && config.preset.length > 0 ? config.preset : undefined,
    maxTasks: Number.isInteger(config.maxTasks) && config.maxTasks > 0 ? config.maxTasks : 200,
  };
  if (settings.enabled === false) {
    ctx.logger.info('dsh-codex-bridge: disabled by configuration');
    return;
  }

  /** @type {Map<string, any>} taskId -> task */
  const tasks = new Map();
  /** @type {Map<string, string>} sessionId -> latest taskId */
  const taskBySession = new Map();
  /** @type {Map<string, any>} sessionId -> observed DSH session (includes GUI-started ones) */
  const observed = new Map();
  const OBSERVATION_LIMIT = 400;
  const OBSERVATION_TEXT_CAP = 16000;

  const token = typeof process.env.DSH_CODEX_BRIDGE_TOKEN === 'string' && process.env.DSH_CODEX_BRIDGE_TOKEN.length >= 16
    ? process.env.DSH_CODEX_BRIDGE_TOKEN
    : randomBytes(32).toString('hex');
  const discoveryFile = process.env.DSH_CODEX_BRIDGE_FILE
    || path.join(os.homedir(), '.dsh', 'codex-bridge.json');

  let server = null;
  let listeningPort = null;
  let startedAt = null;

  //#region helpers

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  function sessionIdOf(task) {
    return task.sessionId;
  }

  function agentOf(task) {
    return ctx.agents.get(task.sessionId) ?? task.agent ?? undefined;
  }

  function ensureDir(dir) {
    fs.mkdirSync(dir, { recursive: true });
  }

  function normaliseCwd(value, fallback) {
    const raw = typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
    if (typeof raw !== 'string' || raw.trim().length === 0) return settings.defaultCwd;
    return path.resolve(raw.replace(/^~(?=[\\/]|$)/, os.homedir()));
  }

  function activeModel(task) {
    if (task.model) return task.model;
    const defaults = ctx.get('agentDefaultModel');
    try {
      const selection = defaults?.currentSelection?.();
      if (selection?.provider && selection?.model) {
        return {
          provider: selection.provider,
          model: selection.model,
          reasoningEffort: selection.reasoningEffort,
        };
      }
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: agent default model unavailable: ${errorChain(error)}`);
    }
    return settings.model ?? null;
  }

  function agentOptionsFor(task) {
    const model = activeModel(task);
    if (!model) return {};
    return {
      provider: model.provider,
      model: model.model,
      ...(model.reasoningEffort === undefined ? {} : { reasoningEffort: model.reasoningEffort }),
    };
  }

  function findTask(taskId) {
    return tasks.get(taskId);
  }

  function taskForSession(sessionId) {
    const taskId = taskBySession.get(sessionId);
    return taskId === undefined ? undefined : tasks.get(taskId);
  }

  function pushAssistantText(task, turn, text) {
    if (typeof text !== 'string' || text.length === 0) return;
    task.assistantTexts.push({ turn, text, at: Date.now() });
    if (task.assistantTexts.length > 120) task.assistantTexts.splice(0, task.assistantTexts.length - 120);
  }

  function pushToolCall(task, callId, toolName, args) {
    const entry = {
      call_id: callId,
      name: toolName,
      args_preview: preview(args, 400),
      started_at: Date.now(),
      finished_at: null,
      failed: null,
      result_preview: null,
    };
    task.toolCalls.push(entry);
    if (task.toolCalls.length > 120) task.toolCalls.splice(0, task.toolCalls.length - 120);
    task.pendingTools.set(callId, entry);
    return entry;
  }

  function settleToolCall(task, callId, payload) {
    const entry = task.pendingTools.get(callId);
    if (entry === undefined) {
      if (task.pendingApproval !== undefined && task.pendingApproval.callId === callId) task.pendingApproval = undefined;
      return;
    }
    task.pendingTools.delete(callId);
    entry.finished_at = Date.now();
    entry.duration_ms = entry.finished_at - entry.started_at;
    entry.failed = payload?.failed === true;
    entry.result_preview = preview(payload?.text, 600);
    if (task.pendingApproval !== undefined && task.pendingApproval.callId === callId) task.pendingApproval = undefined;
  }

  function truncate(value, limit) {
    if (typeof value !== 'string') return value;
    return value.length <= limit ? value : `${value.slice(0, limit)}… (${value.length - limit} more chars)`;
  }

  function preview(value, limit) {
    if (value === undefined || value === null) return null;
    const text = typeof value === 'string' ? value : safeStringify(value);
    return truncate(text, limit);
  }

  function safeStringify(value) {
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }

  function errorChain(error) {
    const parts = [];
    let current = error;
    for (let i = 0; i < 4 && current !== undefined && current !== null; i += 1) {
      parts.push(current instanceof Error ? `${current.name}: ${current.message}` : String(current));
      current = current instanceof Error ? current.cause : undefined;
    }
    return parts.join(' <- ');
  }

  function turnReasonSummary(reason) {
    if (reason === undefined || reason === null) return null;
    switch (reason.kind) {
      case 'completed':
        return 'completed';
      case 'max-tokens':
        return 'stopped by the model token limit';
      case 'aborted':
        return typeof reason.reason === 'string' ? reason.reason : 'aborted';
      case 'error':
        return reason.error?.message ?? 'agent loop error';
      case 'blocked':
        return 'turn blocked before its first step (input rejected, approval denied, or no model route)';
      default:
        return String(reason.kind ?? 'unknown');
    }
  }

  function finalState(task, error) {
    if (error !== undefined && error !== null) {
      return { state: 'error', error: errorChain(error) };
    }
    const reason = task.lastTurnReason;
    if (reason?.kind === 'error') {
      return { state: 'error', error: turnReasonSummary(reason) };
    }
    if (reason?.kind === 'aborted') {
      return { state: task.cancelRequested ? 'cancelled' : 'interrupted', error: turnReasonSummary(reason) };
    }
    if (reason?.kind === 'blocked') {
      return { state: 'error', error: turnReasonSummary(reason) };
    }
    if (task.agentError !== undefined) {
      return { state: 'error', error: task.agentError };
    }
    if (task.cancelRequested) return { state: 'cancelled', error: null };
    return { state: 'completed', error: null };
  }

  function lastAssistantText(task) {
    for (let i = task.assistantTexts.length - 1; i >= 0; i -= 1) {
      const item = task.assistantTexts[i];
      if (item.text.trim().length > 0) return item.text;
    }
    return '';
  }

  function fullAssistantText(task) {
    return task.assistantTexts.map((item) => item.text).join('\n\n');
  }

  function taskView(task, options = {}) {
    const terminal = TERMINAL_STATES.has(task.state);
    const now = Date.now();
    const view = {
      task_id: task.taskId,
      session_id: task.sessionId,
      state: task.state,
      title: task.title,
      cwd: task.cwd,
      prompt: truncate(task.prompt, 4000),
      created_at: new Date(task.createdAt).toISOString(),
      started_at: task.startedAt === null ? null : new Date(task.startedAt).toISOString(),
      finished_at: task.finishedAt === null ? null : new Date(task.finishedAt).toISOString(),
      duration_ms: task.startedAt === null ? null : (task.finishedAt ?? now) - task.startedAt,
      idle_ms: terminal ? null : now - task.lastActivityAt,
      error: task.error,
      terminal,
      turns: task.turn,
      tool_call_count: task.toolCalls.length,
      pending_tool: [...task.pendingTools.values()].map((entry) => entry.name).slice(-5),
      waiting_for_approval: task.pendingApproval === undefined
        ? false
        : { tool: task.pendingApproval.tool, since_ms: now - task.pendingApproval.at },
      auto_approve: task.autoApprove,
      live: agentOf(task) !== undefined,
      model: activeModel(task),
    };
    if (options.includeText !== false) {
      view.text = truncate(fullAssistantText(task), options.maxChars ?? 200000);
      view.final_text = truncate(lastAssistantText(task), options.maxChars ?? 200000);
      view.tool_calls = task.toolCalls.slice(-60).map((entry) => ({
        name: entry.name,
        args_preview: entry.args_preview,
        failed: entry.failed,
        duration_ms: entry.duration_ms ?? null,
        result_preview: entry.result_preview,
      }));
    }
    return view;
  }

  //#endregion

  //#region session observation
  // The bridge runs inside the DSH host, so it can observe every session the
  // user drives from the desktop GUI, not only the sessions it launched itself.

  function capText(text, limit = OBSERVATION_TEXT_CAP) {
    if (typeof text !== 'string' || text.length === 0) return undefined;
    if (text.length <= limit) return text;
    return `…[truncated ${text.length - limit} chars]…\n${text.slice(text.length - limit)}`;
  }

  function agentOfSession(sessionId) {
    return ctx.agents.get(sessionId);
  }

  function observationOf(sessionId) {
    let record = observed.get(sessionId);
    if (record !== undefined) return record;
    record = {
      sessionId,
      known: false,
      title: undefined,
      titleSource: undefined,
      cwd: undefined,
      createdAt: undefined,
      updatedAt: Date.now(),
      headerOrigin: undefined,
      state: 'idle',
      activeTurn: undefined,
      turns: 0,
      toolCalls: 0,
      failedToolCalls: 0,
      approvals: 0,
      userMessages: 0,
      seq: 0,
      lastEvent: undefined,
      lastEventAt: undefined,
      lastAssistantAt: undefined,
      lastUserAt: undefined,
      pendingTools: new Map(),
      waitingApproval: undefined,
      recent: [],
      text: '',
      finalText: '',
      error: undefined,
    };
    observed.set(sessionId, record);
    if (observed.size > OBSERVATION_LIMIT) evictObservations();
    return record;
  }

  function evictObservations() {
    const candidates = [...observed.values()]
      .filter((record) => record.state !== 'running' && taskForSession(record.sessionId) === undefined)
      .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
    for (const record of candidates.slice(OBSERVATION_LIMIT)) observed.delete(record.sessionId);
  }

  function pushObservedEvent(record, type, detail) {
    record.seq = (record.seq ?? 0) + 1;
    record.recent.push({
      seq: record.seq,
      type,
      at: Date.now(),
      ...(detail === undefined ? {} : { detail }),
    });
    if (record.recent.length > 240) record.recent.splice(0, record.recent.length - 240);
  }

  function observedView(record, options = {}) {
    const task = taskForSession(record.sessionId);
    const liveAgent = agentOfSession(record.sessionId);
    const liveRunning = liveAgent !== undefined && liveAgent.status === 'running';
    const pending = [...record.pendingTools.values()].map((item) => ({ name: item.name, started_at: item.startedAt }));
    const sessionJobs = [...managedJobs.values()].filter((job) => job.owner === record.sessionId);
    const liveJobs = sessionJobs.filter((job) => jobIsLive(job));
    const state = record.state === 'running' || liveRunning ? 'running' : record.state;
    return {
      session_id: record.sessionId,
      title: record.title ?? null,
      title_source: record.titleSource ?? null,
      origin: task !== undefined ? 'bridge' : (record.headerOrigin ?? 'external'),
      state,
      ready: state !== 'running',
      cwd: record.cwd ?? null,
      created_at: record.createdAt ?? null,
      updated_at: record.updatedAt ?? null,
      user_messages: record.userMessages,
      turns: record.turns,
      tool_calls: record.toolCalls,
      failed_tool_calls: record.failedToolCalls,
      approvals: record.approvals,
      pending_tools: pending,
      waiting_for_approval: record.waitingApproval ?? null,
      last_event: record.lastEvent ?? null,
      last_event_at: record.lastEventAt ?? null,
      last_assistant_at: record.lastAssistantAt ?? null,
      error: record.error ?? null,
      job_count: sessionJobs.length,
      live_jobs: liveJobs.slice(-5).map((job) => managedJobView(job)),
      task_id: task?.taskId ?? null,
      ...(options.text === true ? { text: capText(record.text) ?? null, final_text: capText(record.finalText) ?? null } : {}),
      ...(options.tail > 0 ? { recent_events: record.recent.slice(-options.tail) } : {}),
    };
  }

  function handleObservedEvent(session, event) {
    if (settings.observeAll !== true || session === undefined || session === null) return;
    const sessionId = typeof session.id === 'string' ? session.id : undefined;
    if (sessionId === undefined) return;
    try {
      const record = observationOf(sessionId);
      record.known = true;
      if (record.cwd === undefined) record.cwd = session.header?.cwd;
      if (record.createdAt === undefined) record.createdAt = session.header?.createdAt;
      const task = taskForSession(sessionId);
      if (record.title === undefined && task !== undefined) record.title = task.title;
      record.updatedAt = Date.now();
      record.lastEvent = event.type;
      record.lastEventAt = Date.now();
      const data = event.data ?? {};
      switch (event.type) {
        case 'turn/start': {
          record.state = 'running';
          record.activeTurn = data.turn;
          record.turns += 1;
          pushObservedEvent(record, 'turn/start', { turn: data.turn });
          break;
        }
        case 'turn/end': {
          record.state = 'idle';
          record.activeTurn = undefined;
          const kind = data.reason?.kind ?? 'completed';
          if (kind === 'error') record.error = data.reason?.error?.message ?? 'turn failed';
          pushObservedEvent(record, 'turn/end', {
            turn: data.turn,
            reason: kind,
            ...(kind === 'error' ? { error: record.error } : {}),
          });
          break;
        }
        case 'assistant/message': {
          const blocks = Array.isArray(data.message?.content) ? data.message.content : [];
          const text = blocks
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('');
          if (text.length > 0) {
            record.text = capText(`${record.text}\n\n${text}`.trim(), 40000) ?? text;
            record.finalText = capText(text.trim()) ?? '';
            record.lastAssistantAt = Date.now();
          }
          pushObservedEvent(record, 'assistant/message', { turn: data.turn, step: data.step, preview: preview(text, 240) });
          break;
        }
        case 'tool/call': {
          record.toolCalls += 1;
          record.pendingTools.set(String(data.callId), { name: data.name, startedAt: Date.now() });
          pushObservedEvent(record, 'tool/call', { call_id: data.callId, name: data.name });
          detectBackgroundLaunch(sessionId, data);
          break;
        }
        case 'tool/result': {
          const callId = data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId;
          const pending = callId === undefined ? undefined : record.pendingTools.get(String(callId));
          if (callId !== undefined) record.pendingTools.delete(String(callId));
          const failed = data.message?.isError === true;
          if (failed) record.failedToolCalls += 1;
          pushObservedEvent(record, 'tool/result', { call_id: callId, name: pending?.name, failed });
          if (callId !== undefined) {
            const resultText = Array.isArray(data.message?.content)
              ? data.message.content
                .filter((block) => block?.type === 'text' && typeof block.text === 'string')
                .map((block) => block.text)
                .join('\n')
              : '';
            if (resultText.length > 0) {
              for (const watch of watches.values()) {
                if (watch.launchCallId !== String(callId) || watch.sessionId !== sessionId) continue;
                try {
                  augmentWatchFromToolResult(watch, resultText);
                } catch (error) {
                  ctx.logger.warn(`dsh-codex-bridge: watch augment failed: ${errorChain(error)}`);
                }
              }
            }
          }
          break;
        }
        case 'user/message': {
          record.userMessages += 1;
          record.lastUserAt = Date.now();
          if (record.title === undefined) {
            const blocks = Array.isArray(data.content) ? data.content : [];
            const text = blocks
              .filter((block) => block?.type === 'text')
              .map((block) => block.text)
              .join(' ')
              .trim();
            if (text.length > 0) record.title = text.replace(/\s+/g, ' ').slice(0, 90);
          }
          pushObservedEvent(record, 'user/message', {});
          break;
        }
        case 'session/title': {
          if (typeof data.title === 'string' && data.title.trim().length > 0) {
            record.title = data.title.trim();
            record.titleSource = data.source ?? null;
          }
          break;
        }
        case 'working-directory/change': {
          if (typeof data.cwd === 'string' && data.cwd.length > 0) record.cwd = data.cwd;
          break;
        }
        case 'approval/asked': {
          record.approvals += 1;
          record.waitingApproval = { id: data.id, tool: data.toolName, call_id: data.callId };
          pushObservedEvent(record, 'approval/asked', { id: data.id, tool: data.toolName });
          break;
        }
        case 'approval/decided': {
          record.waitingApproval = undefined;
          break;
        }
        case 'job/registered': {
          registerManagedJob(data);
          pushObservedEvent(record, 'job/registered', { job_id: data?.jobId, kind: data?.kind, label: preview(String(data?.label ?? ''), 120) });
          break;
        }
        case 'job/settled': {
          settleManagedJob(data);
          pushObservedEvent(record, 'job/settled', { job_id: data?.jobId, status: data?.status, detail: data?.detail });
          break;
        }
        default:
          break;
      }
    } catch (error) {
      // Observation must never break foreign sessions.
      try {
        ctx.logger.warn(`dsh-codex-bridge: observation failed: ${errorChain(error)}`);
      } catch {
        // ignore
      }
    }
  }

  function handleObservedAgentStatus(statusEvent) {
    if (settings.observeAll !== true) return;
    const agent = statusEvent?.agent;
    const sessionId = agent?.id ?? statusEvent?.sessionId;
    if (typeof sessionId !== 'string') return;
    try {
      const record = observationOf(sessionId);
      record.known = true;
      if (record.cwd === undefined) record.cwd = agent?.session?.header?.cwd;
      if (record.createdAt === undefined) record.createdAt = agent?.session?.header?.createdAt;
      if (statusEvent?.status === 'running') {
        record.state = 'running';
        record.updatedAt = Date.now();
      } else if (record.pendingTools.size === 0) {
        record.state = 'idle';
        record.updatedAt = Date.now();
      }
    } catch (error) {
      try {
        ctx.logger.warn(`dsh-codex-bridge: observation status failed: ${errorChain(error)}`);
      } catch {
        // ignore
      }
    }
  }

  function handleObservedAgentError(errorEvent) {
    if (settings.observeAll !== true) return;
    const agent = errorEvent?.agent;
    const sessionId = agent?.id;
    if (typeof sessionId !== 'string') return;
    try {
      const record = observationOf(sessionId);
      record.known = true;
      record.error = errorChain(errorEvent?.error);
      record.state = 'idle';
      record.updatedAt = Date.now();
      pushObservedEvent(record, 'session/error', { error: record.error });
    } catch {
      // ignore
    }
  }

  function messageText(content) {
    if (!Array.isArray(content)) return '';
    return content
      .filter((block) => block?.type === 'text' && typeof block.text === 'string')
      .map((block) => block.text)
      .join('');
  }

  async function hydrateTitles(records) {
    const query = ctx.get('sessionQuery');
    if (query === undefined || typeof query.readTitleSnapshots !== 'function') return;
    const pending = records.filter((record) => record.title === undefined
      && record.titleChecking !== true
      && (record.titleAttempts ?? 0) < 2
      && taskForSession(record.sessionId) === undefined);
    if (pending.length === 0) return;
    for (const record of pending) {
      record.titleAttempts = (record.titleAttempts ?? 0) + 1;
      record.titleChecking = true;
    }
    const done = () => {
      for (const record of pending) record.titleChecking = false;
    };
    try {
      const results = await query.readTitleSnapshots(pending.map((record) => record.sessionId));
      const byId = new Map();
      for (const result of results ?? []) {
        if (result?.status === 'fulfilled' && typeof result.value?.session?.id === 'string') {
          byId.set(result.value.session.id, result.value.title);
        }
      }
      for (const record of pending) {
        const snapshot = byId.get(record.sessionId);
        const title = typeof snapshot?.title === 'string' ? snapshot.title : undefined;
        if (title !== undefined && title.trim().length > 0) {
          record.title = title.trim();
          record.titleSource = 'log';
        }
      }
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: title hydration failed: ${errorChain(error)}`);
    } finally {
      done();
    }
  }

  async function hydrateObservedFromLog(record) {
    if (record.hydrated === true) return record;
    const query = ctx.get('sessionQuery');
    if (query === undefined || typeof query.readSession !== 'function') return record;
    record.hydrated = true;
    try {
      const log = await query.readSession(record.sessionId);
      let title;
      let lastText = '';
      for (const event of log?.events ?? []) {
        const data = event?.data ?? {};
        switch (event?.type) {
          case 'turn/start':
            record.turns += 1;
            break;
          case 'tool/call':
            record.toolCalls += 1;
            break;
          case 'tool/result':
            if (data.message?.isError === true) record.failedToolCalls += 1;
            break;
          case 'user/message': {
            record.userMessages += 1;
            if (title === undefined) {
              const text = messageText(data.content).replace(/\s+/g, ' ').trim();
              if (text.length > 0) title = text.slice(0, 90);
            }
            break;
          }
          case 'session/title':
            if (typeof data.title === 'string' && data.title.trim().length > 0) title = data.title.trim();
            break;
          case 'assistant/message': {
            const text = messageText(data.message?.content).trim();
            if (text.length > 0) lastText = text;
            break;
          }
          case 'turn/end': {
            const kind = data.reason?.kind;
            if (kind === 'error') record.error = data.reason?.error?.message ?? 'turn failed';
            break;
          }
          default:
            break;
        }
      }
      if (record.title === undefined && title !== undefined) {
        record.title = title;
        record.titleSource = 'log';
      }
      if (lastText.length > 0 && record.finalText.length === 0) {
        record.finalText = capText(lastText) ?? '';
        record.text = capText(lastText) ?? '';
      }
      record.state = 'idle';
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: log hydration failed for ${record.sessionId}: ${errorChain(error)}`);
    }
    return record;
  }

  async function hydrateObservation(sessionId) {
    const record = observationOf(sessionId);
    if (record.known) return record;
    const agent = agentOfSession(sessionId);
    if (agent !== undefined) {
      record.known = true;
      record.state = agent.status ?? record.state;
      record.headerOrigin = agent.session?.header?.origin ?? record.headerOrigin;
      record.cwd = record.cwd ?? agent.session?.header?.cwd;
      record.createdAt = record.createdAt ?? agent.session?.header?.createdAt;
      return record;
    }
    const persistence = ctx.get('sessionPersistence');
    if (persistence !== undefined && typeof persistence.stat === 'function') {
      try {
        const stat = await persistence.stat(sessionId, {});
        const header = stat?.header;
        if (header !== undefined && header !== null) {
          record.known = true;
          record.cwd = header.cwd ?? record.cwd;
          record.title = record.title ?? (typeof header.title === 'string' ? header.title : undefined);
          record.createdAt = header.createdAt ?? record.createdAt;
          record.headerOrigin = header.origin ?? record.headerOrigin;
          record.updatedAt = header.updatedAt ?? record.createdAt ?? record.updatedAt;
          record.state = 'idle';
          await hydrateObservedFromLog(record);
        }
      } catch {
        // unknown session id: leave record unhydrated
      }
    }
    return record;
  }

  async function listSessions(params) {
    const wanted = typeof params.cwd === 'string' && params.cwd.length > 0 ? normaliseCwd(params.cwd) : undefined;
    const merged = new Map();
    for (const record of observed.values()) merged.set(record.sessionId, record);
    const persistence = ctx.get('sessionPersistence');
    if (persistence !== undefined && typeof persistence.list === 'function') {
      let entries = [];
      try {
        entries = await persistence.list({});
      } catch (error) {
        ctx.logger.warn(`dsh-codex-bridge: session list failed: ${errorChain(error)}`);
      }
      for (const item of entries ?? []) {
        const header = item?.header ?? item;
        if (header === undefined || header === null || typeof header.id !== 'string') continue;
        if (merged.has(header.id)) continue;
        const record = observationOf(header.id);
        record.known = true;
        record.cwd = header.cwd ?? record.cwd;
        record.createdAt = header.createdAt ?? record.createdAt;
        record.updatedAt = header.updatedAt ?? header.createdAt ?? record.updatedAt;
        record.headerOrigin = header.origin ?? record.headerOrigin;
        if (record.title === undefined && typeof header.title === 'string') record.title = header.title;
        merged.set(header.id, record);
      }
    }
    const list = [];
    for (const record of merged.values()) {
      if (record.known !== true) continue;
      if (wanted !== undefined) {
        const recordCwd = record.cwd ?? agentOfSession(record.sessionId)?.session?.header?.cwd;
        if (recordCwd === undefined || normaliseCwd(recordCwd, wanted) !== wanted) continue;
      }
      if (params.running === true) {
        const liveAgent = agentOfSession(record.sessionId);
        const running = record.state === 'running' || (liveAgent !== undefined && liveAgent.status === 'running');
        if (!running) continue;
      }
      list.push(record);
    }
    await hydrateTitles(list);
    if (params.text === true) {
      for (const record of list) {
        if (agentOfSession(record.sessionId) === undefined && record.hydrated !== true) {
          await hydrateObservedFromLog(record);
        }
      }
    }
    const views = list.map((record) => observedView(record, { text: params.text === true, tail: params.tail ?? 0 }));
    views.sort((left, right) => (right.updated_at ?? 0) - (left.updated_at ?? 0));
    return views.slice(0, params.limit ?? 30);
  }

  async function waitForObservedIdle(record, timeoutMs, options = {}) {
    const deadline = Date.now() + Math.max(1000, Math.min(timeoutMs, WAIT_TIMEOUT_MS));
    for (;;) {
      const agent = agentOfSession(record.sessionId);
      const busy = record.state === 'running'
        || record.pendingTools.size > 0
        || (agent !== undefined && agent.status === 'running');
      if (!busy || Date.now() > deadline) break;
      await sleep(400);
    }
    return observedView(record, { text: options.text !== false, tail: options.tail ?? 0 });
  }

  async function cancelObservedSession(record) {
    const agent = agentOfSession(record.sessionId);
    if (agent === undefined) {
      return { ok: false, error: `no live agent for session ${record.sessionId}; only sessions active in this DSH process can be cancelled` };
    }
    if (agent.status !== 'running' && record.state !== 'running') {
      return { ok: false, error: 'session is not running' };
    }
    try {
      const task = taskForSession(record.sessionId);
      if (task !== undefined) task.cancelRequested = true;
      agent.cancel({ kind: 'user', source: 'codex', reason: 'cancelled from Codex' });
    } catch (error) {
      return { ok: false, error: errorChain(error) };
    }
    record.state = 'idle';
    record.updatedAt = Date.now();
    pushObservedEvent(record, 'session/cancel', {});
    return { ok: true, session: observedView(record, { text: true, tail: 20 }) };
  }

  //#endregion

  //#region background watchers

  /**
   * Detached scripts are invisible to session state: DSH finishes the tool call
   * that started `Start-Process` / `nohup` and the session goes idle while the
   * experiment keeps writing checkpoints. A watch tracks the launched process
   * (by command line) and/or the files it writes, so Codex can answer
   * "is the experiment still running, and how far is it?" without guessing.
   */
  const watches = new Map();
  const WATCH_LIMIT = 200;
  const WATCH_SIGNATURE_TTL_MS = 5 * 60 * 1000;
  const BACKGROUND_MARKERS = /start-process|start-job|start-threadjob|nohup|setsid|disown|schtasks\s+\/create|systemd-run/i;

  let processCache = { at: 0, procs: [], error: undefined };

  function parseToolArguments(argumentsValue) {
    if (typeof argumentsValue !== 'string') return {};
    try {
      const parsed = JSON.parse(argumentsValue);
      if (parsed !== null && typeof parsed === 'object') return parsed;
      return { command: String(parsed) };
    } catch {
      return { command: argumentsValue };
    }
  }

  function toolCommand(toolName, argumentsValue) {
    const parsed = parseToolArguments(argumentsValue);
    for (const key of ['command', 'cmd', 'script', 'code', 'shell', 'input']) {
      const value = parsed[key];
      if (typeof value === 'string' && value.trim().length > 0) return value;
    }
    if (Array.isArray(parsed.args)) {
      const joined = parsed.args.filter((item) => typeof item === 'string').join(' ');
      if (joined.trim().length > 0) return joined;
    }
    return typeof argumentsValue === 'string' ? argumentsValue : '';
  }

  function absolutePath(rawPath, cwd) {
    if (path.isAbsolute(rawPath)) return path.normalize(rawPath);
    return path.resolve(cwd ?? settings.defaultCwd ?? process.cwd(), rawPath);
  }

  function extractLaunchFiles(command) {
    const files = new Set();
    const redirect = /(?:\d?>>?)\s*["']?([^"'\s;&|<>]+)["']?/g;
    let match;
    while ((match = redirect.exec(command)) !== null) {
      const candidate = match[1];
      if (/\.(?:log|txt|json|jsonl|ndjson|csv|out|err|tsv|yaml|yml)$/i.test(candidate)) files.add(candidate);
    }
    return [...files];
  }

  function extractScript(command) {
    const match = command.match(/([A-Za-z0-9_./\\:-]+\.(?:py|ps1|sh|js|cjs|mjs|bat|cmd|r|jl))\b/);
    return match === null ? undefined : match[1];
  }

  function extractProcessNeedles(command) {
    const needles = new Set();
    const commandFlag = /-(?:Command|ArgumentList)\s+(.+)$/i.exec(command);
    if (commandFlag !== null) {
      const text = commandFlag[1].replace(/^['"]/, '').replace(/\s*-\w+.*$/, '').trim();
      if (text.length >= 12) needles.add(text.slice(0, 220));
    }
    const quoted = command.match(/['"]([^'"]{12,220})['"]/g) ?? [];
    for (const item of quoted.slice(0, 3)) needles.add(item.slice(1, -1));
    if (needles.size === 0 && command.trim().length >= 20) needles.add(command.trim().slice(0, 220));
    return [...needles].slice(0, 3);
  }

  function parseWmiDate(value) {
    if (typeof value !== 'string') return undefined;
    const epoch = /\/Date\((\d+)\)\//.exec(value);
    if (epoch !== null) return Number(epoch[1]);
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? undefined : parsed;
  }

  function runProcess(file, args, timeoutMs) {
    return new Promise((resolve, reject) => {
      execFile(file, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true }, (error, stdout) => {
        if (error !== null && error !== undefined) {
          reject(error);
          return;
        }
        resolve(stdout ?? '');
      });
    });
  }

  async function tasklistSnapshot() {
    if (process.platform !== 'win32') return { procs: [], error: 'tasklist is only available on Windows' };
    try {
      const output = await runProcess('tasklist', ['/FO', 'CSV', '/NH'], 10000);
      const procs = [];
      for (const line of String(output).split(/\r?\n/)) {
        const match = line.match(/^"([^"]+)","(\d+)"/);
        if (match === null) continue;
        const pid = Number(match[2]);
        procs.push({ pid, parent_pid: undefined, createdAt: undefined, name: match[1], commandline: '' });
      }
      return { procs: procs.filter((item) => item.pid !== process.pid && item.pid !== process.ppid), error: undefined };
    } catch (error) {
      return { procs: [], error: errorChain(error) };
    }
  }

  async function pidAlive(pid) {
    if (!Number.isFinite(pid) || pid <= 0) return false;
    try {
      const output = await runProcess('powershell.exe', ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command',
        `if (Get-Process -Id ${Math.round(pid)} -ErrorAction SilentlyContinue) { 'ALIVE' } else { 'GONE' }`], 8000);
      return String(output).includes('ALIVE');
    } catch (error) {
      return false;
    }
  }

  async function processSnapshot(force = false) {
    const now = Date.now();
    if (!force && now - processCache.at < 5000) return processCache;
    try {
      const script = 'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,CreationDate,Name,CommandLine | ConvertTo-Json -Compress';
      const output = await runProcess(process.platform === 'win32' ? 'powershell.exe' : 'ps', process.platform === 'win32'
        ? ['-NoProfile', '-NonInteractive', '-NoLogo', '-Command', script]
        : ['-eo', 'pid=,ppid=,lstart=,comm=,args='], 12000);
      if (typeof output === 'string' && output.trim().length > 0 && process.platform === 'win32') {
        const parsed = JSON.parse(output.trim());
        const list = Array.isArray(parsed) ? parsed : [parsed];
        const procs = list
          .map((item) => ({
            pid: Number(item.ProcessId),
            parent_pid: Number(item.ParentProcessId),
            createdAt: parseWmiDate(item.CreationDate),
            name: typeof item.Name === 'string' ? item.Name : '',
            commandline: typeof item.CommandLine === 'string' ? item.CommandLine : '',
          }))
          .filter((item) => Number.isFinite(item.pid) && item.pid !== process.pid && item.pid !== process.ppid);
        processCache = { at: Date.now(), procs, error: undefined };
      } else {
        processCache = { at: Date.now(), procs: [], error: undefined };
      }
    } catch (error) {
      const fallback = await tasklistSnapshot();
      processCache = {
        at: Date.now(),
        procs: fallback.procs.length > 0 ? fallback.procs : processCache.procs,
        error: `cim: ${errorChain(error)}${fallback.error === undefined ? ' (tasklist fallback: names only)' : `; tasklist: ${fallback.error}`}`,
      };
    }
    return processCache;
  }

  async function resolveMatchedProcesses(snapshot, matcher) {
    if (matcher === undefined) return [];
    if (Number.isFinite(matcher.pid) && matcher.pid > 0) {
      const byPid = (snapshot?.procs ?? []).filter((item) => item.pid === matcher.pid);
      if (byPid.length > 0) return byPid;
      if (await pidAlive(matcher.pid)) return [{ pid: matcher.pid, parent_pid: undefined, createdAt: undefined, name: '', commandline: '' }];
      return [];
    }
    return matchingProcesses(snapshot, matcher);
  }

  function matchingProcesses(snapshot, matcher) {
    if (matcher === undefined || snapshot === undefined) return [];
    if (Number.isFinite(matcher.pid) && matcher.pid > 0) {
      const byPid = snapshot.procs.filter((item) => item.pid === matcher.pid);
      if (byPid.length > 0) {
        // A recycled PID is not our process: require the creation time to be
        // compatible with when the watch was created (or the recorded start).
        const expected = Number.isFinite(matcher.pidCreatedAt) ? matcher.pidCreatedAt : matcher.since;
        if (!Number.isFinite(expected)) return byPid;
        const compatible = byPid.filter((item) => !Number.isFinite(item.createdAt) || Math.abs(item.createdAt - expected) <= 120000);
        if (compatible.length > 0) return compatible;
      }
    }
    const needles = [matcher.cmdline, ...(Array.isArray(matcher.cmdlines) ? matcher.cmdlines : [])]
      .filter((item) => typeof item === 'string' && item.trim().length >= 6)
      .map((item) => item.toLowerCase());
    if (needles.length === 0) return [];
    const since = Number.isFinite(matcher.since) ? matcher.since : 0;
    return snapshot.procs.filter((item) => {
      if (since > 0 && Number.isFinite(item.createdAt) && item.createdAt < since - 120000) return false;
      const lowered = item.commandline.toLowerCase();
      // Never match DSH's own tool runner / bridge shell: their command lines embed the
      // very command text we are searching for.
      if (lowered.includes('dsh-subprocess-local') || lowered.includes('dsh-codex-bridge')) return false;
      return needles.some((needle) => lowered.includes(needle));
    });
  }

  /**
   * Decode a tail of bytes without trusting the writer's encoding: logs get
   * appended by PowerShell (UTF-16LE by default), cmd redirection (ANSI/GBK)
   * and Python (UTF-8) into the same file.
   */
  /**
   * A Windows log can be written by two producers with different encodings:
   * `Out-File` writes UTF-16LE, a later `Add-Content` may append plain ASCII.
   * The pure-ASCII suffix is detected so both halves decode correctly.
   */
  function asciiTailLength(buffer) {
    let length = 0;
    for (let index = buffer.length - 1; index >= 0; index -= 1) {
      const byte = buffer[index];
      if (byte === 0 || byte >= 0x80) break;
      length += 1;
    }
    return length;
  }

  function decodeUtf16WithAsciiTail(buffer, bigEndian) {
    const suffix = asciiTailLength(buffer);
    if (suffix > 0 && (buffer.length - suffix) % 2 === 0) {
      let prefix = Buffer.from(buffer.subarray(0, buffer.length - suffix));
      if (bigEndian) prefix.swap16();
      return prefix.toString('utf16le') + buffer.subarray(buffer.length - suffix).toString('latin1');
    }
    let swapped = bigEndian ? Buffer.from(buffer) : buffer;
    if (bigEndian) swapped.swap16();
    return swapped.toString('utf16le');
  }

  function decodeLogTail(buffer) {
    if (buffer.length === 0) return { text: '', encoding: 'utf-8' };
    if (buffer.length >= 2 && buffer[0] === 0xff && buffer[1] === 0xfe) {
      const body = buffer.subarray(2);
      const suffix = asciiTailLength(body);
      if (suffix > 0 && (body.length - suffix) % 2 === 0) {
        return { text: decodeUtf16WithAsciiTail(body, false), encoding: 'utf-16le' };
      }
      return { text: body.toString('utf16le'), encoding: 'utf-16le' };
    }
    if (buffer.length >= 2 && buffer[0] === 0xfe && buffer[1] === 0xff) {
      const body = buffer.subarray(2);
      const suffix = asciiTailLength(body);
      if (suffix > 0 && (body.length - suffix) % 2 === 0) {
        return { text: decodeUtf16WithAsciiTail(body, true), encoding: 'utf-16be' };
      }
      const swapped = Buffer.from(body);
      swapped.swap16();
      return { text: swapped.toString('utf16le'), encoding: 'utf-16be' };
    }
    if (buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf) {
      return { text: buffer.subarray(3).toString('utf8'), encoding: 'utf-8' };
    }
    const sample = Math.min(buffer.length, 8192);
    let evenNul = 0;
    let oddNul = 0;
    for (let index = 0; index < sample; index += 1) {
      if (buffer[index] !== 0) continue;
      if (index % 2 === 0) evenNul += 1;
      else oddNul += 1;
    }
    if (oddNul > sample * 0.15 && evenNul < sample * 0.02) {
      return { text: decodeUtf16WithAsciiTail(buffer, false), encoding: 'utf-16le' };
    }
    if (evenNul > sample * 0.15 && oddNul < sample * 0.02) {
      return { text: decodeUtf16WithAsciiTail(buffer, true), encoding: 'utf-16be' };
    }
    try {
      return { text: new TextDecoder('utf-8', { fatal: true }).decode(buffer), encoding: 'utf-8' };
    } catch {
      try {
        return { text: new TextDecoder('gbk').decode(buffer), encoding: 'gbk' };
      } catch {
        return { text: buffer.toString('latin1'), encoding: 'latin1' };
      }
    }
  }

  async function countNewlines(filePath, size) {
    const handle = await fs.promises.open(filePath, 'r');
    try {
      const chunk = Buffer.alloc(1024 * 1024);
      let position = 0;
      let newlines = 0;
      let lastByte = 0x0a;
      while (position < size) {
        const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
        if (bytesRead <= 0) break;
        for (let index = 0; index < bytesRead; index += 1) {
          if (chunk[index] === 0x0a) newlines += 1;
          lastByte = chunk[index];
        }
        position += bytesRead;
        if (bytesRead < chunk.length) break;
      }
      return { newlines, endsWithNewline: lastByte === 0x0a || size === 0 };
    } finally {
      await handle.close();
    }
  }

  /**
   * Progress sources, in reliability order: a line/JSON counter over a
   * checkpoint file beats a regex over a log that may stay silent for hours.
   */
  async function readProgress(spec, stat) {
    const progress = spec.progress;
    if (progress === undefined || progress === null) return undefined;
    const kind = progress.kind === 'lines' || progress.kind === 'json_rows' ? progress.kind : 'regex';
    if (kind === 'lines') {
      const { newlines, endsWithNewline } = await countNewlines(spec.path, stat.size);
      const total = newlines + (endsWithNewline ? 0 : 1);
      const skip = Number.isFinite(progress.skip) && progress.skip > 0 ? Math.round(progress.skip) : 0;
      return { kind: 'lines', source: spec.path, total, rows: Math.max(0, total - skip), skip };
    }
    if (kind === 'json_rows') {
      if (stat.size > 32 * 1024 * 1024) return { kind: 'json_rows', source: spec.path, error: 'file too large to parse' };
      const raw = await fs.promises.readFile(spec.path, 'utf8');
      const parsed = JSON.parse(raw);
      let rows;
      if (Array.isArray(parsed)) rows = parsed.length;
      else if (parsed !== null && typeof parsed === 'object') {
        const key = typeof progress.key === 'string' && progress.key.length > 0 ? progress.key : undefined;
        const value = key === undefined ? parsed : parsed[key];
        rows = Array.isArray(value) ? value.length : value !== null && typeof value === 'object' ? Object.keys(value).length : undefined;
      }
      return { kind: 'json_rows', source: spec.path, rows: Number.isFinite(rows) ? rows : undefined };
    }
    if (typeof progress.regex !== 'string' || progress.regex.length === 0) return undefined;
    return inspectWithRegex(spec, progress.regex, stat);
  }

  async function inspectWithRegex(spec, pattern, stat) {
    const handle = await fs.promises.open(spec.path, 'r');
    try {
      const start = Math.max(0, stat.size - 65536);
      const buffer = Buffer.alloc(stat.size - start);
      await handle.read(buffer, 0, buffer.length, start);
      const decoded = decodeLogTail(buffer);
      let text = decoded.text;
      const cut = text.indexOf('\n');
      if (start > 0 && cut >= 0 && cut < text.length - 1) text = text.slice(cut + 1);
      const regex = new RegExp(pattern, 'g');
      let last;
      let match;
      while ((match = regex.exec(text)) !== null) {
        if (match[0].length > 0) last = match[0];
        if (regex.lastIndex === match.index) regex.lastIndex += 1;
      }
      return {
        kind: 'regex',
        source: spec.path,
        encoding: decoded.encoding,
        value: last === undefined ? undefined : last.trim(),
      };
    } finally {
      await handle.close();
    }
  }

  async function inspectFile(spec) {
    const filePath = spec.path;
    const view = { path: filePath, exists: false };
    if (typeof spec.progressRegex === 'string' && spec.progressRegex.length > 0) view.progress_regex = spec.progressRegex;
    try {
      const stat = await fs.promises.stat(filePath);
      view.exists = true;
      view.is_dir = stat.isDirectory();
      view.size = stat.size;
      view.updated_at = new Date(stat.mtimeMs).toISOString();
      view.age_seconds = Math.max(0, Math.round((Date.now() - stat.mtimeMs) / 1000));
      if (!stat.isDirectory() && stat.size > 0) {
        try {
          const measured = await readProgress(
            { ...spec, progress: spec.progress ?? (typeof spec.progressRegex === 'string' && spec.progressRegex.length > 0 ? { kind: 'regex', regex: spec.progressRegex } : undefined) },
            stat,
          );
          if (measured !== undefined) {
            view.progress_kind = measured.kind;
            if (measured.rows !== undefined) view.rows = measured.rows;
            if (measured.total !== undefined) view.progress_total = measured.total;
            if (measured.encoding !== undefined) view.encoding = measured.encoding;
            if (typeof measured.value === 'string') view.progress = measured.value;
            if (typeof measured.error === 'string') view.progress_error = measured.error;
          }
        } catch (error) {
          view.progress_error = errorChain(error);
        }
      }
    } catch (error) {
      view.error = errorChain(error);
    }
    return view;
  }

  function normaliseProgressSpec(spec) {
    if (spec === undefined || spec === null) return undefined;
    if (typeof spec === 'string') return spec.length > 0 ? { kind: 'regex', regex: spec } : undefined;
    if (typeof spec !== 'object') return undefined;
    const kind = spec.kind === 'lines' ? 'lines' : spec.kind === 'json_rows' ? 'json_rows' : 'regex';
    if (kind === 'lines') {
      return { kind, skip: Number.isFinite(spec.skip) && spec.skip > 0 ? Math.round(spec.skip) : undefined };
    }
    if (kind === 'json_rows') {
      return { kind, key: typeof spec.key === 'string' && spec.key.length > 0 ? spec.key : undefined };
    }
    const regex = typeof spec.regex === 'string' ? spec.regex : undefined;
    return regex === undefined || regex.length === 0 ? undefined : { kind: 'regex', regex };
  }

  function createWatch(input) {
    const now = Date.now();
    const files = Array.isArray(input.files)
      ? input.files
        .filter((item) => item !== null && typeof item === 'object' && typeof item.path === 'string' && item.path.trim().length > 0)
        .map((item) => ({
          path: absolutePath(item.path, input.cwd),
          progressRegex: typeof item.progress_regex === 'string' && item.progress_regex.length > 0 ? item.progress_regex : undefined,
          progress: normaliseProgressSpec(item.progress ?? (typeof item.progress_regex === 'string' && item.progress_regex.length > 0 ? { kind: 'regex', regex: item.progress_regex } : (typeof item.progress === 'string' ? { kind: 'regex', regex: item.progress } : undefined))),
        }))
      : [];
    let matcher;
    if (input.processMatch !== undefined && input.processMatch !== null) {
      const cmdlines = Array.isArray(input.processMatch.cmdlines)
        ? input.processMatch.cmdlines.filter((item) => typeof item === 'string')
        : [];
      const cmdline = typeof input.processMatch.cmdline === 'string' ? input.processMatch.cmdline : undefined;
      const pid = Number.isFinite(input.processMatch.pid) ? input.processMatch.pid : undefined;
      if (cmdline !== undefined || cmdlines.length > 0 || pid !== undefined) {
        // Manual watches must see processes that started long before the watch
        // (a background experiment is exactly that case); only auto-detected
        // launches are bounded by their launch time.
        const since = Number.isFinite(input.processMatch.since)
          ? input.processMatch.since
          : input.kind === 'auto'
            ? now
            : undefined;
        matcher = {
          cmdline,
          cmdlines,
          pid,
          since,
          pidCreatedAt: Number.isFinite(input.processMatch.pidCreatedAt) ? input.processMatch.pidCreatedAt : undefined,
        };
      }
    }
    if (files.length === 0 && matcher === undefined) return undefined;
    const signature = input.signature ?? `${files.map((item) => item.path).join('|')}#${matcher?.cmdline ?? matcher?.cmdlines?.join('|') ?? ''}#${matcher?.pid ?? ''}#${input.sessionId ?? ''}`;
    for (const existing of watches.values()) {
      if (existing.signature === signature && now - existing.createdAt < WATCH_SIGNATURE_TTL_MS) return existing;
    }
    const label = files.length > 0 ? files.map((item) => path.basename(item.path)).join(', ') : truncate(matcher?.cmdline ?? matcher?.cmdlines?.[0] ?? 'process', 60);
    const watch = {
      id: `watch-${randomUUID()}`,
      name: typeof input.name === 'string' && input.name.trim().length > 0 ? input.name.trim().slice(0, 120) : `watch ${label}`,
      kind: input.kind === 'auto' ? 'auto' : 'manual',
      sessionId: typeof input.sessionId === 'string' ? input.sessionId : undefined,
      files,
      processMatch: matcher,
      launchCallId: typeof input.launchCallId === 'string' ? input.launchCallId : undefined,
      staleSeconds: Number.isFinite(input.staleSeconds) && input.staleSeconds > 0 ? Math.min(Math.round(input.staleSeconds), 86400) : 120,
      createdAt: now,
      lastCheckedAt: undefined,
      lastState: undefined,
      lastProgress: new Map(),
      signature,
    };
    watches.set(watch.id, watch);
    while (watches.size > WATCH_LIMIT) {
      const oldest = [...watches.values()].sort((left, right) => left.createdAt - right.createdAt)[0];
      watches.delete(oldest.id);
    }
    return watch;
  }

  function detectBackgroundLaunch(sessionId, data) {
    try {
      if (settings.observeAll !== true) return;
      const toolName = typeof data?.name === 'string' ? data.name : '';
      const command = toolCommand(toolName, data?.arguments);
      if (typeof command !== 'string' || command.length === 0 || !BACKGROUND_MARKERS.test(command)) return;
      const record = observed.get(sessionId);
      const cwd = record?.cwd ?? settings.defaultCwd ?? process.cwd();
      const files = extractLaunchFiles(command).map((filePath) => ({ path: absolutePath(filePath, cwd) }));
      const script = extractScript(command);
      const matcher = script === undefined
        ? { cmdlines: extractProcessNeedles(command) }
        : { cmdline: script };
      const watch = createWatch({
        kind: 'auto',
        sessionId,
        cwd,
        name: `${toolName.length > 0 ? toolName : 'shell'}: ${truncate(script ?? command, 60)}`,
        files,
        processMatch: matcher,
        launchCallId: typeof data?.callId === 'string' ? data.callId : undefined,
        staleSeconds: 180,
      });
      if (watch !== undefined && record !== undefined) {
        pushObservedEvent(record, 'watch/auto', { watch_id: watch.id, name: watch.name, files: files.length });
      }
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: background launch detection failed: ${errorChain(error)}`);
    }
  }

  function augmentWatchFromToolResult(watch, text) {
    if (typeof text !== 'string' || text.length === 0) return;
    let changed = false;
    if (watch.processMatch !== undefined && Number.isFinite(watch.processMatch.pid) !== true) {
      const pidMatch = text.match(/\b(?:PID|ProcessId)\s*[:=]\s*(\d{2,10})/i);
      if (pidMatch !== null) {
        watch.processMatch.pid = Number(pidMatch[1]);
        watch.processMatch.since = Math.min(watch.processMatch.since ?? Date.now(), Date.now());
        changed = true;
      }
    }
    const pathMatches = text.match(/[A-Za-z]:\\[^"'\r\n<>|*?]+?\.(?:log|txt|json|jsonl|ndjson|csv|out|err|tsv|yaml|yml)\b/g);
    if (Array.isArray(pathMatches)) {
      for (const candidate of pathMatches.slice(0, 6)) {
        const filePath = candidate.trim();
        if (filePath.length === 0) continue;
        if (watch.files.some((item) => item.path.toLowerCase() === filePath.toLowerCase())) continue;
        watch.files.push({ path: filePath });
        changed = true;
      }
    }
    if (changed) watch.updatedAt = Date.now();
  }

  async function watchStatus(watch) {
    const snapshot = await processSnapshot();
    const matcher = watch.processMatch;
    const procs = await resolveMatchedProcesses(snapshot, matcher);
    let processState;
    if (matcher === undefined) processState = 'not_configured';
    else if (snapshot.error !== undefined) processState = 'unavailable';
    else processState = procs.length > 0 ? 'matched' : 'not_found';
    const files = [];
    for (const spec of watch.files) {
      const view = await inspectFile(spec);
      const previous = watch.lastProgress.get(spec.path);
      const current = view.rows !== undefined ? `rows:${view.rows}` : typeof view.progress === 'string' ? view.progress : undefined;
      if (current !== undefined) {
        view.changed_since_last_check = previous !== undefined && previous !== current;
        watch.lastProgress.set(spec.path, current);
      }
      files.push(view);
    }
    const age = (view) => (Number.isFinite(view.age_seconds) ? view.age_seconds : Number.POSITIVE_INFINITY);
    const existingFiles = files.filter((view) => view.exists === true);
    const recentlyTouched = existingFiles.filter((view) => age(view) <= watch.staleSeconds);
    const progressed = files.filter((view) => view.changed_since_last_check === true);
    let state;
    let verdict;
    if (processState === 'matched') {
      state = 'running';
      verdict = 'alive';
    } else if (processState === 'unavailable') {
      state = 'unknown';
      verdict = 'unconfirmed';
    } else if (progressed.length > 0) {
      state = 'progress_advanced';
      verdict = 'active_but_unconfirmed';
    } else if (recentlyTouched.length > 0) {
      state = 'file_touched';
      verdict = 'active_but_unconfirmed';
    } else if (processState === 'not_found' && existingFiles.length > 0) {
      state = 'quiet';
      verdict = 'unconfirmed';
    } else {
      state = 'unknown';
      verdict = 'unconfirmed';
    }
    watch.lastState = state;
    watch.lastCheckedAt = Date.now();
    return {
      id: watch.id,
      name: watch.name,
      kind: watch.kind,
      state,
      verdict,
      process_state: processState,
      session_id: watch.sessionId ?? null,
      created_at: new Date(watch.createdAt).toISOString(),
      last_checked_at: new Date(watch.lastCheckedAt).toISOString(),
      stale_seconds: watch.staleSeconds,
      process: procs.slice(0, 3).map((item) => ({ pid: item.pid, name: item.name, created_at: item.createdAt === undefined ? null : new Date(item.createdAt).toISOString(), commandline: preview(item.commandline, 300) })),
      process_since: watch.processMatch?.since === undefined ? null : new Date(watch.processMatch.since).toISOString(),
      process_pid: watch.processMatch?.pid ?? null,
      process_scan_error: snapshot.error === undefined ? null : preview(snapshot.error, 300),
      files,
      summary: watchSummary({ state, verdict, processState, procs, files, staleSeconds: watch.staleSeconds, scanError: snapshot.error, progressed }),
    };
  }

  function watchSummary({ state, verdict, processState, procs, files, staleSeconds, scanError, progressed }) {
    const parts = [];
    if (processState === 'matched') {
      parts.push(`process confirmed alive: ${procs.slice(0, 2).map((item) => `${item.name || 'process'}(${item.pid})`).join(', ')}${procs.length > 2 ? ` +${procs.length - 2}` : ''}`);
    } else if (processState === 'unavailable') {
      parts.push(`process not confirmed: process query unavailable${typeof scanError === 'string' && scanError.length > 0 ? ` (${preview(scanError, 120)})` : ''}`);
    } else if (processState === 'not_configured') {
      parts.push('process not tracked (files only)');
    } else {
      parts.push('no matching process now (this alone does not prove it stopped)');
    }
    const newest = files
      .filter((view) => view.exists === true)
      .sort((left, right) => (left.age_seconds ?? 1e9) - (right.age_seconds ?? 1e9))[0];
    if (newest !== undefined) {
      const progressText = newest.rows !== undefined
        ? `progress ${newest.rows} rows`
        : typeof newest.progress === 'string'
          ? `progress ${newest.progress}`
          : newest.progress_kind === 'regex'
            ? 'no progress match yet'
            : 'no progress pattern configured';
      const delta = newest.changed_since_last_check === true ? 'advanced since last check' : newest.changed_since_last_check === false ? 'unchanged since last check' : 'first reading';
      parts.push(`${path.basename(newest.path)} updated ${newest.age_seconds}s ago; ${progressText} (${delta})`);
    } else if (files.length > 0) {
      parts.push(`watched file${files.length > 1 ? 's' : ''} not found`);
    }
    if (state === 'quiet') {
      parts.push(`quiet: no file update for more than ${staleSeconds}s and no process matched — a silent step or a finished run, not distinguishable from here`);
    }
    if (verdict === 'active_but_unconfirmed') {
      parts.push('file activity only: this says the file moved, not that it is still progressing');
    }
    return parts.join('; ');
  }

  async function listWatches(includeStatus) {
    const records = [...watches.values()].sort((left, right) => right.createdAt - left.createdAt);
    if (includeStatus !== true) return records.map((watch) => watchViewSummary(watch));
    return Promise.all(records.map((watch) => watchStatus(watch)));
  }

  function watchViewSummary(watch) {
    return {
      id: watch.id,
      name: watch.name,
      kind: watch.kind,
      state: watch.lastState ?? 'unknown',
      session_id: watch.sessionId ?? null,
      created_at: new Date(watch.createdAt).toISOString(),
      last_checked_at: watch.lastCheckedAt === undefined ? null : new Date(watch.lastCheckedAt).toISOString(),
    };
  }

  //#endregion

  //#region dsh managed jobs

  /**
   * DSH's own background-job ledger (`ctx.jobs`), as seen by the bridge.
   * Registrations come from session events (always available), live progress
   * and output from the jobs service (when the deployment registers it).
   */
  const managedJobs = new Map();
  const MANAGED_JOB_LIMIT = 400;

  function jobsService() {
    try {
      return ctx.get('jobs');
    } catch {
      return undefined;
    }
  }

  function registerManagedJob(data) {
    if (typeof data?.jobId !== 'string') return;
    const existing = managedJobs.get(data.jobId);
    managedJobs.set(data.jobId, {
      jobId: data.jobId,
      owner: data.owner,
      kind: data.kind,
      label: data.label,
      startedAt: data.startedAt,
      toolCall: data.toolCall,
      status: 'running',
      finishedAt: undefined,
      detail: undefined,
      progress: existing?.progress,
      lastEventAt: Date.now()
    });
    if (managedJobs.size > MANAGED_JOB_LIMIT) {
      const oldest = [...managedJobs.values()].sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0))[0];
      if (oldest !== undefined) managedJobs.delete(oldest.jobId);
    }
  }

  function settleManagedJob(data) {
    if (typeof data?.jobId !== 'string') return;
    const existing = managedJobs.get(data.jobId);
    if (existing === undefined) {
      managedJobs.set(data.jobId, {
        jobId: data.jobId,
        owner: data.owner,
        kind: data.kind,
        label: data.label,
        startedAt: data.startedAt,
        toolCall: data.toolCall,
        status: data.status ?? 'completed',
        finishedAt: data.finishedAt,
        detail: data.detail,
        progress: undefined,
        lastEventAt: Date.now()
      });
      return;
    }
    existing.status = data.status ?? 'completed';
    existing.finishedAt = data.finishedAt;
    existing.detail = data.detail;
    existing.progress = undefined;
    existing.lastEventAt = Date.now();
  }

  /**
   * A session's events only reach the bridge while its log stays open, so a
   * job can look live after it already settled. Ask the registry when it is
   * present; the record is ours to keep either way.
   */
  function reconcileManagedJob(job) {
    if (!jobIsLive(job)) return;
    const service = jobsService();
    if (service === undefined || job.removed === true) return;
    try {
      const view = service.get(job.jobId, job.owner);
      if (view === undefined) return;
      job.status = view.status;
      job.progress = view.progress;
      job.finishedAt = view.finishedAt;
      job.detail = view.detail;
    } catch {
      // removed or fenced: keep the last known state
    }
  }

  function managedJobText(job) {    const service = jobsService();
    if (service === undefined) return undefined;
    try {
      const view = service.get(job.jobId, job.owner);
      const output = view?.output;
      if (output === undefined) return undefined;
      const from = Math.max(output.earliest ?? 0, (output.total ?? 0) - 12000);
      const chunk = service.readAt(job.jobId, from, job.owner);
      const text = (chunk?.chunks ?? []).map((c) => c?.text ?? '').join('');
      return text === '' ? undefined : capText(text, 12000);
    } catch {
      return undefined;
    }
  }

  const TERMINAL_JOB_STATUS = new Set(['completed', 'killed', 'failed']);

  function jobIsLive(job) {
    if (job.finishedAt !== undefined) return false;
    return !TERMINAL_JOB_STATUS.has(job.status);
  }

  function managedJobView(job, options = {}) {
    const view = {
      job_id: job.jobId,
      kind: job.kind,
      label: job.label,
      owner_session: job.owner,
      status: job.status,
      running: jobIsLive(job),
      progress: job.progress,
      detail: job.detail,
      started_at: job.startedAt === undefined ? undefined : new Date(job.startedAt).toISOString(),
      finished_at: job.finishedAt === undefined ? undefined : new Date(job.finishedAt).toISOString()
    };
    if (options.text === true) {
      const text = managedJobText(job);
      if (text !== undefined) view.text = text;
    }
    return view;
  }

  function listManagedJobs(params = {}) {
    let list = [...managedJobs.values()];
    if (typeof params.session === 'string') list = list.filter((job) => job.owner === params.session);
    const liveOnly = params.live === true;
    if (liveOnly) list = list.filter((job) => jobIsLive(job));
    list.sort((a, b) => {
      const aLive = jobIsLive(a) ? 1 : 0;
      const bLive = jobIsLive(b) ? 1 : 0;
      if (aLive !== bLive) return bLive - aLive;
      return (b.startedAt ?? 0) - (a.startedAt ?? 0);
    });
    const limit = Math.max(1, Math.min(Number(params.limit) || 30, 200));
    for (const job of list.slice(0, 20)) reconcileManagedJob(job);
    return list.slice(0, limit).map((job) => managedJobView(job, { text: false }));
  }

  //#region task lifecycle

  function createTaskRecord(input) {
    const task = {
      taskId: `task-${randomUUID()}`,
      sessionId: input.sessionId,
      cwd: input.cwd,
      prompt: input.prompt,
      title: input.title,
      autoApprove: input.autoApprove,
      model: input.model,
      state: 'starting',
      createdAt: Date.now(),
      startedAt: null,
      finishedAt: null,
      lastActivityAt: Date.now(),
      lastTurnReason: undefined,
      agentError: undefined,
      turn: 0,
      sawTurn: false,
      cancelRequested: false,
      settled: false,
      error: null,
      assistantTexts: [],
      toolCalls: [],
      pendingTools: new Map(),
      pendingApproval: undefined,
      waiters: [],
      agent: undefined,
      handle: undefined,
    };
    tasks.set(task.taskId, task);
    taskBySession.set(task.sessionId, task.taskId);
    evictOldTasks();
    return task;
  }

  function evictOldTasks() {
    if (tasks.size <= settings.maxTasks) return;
    const terminal = [...tasks.values()]
      .filter((task) => TERMINAL_STATES.has(task.state))
      .sort((left, right) => left.lastActivityAt - right.lastActivityAt);
    for (const task of terminal) {
      if (tasks.size <= settings.maxTasks) break;
      tasks.delete(task.taskId);
      if (taskBySession.get(task.sessionId) === task.taskId) taskBySession.delete(task.sessionId);
      disposeHandle(task);
    }
  }

  function disposeHandle(task) {
    const handle = task.handle;
    task.handle = undefined;
    if (handle !== undefined && typeof handle.dispose === 'function') {
      try {
        Promise.resolve(handle.dispose()).catch((error) => {
          ctx.logger.warn(`dsh-codex-bridge: dispose failed: ${errorChain(error)}`);
        });
      } catch (error) {
        ctx.logger.warn(`dsh-codex-bridge: dispose failed: ${errorChain(error)}`);
      }
    }
  }

  async function sessionExists(sessionId) {
    const persistence = ctx.get('sessionPersistence');
    if (persistence === undefined || typeof persistence.stat !== 'function') return false;
    try {
      const stored = await persistence.stat(sessionId);
      // Backends may signal a missing session either by throwing or by
      // resolving with no value; treat only a real stored header as existing.
      if (stored === undefined || stored === null) return false;
      if (typeof stored !== 'object') return false;
      return true;
    } catch {
      return false;
    }
  }

  async function ensureAgent(task) {
    const existing = ctx.agents.get(task.sessionId);
    if (existing !== undefined) {
      task.agent = existing;
      task.cwd = existing.session?.header?.cwd ?? task.cwd;
      return existing;
    }
    const agentOptions = agentOptionsFor(task);
    const setup = (agentCtx) => mountPreset(task, agentCtx);
    let handle;
    if (await sessionExists(task.sessionId)) {
      try {
        handle = await ctx.agents.resume({
          resumeSessionId: task.sessionId,
          agentOptions,
          setup,
        });
      } catch (error) {
        // Stored metadata said the session exists but it could not be opened
        // (deleted between stat and open, or a different persistence backend).
        ctx.logger.warn(`dsh-codex-bridge: resume of ${task.sessionId} failed, starting a fresh session: ${errorChain(error)}`);
        handle = undefined;
      }
    }
    if (handle === undefined) {
      ensureDir(task.cwd);
      handle = await ctx.agents.create({
        sessionId: task.sessionId,
        meta: { cwd: task.cwd },
        agentOptions,
        setup,
      });
    }
    task.handle = handle;
    task.agent = handle.agent;
    task.cwd = handle.agent?.session?.header?.cwd ?? task.cwd;
    return handle.agent;
  }

  /**
   * Mount the deployment's default Agent preset when a preset roster exists,
   * mirroring what the Web GUI does for new sessions (system prompt, tools,
   * skills). Deployments without a roster simply run the base composition.
   */
  async function mountPreset(task, agentCtx) {
    const presets = ctx.get('agentPresets');
    if (presets === undefined || typeof presets.mount !== 'function') return;
    try {
      const resolved = await presets.resolve(settings.preset);
      if (resolved === undefined || resolved === null || typeof resolved.id !== 'string') return;
      await presets.mount(agentCtx, resolved.id);
      task.preset = resolved.id;
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: could not mount agent preset: ${errorChain(error)}`);
    }
  }

  async function watchCompletion(task) {
    const deadline = Date.now() + 90_000;
    while (!task.sawTurn && Date.now() < deadline) {
      if (task.settled || task.state === 'error') return;
      await sleep(150);
    }
    if (!task.sawTurn) {
      finishTask(task, undefined, new Error('the DSH agent never started a turn (message was not claimed)'));
      return;
    }
    const subagents = ctx.get('subagents');
    while (!task.settled) {
      try {
        await task.agent.whenIdle();
      } catch (error) {
        if (!task.settled) finishTask(task, undefined, error);
        return;
      }
      if (task.settled) return;
      const idleSeq = task.agent.session.seq;
      let children = false;
      try {
        if (typeof subagents?.waitForTreeWork === 'function') children = await subagents.waitForTreeWork(task.agent);
      } catch {
        children = false;
      }
      if (task.settled) return;
      if (children || task.agent.status !== 'idle' || task.agent.session.seq !== idleSeq) continue;
      finishTask(task);
      return;
    }
  }

  function finishTask(task, error, explicitError) {
    if (task.settled) return;
    task.settled = true;
    const verdict = finalState(task, error ?? explicitError);
    task.state = verdict.state;
    task.error = verdict.error ?? null;
    task.finishedAt = Date.now();
    task.lastActivityAt = Date.now();
    const waiters = task.waiters.splice(0);
    for (const waiter of waiters) {
      clearTimeout(waiter.timer);
      waiter.resolve(taskView(task));
    }
    if (TERMINAL_STATES.has(task.state)) {
      // Keep the agent alive briefly so the GUI can still show it live, then
      // release it. The session remains persisted and can be resumed.
      setTimeout(() => {
        if (tasks.get(task.taskId) === task && task.state !== 'running') disposeHandle(task);
      }, 5 * 60 * 1000).unref?.();
    }
  }

  function launch(task, prompt) {
    (async () => {
      try {
        const agent = await ensureAgent(task);
        if (task.settled) return;
        if (task.agentError !== undefined) {
          finishTask(task, new Error(task.agentError));
          return;
        }
        const message = {
          role: 'user',
          id: randomUUID(),
          content: [{ type: 'text', text: prompt }],
          source: { kind: 'user' },
        };
        task.state = 'running';
        task.startedAt = Date.now();
        task.lastActivityAt = Date.now();
        task.sawTurn = false;
        task.lastTurnReason = undefined;
        const accepted = agent.followup(message);
        if (accepted === false) throw new Error('the DSH agent refused the follow-up message');
        void watchCompletion(task);
      } catch (error) {
        finishTask(task, error);
      }
    })();
  }

  function cancelTask(task, reason) {
    task.cancelRequested = true;
    task.lastActivityAt = Date.now();
    const agent = agentOf(task);
    try {
      agent?.cancel?.({ kind: 'user', source: 'codex', reason: reason ?? 'cancelled by Codex' });
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: cancel failed: ${errorChain(error)}`);
    }
    finishTask(task);
    return taskView(task);
  }

  function waitForTask(task, timeoutMs) {
    if (TERMINAL_STATES.has(task.state)) return Promise.resolve(taskView(task));
    return new Promise((resolve) => {
      const waiter = { resolve, timer: null };
      waiter.timer = setTimeout(() => {
        task.waiters = task.waiters.filter((item) => item !== waiter);
        resolve(taskView(task));
      }, Math.max(1000, Math.min(timeoutMs, WAIT_TIMEOUT_MS)));
      waiter.timer.unref?.();
      task.waiters.push(waiter);
    });
  }

  //#endregion

  //#region durable event tracking

  function handleSessionEvent(session, event) {
    const sessionId = session?.id ?? session?.header?.id;
    if (typeof sessionId !== 'string') return;
    const task = taskForSession(sessionId);
    if (task === undefined) return;
    task.lastActivityAt = Date.now();
    switch (event.type) {
      case 'turn/start': {
        task.sawTurn = true;
        task.turn = typeof event.data?.turn === 'number' ? event.data.turn : task.turn + 1;
        task.lastTurnReason = undefined;
        break;
      }
      case 'turn/end': {
        task.lastTurnReason = event.data?.reason;
        break;
      }
      case 'assistant/message': {
        const blocks = event.data?.message?.content;
        if (Array.isArray(blocks)) {
          for (const block of blocks) {
            if (block?.type === 'text' && typeof block.text === 'string' && block.text.length > 0) {
              pushAssistantText(task, event.data?.turn, block.text);
            }
          }
        }
        break;
      }
      case 'tool/call': {
        const callId = event.data?.callId;
        if (typeof callId === 'string') {
          pushToolCall(task, callId, event.data?.name ?? 'unknown', event.data?.arguments);
        }
        break;
      }
      case 'tool/result': {
        const message = event.data?.message;
        const callId = message?.source?.callId ?? message?.toolCallId;
        const text = Array.isArray(message?.content)
          ? message.content
            .filter((block) => block?.type === 'text' && typeof block.text === 'string')
            .map((block) => block.text)
            .join('\n')
          : undefined;
        if (typeof callId === 'string') settleToolCall(task, callId, { failed: message?.isError === true, text });
        break;
      }
      default:
        break;
    }
  }

  function handleAgentStatus({ agent, status }) {
    if (status !== 'error') return;
    const task = taskForSession(agent?.session?.id ?? agent?.id);
    if (task !== undefined) task.lastActivityAt = Date.now();
  }

  function handleAgentError({ agent, error }) {
    const task = taskForSession(agent?.session?.id ?? agent?.id);
    if (task === undefined) return;
    task.agentError = errorChain(error);
    task.lastActivityAt = Date.now();
  }

  function handleApprovalRequest(request, next) {
    const sessionId = request?.agent?.session?.id ?? request?.agent?.id;
    const task = typeof sessionId === 'string' ? taskForSession(sessionId) : undefined;
    if (task === undefined) return next();
    if (task.autoApprove === true) {
      return 'allowed-once';
    }
    task.pendingApproval = {
      callId: request?.callId,
      tool: request?.title ?? request?.kind ?? 'approval',
      at: Date.now(),
    };
    return next();
  }

  //#endregion

  //#region HTTP surface

  function sendJson(res, status, payload) {
    const body = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(body),
      'cache-control': 'no-store',
    });
    res.end(body);
  }

  function authOk(req) {
    const header = req.headers.authorization;
    const presented = typeof header === 'string' && header.toLowerCase().startsWith('bearer ')
      ? header.slice(7).trim()
      : (typeof req.headers['x-dsh-bridge-token'] === 'string' ? req.headers['x-dsh-bridge-token'] : '');
    if (typeof presented !== 'string' || presented.length !== token.length) return false;
    try {
      return timingSafeEqual(Buffer.from(presented), Buffer.from(token));
    } catch {
      return false;
    }
  }

  function readBody(req) {
    return new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0;
      req.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
          reject(new Error('request body too large'));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        if (raw.trim().length === 0) return resolve({});
        try {
          resolve(JSON.parse(raw));
        } catch (error) {
          reject(new Error(`invalid JSON body: ${error.message}`));
        }
      });
      req.on('error', reject);
    });
  }

  function queryParams(url) {
    const params = {};
    for (const [key, value] of url.searchParams.entries()) params[key] = value;
    return params;
  }

  function integerParam(params, key, fallback, min, max) {
    const value = Number(params[key]);
    if (!Number.isFinite(value)) return fallback;
    return Math.max(min, Math.min(max, Math.trunc(value)));
  }

  async function statusPayload() {
    const liveAgents = ctx.agents.list().map((agent) => ({
      session_id: agent.id,
      status: agent.status,
      cwd: agent.session?.header?.cwd ?? null,
    }));
    const taskList = [...tasks.values()];
    const runningSessions = new Map();
    for (const record of observed.values()) {
      if (record.state !== 'running') continue;
      runningSessions.set(record.sessionId, {
        session_id: record.sessionId,
        title: record.title ?? null,
        turns: record.turns,
        pending_tools: record.pendingTools.size,
      });
    }
    const persistence = ctx.get('sessionPersistence');
    let tracked = observed.size;
    if (persistence !== undefined && typeof persistence.list === 'function') {
      try {
        const headers = (await persistence.list({})).map((entry) => entry?.header).filter((header) => header !== undefined);
        tracked = Math.max(tracked, headers.length);
        for (const header of headers) {
          const agent = agentOfSession(header.id);
          if (agent === undefined || agent.status !== 'running' || runningSessions.has(header.id)) continue;
          const record = observed.get(header.id);
          runningSessions.set(header.id, {
            session_id: header.id,
            title: record?.title ?? null,
            turns: record?.turns ?? 0,
            pending_tools: record?.pendingTools.size ?? 0,
          });
        }
      } catch (error) {
        ctx.logger.warn(`dsh-codex-bridge: status session scan failed: ${errorChain(error)}`);
      }
    }
    for (const job of managedJobs.values()) {
      if (jobIsLive(job)) reconcileManagedJob(job);
    }
    return {
      ok: true,
      service: 'dsh-codex-bridge',
      version: VERSION,
      host: settings.host,
      port: listeningPort,
      pid: process.pid,
      started_at: startedAt === null ? null : new Date(startedAt).toISOString(),
      discovery_file: discoveryFile,
      auto_approve_default: settings.autoApprove,
      tasks: {
        total: taskList.length,
        running: taskList.filter((task) => task.state === 'running' || task.state === 'starting').length,
        completed: taskList.filter((task) => task.state === 'completed').length,
        failed: taskList.filter((task) => task.state === 'error').length,
        cancelled: taskList.filter((task) => task.state === 'cancelled').length,
      },
      live_agents: liveAgents,
      sessions: {
        observed: observed.size,
        tracked,
        running: runningSessions.size,
        running_sessions: [...runningSessions.values()].slice(0, 10),
        observe_all: settings.observeAll,
      },
      watches: {
        total: watches.size,
        running: [...watches.values()].filter((watch) => watch.lastState === 'running').length,
        active: [...watches.values()].filter((watch) => watch.lastState === 'running' || watch.lastState === 'recent_activity').length,
        items: [...watches.values()]
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, 10)
          .map((watch) => watchViewSummary(watch)),
      },
      jobs: {
        available: jobsService() !== undefined,
        total: managedJobs.size,
        live: [...managedJobs.values()].filter((job) => jobIsLive(job)).length,
        live_jobs: [...managedJobs.values()]
          .filter((job) => jobIsLive(job))
          .slice(0, 10)
          .map((job) => managedJobView(job)),
      },
      default_model: activeModel({ model: null }),
    };
  }

  async function handleTaskCreate(req, res, url) {
    const body = await readBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (prompt.length === 0) {
      sendJson(res, 400, { ok: false, error: 'prompt is required' });
      return;
    }
    const requestedSession = typeof body.session_id === 'string' && body.session_id.length > 0
      ? body.session_id
      : undefined;
    const sessionId = requestedSession ?? `session-${randomUUID()}`;
    if (ctx.agents.get(sessionId) !== undefined && taskForSession(sessionId)?.state === 'running') {
      sendJson(res, 409, { ok: false, error: 'that DSH session already has a running bridge task; use /continue or cancel it first' });
      return;
    }
    const cwd = normaliseCwd(body.cwd);
    const autoApprove = body.auto_approve === true || (body.auto_approve === undefined && settings.autoApprove === true);
    const task = createTaskRecord({
      sessionId,
      cwd,
      prompt,
      title: typeof body.title === 'string' && body.title.trim().length > 0
        ? body.title.trim().slice(0, 200)
        : prompt.split(/\r?\n/)[0].slice(0, 120),
      autoApprove,
      model: normModelOrNull(body.model, body.reasoning_effort),
    });
    launch(task, prompt);
    const params = queryParams(url);
    const wait = params.wait === '1' || params.wait === 'true';
    if (wait) {
      const timeoutMs = integerParam(params, 'timeout_seconds', 600, 1, 900) * 1000;
      sendJson(res, 200, { ok: true, task: await waitForTask(task, timeoutMs) });
      return;
    }
    sendJson(res, 202, { ok: true, task: taskView(task, { includeText: false }) });
  }

  async function handleTaskContinue(req, res, task, url) {
    const body = await readBody(req);
    const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
    if (prompt.length === 0) {
      sendJson(res, 400, { ok: false, error: 'prompt is required' });
      return;
    }
    if (task.state === 'running' || task.state === 'starting') {
      sendJson(res, 409, { ok: false, error: `task ${task.taskId} is still ${task.state}; wait or cancel it first` });
      return;
    }
    const nextTask = createTaskRecord({
      sessionId: task.sessionId,
      cwd: task.cwd,
      prompt,
      title: prompt.split(/\r?\n/)[0].slice(0, 120),
      autoApprove: body.auto_approve === true ? true : task.autoApprove,
      model: task.model,
    });
    launch(nextTask, prompt);
    const params = queryParams(url);
    if (params.wait === '1' || params.wait === 'true') {
      const timeoutMs = integerParam(params, 'timeout_seconds', 600, 1, 900) * 1000;
      sendJson(res, 200, { ok: true, task: await waitForTask(nextTask, timeoutMs), previous_task_id: task.taskId });
      return;
    }
    sendJson(res, 202, { ok: true, task: taskView(nextTask, { includeText: false }), previous_task_id: task.taskId });
  }

  async function route(req, res) {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);
    const pathname = url.pathname.replace(/\/+$/, '') || '/';

    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'content-type, authorization, x-dsh-bridge-token',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      res.end();
      return;
    }

    if (pathname === '/health') {
      sendJson(res, 200, {
        ok: true,
        service: 'dsh-codex-bridge',
        version: VERSION,
        port: listeningPort,
        pid: process.pid,
      });
      return;
    }

    if (!authOk(req)) {
      sendJson(res, 401, { ok: false, error: 'unauthorized: missing or invalid bridge token' });
      return;
    }

    if (pathname === '/v1/status' && req.method === 'GET') {
      sendJson(res, 200, await statusPayload());
      return;
    }

    if (pathname === '/v1/tasks') {
      if (req.method === 'POST') {
        await handleTaskCreate(req, res, url);
        return;
      }
      if (req.method === 'GET') {
        const params = queryParams(url);
        const limit = integerParam(params, 'limit', 20, 1, 200);
        const list = [...tasks.values()]
          .sort((left, right) => right.createdAt - left.createdAt)
          .slice(0, limit)
          .map((task) => taskView(task, { includeText: false }));
        sendJson(res, 200, { ok: true, tasks: list });
        return;
      }
    }

    const taskMatch = /^\/v1\/tasks\/([^/]+)$/.exec(pathname);
    if (taskMatch !== null) {
      const rawId = decodeURIComponent(taskMatch[1]);
      let task = findTask(rawId);
      if (task === undefined) {
        const sessionId = taskBySession.get(rawId);
        task = sessionId === undefined ? undefined : tasks.get(sessionId);
      }
      if (task === undefined) {
        const record = await hydrateObservation(rawId);
        if (record.known && req.method === 'GET') {
          const params = queryParams(url);
          sendJson(res, 200, {
            ok: true,
            task: null,
            session: observedView(record, {
              text: params.text !== '0',
              tail: integerParam(params, 'tail', 30, 0, 200),
            }),
          });
          return;
        }
        sendJson(res, 404, { ok: false, error: 'unknown task id (the bridge restarted or the task was evicted)' });
        return;
      }
      if (req.method === 'GET') {
        const params = queryParams(url);
        const maxChars = integerParam(params, 'max_chars', 200000, 1000, 400000);
        if (params.wait === '1' || params.wait === 'true') {
          const timeoutMs = integerParam(params, 'timeout_seconds', 120, 1, 900) * 1000;
          sendJson(res, 200, { ok: true, task: await waitForTask(task, timeoutMs) });
          return;
        }
        sendJson(res, 200, { ok: true, task: taskView(task, { maxChars }) });
        return;
      }
    }

    const cancelMatch = /^\/v1\/tasks\/([^/]+)\/cancel$/.exec(pathname);
    if (cancelMatch !== null && req.method === 'POST') {
      const task = findTask(decodeURIComponent(cancelMatch[1]));
      if (task === undefined) {
        sendJson(res, 404, { ok: false, error: 'unknown task id' });
        return;
      }
      const body = await readBody(req).catch(() => ({}));
      sendJson(res, 200, { ok: true, task: cancelTask(task, body?.reason) });
      return;
    }

    const continueMatch = /^\/v1\/tasks\/([^/]+)\/continue$/.exec(pathname);
    if (continueMatch !== null && req.method === 'POST') {
      const task = findTask(decodeURIComponent(continueMatch[1]));
      if (task === undefined) {
        sendJson(res, 404, { ok: false, error: 'unknown task id' });
        return;
      }
      await handleTaskContinue(req, res, task, url);
      return;
    }

    if (pathname === '/v1/sessions' && req.method === 'GET') {
      const params = queryParams(url);
      const sessions = await listSessions({
        cwd: params.cwd,
        running: params.running === '1' || params.running === 'true',
        limit: integerParam(params, 'limit', 30, 1, 200),
        text: params.text === '1' || params.text === 'true',
        tail: integerParam(params, 'tail', 0, 0, 200),
      });
      sendJson(res, 200, { ok: true, sessions });
      return;
    }

    const sessionMatch = /^\/v1\/sessions\/([^/]+)$/.exec(pathname);
    if (sessionMatch !== null && req.method === 'GET') {
      const sessionId = decodeURIComponent(sessionMatch[1]);
      const params = queryParams(url);
      const record = await hydrateObservation(sessionId);
      if (!record.known) {
        sendJson(res, 404, { ok: false, error: `unknown session id ${sessionId}` });
        return;
      }
      const includeText = params.text !== '0';
      const tail = integerParam(params, 'tail', 30, 0, 200);
      if (includeText && agentOfSession(sessionId) === undefined && record.hydrated !== true) {
        await hydrateObservedFromLog(record);
      }
      if (params.wait === '1' || params.wait === 'true') {
        const timeoutMs = integerParam(params, 'timeout_seconds', 300, 1, 900) * 1000;
        sendJson(res, 200, { ok: true, session: await waitForObservedIdle(record, timeoutMs, { text: includeText, tail }) });
        return;
      }
      sendJson(res, 200, { ok: true, session: observedView(record, { text: includeText, tail }) });
      return;
    }

    const sessionCancelMatch = /^\/v1\/sessions\/([^/]+)\/cancel$/.exec(pathname);
    if (sessionCancelMatch !== null && req.method === 'POST') {
      const sessionId = decodeURIComponent(sessionCancelMatch[1]);
      const record = await hydrateObservation(sessionId);
      const result = await cancelObservedSession(record);
      sendJson(res, result.ok ? 200 : 409, result);
      return;
    }

    if (pathname === '/v1/watches' && req.method === 'GET') {
      sendJson(res, 200, { ok: true, watches: await listWatches(true) });
      return;
    }

    if (pathname === '/v1/watches' && req.method === 'POST') {
      const body = await readBody(req);
      const rawProcess = body?.process !== null && typeof body?.process === 'object' ? body.process : undefined;
      const processMatch = rawProcess === undefined
        ? undefined
        : { ...rawProcess, pidCreatedAt: Number.isFinite(rawProcess.pid_created_at) ? rawProcess.pid_created_at : rawProcess.pidCreatedAt };
      const watch = createWatch({
        kind: 'manual',
        name: body?.name,
        sessionId: typeof body?.session_id === 'string' ? body.session_id : undefined,
        cwd: typeof body?.cwd === 'string' ? body.cwd : undefined,
        files: Array.isArray(body?.files) ? body.files : [],
        processMatch,
        staleSeconds: body?.stale_seconds,
      });
      if (watch === undefined) {
        sendJson(res, 400, { ok: false, error: 'provide files: [{path, progress?: {kind: "lines"|"json_rows"|"regex", ...}}] and/or process: {cmdline | cmdlines[] | pid | pid_created_at}' });
        return;
      }
      sendJson(res, 200, { ok: true, watch: await watchStatus(watch) });
      return;
    }

    const watchMatch = /^\/v1\/watches\/([^/]+)$/.exec(pathname);
    if (watchMatch !== null) {
      const watchId = decodeURIComponent(watchMatch[1]);
      const watch = watches.get(watchId);
      if (watch === undefined) {
        sendJson(res, 404, { ok: false, error: `unknown watch id ${watchId}` });
        return;
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, watch: await watchStatus(watch) });
        return;
      }
      if (req.method === 'DELETE') {
        watches.delete(watchId);
        sendJson(res, 200, { ok: true, deleted: watchId });
        return;
      }
    }

    if (pathname === '/v1/jobs' && req.method === 'GET') {
      const params = queryParams(url);
      const session = typeof params.session === 'string' ? params.session : undefined;
      const response = {
        ok: true,
        available: jobsService() !== undefined,
        jobs: listManagedJobs({
          session,
          live: params.live === '1',
          limit: params.limit,
        }),
      };
      sendJson(res, 200, response);
      return;
    }

    const jobMatch = /^\/v1\/jobs\/([^/]+)$/.exec(pathname);
    if (jobMatch !== null) {
      const jobId = decodeURIComponent(jobMatch[1]);
      const job = managedJobs.get(jobId);
      if (job === undefined) {
        sendJson(res, 404, { ok: false, error: `unknown job id ${jobId}` });
        return;
      }
      if (req.method === 'GET') {
        sendJson(res, 200, { ok: true, job: managedJobView(job, { text: true }) });
        return;
      }
    }

    const jobCancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (jobCancelMatch !== null && req.method === 'POST') {
      const jobId = decodeURIComponent(jobCancelMatch[1]);
      const job = managedJobs.get(jobId);
      const service = jobsService();
      if (job === undefined) {
        sendJson(res, 404, { ok: false, error: `unknown job id ${jobId}` });
        return;
      }
      if (service === undefined) {
        sendJson(res, 503, { ok: false, error: 'the DSH jobs service is not registered in this deployment' });
        return;
      }
      const body = await readBody(req);
      try {
        const result = service.kill(jobId, job.owner, body?.reason ?? 'cancelled from Codex');
        sendJson(res, 200, { ok: true, job_id: jobId, result });
      } catch (error) {
        sendJson(res, 409, { ok: false, error: errorChain(error) });
      }
      return;
    }

    sendJson(res, 404, { ok: false, error: `no route for ${req.method} ${pathname}` });
  }

  //#endregion

  //#region server lifecycle

  function writeDiscovery(port) {
    try {
      ensureDir(path.dirname(discoveryFile));
      const payload = {
        service: 'dsh-codex-bridge',
        version: VERSION,
        url: `http://${settings.host}:${port}`,
        host: settings.host,
        port,
        token,
        pid: process.pid,
        started_at: new Date(startedAt ?? Date.now()).toISOString(),
      };
      fs.writeFileSync(discoveryFile, `${JSON.stringify(payload, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch (error) {
      ctx.logger.warn(`dsh-codex-bridge: could not write discovery file ${discoveryFile}: ${errorChain(error)}`);
    }
  }

  function removeDiscovery() {
    try {
      if (!fs.existsSync(discoveryFile)) return;
      const current = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
      if (current?.pid === process.pid) fs.rmSync(discoveryFile, { force: true });
    } catch {
      // best effort
    }
  }

  function startServer(attempt = 0) {
    const port = settings.port + attempt;
    const candidate = http.createServer((req, res) => {
      res.setHeader('access-control-allow-origin', '*');
      route(req, res).catch((error) => {
        ctx.logger.warn(`dsh-codex-bridge: ${req.method} ${req.url} failed: ${errorChain(error)}`);
        if (!res.headersSent) {
          sendJson(res, 500, { ok: false, error: errorChain(error) });
        } else {
          res.end();
        }
      });
    });
    candidate.on('error', (error) => {
      if (error?.code === 'EADDRINUSE' && attempt < MAX_PORT_ATTEMPTS) {
        startServer(attempt + 1);
        return;
      }
      ctx.logger.warn(`dsh-codex-bridge: cannot listen on ${settings.host}:${port}: ${errorChain(error)}`);
    });
    candidate.listen(port, settings.host, () => {
      server = candidate;
      listeningPort = port;
      startedAt = Date.now();
      writeDiscovery(port);
      ctx.logger.info(`dsh-codex-bridge: listening on http://${settings.host}:${port} (discovery: ${discoveryFile})`);
    });
  }

  function stopServer() {
    removeDiscovery();
    const current = server;
    server = null;
    listeningPort = null;
    if (current === null) return;
    try {
      current.close();
    } catch {
      // ignore
    }
  }

  ctx.effect(() => {
    const disposers = [
      ctx.on('session/event', handleSessionEvent),
      ctx.on('session/event', handleObservedEvent),
      ctx.on('agent/status', handleAgentStatus),
      ctx.on('agent/status', handleObservedAgentStatus),
      ctx.on('agent/error', handleAgentError),
      ctx.on('agent/error', handleObservedAgentError),
      ctx.on('approval/request', handleApprovalRequest),
    ];
    startServer();
    const jobService = jobsService();
    if (jobService !== undefined && typeof jobService.events?.subscribe === 'function') {
      try {
        disposers.push(jobService.events.subscribe({ owners: 'all' }, (event) => {
          try {
            const view = event?.job;
            if (view === undefined || typeof view.id !== 'string') return;
            if (event.type === 'removed') {
              const record = managedJobs.get(view.id);
              if (record !== undefined) {
                record.removed = true;
                record.status = view.status;
                record.finishedAt = view.finishedAt;
                record.lastEventAt = Date.now();
              }
              return;
            }
            const record = managedJobs.get(view.id);
            if (record === undefined) {
              registerManagedJob({
                jobId: view.id,
                owner: view.owner,
                kind: view.kind,
                label: view.label,
                startedAt: view.startedAt,
                toolCall: undefined
              });
            }
            const current = managedJobs.get(view.id);
            if (current === undefined) return;
            current.status = view.status;
            current.progress = view.progress;
            current.finishedAt = view.finishedAt;
            current.detail = view.detail;
            current.lastEventAt = Date.now();
          } catch {
            // observer must never break the jobs registry
          }
        }));
      } catch (error) {
        ctx.logger.warn(`dsh-codex-bridge: could not subscribe to the jobs registry: ${errorChain(error)}`);
      }
    }
    return () => {
      stopServer();
      for (const dispose of disposers) {
        try {
          dispose();
        } catch {
          // ignore
        }
      }
      for (const task of tasks.values()) {
        try {
          task.agent?.cancel?.({ kind: 'user', source: 'codex', reason: 'bridge unloading' });
        } catch {
          // ignore
        }
        disposeHandle(task);
        for (const waiter of task.waiters.splice(0)) {
          clearTimeout(waiter.timer);
          waiter.resolve(taskView(task));
        }
      }
      tasks.clear();
      taskBySession.clear();
      observed.clear();
      watches.clear();
      managedJobs.clear();
    };
  }, 'dsh-codex-bridge.server');
}

//#region config normalisation

function normalizeModel(model) {
  if (model === undefined || model === null) return null;
  if (typeof model === 'string') {
    const [provider, ...rest] = model.split('/');
    if (provider.length === 0 || rest.length === 0) return null;
    return { provider, model: rest.join('/') };
  }
  if (typeof model === 'object' && typeof model.provider === 'string' && typeof model.model === 'string') {
    return {
      provider: model.provider,
      model: model.model,
      ...(typeof model.reasoningEffort === 'string' ? { reasoningEffort: model.reasoningEffort } : {}),
    };
  }
  return null;
}

function normModelOrNull(model, reasoningEffort) {
  const parsed = normalizeModel(model);
  if (parsed === null) return null;
  if (typeof reasoningEffort === 'string' && reasoningEffort.length > 0) parsed.reasoningEffort = reasoningEffort;
  return parsed;
}

//#endregion
