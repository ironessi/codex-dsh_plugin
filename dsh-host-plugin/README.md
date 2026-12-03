# dsh-codex-bridge (DSH Host plugin)

Loopback control surface that lets an external agent host — Codex in this
project — dispatch tasks to **real DeepSeek Harness sessions**.

## Why a Host plugin

The DSH Web server authenticates every request with a token that is minted
inside the running host process and handed only to its own desktop shell, so an
outside process cannot use `/api`. This plugin instead opens its own loopback
HTTP endpoint (default `127.0.0.1:45871`, next free port if the configured one
is taken) and drives sessions through `ctx.agents.create()` / `ctx.agents.resume()`
— exactly the service the Web GUI uses.

Every bridge task is a normal persisted DSH session, so it appears in the DSH
GUI history and live view, and can be resumed after a DSH restart.

## Endpoints

All endpoints except `/health` require `Authorization: Bearer <token>`.
The token is written to `~/.dsh/codex-bridge.json` (mode 0600) together with the
port, so a local client can discover it:

```json
{ "service": "dsh-codex-bridge", "url": "http://127.0.0.1:45871", "token": "…", "pid": 12345 }
```

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | unauthenticated liveness probe |
| GET | `/v1/status` | bridge + live-agent summary |
| POST | `/v1/tasks` | start a task `{prompt, cwd?, title?, session_id?, auto_approve?, model?, reasoning_effort?}` |
| GET | `/v1/tasks?limit=20` | recent task summaries |
| GET | `/v1/tasks/:id[?wait=1&timeout_seconds=120]` | task detail, optionally wait for the terminal state |
| POST | `/v1/tasks/:id/cancel` | cancel the run |
| POST | `/v1/tasks/:id/continue` | follow-up prompt on the same DSH session |
| GET | `/v1/sessions?cwd=&running=1&text=1&tail=20&limit=30` | every DSH session: live state, title, counters, optional event tail |
| GET | `/v1/sessions/:id[?wait=1&text=1&tail=20]` | one session, any origin; wait while it runs |
| POST | `/v1/sessions/:id/cancel` | cancel the live turn of any session |
| GET | `/v1/jobs?session=&live=1&limit=50` | managed DSH jobs (`running`/`stopping` plus finished) with progress |
| GET | `/v1/jobs/:id` | one job: status, progress, detail, output tail |
| POST | `/v1/jobs/:id/cancel` | stop a managed job |
| GET | `/v1/watches` | background watches with live state |
| POST | `/v1/watches` | add a watch `{name?, session_id?, files?, progress_regex?, process?, stale_seconds?}` |
| GET \| DELETE | `/v1/watches/:id` | read or remove one watch |

Task states: `starting` → `running` → `completed` | `error` | `cancelled` |
`interrupted`. A task view carries `text` (all assistant text), `final_text`
(the last assistant message), the tool-call trail, and `waiting_for_approval`
when a DSH approval prompt is blocking the run.

## Configuration

| Key | Default | Meaning |
|---|---|---|
| `enabled` | `true` | disable the bridge entirely |
| `host` | `127.0.0.1` | loopback bind address |
| `port` | `45871` | first port tried; falls through to the next 20 |
| `autoApprove` | `false` | default for tasks that omit `auto_approve` |
| `observeAll` | `true` | observe every session in the DSH process, not only bridge tasks |
| `defaultCwd` | `$HOME` | workspace when a request omits `cwd` |
| `preset` | deployment default | Agent preset to mount on new sessions |
| `model` | DSH default model | model route override (`"provider/model"` or `{provider, model, reasoningEffort}`) |
| `maxTasks` | `200` | in-memory task history before the oldest terminal tasks are evicted |

`autoApprove: true` answers DSH approval prompts with `allowed-once` for tasks
that opted in (the client passes `auto_approve`); the default is `false`, which
leaves approvals to the normal DSH GUI prompt, and the task reports
`waiting_for_approval` while blocked.

## Notes

- Companion Codex-side plugin: `codex-dsh-bridge` (MCP stdio server + skill) in
  the parent directory.
- The bridge is never exposed beyond loopback.
