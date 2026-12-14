---
name: agent-trio
description: >
  在本机 Windows 上通过命令行委派任务给 Codex、ZCode 或 Antigravity CLI，取回最终回复，
  恢复会话，查询模型和会话，或检查三个后端。用户要求跨代理调用或排查这些调用时使用。
---

# Agent Trio

从本 Skill 目录运行 [scripts/trio.mjs](scripts/trio.mjs)。Windows 上使用 Node.js 24 或更新版本。运行前确认任务适合交给所选代理和模型提供商，并传入任务所在的 `--cwd`。

```powershell
# 在各自宿主中使用其安装目录
$trio = "$env:USERPROFILE\.codex\skills\agent-trio\scripts\trio.mjs"
# ZCode 中使用 $env:USERPROFILE\.zcode\skills\agent-trio\scripts\trio.mjs
# Antigravity 中使用 $env:USERPROFILE\.gemini\config\skills\agent-trio\scripts\trio.mjs

node $trio doctor --json
node $trio list-models --target zcode --json
node $trio list-models --target gemini --json
node $trio list-sessions --target codex --limit 5 --json

# Codex → ZCode
node $trio exec --from codex --target zcode --cwd (Get-Location).Path --permission-mode plan --disallowed-tools 'Bash,Edit,Write' --prompt '只读回答，无需调用工具。' --json
# ZCode → Codex
node $trio exec --from zcode --target codex --cwd (Get-Location).Path --permission-mode read-only --prompt '只读回答，无需调用工具。' --json
# Antigravity → Codex 或 ZCode
node $trio exec --from gemini --target codex --cwd (Get-Location).Path --permission-mode read-only --prompt-file 'C:\path\task.txt' --json
# Codex → Antigravity CLI（需要官方 agy 已安装并完成首次登录）
node $trio exec --from codex --target gemini --model gemini-pro-orchestrator-neon --cwd (Get-Location).Path --permission-mode plan --prompt '只读回答，无需调用工具。' --json
```

- `exec` 或 `resume` 只接收一种 prompt 输入。多行或带引号的文本可用 UTF-8 `--prompt-file`，或通过管道传给 `--prompt-stdin` 并结束输入。提示词文件、输出文件与日志必须分开，指向同一文件的硬链接也会被拒绝。
- `resume --session-id ID` 从 `list-sessions` 获取 ID。Codex 使用 UUID，ZCode 使用 `sess_…`，Antigravity CLI 使用会话 UUID。恢复前确认会话空闲。Codex 和 ZCode 优先沿用原工作目录。Codex 读取不到原目录时须提供 `--cwd`。调度器保持原生锁保护，不提供强制接管。
- 省略 `--json` 时，成功的模型调用只输出最终文本。JSON 返回 `ok`、`exitCode`、`response`、`sessionId`、`durationMs` 和后端有提供的模型与用量字段。排障时可指定 `--log-file`，以 JSONL 追加调度时间、退出码和会话元数据。日志只记录调度元数据。启用日志时，返回的 JSON 及对应的 dispatch、complete 事件共享同一个 dispatchId，每次调用独立生成。`--output-last-message` 在成功时将文本写入新的 UTF-8 文件。
- 已开启本机实时看板时，真实派单使用默认监控路径，不覆盖 `AGENT_TRIO_DASHBOARD_DIR`，保留继承的调用链。仅离线模拟测试使用隔离目录。
- 根调用用 `--from` 标识当前宿主。子调用继承 `AGENT_TRIO_DEPTH`、`AGENT_TRIO_MAX_DEPTH`、`AGENT_TRIO_CHAIN`，每次执行或恢复追加目标并增加一跳。默认最多两跳。达到上限、目标已在链上或继承链无效时退出 `4`。沿用已继承的调用链。查询和 `doctor` 不消耗调用深度。
- 退出码 `0` 成功，`1` 后端或 I/O 失败，`2` 会话占用，`3` 后端不可用或 `doctor` 发现至少一项未就绪，`4` 调用链阻断，`5` 参数错误，`6` 本地派单已取消。`doctor` 不提交模型请求，连接和额度以实际执行结果为准。

## 后端选择

| 后端 | 模型、权限与查询 |
| --- | --- |
| Codex | 推荐且默认使用 GPT-6.3 Astra（`gpt-6.3-astra`），默认思考强度为 `high`。快速探测可降低到 `low`。支持 `--service-tier fast\|default`。采用 `invoke-codex` 的 `openai-https` 配置，新任务优先指定 `--permission-mode read-only`，必要时使用 `workspace-write`。未指定时为兼容旧调用仍使用 `full-access`，续接仅支持此模式，会绕过审批和沙箱。客户端不支持沙箱时不会自动升级权限。模型列表取自当前 CLI 自带目录。 |
| ZCode | 随包提供 ZCode 适配器。新会话优先采用本机 `~/.agent-trio/zcode-routing.json` 的供应商和模型，未配置时使用本机排序中首个启用的模型，可用 `--provider` 和 `--model` 指定。可通过 `AGENT_TRIO_ZCODE_PROVIDER` 设置新会话默认供应商。恢复默认沿用会话设置。新会话默认 `yolo`，只读可用 `plan` 并限制工具。 |
| Gemini | `--target gemini` 使用官方 `agy` 的 headless stream JSON，新任务默认 Orchestrator Neon。支持 `--model`、`--permission-mode plan\|auto\|accept-edits`，`--reasoning` 仅用于支持独立思考强度的模型。模型和会话查询的原生表格在 JSON 的 `nativeText` 字段。首次登录由 `agy` 自己管理。 |

Codex 默认走 HTTPS。系统 TUN 下若 Windows 代理回退超时，试用 `--no-system-proxy-fallback`。指定 `--provider openai` 会采用 Codex 原生传输。Codex 和 ZCode 采用本机原生登录与配置，用 `list-models --target zcode --json` 查看本机可用的供应商和模型元数据。

Antigravity 桌面 `agy-node.cmd` 提供 Electron Node 运行时。桌面 `ConversationService` 文档提供创建会话和查询运行状态，未提供最终回复正文读取方法。只有桌面应用时，`doctor` 会标记 `agy-missing`，外部入站调用退出 `3`。Antigravity 本身可以通过本 Skill 委派给 Codex 和 ZCode。独立的 Gemini CLI 或 Antigravity Python SDK 需要各自单独配置。本入口的 Gemini 通道使用 `agy`。 [官方安装](https://antigravity.google/docs/getting-started/) · [Headless 模式](https://antigravity.google/docs/cli/headless/)

### Antigravity 派单规则

- 新任务默认使用 `--model gemini-pro-orchestrator-neon`，省略 `--reasoning`。本机已验证该组合。不要拼接 `orchestrator-neon-high`，也不要给 Orchestrator Neon 传 `--reasoning high`。
- 仅在用户明确指定 Carbon 时才使用它。注意 `gemini-pro-orchestrator` 对应 Carbon。遇到模型不可用、限额或超时，报告原因，不自动切换到 Carbon 或其他模型。续接前核对原会话模型，无法确认是否为 Carbon 时不要盲目续接。
- 如需独立的 Neon High，先用 `list-models --target gemini --json` 核对本机列表。`gemini-4-neon-high` 与 Orchestrator Neon 是不同的模型选项。选择前者时直接传完整模型 ID，不追加思考等级。列表可见只代表可选，实际可用性以派单结果为准。
- 派单后核对 `ok`、`requestedModel` 和 `modelId`。未收到模型实报时，只说明请求的型号。真实任务仍走默认看板路径。

### ZCode 派单规则

当本机已启用对应模型时，日常任务使用默认模型（DeepSeek Flash 默认 high，偏难任务可显式指定 `--reasoning max`），前端与视觉任务使用 `--model MiniMax-M4 --reasoning max`，复杂执行使用 `--model kimi-k3.1-pro --reasoning max`。用户明确指定的模型与推理等级优先。续接默认保留原会话配置。

## 长任务时限

在 exec 和 resume 上可传 `--timeout`（总时长，默认关闭）和 `--idle-timeout`（无客户端协议活动的时长，默认关闭）。均接受 0 至 86400 的整数秒，0 表示关闭这一项。每次派单独立计时。默认等待客户端完成或手动取消，可能持续消耗额度。除非用户指定限时或任务本身有截止时间，派单时省略两个时限参数，不要为测试或长思考自动加时限。需要沿用旧版 10 分钟限制时显式传 `--timeout 600`。若希望无活动半小时后停止，加 `--idle-timeout 1800`。长思考和耗时工具可能静默，不要默认启用无活动超时。无活动中断的 failureKind 为 `idle-timeout`，总时长中断为 `timeout`。重试前检查已完成的操作，避免重复执行。

## 可选的本地看板

安装时保留 scripts 下的全部 mjs 文件。看板默认关闭。用户可以通过配套桌面看板启用当前用户的本地关联，或者为宿主同时设置 `AGENT_TRIO_MONITOR=1` 和 `AGENT_TRIO_DASHBOARD_DIR`。前者默认写到 `%USERPROFILE%\.agent-trio\history`，后者优先使用指定目录。`AGENT_TRIO_MONITOR=0` 可关闭当前进程的直接调用监控。

根调用带 `--from`，嵌套调用继承来源和 `AGENT_TRIO_PARENT_ID`。可用 `--title` 提供不含敏感内容的短标题。直接执行 exec 或 resume 时只记录元数据和固定活动类别，不记录提示词、回复、工具参数或中间文本。通过配套 tools/dispatch.mjs 派单时，看板通常还会记录脱敏后的回复正文，可选择 `--metadata-only`。看板记录和 `--log-file` 相互独立。查询命令不产生直接调用的看板日志。

Windows 用户在配套 Dashboard 中启用自动唤起后，使用固定目录的顶层 `exec` 与 `resume` 会尝试打开或复用本机只读看板。启动与模型执行相互独立。嵌套调用与看板自身派单不会另开窗口。单次设置 `AGENT_TRIO_WINDOW=0` 可只关闭弹窗，保留原来的监控行为。
