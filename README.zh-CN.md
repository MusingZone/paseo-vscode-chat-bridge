# VS Code Chat Bridge — 在手机上继续你的 VS Code Copilot 对话

[![CI](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/paseo-vscode-chat-bridge?include_prereleases)](https://github.com/MusingZone/paseo-vscode-chat-bridge/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.17.4-4c8dff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **简体中文**

**在手机上查看、回答和发起 VS Code Copilot 对话。** VS Code Chat Bridge 是一个 [Paseo](https://paseo.sh) 插件（插件 ID `vscode-chat-bridge`，在中文版 Paseo 中显示为 **VS Code 对话**，英文版 Paseo 中显示为 **VS Code Chats**）：在 Paseo App 里列出电脑上 VS Code 正在进行的 Copilot 对话，一键回答 Agent 的提问、批准工具调用，也能新建对话。这些对话就在你电脑上的 VS Code 里运行，回到电脑前可以直接接着聊。附带的零依赖 `vsc` 命令行在任何终端里提供同样的功能。

- **就是 VS Code 自己的对话**：所有对话照常加载工作区 Hooks、Skills、自定义指令与 MCP 工具，不是独立沙盒。
- **专为手机单手操作打磨**：「需输入」与「运行中」对话自动置顶；未发送的草稿不会丢，两台设备同时改也会两份都保留；中文拼音输入法不吞字、不抖动。
- **零额外端口**：电脑本机通过命名管道或 UNIX 套接字连接 VS Code，外部复用 Paseo 的端到端加密连接；可选手机推送仅发送脱敏的对话短 ID（或用户自设非敏感别名）与简短状态词，绝不发送原始对话标题、目录路径或正文内容。

| 待处理优先的对话列表 | 手机端回答问题与工具确认 |
| :---: | :---: |
| <picture><img src="images/chat-list.png" alt="对话列表与置顶需输入横幅" width="340"></picture> | <picture><img src="images/input-approval.png" alt="手机端回答问题与工具调用确认" width="340"></picture> |

> **界面语言说明：** Paseo 导航入口（侧边栏、工作区标签页、命令中心、列表标题操作与插件设置页）已通过 Paseo 原生插件翻译自动适配简体中文（**VS Code 对话**、**用量与额度**、**VS Code 对话设置**）与英文（**VS Code Chats**、**Usage & Allowance**、**VS Code Chat Bridge**）；对话卡片、详情页、用量看板主体与输入框内部控件目前仍为简体中文。上方与下方截图由插件真实的组件树配合虚构演示数据生成（[`tools/render-screenshots.mjs`](tools/render-screenshots.mjs)），外层手机边框只是示意，并非 Paseo 的实际界面。本项目与 Microsoft、GitHub 及 Paseo 官方无任何关联，也未获其背书。

## 快速开始

1. **安装并配对 Paseo**：在电脑和手机上安装 [Paseo](https://paseo.sh)（**≥ 0.17.4**，已在 **0.17.4** 与 **0.18.1** 上实测；手机端推荐 **0.18.0+** 以支持点击推送直达对话）并完成配对，开启插件开关（Paseo → **Settings → Plugins → Enable plugins**，或在 `~/.paseo/config.json` 中设置 `"pluginsEnabled": true`）。
2. **保持电脑上 VS Code 打开**：在 **Windows、macOS 或 Linux** 电脑上打开桌面版 VS Code（**≥ 1.144**，已在 **1.147** 上实测；1.144 起内置 AHP v1.0 与 `code agent` 命令）并登录 GitHub Copilot。默认安装无需开启额外 VS Code 设置——在对话 Harness 选择器中保持默认的 **Copilot** 即可（仅在使用自定义 BYOK 模型端点时需开启 `"chat.agentHost.byokModels.enabled": true`），可在电脑终端运行 `code agent ps` 验证本地 Agent Host 已就绪（若使用独立 `vsc` 命令行，还需 Node.js **≥ 22.15**）。
3. **安装插件**：
   ```bash
   paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
   paseo plugin ls   # 状态应显示为 "running"
   ```
   打开手机或电脑上的 Paseo 侧边栏，点击顶部的 **VS Code 对话**（英文版 Paseo 显示为 **VS Code Chats**）即可使用。

## 功能亮点

| 功能 | 你能获得什么 |
| --- | --- |
| **待处理优先与未读管理** | 需要你确认的对话排在最前，其次是运行中的对话（已结束的报错不再归入「进行中」）；支持置顶跳转横幅、「未读」筛选、未读角标、列表快捷/长按切换、详情页切换及与 VS Code 的双向已读同步（命令行同步支持 `vsc read` / `vsc unread` / `vsc ls --unread`）。 |
| **一键回答与审批** | 在手机上回答 Agent 的提问（单选、多选、自由文本、布尔、数值、计划审阅）并允许或拒绝工具调用。 |
| **手机阅读与文件预览** | 安全的 Markdown、支持一键**复制代码**的代码块与表格预览；聊天正文与工具调用里的本地文件链接可直接点击预览（按工作区或对话精确引用范围校验，支持 Markdown 渲染 / 带行号源码 / `#L` 行高亮 / 目录浏览 / 限额图片预览 / 复制路径与引用到追问）；支持引用回复、复制提示词、展开完整工具详情，以及收纳在顶部 `⋯` 菜单中的**搜索本对话**与预览/**源码**切换。 |
| **新建、插队、设置与模型选择** | 可选择近期目录或无工作区直接新建对话，提供响应式模型选择器并修复电脑/网页端输入光标定位与框选体验；新建对话默认使用已配置的默认模型（或实时可用的宿主默认模型）及其原生思考档位，已有对话的追问仅沿用该对话上次使用的模型与思考档位，不跨对话串味；可在 Paseo **设置 → VS Code 对话设置** 或 `vsc config` 中管理默认模型、`blockedModels` 与通知；运行中支持插队（Steer）与排队（Queue），并提供低打扰的 10 分钟找回条。 |
| **用量与额度看板** | 仅在打开或手动刷新时拉取（零后台轮询），固定展示当前自然月；每个线上数据源一张卡片：Paseo 提供商配额、可选本机 API 密钥预算、外部配额探测与助手快照（`usage-sources.json`，同时注册至 Paseo 原生用量源），如实标注缓存过期、令牌失效（`401`）与 SSO 拦截（`302`），不伪造汇总；各源说明去重后收在页面底部的折叠区。 |
| **草稿保护与双份保留** | 返回或切后台时未发送的草稿自动保存；两台设备同时编辑会弹出冲突卡片提供「保留两份」恢复，避免静默覆盖。 |
| **回合健康、历史已阅与脱敏推送** | 自动区分正常工具执行、异步后台脚本及可选的[后台委派任务](docs/HEALTH-MATRIX.md#what-is-a-delegated-run)与真正的卡死；支持对已结束的历史报错点击「已知晓」消除持久红标（不删历史、不掩盖新错误）；支持通过自备推送脚本发送脱敏提醒（`notifyOnStall` 及可选最终回复 `notifyOnComplete`，自动抑制子阶段与中间轮次，仅发送 `#短ID` 或用户自设非敏感别名）。 |
| **零依赖 `vsc` 命令行** | 纯 Node.js 内置模块实现（`cli/vsc.mjs`），自动适配手机窄屏终端与中文宽字符对齐，支持 `--json` 供脚本和 AI 助手调用。 |

| 流式对话详情与委派进度 | 防丢草稿的新建对话界面 |
| :---: | :---: |
| <picture><img src="images/chat-detail.png" alt="对话详情、Markdown 表格、Credits 与只读委派任务面板" width="340"></picture> | <picture><img src="images/new-chat.png" alt="防丢草稿的新建对话界面" width="340"></picture> |

## 工作原理

<picture><img src="images/architecture.svg" alt="VS Code Chat Bridge 架构与数据流" width="100%"></picture>

1. **Paseo 客户端（`index.client.tsx` + `client/`）**：使用 React Native 原生组件与 Paseo 主题色构建，支持 iOS、Android、电脑与网页端，通过两端都做 Zod 校验的 RPC 和按需订阅经 Paseo 端到端加密通道与守护进程通信。
2. **Paseo 守护进程插件（`index.server.ts` + `server/`）与 CLI（`cli/vsc.mjs`）**：共享 `server/lib/` 零依赖核心，在电脑本机通过命名管道或 UNIX 套接字连接 VS Code 的本地 Agent Host Protocol（AHP 1.0–1.2），退出页面或命令结束时立即关闭连接。
3. **只读回退保护**：若未来 VS Code 更新后协议版本超出 `1.2.x`，写操作会自动安全暂停，读操作（`ls`、`show`、`tail`、`wait`）仍可通过 `code agent` 及只读读取本地记录（`agent-host.db`、`events.jsonl`，不改动原文件）继续工作。

架构设计与健康判定规则详见：[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) 与 [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md)（英文）。

## 安装

### 方式一：从 GitHub 安装（推荐）

仓库根目录直接包含 `paseo-plugin.json` 与零依赖服务端代码，Paseo 拉取后直接编译运行，无需构建步骤：

```bash
# 跟踪 main 分支
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge

# 或固定到指定版本 tag
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref v0.4.0

paseo plugin ls
```

从 GitHub 安装仅包含独立的 Paseo 插件与 `vsc` 命令行，不会安装也不依赖外部个人推送脚本或后台委派编排工具（均为可选本机集成）。

### 方式二：从本地克隆安装（同时使用插件 + `vsc` CLI）

如果你希望在终端或 AI 助手中使用 `vsc` 命令行，或本地改完代码立即热重载，可克隆后按当前目录安装：

```bash
git clone https://github.com/MusingZone/paseo-vscode-chat-bridge.git
cd paseo-vscode-chat-bridge
paseo plugin install "$PWD"
paseo plugin ls
```

- **可选全局 `vsc` 命令**：在克隆目录运行一次 `npm link`（或 `npm install -g .`）即可在任意目录直接运行 `vsc`，也可直接用 `node cli/vsc.mjs`。
- **可选接入 AI 助手技能**：将 [`SKILL.md`](SKILL.md) 软链接或复制到 AI 助手的技能目录（例如 `~/.copilot/skills/vscode-chat-bridge/SKILL.md`），并将文中的 `<repo-dir>` 替换为你的本地克隆路径。

<details>
<summary><b>配置项（<code>config.json</code> 与环境变量）</b></summary>

本机配置保存在仓库之外的 `%LOCALAPPDATA%\vscode-chat-bridge\config.json`（Windows）或 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json`（macOS / Linux），可直接在 Paseo（**设置 → VS Code 对话设置** 或列表顶部设置按钮）或通过 `vsc config ...` 查看与修改——两端共用同一份 `config.json`：

| 配置键 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultModel` / `VSC_DEFAULT_MODEL` | 自动（跟随宿主默认） | **新建对话**的默认模型 ID（`vsc config set-model <id>` 或 Paseo 设置页）。已有对话追问会独立沿用各自上次使用的模型。 |
| `blockedModels` / `VSC_BLOCKED_MODELS` | `[]` | 不允许使用的模型 ID、名称片段或 `^前缀` 规则（不区分大小写），`vsc` 和对话输入界面都会拒绝（`vsc config set-blocked-models <p1,p2\|off>`）。 |
| `defaultThinking` | `null`（跟随模型默认） | 默认思考强度（`low` \| `medium` \| `high` \| `xhigh` \| `max`），在所选模型支持该档位时生效（`vsc config set-thinking <level\|off>`）。 |
| `notifyOnStall` | `true` | 配置 `pushScript` 后，在对话卡顿或等待输入时发送脱敏推送提醒（可在 Paseo 设置页开关）。 |
| `notifyOnComplete` | `false` | 可选开启：在关注的对话最终完整回复结束时发送一次脱敏推送（自动抑制子代理/阶段会话及仍有后台任务的中间轮次）。 |
| `pushScript` / `VSC_PUSH_SCRIPT` | 未设置（自动检查状态目录） | 可选本机推送辅助脚本路径（`vsc config set-push-script <path\|auto\|off>`）。未配置或设为 `"off"` 时自动跳过推送且不报错。 |
| `delegatedRunsDir` / `VSC_DELEGATED_RUNS_DIR` | 平台状态目录 | 可选后台委派任务目录路径（`vsc config set-runs-dir <path\|auto\|off>`）。目录不存在或设为 `"off"` 时自动隐藏面板且不报错。 |
| `delegatedLauncher` / `VSC_DELEGATED_LAUNCHER` | 内置 `agy` 模式 | 可选自定义后台委派启动脚本文件名（逗号分隔），与 `agy` 一并识别为委派运行器。 |
| `enablePaseoDesktopNotifications` | `false` | 是否同时启用 Paseo 0.18+ 原生 `server.notifications.send` 桌面/网页通知（默认关闭，避免与自备 `pushScript` 在离开电脑时重复触发手机推送）。 |
| `VSC_DISABLE_STALL_PUSH` | 未设置 | 在守护进程环境变量中设为 `"1"` 可关闭卡顿自动推送（保留待输入与可选最终回复推送）。 |
| `VSC_DISABLE_PHONE_PUSH` | 未设置 | 在守护进程环境变量中设为 `"1"` 可关闭全部自动插件手机推送通道（卡顿、待输入与完成）。 |
| `VSC_USAGE_SOURCES_FILE` | `<stateDir>/usage-sources.json` | 可选 JSON 文件，用于为用量与额度看板配置本机 API 预算（`litellm_key_info`）或外部配额探测源（`http_json`）、本机助手快照（`card_file`）。 |
| `VSC_CODE_CLI` | 自动探测 | 当 VS Code 的 `code` / `code.cmd` 不在常规安装目录或 `PATH` 中时显式指定路径。 |

</details>

<details>
<summary><b>可选集成：手机推送、后台委派任务与用量数据源</b></summary>

这些集成均为可选扩展——未配置时，插件界面和 `vsc` 命令行均照常工作。

#### 1. 手机推送（`pushScript`）

若希望在对话卡住、等待确认、开启 `notifyOnComplete` 最终回复完成或运行 `vsc wait --push` 时收到脱敏手机推送，可通过 `vsc config set-push-script <路径>` 配置一个 `.mjs`/`.js`（由 Node.js 执行）、`.py`（由 Python 执行）、`.sh`/`.cmd` 或可执行脚本。手机端使用 **Paseo 0.18+** 时，点击推送可直接跳进对应对话。

- **调用约定**：`helper [--prefix P] [--show-file PATH] [--data-json JSON] [--fallback-terminal] -- "对话 #<shortId> — <状态>"`（若在详情页 `⋯` 菜单中设置了非敏感别名，则显示 `"<别名> (#<shortId>) — <状态>"`；原始对话标题与工作区路径不会传给推送通道）。
- **返回约定**：发送成功时在标准输出最后一行输出 `pushed` 并以退出码 `0` 结束（离线入队可输出 `queued`）。
- **最小 Node.js 示例（`push-helper.mjs`）**：
  ```js
  #!/usr/bin/env node
  const args = process.argv.slice(2);
  const sep = args.indexOf("--");
  const body = sep >= 0 ? args[sep + 1] : args.at(-1);
  const idx = args.indexOf("--data-json");
  const data = idx >= 0 ? JSON.parse(args[idx + 1]) : {};
  const res = await fetch("https://exp.host/--/api/v2/push/send", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ to: process.env.EXPO_PUSH_TOKEN, title: "VS Code", body, data }),
  });
  if (!res.ok) process.exit(1);
  console.log("pushed");
  ```

#### 2. 后台委派任务进度（`delegatedRunsDir`）

如果你的工作流会从 Copilot 启动外部长耗时 CLI 任务，并按约定在 `<delegatedRunsDir>/<runId>/` 下写入 `run_meta.json`、`progress.jsonl` 和 `summary.json`，桥接层会在任务健康运行时自动抑制误报，并在对话详情页渲染严格只读的 **后台委派任务** 进度卡片；未接入或目录不存在时面板不会显示。目录文件格式见 [docs/HEALTH-MATRIX.md](docs/HEALTH-MATRIX.md#delegated-run-directory-format)。

#### 3. 用量与额度数据源（`usage-sources.json`）

用量与额度看板开箱即可展示 Paseo 提供商配额。如需额外接入兼容 LiteLLM 的 API 密钥预算（`litellm_key_info`，同时注册到 Paseo 原生 `configured-api-budgets` 用量源）或带认证的 JSON 配额接口（`http_json`），可在状态目录创建 `usage-sources.json`（Windows 为 `%LOCALAPPDATA%\vscode-chat-bridge\usage-sources.json`，macOS/Linux 为 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/usage-sources.json`）：

```json
{
  "sources": [
    {
      "id": "gateway-budget",
      "title": "API Gateway Budget",
      "kind": "litellm_key_info",
      "url": "https://gateway.example.test/key/info",
      "keyEnv": "MY_GATEWAY_API_KEY",
      "authScheme": "Bearer",
      "unit": "USD"
    }
  ]
}
```

- 所有外部源严格仅在打开页面或点击手动刷新时请求（无后台轮询），支持系统根证书（`tls.getCACertificates("system")`）与 `keyFile` / `keyEnv` 鉴权且不记录凭据，绝不提取浏览器 Cookie 或模拟交互式 SSO 登录。
- **`card_file`（本机助手快照）**：需要你本人登录流程的门户，可由你自己控制的脚本写出快照 JSON（`{"generatedAt": "...", "cards": [{"id", "title", "status?", "windows?", "facts?", "breakdowns?", ...}]}`），再用 `"kind": "card_file", "file": "...", "refreshCommand": ["/path/to/node", "helper.mjs", "refresh"]` 指向它。插件只读文件：打开面板时若快照早于 `refreshAfterSeconds`（默认 1800）就在后台隐藏启动 `refreshCommand`，手动刷新最多等待 `refreshWaitMs`（默认 15000）。早于 `staleAfterSeconds`（默认 21600）的快照标为“缓存已过期”。每张卡片的 id 为 `<源 id>:<卡片 id>`；`breakdowns` 渲染为排行条形列表（`rows: [{id, label, sublabel?, value, valueLabel, share 0..1, highlight?}]`）。卡片可设置 `absorbProviders`（如 `["copilot"]`），在有数据时替代 Paseo 内置的同一提供商配额卡，同一提供商只显示一个口径的数字；快照不可用时内置卡片自动恢复显示。
- **卡片顺序**：任意数据源或快照卡片可设置数字 `order`，按升序排列；未设置的卡片排在其后并保持原有相对顺序。

</details>

## 使用方法

### 在 Paseo 中使用（手机与电脑）

- **侧边栏**：打开 Paseo 左侧边栏，点击顶部的 **VS Code 对话**（英文版为 **VS Code Chats**）或 **用量与额度**（英文版为 **Usage & Allowance**）。
- **插件设置页**：打开 **设置 → VS Code 对话设置**（或点击对话列表顶部的 **设置** 按钮），管理新建对话默认模型与思考档位、`blockedModels` 屏蔽规则与通知开关（`notifyOnStall`、`notifyOnComplete`、桌面通知）。
- **命令中心（`Ctrl+K` / `⌘K`）**：运行 **打开 VS Code 对话**、**新建 VS Code 对话**、**打开用量与额度看板**、**打开 VS Code 对话设置**，或在工作区内运行 **在标签页打开 VS Code 对话** / **在标签页打开用量与额度看板**（英文版分别为 **Open VS Code Chats**、**New VS Code Chat**、**Open Usage & Allowance Dashboard**、**VS Code Chat Bridge Settings**、**Open VS Code Chats in Tab**、**Open Usage & Allowance in Tab**）。
- **工作区标签页**：在任意 Paseo 工作区中添加 **VS Code 对话**（**VS Code Chats**）或 **用量与额度**（**Usage & Allowance**）标签；对话标签页按当前目录筛选。

### 独立 `vsc` 命令行

在克隆目录执行过 `npm link` 后可直接运行 `vsc`（未全局链接时把下方 `vsc` 换成 `node cli/vsc.mjs`）：

```bash
# 查看、筛选与跟踪对话
vsc ls                                      # 需输入与运行中的对话排在最前
vsc ls --unread                             # 仅显示未读对话
vsc show 1 -n 5                             # 查看状态、待确认项与最近 5 轮对话
vsc tail a1b2c3d4                           # 实时输出事件流，Ctrl+C 退出
vsc wait 1 --push                           # 等待回合结束或请求输入并发送推送

# 已读状态、回答问题与审批工具调用
vsc read 1                                  # 将对话标为已读（同步至 VS Code）
vsc unread 1                                # 将对话标为未读
vsc answer 1 "dual-key"                     # 回答待处理的 ask_user 提问
vsc approve 1                               # 允许待确认的工具调用
vsc deny 1 --reason "暂不执行"              # 拒绝待确认的工具调用

# 新建对话、追问、插队与排队
vsc new --cwd ~/projects/app --prompt-file task.md --model claude-sonnet-4.5
# Windows: vsc new --cwd D:\Projects\app --prompt-file task.md --model claude-sonnet-4.5
vsc new --no-folder --prompt "总结 HTTP/3 拥塞控制要点"
vsc send 1 --prompt-file next.md --queue
vsc queue 1 ls
vsc stop 1
```

<details>
<summary><b>CLI 参考（<code>REF</code> 写法、<code>--json</code> 与退出码）</b></summary>

- **查看完整参数**：运行 `vsc help` 或 `vsc help <命令>` 查看每个命令的全部选项。
- **`REF`** 支持四种写法：（1）最近一次 `vsc ls` 的序号（从 1 开始）；（2）对话 ID 前缀（如 `a1b2c3d4`）；（3）不区分大小写的标题片段；（4）完整 `ahp-session:/…` 或 `ahp-chat:/…` URI。匹配到多个候选时会安全报错并列出候选 ID。
- **`--json`** 在 `ls`、`show`、`wait`、`read`、`unread`、`answer`、`approve`、`deny`、`stop`、`new`、`send`、`queue`、`models`、`folders` 上输出结构化 JSON，推荐脚本和 AI 助手使用。
- **`--width N`** 覆盖终端显示宽度（`< 72` 列采用双行手机排版；`≥ 72` 列采用对齐表格）。`NO_COLOR=1` 关闭颜色。
- **退出码**：`0` 正常完成 · `1` 参数、连接或回合错误 · `2` 需要人工输入 · `124` `wait` 超时 · `130` 用户中断（`Ctrl+C`）。

</details>

## 隐私与安全

- **无遥测、零后台轮询。** 插件本身不连接任何自有服务器。手机与电脑之间走 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。可选的手机推送通过你自行配置的 `pushScript`（如 Expo/APNs/FCM）发送，内容仅包含脱敏的 `#短ID`（或用户自设非敏感别名）、简短状态词与白名单路由 ID，绝不包含原始对话标题、目录路径、正文或凭据。
- **本机凭据仅驻留内存、绝不提取浏览器 Cookie。** VS Code 的 `connectionToken` 只保存在进程内存中，诊断输出前一律脱敏。可选 `usage-sources.json` 仅在打开或刷新看板时使用你配置的 `keyFile`/`keyEnv` 鉴权，不读取浏览器 Cookie 也不模拟 SSO 登录。
- **本地记录严格只读与受限文件预览。** `agent-host.db`、`events.jsonl` 与可选 `delegatedRunsDir` 均以只读方式读取；文件预览（`vsc.file.preview`）严格限制在当前工作区或对话显式引用范围内，屏蔽敏感文件/目录、符号链接逃逸、UNC 共享与 Windows 设备路径。
- **安全 Markdown 净化与 CI 隐私扫描。** 预览前在线性时间内剥离原始 HTML、外链追踪图片与危险协议，每次 CI 自动运行 [`tools/privacy-scan.mjs`](tools/privacy-scan.mjs)。

完整安全边界说明见 [SECURITY.md](SECURITY.md)（英文）。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 提示 `"VS Code agent host is not running"` | 电脑上未打开桌面版 VS Code，或未登录 GitHub Copilot。请在电脑上打开 VS Code、登录 Copilot，并用 `code agent ps` 验证。 |
| 提示 `"Unsupported agent host protocol version …"` | VS Code 更新后协议版本超出了 `1.2.x`。只读命令（`ls`、`show`、`tail`、`wait`）仍可通过回退继续使用；请运行 `npm run contract` 并更新插件。 |
| 手机 Paseo 看不到「VS Code 对话」入口 | 确认电脑上 `paseo plugin ls` 状态为 `running`（`~/.paseo/config.json` 中已开启 `"pluginsEnabled": true`），并将手机 Paseo 升级至 **≥ 0.17.4**（推荐 **0.18.0+**）。 |
| 点击手机推送打开了终端而不是对话详情 | 手机上的 Paseo 版本为 `0.17.x`，会改为打开一个终端显示操作指引。升级手机 Paseo 至 **0.18.0+** 即可直达对应对话。 |
| Windows 终端中文乱码 | 请直接运行 `node cli/vsc.mjs ...`，避免把输出通过未配置 UTF-8 的旧版 Windows PowerShell 5.1 管道转发。 |
| 本地修改代码后界面没变化 | 运行 `npm run typecheck` 后执行 `paseo plugin reload vscode-chat-bridge`。 |

<details>
<summary><b>限制与已知问题</b></summary>

- **电脑上的 VS Code 需保持运行（Windows 可选静默后台宿主）**：Windows 上关闭最后一个 VS Code 窗口时，Electron 会触发 `window-all-closed` 退出整个进程并终止内置 Agent Host。如需像 Paseo 一样关闭全部可见窗口后仍保持后台任务继续运行并在重开窗口时无缝续接，可使用 [`tools/vscode-bg-host.ps1`](tools/vscode-bg-host.ps1) 与无黑框包装脚本 [`tools/Start-VSCodeBgHost.vbs`](tools/Start-VSCodeBgHost.vbs)（隐藏锚点会打开独立空目录避免被默认目录打开复用；建议在 VS Code 设置中同时开启 `"window.openFilesInNewWindow": "on"` 与 `"window.openFoldersInNewWindow": "on"`，且在 0 个可见窗口时通过 `-Action open` 或 `code -n` 重开前台窗口）。与 Paseo 独立 Node 守护进程不同，该方案仍需常驻一份 VS Code 进程，以管理员权限运行的 VS Code 需要同权限调用助手，且执行 `File -> Exit`（`Ctrl+Q`）或重启系统会退出。
- **实体 iPhone 真机验证状态**：`v0.4.0` 界面组件与用量看板已通过自动化 React Test Renderer 测试与本机 Paseo `0.18.1` 守护进程实测验证，但本轮发布未在实体 iPhone 硬件上直接测试；升级后请在真机上验证触控手势、输入法与点击推送直达行为。
- **用量看板鉴权与 SSO 边界**：`usage-sources.json` 中配置的外部数据源需要有效的本机令牌（`keyFile`/`keyEnv`）；返回 HTTP `401`（`expired_auth`）的接口需要用户重新认证或刷新令牌，受浏览器交互式 SSO 保护的门户（`302` 重定向或 HTML 登录页，`sso_required`）无法自动读取，因为插件有意不提取浏览器 Cookie 也不模拟 SSO 登录。
- **多模型路由（Copilot `auto` / Fusion）与 `blockedModels`**：AHP 1.2.0 未向多模型路由（如 Copilot `auto` / Fusion）提供按请求排除特定模型的客户端参数，因此经由 Fusion 路由无法保证排除受禁模型；若需严格排除特定模型，请在 `blockedModels` 中保持屏蔽路由规则（如 `^auto`）。
- **独立外部推送调用方边界**：本插件内部会自动抑制中间阶段与子代理推送，但若独立外部脚本直接调用共享本机推送脚本且未传阶段参数，本插件无法保证抑制其中间通知。
- **不包含外部个人辅助脚本**：安装或更新 GitHub 插件发布包不会安装个人推送脚本或外部委派任务编排工具，这些仍属于仓库之外的可选本机自管工具。
- **交互式 OAuth / MCP 登录（`toolAuthentication`）**：需要打开浏览器授权的 MCP 登录仍需在电脑上的 VS Code 内完成。
- **Paseo 原生功能对齐边界（Paseo 0.18.1 / AHP 1.2.0）**：Paseo 插件 SDK 暂未向插件开放 `openFile` 跳转接口与 `<Markdown onLinkPress>`，因此文件链接由插件自有预览弹窗（`vsc.file.preview`）承载；对话分叉（`forkMenu`）、Mermaid 图表、语音输入与发送图片附件受限于 AHP 1.2.0 协议或插件 SDK 未开放对应能力，暂无法在插件内原生实现。
- **iOS 左边缘侧滑手势（`@getpaseo/plugin@0.17.4`）**：Paseo 插件 SDK 目前不提供拦截系统侧滑手势的接口；误触返回后重新点进 **VS Code 对话** 会自动恢复上次对话、阅读位置与草稿。
- **排队消息编辑**：因 AHP 1.2 的 `chat/pendingMessageSet` 缺少原子 CAS，点击排队项「编辑」会将其转为追问草稿，待发送成功后校验原文哈希一致才移除原排队项。
- **多端并发编辑草稿边界**：草稿冲突检测基于单守护进程的服务端版本号，多设备同时编辑时会弹出手动冲突卡片（「保留两份」或二次确认覆盖），不提供自动三方合并；极端毫秒级跨端竞态或多进程同时直写同一本地状态目录不在零丢失保证范围内。

</details>

## 更新与卸载

```bash
# GitHub 安装：检查并应用更新（也可加 --ref vX.Y.Z 固定版本）
paseo plugin update vscode-chat-bridge --check
paseo plugin update vscode-chat-bridge --yes

# 本地克隆安装：拉取最新提交并热重载
git pull --ff-only
paseo plugin reload vscode-chat-bridge

# 从 Paseo 卸载插件
paseo plugin remove vscode-chat-bridge
```

有多台电脑时，GitHub 安装的机器运行 `paseo plugin update vscode-chat-bridge --yes`，本地克隆安装的机器运行 `git pull --ff-only && paseo plugin reload vscode-chat-bridge` 即可。本机 `config.json` 与未发送草稿保存在插件目录之外，更新或 `paseo plugin remove` 都不会改动它们。

## 参与贡献

欢迎在 [github.com/MusingZone/paseo-vscode-chat-bridge](https://github.com/MusingZone/paseo-vscode-chat-bridge) 提交 Issue 和 Pull Request。本地开发环境、隔离测试套件（`npm test`）与架构约束请参阅 [CONTRIBUTING.md](CONTRIBUTING.md) 和 [docs/DEVELOPMENT.md](docs/DEVELOPMENT.md)（英文）。维护者发版清单见 [RELEASING.md](RELEASING.md)，版本历史见 [CHANGELOG.md](CHANGELOG.md)。

## 致谢

- 基于 [Paseo Plugin SDK](https://paseo.sh/docs/plugins)（`@getpaseo/plugin`）与 VS Code 本地 Agent Host Protocol 构建。

## 许可证

[MIT](LICENSE) © 2026 MusingZone。
