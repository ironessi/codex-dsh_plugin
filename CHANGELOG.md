# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/) and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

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
