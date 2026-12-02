# Contributing

Thanks for taking a look! This repository is two small plugins plus installers, so
contributions are easy to test locally.

## Development setup

1. Node.js >= 18 on `PATH`.
2. A DSH desktop installation (for the host plugin and end-to-end probes).
3. A Codex desktop installation (for the plugin materialization path).

## Checks before opening a PR

```powershell
npm run check                 # node --check on both entry points
npm test                      # offline MCP protocol tests, no DSH required
node scripts/e2e-bridge.cjs   # optional: requires a running DSH bridge
```

## Guidelines

- `codex-plugin/server/index.mjs` must stay **dependency-free** (Node built-ins only) and
  must keep working when DSH is not running: tool listing and `dsh_health` errors should be
  helpful, never crashes.
- `dsh-host-plugin/index.js` runs inside DSH and may only use the services it declares in
  `inject` (`agents`) plus `ctx.get(...)` lookups (`sessionPersistence`, `agentDefaultModel`,
  `agentPresets`, `subagents`). Do not import `@deepseek-ai/dsh-*` packages — profile
  plugins cannot resolve them.
- Keep the two manifests (`.codex-plugin/plugin.json` and root `plugin.json`) in sync for
  name/version/description/interface fields.
- Update `CHANGELOG.md` for user-visible changes.
- Never commit machine-specific paths, tokens, `~/.dsh` files, or `codex-exec.log`.

## Commit messages

Short imperative subject line, optional body explaining the "why". Example:

```
host: fall back to create() when resume() fails on a stale id
```
