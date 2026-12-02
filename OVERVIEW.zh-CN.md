# VS Code Chat Bridge

在手机和电脑上的 Paseo 中直接浏览、实时跟踪、回答并发起原生 VS Code Copilot 对话。

> **说明：** Paseo 导航入口与插件设置页已自动适配简体中文（**VS Code 对话**、**用量与额度**、**VS Code 对话设置**）与英文（**VS Code Chats**、**Usage & Allowance**、**VS Code Chat Bridge**）；对话卡片、详情页、用量看板主体与输入框内部控件目前仍为简体中文。

## 工作原理

插件在电脑端 Paseo 守护进程中运行，通过系统权限保护的命名管道或 UNIX 套接字连接正在运行的桌面版 VS Code 本地 Agent Host Protocol（AHP 1.0-1.2）。手机与电脑之间的通信复用 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。插件不额外开放监听端口，`connectionToken` 仅驻留守护进程内存；若未来 VS Code 升级协议版本，只读查看会自动回退到本地 SQLite 与 JSONL 只读解析。

## 环境与配置要求

- **Paseo >= 0.17.4**（已在 **0.17.4** 与 **0.18.1** 实测；手机端 **>= 0.18.0** 支持点击可选推送直达目标对话，0.17.x 会回退到工作区终端指引；需在 **Settings -> Plugins -> Enable plugins** 开启插件）。
- **桌面版 VS Code >= 1.144** 在电脑上保持运行并已登录 GitHub Copilot（已在 **VS Code 1.147** 实测；默认 **Copilot** harness 无需额外设置，仅在使用自定义 BYOK 端点时需开启 `"chat.agentHost.byokModels.enabled": true`；可用 `code agent ps` 检查本地 Agent Host）。
- 若同时使用独立 `vsc` 命令行或运行本地测试，电脑端需要 **Node.js >= 22.15**。
- 本机配置（`defaultModel`、`blockedModels`、`defaultThinking`、`notifyOnStall`、`notifyOnComplete`、可选 `pushScript`、`delegatedRunsDir`、`delegatedLauncher`、`enablePaseoDesktopNotifications`）保存在 Windows 的 `%LOCALAPPDATA%\vscode-chat-bridge\config.json` 或 macOS/Linux 的 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json`，可在 Paseo 设置页（**VS Code 对话设置**）或通过 `vsc config` 管理；未发送草稿、阅读位置、历史错误确认标记、未读覆写与脱敏推送别名保存在同目录的 `draft.json`、`chat-drafts.json` 与 `ui-state.json` 中；可选 API 预算与外部配额探测源可配置在同目录的 `usage-sources.json` 中。

## 核心能力、数据边界与限制

- **待处理优先列表与未读管理：** 搜索并筛选 VS Code 对话，需要输入和运行中的对话置顶显示（已结束的报错不再归入「进行中」），支持「未读」筛选、未读角标、列表快捷/长按切换与详情页切换，并与 VS Code 双向同步已读状态。
- **交互式文件预览与阅读记忆：** 首次打开对话自动定位到最新底部，再次打开恢复上次阅读位置且不被流式输出强行拉底；安全的 Markdown 预览支持代码块一键复制，点击工作区或当前对话引用的本地文件链接可打开只读预览弹窗（Markdown/带行号源码/`#L` 行高亮/目录浏览/限额图片预览/引用回复），并严格拦截敏感文件与符号链接越界。
- **按需渐进式用量与额度看板：** 仅在打开或手动刷新时拉取数据（无后台轮询），汇总 Paseo 提供商配额、可选本机 `usage-sources.json` API 预算（同时注册到 Paseo 原生用量源）及本机 VS Code 会话/模型/工作区统计。对 `401` 令牌失效或 `302`/HTML 交互式 SSO 门户如实标记状态，不伪造汇总也不提取浏览器 Cookie；过期缓存会显式标出而非冒充实时数据。
- **历史异常红标可确认消除：** 已结束的报错或中断回合可在列表或详情页标记“已知晓”以持久化消除红标，不删除聊天记录；同一对话后续发生新的错误，或处于需输入、卡顿等活跃待处理状态时仍会完整提醒。
- **手机端问答与工具确认：** 直接回答 `ask_user` / `inputRequest` 提问（单选、多选、文本、布尔、数值、计划审阅）并允许或拒绝工具调用。需要浏览器授权的 OAuth / MCP `toolAuthentication` 仍需在电脑端 VS Code 完成。
- **新建、插队、排队与作用域模型设置：** 支持按目录或无工作区发起原生 VS Code 对话，运行中支持插队（Steer）与排队（Queue）及低打扰的 10 分钟找回条；可在 Paseo 设置页管理新建对话默认模型与原生思考档位，已有对话追问仅沿用该对话上次使用的模型与思考档位，不跨对话串味并遵守 `blockedModels` 规则。AHP 1.2.0 下的多模型路由（如 Copilot auto/Fusion）无法按请求保证排除受禁模型，需要严格排除时应保持屏蔽。
- **草稿保护与已知边界：** 未发送草稿通过服务端 CAS 版本号与双份保留快照（"保留两份"）持久化，多设备并发编辑弹出手动冲突卡片，状态一致性面向单守护进程。Paseo 0.18.1 / AHP 1.2.0 暂未开放插件 `openFile`、对话分叉、Mermaid 渲染、语音输入与图片附件上传。v0.3.0 界面通过自动化组件测试、无头浏览器与本机 Paseo 0.18.1 实测验证，本轮未在实体 iPhone 上进行真机手势验证。
- **读取数据、权限与传输去向：** 插件作为非沙箱守护进程代码运行，读取本机 VS Code AHP 端点元数据（`connectionToken` 仅存内存）、本地只读 SQLite/JSONL 记录、本地桥接状态文件、可选 `delegatedRunsDir` 元数据，以及仅在打开或刷新用量看板时访问用户自行配置的 `usage-sources.json` 接口。对话内容仅经你自己的 Paseo 加密连接传输，无遥测；可选手机推送（卡顿/待输入及可选 `notifyOnComplete` 最终回复推送，自动抑制子阶段与中间轮次）仅发送脱敏的 `#短ID`（或用户自设非敏感别名）与简短状态词，不含原始标题、目录路径、正文或凭据。未携带阶段参数的独立外部脚本调用共享推送助手不受本插件抑制控制，且安装本插件不会捆绑个人辅助脚本。
