#!/usr/bin/env node
/**
 * End-to-end probe for v1.2.0 background watches.
 *
 *   node scripts\e2e-watch.mjs
 *
 * Covers:
 *   1. manual watch: log file progress regex + command-line process matcher on a detached process
 *   2. auto-detection: a DSH session that launches a detached script gets a watch, and the
 *      launch result's PID is attached to it
 *   3. counters surfaced by /v1/status and /v1/watches
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

// ASCII-only workspace: PowerShell 5.1 reads ANSI, so a UTF-8 script with a
// non-ASCII path would silently write to the wrong place.
const BASE = 'C:\\Users\\Public\\dsh-codex-watch';
const LOG = join(BASE, 'loop.log');
const STOP = join(BASE, 'loop.stop');
const SCRIPT = join(BASE, 'loop.ps1');
const LAUNCH = join(BASE, 'launch.ps1');

function discovery() {
  const paths = [
    process.env.DSH_CODEX_BRIDGE_FILE,
    join(homedir(), '.dsh', 'codex-bridge.json'),
    join(homedir(), '.dsh-next', 'codex-bridge.json'),
  ].filter(Boolean);
  for (const path of paths) {
    if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  }
  throw new Error('bridge discovery file not found');
}

const bridge = discovery();
const baseUrl = String(bridge.url).replace(/\/+$/, '');
const token = String(bridge.token || '');

async function api(method, path, { body, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetch(`${baseUrl}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    return { status: response.status, payload: text.length > 0 ? JSON.parse(text) : {} };
  } finally {
    clearTimeout(timer);
  }
}

const results = [];
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ` — ${detail}` : ''}`);
  return ok;
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(fn, timeoutMs, intervalMs = 500) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = await fn();
    if (last !== undefined && last !== null) return last;
    await sleep(intervalMs);
  }
  return undefined;
}

function stopLoop(pid) {
  try {
    writeFileSync(STOP, 'stop\n');
  } catch {
    // ignore
  }
  if (Number.isFinite(pid) && pid > 0) {
    try {
      execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Stop-Process -Id ${pid} -Force -ErrorAction SilentlyContinue`], { timeout: 10000, windowsHide: true });
    } catch {
      // ignore
    }
  }
}

async function main() {
  mkdirSync(BASE, { recursive: true });
  writeFileSync(
    SCRIPT,
    [
      "param([string]$Log = '" + LOG + "', [string]$Stop = '" + STOP + "', [int]$Total = 120)",
      'for ($i = 1; $i -le $Total; $i++) {',
      '  Add-Content -LiteralPath $Log -Value ("step $i/$Total")',
      '  if (Test-Path -LiteralPath $Stop) { break }',
      '  Start-Sleep -Seconds 1',
      '}',
      '',
    ].join('\r\n'),
    'latin1',
  );
  if (existsSync(LOG)) rmSync(LOG);
  if (existsSync(STOP)) rmSync(STOP);
  writeFileSync(LOG, 'step 0/120\n');

  const health = await api('GET', '/health');
  check('bridge health', health.payload.ok === true && health.payload.version === '1.2.0', `version=${health.payload.version}`);

  // ---- 1. detached process, watched by file + command line ----
  writeFileSync(
    LAUNCH,
    [
      '$p = Start-Process powershell.exe -ArgumentList \'-NoProfile\',\'-ExecutionPolicy\',\'Bypass\',\'-File\',\'' + SCRIPT + '\' -WindowStyle Hidden -PassThru',
      '$p.Id',
      '',
    ].join('\r\n'),
    'latin1',
  );
  const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', LAUNCH], {
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
  const childPid = Number(String(out).trim());

  const manual = await api('POST', '/v1/watches', {
    body: {
      name: 'probe log',
      files: [{ path: LOG, progress_regex: 'step (\\d+)/(\\d+)' }],
      process: { cmdline: 'loop.ps1' },
      stale_seconds: 20,
    },
  });
  const manualWatch = manual.payload.watch;
  check('manual watch created', manual.status === 200 && typeof manualWatch?.id === 'string', `id=${manualWatch?.id} state=${manualWatch?.state}`);

  const live = await waitFor(async () => {
    const response = await api('GET', `/v1/watches/${manualWatch.id}`);
    const watch = response.payload.watch;
    if (watch === undefined) return undefined;
    if (watch.state === 'running' && Array.isArray(watch.process) && watch.process.length > 0) return watch;
    return undefined;
  }, 25000, 700);
  check('manual watch sees the live process', live !== undefined, live ? `pids=${live.process.map((p) => p.pid).join(',')}` : `spawned pid=${childPid}`);
  check('manual watch extracts log progress', /^step \d+\/120$/.test(String(live?.files?.[0]?.progress ?? '')), `progress=${live?.files?.[0]?.progress}`);

  await sleep(4000);
  const later = await api('GET', `/v1/watches/${manualWatch.id}`);
  const laterProgress = later.payload.watch?.files?.[0]?.progress;
  check('progress advances while the script runs', typeof laterProgress === 'string' && laterProgress !== 'step 0/120', `progress=${laterProgress}`);

  // ---- 2. auto-detection from a real DSH session ----
  const launchCommand =
    "$p = Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','" + SCRIPT + "' -WindowStyle Hidden -PassThru; 'PID=' + $p.Id";
  const task = await api('POST', '/v1/tasks', {
    body: {
      prompt:
        '用 pwsh 工具原样执行下面这条命令，然后只回复 STARTED，不要等待脚本结束：\n' + launchCommand,
      cwd: BASE,
      auto_approve: true,
      title: 'watch auto-detect probe',
    },
  });
  const taskInfo = task.payload.task;
  check('probe task accepted', (task.status === 200 || task.status === 202) && typeof taskInfo?.session_id === 'string', `http=${task.status} session=${taskInfo?.session_id}`);

  const autoSummary = await waitFor(async () => {
    const list = await api('GET', '/v1/watches');
    return (list.payload.watches ?? []).find((watch) => watch.session_id === taskInfo?.session_id && watch.kind === 'auto');
  }, 90000, 1000);
  check('auto-detected background launch', autoSummary !== undefined, autoSummary ? `id=${autoSummary.id}` : 'no auto watch appeared');

  let autoDetail;
  if (autoSummary !== undefined) {
    autoDetail = await waitFor(async () => {
      const detail = (await api('GET', `/v1/watches/${autoSummary.id}`)).payload.watch;
      if (detail === undefined) return undefined;
      const hasSignal = (Array.isArray(detail.files) && detail.files.length > 0)
        || (Array.isArray(detail.process) && detail.process.length > 0)
        || Number.isInteger(detail.pid);
      return hasSignal ? detail : undefined;
    }, 25000, 800);
    check('auto watch attaches a file/process signal', autoDetail !== undefined, autoDetail ? `state=${autoDetail.state} files=${(autoDetail.files ?? []).length} procs=${(autoDetail.process ?? []).length}` : `state=${autoSummary.state}`);
  }

  // ---- 3. counters ----
  const status = await api('GET', '/v1/status');
  const watches = status.payload.watches ?? {};
  check('status exposes watch counters', Number.isInteger(watches.total) && watches.total >= 1, `total=${watches.total} active=${watches.active} running=${watches.running}`);

  // ---- 4. cleanup ----
  stopLoop(childPid);
  await api('DELETE', `/v1/watches/${manualWatch.id}`);
  if (autoSummary !== undefined) await api('DELETE', `/v1/watches/${autoSummary.id}`);
  const after = await api('GET', '/v1/watches');
  check('watches removed', (after.payload.watches ?? []).every((watch) => watch.id !== manualWatch.id));
  const gone = await api('GET', `/v1/watches/${manualWatch.id}`);
  check('removed watch is gone', gone.status === 404);
  try {
    rmSync(STOP);
    execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      "Get-CimInstance Win32_Process -Filter \"Name='powershell.exe'\" | Where-Object { $_.CommandLine -like '*loop.ps1*' -and $_.CommandLine -notlike '*dsh-subprocess-local*' -and $_.ProcessId -ne $PID } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }"],
      { timeout: 20000, windowsHide: true });
    rmSync(LOG);
    rmSync(LAUNCH);
    check('probe files cleaned up', true);
  } catch (error) {
    check('probe files cleaned up', false, String(error.message).slice(0, 160));
  }

  const failed = results.filter((item) => !item.ok);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed`);
  process.exitCode = failed.length === 0 ? 0 : 1;
}

main().catch((error) => {
  console.error('probe crashed:', error);
  process.exitCode = 1;
});
