# Agent Trio

一个让 Codex、ZCode 和 Antigravity 在 Windows 上互相派单、接力执行并返回结果的 Skill。三个客户端都可以发起任务，也可以接单。

[安装独立 Skill](#安装) · [配套桌面看板 Agent Trio Dashboard](https://github.com/hezeruyu/agent-trio-dashboard)

## 59 秒演示 · 从派单到回报

在 Codex 里说一句「请 ZCode 改一下登录页，再转给 Gemini 看看配色」。Skill 负责派单和回报，可选的桌面看板把交接过程展示出来。

https://github.com/user-attachments/assets/a83683da-f238-405b-9403-cb825070abb9

视频使用模拟任务录制，带中文配音和字幕。角色素材来自 CrossPet，详见[作者署名与许可](https://github.com/hezeruyu/agent-trio-dashboard/blob/main/assets/crosspet/LICENSE.md)。

## 安装

需要 Windows、Node.js 24，以及你计划调用的客户端。先在客户端完成原生登录。ZCode 还需要在桌面客户端配置可用的模型，Antigravity 需要安装官方 `agy` CLI。[Antigravity CLI 安装文档](https://antigravity.google/docs/getting-started/)

**新电脑推荐**　解压后双击 `Setup-Windows.cmd`，选 **4**，核对已有安装后输入 `YES`。安装器同步三个宿主、核对 SHA-256，再逐项检测客户端。只安装一个宿主可以选 1、2 或 3。无需管理员权限。安装后重启对应宿主并新建会话。

脚本化安装可运行 `node tools/setup.mjs quick`。遇到手动安装或本地修改会停下并保留原状。安装器菜单选 6 或运行 `node tools/setup.mjs check` 可单独复查客户端，不发起模型请求。检测只显示本地检查结论，未通过的客户端不会阻止其他端安装。单独检查时，需补充配置返回退出码 3。客户端检查不验证网络、额度或模型权限。

先在 Codex 完成原生登录，在 ZCode 至少启用一个模型，并按 [Google 的 Windows CLI 指南](https://antigravity.google/docs/getting-started/) 安装并首次运行 `agy`。安装了 Antigravity 桌面版也请确认 `agy --version` 可用。电脑之间不迁移登录状态、供应商配置和历史记录。自定义技能目录请手动管理。

| 宿主 | 安装目录 |
| --- | --- |
| Codex | `%USERPROFILE%\.codex\skills\agent-trio` |
| ZCode | `%USERPROFILE%\.zcode\skills\agent-trio` |
| Antigravity | `%USERPROFILE%\.gemini\config\skills\agent-trio` |

### 同步三端

安装菜单选 4 同步，选 5 核验。也可在此仓库执行 `node tools/setup.mjs sync` 与 `node tools/setup.mjs verify`。首次迁移手动安装时，检查原目录后给 sync 增加 `--archive-local`。校验以当前仓库为基准，核对各端的 SHA-256、安装标记及额外文件。发现偏差或正在安装时，verify 返回非零退出码。

同步会先取得所有安装锁，再依次切换。相同版本跳过。遇到普通替换失败时，会尝试反向恢复本次已切换的目录。断电或强制退出后，用 status 和下方 recover 逐端检查，再重新 sync。升级时请避开正在派单的时段。

### 个人路由

在用户主目录创建 `.agent-trio/zcode-routing.json`，例如 `{"provider":"my-provider","alias":"本机","model":"my-model"}`。alias 可选，只填模型与供应商标识。该文件独立于三端安装和归档。未设置时沿用本机 ZCode 启用顺序。显式传入其他供应商或完整的 provider/model 时，不套用这个默认模型。环境变量 AGENT_TRIO_ZCODE_PROVIDER 覆盖本机文件，续接且未选模型时沿用会话。

### 升级、卸载和回滚

安装器只复制 `SKILL.md`、运行脚本和版本标记。升级前先在同一磁盘暂存并校验，旧目录完整移到 `skills` 同级的 `agent-trio-versions\<ID>\previous`，避免旧版仍被宿主扫描。归档卸载同样保留目录。恢复会先比对归档时记录的核心文件哈希，再把选定备份移回。当前版本也会归档。校验不包含用户附加文件。若替换和自动回退均因占用而失败，关闭相关程序，重新打开安装器，按恢复提示处理。备份可能包含本地文件，请保管好。关闭占用文件的程序再操作。

如需指定版本，在 Skill 根目录使用 PowerShell。以下命令按需选择，每行独立执行。

```powershell
node .\tools\setup.mjs status
node .\tools\setup.mjs recover --host codex
node .\tools\setup.mjs install --host codex
node .\tools\setup.mjs uninstall --host codex
node .\tools\setup.mjs restore --host codex
node .\tools\setup.mjs restore --host codex --backup '从 status 的 backups 中选一个 ID'
```

手动安装或存在本地修改时，命令行会停止。确认需要将整个旧目录归档后才追加 `--archive-local`，不会合并文件。无法识别的目录、链接或被占用的文件会阻止操作。发生中断时先检查 `status`。若出现 `recoverable: true`，可以重新打开菜单选择恢复，也可以运行 `recover`。此命令只在上一次安装进程确认已退出后处理旧锁。若目标缺失，先校验再移回旧版。目标仍在时保留原状。如果进程仍在运行、锁信息不完整或校验不通过，工具会停止。安装器不写入客户端登录配置。

运行 `node --test "tests/*.test.mjs"` 可在临时目录验证安装、回滚和离线模拟调用。手动触发的 Windows Actions 仅执行测试。

## Windows 客户端位置

默认优先查找 Codex 桌面版的 bin 目录及 PATH 中的 codex.exe。对于全局 npm 安装，也会检查 PATH 上 codex.cmd 同目录的 @openai 包中是否有对应架构的原生程序。支持 x64 和 ARM64 的常用目录布局。不会执行批处理包装脚本。Antigravity 使用官方 agy.exe。

有多个版本或非标准目录时，可以在启动前给当前 PowerShell 设置 `AGENT_TRIO_CODEX_EXE` 或 `AGENT_TRIO_AGY_EXE`，值为可信任的原生程序绝对路径。指定路径无效时不切换到其他版本。ZCode 可用 `ZCODE_INSTALL_DIR` 指定安装目录。重新打开宿主后确认它继承了设置。用 `doctor --json` 检查本机检测结果，输出可能包含本地路径。

## 第一次派单

在项目工作区运行。

```powershell
$trio = "$env:USERPROFILE\.codex\skills\agent-trio\scripts\trio.mjs"
node $trio doctor --json
node $trio list-models --target zcode --json
node $trio exec --from codex --target zcode --cwd (Get-Location).Path --permission-mode plan --disallowed-tools 'Bash,Edit,Write' --prompt '只读检查当前项目说明，简要概括用途。' --json
```

派发方用 `--from`，接收方用 `--target`，两者可从 `codex`、`zcode` 和 `gemini` 中选择。`gemini` 对应官方 Antigravity CLI。嵌套派单会继承调用链，默认最多两跳，遇到环路时退出。恢复会话前，调度器检查会话是否被占用。

ZCode 在新会话中使用本机配置里首个启用的模型。用 `--provider` 和 `--model` 精确指定，或设置 `AGENT_TRIO_ZCODE_PROVIDER` 作为新会话的默认供应商。Codex 推荐且默认使用 `gpt-6.3-astra/high` 和 HTTPS。模型列表中该项标为 `recommended: true`，显式指定的 `--model` 优先。新任务建议显式指定 `--permission-mode read-only`，需要修改工作区时可指定 `workspace-write`。CLI 兼容旧版，省略时仍为 `full-access`，会绕过审批与沙箱。Codex 续接目前仅支持全权限。交互权限、恢复方式、退出码等参数见 [SKILL.md](SKILL.md)。

Antigravity 新任务省略 `--model` 时，Skill 明确传入 `gemini-pro-orchestrator-neon`，不追加 `--reasoning`。该模型不支持独立设置思考强度。可用 `node $trio list-models --target gemini --json` 核对本机选项。显式指定的其他模型优先，失败不会自动切换。续接时若未指定模型，沿用原会话设置，续接前请核对原模型。

桌面路径和登录由各自客户端管理。ZCode 安装在非默认位置时，可以设置 `ZCODE_INSTALL_DIR`。

## 长任务

`exec` 和 `resume` 都可指定两种时限。每次调用单独计时，子任务有自己的设置。

| 参数组合 | 行为 |
| --- | --- |
| 省略两个参数 | 默认不限时，两项超时均关闭，直到客户端完成或手动取消，可能持续消耗额度 |
| `--timeout 600` | 显式保留旧版 10 分钟总上限 |
| `--timeout 14400` | 最多 4 小时 |
| `--timeout 0 --idle-timeout 1800` | 总时长不限，连续 30 分钟没有客户端协议活动就停止 |
| `--timeout 0` | 等到任务结束或手动取消，可能持续消耗额度 |

看板中的长时间无更新提醒不会取消任务。相同阶段的持续协议活动会刷新看板时间，心跳不写入正文。

两个参数都接受 0 至 86400 的整数秒。0 关闭对应限制。无活动超时默认关闭，启用后与总时长上限独立运行，先到的限制生效。客户端启动、完成和退出清理可能产生少量时间差。外部宿主、提供商和网络仍可能自行中断。

无活动按客户端协议事件计算。Codex 与 Antigravity 使用结构化输出，ZCode 使用当前调用的 RPC 应答及当前会话的状态通知。仅在启用无活动超时时，ZCode 还会只读检查本轮模型和工具的开始、首次输出及完成时间，只有时间戳推进才重置计时。不会把其他会话、一直运行但无新事件的工具或数据库异常视为活动。长思考或耗时工具可能没有事件，持续发送事件也不保证任务有实质进展。适合长时间静默的任务建议关闭无活动超时。手动取消或超时不会撤销已执行的操作，重试前先检查原工作区。

## 授权

本仓库代码采用 [MIT](LICENSE)。

## 可选监控

运行时需要 scripts 下的全部 mjs 文件。宿主登录由各客户端管理。安装纯 Skill 即可使用，配套看板的可选设置见 SKILL.md。

当前版本支持看板发起的本地取消请求。取消结果以退出码 6 和 cancelled 字段标记。它不会撤销已有修改，也无法保证远端立即停止计费。
