# Agyvora

**Beyond Agent Boundaries.**

[English](../../README.md) · [简体中文](README.zh-CN.md) · [日本語](README.ja.md) · [Español](README.es.md) · [Français](README.fr.md) · [Deutsch](README.de.md)

Agyvora 将 Antigravity 智能体接入 OpenCode，让你在同一个对话里选择模型、处理文件、查看工具操作和委派任务。

[OpenCode V2](https://opencode.ai/docs/) · [Antigravity CLI](https://antigravity.google/docs/getting-started/) · [ACP](https://antigravity.google/docs/ide/extensions/acp/) · [Google](https://antigravity.google/terms/) · [安全与隐私](../SECURITY.md) · [MIT License](../../LICENSE)

**使用前请阅读：** Agyvora 是独立的非官方项目，未经 Google 认证。MIT 仅适用于插件。Google 服务、企业协议和所选模型各有条款。仅通过受支持的接口使用未经修改的官方运行时。禁止向第三方软件直接提供订阅凭据、绕过或修改运行时、充当原始模型代理或外部推理后端，以及共享、汇集或转售个人权益。交互可能被记录和人工审查。请勿提交机密；权限、操作和费用由你负责。

## 工作原理

```mermaid
flowchart TD
  Start(["在 OpenCode 发送任务"]) --> Plugin["Agyvora 本地插件"]
  Plugin -->|ACP| CLI["官方 AGY 命令行"]
  CLI -->|请求模型| Cloud["Google 云端服务与所选模型"]
  CLI -->|通过 MCP 请求工具| Gate{"OpenCode 是否允许？"}
  Gate -->|允许| Run["执行本地工具"]
  Gate -->|拒绝| Stop["返回拒绝信息"]
  Cloud --> Reply["AGY 处理结果"]
  Run --> Reply
  Stop --> Reply
  Reply --> End(["OpenCode 展示回复和文件变更"])
```

服务端插件核验宿主和官方 CLI，获取模型列表，通过标准输入输出传递 ACP 消息。AGY 负责认证和智能体决策。插件按项目和连接关联会话，将回复、差异和权限请求送回原生界面，也会转发取消请求。每个会话的 MCP 桥接工具受 OpenCode 授权控制；AGY 原生操作仍遵循自身权限。Build 可自动改动项目文件，Plan 不提供沙箱隔离。切换模型或重放历史时，附件、工具结果和对话内容可能随请求传输。

## 环境与兼容性

需要 Node.js 22.13.0 或更高版本、OpenCode V2 和官方 AGY。发行包无需 npm 安装、Python、全局 TypeScript 或独立 Bun。

| 组件 | 最低版本 | 建议回退版本 |
| --- | --- | --- |
| OpenCode | 2.6.7 | 2.7.0 |
| AGY | 1.6.5 | 1.6.7 |

OpenCode 必须提供 `session.context` 和 `session.form`（`create`、`get`、`cancel`）。若缺少任一接口，请使用表中的建议回退版本。

同一主版本内支持接口兼容的稳定版本。图像、分叉和上下文信息取决于宿主能力；不兼容版本或 ACP v1 握手失败会停止加载。插件不会自动升级依赖。

目标平台：macOS arm64、Linux x64、Windows x64。macOS 可核验已知摘要、Google 签名及公证，或手动固定哈希。Linux 和 Windows 必须固定哈希，编辑文件请用 OpenCode 原生工具。仅 macOS 支持 ACP 直接写入。Windows 使用本地命名管道，避免网络共享和设备路径。WSL 使用独立的 Linux 环境。

Plan 模式下，OpenCode 工具桥只允许读取、搜索、只读代码查询和经授权的 Git 查看操作，禁止执行命令、编辑、委派和调用未知工具。AGY 自身和其他服务另有权限控制。宿主事件中断时，执行 `/reload` 恢复对话和菜单操作。

## 安装

### 推荐：一条命令安装（OpenCode 2.7.0）

先确认 npm 发布者和 [GitHub 发布页](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0) 上的双渠道校验结果。使用 npm 官方源。

```sh
opencode plugin add opencode-agyvora@1.0.0
```

OpenCode 会自动安装并写入全局配置，无需手动下载、解压或编辑 JSON。如需独立核验，安装前将 `npm view opencode-agyvora@1.0.0 dist.integrity --registry=https://registry.npmjs.org/` 的结果与发布页的 SHA-512 对比，缺失或不一致时停止。

1. 首次使用先核验官方 AGY，再运行 `agy` 登录（见下方第 2–3 步）。在可信空项目中执行 `/reload` 和 `/agy-doctor`。
2. 执行 `/connect`，选择 **AGY Agent**，再用 `/models` 选模型。默认 `confirmProject` 为 `false`，发送项目上下文前不会额外询问。如需中文界面和项目确认，请在连接前用第 4 步的示例替换已有全局条目，保留其他插件。

**发送前请确认：** Google 可能保存并人工审查交互；切换服务商时，历史、附件和工具结果可能一并发送。请勿提交密钥或机密资料。Build 可自动修改文件，Plan 不提供沙箱。检查双方权限，委派任务可能另耗额度。

### 其他方式：配置安装或手动校验归档

已用命令安装可跳过第 1 步，不要重复注册。

**npm 安装包直链** · [点击下载](https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz)

```text
https://registry.npmjs.org/opencode-agyvora/-/opencode-agyvora-1.0.0.tgz
```

**npm 下载命令**：在空目录运行，或从 GitHub Release 下载同一归档。

```sh
npm pack opencode-agyvora@1.0.0 --ignore-scripts --registry=https://registry.npmjs.org/
```

1. **GitHub 手动安装**：直接下载 [发行包](https://github.com/aether-dev365/opencode-agyvora/releases/tag/v1.0.0)，无需 npm。**npm 安装**：先确认 [发布者](https://www.npmjs.com/package/opencode-agyvora)，等发布页确认双渠道校验通过后再安装。无论从哪里下载归档，都要将 SHA-256 与 [校验文件](https://github.com/aether-dev365/opencode-agyvora/releases/download/v1.0.0/opencode-agyvora-1.0.0.tgz.sha256) 比对，不一致时停止。

macOS: `shasum -a 256` · Linux: `sha256sum` · PowerShell: `Get-FileHash -Algorithm SHA256`

**npm 安装**：按第 4 步固定版本，OpenCode 会从配置的仓库重新获取，请使用已核验的 npm 官方源，无需全局安装。**手动安装**：如需直接使用已校验的文件，在私有目录执行 `tar -xzf opencode-agyvora-1.0.0.tgz`。

2. 运行 `agy` 登录。在运行 OpenCode 服务的机器上执行以下检查，确认终端和服务看到同一套程序。

`node -v` · `opencode --version` · `agy --version` · `agy acp --help`

3. 用 `command -v agy` 或 PowerShell 的 `Get-Command agy.exe` 确认路径。先将 [AGY 官方发行包](https://github.com/google-antigravity/antigravity-cli/releases) 与上游 SHA-256 比对，再解压并离线计算**可执行文件**的哈希。启动服务前设置变量。

```sh
export AGYVORA_PATH="/absolute/path/to/verified/agy"
export AGYVORA_SHA256="$(shasum -a 256 "$AGYVORA_PATH" | cut -d ' ' -f1)"
```

```powershell
$env:AGYVORA_PATH = 'C:\Tools\verified\agy.exe'
$env:AGYVORA_SHA256 = (Get-FileHash $env:AGYVORA_PATH -Algorithm SHA256).Hash
```

Linux 可用 `sha256sum` 替代 `shasum -a 256`。`AGYVORA_PATH` 是绝对路径，未设置时检查用户的 `.local/bin` 和 PATH 中的绝对目录。`AGYVORA_NODE` 指定辅助程序使用的可信 Node 路径。`AGYVORA_SHA256` 为 64 位十六进制摘要，不匹配即停止。升级后重新验证，不要在项目配置里存放信任设置。

4. 将示例合并到 `opencode.jsonc`，保留其他插件。仅手动安装时，将包名和版本替换为解压后的 `package` 目录绝对路径，例如 `C:/Tools/Agyvora/package`。不要重复注册。

```json
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "opencode-agyvora@1.0.0",
      "options": { "locale": "zh-CN", "confirmProject": true }
    }
  ]
}
```

5. 在可信空项目执行 `/reload`，输入 `/agy`。通过 `/connect` 选择 **AGY Agent**，用 `/models` 选择具体模型、`/variants` 调整推理强度。`/sessions` 恢复对话。真实提示可能消耗额度；Esc 取消无法撤销已执行的操作。

## 终端命令

| 命令 | 用途 |
| --- | --- |
| `/agy` | 打开帮助，也可用 `/agy-help`，保留原生 `/help` |
| `/agy-status` | 查看是否选中 AGY，不探测登录 |
| `/agy-doctor` | 检查宿主版本，显示手动检查步骤 |
| `/agy-usage` | 显式执行 `agy usage --json` 查询剩余额度，可能读取缓存，不消耗模型轮次 |
| `/agy-about` | 查看许可证与服务声明 |

## 配置和行为

| 配置 | 默认值 | 作用 |
| --- | --- | --- |
| `locale` | `en` | `zh-CN` 使用简体中文，其他值使用英文 |
| `confirmProject` | `false` | 共享项目上下文前询问，建议启用 |
| `append` | `""` | 追加 AGY 指令 |
| `agents` | `{}` | 将 OpenCode 角色映射到已核验的 AGY 角色 |
| `defaultCustomizations` | `false` | 启用 CLI 默认自定义项 |
| `compactHost` | `false` | 为顶层 Build 和 Plan 使用精简角色 |
| `compactHostScope` | `project` | 模板位置 `project` 或 `user` |
| `childIdleMs` | `15000` | 子会话空闲超时，范围 1000–300000 毫秒 |

其他计时选项（毫秒）：`sessionIdleMs`, `warmIdleMs`, `modelCacheMs`, `usageCacheMs`, `queryTimeoutMs`, `requestTimeoutMs`, `taskIdleMs`, `taskTimeoutMs`, `formTimeoutMs`, `cancelTimeoutMs`。例如 `"modelCacheMs": 300000, "queryTimeoutMs": 20000`。无效值会阻止启动，项目设置不能放宽安全限制。

启用 `compactHost` 前检查 `node host-profile.mjs` 的输出，按 UTF-8、LF 原样保存到项目的 `.agents/agents/opencode-host-v1.md` 或用户主目录的 `.gemini/config/agents/opencode-host-v1.md`。显式角色映射优先。缺少模板或工具桥时关闭该选项。可选的 `opencode-hook.mjs` 通过 PreToolUse 引导工具请求，不会自动安装。

`/fork` 在支持且安全时使用原生分叉，否则用有限的可见历史新建会话。Orchestrator 为实验功能，仅在 CLI 提供所需模型与强度时可用，无法核实远端实际执行模型。

如果关联的 AGY 对话已转给其他聊天，自动恢复时会使用当前聊天的可见历史新建对话；若对话仍在使用，则停止恢复。`requestTimeoutMs` 也限制每次等待项目存储的时间。未完成的写入仍按原顺序排在该工作区的队列中。

## 升级和常见问题

有统计数据时，底栏会显示缓存命中率。如果读数消失，请尝试加宽终端。
将会话移到其他工作区后，底栏会清除之前的上下文用量和缓存命中率。

如果没有 `plugin add` 命令，使用上方的配置示例。找不到关联的对话时，用 `/new` 新建会话。
`queryTimeoutMs` 包括等待 CLI 校验的时间。模型发现超时时，先在服务所在环境运行 `agy models`，确认正常后重试。

命令缺失时检查插件根目录、版本并执行 `/reload`。连接或额度异常时核对服务进程环境、登录、签名或哈希、`agy models` 及 JSON 用量支持。请同时检查双方权限和本地钩子。这些原生命令与开发仓库的 Markdown 命令分开。

升级或回滚时修改配置中的 npm 版本号；手动安装则切换到已验证的版本目录。执行 `/reload` 后重新检查。卸载时移除插件配置并重载，只删除手动安装的专用目录、角色和钩子；CLI 登录与历史保留。

## 开发

`npm run docs:sync` 检查本次改动是否同步更新了关联文档，并列出漏改项。

维护者运行 `npm run upstream`，对比仓库中的 OpenCode 和 AGY 目标版本与 GitHub 最新稳定版。检测脚本不随插件分发，不采集用户数据，也不自动更新。

源代码仓库包含 docs/CONTRIBUTING.md、docs/configuration.md 和 docs/architecture.md。依次安装开发依赖、检查、测试和验证发行包。其他命令用于格式化、类型、覆盖率、依赖审计和审核证据核验。

`npm ci --ignore-scripts` → `npm run check` → `npm test` → `npm run pack:check`

`npm run format` · `npm run format:check` · `npm run lint` · `npm run typecheck` · `npm run docs:check` · `npm run coverage` · `npm run audit:dev`

`npm run ready` · `npm run review` · `npm run verify`
