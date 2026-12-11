# Agent Trio

在 Windows 上使用同一个 Skill，让 Codex、ZCode 和 Antigravity 互相派单并收回最终回复。安装到任一宿主后，可以用同一个命令查询后端、开始任务或恢复会话。

## 安装

需要 Windows、Node.js 24，以及你计划调用的客户端。先在客户端完成原生登录。ZCode 还需要在桌面客户端配置可用的模型，Antigravity 需要安装官方 `agy` CLI。[Antigravity CLI 安装文档](https://antigravity.google/docs/getting-started/)

从 [v1.0.0 发布包](https://github.com/2923542100-netizen/agent-trio/archive/refs/tags/v1.0.0.zip) 下载并解压。在解压目录打开 PowerShell，将 `SKILL.md` 和 `scripts` 一起复制到所需宿主的 `agent-trio` 技能目录。

| 宿主 | 安装目录 |
| --- | --- |
| Codex | `%USERPROFILE%\.codex\skills\agent-trio` |
| ZCode | `%USERPROFILE%\.zcode\skills\agent-trio` |
| Antigravity | `%USERPROFILE%\.gemini\config\skills\agent-trio` |

首次安装三份时，可以在解压目录运行一次。更新旧安装时请备份本地修改。

```powershell
$skillRoots = @(
  "$env:USERPROFILE\.codex\skills\agent-trio"
  "$env:USERPROFILE\.zcode\skills\agent-trio"
  "$env:USERPROFILE\.gemini\config\skills\agent-trio"
)
foreach ($root in $skillRoots) {
  New-Item -ItemType Directory -Force -Path (Join-Path $root 'scripts') | Out-Null
  Copy-Item -LiteralPath '.\SKILL.md' -Destination $root
  Copy-Item -LiteralPath '.\scripts\trio.mjs', '.\scripts\backends.mjs', '.\scripts\run-zcode.mjs' -Destination (Join-Path $root 'scripts')
}
```

## 第一次派单

在项目工作区运行。

```powershell
$trio = "$env:USERPROFILE\.codex\skills\agent-trio\scripts\trio.mjs"
node $trio doctor --json
node $trio list-models --target zcode --json
node $trio exec --from codex --target zcode --cwd (Get-Location).Path --permission-mode plan --disallowed-tools 'Bash,Edit,Write' --prompt '只读检查当前项目说明，简要概括用途。' --json
```

派发方用 `--from`，接收方用 `--target`，两者可从 `codex`、`zcode` 和 `gemini` 中选择。`gemini` 对应官方 Antigravity CLI。嵌套派单会继承调用链，默认最多两跳，遇到环路时退出。恢复会话前，调度器检查会话是否被占用。

ZCode 在新会话中使用本机配置里首个启用的模型。用 `--provider` 和 `--model` 精确指定，或设置 `AGENT_TRIO_ZCODE_PROVIDER` 作为新会话的默认供应商。Codex 默认使用 `gpt-6.2-sol/high` 和 HTTPS。交互权限、恢复方式、退出码等参数见 [SKILL.md](SKILL.md)。

桌面路径和登录由各自客户端管理。ZCode 安装在非默认位置时，可以设置 `ZCODE_INSTALL_DIR`。

## 授权

本仓库代码采用 [MIT](LICENSE)。
