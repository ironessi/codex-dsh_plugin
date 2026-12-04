# codex-dsh-bridge（中文说明）

**让 OpenAI Codex 把真实任务交给 DeepSeek Harness（DSH）执行，并看见 DSH 里发生的一切。**

Codex 可以启动 DSH 任务、等待或轮询结果、在**同一个** DSH 会话里继续追加指令、列出可恢复的
DSH 会话、取消正在跑的任务。从 v1.1.0 起，它也能看见你直接在 DSH 桌面应用里开的会话：
标题、实时状态、每个会话的轮数/工具数与事件尾巴。每个任务都跑在真实的、持久化的 DSH 会话里：
在 DSH 图形界面里可见、可接管，会用到 DSH 的工具与审批，重启后仍可恢复。

[![CI](https://github.com/ironessi/codex-dsh_plugin/actions/workflows/ci.yml/badge.svg)](https://github.com/ironessi/codex-dsh_plugin/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/ironessi/codex-dsh_plugin?label=release&color=blue)](https://github.com/ironessi/codex-dsh_plugin/releases)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) · 简体中文

```mermaid
flowchart LR
  subgraph Codex["OpenAI Codex"]
    A[Agent] --> B["MCP 工具<br/>dsh_run_task / dsh_task / …"]
  end
  B -- "stdio (MCP)" --> C["codex-dsh-bridge<br/>Codex 插件 · 零依赖 MCP server"]
  C -- "HTTP + Bearer token<br/>仅 127.0.0.1" --> D["dsh-codex-bridge<br/>DSH Host 插件"]
  D -- "ctx.agents.create / resume<br/>+ 会话观察" --> E["真实 DSH 会话<br/>（桥任务与 GUI 开的活）"]
```

## 为什么必须做成两个插件

DSH 的 Web/API 鉴权 token 只活在 DSH 主进程里（桌面壳通过 IPC 收到带 token 的 URL），
外部进程无法复用它，所以 Codex 不能直接调 DSH Web API。桥从内部打通：

- **DSH Host 插件**在 loopback 上起一个小 HTTP 服务，写 `~/.dsh/codex-bridge.json`
  （`url` + 随机 `token`），通过 DSH 的 `agents` 服务创建/恢复真实会话；
- **Codex 插件**读取这个发现文件，把 HTTP 包装成 MCP 工具给 Codex 用。

DSH 的 token 不会进入 Codex，也没有任何东西暴露到 `127.0.0.1` 之外。

## 安装（两半都要装）

### 1. DSH 侧（Host 插件）

把 `dsh-host-plugin/` 装进 DSH profile：

- **图形界面**：DSH → 插件 → **添加插件** → 选择 `dsh-host-plugin` 目录，然后重启 DSH；
- **让 DSH 里的 agent 装**：让它调用 `plugin_manager install_bundle`，参数用 `dsh-host-plugin/` 的绝对路径，然后重载/重启 DSH。

DSH 启动后确认桥活着：

```powershell
Get-Content $env:USERPROFILE\.dsh\codex-bridge.json
Invoke-RestMethod http://127.0.0.1:45871/health
# ok  service=dsh-codex-bridge  version=1.3.0  port=45871
```

### 2. Codex 侧（插件）

```powershell
cd <本仓库>
powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\install.ps1
```

安装脚本可重复执行，会：

1. 把 `codex-plugin/` 复制到 `%USERPROFILE%\.codex\local-marketplaces\dsh-local\plugins\codex-dsh-bridge\`，并写入绝对路径 `.mcp.json`；
2. 在 `…\dsh-local\.agents\plugins\marketplace.json` 注册本地 marketplace；
3. 备份并更新 `%USERPROFILE%\.codex\config.toml`：`[marketplaces.dsh-local]`、`[plugins."codex-dsh-bridge@dsh-local"] enabled = true`，外加兼容兜底 `[mcp_servers.dsh]`；
4. 把 `skills/dsh-tasks` 复制到 `%USERPROFILE%\.codex\skills\`。

然后**完全退出 Codex（托盘也要退）再打开**，检查：

```powershell
codex mcp list
# dsh   C:\Program Files\nodejs\node.exe   …\server\index.mjs   enabled
```

对 Codex 说"用 dsh_status 检查 DSH 桥"，看到 `DSH bridge dsh-codex-bridge v1.3.0 — ok on port 45871` 即成功。

卸载：`powershell.exe -NoProfile -ExecutionPolicy Bypass -File .\uninstall.ps1`

## 使用

直接对 Codex 说话即可：

> 用 DSH 在 `C:\work\project` 里跑测试，把失败原因总结给我。

> 在 DSH 里起一个长时间重构，不要等，我继续在这边干活，你轮询它。

> 继续刚才那个 DSH 任务：顺便把 CHANGELOG 也更新了。

> 这个工作区有哪些 DSH 会话可以恢复？

> DSH 里现在在跑什么？盯着 `train-v3` 那个会话，跑完告诉我。

> 把 `C:\work\project` 里卡住的会话停掉。

## 不只是桥任务：看见 DSH 里的全部会话

从 v1.1.0 起，DSH 侧插件会观察 DSH 进程内的**所有**会话——包括你直接在 DSH 桌面应用里开的那些。
这补上了最常见的盲区：Codex 不再只看得到自己发起的任务。从 v1.3.0 起，它还会读 DSH 的**受管作业**（managed job）账本——训练脚本、开发服务器、脱离工具调用的后台 shell 这类"活过工具返回"的后台工作，也会带着实时状态、进度行和输出尾巴持续可见。

| MCP 工具 | 作用 |
| --- | --- |
| `dsh_run_task` | 新建 DSH 任务（新会话，或指定可恢复的 `session_id`）；`wait` 等完成，或按 `timeout_seconds` 超时返回 |
| `dsh_send_task` | 异步版 `dsh_run_task`，立即返回 task_id |
| `dsh_task` | 查询单个任务，可等待；返回助手输出 + 工具轨迹 |
| `dsh_task_list` | 列出桥里的任务 |
| `dsh_continue_task` | 在**同一个** DSH 会话里追加指令 |
| `dsh_cancel_task` | 取消正在跑的任务 |
| `dsh_sessions` | 列出**全部** DSH 会话（`running: true` 只看在跑的），带标题、cwd、实时状态、轮数/工具数、最后活动时间 |
| `dsh_session` | 按会话 id 读取任意会话（DSH 界面开的、桥开的都行），可阻塞等待其跑完 |
| `dsh_session_events` | 只取某会话的事件尾巴（轮次开始/结束、工具调用/结果、审批、错误），适合反复轮询进度 |
| `dsh_cancel_session` | 按会话 id 取消任意会话的当前轮 |
| `dsh_jobs` | 列出 DSH **受管作业**（在跑的 `running`/`stopping`，以及已结束的），可按会话过滤 |
| `dsh_job` | 单个作业：状态、进度、细节、输出尾巴 |
| `dsh_job_cancel` | 停掉一个受管作业 |
| `dsh_watch` | 为文件（可带 `progress`：行数/JSON 长度/正则）和/或进程加**后台观察**，用于 DSH 没包装成受管作业的活 |
| `dsh_status` / `dsh_health` | 连通性检查、默认模型、任务计数、当前在跑的会话 |

任务结果包含：状态（`starting`/`running`/`completed`/`error`/`cancelled`/`interrupted`）、
会话 id、模型、轮数、工具调用（参数与结果摘要）、是否 `waiting_for_approval`、空闲时长。

已经结束的会话会从 DSH 会话日志里回读，所以 `dsh_session` 事后也能给出标题和最后的回答——
"那个实验到底跑了什么"这类问题事后也查得到。

### 后台工作：会话空闲 ≠ 已经停了

DSH 会话变成 `idle` 只说明它的这一轮结束了，它启动的作业还在跑。从 v1.3.0 起，桥会订阅
DSH 的作业注册表以及 `job/registered` / `job/settled` 会话事件，所以"还在不在跑"由作业
账本回答，而不是靠会话状态猜：

- `dsh_jobs {session_id: "session-…", live: true}` —— 某会话在跑的作业
- `dsh_job {job_id: "pwsh-…"}` —— 状态、进度、细节，以及作业输出的最后一段
- `dsh_job_cancel {job_id: "pwsh-…"}` —— 直接从 Codex 停掉它

对于**不是**受管作业的后台进程，用 `dsh_watch`。它把"到底还活不活"拆成三件独立的事实，
从不合并成一个猜测：

- **进程**：`matched`（pid 或命令行命中；pid 还要创建时间对得上，避免 PID 复用被当成活着）、
  `not_found`、`unavailable`（查询本身失败——这时"没命中"不说明任何事）、`not_configured`；
- **文件**：大小、`updated_at`，以及 `progress`——JSONL checkpoint 用
  `{kind: "lines", skip: 1}`（`rows` = 行数 − skip），JSON 数组/对象用
  `{kind: "json_rows", key?}`，日志行用 `{kind: "regex", regex: "(\\d+/\\d+)"}`。混合编码的
  日志（Windows PowerShell 默认 UTF-16LE、cmd/GBK、Python UTF-8 追加到同一文件）按 BOM 和
  NUL 字节比例解码，不再一律当 UTF-8；
- **结论**：只有确认到进程才是 `alive`；只有文件在动是 `active_but_unconfirmed`；其余一律
  `unconfirmed`。文件安静或进程查不到会报成 `quiet`/`unknown`，并明确写出"仅凭这一点不能
  说明它停了"，不会说"已停止"。

手工加的观察**没有启动时间限制**，可以挂到已经跑了几小时的实验上；只有从
`Start-Process`/`nohup` 自动识别出来的观察才受那次启动时间的约束。边界仍需知道：作业账本
覆盖的是 DSH 自己启动的工作——每次 shell 工具调用都是一个作业，所以很短的前台命令也会出现。
DSH 之外启动的进程、或启动器已经退出的脚本不在账本里，请给它加一个 `dsh_watch`（盯 checkpoint
+ 进程）。

## HTTP API（DSH Host 插件）

除 `/health` 外都要 `Authorization: Bearer <token>`。

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 免鉴权存活检查（`ok`、`version`、`port`） |
| GET | `/v1/status` | 桥版本、端口、默认模型、任务计数 |
| GET | `/v1/tasks?limit=50` | 任务列表（新的在前） |
| POST | `/v1/tasks?wait=1&timeout_seconds=…` | 创建并执行任务 |
| GET | `/v1/tasks/:id?wait=1&timeout_seconds=…` | 任务详情／等待进入终态（也接受 `session-…` id） |
| POST | `/v1/tasks/:id/continue` | 同一会话追加指令 |
| POST | `/v1/tasks/:id/cancel` | 取消任务 |
| GET | `/v1/sessions?cwd=…&running=1&text=1&tail=20&limit=30` | 全部 DSH 会话：实时状态、标题、轮数/工具数、可选事件尾巴 |
| GET | `/v1/sessions/:id?wait=1&timeout_seconds=…&text=1&tail=20` | 单个会话（任意来源）；`wait=1` 时阻塞到跑完 |
| POST | `/v1/sessions/:id/cancel` | 取消任意会话的当前轮 |
| GET | `/v1/jobs?session=…&live=1&limit=50` | 受管作业列表，在跑的在前 |
| GET | `/v1/jobs/:id` | 单个作业：状态、进度、输出尾巴 |
| POST | `/v1/jobs/:id/cancel` | 停掉作业 |
| GET | `/v1/watches` | 后台观察列表（带实时状态） |
| POST | `/v1/watches` | 新建观察（`name`、`files`、`progress_regex`、`process`、`stale_seconds`、`session_id`） |
| GET \| DELETE | `/v1/watches/:id` | 读取或删除单个观察 |

`POST /v1/tasks` 请求体：

```jsonc
{
  "prompt": "跑测试并总结失败原因",        // 或 "message"
  "cwd": "C:\\work\\project",            // 工作目录，默认取插件 defaultCwd
  "session_id": "session-…",            // 可选：恢复到已有会话
  "title": "夜间测试",                   // 可选标题
  "preset": "default",                  // 可选：DSH agent preset id
  "model": "deepseek-flash",            // 可选，默认用 DSH 默认模型
  "reasoning_effort": "high",           // 可选
  "auto_approve": false,                // 默认 false
  "wait": true,
  "timeout_seconds": 120
}
```

## 安全模型

- 桥**只监听 127.0.0.1**，token 为 32 字节随机数并做常量时间比较；token 与 URL 写在 `~/.dsh/codex-bridge.json`。
- `auto_approve` 默认 **false**：需要审批的工具会让任务停在 `waiting_for_approval`，你在 DSH 界面点允许，和普通 DSH 会话一样。只有你明确信任的自动化才开 `auto_approve: true`。
- DSH 插件被禁用/重载时会取消并释放它创建的 agent；重载会轮换 token，Codex 侧会自动重新发现。

## 兼容性

| 组件 | 要求 |
| --- | --- |
| Codex | 支持本地 marketplace + MCP 的桌面版（在 26.1120 / CLI 0.110.0 上验证）。该版本**没有 `codex plugin` 子命令**，所以用文件式安装。 |
| DSH | `>= 0.2.2-rc.2`（桌面版已验证） |
| Node.js | `>= 18`（MCP server 只用内置模块） |
| 系统 | Windows 10/11（PowerShell 5.1 或 7）；DSH Host 插件本身与系统无关。 |

## 常见问题

| 现象 | 处理 |
| --- | --- |
| `dsh_health` 提示找不到发现文件 | DSH Host 插件没装/没启用，或 DSH 没重启。检查 `~/.dsh/codex-bridge.json`。 |
| `401 unauthorized` | 发现文件过期（DSH 重载过）。服务端会自动重读；仍失败就重启 Codex。 |
| `config.toml` 报 `unclosed table, expected ]` | PowerShell 5.1 写入了 BOM 或改写了非 ASCII 路径。用 `config.toml.bak-*` 恢复；`install.ps1` 现在用无 BOM 的 UTF-8 读写。 |
| Codex 里看不到工具 | 完全重启 Codex 桌面端（含托盘）。运行中的会话不会热加载 MCP server。 |
| `The '<model>' model is not supported when using Codex with a ChatGPT account` | Codex CLI 的模型/账号问题，与本插件无关。换成账号可用的模型，或直接用桌面端。 |

## 开发

```powershell
npm test                      # 离线 MCP 协议测试（node --test，不需要 DSH 在跑）
node scripts/e2e-bridge.cjs   # 对运行中的 DSH 桥做端到端（会创建真实会话）
node scripts/e2e-async.cjs    # 异步 / continue / cancel 流程
node scripts/e2e-session-observe.cjs  # 实时与历史会话观察、按会话 id 取消
node scripts/e2e-watch.mjs    # 后台观察：脱离进程 + 进度文件
node scripts/e2e-jobs.mjs     # 受管作业：实时状态、细节、取消
node scripts/mcp-smoke.mjs <codex-plugin\server\index.mjs 的绝对路径>
```

目录结构：

```
codex-plugin/            Codex 侧：可移植 plugin.json、.codex-plugin/plugin.json、
                         mcp.json + .mcp.json、skills/dsh-tasks/SKILL.md、server/index.mjs
dsh-host-plugin/         DSH 侧：cordis.patch.yml、index.js（loopback HTTP + agent 运行时）
scripts/                 手工端到端脚本
tests/                   离线 MCP 协议测试
install.ps1              安装 Codex 插件并写配置
uninstall.ps1            卸载
```

## 版本发布

| 版本 | 日期 | 要点 |
| --- | --- | --- |
| [v1.3.1](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.3.1) | 2026-12-04 | 观察结论更诚实：手工观察无启动时间限制、checkpoint 进度（`lines`/`json_rows`/`regex`）、日志按编码解码、`alive`/`active_but_unconfirmed`/`unconfirmed` 三态——文件安静不再被读成"已停止" |
| [v1.3.0](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.3.0) | 2026-12-03 | DSH **受管作业**：`dsh_jobs` / `dsh_job` / `dsh_job_cancel`，带实时状态、进度和输出尾巴——会话空闲不再被当成"停了" |

| [v1.1.0](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.1.0) | 2026-12-03 | 看见**全部** DSH 会话：`dsh_sessions` / `dsh_session` / `dsh_session_events` / `dsh_cancel_session`，带实时状态、标题、轮数/工具数 |
| [v1.0.2](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.0.2) | 2026-12-02 | `config.toml` 注册幂等化（`lib/codex-config.ps1`），新增安装器回归测试 |
| [v1.0.1](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.0.1) | 2026-12-02 | 会话创建回退、安装脚本 UTF-8 无 BOM、完善中英文文档 |
| [v1.0.0](https://github.com/ironessi/codex-dsh_plugin/releases/tag/v1.0.0) | 2026-12-02 | 首个公开版本：DSH Host 桥 + Codex MCP 插件 + 安装脚本 |

详见[完整变更日志](CHANGELOG.md)。

## 路线图

- [x] 观察 DSH 桌面端直接开的会话（v1.1.0）
- [x] 跟踪 DSH 受管作业与文件/进程观察，覆盖后台工作（v1.3.0）
- [ ] 等 Codex 提供 `codex plugin` / 图形化 marketplace 后接入一键安装
- [ ] `dsh_task` 订阅式进度通知，Codex 不用轮询
- [ ] 按任务粒度的 token 权限与审计日志
- [ ] macOS / Linux 安装脚本

## 相关

- [Model Context Protocol](https://modelcontextprotocol.io) — Codex 访问本插件所用的 stdio 传输协议
- [Agent Plugins 1.0](https://agent-plugins.org) — 本插件遵循的可移植 `plugin.json` / `mcp.json` 规范
- DeepSeek Harness（DSH）— 桥所驱动的本地 agent 运行时

## 许可证

MIT，见 [LICENSE](LICENSE)。欢迎贡献，见 [CONTRIBUTING.md](CONTRIBUTING.md)。
