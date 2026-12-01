# VS Code Chat Bridge — 在手机上继续你的 VS Code Copilot 对话

[![CI](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/paseo-vscode-chat-bridge?include_prereleases)](https://github.com/MusingZone/paseo-vscode-chat-bridge/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.17.4-4c8dff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **简体中文**

**在手机上查看、回答和发起 VS Code Copilot 对话。** VS Code Chat Bridge 是一个 [Paseo](https://paseo.sh) 插件（插件 ID `vscode-chat-bridge`，在应用内显示为 **VS Code 对话**）：在 Paseo App 里列出电脑上 VS Code 正在进行的 Copilot 对话，一键回答 Agent 的提问、批准工具调用，也能新建对话。这些对话就在你电脑上的 VS Code 里运行，回到电脑前可以直接接着聊。附带的零依赖 `vsc` 命令行在任何终端里提供同样的功能。

- **就是 VS Code 自己的对话**：所有对话照常加载工作区 Hooks、Skills、自定义指令与 MCP 工具，不是独立沙盒。
- **专为手机单手操作打磨**：「需输入」与「运行中」对话自动置顶；未发送的草稿不会丢，两台设备同时改也会两份都保留；中文拼音输入法不吞字、不抖动。
- **零额外端口**：电脑本机通过命名管道或 UNIX 套接字连接 VS Code，外部复用 Paseo 的端到端加密连接；可选手机推送只发 `<标题> — <状态>`。

| 待处理优先的对话列表 | 手机端回答问题与工具确认 |
| :---: | :---: |
| <picture><img src="images/chat-list.png" alt="对话列表与置顶需输入横幅" width="340"></picture> | <picture><img src="images/input-approval.png" alt="手机端回答问题与工具调用确认" width="340"></picture> |

> 应用内界面目前为简体中文。上方与下方截图由插件真实的组件树配合虚构演示数据生成（[`tools/render-screenshots.mjs`](tools/render-screenshots.mjs)），外层手机边框只是示意，并非 Paseo 的实际界面。本项目与 Microsoft、GitHub 及 Paseo 官方无任何关联，也未获其背书。

## 快速开始

1. **安装并配对 Paseo**：在电脑和手机上安装 [Paseo](https://paseo.sh)（**≥ 0.17.4**，已在 **0.17.4** 与 **0.18.1** 上实测；手机端推荐 **0.18.0+** 以支持点击推送直达对话）并完成配对，开启插件开关（Paseo → **Settings → Plugins → Enable plugins**，或在 `~/.paseo/config.json` 中设置 `"pluginsEnabled": true`）。
2. **保持电脑上 VS Code 打开**：在 **Windows、macOS 或 Linux** 电脑上打开桌面版 VS Code（**≥ 1.144**，已在 **1.147** 上实测；1.144 起内置 AHP v1.0 与 `code agent` 命令）并登录 GitHub Copilot。默认安装无需开启额外 VS Code 设置——在对话 Harness 选择器中保持默认的 **Copilot** 即可（仅在使用自定义 BYOK 模型端点时需开启 `"chat.agentHost.byokModels.enabled": true`），可在电脑终端运行 `code agent ps` 验证本地 Agent Host 已就绪（若使用独立 `vsc` 命令行，还需 Node.js **≥ 22.15**）。
3. **安装插件**：
   ```bash
   paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
   paseo plugin ls   # 状态应显示为 "running"
   ```
   打开手机上的 Paseo 侧边栏，点击顶部的 **VS Code 对话** 即可使用。

## 功能亮点

| 功能 | 你能获得什么 |
| --- | --- |
| **待处理优先** | 需要你确认的对话排在最前，其次是运行中的对话；有对话等待输入时顶部会弹出横幅，点一下即可直达。 |
| **一键回答与审批** | 在手机上回答 Agent 的提问（单选、多选、自由文本、布尔、数值、计划审阅）并允许或拒绝工具调用。 |
| **手机阅读友好** | 安全的 Markdown、代码块与表格预览，适配 Paseo 深色/浅色主题；首次打开定位最新底部，再次打开恢复各对话阅读位置；预览/**源码**切换收纳在顶部 `⋯` 菜单中以释放更多正文空间。 |
| **新建、插队与排队** | 可选择近期目录或无工作区直接新建对话，跨对话与重启自动记住上次明确选用的可用模型与思考强度（且不悄悄改动已有对话的有效模型）；运行中支持插队（Steer）与排队（Queue），误删可在 10 分钟内找回。 |
| **草稿保护与双份保留** | 返回或切后台时未发送的草稿自动保存；两台设备同时编辑会弹出冲突卡片提供「保留两份」恢复，避免静默覆盖。 |
| **回合健康与历史错误已阅** | 自动区分正常工具执行、异步后台脚本及可选的[后台委派任务](docs/HEALTH-MATRIX.md#what-is-a-delegated-run)与真正的卡死；支持对已结束的历史报错点击「已知晓」消除持久红标（不删历史、不掩盖新错误），并支持通过自备推送脚本发送状态提醒。 |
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
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref v0.1.0

paseo plugin ls
```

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

本机配置保存在仓库之外的 `%LOCALAPPDATA%\vscode-chat-bridge\config.json`（Windows）或 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json`（macOS / Linux），可通过 `vsc config ...` 查看或修改：

| 配置键 / 环境变量 | 默认值 | 说明 |
| --- | --- | --- |
| `defaultModel` / `VSC_DEFAULT_MODEL` | `"claude-sonnet-4.5"` | 新建对话默认模型 ID（`vsc config set-model <id>`）。 |
| `blockedModels` / `VSC_BLOCKED_MODELS` | `[]` | 不允许使用的模型 ID、名称片段或 `^前缀` 规则（不区分大小写），`vsc` 和对话输入界面都会拒绝（`vsc config set-blocked-models <p1,p2\|off>`）。 |
| `defaultThinking` | `null`（跟随模型默认） | 默认思考强度（`low` \| `medium` \| `high` \| `xhigh` \| `max`），在所选模型支持该档位时生效（`vsc config set-thinking <level\|off>`）。 |
| `pushScript` / `VSC_PUSH_SCRIPT` | 未设置（自动检查状态目录） | 可选本机推送辅助脚本路径（`vsc config set-push-script <path\|auto\|off>`）。未配置或设为 `"off"` 时自动跳过推送且不报错。 |
| `delegatedRunsDir` / `VSC_DELEGATED_RUNS_DIR` | 平台状态目录 | 可选后台委派任务目录路径（`vsc config set-runs-dir <path\|auto\|off>`）。目录不存在或设为 `"off"` 时自动隐藏面板且不报错。 |
| `delegatedLauncher` / `VSC_DELEGATED_LAUNCHER` | 内置 `agy` 模式 | 可选自定义后台委派启动脚本文件名（逗号分隔），与 `agy` 一并识别为委派运行器。 |
| `enablePaseoDesktopNotifications` | `false` | 是否同时启用 Paseo 0.18+ 原生 `server.notifications.send` 桌面/网页通知（默认关闭，避免与自备 `pushScript` 在离开电脑时重复触发手机推送）。 |
| `VSC_DISABLE_STALL_PUSH` | 未设置 | 在守护进程环境变量中设为 `"1"` 可关闭卡住或等待输入时的自动推送。 |
| `VSC_CODE_CLI` | 自动探测 | 当 VS Code 的 `code` / `code.cmd` 不在常规安装目录或 `PATH` 中时显式指定路径。 |

</details>

<details>
<summary><b>可选集成：手机推送与后台委派任务面板</b></summary>

这两项都是可选扩展——未配置时，插件界面和 `vsc` 命令行均照常工作。

#### 1. 手机推送（`pushScript`）

若希望在对话卡住、等待确认或运行 `vsc wait --push` 时收到不含正文的手机推送，可通过 `vsc config set-push-script <路径>` 配置一个 `.mjs`/`.js`（由 Node.js 执行）、`.py`（由 Python 执行）、`.sh`/`.cmd` 或可执行脚本。手机端使用 **Paseo 0.18+** 时，点击推送可直接跳进对应对话。

- **调用约定**：`helper [--prefix P] [--cwd DIR] [--show-file PATH] [--data-json JSON] [--fallback-terminal] -- "<标题> — <状态>"`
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

</details>

## 使用方法

### 在 Paseo 中使用（手机与电脑）

- **侧边栏**：打开 Paseo 左侧边栏，点击顶部的 **VS Code 对话**。
- **命令中心（`Ctrl+K` / `⌘K`）**：运行 **打开 VS Code 对话**、**新建 VS Code 对话**，或在工作区内运行 **在标签页打开 VS Code 对话**。
- **工作区标签页**：在任意 Paseo 工作区中添加 **VS Code 对话** 标签，可只看该目录的对话。

### 独立 `vsc` 命令行

在克隆目录执行过 `npm link` 后可直接运行 `vsc`（未全局链接时把下方 `vsc` 换成 `node cli/vsc.mjs`）：

```bash
# 查看与跟踪对话
vsc ls                                      # 需输入与运行中的对话排在最前
vsc show 1 -n 5                             # 查看状态、待确认项与最近 5 轮对话
vsc tail a1b2c3d4                           # 实时输出事件流，Ctrl+C 退出
vsc wait 1 --push                           # 等待回合结束或请求输入并发送推送

# 回答问题与审批工具调用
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
- **`--json`** 在 `ls`、`show`、`wait`、`answer`、`approve`、`deny`、`stop`、`new`、`send`、`queue`、`models`、`folders` 上输出结构化 JSON，推荐脚本和 AI 助手使用。
- **`--width N`** 覆盖终端显示宽度（`< 72` 列采用双行手机排版；`≥ 72` 列采用对齐表格）。`NO_COLOR=1` 关闭颜色。
- **退出码**：`0` 正常完成 · `1` 参数、连接或回合错误 · `2` 需要人工输入 · `124` `wait` 超时 · `130` 用户中断（`Ctrl+C`）。

</details>

## 隐私与安全

- **无遥测。** 插件本身不连接任何自有服务器。手机与电脑之间走 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。可选的手机推送经由 Expo 推送服务（及 APNs/FCM）发送，内容只有对话标题、简短状态词和白名单路由 ID。
- **本机凭据仅驻留内存。** VS Code 的 `connectionToken` 只保存在进程内存中，诊断输出前一律脱敏。
- **本地记录严格只读。** `agent-host.db`、`events.jsonl` 与可选 `delegatedRunsDir` 均以只读方式读取，后台委派任务卡片没有任何终止进程或写文件操作。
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

- **电脑上的 VS Code 需保持运行**：不支持远程唤醒已关闭的 VS Code；写操作需要存活的本地 Agent Host 端点。
- **交互式 OAuth / MCP 登录（`toolAuthentication`）**：需要打开浏览器授权的 MCP 登录仍需在电脑上的 VS Code 内完成。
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
