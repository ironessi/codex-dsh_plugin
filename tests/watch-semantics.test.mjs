// Truthfulness guarantees for `dsh_watch` output.
//
// The bridge must never turn "I cannot see the process" into "it stopped",
// and it must never turn "the file moved" into "it is still progressing".
// These tests feed synthetic watch payloads to the formatter, which is the
// last place a wrong claim could reach Codex.
import assert from 'node:assert/strict';
import test from 'node:test';

import { formatWatch, formatWatchList } from '../codex-plugin/server/index.mjs';

const base = {
  id: 'watch-1',
  name: 'group 4 training',
  state: 'quiet',
  verdict: 'unconfirmed',
  process_state: 'not_found',
  session_id: null,
  created_at: new Date(0).toISOString(),
  last_checked_at: new Date(0).toISOString(),
  stale_seconds: 120,
  process: [],
  files: [],
  summary: 'no matching process now (this alone does not prove it stopped)',
};

test('a missing process with no evidence is reported as unconfirmed, never as stopped', () => {
  const text = formatWatch({ ...base, files: [{ path: 'C:\\exp\\run.log', exists: true, size: 10, updated_at: new Date(0).toISOString(), age_seconds: 3600 }] });
  assert.match(text, /verdict: unconfirmed/);
  assert.match(text, /does not prove it stopped/);
  assert.doesNotMatch(text, /likely stopped/i);
  assert.doesNotMatch(text, /stalled/i);
});

test('an unavailable process query makes process absence meaningless', () => {
  const text = formatWatch({
    ...base,
    state: 'unknown',
    process_state: 'unavailable',
    process_scan_error: 'Process scan failed: access denied',
    files: [{ path: 'C:\\exp\\run.log', exists: true, size: 10, updated_at: new Date(0).toISOString(), age_seconds: 5 }],
    summary: 'process not confirmed: process query unavailable (Access denied)',
  });
  assert.match(text, /process query unavailable/);
  assert.match(text, /absence of a process match means nothing here/);
  assert.doesNotMatch(text, /likely stopped|has stopped|it stopped/i);
});

test('file movement is activity, not proof of progress', () => {
  const text = formatWatch({
    ...base,
    state: 'file_touched',
    verdict: 'active_but_unconfirmed',
    process_state: 'not_found',
    files: [{ path: 'C:\\exp\\run.log', exists: true, size: 99, updated_at: new Date(0).toISOString(), age_seconds: 3 }],
  });
  assert.match(text, /active_but_unconfirmed/);
  assert.match(text, /activity, not proof/);
  assert.doesNotMatch(text, /still running/i);
});

test('an alive process is the only verdict that claims liveness', () => {
  const text = formatWatch({
    ...base,
    state: 'running',
    verdict: 'alive',
    process_state: 'matched',
    process: [{ pid: 1234, name: 'powershell.exe', created_at: new Date(0).toISOString(), commandline: 'powershell -File train.ps1' }],
    summary: 'process confirmed alive: powershell.exe(1234)',
  });
  assert.match(text, /alive/);
  assert.match(text, /process confirmed alive/);
});

test('line-based checkpoint progress is reported as rows', () => {
  const text = formatWatch({
    ...base,
    state: 'progress_advanced',
    verdict: 'active_but_unconfirmed',
    process_state: 'not_found',
    files: [{ path: 'C:\\exp\\partial.jsonl', exists: true, size: 2048, updated_at: new Date(0).toISOString(), age_seconds: 2, rows: 14, changed_since_last_check: true, encoding: 'utf-8' }],
  });
  assert.match(text, /progress 14 rows/);
  assert.match(text, /advanced since last check/);
});

test('watch list shows both the state and the verdict', () => {
  const text = formatWatchList([{ ...base, id: 'watch-9', name: 'exp', last_checked_at: new Date(0).toISOString() }]);
  assert.match(text, /watch-9 \[quiet\/unconfirmed\]/);
});
