#!/usr/bin/env node
/**
 * End-to-end probe for v1.1.0 "observe every DSH session" features.
 *
 * Covers the exact gaps reported for v1.0.x:
 *   1. a running DSH session is visible through /v1/sessions and /v1/status
 *   2. one session can be inspected by id (state, turns, tool count, events)
 *   3. a running session can be cancelled by session id
 *   4. a historical (not running) session exposes its title and last answer
 *
 * Usage: node scripts/e2e-session-observe.cjs
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const discoveryFile = process.env.DSH_CODEX_BRIDGE_FILE
  || path.join(os.homedir(), '.dsh', 'codex-bridge.json');

function discovery() {
  const info = JSON.parse(fs.readFileSync(discoveryFile, 'utf8'));
  return { url: info.url, token: info.token };
}

async function request(info, method, route, body) {
  const response = await fetch(`${info.url}${route}`, {
    method,
    headers: {
      Authorization: `Bearer ${info.token}`,
      'content-type': 'application/json',
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const payload = await response.json().catch(() => ({}));
  return { status: response.status, payload };
}

const checks = [];
function check(name, ok, detail) {
  checks.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`);
}

async function waitFor(predicate, timeoutMs, intervalMs = 400) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const result = await predicate();
    if (result) return result;
    if (Date.now() > deadline) return undefined;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}

async function main() {
  const info = discovery();
  console.log(`bridge: ${info.url}\n`);

  const created = await request(info, 'POST', '/v1/tasks?wait=0', {
    prompt: 'Run pwsh with Start-Sleep -Seconds 4 and then reply with exactly SESS-OBSERVE-OK',
    cwd: path.resolve(__dirname, '..'),
    title: 'Session observe probe task',
    auto_approve: true,
  });
  const sessionId = created.payload?.task?.session_id;
  check('task created for probe session', (created.status === 200 || created.status === 202) && typeof sessionId === 'string', `state=${created.payload?.task?.state}`);

  const running = await waitFor(async () => {
    const detail = await request(info, 'GET', `/v1/sessions/${encodeURIComponent(sessionId)}?text=0&tail=5`);
    return detail.payload?.session?.state === 'running' ? detail.payload.session : undefined;
  }, 30_000);
  check('probe session becomes running', running !== undefined, running === undefined ? 'never observed running' : `turns=${running.turns} tools=${running.tool_calls} last=${running.last_event}`);
  check('probe session has a title', typeof running?.title === 'string' && running.title.length > 0, JSON.stringify(running?.title));

  const runningList = await request(info, 'GET', '/v1/sessions?running=1&limit=50');
  const listed = (runningList.payload?.sessions ?? []).some((item) => item.session_id === sessionId);
  check('running session listed by /v1/sessions?running=1', listed);

  const status = await request(info, 'GET', '/v1/status');
  const statusSessions = status.payload?.sessions ?? {};
  const statusListed = (statusSessions.running_sessions ?? []).some((item) => item.session_id === sessionId);
  check('running session counted by /v1/status', statusSessions.running >= 1 && statusListed,
    `running=${statusSessions.running} tracked=${statusSessions.tracked}`);

  const cancelled = await request(info, 'POST', `/v1/sessions/${encodeURIComponent(sessionId)}/cancel`, {});
  check('cancel by session id accepted', cancelled.status === 200 && cancelled.payload?.ok === true,
    `status=${cancelled.status} response=${JSON.stringify(cancelled.payload).slice(0, 200)}`);

  const idle = await waitFor(async () => {
    const detail = await request(info, 'GET', `/v1/sessions/${encodeURIComponent(sessionId)}?text=0&tail=5`);
    return detail.payload?.session?.state !== 'running' ? detail.payload.session : undefined;
  }, 30_000);
  check('cancelled session settles', idle !== undefined, `state=${idle?.state} error=${idle?.error ?? '-'}`);

  const taskAfter = await request(info, 'GET', `/v1/tasks/${encodeURIComponent(created.payload.task.task_id)}`);
  check('underlying task reflects cancellation', ['cancelled', 'interrupted'].includes(taskAfter.payload?.task?.state), `state=${taskAfter.payload?.task?.state}`);

  const history = await request(info, 'GET', '/v1/sessions?limit=30');
  const candidates = (history.payload?.sessions ?? []).filter((item) => item.state === 'idle'
    && typeof item.title === 'string' && item.title.length > 0
    && item.session_id !== sessionId);
  let finishedDetail;
  for (const candidate of candidates.slice(0, 8)) {
    const detail = await request(info, 'GET', `/v1/sessions/${encodeURIComponent(candidate.session_id)}?text=1&tail=0`);
    const session = detail.payload?.session;
    if (typeof session?.final_text === 'string' && session.final_text.length > 0) {
      finishedDetail = session;
      break;
    }
  }
  check('historical session exposes title and answer',
    finishedDetail !== undefined && typeof finishedDetail.title === 'string' && finishedDetail.title.length > 0,
    finishedDetail === undefined ? 'no historical session with an answer found' : `title=${JSON.stringify(finishedDetail.title)} answer=${JSON.stringify((finishedDetail.final_text ?? '').slice(0, 60))}`);

  const unknown = await request(info, 'GET', '/v1/sessions/session-does-not-exist');
  check('unknown session returns 404', unknown.status === 404 || unknown.payload?.ok === false, `status=${unknown.status}`);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} checks passed`);
  if (failed.length > 0) process.exitCode = 1;
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
