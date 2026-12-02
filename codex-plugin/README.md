# codex-dsh-bridge (Codex plugin)

A Codex plugin that lets **Codex delegate tasks to DeepSeek Harness (DSH)**.

- Codex side (this plugin): an MCP stdio server (`server/index.mjs`, zero
  dependencies, Node.js >= 18) exposing the `dsh_*` tools, plus a `dsh-tasks`
  skill that teaches Codex when and how to use them.
- DSH side (required): the companion Host plugin `dsh-codex-bridge`, which opens
  a loopback HTTP endpoint on `127.0.0.1` and runs each task as a real DSH
  session (visible in the DSH GUI, with tool approvals, persistence, resume).

```
Codex ──MCP stdio──> codex-plugin/server/index.mjs
                         │  HTTP + bearer token (127.0.0.1)
                         ▼
                    dsh-codex-bridge (DSH Host plugin)
                         │  ctx.agents.create / resume / followup
                         ▼
                    Real DSH sessions (persisted, visible in the DSH app)
```

## Layout

```
codex-plugin/
├── plugin.json              # portable Agent Plugins 1.0 manifest
├── .codex-plugin/plugin.json# Codex Desktop compatibility overlay
├── mcp.json                 # portable MCP declaration (${PLUGIN_ROOT})
├── .mcp.json                # Codex-native MCP declaration (template: install.ps1
│                            #   rewrites ${PLUGIN_ROOT} to absolute paths)
├── server/index.mjs         # MCP stdio server -> DSH bridge
└── skills/dsh-tasks/SKILL.md# routing + usage skill for Codex
```

## Install

Run `install.ps1` in the repository root (see the top-level README). It
registers a local Codex marketplace, enables the plugin, and adds a direct
`[mcp_servers.dsh]` entry so the tools work immediately.

`.mcp.json` in this repository is a **template**: Codex's native `.mcp.json`
format has no documented `${PLUGIN_ROOT}` substitution, so `install.ps1`
rewrites `args`/`cwd` to the absolute path of the copied plugin before Codex
reads it. The portable `mcp.json` keeps `${PLUGIN_ROOT}` because the Agent
Plugins 1.0 spec defines that substitution.

## Tools

`dsh_run_task`, `dsh_send_task`, `dsh_task`, `dsh_task_list`, `dsh_continue_task`,
`dsh_cancel_task`, `dsh_sessions`, `dsh_status`, `dsh_health`.

## Troubleshooting

- **"no discovery file was found"** — start DSH. The Host plugin writes
  `%USERPROFILE%\.dsh\codex-bridge.json` on activation. If DSH runs but no file
  exists, enable the `dsh-codex-bridge` plugin in DSH (Plugins list) or restart
  DSH.
- **401** — stale token file; restart DSH or remove `~/.dsh/codex-bridge.json`.
- **`waiting_for_approval`** — approve the request in the DSH GUI, or pass
  `auto_approve: true` for trusted unattended runs.
- **Node not found** — the MCP server needs `node` on `PATH`; point `.mcp.json`
  / `[mcp_servers.dsh]` at an absolute `node.exe` if necessary.
