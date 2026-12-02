// Async flow probe: send (no wait) -> poll -> continue -> cancel.
// Usage: node scripts\e2e-async.cjs
const fs = require('fs');
const os = require('os');
const path = require('path');

const info = JSON.parse(fs.readFileSync(path.join(os.homedir(), '.dsh', 'codex-bridge.json'), 'utf8'));
const base = info.url;
const headers = { authorization: 'Bearer ' + info.token, 'content-type': 'application/json' };
const cwd = path.resolve(__dirname, '..');

async function call(method, pathname, body) {
  const response = await fetch(base + pathname, {
    method,
    headers,
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${pathname} -> ${response.status}: ${text.slice(0, 1000)}`);
  return JSON.parse(text);
}

(async () => {
  const sent = await call('POST', '/v1/tasks', { prompt: 'Reply with exactly ASYNC-OK and nothing else.', cwd, auto_approve: true, title: 'async probe' });
  console.log('send:', sent.task.task_id, sent.task.state);
  const polled = await call('GET', `/v1/tasks/${sent.task.task_id}?wait=1&timeout_seconds=120`);
  console.log('poll:', polled.task.state, JSON.stringify(polled.task.text));

  const continued = await call('POST', `/v1/tasks/${sent.task.task_id}/continue?wait=1&timeout_seconds=120`, {
    prompt: 'Now reply with exactly FOLLOW-OK and nothing else.',
  });
  console.log('continue:', continued.task.state, JSON.stringify(continued.task.text), 'same session:', continued.task.session_id === sent.task.session_id);

  const slow = await call('POST', '/v1/tasks', { prompt: 'Wait 60 seconds (use a sleep command), then reply SLOW-DONE.', cwd, auto_approve: true, title: 'cancel probe' });
  await new Promise((resolve) => setTimeout(resolve, 1500));
  const cancelled = await call('POST', `/v1/tasks/${slow.task.task_id}/cancel`, { reason: 'probe' });
  console.log('cancel:', cancelled.task.state, cancelled.task.error);

  const list = await call('GET', '/v1/tasks?limit=5');
  console.log('list states:', list.tasks.map((task) => task.state).join(','));
  const sessions = await call('GET', `/v1/sessions?cwd=${encodeURIComponent(cwd)}&limit=5`);
  console.log('sessions found:', sessions.sessions.length);
})().catch((error) => {
  console.error('ERR', error.message);
  process.exit(1);
});
