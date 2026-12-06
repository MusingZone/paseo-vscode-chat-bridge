import { defineTranslations, useTranslation } from "@getpaseo/plugin/client";

export const bridgeMessages = defineTranslations({
  resources: {
    en: {
      app: {
        title: "VS Code Chats",
        settingsTitle: "VS Code Chat Bridge",
        usageTitle: "Usage & Allowance",
      },
      commands: {
        openChats: "Open VS Code Chats",
        newChat: "New VS Code Chat",
        openPanel: "Open VS Code Chats in Tab",
        openSettings: "VS Code Chat Bridge Settings",
        openUsage: "Open Usage & Allowance Dashboard",
        openUsagePanel: "Open Usage & Allowance in Tab",
      },
      list: {
        settingsLabel: "Settings",
        settingsA11y: "Open VS Code Chat Bridge Settings",
        usageLabel: "Usage",
        usageA11y: "Open Usage & Allowance Dashboard",
        filterUnread: "Unread ({{count}})",
        unreadBadge: "Unread",
        markRead: "Mark as read",
        markUnread: "Mark as unread",
        markedReadToast: "Marked conversation as read",
        markedUnreadToast: "Marked conversation as unread",
      },
      detail: {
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
      },
      settings: {
        hostConnected: "Connected to VS Code Agent Host ({{provider}})",
        hostOffline: "VS Code Agent Host offline: {{error}}",
        sectionNewChat: "New Chat Defaults",
        sectionFollowUp: "Existing Conversation Follow-Ups",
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
        saveLabel: "Save changes",
        saveHint: "Persists to local config.json shared with the `vsc` CLI.",
        saveAction: "Save settings",
        savingAction: "Saving…",
        savedToast: "Saved VS Code Chat Bridge settings",
        refreshLabel: "Refresh host catalog",
        refreshHint: "Re-query live available models and tiers from VS Code.",
        refreshAction: "Refresh",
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
      },
      commands: {
        openChats: "打开 VS Code 对话",
        newChat: "新建 VS Code 对话",
        openPanel: "在标签页打开 VS Code 对话",
        openSettings: "打开 VS Code 对话设置",
        openUsage: "打开用量与额度看板",
        openUsagePanel: "在标签页打开用量与额度看板",
      },
      list: {
        settingsLabel: "设置",
        settingsA11y: "打开 VS Code 对话设置",
        usageLabel: "用量",
        usageA11y: "打开用量与额度看板",
        filterUnread: "未读 ({{count}})",
        unreadBadge: "未读",
        markRead: "标为已读",
        markUnread: "标为未读",
        markedReadToast: "已标为已读",
        markedUnreadToast: "已标为未读",
      },
      detail: {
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
      },
      settings: {
        hostConnected: "已连接 VS Code Agent Host（{{provider}}）",
        hostOffline: "VS Code Agent Host 未连接：{{error}}",
        sectionNewChat: "新建对话默认设置",
        sectionFollowUp: "已有对话追问规则",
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
        saveLabel: "保存配置",
        saveHint: "写入本机 config.json，与 `vsc` CLI 共用同一份配置。",
        saveAction: "保存设置",
        savingAction: "正在保存…",
        savedToast: "已保存 VS Code 对话设置",
        refreshLabel: "刷新宿主模型列表",
        refreshHint: "重新向 VS Code 查询当前可用模型与思考档位。",
        refreshAction: "刷新",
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
