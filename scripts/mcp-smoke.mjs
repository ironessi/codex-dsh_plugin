// MCP stdio smoke test for codex-plugin/server/index.mjs (v1.3.0).
// Sends real JSON-RPC frames over stdin and prints the responses.
// Usage: node scripts\mcp-smoke.mjs [absolute path to server\index.mjs]
import { spawn } from 'node:child_process';
import path from 'node:path';
import process from 'node:process';

const serverPath = path.resolve(process.argv[2] ?? 'codex-plugin/server/index.mjs');
const EXPECTED_VERSION = '1.3.1';
const child = spawn(process.execPath, [serverPath], {
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, DSH_CODEX_BRIDGE_DEBUG: '1' },
});

let buffer = '';
const responses = [];
child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (line.length === 0) continue;
    responses.push(JSON.parse(line));
  }
});
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => process.stderr.write('[server] ' + chunk));

const send = (message) => child.stdin.write(JSON.stringify(message) + '\n');

const waitFor = async (id, timeoutMs = 120_000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const found = responses.find((message) => message.id === id);
    if (found !== undefined) return found;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error(`no response for id ${id}`);
};

let nextId = 100;
const call = async (name, args, timeoutMs) => {
  const id = nextId++;
  send({ jsonrpc: '2.0', id, method: 'tools/call', params: { name, arguments: args } });
  const response = await waitFor(id, timeoutMs);
  const text = response.result?.content?.[0]?.text ?? JSON.stringify(response.error ?? response.result);
  return { id, text, isError: response.result?.isError === true };
};

const checks = [];
const check = (name, ok, detail) => {
  checks.push({ name, ok });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`);
};

(async () => {
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '0.0.0' } } });
  const init = await waitFor(1);
  console.log('initialize:', init.result.serverInfo.name, init.result.serverInfo.version, 'tools=', init.result.capabilities.tools !== undefined);
  check(`server advertises version ${EXPECTED_VERSION}`, init.result.serverInfo.version === EXPECTED_VERSION, init.result.serverInfo.version);

  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  const list = await waitFor(2);
  const toolNames = list.result.tools.map((tool) => tool.name);
  console.log('tools:', toolNames.join(', '));
  check('16 tools exposed', toolNames.length === 16, `${toolNames.length} tools`);
  for (const name of ['dsh_session', 'dsh_session_events', 'dsh_cancel_session']) {
    check(`tool ${name} present`, toolNames.includes(name));
  }

  const status = await call('dsh_status', {});
  check('dsh_status ok', !status.isError && status.text.includes('DSH bridge'));
  console.log('  ' + status.text.split('\n').slice(0, 6).join('\n  '));

  const sessions = await call('dsh_sessions', { limit: 5, include_text: false });
  check('dsh_sessions ok', !sessions.isError && sessions.text.includes('session-'));
  console.log('  ' + sessions.text.split('\n').slice(0, 8).join('\n  '));
  const sessionId = (sessions.text.match(/session-[0-9a-f-]{36}/) ?? [])[0];
  check('dsh_sessions exposes a session id', typeof sessionId === 'string');

  if (sessionId !== undefined) {
    const one = await call('dsh_session', { session_id: sessionId, wait: false, include_text: true });
    check('dsh_session ok', !one.isError && one.text.includes(sessionId), one.text.split('\n')[0]);
    const events = await call('dsh_session_events', { session_id: sessionId, tail: 5 });
    check('dsh_session_events ok', !events.isError, (events.text.split('\n').find((line) => line.trim().startsWith('- ')) ?? '').slice(0, 120));
  }

  const run = await call('dsh_run_task', {
    prompt: 'Use the pwsh tool to run exactly: Start-Sleep -Seconds 45 ; then reply CANCELLED-PROBE. Do not skip the sleep.',
    cwd: process.cwd(),
    auto_approve: true,
    wait: false,
    timeout_seconds: 60,
    max_chars: 800,
  }, 120_000);
  const taskSessionId = (run.text.match(/session:\s*(session-[0-9a-f-]{36})/) ?? [])[1];
  check('dsh_run_task(wait=false) returns a session id', typeof taskSessionId === 'string', run.text.split('\n')[0]);

  if (taskSessionId !== undefined) {
    let live = false;
    for (let attempt = 0; attempt < 15 && !live; attempt += 1) {
      const probe = await call('dsh_session', { session_id: taskSessionId, wait: false, include_text: false });
      live = probe.text.includes('[running]');
      if (!live) await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    if (live) {
      const cancel = await call('dsh_cancel_session', { session_id: taskSessionId });
      check('dsh_cancel_session ok', !cancel.isError && cancel.text.includes(taskSessionId), cancel.text.split('\n').slice(0, 3).join(' | '));
      const after = await call('dsh_session', { session_id: taskSessionId, wait: true, timeout_seconds: 40 });
      check('cancelled session settles to a terminal state', after.text.includes('[idle]') || after.text.includes('cancelled'), after.text.split('\n')[0]);
    } else {
      console.log('SKIP  live cancel — probe task finished before it was observed running');
    }
  }

  const health = await call('dsh_health', {});
  check('dsh_health ok', !health.isError && health.text.includes('ok'));

  const jobs = await call('dsh_jobs', { limit: 5 });
  check('dsh_jobs ok', !jobs.isError && /^- |no managed jobs|managed DSH jobs/i.test(jobs.text), jobs.text.split('\n')[0]);

  const failed = checks.filter((item) => !item.ok);
  console.log(`\n${checks.length - failed.length}/${checks.length} MCP smoke checks passed`);
  child.stdin.end();
  child.kill();
  process.exit(failed.length === 0 ? 0 : 1);
})().catch((error) => {
  console.error('SMOKE FAILED:', error.message);
  child.kill();
  process.exit(1);
});
