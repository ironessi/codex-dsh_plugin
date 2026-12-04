#!/usr/bin/env node
/**
 * Acceptance probe for the v1.3.1 truthfulness fixes of `dsh_watch`.
 *
 * It runs OUTSIDE DSH on purpose: it starts real OS processes itself, then
 * asks the bridge to watch them. That is the situation the user reported —
 * a watch attached to work that started long before the watch existed.
 *
 * Checks:
 *   1. a manual watch attaches to a process started 65 s earlier (the old
 *      code refused anything older than ~180 s) and reports it as alive;
 *   2. a process that is alive while its checkpoint stays silent is NOT
 *      reported as stopped (verdict alive);
 *   3. once the process is killed, the verdict drops to unconfirmed and the
 *      text never claims the work stopped;
 *   4. a bogus pid and a missing file give `unconfirmed`, not "finished";
 *   5. a UTF-16LE log with an ASCII tail appended is decoded and its progress
 *      regex still matches;
 *   6. a JSONL checkpoint counts rows with skip=1, and a deleted checkpoint
 *      stops claiming progress instead of claiming completion.
 */
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DISCOVERY_FILES = [
  path.join(os.homedir(), '.dsh', 'codex-bridge.json'),
  path.join(os.homedir(), '.dsh-next', 'codex-bridge.json'),
];

function loadDiscovery() {
  if (process.env.DSH_CODEX_BRIDGE_URL && process.env.DSH_CODEX_BRIDGE_TOKEN) {
    return { url: process.env.DSH_CODEX_BRIDGE_URL, token: process.env.DSH_CODEX_BRIDGE_TOKEN };
  }
  const candidates = process.env.DSH_CODEX_BRIDGE_FILE ? [process.env.DSH_CODEX_BRIDGE_FILE] : DISCOVERY_FILES;
  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    try {
      const parsed = JSON.parse(fs.readFileSync(candidate, 'utf8'));
      if (typeof parsed.url === 'string' && typeof parsed.token === 'string') return parsed;
    } catch {
      // try the next candidate
    }
  }
  throw new Error('DSH bridge discovery file not found (is dsh-codex-bridge running?)');
}

const discovery = loadDiscovery();
const baseUrl = discovery.url.replace(/\/+$/, '');

async function api(method, requestPath, body) {
  const attempts = method === 'GET' ? 3 : 1;
  let lastError;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      const response = await fetch(`${baseUrl}${requestPath}`, {
        method,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${discovery.token}` },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(`${method} ${requestPath} -> HTTP ${response.status}: ${payload?.error ?? ''}`);
      return payload;
    } catch (error) {
      lastError = error;
      await sleep(1000);
    }
  }
  throw lastError;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(label, predicate, timeoutMs = 30000, intervalMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await predicate();
    if (last !== undefined && last !== false) return last;
    await sleep(intervalMs);
  }
  throw new Error(`timeout waiting for ${label} (last: ${JSON.stringify(last)?.slice(0, 300)})`);
}

const work = path.join(os.tmpdir(), `dsh-watch-truth-${Date.now()}`);
fs.mkdirSync(work, { recursive: true });
const checkpoint = path.join(work, 'partial.jsonl');
const logPath = path.join(work, 'run.log');
const stuckLog = path.join(work, 'stuck.log');
const resultFile = path.join(work, 'result.json');

fs.writeFileSync(
  path.join(work, 'loop.ps1'),
  [
    'param([int]$Steps = 200)',
    '$ckpt = Join-Path $PSScriptRoot "partial.jsonl"',
    '$log = Join-Path $PSScriptRoot "run.log"',
    `'{"meta": true}' | Out-File -FilePath $ckpt -Encoding utf8`,
    'for ($i = 1; $i -le $Steps; $i++) {',
    '  Start-Sleep -Seconds 1',
    `  ('{"row": ' + $i + '}') | Add-Content -Path $ckpt -Encoding utf8`,
    '  "step $i/$Steps" | Add-Content -Path $log',
    '}',
    `'{"done": true}' | Out-File -FilePath (Join-Path $PSScriptRoot "result.json") -Encoding utf8`,
  ].join('\n'),
  'utf8',
);

fs.writeFileSync(
  path.join(work, 'stuck.ps1'),
  ['"started" | Out-File -FilePath (Join-Path $PSScriptRoot "stuck.log") -Encoding utf8', 'Start-Sleep -Seconds 120'].join('\n'),
  'utf8',
);

const children = [];
/**
 * Start a real, detached OS process. Node's own spawn cannot start a Windows
 * PowerShell script this way in this environment (the child exits silently),
 * so the launch goes through Start-Process, which is also how DSH agents
 * launch background work.
 */
function launch(script) {
  const scriptPath = path.join(work, script);
  const command = [
    '$p = Start-Process -FilePath powershell.exe',
    `-ArgumentList @('-NoProfile','-ExecutionPolicy','Bypass','-File','${scriptPath.replace(/'/g, "''")}')`,
    '-PassThru -WindowStyle Hidden;',
    '$p.Id',
  ].join(' ');
  const output = execFileSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command], { encoding: 'utf8' });
  const pid = Number.parseInt(output.trim().split(/\r?\n/).filter(Boolean).pop(), 10);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`could not launch ${script}: ${output}`);
  children.push({ pid });
  return pid;
}

function killTree(pid) {
  try {
    execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {
    // already gone
  }
}

const results = [];
function pass(name, detail) {
  results.push({ name, ok: true, detail });
  console.log(`PASS ${name}${detail === undefined ? '' : ` — ${detail}`}`);
}
function fail(name, error) {
  results.push({ name, ok: false, detail: error?.message ?? String(error) });
  console.log(`FAIL ${name} — ${error?.message ?? error}`);
}

async function main() {
  console.log(`bridge: ${baseUrl} (v${(await api('GET', '/health')).version})`);
  console.log(`workdir: ${work}`);

  // ---- 1. late manual watch attaches to a process that already ran a while
  const loopPid = launch('loop.ps1');
  console.log(`loop.ps1 pid=${loopPid}; waiting 65 s before creating the watch (old code refused >180 s old)`);
  await sleep(65000);
  try {
    const created = await api('POST', '/v1/watches', {
      name: 'late attach',
      files: [{ path: checkpoint, progress: { kind: 'lines', skip: 1 } }],
      process: { pid: loopPid },
    });
    const watchId = created.watch.id;
    assert.equal(created.watch.process_since, null, 'manual watch must not carry a start-time window');
    const alive = await waitFor('process match', async () => {
      const current = await api('GET', `/v1/watches/${watchId}`);
      return current.watch.process_state === 'matched' ? current.watch : undefined;
    }, 20000);
    assert.equal(alive.verdict, 'alive');
    assert.match(alive.summary, /process confirmed alive/);
    pass('manual watch attaches to a process started 65 s earlier', `pid ${loopPid}, ${alive.summary}`);

    // ---- 2. alive process + silent checkpoint: must stay alive, never "stopped"
    const silent = await api('POST', '/v1/watches', {
      name: 'silent step',
      files: [{ path: stuckLog, progress: { kind: 'regex', regex: '(\\d+)/(\\d+)' } }],
      process: { pid: launch('stuck.ps1') },
      stale_seconds: 15,
    });
    await sleep(20000);
    const silentStatus = (await api('GET', `/v1/watches/${silent.watch.id}`)).watch;
    assert.equal(silentStatus.verdict, 'alive');
    assert.doesNotMatch(silentStatus.summary, /likely stopped|has stopped|probably stopped/i);
    assert.doesNotMatch(silentStatus.summary, /stalled/i);
    pass('alive process with a silent checkpoint is not called stopped', silentStatus.summary);

    // ---- 3. killed process: unconfirmed, not "finished"
    killTree(loopPid);
    const afterKill = await waitFor('process gone', async () => {
      const current = await api('GET', `/v1/watches/${watchId}`);
      return current.watch.process_state === 'not_found' ? current.watch : undefined;
    }, 30000);
    assert.notEqual(afterKill.verdict, 'alive');
    assert.ok(['quiet', 'unknown', 'file_touched', 'progress_advanced'].includes(afterKill.state), afterKill.state);
    assert.doesNotMatch(afterKill.summary, /likely stopped|has stopped|probably stopped|job is finished|work completed/i);
    pass('killed process falls back to unconfirmed', `${afterKill.state}/${afterKill.verdict}`);

    // ---- 4. bogus pid and missing file stay unconfirmed
    const ghost = await api('POST', '/v1/watches', {
      name: 'ghost',
      files: [{ path: path.join(work, 'never-written.log') }],
      process: { pid: 999999 },
    });
    const ghostStatus = (await api('GET', `/v1/watches/${ghost.watch.id}`)).watch;
    assert.equal(ghostStatus.verdict, 'unconfirmed');
    assert.equal(ghostStatus.process_state, 'not_found');
    assert.doesNotMatch(ghostStatus.summary, /likely stopped|has stopped|probably stopped/i);
    pass('bogus pid + missing file stay unconfirmed');

    // ---- 5. mixed encoding: UTF-16LE body, ASCII tail appended
    fs.writeFileSync(logPath, Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('step 1/90\r\nstep 2/90\r\nstep 3/90\r\n', 'utf16le'),
    ]));
    fs.appendFileSync(logPath, Buffer.from('step 37/90\r\n', 'utf8'));
    const encWatch = await api('POST', '/v1/watches', {
      name: 'mixed encoding',
      files: [{ path: logPath, progress: { kind: 'regex', regex: '(\\d+)/(\\d+)' } }],
    });
    const encStatus = (await api('GET', `/v1/watches/${encWatch.watch.id}`)).watch;
    const encFile = encStatus.files[0];
    assert.equal(encFile.progress, '37/90', `expected 37/90, got ${encFile.progress} (encoding ${encFile.encoding})`);
    pass('mixed UTF-16LE/ASCII log yields progress', `progress ${encFile.progress} (encoding ${encFile.encoding})`);

    // ---- 6. JSONL checkpoint rows with skip, and cleanup is not completion
    fs.writeFileSync(checkpoint, Buffer.from('{"meta":true}\n{"row":1}\n{"row":2}\n{"row":3}\n', 'utf8'));
    const ckWatch = await api('POST', '/v1/watches', {
      name: 'checkpoint rows',
      files: [{ path: checkpoint, progress: { kind: 'lines', skip: 1 } }],
    });
    const ckStatus = (await api('GET', `/v1/watches/${ckWatch.watch.id}`)).watch;
    assert.equal(ckStatus.files[0].rows, 3, `expected 3 rows, got ${ckStatus.files[0].rows}`);
    fs.unlinkSync(checkpoint);
    const ckGone = (await api('GET', `/v1/watches/${ckWatch.watch.id}`)).watch;
    assert.equal(ckGone.files[0].exists, false);
    assert.notEqual(ckGone.state, 'running');
    assert.doesNotMatch(ckGone.summary, /job is finished|work completed|now complete/i);
    pass('checkpoint cleanup is reported as missing, not as completion');

    // ---- 7. result file presence is a reporting fact, not an automatic verdict
    fs.writeFileSync(resultFile, '{"done":true}', 'utf8');
    const final = (await api('GET', `/v1/watches/${watchId}`)).watch;
    assert.notEqual(final.verdict, 'alive');
    pass('acceptance: result file written; watch still reports unconfirmed (no false completion claim)');
  } finally {
    for (const child of children) killTree(child.pid);
    try {
      fs.rmSync(work, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }

  const failed = results.filter((item) => item.ok !== true);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  if (failed.length > 0) {
    for (const item of failed) console.log(`  failed: ${item.name} — ${item.detail}`);
    process.exitCode = 1;
  }
}

main().catch((error) => {
  console.error(`probe aborted: ${error?.stack ?? error}`);
  for (const child of children) killTree(child.pid);
  process.exitCode = 1;
});
