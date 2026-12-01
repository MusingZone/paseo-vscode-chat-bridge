# VS Code Chat Bridge

在手机和电脑上的 Paseo 中直接浏览、实时跟踪、回答并发起原生 VS Code Copilot 对话。

> **说明：** 当前应用内界面为简体中文，在 Paseo 侧边栏与工作区标签页中显示为 **VS Code 对话**。

## 工作原理

插件在电脑端 Paseo 守护进程中运行，通过系统权限保护的命名管道或 UNIX 套接字连接正在运行的桌面版 VS Code 本地 Agent Host Protocol（AHP 1.0-1.2）。手机与电脑之间的通信复用 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。插件不额外开放监听端口，`connectionToken` 仅驻留守护进程内存；若未来 VS Code 升级协议版本，只读查看会自动回退到本地 SQLite 与 JSONL 只读解析。

## 环境与配置要求

- **Paseo >= 0.17.4**（已在 **0.17.4** 与 **0.18.1** 实测；手机端 **>= 0.18.0** 支持点击可选推送直达目标对话，0.17.x 会回退到工作区终端指引；需在 **Settings -> Plugins -> Enable plugins** 开启插件）。
- **桌面版 VS Code >= 1.144** 在电脑上保持运行并已登录 GitHub Copilot（已在 **VS Code 1.147** 实测；默认 **Copilot** harness 无需额外设置，仅在使用自定义 BYOK 端点时需开启 `"chat.agentHost.byokModels.enabled": true`；可用 `code agent ps` 检查本地 Agent Host）。
- 若同时使用独立 `vsc` 命令行或运行本地测试，电脑端需要 **Node.js >= 22.15**。
- 本机配置（`defaultModel`、`blockedModels`、`defaultThinking`、可选 `pushScript`、`delegatedRunsDir`、`delegatedLauncher`、`enablePaseoDesktopNotifications`）保存在 Windows 的 `%LOCALAPPDATA%\vscode-chat-bridge\config.json` 或 macOS/Linux 的 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json`；未发送草稿、各对话阅读位置、最近选用的模型/思考档位及已确认的历史错误标记保存在同目录的 `draft.json`、`chat-drafts.json` 与 `ui-state.json` 中。

## 核心能力、数据边界与限制

- **待处理优先列表与快速返回：** 搜索并筛选 VS Code 对话，需要输入和运行中的对话置顶显示，附带一键跳转横幅；同会话内返回列表时优先展示最近快照并后台实时刷新。
- **阅读位置记忆与精简顶部栏：** 首次打开对话在内容与视口尺寸就绪后自动定位到最新底部，再次打开已读历史的对话会恢复上次阅读位置，流式新输出不会强行拉到底部（底部浮动未读胶囊可一键回底）。安全的 Markdown 预览会过滤原始 HTML、外链追踪图片与危险链接协议，预览/源码切换收纳在顶部更多菜单（`⋯`）中，为正文留出更多纵向空间。
- **历史异常红标可确认消除：** 已结束的报错或中断回合可在列表或详情页标记“已知晓”以持久化消除红标，不删除聊天记录；同一对话后续发生新的错误，或处于需输入、卡顿等活跃待处理状态时仍会完整提醒。
- **手机端问答与工具确认：** 直接回答 `ask_user` / `inputRequest` 提问（单选、多选、文本、布尔、数值、计划审阅）并允许或拒绝工具调用。需要浏览器授权的 OAuth / MCP `toolAuthentication` 仍需在电脑端 VS Code 完成。
- **新建、插队、排队与模型记忆：** 支持按目录或无工作区发起原生 VS Code 对话，运行中支持插队（Steer）与排队（Queue）及 10 分钟误删找回；自动记住上次明确选用的可用模型与思考档位，同时不悄悄改写已有对话的有效模型，严格遵守本机 `blockedModels` 规则。
- **草稿保护与已知多端并发边界：** 未发送草稿通过服务端 CAS 版本号与双份保留快照（"保留两份"）持久化到本地。多设备毫秒级并发编辑会弹出冲突卡片供人工选择而非自动三方合并，且状态文件一致性仅面向单守护进程写入场景。
- **读取数据、权限与传输去向：** 插件作为非沙箱守护进程代码运行，读取本机 VS Code AHP 端点元数据（`connectionToken` 仅存内存）、协议降级时的本地只读 SQLite/JSONL 记录、本地桥接状态文件及可选 `delegatedRunsDir` 元数据。对话内容仅通过你自己的 Paseo 加密连接在电脑与客户端间传输，无第三方遥测，也不主动发起外网请求（除非你主动配置可选 `pushScript`，且推送仅含 `<标题> - <状态>`，不含正文与凭据）；只读的 **后台委派任务** 进度卡片仅在外部运行器向 `delegatedRunsDir` 写入结构化进度时显示。
