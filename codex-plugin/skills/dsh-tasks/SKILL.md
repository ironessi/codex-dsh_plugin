---
name: dsh-tasks
description: Delegate tasks to the local DeepSeek Harness (DSH) desktop app through the dsh MCP tools — start a task, wait for or poll its result, continue the same DSH session with follow-ups, list sessions, or cancel running work. Use when the user asks to hand work to DSH / DeepSeek Harness, when a task should run in the DSH app (separate persisted session, visible in the DSH GUI), for long-running builds or refactors that can run in the background, or when checking on tasks DSH is already running.
---

# Delegate tasks to DeepSeek Harness (DSH)

This plugin exposes the DSH task bridge as MCP tools. DSH is a separate desktop
application that runs each task in its own persisted agent session with its own
model, tools, file access and approval prompts. Codex orchestrates; DSH executes.

## Mental model

- A **task** is one launch of a DSH session with one user prompt. It has a
  `task_id`, a `session_id` and a state: `starting`, `running`, `completed`,
  `error`, `cancelled` or `interrupted`.
- The **session** is the durable container: follow-ups to the same task reuse it,
  and `session_id` can be passed to `dsh_run_task` to resume it later.
- A task can be **waiting for approval**: DSH asked the human to allow a tool. The
  tool result then says `waiting_for_approval`; tell the user, or start
  unattended work with `auto_approve: true` when the user authorized it.

## Tools

| Tool | Use it for |
| --- | --- |
| `dsh_run_task` | Hand over a task and **wait** for the result (best for work expected to finish in minutes). |
| `dsh_send_task` | Start a task and return immediately; poll with `dsh_task`. Best for long work. |
| `dsh_task` | Read one task; `wait: true` blocks until it finishes or the timeout. |
| `dsh_task_list` | List recent tasks and their states. |
| `dsh_continue_task` | Send a follow-up prompt to the same DSH session (keeps context). |
| `dsh_cancel_task` | Cancel a running task; the session survives. |
| `dsh_sessions` | List persisted DSH sessions that can be reused. |
| `dsh_status` / `dsh_health` | Check bridge health, live agents and task counters. |

## Working rules

1. **Always pass an absolute `cwd`** for repository work (the project directory).
   Without it the DSH default workspace is used, which is usually wrong.
2. **Give DSH a complete, self-contained prompt** — it does not see this Codex
   conversation. Include: goal, files/paths, constraints, acceptance checks,
   and what to report back (files changed, commands run, test results).
3. **Choose the wait strategy by task length.** Under ~5 minutes: `dsh_run_task`.
   Longer: `dsh_send_task` + `dsh_task {wait: true}` polls (10–120 s each), so you
   can keep working in between.
4. **Follow-ups go to `dsh_continue_task`**, not a new task, when the work is a
   continuation ("now fix the failing test").
5. **Report back what DSH actually did**: its final text, tool trail highlights,
   session id, and how to open the session in the DSH GUI.
6. **Never claim work is done** because a task was started. Verify with
   `dsh_task` (state `completed`) and inspect the reports/files yourself.
7. If a tool returns an error saying the bridge is unreachable, DSH is not
   running or the companion `dsh-codex-bridge` Host plugin is disabled in DSH.
   Ask the user to start/install DSH rather than guessing.

## Examples

```
task = dsh_run_task(
  prompt = "Refactor src/auth/session.ts to extract a SessionStore class, add unit
            tests, run `pnpm test src/auth`, and report files changed and test output.",
  cwd    = "C:\\projects\\my-app")
```

```
id = dsh_send_task(prompt = "Run the full e2e suite and triage every failure.",
                   cwd    = "C:\\projects\\my-app")
dsh_task(task_id = id, wait = true, timeout_seconds = 120)   # poll as needed
```

```
dsh_continue_task(task_id = id, prompt = "Two tests still fail on Windows: fix them.")
```

## Result format

Results render as a compact block: task id and state, session id, cwd, duration,
turn and tool counts, the assistant text (capped by `max_chars`, default 12000),
and a tool trail of the last 20 tool calls with short previews.
