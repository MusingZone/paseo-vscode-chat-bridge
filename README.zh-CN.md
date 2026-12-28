# VS Code Chat Bridge — 在手机上继续你的 VS Code Copilot 对话

[![CI](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml/badge.svg)](https://github.com/MusingZone/paseo-vscode-chat-bridge/actions/workflows/ci.yml)
[![Release](https://img.shields.io/github/v/release/MusingZone/paseo-vscode-chat-bridge?include_prereleases)](https://github.com/MusingZone/paseo-vscode-chat-bridge/releases)
[![Paseo](https://img.shields.io/badge/Paseo-%E2%89%A50.17.4-4c8dff)](https://paseo.sh)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

[English](README.md) | **简体中文**

**在手机上查看、回答和发起 VS Code Copilot 对话。** VS Code Chat Bridge 是一个 [Paseo](https://paseo.sh) 插件（插件 ID `vscode-chat-bridge`，在中文版 Paseo 中显示为 **VS Code 对话**，英文版 Paseo 中显示为 **VS Code Chats**）：在 Paseo App 里列出电脑上 VS Code 正在进行的 Copilot 对话，一键回答 Agent 的提问、批准工具调用，也能新建对话。这些对话就在你电脑上的 VS Code 里运行，回到电脑前可以直接接着聊。附带的零依赖 `vsc` 命令行在任何终端里提供同样的功能。

- **就是 VS Code 自己的对话**：所有对话照常加载工作区 Hooks、Skills、自定义指令与 MCP 工具，不是独立沙盒。
- **专为手机单手操作打磨**：「需输入」仍优先，「已星标」只作为顶部筛选项和行内标记，不再把星标会话挤到“全部”列表顶部；断线失败草稿会在订阅恢复后重试，两台设备同时改也会两份保留；中文拼音输入法不吞字，光标到输入框上下边缘会推动外层页面。
- **零额外端口**：电脑本机通过命名管道或 UNIX 套接字连接 VS Code，外部复用 Paseo 的端到端加密连接；可选手机推送仅发送脱敏的对话短 ID（或用户自设非敏感别名）与简短状态词，绝不发送原始对话标题、目录路径或正文内容。
- **自动任务**：可选的全局 **自动任务** 模块只读取宿主稳定快照，把“待主人处理”和任务健康分开；任何写操作都先展示准确内容，再用一次性确认、幂等请求、审计记录和后置状态回读。命令路径与凭据不会发到手机；Paseo 0.18+ 可直达具体条目，旧客户端仍保留终端兜底。

| 待处理优先的对话列表 | 手机端回答问题与工具确认 |
| :---: | :---: |
| <picture><img src="images/chat-list.png" alt="对话列表与置顶需输入横幅" width="340"></picture> | <picture><img src="images/input-approval.png" alt="手机端回答问题与工具调用确认" width="340"></picture> |

> **界面语言说明：** Paseo 导航入口（侧边栏、工作区标签页、命令中心、列表标题操作与插件设置页）已通过 Paseo 原生插件翻译自动适配简体中文（**VS Code 对话**、**用量与额度**、**VS Code 对话设置**）与英文（**VS Code Chats**、**Usage & Allowance**、**VS Code Chat Bridge**）。中文版 README 使用中文演示图，英文版 README 使用独立英文演示图；两套图片来自同一真实组件树与虚构数据（[`tools/render-screenshots.mjs`](tools/render-screenshots.mjs)），并会在生成时拒绝英文图片残留中文。插件内部分旧控件仍以简体中文为主，因此文档截图明确标注为语言化演示渲染，而非每个宿主语言的逐像素抓屏。外层手机边框只是示意，并非 Paseo 的实际界面。本项目与 Microsoft、GitHub 及 Paseo 官方无任何关联，也未获其背书。

## 快速开始

1. **安装并配对 Paseo**：在电脑和手机上安装 [Paseo](https://paseo.sh)（**≥ 0.17.4**；守护进程已在 **0.18.1** 实测，手机端建议使用当前 **0.18.2+**。电脑 App、daemon 与手机 App 应尽量保持同一稳定版本；0.18.2 包含多工作区重连与移动端冻结修复），完成配对并开启插件开关（Paseo → **Settings → Plugins → Enable plugins**，或在 `~/.paseo/config.json` 中设置 `"pluginsEnabled": true`）。
2. **保持电脑上 VS Code 打开**：在 **Windows、macOS 或 Linux** 电脑上打开桌面版 VS Code（**≥ 1.144**，已在 **1.147** 上实测；1.144 起内置 AHP v1.0 与 `code agent` 命令）并登录 GitHub Copilot。默认安装无需开启额外 VS Code 设置——在对话 Harness 选择器中保持默认的 **Copilot** 即可（仅在使用自定义 BYOK 模型端点时需开启 `"chat.agentHost.byokModels.enabled": true`），可在电脑终端运行 `code agent ps` 验证本地 Agent Host 已就绪（若使用独立 `vsc` 命令行，还需 Node.js **≥ 22.15**）。
3. **安装插件**：
   ```bash
   paseo plugin install github:MusingZone/paseo-vscode-chat-bridge
   paseo plugin ls   # 状态应显示为 "running"
   ```
   打开手机或电脑上的 Paseo 侧边栏，点击顶部的 **VS Code 对话**（英文版 Paseo 显示为 **VS Code Chats**）即可使用。
4. **开启 VS Code Agents 原生星标联动（可选）**：一次性打包并安装 [`vscode-pin-bridge/`](vscode-pin-bridge/README.md) 内的 companion 扩展，打开 VS Code **Agents** 窗口，在 **Customizations → Extensions** 中启用 **Paseo VS Code Chat Session Sync**。若未安装或未启用，星标会明确回退为 Paseo 本地状态，原生 pin 仍会被只读导入。删除对话不依赖 companion。

## 功能亮点

| 功能 | 你能获得什么 |
| --- | --- |
| **待处理优先与会话管理** | 需输入与真实运行中的会话优先；普通会话按最后一条真实用户/助手/回合事件排序，不再把 VS Code 后台 `resume`、`shutdown`、已读、托管插件或 Pin 元数据写回当作聊天更新，避免旧会话无故冲到顶部。长按会话参考邮件 App 的分层操作面板：已读/星标/重命名放在文字单行的紧凑动作格；归档、已阅异常、删除放在低调分组列表。普通点按对话就是打开，长按不再重复“打开对话”；删除在手机确认后直接调用原生 Agent Host 接口，并检查会话是否消失。VS Code 也可能清理关联的隔离工作区。Paseo 的“已星标”只作为筛选项和行内标记，不调整“全部”列表顺序，也不额外占用顶部分组。右滑切换已读/未读，左滑切换星标，并避开系统边缘返回手势区域。启用 companion 后，星标与 VS Code 原生 Pin 仍双向联动。 |
| **自动任务主人队列** | 全局 **自动任务 / Auto Tasks** 入口紧邻 **VS Code 对话**。数字徽标只统计等待主人处理的条目；任务、展示入口、手机推送和值守健康各自显示。宿主守护进程只通过只读 `auto-tasks-v1-json` 命令取稳定快照，再把有界脱敏投影发给手机。公开或破坏性动作必须经过条目详情、准确最终内容预览、一次性确认、持久化请求去重、追加式审计和权威后置状态回读；审查结论是 `merge_after_changes` 时合并始终禁用。 |
| **按字段搜索对话** | 输入关键词后默认进入 **标题**，并同时提供独立的 **工作区 / 模型** 范围；不再搜索 ID。**我的提问** 与 **模型回复** 是两个独立的按需索引范围，避免把用户提示词和助手答案混在一起；**全部** 汇总五类结果，并始终把标题/工作区/模型命中排在纯内容命中之前。结果行明确显示命中的字段，提问/回复还会显示匹配片段；模型回复索引排除子 agent 的 assistant 消息。范围按钮只在有搜索词时出现，触控高度保持 44px。 |
| **一键回答与审批** | 在手机上回答 Agent 的提问（单选、多选、自由文本、布尔、数值、计划审阅）并允许或拒绝工具调用。回答输入框获得焦点后会为操作行预留空间，并在键盘上方固定显示 **提交回答** 与收键盘动作，自定义回答无需先关键盘或滚回卡片底部。 |
| **大型与多聊天会话快加载** | 打开详情不再等待文件抽屉或完整目录/模型目录扫描。长会话会按 AHP `turnsNextCursor` 有界分页调用 `fetchTurns`，不会把宿主按字节返回的“首页 1 轮”误判为完整历史；重连时保留已加载轮次，仍有更早记录或分页失败会明确提示。SDK 兜底也会排除子 agent 事件，避免混入主 chat。超长工具历史先传紧凑摘要、一次只渲染一页工具记录，完整参数仅在展开时按需读取；`progressive-v2` 仍发送细粒度轮次/工具补丁。 |
| **回合计时与最近调用吞吐** | 输出中显示类似 `Working 8m 19s` 的绝对耗时。Agent Host 只会在单次模型调用完成后，通过 AHP `chat/usage` 上报输出 token 与 `vscode.modelCall.durationMs`；该调用仍在流式输出时没有增量 token 计数。因此速率会明确标为 **最近调用**，并与 VS Code 使用完全相同的公式：同一 `modelCall.outputTokens / durationMs`；绝不使用整轮聚合 token 或字符数估算。工具/后台保留耗时，等待输入不显示无法核实的等待时长，断线与只读回退冻结进度，完成后停止计时。 |
| **手机阅读与文件/HTML 预览** | Markdown 默认渲染。iOS 上的标题、段落、列表、引用、小字元数据、问题、工具详情、进度、已恢复草稿和选项说明使用由 `UITextView` 提供的只读文本输入；相邻普通段落会合并进同一个原生选区，长按后可以从一段拖到下一段，只复制选中的范围，而不再被段落边界或插件滑动捕获打断。Android/Web 保留原生可选文本。复杂宿主 Markdown 与表格使用系统原生的长按选择菜单；文件和外链直接在正文里点按（iOS 上含链接的行保留为可点按文本，第一次点按即可打开预览）。代码块、提示词、整条回复仍保留专用复制入口。同一轮同时包含工具前“中间过程”和工具后结论时，会自动分成低强调的过程卡片和带分隔线的“最终结果”，复制/引用只取最终结果。普通单段回复保持原布局。文件预览以覆盖对话的全屏页面打开，而不是可下拉收起的浮窗，长文档可以一口气拖到底，误触向下滑动也不会把预览缩小或关掉；点标题栏的 ✕ 或 Android 返回键关闭。手机竖屏沿用单屏导航；Paseo 固定宿主导航行承载本地化产品标题，平衡/精简模式删除插件内部重复标题行。设置内可持久化选择 A 平衡（默认）、B 极致精简、C 信息更全。短横屏追问键盘单独提供 **C 专注（默认）/ A 轻量压缩 / 当前原布局** 三档：C 在输入时隐藏插件自己的第二层头部与正文，输入框、模型、附件、发送、收键盘合并为键盘上方的一行；A 保留内容但压缩输入区；当前模式完全还原旧行为。竖屏与桌面不受影响。Paseo 0.17.4 固定渲染最外层 `ScreenHeader/CompactHeader`，插件无法移除该宿主标题行。预览标题栏及沉浸模式保留 44px 收起/展开侧栏按钮，HTML frame 在可用宽度变化时安全重建，避免旋转白边。`.html` 文件与代码块使用安全阅读器，Markdown/HTML/图片支持沉浸式阅读，图片可放大至 5 倍；“原样 / 阅读 / 源码”紧邻文件路径，不再独占一行。≤20 MiB 的本地图片会先校验文件签名，必要时在电脑端转换为手机兼容格式，最终 Base64 数据不超过 2 MiB；原生解码失败时显示可重试错误，不再留下空白。预览始终留在插件内，不再出现“打开工作区”或只会在电脑上启动浏览器的误导动作。 |
| **电脑文件与对话附件抽屉** | **电脑文件**同时加入侧边栏与 Command Center，可从手机访问电脑上任意可读路径。一个搜索/路径框会对完整服务端产物索引做模糊搜索，也可输入盘符、`~`、`%ENV%`、带引号路径、`file:///` 与 UNC 路径，并补全父目录子项。结果合并 `session-state/.../files`、模型变更清单、工具/编辑参数、助手消息文件引用以及活跃/归档会话，不再只查前几个会话或前 24 条提及；搜索先过滤再应用显示上限，因此较老、深层引用仍可找到。文件按实际修改时间倒序；电脑文件首屏渲染 80 条、对话抽屉首屏 50 条，并各自提供“显示更多”。抽屉搜索框从打开时就常驻，冷加载或服务端返回 0 条都不会卸载输入/收起键盘；面板会测量软键盘高度，把搜索框与可独立滚动的结果保留在键盘上方，紧凑状态隐藏非必要标题区；点空白先收起键盘而不是丢掉当前搜索，清除会原地清空并重新聚焦。搜索下方新增稳定顺序的 **全部/文档/数据/图片/代码/其他** 数量 chip，可与搜索叠加；排序一键切换“文档优先/最近修改”。查询在防抖后带着 `sessionUri/chatUri` 请求完整的该对话文件索引，因此 `md` / `html` 不受首屏 200 条限制；短关键词只匹配扩展名、完整词或词首，并保留 JPEG→image 别名，避免 `tsx.cmd` 冒充 Markdown。页面自动折叠 `v2` / `v3` / `v4` 等同名版本，持久化最近打开与置顶，并通过面包屑、常用根目录和分页浏览完整文件系统。对话详情增加 📎 计数与文件抽屉；共用阅读器支持刷新、置顶、版本切换保持模式，以及插件内全屏阅读和固定退出入口。识别出的代码文件复用 Paseo 自带的懒加载语法高亮，并可切回纯源码+行号。HTML 在运行时存在 `HtmlFrame` 时支持**原样**渲染，旧版 Paseo 自动回退为安全**阅读**。点击当前模式可选择原样、阅读或源码；原样模式使用可被网页自身样式覆盖的浅色默认画布，隔离框架不加载脚本和外部资源。 |
| **新建、图片、插队与确认** | 新建对话可用时默认 **MAI Code 2 / max**，追问、插队、排队、重试与编辑重发沿用该对话前一轮有效模型/档位。如果客户端暂时没拿到档位而发送了未明确变更的 `thinking: null`，服务端不会把它当作“改回模型默认”，而是从已发送轮次记录或 AHP 会话当前 `vscode.modelConfiguration` 的同模型配置中恢复；用户明确清档与跨模型回退仍发送 `null`。对话头部显示请求/会话档位时，会和宿主是否真实回显该轮执行档位分开表述。创建新对话时先进入简洁概览页，再点一次完成创建；“排队”与编辑排队项时的“排队修改”均只点一次，插队和破坏性操作仍明确确认。插队只向当前轮注入消息，无法切换模型或档位；与当前轮不一致或无法确认时会在发送前拒绝并保留草稿，换模型请用排队。AHP 无法原子地检查当前轮并发送，宿主换轮仍可能产生竞态。服务端声明 `high_risk_only` 时，普通追问发送仍保留原按钮二次轻点。新建与追问每条最多 6 个附件：来源可选“手机上传”（在任意 Paseo 智能体对话里发送过一次的照片/文件会进入电脑端 Paseo 收件箱）或“工作区”的图片与文档；≤5 MB 的图片直接给模型看，大图在电脑端自动压缩到 2048 px，其他文件以本机路径交给模型读取。隐式 linked worktree 会映射回主工作区，只有明确选择才保留。 |
| **模型选择与自动同步** | 每次打开模型选择器会直接重连 VS Code Agent Host 读取新的 AHP `agents[].models` 快照；应用回到前台时以 60 秒冷却刷新，模型选择器/设置页保持打开时每 24 小时再做一次兜底同步，设置页也可手动刷新。同步状态同时汇总 Copilot、Claude、Codex 等宿主 provider 的模型条目数与观测时间，不把历史 UI 缓存当作当前宿主目录。VS Code 的隐藏设置、最近使用和自定义提供方仍只读合并；最近使用只是快捷入口，每个最近模型仍以原目录顺序保留在对应 provider/分类里，不会从底部分类消失。平衡/精简模式把模型目录、屏蔽策略和“宿主未暴露档位”说明收进 44px 信息入口；平衡模式保留档位一行，精简模式只保留模型名，信息更全模式继续显示 ID 与完整档位说明。`blockedModels` 明确保留为不可选择/不可发送的策略边界。新发现且匹配屏蔽规则的模型会在只读同步说明中明确显示“被本机策略隐藏”，不会悄悄启用。消息获接受后记住档位；路由模型可见时，匹配的独立路由档位入口合并；已有对话、恢复草稿、已配置默认模型和 CLI ID 不会迁移。 |
| **断线与启动** | Agent Host 断开时，Windows 电脑可从对话列表点击 **启动 VS Code**，启动期间自动重试连接。已失效的命名管道会被跳过，探测不会打开管道。 |
| **路由与优惠** | 追问继承用户选择的模型和档位，不再误继承 Fusion 实际路由到的模型；页脚精简显示所选路由，详情中显示已知的实际模型。一轮涉及多个模型时，已上报 credits 是整轮合计而非单模型费用；未上报时保持未知。已知 Copilot 活动会在页脚显示紧凑标记，点开可查看官方条件和日期。是否适用、是否叠加及最终账单仍以 GitHub 为准，已上报的 credits 不会再次打折；自定义端点和无法确认处于活动期的回合不显示标记。 |
| **用量与额度看板** | 默认按需读取，并仅对显式开启 `backgroundRefresh` 的本机快照做 TTL 后台刷新；Copilot 保持首位，每卡区分“本地刷新时间”和真实“数据截至”。Gemini 将 Tokens 美元估算、CLI 结构化额度、真实限额拒绝分别呈现；团队预算与 Copilot 人均按统一尺度画柱，首屏不再额外标 `Copa`。 |
| **草稿可读与双份保留** | 可继续发送的追问与排队编辑会正常恢复。普通发送、插队或排队已经被宿主接受后，会把同一条提示从已打开的输入框、内存镜像和磁盘版本一起清掉；即使点按钮时输入框先失焦也不会留下已发送幽灵草稿，而真正的新编辑和正在组合的中文输入仍会保留。新建草稿恢复提示只用于说明状态，清空操作移入右上角 `⋯` 并二次确认，避免右侧按钮被误当作继续操作。已结束问题的回答草稿继续完整保存，但不再自动打开编辑器、显示列表草稿徽标或常驻提示条；需要时从详情 **⋯ → 其他操作** 找回、复制或删除。回执丢失时保留内存；磁盘已确认相同内容后，旧的红色“保存失败”提示自动消除。 |
| **回合健康、历史已阅与脱敏推送** | 自动区分正常工具、异步脚本、后台委派与真正卡死；会话一进入“等待你回答”，即使你正在看别的对话/页面也会立刻推送并显示“是否切换过去”的应用内提示。推送仅含 `VS Code · #短ID`（或用户别名）与简短状态，不泄露标题、正文或路径。 |
| **零依赖 `vsc` 命令行** | 纯 Node.js 内置模块实现（`cli/vsc.mjs`），自动适配手机窄屏终端与中文宽字符对齐，支持 `--json` 供脚本和 AI 助手调用。`vsc new` 默认把 linked worktree 映射回主工作区；只有明确需要隔离目录时才传 `--allow-worktree`。 |

| 流式对话详情与委派进度 | 防丢草稿的新建对话界面 |
| :---: | :---: |
| <picture><img src="images/chat-detail.png" alt="对话详情、Markdown 表格、Credits 与只读委派任务面板" width="340"></picture> | <picture><img src="images/new-chat.png" alt="防丢草稿的新建对话界面" width="340"></picture> |

## 工作原理

<picture><img src="images/architecture.zh-CN.svg" alt="VS Code Chat Bridge 中文架构与数据流" width="100%"></picture>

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
paseo plugin install github:MusingZone/paseo-vscode-chat-bridge --ref v0.6.1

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
| `defaultModel` / `VSC_DEFAULT_MODEL` | 自动（可用时为 `mai-code-2`） | **新建对话**的产品默认模型（可通过 `vsc config set-model <id>` 或 Paseo 设置页覆盖）；MAI 不可用时安全回退宿主默认。已有对话追问独立沿用各自上次有效模型。 |
| `blockedModels` / `VSC_BLOCKED_MODELS` | `[]` | 不允许使用的模型 ID、名称片段或 `^前缀` 规则（不区分大小写），`vsc` 和对话输入界面都会拒绝（`vsc config set-blocked-models <p1,p2\|off>`）。 |
| `defaultThinking` | MAI 使用 `max`；其他模型跟随原生默认 | 模型支持时使用的默认档位（`vsc config set-thinking <level\|off>`）。界面优先使用该模型有效的记忆档位；命令行仍使用配置默认值。 |
| `notifyOnStall` | `true` | 仅控制配置 `pushScript` 后的“对话卡顿”提醒；“等待输入”独立运行且优先级更高，不受这个开关影响。 |
| `notifyOnComplete` | `false` | 可选开启：在关注的对话最终完整回复结束时发送一次脱敏推送（自动抑制子代理/阶段会话及仍有后台任务的中间轮次）。 |
| `pushScript` / `VSC_PUSH_SCRIPT` | 未设置（自动检查状态目录） | 可选本机推送辅助脚本路径（`vsc config set-push-script <path\|auto\|off>`）。未配置或设为 `"off"` 时推送会明确记录为 skipped。 |
| `VSC_PUSH_HEALTH_SUPPORTED` | 未设置 | 仅当自定义 helper 明确实现了**只读** `--health` JSON 合约时设为 `"1"`。设置页不会对未知 helper 调用 `--health`，避免把一次健康探测误当成真实推送发送。 |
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

- **调用约定**：`helper [--prefix P] [--show-file PATH] [--data-json JSON] [--fallback-terminal] -- "对话 #<shortId> — <状态>"`。含会话 URI 的推送会把标题前缀自动扩展为 `【VS Code · #<shortId>】`（或保留用户已设置的非敏感别名），所以手机锁屏标题与正文都能和列表/详情页同一短 ID 对应；原始对话标题与工作区路径不会传给推送通道。
- **返回约定**：发送成功时在标准输出最后一行输出 `pushed` 并以退出码 `0` 结束（离线入队可输出 `queued`）。
- **重载恢复与健康诊断**：插件进程内注意力订阅只持久化 `running / completion-pending` 会话状态，重载后可重新挂上会自行停止的 watchdog；最终回复若在断线期间完成也能补偿检查，无需额外 daemon 或计划任务。已投递/排队通知键同样跨重载持久化，避免重复。Agent Host 恢复时产生的空 `cancelled` 请求占位若没有用户轮次、回复、推理、工具或错误，不再被误报成“会话中断”；真实取消/错误仍会提醒。带 session 的 Expo 推送使用稳定哈希 `collapseId`，iOS 会替换同一对话的旧状态通知，不同对话互不覆盖。设置页只对显式声明只读健康合约标记的 helper 调用 `--health`，并显示待补发、token/设备订阅过期、手机/Paseo 插件通知偏好、Expo 回执，以及明确边界：推送服务回执不等于 iPhone 实际显示了通知。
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

- 外部源默认只在打开页面或点击手动刷新时请求；只有 `card_file` 显式配置 `backgroundRefresh: true` 才会做 TTL 后台刷新。请求支持系统根证书与 `keyFile` / `keyEnv` 鉴权，不记录凭据，不提取浏览器 Cookie，也不自动登录交互式 SSO。
- **`card_file`（本机助手快照）**：`generatedAt` 是本机快照时间，`observedAt` 是上游业务截止时间。`refreshAfterSeconds` 定义正常 TTL；若配置 `exhaustedRefreshAfterSeconds`，Antigravity-aware 来源在真实周额度“已用尽”但尚未重置时会自动降频，下一次探针不会晚于真实重置时刻。显式开启 `backgroundRefresh: true` 后，现有 Paseo 插件进程会静默执行，具备单飞锁、缓存失效、外部占锁处理和指数退避，不需要新增计划任务或常驻进程。`refreshWaitMs` 默认 5000、硬上限 8000；退出码 `75` 按“忙碌/同步中”处理。卡片支持 `order`、`absorbProviders` 与 `breakdown.collapsedRows`。
- **卡片顺序**：任意数据源或快照卡片可设置数字 `order`，按升序排列；未设置的卡片排在其后并保持原有相对顺序。
- **Antigravity 用量与额度**：Tokens 的美元只是太平洋时间“6 个完整日 + 今日”的滚动估算，不能除以 `$50` 画成 CLI 额度条；若超过参考值，只显示“估算风险”。CLI 结构化 `agy usage --json` 有剩余额时才画真实百分比；当前账号若没有摘要，会明确显示该状态，并继续以真实 `resets in …` 限额拒绝确认“已用尽/重置时刻”。重置时刻过后会保持“等待真实成功请求或探针确认”，不会自动宣称额度已恢复。探针只做非 LLM 查询，不会为测额度额外发模型请求。
- **Copilot 与团队口径**：Copilot 顶栏数据以 Tokens cap 与 Copa `summary.total_gross` 交叉核验，两者都属于 GitHub 实际出账；门户的 date-only 截止日按太平洋业务日比较，上海时间过午夜不会误报“上游晚一天”。团队先显示 Copa 本月实际花费 / 有贡献记录用户，再单列 Tokens 多工具预算账本；预算账本包含席位与其他工具，不是 Copilot Spending Cap 的实时余额。标识统一为“直属团队 / 上级组织”，并保留贡献者人数与来源。
- **用量卡片层级**：顺序固定为 Copilot → Gemini → 团队 → 其他网关。额度、预计/观测重置等关键决策信息保留在显眼位置；来源截止、更新延迟、30 天请求/token、席位等次要元数据统一收进底部说明。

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
vsc ls --archived                           # 仅显示已归档对话
vsc show 1 -n 5                             # 查看状态、待确认项与最近 5 轮对话
vsc tail a1b2c3d4                           # 实时输出事件流，Ctrl+C 退出
vsc wait 1 --push                           # 等待回合结束或请求输入并发送推送

# 已读状态、回答问题与审批工具调用
vsc read 1                                  # 将对话标为已读（同步至 VS Code）
vsc unread 1                                # 将对话标为未读
vsc rename 1 --title "发布前排查"          # 原生重命名并同步 VS Code
vsc pin 1                                   # Paseo 星标 + VS Code Agents 原生 Pin
vsc archive 1                               # 原生归档并同步 VS Code
vsc unarchive 1                             # 从归档恢复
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
- **`--json`** 在 `ls`、`show`、`wait`、`read`、`unread`、`rename`、`pin`、`unpin`、`archive`、`unarchive`、`answer`、`approve`、`deny`、`stop`、`new`、`send`、`queue`、`models`、`folders` 上输出结构化 JSON，推荐脚本和 AI 助手使用。
- **`--width N`** 覆盖终端显示宽度（`< 72` 列采用双行手机排版；`≥ 72` 列采用对齐表格）。`NO_COLOR=1` 关闭颜色。
- **退出码**：`0` 正常完成 · `1` 参数、连接或回合错误 · `2` 需要人工输入 · `124` `wait` 超时 · `130` 用户中断（`Ctrl+C`）。

</details>

## 隐私与安全

- **无遥测、无额外常驻进程。** 插件本身不连接任何自有服务器。已挂载的实时列表/详情离开页面即停止；仅保留一个有界、事件驱动的进程内注意力订阅与会自行停止的逐会话 watchdog 来做通知恢复，不增加 daemon 或计划任务。手机与电脑之间走 Paseo 的端到端加密连接（局域网直连或经 Paseo 中继）。可选的手机推送通过你自行配置的 `pushScript`（如 Expo/APNs/FCM）发送，内容仅包含脱敏的 `#短ID`（或用户自设非敏感别名）、简短状态词与白名单路由 ID，绝不包含原始对话标题、目录路径、正文或凭据。
- **本机凭据仅驻留内存、绝不提取浏览器 Cookie。** VS Code 的 `connectionToken` 只保存在进程内存中，诊断输出前一律脱敏。可选 `usage-sources.json` 仅在打开或刷新看板时使用你配置的 `keyFile`/`keyEnv` 鉴权，不读取浏览器 Cookie 也不模拟 SSO 登录。
- **本地记录严格只读与受限文件预览。** `agent-host.db`、`events.jsonl` 与可选 `delegatedRunsDir` 均以只读方式读取；文件预览现在与“电脑文件”一致，支持用户明确点开的工作区外文件或目录。对话正文仅提到目录不会自动扩大授权，只会允许所提到的精确文件；显式目录浏览会隐藏敏感子项和越出该目录的符号链接，仍阻止 UNC 共享、Windows 设备路径。文本/源码文件预览上限提升到 10 MB，手机端仍按有界行数/字节分页。
- **“电脑文件”只读但全局可访问。** 独立的电脑文件 RPC 允许守护进程账号可读的本地或 UNC 路径，不设置人为 allow-root；仅拒绝 Windows 设备命名空间，并保留二进制/大小上限与超时等技术保护。疑似凭据/密钥文件不会被隐藏或直接读取，必须在阅读器确认“显示”后服务端才会取内容；原有对话内 `vsc.file.preview` 的作用域策略不变。
- **安全 Markdown 净化与 CI 隐私扫描。** 预览前在线性时间内剥离原始 HTML、外链追踪图片与危险协议，每次 CI 自动运行 [`tools/privacy-scan.mjs`](tools/privacy-scan.mjs)。

完整安全边界说明见 [SECURITY.md](SECURITY.md)（英文）。

## 常见问题

| 现象 | 原因与处理 |
| --- | --- |
| 提示 `"VS Code agent host is not running"` | 电脑上未打开桌面版 VS Code，或未登录 GitHub Copilot。请在电脑上打开 VS Code、登录 Copilot，并用 `code agent ps` 验证。 |
| 提示 `"Unsupported agent host protocol version …"` | VS Code 更新后协议版本超出了 `1.2.x`。只读命令（`ls`、`show`、`tail`、`wait`）仍可通过回退继续使用；请运行 `npm run contract` 并更新插件。 |
| 手机 Paseo 看不到「VS Code 对话」入口 | 确认电脑上 `paseo plugin ls` 状态为 `running`（`~/.paseo/config.json` 中已开启 `"pluginsEnabled": true`），并将手机 Paseo 升级至 **≥ 0.17.4**（推荐 **0.18.0+**）。 |
| 点击手机推送打开了终端而不是对话详情 | 手机上的 Paseo 版本为 `0.17.x`，会改为打开一个终端显示操作指引。升级手机 Paseo 至 **0.18.0+** 即可直达对应对话。 |
| 出现 `Liveness check timed out (15000ms)`、消息/草稿暂时发不出去 | 先比较手机 App、电脑 App 与 daemon 是否为同一稳定版本（推荐全部升到 0.18.2+）；让 Paseo 自动重连后，插件会保留草稿并在实时订阅恢复后重试。插件日志会额外记录超过 1 秒的慢 RPC 与超过 500 ms 的事件循环延迟。仍需复现时，可选择性在本机 VS Code 启用 `"chat.agentHost.ahpJsonlLoggingEnabled": true`，重启 VS Code 并重现；该日志只保存在本机，但可能包含对话协议元数据。 |
| Windows 终端中文乱码 | 请直接运行 `node cli/vsc.mjs ...`，避免把输出通过未配置 UTF-8 的旧版 Windows PowerShell 5.1 管道转发。 |
| 本地修改代码后界面没变化 | 运行 `npm run typecheck` 后执行 `paseo plugin reload vscode-chat-bridge`。 |

<details>
<summary><b>限制与已知问题</b></summary>

- **电脑上的 VS Code 需保持运行（Windows 可选静默后台宿主）**：Windows 上关闭最后一个 VS Code 窗口时，Electron 会触发 `window-all-closed` 退出整个进程并终止内置 Agent Host。如需像 Paseo 一样关闭全部可见窗口后仍保持后台任务继续运行并在重开窗口时无缝续接，可使用 [`tools/vscode-bg-host.ps1`](tools/vscode-bg-host.ps1) 与无黑框包装脚本 [`tools/Start-VSCodeBgHost.vbs`](tools/Start-VSCodeBgHost.vbs)（隐藏锚点会打开独立空目录避免被默认目录打开复用；建议在 VS Code 设置中同时开启 `"window.openFilesInNewWindow": "on"` 与 `"window.openFoldersInNewWindow": "on"`，且在 0 个可见窗口时通过 `-Action open` 或 `code -n` 重开前台窗口）。与 Paseo 独立 Node 守护进程不同，该方案仍需常驻一份 VS Code 进程，以管理员权限运行的 VS Code 需要同权限调用助手，且执行 `File -> Exit`（`Ctrl+Q`）或重启系统会退出。
- **实体 iPhone 真机验证状态**：`v0.5.0` 界面组件、用量看板、紧凑操作面板与滑动手势已通过自动化 React Test Renderer 测试与本机 Paseo `0.18.2` 守护进程实测；升级后请在实体 iPhone 上验收原生触感、手势阈值、输入法与点击推送直达行为。
- **用量看板鉴权与 SSO 边界**：`usage-sources.json` 中配置的外部数据源需要有效的本机令牌（`keyFile`/`keyEnv`）；返回 HTTP `401`（`expired_auth`）的接口需要用户重新认证或刷新令牌，受浏览器交互式 SSO 保护的门户（`302` 重定向或 HTML 登录页，`sso_required`）无法自动读取，因为插件有意不提取浏览器 Cookie 也不模拟 SSO 登录。
- **多模型路由（Copilot `auto` / Fusion）与 `blockedModels`**：AHP 1.2.0 未向多模型路由（如 Copilot `auto` / Fusion）提供按请求排除特定模型的客户端参数，因此经由 Fusion 路由无法保证排除受禁模型；若需严格排除特定模型，请在 `blockedModels` 中保持屏蔽路由规则（如 `^auto`）。
- **独立外部推送调用方边界**：本插件内部会自动抑制中间阶段与子代理推送，但若独立外部脚本直接调用共享本机推送脚本且未传阶段参数，本插件无法保证抑制其中间通知。
- **不包含外部个人辅助脚本**：安装或更新 GitHub 插件发布包不会安装个人推送脚本或外部委派任务编排工具，这些仍属于仓库之外的可选本机自管工具。
- **交互式 OAuth / MCP 登录（`toolAuthentication`）**：需要打开浏览器授权的 MCP 登录仍需在电脑上的 VS Code 内完成。
- **Paseo 原生功能对齐边界（Paseo 0.18.1 / AHP 1.2.0）**：Paseo 插件 SDK 暂未向插件开放 `openFile` 跳转接口与 `<Markdown onLinkPress>`，因此文件链接由插件自有预览弹窗（`vsc.file.preview`）承载；对话分叉（`forkMenu`）、Mermaid 图表、语音输入与发送图片附件受限于 AHP 1.2.0 协议或插件 SDK 未开放对应能力，暂无法在插件内原生实现。
- **原生 Agents 会话联动**：AHP 1.2 没有 pin mutation，Pin 仍由可选的 [`vscode-pin-bridge/`](vscode-pin-bridge/) companion 同步；不可用时星标保存在本机 `ui-state.json`。删除则在手机确认后直接调用 AHP 1.2 `disposeSession`，先核对精确会话及所有子聊天是否仍在运行；宿主也可能清理关联的隔离工作区。状态检查和删除并非原子操作；如果回执丢失或列表无法核实，界面会提示结果未确认，请先刷新检查再决定是否重试。旧版桥仍可使用 companion 的电脑端确认流程。任何进程都不会直接写 `state.vscdb`。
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
