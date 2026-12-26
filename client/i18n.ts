import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

export const bridgeMessages = defineTranslations({
  resources: {
    en: {
      app: {
        title: "VS Code Chats",
        settingsTitle: "VS Code Chat Bridge",
        usageTitle: "Usage & Allowance",
        filesTitle: "PC Files",
      },
      commands: {
        openChats: "Open VS Code Chats",
        newChat: "New VS Code Chat",
        openPanel: "Open VS Code Chats in Tab",
        openSettings: "VS Code Chat Bridge Settings",
        openUsage: "Open Usage & Allowance Dashboard",
        openUsagePanel: "Open Usage & Allowance in Tab",
        openFiles: "Open PC Files",
      },
      list: {
        settingsLabel: "Settings",
        settingsA11y: "Open VS Code Chat Bridge Settings",
        usageLabel: "Usage",
        usageA11y: "Open Usage & Allowance Dashboard",
        searchPlaceholderFull: "Search title, workspace, model, prompt or reply…",
        searchPlaceholderCompact: "Search by scope…",
        searchPlaceholderShort: "Search…",
        searchScopeTitle: "Title",
        searchScopeWorkspace: "Workspace",
        searchScopeModel: "Model",
        searchScopePrompt: "My prompts",
        searchScopeReply: "Model replies",
        searchScopeAll: "All",
        filterUnread: "Unread ({{count}})",
        unreadBadge: "Unread",
        markRead: "Mark as read",
        markUnread: "Mark as unread",
        markedReadToast: "Marked conversation as read",
        markedUnreadToast: "Marked conversation as unread",
      },
      detail: {
        emptyTitle: "Choose a VS Code chat",
        emptyBody:
          "Select a chat from the list to view Markdown, tool calls, questions, and live replies, or start a native VS Code chat.",
        emptyContinueDraft: "Continue draft",
        emptyStartNew: "New VS Code chat",
        markRead: "Mark read",
        markUnread: "Mark unread",
        unreadBadge: "Unread",
        aliasButton: "Push alias",
        aliasTitle: "Privacy-safe phone push alias",
        aliasHint:
          "Phone pushes never send raw conversation titles to Expo/Apple/Google. Set an optional non-sensitive short alias (<= 28 chars), or leave blank to show only #shortId.",
        aliasPlaceholder: "Non-sensitive alias (optional)",
        aliasSave: "Save alias",
        aliasClear: "Clear",
        filesButton: "Files ({{count}})",
        filesSheetTitle: "Files in this chat",
      },
      modelCatalog: {
        note:
          "Models synced {{observedAt}} · {{providerCount}} providers / {{advertisedCount}} advertised entries. {{policyBlockedCount}} hidden by local policy{{blockedExamples}}. Refreshes on reopen, foreground resume, and once daily.",
        blockedExamples: "; examples: {{examples}}",
        compact:
          "{{advertisedCount}} advertised models · {{providerCount}} providers · {{policyBlockedCount}} hidden locally",
        chip: "Synced · {{advertisedCount}} models",
        infoChip: "Model info",
        detailsLabel: "Model catalog sync details",
      },
      files: {
        title: "PC Files",
        searchPlaceholder: "Search recent files, or enter a PC path",
        searchInChat: "Search this chat's files",
        pinned: "Pinned",
        recentOpened: "Recently opened",
        recentOutput: "Recent outputs · by chat",
        browse: "Browse",
        matches: "Matching files",
        openPath: "Open {{path}}",
        enterPath: "Enter {{path}}",
        empty: "No readable files were found yet.",
        searchEmpty: "No files match that name, path, extension, or source chat.",
        offline: "Agent Host offline; local session outputs are still available.",
        loading: "Reading files…",
        refresh: "Refresh",
        showMore: "Show more",
        kindAll: "All",
        kindDocument: "Documents",
        kindData: "Data",
        kindImage: "Images",
        kindCode: "Code",
        kindOther: "Other",
        sortDocumentFirst: "Documents first",
        sortRecent: "Recently modified",
        sortToggle: "Change file sort",
        previewMode: "Preview mode",
        modeOriginal: "Original",
        modeReading: "Reading",
        modeSource: "Source",
        originalError: "Original preview: {{message}}",
        enterFullscreen: "Enter immersive reading",
        exitFullscreen: "Exit immersive reading",
        folderEmpty: "This folder is empty",
        pathNotFound: "Path not found",
        accessDenied: "Cannot access this path",
        sensitiveBadge: "Credentials",
        directoryCap: "Showing a capped subset of this large folder",
        versionLatest: "latest",
      },
      settings: {
        hostConnected: "Connected to VS Code Agent Host ({{provider}})",
        hostOffline: "VS Code Agent Host offline: {{error}}",
        sectionNewChat: "New Chat Defaults",
        sectionFollowUp: "Existing Conversation Follow-Ups",
        sectionAppearance: "Interface Density & Landscape",
        sectionSafety: "Model Safety & Policy",
        sectionNotifications: "Notifications",
        defaultModelLabel: "Default model (new chats)",
        defaultModelHint:
          "Applies only to new chats. Auto uses MAI Code 2 when available, then safely falls back to the host default.",
        defaultModelAutoWithValue: "Auto — Effective default ({{model}})",
        defaultModelAutoPlain: "Auto — Effective default",
        defaultModelUnavailable: "Saved default \"{{model}}\" is currently unavailable on VS Code.",
        defaultModelBlocked: "Saved default \"{{model}}\" is blocked by your active blockedModels rules.",
        defaultModelEnvHint: "When Auto is selected, environment variable VSC_DEFAULT_MODEL={{model}} is used.",
        defaultThinkingLabel: "Default reasoning tier (new chats)",
        defaultThinkingHint:
          "Applies only to new chats. Automatic keeps MAI Code 2 on max when supported, otherwise uses the model's native tier.",
        defaultThinkingNativeWithValue: "Automatic tier ({{tier}})",
        defaultThinkingNativePlain: "Automatic tier",
        defaultThinkingUnsupported:
          "Selected model does not advertise configurable reasoning tiers on VS Code.",
        resetDefaultLabel: "Reset new-chat default",
        resetDefaultHint:
          "Clear explicit overrides and restore automatic selection (MAI Code 2 / max when supported; environment overrides and host fallback still apply).",
        resetDefaultAction: "Restore automatic default",
        followUpScopeLabel: "Per-conversation inheritance",
        followUpScopeHint:
          "Follow-up messages default to the model and reasoning tier last used in that specific conversation when exposed by VS Code. Changing a model or tier inside one chat applies only to that send/draft and never leaks to other conversations or changes New Chat defaults.",
        followUpFallbackLabel: "Unavailable model or unexposed tier",
        followUpFallbackHint:
          "If a conversation's previous model is unavailable or blocked, the composer falls back cleanly with an explicit notice. If VS Code does not expose the previous tier, the composer uses the model's native default without claiming a tier was used.",
        mobileDensityLabel: "Mobile information density",
        mobileDensityHint:
          "Applies to the chat list, model pickers, and Usage dashboard. Balanced is recommended; all three modes retain 44 px touch targets.",
        mobileDensityBalanced: "A · Balanced (recommended)",
        mobileDensityCompact: "B · Compact",
        mobileDensityConservative: "C · More detail",
        landscapeKeyboardLabel: "Short landscape keyboard layout",
        landscapeKeyboardHint:
          "Applies only when a follow-up editor has focus on short landscape screens. Portrait and desktop layouts are unchanged.",
        landscapeKeyboardFocus: "C · Focused composer (recommended)",
        landscapeKeyboardCompact: "A · Compact inline",
        landscapeKeyboardLegacy: "Current · Keep legacy layout",
        blockedModelsLabel: "Blocked model patterns",
        blockedModelsHint:
          "Comma-separated substrings or ^prefix rules (case-insensitive), enforced in both Paseo and vsc CLI. Example: preview-model, ^auto",
        blockedModelsPlaceholder: "preview-model, ^auto",
        blockedModelsEnvNotice:
          "VSC_BLOCKED_MODELS environment variable is currently overriding config.json ({{rules}}).",
        notifyOnStallLabel: "Stall watchdog alerts",
        notifyOnStallHint:
          "Send privacy-safe alerts when a turn stalls. Waiting-for-input alerts stay mandatory and are sent immediately, even when this stall switch is off.",
        notifyOnCompleteLabel: "Final-answer completion push",
        notifyOnCompleteHint:
          "Notify once when a watched prompt's final answer completes (never for intermediate subagent/helper stages).",
        desktopNotifyLabel: "Paseo desktop/web notifications",
        desktopNotifyHint:
          "Opt-in Paseo 0.18+ server notifications. Leave off if using pushScript to avoid duplicate mobile pushes while away.",
        pushStatusLabel: "Phone push helper (pushScript)",
        pushStatusCustom: "Configured (custom helper script in config.json)",
        pushStatusAuto: "Auto-detect in local state directory",
        pushStatusOff: "Disabled (off)",
        pushStatusHint:
          "Managed in local config.json via `vsc config set-push-script`. Saving settings here never modifies your pushScript path.",
        pushHealthLabel: "Phone delivery health",
        pushHealthHealthy: "Healthy: {{tokens}} token(s), no queued retries{{last}}.",
        pushHealthExpired:
          "The phone subscription is stale or expired ({{expires}}). Open Paseo on the phone once to refresh it.",
        pushHealthRegistrationUnknown:
          "Paseo has no current live device subscription or cannot verify its expiry. Open Paseo on the phone once to refresh registration.",
        pushHealthNoToken:
          "No phone token is registered. Open Paseo on the phone and reconnect to this host.",
        pushHealthPending:
          "{{count}} notification(s) are still queued for retry.",
        pushHealthRecentFailure: "The most recent push-helper attempt failed. Check the probe status before relying on delivery.",
        pushHealthPreferences:
          "Phone notification permission or the Paseo/plugin notification preference is disabled or muted.",
        pushHealthPreferencesUnknown:
          "Paseo did not report current phone notification preferences. Open Paseo on the phone to refresh registration before relying on delivery.",
        pushHealthReceiptPending:
          "The latest Expo push receipt is still pending; transport delivery is not yet confirmed.",
        pushHealthProbeFailed:
          "The local push helper could not be probed. Check the pushScript configuration and Paseo daemon.",
        pushHealthProbeUnsupported:
          "This custom push helper does not declare a read-only --health probe, so Settings will not invoke it.",
        pushHealthDisabled: "Phone push is disabled in this process or local configuration.",
        pushHealthDisplayBoundary:
          "An Expo/APNs receipt proves transport acceptance, not that the iPhone displayed it; Focus, notification settings, and physical delivery remain a phone-side final check.",
        saveLabel: "Save changes",
        saveHint:
          "Persists model/notification options to config.json shared with the `vsc` CLI, and interface density to local ui-state.json.",
        saveAction: "Save settings",
        savingAction: "Saving…",
        savedToast: "Saved VS Code Chat Bridge settings",
        refreshLabel: "Refresh host catalog",
        refreshHint: "Re-query live available models and tiers from VS Code.",
        refreshAction: "Refresh",
        catalogStatusLabel: "Automatic model catalog sync",
        validationBlockedDefault:
          "Cannot save: default model \"{{model}}\" matches a blockedModels rule.",
        validationUnsupportedTier:
          "Cannot save: tier \"{{tier}}\" is not supported by \"{{model}}\".",
        loadError: "Failed to load settings: {{error}}",
        retryAction: "Retry",
      },
    },
    zh: {
      app: {
        title: "VS Code 对话",
        settingsTitle: "VS Code 对话设置",
        usageTitle: "用量与额度",
        filesTitle: "电脑文件",
      },
      commands: {
        openChats: "打开 VS Code 对话",
        newChat: "新建 VS Code 对话",
        openPanel: "在标签页打开 VS Code 对话",
        openSettings: "打开 VS Code 对话设置",
        openUsage: "打开用量与额度看板",
        openUsagePanel: "在标签页打开用量与额度看板",
        openFiles: "打开电脑文件",
      },
      list: {
        settingsLabel: "设置",
        settingsA11y: "打开 VS Code 对话设置",
        usageLabel: "用量",
        usageA11y: "打开用量与额度看板",
        searchPlaceholderFull: "搜索标题、工作区、模型、我的提问或模型回复…",
        searchPlaceholderCompact: "按范围搜索…",
        searchPlaceholderShort: "搜索…",
        searchScopeTitle: "标题",
        searchScopeWorkspace: "工作区",
        searchScopeModel: "模型",
        searchScopePrompt: "我的提问",
        searchScopeReply: "模型回复",
        searchScopeAll: "全部",
        filterUnread: "未读 ({{count}})",
        unreadBadge: "未读",
        markRead: "标为已读",
        markUnread: "标为未读",
        markedReadToast: "已标为已读",
        markedUnreadToast: "已标为未读",
      },
      detail: {
        emptyTitle: "选择一个 VS Code 对话",
        emptyBody:
          "从左侧列表点选对话，查看 Markdown 预览、工具调用、待回答问题与实时回复，或直接发起一个原生 VS Code 对话。",
        emptyContinueDraft: "继续新建草稿",
        emptyStartNew: "新建 VS Code 对话",
        markRead: "标为已读",
        markUnread: "标为未读",
        unreadBadge: "未读",
        aliasButton: "推送别名",
        aliasTitle: "手机推送脱敏别名",
        aliasHint:
          "为保护隐私，第三方推送通道（Expo/Apple/Google）绝不发送原始对话标题或目录名。可设置不含敏感信息的简短代号，留空则仅显示对话短 ID。",
        aliasPlaceholder: "输入非敏感代号（留空则仅显示 #短ID）",
        aliasSave: "保存别名",
        aliasClear: "清除",
        filesButton: "文件 ({{count}})",
        filesSheetTitle: "本对话的文件",
      },
      modelCatalog: {
        note:
          "模型目录已于 {{observedAt}} 同步 · {{providerCount}} 个 provider / {{advertisedCount}} 条宿主模型。{{policyBlockedCount}} 条被本机策略隐藏{{blockedExamples}}；打开、回到前台及每日都会刷新。",
        blockedExamples: "，例如 {{examples}}",
        compact:
          "{{advertisedCount}} 个模型 · {{providerCount}} 个 provider · 本机隐藏 {{policyBlockedCount}} 个",
        chip: "已同步 · {{advertisedCount}} 个",
        infoChip: "模型说明",
        detailsLabel: "查看模型目录同步详情",
      },
      files: {
        title: "电脑文件",
        searchPlaceholder: "搜索最近文件，或输入电脑路径",
        searchInChat: "搜索本对话文件",
        pinned: "置顶",
        recentOpened: "最近打开",
        recentOutput: "最近产出 · 按对话分组",
        browse: "浏览",
        matches: "匹配的文件",
        openPath: "打开 {{path}}",
        enterPath: "进入 {{path}}",
        empty: "暂时没有可读取的文件。",
        searchEmpty: "没有匹配的文件名、路径、扩展名或来源对话。",
        offline: "Agent Host 当前离线；仍可浏览本机已保存产出。",
        loading: "正在读取文件…",
        refresh: "刷新",
        showMore: "显示更多",
        kindAll: "全部",
        kindDocument: "文档",
        kindData: "数据",
        kindImage: "图片",
        kindCode: "代码",
        kindOther: "其他",
        sortDocumentFirst: "文档优先",
        sortRecent: "最近修改",
        sortToggle: "切换附件排序",
        previewMode: "预览模式",
        modeOriginal: "原样",
        modeReading: "阅读",
        modeSource: "源码",
        originalError: "原样预览：{{message}}",
        enterFullscreen: "进入全屏阅读",
        exitFullscreen: "退出全屏",
        folderEmpty: "该目录为空",
        pathNotFound: "路径不存在",
        accessDenied: "无法访问该路径",
        sensitiveBadge: "凭据",
        directoryCap: "大目录已限量显示",
        versionLatest: "最新",
      },
      settings: {
        hostConnected: "已连接 VS Code Agent Host（{{provider}}）",
        hostOffline: "VS Code Agent Host 未连接：{{error}}",
        sectionNewChat: "新建对话默认设置",
        sectionFollowUp: "已有对话追问规则",
        sectionAppearance: "界面密度与横屏输入",
        sectionSafety: "模型安全与屏蔽策略",
        sectionNotifications: "通知与推送",
        defaultModelLabel: "新建对话默认模型",
        defaultModelHint:
          "仅作用于新建对话。自动优先使用 MAI Code 2；不可用时安全回退到宿主默认。",
        defaultModelAutoWithValue: "自动 — 当前生效默认（{{model}}）",
        defaultModelAutoPlain: "自动 — 当前生效默认",
        defaultModelUnavailable: "已保存的默认模型「{{model}}」当前在 VS Code 中不可用。",
        defaultModelBlocked: "已保存的默认模型「{{model}}」与当前屏蔽规则冲突。",
        defaultModelEnvHint: "选择「自动」时将使用环境变量 VSC_DEFAULT_MODEL={{model}}。",
        defaultThinkingLabel: "新建对话默认思考档位",
        defaultThinkingHint:
          "仅作用于新建对话。「自动」在 MAI Code 2 可用时保持 max，否则使用模型内置档位。",
        defaultThinkingNativeWithValue: "自动档位（{{tier}}）",
        defaultThinkingNativePlain: "自动档位",
        defaultThinkingUnsupported:
          "当前所选模型未通过 VS Code 暴露可调思考档位。",
        resetDefaultLabel: "恢复新建对话默认",
        resetDefaultHint:
          "清除显式覆盖，恢复自动选择（支持时为 MAI Code 2 / max；仍保留环境覆盖及宿主回退）。",
        resetDefaultAction: "恢复自动默认",
        followUpScopeLabel: "按单对话独立沿用",
        followUpScopeHint:
          "已有对话的追问会默认沿用该对话上次实际使用的模型与思考档位（当 VS Code 暴露时）。在单个对话中临时切换模型或档位仅作用于本次发送/草稿，不会串到其他对话，也不会改动新建对话默认设置。",
        followUpFallbackLabel: "不可用模型与未暴露档位处理",
        followUpFallbackHint:
          "若原对话模型当前不可用或已被屏蔽，输入框会自动回退并给出明确提示；若宿主未暴露上次思考档位，将按模型原生默认执行，不会凭空宣称使用过某个档位。",
        mobileDensityLabel: "手机界面信息密度",
        mobileDensityHint:
          "同时作用于对话列表、模型选择器和用量看板。平衡方案为默认；三种模式都保留 44px 点击目标。",
        mobileDensityBalanced: "A · 平衡复用（推荐）",
        mobileDensityCompact: "B · 极致精简",
        mobileDensityConservative: "C · 信息更全",
        landscapeKeyboardLabel: "短横屏键盘布局",
        landscapeKeyboardHint:
          "仅在短横屏追问输入框获得焦点时生效；竖屏与桌面布局完全不变。",
        landscapeKeyboardFocus: "C · 专注输入（推荐）",
        landscapeKeyboardCompact: "A · 轻量压缩",
        landscapeKeyboardLegacy: "当前 · 保留原布局",
        blockedModelsLabel: "模型屏蔽规则（blockedModels）",
        blockedModelsHint:
          "逗号分隔的子串或 ^前缀规则（不区分大小写），在 Paseo 插件与 vsc CLI 两端同步生效。例如：preview-model, ^auto",
        blockedModelsPlaceholder: "preview-model, ^auto",
        blockedModelsEnvNotice:
          "当前由环境变量 VSC_BLOCKED_MODELS 覆盖 config.json（{{rules}}）。",
        notifyOnStallLabel: "卡顿提醒",
        notifyOnStallHint:
          "仅控制对话卡住时的脱敏提醒；“等待输入”是最高优先级，关闭本开关也不会关闭它。",
        notifyOnCompleteLabel: "最终回复完成推送",
        notifyOnCompleteHint:
          "当正在关注的对话最终完整回复结束时推送一次（自动屏蔽子代理与中间小阶段完成）。",
        desktopNotifyLabel: "Paseo 桌面/网页通知",
        desktopNotifyHint:
          "可选开启 Paseo 0.18+ 原生服务端通知；若已配置 pushScript，建议保持关闭以避免离开电脑时手机重复推送。",
        pushStatusLabel: "手机推送脚本（pushScript）",
        pushStatusCustom: "已配置（config.json 中的自定义推送脚本）",
        pushStatusAuto: "自动探测本地状态目录",
        pushStatusOff: "已关闭（off）",
        pushStatusHint:
          "通过 `vsc config set-push-script` 在本机 config.json 中管理；在此保存设置不会改动现有 pushScript 路径。",
        pushHealthLabel: "手机推送健康状态",
        pushHealthHealthy: "正常：{{tokens}} 个 token，无待补发{{last}}。",
        pushHealthExpired:
          "手机订阅已过期或陈旧（{{expires}}）。请在手机上打开一次 Paseo，让当前设备重新登记 token。",
        pushHealthRegistrationUnknown:
          "Paseo 当前没有有效在线设备订阅，或无法确认订阅到期时间。请在手机打开一次 Paseo 重新登记设备。",
        pushHealthNoToken:
          "当前没有可用手机 token。请在手机打开 Paseo 并重新连接此主机。",
        pushHealthPending:
          "仍有 {{count}} 条通知等待补发。",
        pushHealthRecentFailure: "最近一次推送助手调用失败，请先确认探针状态后再依赖送达。",
        pushHealthPreferences:
          "系统通知权限，或 Paseo / 插件通知偏好已关闭、静音。",
        pushHealthPreferencesUnknown:
          "Paseo 未返回当前手机通知偏好；依赖推送前请在手机打开 Paseo 刷新设备登记。",
        pushHealthReceiptPending:
          "最近一次 Expo 回执仍为 pending，推送传输尚未得到最终确认。",
        pushHealthProbeFailed:
          "本机推送脚本健康探针未能执行；请检查 pushScript 配置和 Paseo daemon。",
        pushHealthProbeUnsupported:
          "当前自定义推送脚本未声明只读 --health 探针；设置页不会调用它，以免被误当作真实推送。",
        pushHealthDisabled: "当前进程或本机配置已关闭手机推送。",
        pushHealthDisplayBoundary:
          "Expo/APNs 回执只证明已送交推送服务，不代表 iPhone 一定弹出；专注模式、通知设置与最终显示仍须在手机端确认。",
        saveLabel: "保存配置",
        saveHint:
          "模型与通知配置写入与 `vsc` CLI 共用的 config.json；界面密度写入本机 ui-state.json。",
        saveAction: "保存设置",
        savingAction: "正在保存…",
        savedToast: "已保存 VS Code 对话设置",
        refreshLabel: "刷新宿主模型列表",
        refreshHint: "重新向 VS Code 查询当前可用模型与思考档位。",
        refreshAction: "刷新",
        catalogStatusLabel: "模型目录自动同步",
        validationBlockedDefault:
          "无法保存：默认模型「{{model}}」匹配了屏蔽规则。",
        validationUnsupportedTier:
          "无法保存：模型「{{model}}」不支持思考档位「{{tier}}」。",
        loadError: "加载设置失败：{{error}}",
        retryAction: "重试",
      },
    },
  },
});

export function useBridgeTranslation() {
  return useTranslation(bridgeMessages);
}
