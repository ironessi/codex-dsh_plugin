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
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';

export const name = 'dsh-codex-bridge';
export const inject = ['agents'];

const VERSION = '1.1.0';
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
          break;
        }
        case 'tool/result': {
          const callId = data.message?.source?.callId ?? data.message?.toolCallId ?? data.callId;
          const pending = callId === undefined ? undefined : record.pendingTools.get(String(callId));
          if (callId !== undefined) record.pendingTools.delete(String(callId));
          const failed = data.message?.isError === true;
          if (failed) record.failedToolCalls += 1;
          pushObservedEvent(record, 'tool/result', { call_id: callId, name: pending?.name, failed });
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
