# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [1.3.1] - 2026-12-04

### Fixed

- **`dsh_watch` no longer invents a start time for manual watches.** A manual watch
  defaulted to `since = now - 60 s` (plus a 120 s grace), so a process started more than
  ~3 minutes earlier never matched and the watch said "no matching process". Manual
  watches are now unbounded; only the watches auto-created from a `Start-Process` /
  `nohup` launch keep the launch-time bound. `/v1/watches/:id` exposes `process_since`
  so the difference is visible.
- **"Files still updating" no longer means "still running".** `watchStatus` reports three
  independent facts — `process_state` (`matched` / `not_found` / `unavailable` /
  `not_configured`), per-file `progress` and `changed_since_last_check`, and a top-level
  `verdict` (`alive` / `active_but_unconfirmed` / `unconfirmed`). `stalled` and
  "likely stopped" wording is gone; a quiet file is `quiet` with an explicit "this alone
  does not prove it stopped". A failed process query (`unavailable`) is now called out
  instead of silently matching nothing.
- **Progress is no longer UTF-8-only.** Log tails are decoded from their BOM and a
  NUL-byte sniff (UTF-16LE / UTF-16BE / UTF-8, with GBK and latin1 fallbacks), so logs
  written by Windows PowerShell (`Out-File` defaults to UTF-16LE) and appended by cmd or
  Python still match `progress_regex`. A UTF-16 file with a plain-ASCII tail appended by a
  second writer (common with `Out-File` + `Add-Content`) decodes both halves correctly.
- **PID tracking verifies identity.** A pid match requires the process creation time to be
  compatible with the recorded launch (±120 s), so a recycled pid cannot fake liveness.

### Added

- Checkpoint-based progress: `progress` accepts `{kind: "lines", skip: 1}` (JSONL
  checkpoint — `rows` = lines − skip), `{kind: "json_rows", key?}` (JSON array/object) and
  `{kind: "regex", regex}`; `progress_regex` / plain strings still work.
- `scripts/e2e-watch-truth.mjs` — acceptance probe against real OS processes: a watch
  attached 65 s after launch still matches; an alive process with a silent checkpoint stays
  `alive`; a killed process degrades to `unconfirmed`; a bogus pid and a missing file stay
  unconfirmed; a UTF-16LE log with an ASCII tail yields `37/90`; a JSONL checkpoint counts
  rows with `skip=1` and a deleted checkpoint is reported as missing, not as complete.
- `tests/watch-semantics.test.mjs` — guards the formatter: only a confirmed process may
  claim `alive`; "unavailable", "file moved" and "quiet" must never read as "stopped".

## [1.3.0] - 2026-12-03

### Added

- **DSH managed jobs, live.** The bridge now subscribes to DSH's job registry
  (`ctx.jobs`) and to the `job/registered` / `job/settled` session events, so
  background work that outlives the tool call is visible from Codex:
  - `dsh_jobs` — list jobs (live `running` / `stopping`, plus finished), per session;
  - `dsh_job` — one job with status, progress, detail and the tail of its output;
  - `dsh_job_cancel` — stop a job.
- **Background watches** (developed for 1.2.0, first shipped here). `dsh_watch` (add / list /
  status / remove) tracks a detached script by its progress file (`progress_regex`) and/or
  its process command line, reporting `running`, `recent_activity`, `stalled` or `unknown`
  with the last progress value; shell launches through `Start-Process`, `nohup`,
  `schtasks /create` or `systemd-run` are detected automatically.
- HTTP: `GET|POST /v1/watches`, `GET|DELETE /v1/watches/:id`; `/v1/status` lists watches.
- HTTP: `GET /v1/jobs`, `GET /v1/jobs/:id`, `POST /v1/jobs/:id/cancel`;
  `/v1/status` reports the job ledger; `dsh_session` warns when a session is idle but
  its jobs are still running.
- `scripts/e2e-jobs.mjs`: a real background job (registered by a bridge task) is listed,
  read, cancelled and confirmed settled.

### Changed

- Settled jobs stay in the ledger (marked finished) instead of disappearing, so a job
  can still be read after it ends; records are reconciled against the job registry when
  a session's events stop flowing.
- `dsh_status` and `dsh_session` distinguish "session idle" from "nothing is running".

## [Unreleased]

## [1.1.0] - 2026-12-03

### Added

- **See every DSH session, not just bridge tasks.** The host plugin now observes every
  session in the DSH process (bridge-created *and* sessions started directly in the DSH
  desktop app) and exposes titles, live state, turn/tool counters, pending tools,
  approvals and an event tail:
  - `dsh_sessions` — list all sessions, `running: true` for live ones, optional event tail;
  - `dsh_session` — read one session by id, optionally blocking while it runs;
  - `dsh_session_events` — cheap event tail for progress polling;
  - `dsh_cancel_session` — cancel the live turn of any session by id.
- HTTP: `GET /v1/sessions`, `GET /v1/sessions/:id?wait=1&timeout_seconds=…`,
  `POST /v1/sessions/:id/cancel`; `/v1/tasks/:id` now also accepts `session-…` ids.
- `/v1/status` reports observed/running session counts and the running sessions.
- Historical sessions (finished in the GUI) are hydrated from the DSH session log, so
  `dsh_session` still returns their title and last answer after the fact.
- `scripts/e2e-session-observe.cjs`: live + historical session observation probe
  (running detection, title, cancel by session id, unknown id 404).

### Changed

- `dsh_sessions` now returns all sessions with live state instead of only resumable
  persisted ids; `dsh_status` output includes the observed-session counters.
- Cancelling a bridge task through `POST /v1/sessions/:id/cancel` now settles the task as
  `cancelled` (was `interrupted`).
- `scripts/mcp-smoke.mjs` covers the 12 tools including a live cancel attempt.

## [1.0.2] - 2026-12-02

### Fixed

- **Installer**: re-running `install.ps1` appended a second copy of the `dsh-local`,
  `codex-dsh-bridge` and `dsh` tables instead of replacing them, leaving Codex with a
  `duplicate key` / `unclosed table` error on startup. On Windows PowerShell 5.1 an
  array-building expression collapsed four patterns into one array-valued string, so the
  dedupe filter never matched. The lookup now lives in `lib/codex-config.ps1`
  (`Update-CodexBridgeConfig` / `Remove-CodexBridgeConfig` / `Get-CodexBridgeDropPatterns`),
  which both installers share, and `tests/install-config.test.ps1` locks the behaviour in.

### Added

- `lib/codex-config.ps1`: shared, dependency-free `config.toml` editor used by both
  installers; install/uninstall are now idempotent.
- `tests/install-config.test.ps1`: PowerShell 5.1 regression test for the config editor
  (dedupe, stale-block removal, unrelated settings preserved, no BOM), wired into CI.

## [1.0.1] - 2026-12-02

### Fixed

- **DSH host plugin**: a brand-new session id could be mistaken for an existing one
  (`sessionPersistence.stat()` resolves without a value instead of throwing), which made
  the bridge call `ctx.agents.resume()` and fail with
  `SessionPersistenceNotFoundError: session "…" not found`. The bridge now treats a
  missing session as missing and falls back to `ctx.agents.create()` if a resume still fails.
- **Install scripts**: Windows PowerShell 5.1 wrote UTF-8 BOMs and read `config.toml`
  through the ANSI code page, which corrupted non-ASCII paths such as
  `[projects.'C:\Users\<name>\…']` and made Codex fail with `unclosed table, expected ]`.
  Both scripts now read and write strict UTF-8 without BOM and keep a timestamped backup.

## [1.0.0] - 2026-12-02

### Added

- DSH Host plugin `dsh-codex-bridge`: loopback HTTP control surface (`127.0.0.1`, bearer
  token, discovery file `~/.dsh/codex-bridge.json`) that creates and resumes real DSH
  sessions through `ctx.agents`, tracks turns/tool calls/approvals, and exposes
  `/v1/tasks`, `/v1/tasks/:id/continue`, `/v1/tasks/:id/cancel`, `/v1/sessions`, `/v1/status`.
- Codex plugin `codex-dsh-bridge`: portable `plugin.json`, `.codex-plugin/plugin.json`
  compatibility overlay, `mcp.json` + `.mcp.json`, a `dsh-tasks` skill, and a
  zero-dependency Node stdio MCP server with `dsh_run_task`, `dsh_send_task`, `dsh_task`,
  `dsh_task_list`, `dsh_continue_task`, `dsh_cancel_task`, `dsh_sessions`, `dsh_status`,
  `dsh_health`.
- `install.ps1` / `uninstall.ps1` for the file-based Codex install path used by builds
  without a `codex plugin` CLI: local marketplace, `config.toml` registration, skill copy.
- End-to-end probes (`scripts/`) and offline MCP protocol tests (`tests/`).
