// End-to-end probe for DSH managed background jobs (v1.3.0).
//
// A DSH agent runs `Start-Sleep -Seconds 25`; DSH registers that work as a
// managed job. The probe checks that the bridge lists it, reads its record,
// and can cancel it through the DSH jobs registry.
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const WORKSPACE = process.env.DSH_CODEX_WORKSPACE ?? join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const DISCOVERY = process.env.DSH_CODEX_BRIDGE_FILE ?? join(homedir(), '.dsh', 'codex-bridge.json');

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, stepMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await fn();
    if (value) return value;
    await sleep(stepMs);
  }
  return undefined;
}

async function main() {
  const discovery = JSON.parse(readFileSync(DISCOVERY, 'utf8'));
  const base = String(discovery.url).replace(/\/$/, '');
  const headers = { authorization: `Bearer ${discovery.token}`, 'content-type': 'application/json' };
  const request = async (method, path, body) => {
    let lastError;
    const attempts = method === 'GET' ? 3 : 1;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        const response = await fetch(`${base}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify({ cwd: WORKSPACE, ...body }),
        });
        const payload = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(`${method} ${path} -> ${response.status} ${payload.error ?? ''}`);
        return payload;
      } catch (error) {
        lastError = error;
        await sleep(700);
      }
    }
    throw lastError;
  };

  const health = await request('GET', '/v1/status');
  check('bridge health', String(health.version ?? '').startsWith('1.3.'), `version=${health.version}`);

  const taskPayload = await request('POST', '/v1/tasks?wait=0', {
    prompt:
      '只做一件事：用 pwsh 工具执行命令 Start-Sleep -Seconds 25 ，然后回复 SLEPT。不要执行其他命令，不要读取文件，不要解释。',
    title: 'jobs probe',
    auto_approve: true,
  });
  const task = taskPayload.task;
  check('probe task accepted', typeof task?.session_id === 'string', `session=${task?.session_id}`);

  const jobs = await waitFor(async () => {
    const payload = await request('GET', `/v1/jobs?session=${encodeURIComponent(task.session_id)}`);
    return payload.jobs.length > 0 ? payload.jobs : undefined;
  }, 60000);

  check('job registered for the session', Array.isArray(jobs) && jobs.length > 0, `jobs=${jobs?.length ?? 0}`);
  if (!jobs) {
    return finish();
  }

  const live = jobs.find((job) => job.running === true) ?? jobs[0];
  check('job reports a live state', live.running === true, `state=${live.status} kind=${live.kind}`);

  const detail = await request('GET', `/v1/jobs/${encodeURIComponent(live.job_id)}`);
  check('job detail is readable', detail.job?.job_id === live.job_id, `detail state=${detail.job?.status}`);

  const cancelled = await request('POST', `/v1/jobs/${encodeURIComponent(live.job_id)}/cancel`, {
    reason: 'cancelled by e2e-jobs probe',
  });
  check('job cancel accepted', cancelled.result === 'requested' || cancelled.result === 'already-finished', `result=${cancelled.result}`);

  const settled = await waitFor(async () => {
    const payload = await request('GET', `/v1/jobs/${encodeURIComponent(live.job_id)}`);
    return payload.job?.running === false ? payload.job : undefined;
  }, 45000);
  check('job settles after cancel', settled !== undefined, `state=${settled?.status}`);

  const sessionPayload = await request('GET', `/v1/sessions/${encodeURIComponent(task.session_id)}?tail=5`);
  check('session detail still reads after job cancel', sessionPayload.session?.session_id === task.session_id);
  check('session exposes its jobs', (sessionPayload.session?.job_count ?? 0) > 0, `job_count=${sessionPayload.session?.job_count}`);

  const statusAfter = await request('GET', '/v1/status');
  check('status reports the jobs ledger', statusAfter.jobs?.available === true, `total=${statusAfter.jobs?.total} live=${statusAfter.jobs?.live}`);

  await request('POST', `/v1/tasks/${encodeURIComponent(task.task_id)}/cancel`).catch(() => undefined);

  return finish();
}

function finish() {
  const failed = results.filter((entry) => !entry.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error(`FAIL ${error.message}`);
  process.exitCode = 1;
});
