# VS Code Chat Bridge

在手机和电脑上的 Paseo 中直接浏览、实时跟踪、回答并发起原生 VS Code Copilot 对话。

> **说明：** Paseo 导航入口与插件设置页已自动适配简体中文（**VS Code 对话**、**用量与额度**、**VS Code 对话设置**）与英文（**VS Code Chats**、**Usage & Allowance**、**VS Code Chat Bridge**）；对话卡片、详情页、用量看板主体与输入框内部控件目前仍为简体中文。

## 工作原理

插件在电脑端 Paseo 守护进程中运行，通过系统权限保护的命名管道或 UNIX 套接字连接正在运行的桌面版 VS Code 本地 Agent Host Protocol（AHP 1.0-1.2）。手机与电脑之间的通信复用 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。插件不额外开放监听端口，`connectionToken` 仅驻留守护进程内存；若未来 VS Code 升级协议版本，只读查看会自动回退到本地 SQLite 与 JSONL 只读解析。

## 环境与配置要求

- **Paseo >= 0.17.4**（已在 **0.17.4** 与 **0.18.1** 实测；手机端 **>= 0.18.0** 支持点击可选推送直达目标对话，0.17.x 会回退到工作区终端指引；需在 **Settings -> Plugins -> Enable plugins** 开启插件）。
- **桌面版 VS Code >= 1.144** 在电脑上保持运行并已登录 GitHub Copilot（已在 **VS Code 1.147** 实测；默认 **Copilot** harness 无需额外设置，仅在使用自定义 BYOK 端点时需开启 `"chat.agentHost.byokModels.enabled": true`；可用 `code agent ps` 检查本地 Agent Host）。
- **VS Code Agents 原生会话联动：** 从 `vscode-pin-bridge/` 打包安装 companion，并在 **Agents → Customizations → Extensions** 启用 **Paseo VS Code Chat Session Sync**。它同步星标/Pin，也能请求原生删除；VS Code 1.147 仍把最终删除确认保留在电脑端，因此 Paseo 只提示“已打开确认”，不会在确认前假装删除成功。
- 若同时使用独立 `vsc` 命令行或运行本地测试，电脑端需要 **Node.js >= 22.15**。
- 本机配置（`defaultModel`、`blockedModels`、`defaultThinking`、`notifyOnStall`、`notifyOnComplete`、可选 `pushScript`、`delegatedRunsDir`、`delegatedLauncher`、`enablePaseoDesktopNotifications`）保存在 Windows 的 `%LOCALAPPDATA%\vscode-chat-bridge\config.json` 或 macOS/Linux 的 `${XDG_STATE_HOME:-~/.local/state}/vscode-chat-bridge/config.json`，可在 Paseo 设置页（**VS Code 对话设置**）或通过 `vsc config` 管理；未发送草稿、阅读位置、历史错误确认标记、已读/置顶覆写与脱敏推送别名保存在同目录的 `draft.json`、`chat-drafts.json` 与 `ui-state.json` 中；可选 API 预算与外部配额探测源可配置在同目录的 `usage-sources.json` 中。

## 核心能力、数据边界与限制

- **待处理优先列表与会话元数据：** 长按采用类似邮件 App 的层级布局：已读、星标、重命名放在紧凑动作格；归档、已知晓异常和删除使用低调分组行。普通点按行就是“打开”，长按不再重复提供打开入口；删除先显示手机端确认页，再由 companion 打开 VS Code 的最终原生确认。重命名框仅在选中“重命名”后出现。“需输入”仍优先；Paseo 的星标只作为顶部筛选项和行内标记，不在“全部”列表置顶或单独分组。启用 companion 后，星标与 Agents 原生 Pin 仍双向同步。
- **交互式文件、HTML、图片与产物：** Markdown 默认预览。iOS 输出使用由 `UITextView` 提供的只读文本输入，标题、正文、列表、小字元数据、问题、工具参数、风险、进度、草稿和选项说明均支持拖动起止句柄后只复制选区；Android/Web 保留原生可选文本。复杂宿主块与表格使用系统原生长按选择菜单，文件与外链直接在正文里点按（iOS 上含链接的行保留为可点按文本，第一次点按即可打开预览）；原有提示词/回复/代码块复制入口保留。文件预览以覆盖对话的全屏页面打开，不再使用宿主底部浮窗（其下拉手势会打断滚动并把预览缩小）；点标题栏 ✕ 或 Android 返回键关闭。HTML 使用安全阅读器；Markdown/HTML/图片支持沉浸式阅读，图片可 5 倍缩放。图片预览上限 2 MB（附件图片 5 MB），工具产出的每个 `filePaths[]` 都形成独立文件块，预览不再跳去误导性的“打开工作区”。
- **过程与最终结果分层：** 当模型输出跨越工具调用，工具前过程显示在低强调的“中间过程”卡片，随后以带文字的分隔线引出“最终结果”。复制和引用只作用于最终结果；普通单段回复不增加额外结构。
- **按需渐进式用量与额度看板：** 仅在打开或手动刷新时拉取数据（无用量后台轮询），汇总 Paseo 提供商配额、可选本机 `usage-sources.json` API 预算（同时注册到 Paseo 原生用量源）及本机 VS Code 会话/模型/工作区统计。助手非零退出、硬超时或部分刷新失败均如实标为 `partial` / `error`，`401`/`302`、离线与过期缓存也不伪装成功，不伪造汇总且不提取浏览器 Cookie。
- **历史异常红标可确认消除：** 已结束的报错或中断回合可在列表或详情页标记“已知晓”以持久化消除红标，不删除聊天记录；同一对话后续发生新的错误，或处于需输入、卡顿等活跃待处理状态时仍会完整提醒。
- **手机端问答与工具确认：** 直接回答 `ask_user` / `inputRequest` 提问（单选、多选、文本、布尔、数值、计划审阅）并允许或拒绝工具调用。需要浏览器授权的 OAuth / MCP `toolAuthentication` 仍需在电脑端 VS Code 完成。
- **新建、图片、插队、排队与模型作用域：** 新建默认 MAI Code 2 / max；隐式 linked worktree 回到主工作区，仅显式选择才保留。新建一律先展示概览页再最终创建；排队及“排队修改”只点一次，插队和高风险/破坏性操作仍明确确认。`high_risk_only` 下普通追问发送保留原位二次点击。对话标题与每轮头部会显示已解析出的模型档位；追问动作沿用当前对话上轮有效模型/档位，即使 Agent Host 改写 turn ID 或不回显配置。两处编辑器均支持每条最多 6 个附件，来源为手机上传收件箱或工作区（≤5 MB 图片直接给模型，大图在电脑端压缩到 2048 px；其他文件以路径引用）。
- **草稿与断线恢复：** 可继续发送的追问和排队编辑正常恢复。新建草稿恢复提示只提供信息，破坏性的“清空”移到右上角 `⋯` 操作并需要确认，避免右侧提示按钮误导。已结束问题的回答草稿仍保留，但不再产生列表草稿徽标、不自动打开编辑器、也不常驻提示；可从详情“⋯ → 其他操作”按需复制或删除。主动离开会话后，自动移除原排队消息的找回提示会消失，用户主动移除的恢复项仍保留。relay 探活失败保留内存并重试；磁盘确认相同内容后清除误留的红色保存失败提示。
- **读取数据、权限与传输去向：** 插件作为非沙箱守护进程代码运行，读取本机 VS Code AHP 端点元数据（`connectionToken` 仅存内存）、本地只读 SQLite/JSONL 记录、本地桥接状态文件、可选 `delegatedRunsDir` 元数据，以及仅在打开或刷新用量看板时访问用户自行配置的 `usage-sources.json` 接口。对话内容仅经你自己的 Paseo 加密连接传输，无遥测；可选手机推送（卡顿/待输入及可选 `notifyOnComplete` 最终回复推送，自动抑制子阶段与中间轮次）仅发送脱敏的 `#短ID`（或用户自设非敏感别名）与简短状态词，不含原始标题、目录路径、正文或凭据。未携带阶段参数的独立外部脚本调用共享推送助手不受本插件抑制控制，且安装本插件不会捆绑个人辅助脚本。
