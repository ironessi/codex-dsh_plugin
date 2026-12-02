# Security policy

## Reporting a vulnerability

Please do not open a public issue for security problems. Report privately via
GitHub *Security → Advisories → Report a vulnerability* on
[ironessi/codex-dsh_plugin](https://github.com/ironessi/codex-dsh_plugin/security/advisories/new)
or by email to the maintainer listed on the repository profile. You can expect an
initial response within a few days.

## Design notes

- **Loopback only.** The DSH host plugin binds `127.0.0.1` (configurable `host`, but the
  default and supported setup is loopback) on port `45871`, with a fallback range of +20.
- **Token handling.** A 32-byte random token is generated per host start (or taken from
  `DSH_CODEX_BRIDGE_TOKEN`). It is compared in constant time, and the only client that
  reads it is the Codex-side MCP server via `~/.dsh/codex-bridge.json`. The token rotates
  whenever the DSH plugin is enabled/reloaded.
- **Approvals.** `auto_approve` is off by default. Tool calls that require user consent
  park the task in `waiting_for_approval` until the user decides in the DSH GUI; the
  bridge only auto-approves when the task explicitly asked for it.
- **Scope of a task.** A task can run tools in the chosen `cwd`. Treat the bridge like a
  local terminal: only start tasks with prompts you trust, and prefer leaving
  `auto_approve` off for anything that writes outside the workspace.
- **What is not protected.** The discovery file is only as safe as the user profile ACL;
  anyone who can read it can drive the bridge. Do not copy it into shared locations.
