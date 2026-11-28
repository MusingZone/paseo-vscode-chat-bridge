import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import React from "react";
import TestRenderer, { act, type ReactTestInstance } from "react-test-renderer";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PluginTheme } from "@getpaseo/plugin";
import {
  clearAllMemoryChatDrafts,
  clearComposeDraftStore,
  getComposeServerAckVersion,
  getMemoryChatDraft,
  getMemoryComposeSaveWarning,
  getMemoryDraftSaveWarning,
  getServerAckDraftVersion,
} from "../client/chat-draft-store";
import { AgyTaskPanel } from "../client/agy-task-panel";
import {
  ChatDetail,
  clearRemovedPendingRecoveryForTests,
  formatPendingPreview80,
  getActiveRemovedPendingRecordsForTests,
  REMOVED_PENDING_RETENTION_MS,
} from "../client/chat-detail";
import { ImeSafeTextInput, type ImeSafeTextInputHandle } from "../client/ime-text-input";
import { resetMeasuredKeyboardOffsetCacheForTests } from "../client/keyboard-layout";
import { clearMemoryComposeDraft } from "../client/new-chat-modal";
import contributeClient from "../index.client";
import {
  buildNotificationOpenScreenInput,
  MAX_DISMISSED_INPUT_KEYS,
  recordDismissedInputKey,
  resetShellNavigationStateForTests,
  VscodeChatsScreen,
  VscodeChatsShell,
} from "../client/workspace-shell";
import { buildPluginPushData } from "#bridge/runtime";
import { hashPendingMessageText, MAX_SESSION_URI_CHARS, sanitizeSessionUriParam, shortIdFromUri } from "../shared/formatters";
import { buildPaseoNativeNotificationInput } from "../server/health-monitor";
import {
  clearServerDedupeState,
  handleGetChatDraft,
  handleGetComposeDraft,
  handleSaveChatDraft,
  handleSaveComposeDraft,
} from "../server/bridge-handlers";
import type {
  ChatWatchEvent,
  ComposeDraft,
  SessionDetail,
  SessionSummary,
  SessionsWatchEvent,
} from "../shared/contracts";

// React 19 act environment flag for react-test-renderer
(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

interface TestHarness {
  rpc?: (method: string, input: unknown) => Promise<unknown>;
  subscribe?: (method: string, input: unknown, onEvent: (ev: unknown) => void) => () => void;
  getSubscriptionState?: (method: string, input: unknown) => { status: string; error?: Error };
  onCopy?: (text: string) => void;
  onToast?: (ev: { level: string; msg: string; opts?: { variant?: string } }) => void;
  onScrollToEnd?: (ev: { testID?: string; opts?: { animated?: boolean } }) => void;
  onFlatListScrollToOffset?: (ev: { testID?: string; opts?: { offset?: number; animated?: boolean } }) => void;
  onLayoutAnimation?: (config: unknown) => void;
  onKeyboardDismiss?: () => void;
  onMeasureInWindow?: (ev: { testID?: string }) => { x?: number; y?: number; width?: number; height?: number } | null;
  workspaces?: Record<string, { directory: string }>;
}

function setHarness(h: TestHarness) {
  clearMemoryComposeDraft();
  clearAllMemoryChatDrafts();
  clearRemovedPendingRecoveryForTests();
  resetShellNavigationStateForTests();
  resetMeasuredKeyboardOffsetCacheForTests();
  const resetKb = (globalThis as Record<string, unknown>).__VSC_RESET_KEYBOARD__ as (() => void) | undefined;
  resetKb?.();
  (globalThis as Record<string, unknown>).__VSC_TEST_HARNESS__ = h;
}

const DARK_THEME: PluginTheme = {
  colors: {
    surface0: "#111318",
    surface1: "#1a1d24",
    surface2: "#242834",
    border: "#343a49",
    foreground: "#eef2f8",
    foregroundMuted: "#9aa3b2",
    accent: "#4c8dff",
    accentForeground: "#ffffff",
    statusSuccess: "#34d399",
    statusWarning: "#fbbf24",
    statusDanger: "#f87171",
  },
};

const LIGHT_THEME: PluginTheme = {
  colors: {
    surface0: "#ffffff",
    surface1: "#f5f7fa",
    surface2: "#ebeff5",
    border: "#d4dbe6",
    foreground: "#111827",
    foregroundMuted: "#4b5563",
    accent: "#2563eb",
    accentForeground: "#ffffff",
    statusSuccess: "#059669",
    statusWarning: "#d97706",
    statusDanger: "#dc2626",
  },
};

function flattenStyle(style: unknown): Record<string, unknown> {
  if (!style) return {};
  if (Array.isArray(style)) {
    return Object.assign({}, ...style.map(flattenStyle));
  }
  if (typeof style === "object") return style as Record<string, unknown>;
  return {};
}

function assertAllTextThemed(root: ReactTestInstance, theme: PluginTheme) {
  const allowed = new Set(Object.values(theme.colors));
  const texts = root.findAllByType("Text" as never);
  assert.ok(texts.length > 0, "expected rendered Text nodes");
  for (const node of texts) {
    const st = flattenStyle(node.props.style);
    assert.equal(typeof st.color, "string", `Text missing theme color: ${JSON.stringify(node.props.children)}`);
    assert.ok(allowed.has(st.color as string), `Text color ${st.color} not from active theme.colors`);
  }
}

function findNativeInput(root: ReactTestInstance, testID: string): ReactTestInstance {
  const found = root
    .findAllByType("TextInput" as never)
    .find((n) => n.props.testID === testID);
  assert.ok(found, `expected native TextInput with testID=${testID}`);
  return found;
}

function assertAllTextInputsImeSafe(root: ReactTestInstance) {
  const inputs = root.findAllByType("TextInput" as never);
  assert.ok(inputs.length > 0, "expected at least one TextInput to audit");
  for (const input of inputs) {
    assert.equal(
      input.props.value,
      undefined,
      `TextInput ${input.props.testID || ""} must NOT pass controlled value (breaks iOS Chinese IME)`,
    );
    assert.equal(
      input.props.keyboardType,
      undefined,
      `TextInput ${input.props.testID || ""} must not restrict keyboardType`,
    );
    assert.equal(
      input.props.autoCorrect,
      undefined,
      `TextInput ${input.props.testID || ""} must not force autoCorrect=false`,
    );
  }
}

const SAMPLE_SESSIONS: SessionSummary[] = [
  {
    resource: "ahp-session:/1111aaaa-0000-0000-0000-000000000001",
    defaultChat: "ahp-chat:/c1111111-0000-0000-0000-000000000001",
    title: "需确认的合成任务",
    provider: "copilotcli",
    status: 24,
    statusKey: "input",
    statusLabel: "needs input",
    active: true,
    folder: "C:\\work\\alpha",
    folderName: "alpha",
    workspaceless: false,
    workingDirectories: [],
    chatCount: 1,
    chats: [],
    model: "claude-opus-4.6",
    external: false,
    createdAt: "2026-11-25T11:50:00Z",
    modifiedAt: "2026-11-25T12:00:00Z",
  },
  {
    resource: "ahp-session:/2222bbbb-0000-0000-0000-000000000002",
    defaultChat: "ahp-chat:/c2222222-0000-0000-0000-000000000002",
    title: "普通空闲对话",
    provider: "copilotcli",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    active: false,
    folder: "C:\\work\\beta",
    folderName: "beta",
    workspaceless: false,
    workingDirectories: [],
    chatCount: 1,
    chats: [],
    model: "claude-haiku-4.5",
    external: false,
    createdAt: "2026-11-25T10:00:00Z",
    modifiedAt: "2026-11-25T10:05:00Z",
  },
];

const SAMPLE_DETAIL: SessionDetail = {
  resource: SAMPLE_SESSIONS[0].resource,
  chatUri: SAMPLE_SESSIONS[0].defaultChat,
  title: SAMPLE_SESSIONS[0].title,
  provider: "copilotcli",
  status: 24,
  statusKey: "input",
  statusLabel: "needs input",
  folder: "C:\\work\\alpha",
  folderName: "alpha",
  workspaceless: false,
  model: "claude-opus-4.6",
  modifiedAt: "2026-11-25T12:00:00Z",
  createdAt: "2026-11-25T11:50:00Z",
  chats: [
    {
      resource: SAMPLE_SESSIONS[0].defaultChat!,
      title: "默认对话",
      status: 24,
      statusKey: "input",
      statusLabel: "needs input",
      modifiedAt: "2026-11-25T12:00:00Z",
    },
  ],
  inputNeeded: [
    {
      id: "tool-1",
      kind: "toolConfirmation",
      chatUri: SAMPLE_SESSIONS[0].defaultChat,
      label: "待确认工具：运行单元测试",
      turnId: "turn-1",
      toolCallId: "tc2",
      toolName: "run_test",
      toolDisplayName: "运行测试",
      confirmationTitle: "允许运行 npm test？",
      toolInput: '{"command":"npm test"}',
      isResultConfirmation: false,
    },
  ],
  turns: [
    {
      id: "turn-1",
      turnNumber: 1,
      startedAt: "2026-11-25T11:59:00Z",
      userText: "请汇总检查结果并展示表格",
      model: "claude-opus-4.6",
      toolCalls: [
        { id: "tc1", name: "read_file", displayName: "读取文件", arg: "PLAN.md", status: "completed" },
        { id: "tc2", name: "run_test", displayName: "运行测试", arg: "npm test", status: "pending-confirmation" },
      ],
      assistantParts: [],
      finalAssistantText:
        "## 摘要\n\n- **状态**：已核验\n\n| 项 | 结果 |\n| --- | --- |\n| 测试 | 通过 |\n\n![tracker](https://evil.example/p.png)\n<script>alert(1)</script>",
      inputRequests: [],
      errors: [],
      state: "running",
    },
  ],
  totalTurns: 1,
  turnOffset: 0,
  source: "ahp",
  activity: "待确认工具：运行单元测试",
};

function renderWithQuery(element: React.ReactElement) {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      React.createElement(QueryClientProvider, { client: qc }, element),
    );
  });
  return { renderer, qc };
}

test("compact UI renders themed list, switches to detail, toggles Markdown Preview vs Raw, expands tools, and guards stop/follow-up", async () => {
  let stopCalled = 0;
  let listUnsubCount = 0;
  let detailUnsubCount = 0;

  setHarness({
    rpc: async (method) => {
      if (method === "vsc.chat.stop") {
        stopCalled += 1;
        return { resource: SAMPLE_DETAIL.resource, title: SAMPLE_DETAIL.title, cancelled: 1, message: "已停止 1 个回复" };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        const ev: SessionsWatchEvent = {
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-25T12:00:00Z",
        };
        onEvent(ev);
        return () => {
          listUnsubCount += 1;
        };
      }
      if (method === "vsc.chat.watch") {
        const ev: ChatWatchEvent = {
          type: "snapshot",
          detail: SAMPLE_DETAIL,
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-25T12:00:00Z",
        };
        onEvent(ev);
        return () => {
          detailUnsubCount += 1;
        };
      }
      return () => {};
    },
  });

  // Render compact dark mode
  const { renderer, qc } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );

  // Verify compact shell, theme tokens, and IME-safe list search input
  assert.ok(renderer.root.findByProps({ testID: "vsc-shell-compact" }));
  assertAllTextThemed(renderer.root, DARK_THEME);
  assertAllTextInputsImeSafe(renderer.root);

  // Touch target >= 44px on primary buttons/chips
  const newBtn = renderer.root.findByProps({ testID: "vsc-list-new-chat" });
  assert.ok((flattenStyle(newBtn.props.style).minHeight as number) >= 44);

  // Tap first session to open detail
  const row = renderer.root.findByProps({ testID: "vsc-session-row-1111aaaa" });
  act(() => {
    row.props.onPress();
  });

  // List subscription cleanly released when compact swaps to Detail
  assert.equal(listUnsubCount, 1);
  assert.ok(renderer.root.findByProps({ testID: "vsc-chat-detail" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-detail-input-needed" }));

  // Markdown Preview is default and passes sanitized content to host <Markdown>
  const hostMd = renderer.root.findByType("HostMarkdown" as never);
  assert.match(hostMd.props.markdown, /## 摘要/);
  assert.match(hostMd.props.markdown, /\| 测试 \| 通过 \|/);
  assert.match(hostMd.props.markdown, /\[图片: tracker\]\(https:\/\/evil\.example\/p\.png\)/);
  assert.doesNotMatch(hostMd.props.markdown, /!\[tracker\]/);
  assert.match(hostMd.props.markdown, /&lt;script&gt;/);

  // Toggle to Raw mode
  const rawBtn = renderer.root.findByProps({ testID: "vsc-mode-raw" });
  act(() => {
    rawBtn.props.onPress();
  });
  assert.equal(renderer.root.findAllByType("HostMarkdown" as never).length, 0);
  const rawBox = renderer.root.findByProps({ testID: "vsc-turn-md-0-raw" });
  const rawTextNode = rawBox.findByType("Text" as never);
  assert.equal(rawTextNode.props.selectable, true);
  assert.match(rawTextNode.props.children, /!\[tracker\]/);

  // Tools are collapsed by default; expand on tap
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-tools-list-0" }).length, 0);
  const toolsToggle = renderer.root.findByProps({ testID: "vsc-tools-toggle-0" });
  act(() => {
    toolsToggle.props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-tools-list-0" }));

  // Running chat now supports Steer & Queue composer instead of refusing follow-up
  assert.ok(renderer.root.findByProps({ testID: "vsc-open-followup" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-steer" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-queue" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-collapse" }).props.onPress();
  });

  // Stop requires explicit confirmation
  const stopBtn = renderer.root.findByProps({ testID: "vsc-detail-stop" });
  act(() => {
    stopBtn.props.onPress();
  });
  assert.equal(stopCalled, 0);
  assert.ok(renderer.root.findByProps({ testID: "vsc-stop-confirm" }));
  const confirmYes = renderer.root.findByProps({ testID: "vsc-stop-confirm-yes" });
  await act(async () => {
    confirmYes.props.onPress();
    await Promise.resolve();
  });
  assert.equal(stopCalled, 1);

  // Re-render in Light theme and verify all Text colors use Light theme tokens
  act(() => {
    renderer.update(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(VscodeChatsShell, { theme: LIGHT_THEME, compact: true }),
      ),
    );
  });
  assertAllTextThemed(renderer.root, LIGHT_THEME);

  // Unmount cleanly releases detail subscription
  act(() => {
    renderer.unmount();
  });
  assert.equal(detailUnsubCount >= 1, true);
});

test("interactive phone answering (ask_user multi-choice + freeform) and tool confirmation approve/deny work end-to-end", async () => {
  const answerPayloads: Array<Record<string, unknown>> = [];
  const toolPayloads: Array<Record<string, unknown>> = [];

  const interactiveDetail: SessionDetail = {
    ...SAMPLE_DETAIL,
    inputNeeded: [
      {
        id: "ask-1",
        kind: "chatInput",
        chatUri: SAMPLE_DETAIL.chatUri,
        label: "待回答：请选择颜色",
        requestId: "req-color-1",
        title: "快速确认",
        message: "请选择你喜欢的颜色",
        questions: [
          {
            id: "answer",
            kind: "single-select",
            title: "颜色",
            message: "请选择你喜欢的颜色",
            required: true,
            allowFreeformInput: true,
            options: [
              { id: "蓝色", label: "蓝色", description: "冷静沉稳" },
              { id: "绿色", label: "绿色", description: "自然舒适" },
            ],
          },
        ],
      },
      {
        id: "elic-url-1",
        kind: "chatInput",
        chatUri: SAMPLE_DETAIL.chatUri,
        label: "外部链接授权确认",
        requestId: "req-url-1",
        title: "外部链接确认",
        message: "请在确认后继续访问外部工具",
        url: "https://example.com/consent",
      },
      {
        id: "tool-1",
        kind: "toolConfirmation",
        chatUri: SAMPLE_DETAIL.chatUri,
        label: "待确认工具：运行命令",
        turnId: "turn-1",
        toolCallId: "tc-run-1",
        toolName: "run_in_terminal",
        toolDisplayName: "运行终端命令",
        confirmationTitle: "允许执行 echo hi？",
        toolInput: '{"command":"echo hi"}',
        isResultConfirmation: false,
      },
      {
        id: "tool-custom-opt",
        kind: "toolConfirmation",
        chatUri: SAMPLE_DETAIL.chatUri,
        label: "自定义选项确认",
        turnId: "turn-1",
        toolCallId: "tc-opt-1",
        toolName: "run_in_terminal",
        toolDisplayName: "运行终端命令",
        confirmationTitle: "允许执行 cancel-job.sh？",
        toolOptions: [
          { id: "allow-cancel-cmd", label: "允许运行 cancel-job.sh", kind: "approve" },
          { id: "deny-cmd", label: "拒绝", kind: "deny" },
        ],
        isResultConfirmation: false,
      },
    ],
  };

  setHarness({
    rpc: async (method, input) => {
      if (method === "vsc.input.answer") {
        answerPayloads.push(input as Record<string, unknown>);
        const inp = input as { inputRequestId: string; response: string };
        return {
          resource: SAMPLE_DETAIL.resource,
          chatUri: SAMPLE_DETAIL.chatUri,
          inputRequestId: inp.inputRequestId,
          response: inp.response,
          message: "已提交回答，对话将继续执行。",
          deduplicated: false,
        };
      }
      if (method === "vsc.tool.confirm") {
        toolPayloads.push(input as Record<string, unknown>);
        const inp = input as { approved: boolean; toolCallId: string };
        return {
          resource: SAMPLE_DETAIL.resource,
          chatUri: SAMPLE_DETAIL.chatUri,
          turnId: "turn-1",
          toolCallId: inp.toolCallId,
          approved: inp.approved,
          message: inp.approved ? "已允许执行：运行终端命令" : "已拒绝执行：运行终端命令",
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        onEvent({
          type: "snapshot",
          detail: interactiveDetail,
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-25T12:00:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, {
      theme: DARK_THEME,
      compact: true,
      initialSessionUri: SAMPLE_DETAIL.resource,
    }),
  );

  assertAllTextThemed(renderer.root, DARK_THEME);
  assertAllTextInputsImeSafe(renderer.root);

  // 1. Select radio option "蓝色" -> sends { selected: "蓝色" }
  const opt0 = renderer.root.findByProps({ testID: "vsc-q-opt-answer-0" });
  act(() => {
    opt0.props.onPress();
  });
  const submitAnswerBtn = renderer.root.findByProps({ testID: "vsc-input-submit-req-color-1" });
  await act(async () => {
    submitAnswerBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(answerPayloads.length, 1);
  assert.equal(answerPayloads[0].inputRequestId, "req-color-1");
  assert.equal(answerPayloads[0].response, "accept");
  assert.deepEqual(answerPayloads[0].answers, {
    answer: { selected: "蓝色" },
  });

  // 2. Typing custom Chinese freeform clears radio selection (mutually exclusive so Copilot CLI never drops freeform)
  const freeformInput = findNativeInput(renderer.root, "vsc-q-freeform-answer");
  act(() => {
    freeformInput.props.onChangeText("偏深蓝 ");
  });
  assert.equal(renderer.root.findByProps({ testID: "vsc-q-opt-answer-0" }).props.accessibilityState.selected, false);
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-input-submit-req-color-1" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(answerPayloads.length, 2);
  assert.notEqual(answerPayloads[1].requestId, answerPayloads[0].requestId, "different answers use distinct requestId");
  assert.deepEqual(answerPayloads[1].answers, {
    answer: { freeform: "偏深蓝" },
  });

  // 3. URL-mode / questionless elicitation renders accept + decline without fake text field
  assert.ok(renderer.root.findByProps({ testID: "vsc-input-url-req-url-1" }));
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-input-decline-req-url-1" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(answerPayloads.length, 3);
  assert.equal(answerPayloads[2].inputRequestId, "req-url-1");
  assert.equal(answerPayloads[2].response, "decline");
  assert.equal(answerPayloads[2].answers, undefined);

  // 4. Approve and deny tool call use distinct decision requestIds
  const approveBtn = renderer.root.findByProps({ testID: "vsc-tool-approve-tc-run-1" });
  await act(async () => {
    approveBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(toolPayloads.length, 1);
  assert.equal(toolPayloads[0].approved, true);
  assert.equal(toolPayloads[0].toolCallId, "tc-run-1");

  const denyBtn = renderer.root.findByProps({ testID: "vsc-tool-deny-tc-run-1" });
  await act(async () => {
    denyBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(toolPayloads.length, 2);
  assert.equal(toolPayloads[1].approved, false);
  assert.notEqual(toolPayloads[1].requestId, toolPayloads[0].requestId, "approve and deny must never share requestId");

  // 5. Custom toolOption with kind="approve" whose label contains "cancel" must still submit approved=true
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-tool-opt-tc-opt-1-allow-cancel-cmd" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(toolPayloads.length, 3);
  assert.equal(toolPayloads[2].approved, true);
  assert.equal(toolPayloads[2].selectedOptionId, "allow-cancel-cmd");

  act(() => {
    renderer.unmount();
  });
});

test("full-screen New Chat composer prevents accidental loss, persists draft, supports workspaceless, and keeps every TextInput IME-safe", async () => {
  const createdPayloads: Array<Record<string, unknown>> = [];
  const diskState: { draft: ComposeDraft | null } = { draft: null };

  setHarness({
    rpc: async (method, input) => {
      if (method === "vsc.draft.get") {
        return { draft: diskState.draft };
      }
      if (method === "vsc.draft.save") {
        diskState.draft = (input as { draft: ComposeDraft | null }).draft;
        return { saved: true };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: "high",
          blockedModels: ["blocked-model-x"],
          models: [
            {
              id: "claude-opus-4.6",
              name: "Claude Opus 4.6",
              policyState: "enabled",
              thinkingLevels: ["low", "medium", "high"],
              isDefault: true,
            },
            {
              id: "blocked-model-x",
              name: "Blocked Model X",
              policyState: "enabled",
              thinkingLevels: [],
              isDefault: false,
            },
          ],
          folders: [
            { name: "alpha", path: "C:\\work\\alpha", lastModified: "2026-11-25T12:00:00Z", sessionCount: 3 },
          ],
        };
      }
      if (method === "vsc.chat.create") {
        const inp = input as Record<string, unknown>;
        createdPayloads.push(inp);
        return {
          title: (inp.title as string) || "合成新建对话",
          resource: "ahp-session:/99999999",
          chatUri: "ahp-chat:/88888888",
          provider: "copilotcli",
          model: "claude-opus-4.6 · high",
          modelId: "claude-opus-4.6",
          thinking: "high",
          workspaceless: Boolean(inp.workspaceless),
          folder: inp.workspaceless ? "(workspaceless)" : String(inp.cwd || ""),
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        const ev: SessionsWatchEvent = {
          type: "disconnected",
          reason: "VS Code agent host is not running",
          updatedAt: "2026-11-25T12:00:00Z",
        };
        onEvent(ev);
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: LIGHT_THEME, compact: false }),
  );

  // Wide split-pane renders both list (disconnected state) and detail placeholder
  assert.ok(renderer.root.findByProps({ testID: "vsc-shell-wide" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-list-disconnected" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-detail-placeholder" }));

  // Open full-screen New Chat composer (no swipe-dismissable Modal)
  const newBtn = renderer.root.findByProps({ testID: "vsc-list-new-chat" });
  act(() => {
    newBtn.props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 60));
  });

  assert.equal(renderer.root.findAllByType("Modal" as never).length, 0, "must not use swipe-dismissable Modal");
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-chat-screen" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-edit-step" }));
  assertAllTextThemed(renderer.root, LIGHT_THEME);

  // Open model picker too so we audit EVERY TextInput in the composer (folder search, title, prompt, model search)
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-model-toggle" }).props.onPress();
  });
  assertAllTextInputsImeSafe(renderer.root);
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-model-toggle" }).props.onPress();
  });

  // Also check manual folder path TextInput is IME-safe
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-manual-folder-toggle" }).props.onPress();
  });
  assertAllTextInputsImeSafe(renderer.root);
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-manual-folder-toggle" }).props.onPress();
  });

  // Thinking level "high" pre-selected from machine config
  const highChip = renderer.root.findByProps({ testID: "vsc-thinking-high" });
  assert.equal(highChip.props.accessibilityState.selected, true);

  // Select workspaceless ("不选目录 / 无工作区")
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-workspaceless" }).props.onPress();
  });

  // Type Chinese title & prompt
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-title-input" }).props.onChangeText("中文测试标题");
    renderer.root.findByProps({ testID: "vsc-new-prompt-input" }).props.onChangeText("只回复 OK");
  });

  // Attempt to close -> must ask "放弃未发送的内容？" and keep form open
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-close" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-discard-confirm" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-chat-screen" }));

  // Keep draft and return to list -> draft saved to memory + daemon
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-keep-draft" }).props.onPress();
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-chat-screen" }).length, 0);
  assert.equal(diskState.draft?.title, "中文测试标题");
  assert.equal(diskState.draft?.prompt, "只回复 OK");
  assert.equal(diskState.draft?.workspaceless, true);

  // Reopen composer -> draft is restored automatically!
  act(() => {
    renderer.root.findByProps({ testID: "vsc-list-new-chat" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-draft-restored" }));
  assert.equal(findNativeInput(renderer.root, "vsc-new-title-input").props.defaultValue, "中文测试标题");
  assert.equal(findNativeInput(renderer.root, "vsc-new-prompt-input").props.defaultValue, "只回复 OK");
  assert.equal(findNativeInput(renderer.root, "vsc-new-title-input").props.value, undefined);
  assert.equal(findNativeInput(renderer.root, "vsc-new-prompt-input").props.value, undefined);
  assert.equal(renderer.root.findByProps({ testID: "vsc-new-workspaceless" }).props.accessibilityState.selected, true);

  // Proceed to Step 2 confirmation; verify top-left Back returns to Step 1 without discard prompt
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-next-confirm" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-confirm-step" }));
  assert.equal(createdPayloads.length, 0);
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-close" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-edit-step" }), "top-left Back in confirm step returns to edit step");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-discard-confirm" }).length, 0);

  // Proceed to Step 2 again & submit workspaceless chat
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-next-confirm" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-confirm-step" }));

  const submitBtn = renderer.root.findByProps({ testID: "vsc-new-submit" });
  await act(async () => {
    submitBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(createdPayloads.length, 1);
  assert.equal(createdPayloads[0].model, "claude-opus-4.6");
  assert.equal(createdPayloads[0].thinking, "high");
  assert.equal(createdPayloads[0].workspaceless, true);
  assert.equal(createdPayloads[0].cwd, null);
  assert.equal(typeof createdPayloads[0].requestId, "string");
  assert.equal(diskState.draft, null, "draft must clear after successful submit");

  // Reopen after submit -> stale query cache must NOT resurrect submitted draft!
  act(() => {
    renderer.root.findByProps({ testID: "vsc-list-new-chat" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-draft-restored" }).length, 0);
  assert.equal(findNativeInput(renderer.root, "vsc-new-prompt-input").props.defaultValue, "");

  // Type new draft, test in-place Clear stays on edit screen, then type again and discard via "放弃并清空"
  act(() => {
    findNativeInput(renderer.root, "vsc-new-prompt-input").props.onChangeText("测试原地清空");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-clear-draft" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-clear-confirm" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-clear-confirm" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-edit-step" }), "in-place clear stays on edit step");
  assert.equal(findNativeInput(renderer.root, "vsc-new-prompt-input").props.defaultValue, "");
  assert.equal(diskState.draft, null);

  act(() => {
    findNativeInput(renderer.root, "vsc-new-prompt-input").props.onChangeText("准备放弃的内容");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-close" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-discard-confirm" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-discard-yes" }).props.onPress();
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-chat-screen" }).length, 0);
  assert.equal(diskState.draft, null, "discarding must clear draft");

  // Reopen again after discard -> stale cache must NOT resurrect discarded draft!
  act(() => {
    renderer.root.findByProps({ testID: "vsc-list-new-chat" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.equal(findNativeInput(renderer.root, "vsc-new-prompt-input").props.defaultValue, "");

  act(() => {
    renderer.unmount();
  });

  // Cold-boot hydration: pre-existing disk draft lights up "草稿" badge on list immediately
  diskState.draft = {
    title: "重启前草稿",
    prompt: "重启后恢复的内容",
    cwd: "",
    workspaceless: true,
    model: "claude-opus-4.6",
    thinking: "high",
    updatedAt: "2026-11-25T13:00:00Z",
  };
  clearMemoryComposeDraft();
  resetShellNavigationStateForTests();
  const cold = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: LIGHT_THEME, compact: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  const draftBtnTexts = cold.renderer.root
    .findByProps({ testID: "vsc-list-new-chat" })
    .findAllByType("Text" as never)
    .map((t) => String(t.props.children));
  assert.ok(draftBtnTexts.includes("草稿"), "cold boot with disk draft should display 草稿 badge on list");
  act(() => {
    cold.renderer.unmount();
  });
});

test("ChatDetail keyboard avoidance, live scroll auto-follow / no-jump-on-old-read / load-older, real turn numbering, stale stop-confirm clearing, legacy fallback copy, compact filter preservation, and AppState resume retry", async () => {
  const scrollCalls: Array<{ testID?: string; opts?: { animated?: boolean } }> = [];
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  let listSubCount = 0;
  let listUnsubCount = 0;
  const detailSubNonces: number[] = [];

  const makeWindowDetail = (
    overrides: Partial<SessionDetail> = {},
  ): SessionDetail => ({
    ...SAMPLE_DETAIL,
    inputNeeded: [],
    totalTurns: 10,
    turnOffset: 8,
    turns: [
      {
        ...SAMPLE_DETAIL.turns[0],
        id: "turn-9",
        turnNumber: 9,
        finalAssistantText: "第 9 轮历史内容",
        state: "complete",
      },
      {
        ...SAMPLE_DETAIL.turns[0],
        id: "turn-10",
        turnNumber: 10,
        finalAssistantText: "第 10 轮初始流式内容",
        state: "running",
      },
    ],
    statusKey: "running",
    status: 40,
    statusLabel: "running",
    ...overrides,
  });

  setHarness({
    onScrollToEnd: (ev) => {
      scrollCalls.push(ev);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        listSubCount += 1;
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-25T12:00:00Z",
        });
        return () => {
          listUnsubCount += 1;
        };
      }
      if (method === "vsc.chat.watch") {
        const inp = input as { maxTurns: number; nonce: number };
        detailSubNonces.push(inp.nonce);
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        if (inp.maxTurns > 8) {
          onEvent({
            type: "snapshot",
            detail: makeWindowDetail({
              turnOffset: 4,
              totalTurns: 10,
              turns: [
                { ...SAMPLE_DETAIL.turns[0], id: "turn-5", turnNumber: 5, finalAssistantText: "第 5 轮", state: "complete" },
                { ...SAMPLE_DETAIL.turns[0], id: "turn-6", turnNumber: 6, finalAssistantText: "第 6 轮", state: "complete" },
                { ...SAMPLE_DETAIL.turns[0], id: "turn-7", turnNumber: 7, finalAssistantText: "第 7 轮", state: "complete" },
                { ...SAMPLE_DETAIL.turns[0], id: "turn-8", turnNumber: 8, finalAssistantText: "第 8 轮", state: "complete" },
                { ...SAMPLE_DETAIL.turns[0], id: "turn-9", turnNumber: 9, finalAssistantText: "第 9 轮历史内容", state: "complete" },
                { ...SAMPLE_DETAIL.turns[0], id: "turn-10", turnNumber: 10, finalAssistantText: "第 10 轮扩展后内容", state: "running" },
              ],
            }),
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-25T12:00:10Z",
          });
        } else {
          onEvent({
            type: "snapshot",
            detail: makeWindowDetail(),
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-25T12:00:00Z",
          });
        }
        return () => {};
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );

  // 1. Set search query and filter in compact list, open detail, verify list unsubscribes
  const searchInput = renderer.root.findByProps({ testID: "vsc-list-search" });
  const inputChip = renderer.root.findByProps({ testID: "vsc-filter-input" });
  act(() => {
    searchInput.props.onChangeText("合成");
    inputChip.props.onPress();
  });
  const row = renderer.root.findByProps({ testID: "vsc-session-row-1111aaaa" });
  act(() => {
    row.props.onPress();
  });
  assert.equal(listSubCount, 1);
  assert.equal(listUnsubCount, 1, "offscreen list subscription must unmount in compact detail view");

  // 2. Verify KeyboardAvoidingView wraps ChatDetail with iOS padding & flexible layout
  const kav = renderer.root.findByType("KeyboardAvoidingView" as never);
  assert.equal(kav.props.behavior, "padding");
  assert.equal(flattenStyle(kav.props.style).flex, 1);

  // 3. Verify real turn numbers (第 9 轮, 第 10 轮) rather than restarting at 第 1 轮
  const allTexts = renderer.root
    .findAllByType("Text" as never)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")));
  assert.ok(allTexts.includes("第 9 轮"), "should display real turn number 9");
  assert.ok(allTexts.includes("第 10 轮"), "should display real turn number 10");
  assert.ok(!allTexts.includes("第 1 轮"), "must not restart turn numbering at 1 for sliding window");

  // 4. Verify ScrollView callback behavior:
  const scrollView = renderer.root.findByProps({ testID: "vsc-detail-scroll" });
  act(() => {
    scrollView.props.onContentSizeChange(390, 1400);
  });
  assert.equal(scrollCalls.length, 1);
  assert.equal(scrollCalls[0].opts?.animated, false);

  // Streaming while near bottom follows automatically
  act(() => {
    scrollView.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 760 },
        contentSize: { height: 1400 },
        layoutMeasurement: { height: 640 },
      },
    });
  });
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeWindowDetail({
        turns: [
          { ...SAMPLE_DETAIL.turns[0], id: "turn-9", turnNumber: 9, finalAssistantText: "第 9 轮历史内容", state: "complete" },
          { ...SAMPLE_DETAIL.turns[0], id: "turn-10", turnNumber: 10, finalAssistantText: "第 10 轮持续输出增量 1", state: "running" },
        ],
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-25T12:00:01Z",
    });
  });
  act(() => {
    scrollView.props.onContentSizeChange(390, 1520);
  });
  assert.equal(scrollCalls.length, 2);
  assert.equal(scrollCalls[1].opts?.animated, false, "streaming follow must stay non-animated to prevent iOS jump/fight");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-unread-jump" }).length, 0);

  // Streaming while scrolled up does NOT jump and shows unread pill
  act(() => {
    scrollView.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 80 },
        contentSize: { height: 1520 },
        layoutMeasurement: { height: 640 },
      },
    });
  });
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeWindowDetail({
        turns: [
          { ...SAMPLE_DETAIL.turns[0], id: "turn-9", turnNumber: 9, finalAssistantText: "第 9 轮历史内容", state: "complete" },
          { ...SAMPLE_DETAIL.turns[0], id: "turn-10", turnNumber: 10, finalAssistantText: "第 10 轮持续输出增量 1 + 新段落 2", state: "running" },
        ],
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-25T12:00:02Z",
    });
  });
  act(() => {
    scrollView.props.onContentSizeChange(390, 1680);
  });
  assert.equal(scrollCalls.length, 2, "must not auto-scroll while user is reading older content");
  const unreadBtn = renderer.root.findByProps({ testID: "vsc-unread-jump" });
  act(() => {
    unreadBtn.props.onPress();
  });
  assert.equal(scrollCalls.length, 3, "user-triggered jump-to-latest scrolls to end");
  assert.equal(scrollCalls[2].opts?.animated, true);
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-unread-jump" }).length, 0);

  // Pending input while scrolled up displays sticky floating input-needed pill
  act(() => {
    scrollView.props.onScroll({
      nativeEvent: {
        contentOffset: { y: 40 },
        contentSize: { height: 1680 },
        layoutMeasurement: { height: 640 },
      },
    });
  });
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeWindowDetail({
        statusKey: "input",
        status: 24,
        statusLabel: "needs input",
        inputNeeded: SAMPLE_DETAIL.inputNeeded,
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-25T12:00:03Z",
    });
  });
  const inputJumpPill = renderer.root.findByProps({ testID: "vsc-input-jump-pill" });
  act(() => {
    inputJumpPill.props.onPress();
  });
  assert.equal(scrollCalls.length, 4, "tapping floating input-needed pill jumps to bottom");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-input-jump-pill" }).length, 0);

  // Loading older turns does NOT jump back to bottom
  const loadOlderBtn = renderer.root.findByProps({ testID: "vsc-load-older" });
  act(() => {
    loadOlderBtn.props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-detail-scroll" }).props.onContentSizeChange(390, 2600);
  });
  assert.equal(scrollCalls.length, 4, "loading older turns must not jump back to bottom");

  // 5. Stale stop confirmation clears automatically once turn becomes idle; follow-up TextInput is IME-safe
  const stopBtn = renderer.root.findByProps({ testID: "vsc-detail-stop" });
  act(() => {
    stopBtn.props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-stop-confirm" }));
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeWindowDetail({
        statusKey: "idle",
        status: 33,
        statusLabel: "idle",
        turns: [
          { ...SAMPLE_DETAIL.turns[0], id: "turn-9", turnNumber: 9, finalAssistantText: "第 9 轮历史内容", state: "complete" },
          { ...SAMPLE_DETAIL.turns[0], id: "turn-10", turnNumber: 10, finalAssistantText: "已完成", state: "complete" },
        ],
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-25T12:00:05Z",
    });
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-stop-confirm" }).length, 0, "stop confirmation must clear once idle");

  // Open follow-up editor and assert IME-safe TextInput
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  assertAllTextInputsImeSafe(renderer.root);

  // 6. Legacy one-shot fallback clearly states non-live snapshot and refuses follow-up
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeWindowDetail({
        statusKey: "idle",
        status: 33,
        statusLabel: "idle",
        turns: [{ ...SAMPLE_DETAIL.turns[0], id: "turn-10", turnNumber: 10, finalAssistantText: "旧版快照", state: "complete" }],
      }),
      fallback: true,
      versionWarning: "Protocol 0.9.0 unsupported",
      updatedAt: "2026-11-25T12:00:06Z",
    });
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-detail-fallback-banner" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-fallback-refused" }));

  // 7. AppState resume triggers retry when disconnected/fallback
  const noncesBeforeResume = detailSubNonces.length;
  const emitAppState = (globalThis as Record<string, unknown>).__VSC_EMIT_APPSTATE__ as (s: string) => void;
  act(() => {
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(detailSubNonces.length, noncesBeforeResume + 1, "AppState background->active should retry disconnected/fallback watch");

  // 8. Navigating back on compact preserves list search query & filter while remounting list
  const backBtn = renderer.root.findByProps({ testID: "vsc-detail-back" });
  act(() => {
    backBtn.props.onPress();
  });
  assert.equal(listSubCount, 2, "list subscription cleanly re-opens when navigating back");
  assert.equal(findNativeInput(renderer.root, "vsc-list-search").props.defaultValue, "合成");
  assert.equal(findNativeInput(renderer.root, "vsc-list-search").props.value, undefined);
  assert.equal(renderer.root.findByProps({ testID: "vsc-filter-input" }).props.accessibilityState.selected, true);

  act(() => {
    renderer.unmount();
  });
});

test("Round-2 Phone UX: Steer/Queue + pending edit/rm, question descriptions, per-chat & question drafts, keyboard inset, usage, stage tabs redesign, health/agy cards, drag-safe scroll, and BackHandler/nav persistence", async () => {
  const scrollCalls: Array<{ testID?: string; opts?: { animated?: boolean } }> = [];
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  const chatDraftDisk = new Map<string, Record<string, unknown>>();
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  let lastChatWatchInput: { chatUri?: string | null } | null = null;

  const mainChatUri = "ahp-chat:/main-r2";
  const stageChatUri = "ahp-chat:/stage-r2";
  const sessionUri = "ahp-session:/r2222222-0000-0000-0000-000000000001";

  const makeR2Detail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
    resource: sessionUri,
    chatUri: mainChatUri,
    defaultChat: mainChatUri,
    title: "Round 2 综合验证",
    provider: "copilotcli",
    status: 40,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\alpha",
    folderName: "alpha",
    workspaceless: false,
    model: "openrouter/provider/deepseek-r1",
    modifiedAt: "2026-11-26T09:00:00Z",
    createdAt: "2026-11-26T08:50:00Z",
    chats: [
      {
        resource: mainChatUri,
        title: "主对话",
        status: 40,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: "2026-11-26T09:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
      {
        resource: stageChatUri,
        title: "Explore Subagent",
        status: 33,
        statusKey: "idle",
        statusLabel: "idle",
        modifiedAt: "2026-11-26T08:55:00Z",
        isDefault: false,
        originKind: "tool",
        toolCallId: "tc-explore-1",
        interactivity: "read-only",
      },
    ],
    inputNeeded: [
      {
        id: "ask-rich",
        kind: "chatInput",
        chatUri: mainChatUri,
        label: "待回答：方案确认",
        requestId: "req-rich-ui",
        title: "选择发布方式",
        message: "请阅读以下 **详细说明** 再选择",
        description: "背景：用于验证手机端完整渲染",
        planReview: { title: "变更计划", content: "- 步骤 1\n- 步骤 2" },
        questions: [
          {
            id: "choice",
            kind: "single-select",
            title: "部署策略",
            message: "选哪一种？",
            description: "说明：**灰度发布** 风险更低，支持即时回滚。",
            required: true,
            allowFreeformInput: true,
            options: [
              { id: "canary", label: "灰度发布", description: "先切 10% 流量" },
              { id: "full", label: "全量发布", description: "一次性切换全部流量" },
            ],
          },
        ],
      },
      {
        id: "tool-rich",
        kind: "toolConfirmation",
        chatUri: mainChatUri,
        label: "待确认工具",
        turnId: "turn-2",
        toolCallId: "tc-term-9",
        toolName: "run_in_terminal",
        toolDisplayName: "终端命令",
        confirmationTitle: "允许运行测试脚本？",
        confirmationMessage: "将运行 `npm test` 并校验输出。",
        disclaimer: "不会修改线上数据",
        riskAssessment: "低风险：只读验证",
        toolInput: '{"command":"npm test"}',
        toolOptions: [
          { id: "allow-once", label: "允许一次", description: "仅本次放行", kind: "approve" },
          { id: "deny", label: "拒绝", kind: "deny" },
        ],
        isResultConfirmation: false,
      },
    ],
    pendingMessages: [
      {
        id: "q-existing-1",
        kind: "queued",
        text: "已有排队消息",
        model: "claude-opus-4.6",
        thinking: "high",
      },
    ],
    activeClients: [{ clientId: "9241dfc6-dead", toolsCount: 1 }],
    sessionUsage: {
      totalCredits: 2.5,
      totalInputTokens: 4200,
      totalOutputTokens: 850,
      totalCacheReadTokens: 1200,
      totalCost: null,
      hasCredits: true,
    },
    health: {
      state: "stalled_client_tool",
      label: "客户端工具无响应",
      detail: "客户端 9241dfc6 超过 3 分钟未响应 tool_search_tool",
      stalledSeconds: 185,
      stuckToolName: "Search tools",
      stuckClientId: "9241dfc6-dead",
      canRetry: true,
      agyRun: {
        runId: "20260110-091500-aa0011",
        alive: true,
        status: "running",
        model: "gemini-2.5-pro",
        cwd: "C:\\work\\alpha",
        startedAt: "2026-11-26T09:15:00Z",
        updatedAt: "2026-11-26T09:16:00Z",
        elapsedSeconds: 60,
        lastLine: "Gemini 正在修改测试文件",
        toolSteps: 3,
        changesSummary: null,
      },
    },
    turns: [
      {
        id: "turn-1",
        turnNumber: 1,
        startedAt: "2026-11-26T08:50:00Z",
        userText: "探索代码库",
        model: "claude-opus-4.6",
        usage: {
          model: "claude-opus-4.6",
          inputTokens: 2000,
          outputTokens: 400,
          cacheReadTokens: 600,
          credits: 1.5,
          sessionCredits: 1.5,
          cost: 1.5,
          durationMs: 3200,
        },
        toolCalls: [
          { id: "tc-explore-1", name: "subagent", displayName: "Explore", arg: "src", status: "completed" },
        ],
        assistantParts: ["前段分析", "后段结论"],
        finalAssistantText: "前段分析\n\n后段结论",
        inputRequests: [],
        errors: [],
        state: "complete",
      },
      {
        id: "turn-2",
        turnNumber: 2,
        startedAt: "2026-11-26T08:58:00Z",
        userText: "执行修复",
        model: "openrouter/provider/deepseek-r1",
        usage: {
          model: "openrouter/provider/deepseek-r1",
          inputTokens: 2200,
          outputTokens: 450,
          cacheReadTokens: 600,
          credits: 1.0,
          sessionCredits: 2.5,
          cost: null,
          durationMs: 2400,
        },
        toolCalls: [],
        assistantParts: ["正在流式回复…"],
        finalAssistantText: "正在流式回复…",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 2,
    turnOffset: 0,
    source: "ahp",
    activity: "正在执行…",
    ...overrides,
  });

  const sessionsList: SessionSummary[] = [
    {
      ...SAMPLE_SESSIONS[0],
      resource: sessionUri,
      defaultChat: mainChatUri,
      title: "Round 2 综合验证",
      status: 40,
      statusKey: "running",
      statusLabel: "running",
      health: {
        state: "stalled_client_tool",
        label: "客户端工具无响应",
        detail: "客户端超时",
      },
    },
  ];

  setHarness({
    onScrollToEnd: (ev) => scrollCalls.push(ev),
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.chat-draft.get") {
        const uri = (input as { sessionUri: string }).sessionUri;
        return { draft: chatDraftDisk.get(uri) ?? null };
      }
      if (method === "vsc.chat-draft.save") {
        const { sessionUri: uri, draft } = input as { sessionUri: string; draft: Record<string, unknown> | null };
        if (draft) chatDraftDisk.set(uri, draft);
        else chatDraftDisk.delete(uri);
        return { saved: true };
      }
      if (method === "vsc.draft.get") return { draft: null };
      if (method === "vsc.draft.save") return { saved: true };
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "openrouter/provider/deepseek-r1",
          defaultThinking: null,
          models: [
            {
              id: "openrouter/provider/deepseek-r1",
              name: "DeepSeek Chat",
              policyState: "enabled",
              thinkingLevels: [],
              isDefault: true,
            },
            {
              id: "claude-opus-4.6",
              name: "Claude Opus 4.6",
              policyState: "enabled",
              thinkingLevels: ["low", "high"],
              isDefault: false,
            },
          ],
          folders: [],
        };
      }
      if (method === "vsc.chat.send") {
        const inp = input as { mode?: string };
        return {
          resource: sessionUri,
          chatUri: mainChatUri,
          mode: inp.mode || "send",
          pendingId: inp.mode === "steer" ? "steer-99" : "queue-99",
          message: inp.mode === "steer" ? "已插队" : "已排队",
          deduplicated: false,
        };
      }
      if (method === "vsc.pending.edit") {
        const inp = input as { id: string; kind: "steering" | "queued"; prompt: string };
        return {
          resource: sessionUri,
          chatUri: mainChatUri,
          id: inp.id,
          kind: inp.kind,
          text: inp.prompt,
          message: "已更新",
          deduplicated: false,
        };
      }
      if (method === "vsc.pending.remove") {
        const inp = input as { id: string; kind: "steering" | "queued" };
        return {
          resource: sessionUri,
          chatUri: mainChatUri,
          id: inp.id,
          kind: inp.kind,
          message: "已移除",
          deduplicated: false,
        };
      }
      if (method === "vsc.client.release") {
        const inp = input as { clientId: string };
        return { resource: sessionUri, clientId: inp.clientId, message: "已解绑客户端" };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: sessionsList.length,
          sessions: sessionsList,
          updatedAt: "2026-11-26T09:00:00Z",
        });
      }
      if (method === "vsc.chat.watch") {
        lastChatWatchInput = input as Record<string, unknown>;
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        const requestedChat = (input as { chatUri?: string | null }).chatUri;
        onEvent({
          type: "snapshot",
          detail: makeR2Detail({ chatUri: requestedChat || mainChatUri }),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-26T09:00:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );

  // 1. List shows health pill ("客户端工具无响应")
  const listTexts = renderer.root
    .findAllByType("Text" as never)
    .map((n) => (Array.isArray(n.props.children) ? n.props.children.join("") : String(n.props.children ?? "")));
  assert.ok(listTexts.some((t) => t.includes("客户端工具无响应")));

  // Open detail
  act(() => {
    renderer.root.findByProps({ testID: "vsc-session-row-r2222222" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  // 2. KeyboardAvoidingView uses safe iOS compact offset (>= 96, fallback 112)
  const kav = renderer.root.findByType("KeyboardAvoidingView" as never);
  assert.ok(kav.props.keyboardVerticalOffset >= 96, `expected offset >= 96, got ${kav.props.keyboardVerticalOffset}`);

  // 3. Item 7: Per-turn usage & session total usage rendered
  assert.ok(renderer.root.findByProps({ testID: "vsc-session-usage" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-turn-usage-0" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-turn-usage-1" }));

  // 4. Item 2: Question description, request message/description, planReview, and tool confirmation details rendered
  assert.ok(renderer.root.findByProps({ testID: "vsc-input-message-req-rich-ui" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-input-desc-req-rich-ui" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-input-plan-req-rich-ui" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-q-desc-choice" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-tool-confirm-msg-tc-term-9" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-tool-disclaimer-tc-term-9" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-tool-opt-desc-tc-term-9-allow-once" }));

  // 5. Item 9 / Part A: Health alert, Antigravity run card, and Release Client action
  assert.ok(renderer.root.findByProps({ testID: "vsc-health-alert" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-agy-run-card" }));
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-health-release-client" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.ok(rpcCalls.some((c) => c.method === "vsc.client.release"));

  // 6. Item 8: Stage tabs hidden from horizontal bar, accessible via inline button & 阶段 drawer, sticky banner on read-only view
  assert.ok(renderer.root.findByProps({ testID: "vsc-stages-toggle" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-turn-stages-0" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-stages-toggle" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-stages-drawer" }));
  act(() => {
    renderer.root.findByProps({ testID: `vsc-stage-item-${stageChatUri}` }).props.onPress();
  });
  assert.equal((lastChatWatchInput as { chatUri?: string | null } | null)?.chatUri, stageChatUri);
  assert.ok(renderer.root.findByProps({ testID: "vsc-detail-scroll" }), "switching stage chat must not unmount ScrollView");
  assert.ok(renderer.root.findByProps({ testID: "vsc-stage-banner" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-stage-return-main" }).props.onPress();
  });
  const returnedChat = (lastChatWatchInput as { chatUri?: string | null } | null)?.chatUri;
  assert.ok(returnedChat == null || returnedChat === mainChatUri, "return-main must watch the default chat");

  // 7. Item 0: User drag blocks streaming auto-follow even when near bottom
  const scrollView = renderer.root.findByProps({ testID: "vsc-detail-scroll" });
  act(() => {
    scrollView.props.onContentSizeChange(390, 1200);
  });
  const callsAfterInit = scrollCalls.length;
  act(() => {
    scrollView.props.onScrollBeginDrag();
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeR2Detail({
        turns: [
          makeR2Detail().turns[0],
          { ...makeR2Detail().turns[1], assistantParts: ["正在流式回复…继续输出"], finalAssistantText: "正在流式回复…继续输出" },
        ],
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-26T09:00:05Z",
    });
    scrollView.props.onContentSizeChange(390, 1300);
  });
  assert.equal(scrollCalls.length, callsAfterInit, "must NEVER auto-scroll while user is actively dragging");
  act(() => {
    scrollView.props.onScrollEndDrag();
  });

  // 8. Item 1 & 6: Steer & Queue + Safe Pending Edit-to-Draft/Remove + Follow-up Model/Thinking Picker
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-messages" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-existing-1" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("已编辑排队内容");
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "must NEVER dispatch non-atomic vsc.pending.edit");
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-still-queued-notice" }), "must clearly explain original queued item is unchanged");

  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-existing-1" }).props.onPress();
  });
  assert.ok(
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm" }),
    "manual pending removal must require confirmation before dispatching RPC",
  );
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 0);
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.ok(rpcCalls.some((c) => c.method === "vsc.pending.remove"));

  // Composer is already open with the converted draft; pick Claude Opus 4.6 + thinking "high", edit prompt, confirm steer!
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  assertAllTextInputsImeSafe(renderer.root);
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-opt-claude-opus-4.6" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-think-high" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("插队指令内容");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-steer" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-confirm" }), "steer must go through explicit confirmation");
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 20));
  });
  const steerCall = rpcCalls.find((c) => c.method === "vsc.chat.send");
  assert.ok(steerCall);
  assert.equal((steerCall.input as { mode?: string }).mode, "steer");
  assert.equal((steerCall.input as { model?: string }).model, "claude-opus-4.6");
  assert.equal((steerCall.input as { thinking?: string }).thinking, "high");

  // 9. Item 3: Per-chat follow-up draft & in-progress question draft survive Back -> Re-enter!
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("未发送的追问草稿");
    renderer.root.findByProps({ testID: "vsc-q-opt-choice-0" }).props.onPress();
  });
  // Navigate back via Android BackHandler (also tests Item 4!)
  const emitBack = (globalThis as Record<string, unknown>).__VSC_EMIT_BACK__ as () => boolean;
  let handled = false;
  act(() => {
    handled = emitBack();
  });
  assert.equal(handled, true, "hardwareBackPress in detail view should navigate to list instead of exiting plugin");
  assert.ok(renderer.root.findByProps({ testID: "vsc-list-search" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-session-draft-badge-r2222222" }), "list row should display 草稿 badge");

  // Re-enter chat -> follow-up draft & question selection both restored!
  act(() => {
    renderer.root.findByProps({ testID: "vsc-session-row-r2222222" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(findNativeInput(renderer.root, "vsc-followup-input").props.defaultValue, "未发送的追问草稿");
  assert.equal(renderer.root.findByProps({ testID: "vsc-q-opt-choice-0" }).props.accessibilityState.selected, true);

  // 10. Item 4: Remounting VscodeChatsShell restores active detail screen (mitigates accidental unmount/swipe)
  act(() => {
    renderer.unmount();
  });
  const remounted = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );
  assert.ok(remounted.renderer.root.findByProps({ testID: "vsc-chat-detail" }), "shell remount preserves active chat detail");
  act(() => {
    remounted.renderer.unmount();
  });
});

test("model/thinking hydration, truthful DeepSeek notice, and propagation work across New Chat and follow-up/steer/queue/edit", async () => {
  const deepseekId = "openrouter/provider/deepseek-r1";
  const claudeId = "claude-opus-4.6";
  const sessionUri = "ahp-session:/mt-11111111-0000-0000-0000-000000000001";
  const chatUri = "ahp-chat:/mt-22222222-0000-0000-0000-000000000001";
  const rpcCalls: Array<{ method: string; input: unknown }> = [];

  const composeOptions = {
    connected: true,
    hostError: null,
    defaultModel: deepseekId,
    defaultThinking: null,
    models: [
      { id: deepseekId, name: "DeepSeek Chat", policyState: "enabled", thinkingLevels: [], isDefault: true },
      { id: claudeId, name: "Claude Opus 4.6", policyState: "enabled", thinkingLevels: ["low", "medium", "high"], isDefault: false },
    ],
    folders: [{ path: "C:\\work\\repo", name: "repo", sessionCount: 1 }],
  };

  const makeDetail = (): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Model Hydration Test",
    provider: "copilotcli",
    status: 1,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: claudeId,
    modifiedAt: "2026-11-27T01:00:00Z",
    createdAt: "2026-11-27T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: 1, statusKey: "running", statusLabel: "running", modifiedAt: "2026-11-27T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages: [
      { id: "q-mt-1", kind: "queued", text: "原有排队任务", model: claudeId, thinking: "high" },
    ],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-27T01:00:00Z",
        userText: "running task",
        model: claudeId,
        toolCalls: [],
        assistantParts: ["正在运行…"],
        reasoningParts: [],
        finalAssistantText: "正在运行…",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.compose.options") return composeOptions;
      if (method === "vsc.compose.draft.get") return { draft: null };
      if (method === "vsc.compose.draft.save") return { saved: true };
      if (method === "vsc.chat-draft.get") return { draft: null };
      if (method === "vsc.chat-draft.save") return { saved: true };
      if (method === "vsc.chat.create") {
        const inp = input as { model?: string; title?: string; cwd?: string | null; workspaceless?: boolean };
        return {
          resource: sessionUri,
          chatUri,
          title: inp.title || "新建对话",
          model: inp.model || deepseekId,
          folder: inp.workspaceless ? "(workspaceless)" : inp.cwd || "C:\\work\\repo",
          workspaceless: Boolean(inp.workspaceless),
          deduplicated: false,
        };
      }
      if (method === "vsc.chat.send") {
        const inp = input as { model?: string; mode?: string };
        return {
          resource: sessionUri,
          chatUri,
          mode: inp.mode === "steer" ? "steering" : inp.mode === "queue" ? "queued" : "turn",
          pendingId: "p-new-1",
          model: inp.model || deepseekId,
          deduplicated: false,
        };
      }
      if (method === "vsc.pending.edit") {
        const inp = input as { id: string; kind: "steering" | "queued"; prompt: string; model?: string; thinking?: string | null };
        return {
          resource: sessionUri,
          chatUri,
          id: inp.id,
          kind: inp.kind,
          text: inp.prompt,
          model: inp.model ?? deepseekId,
          thinking: inp.thinking ?? null,
          message: "已更新",
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 1,
          sessions: [
            {
              resource: sessionUri,
              defaultChat: chatUri,
              title: "Model Hydration Test",
              provider: "copilotcli",
              status: 1,
              statusKey: "running",
              statusLabel: "running",
              active: true,
              folder: "C:\\work\\repo",
              folderName: "repo",
              workspaceless: false,
              workingDirectories: ["C:\\work\\repo"],
              chatCount: 1,
              chats: [],
              model: claudeId,
              external: false,
              createdAt: "2026-11-27T00:55:00Z",
              modifiedAt: "2026-11-27T01:00:00Z",
            },
          ],
          updatedAt: "2026-11-27T01:00:00Z",
        });
      }
      if (method === "vsc.chat.watch") {
        onEvent({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-27T01:00:00Z",
        });
      }
      return () => {};
    },
  });

  // Part A: New Chat modal — DeepSeek hides muted thinking-unavailable text by default (revealed on demand via info toggle); switching Claude high -> DeepSeek clears thinking
  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-thinking-unavailable" }).length, 0, "DeepSeek Chat must hide thinking-unavailable hint until tapped on demand");
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-thinking-info-toggle" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-thinking-unavailable" }), "DeepSeek Chat must show truthful thinking-unavailable notice on demand");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-thinking-section" }).length, 0);
  assertAllTextThemed(renderer.root, DARK_THEME);

  // Switch to Claude Opus 4.6, pick high, then switch back to DeepSeek Chat
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-model-toggle" }).props.onPress();
  });
  const claudeNewBtn = renderer.root
    .findAllByType("Pressable" as never)
    .find((p) => p.findAllByType("Text" as never).some((t) => String(t.props.children).includes(claudeId)));
  assert.ok(claudeNewBtn);
  act(() => {
    claudeNewBtn.props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-thinking-section" }));
  act(() => {
    renderer.root.findByProps({ testID: "vsc-thinking-high" }).props.onPress();
  });
  // Switch back to DeepSeek Chat
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-model-toggle" }).props.onPress();
  });
  const dsNewBtn = renderer.root
    .findAllByType("Pressable" as never)
    .find((p) => p.findAllByType("Text" as never).some((t) => String(t.props.children).includes(deepseekId)));
  assert.ok(dsNewBtn);
  act(() => {
    dsNewBtn.props.onPress();
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-new-thinking-unavailable" }).length, 0);
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-thinking-info-toggle" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-new-thinking-unavailable" }));

  act(() => {
    findNativeInput(renderer.root, "vsc-new-prompt-input").props.onChangeText("新建 DeepSeek 任务");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-new-next-confirm" }).props.onPress();
  });
  const confirmModelText = renderer.root.findByProps({ testID: "vsc-new-confirm-model" }).props.children;
  const confirmStr = Array.isArray(confirmModelText) ? confirmModelText.join("") : String(confirmModelText);
  assert.match(confirmStr, /未暴露可调思考档位/);
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-new-submit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  const createCall = rpcCalls.find((c) => c.method === "vsc.chat.create");
  assert.ok(createCall);
  assert.equal((createCall.input as { model?: string }).model, deepseekId);
  assert.equal((createCall.input as { thinking?: string | null }).thinking, null);

  // Part B: Now on ChatDetail (model = claude-opus-4.6). Select thinking "high" WITHOUT re-picking model -> BOTH must propagate!
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-think-high" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("保持当前模型并启用 high");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-steer" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  const steerCall = rpcCalls.find((c) => c.method === "vsc.chat.send");
  assert.ok(steerCall);
  assert.equal((steerCall.input as { model?: string }).model, claudeId);
  assert.equal((steerCall.input as { thinking?: string | null }).thinking, "high");

  // Switch follow-up model to DeepSeek Chat -> thinking must drop to null and picker shows truthful unavailable notice
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: `vsc-followup-model-opt-${deepseekId}` }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-thinking-unavailable" }));
  assertAllTextThemed(renderer.root, DARK_THEME);
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("切回 DeepSeek 排队");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-queue" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  const sendCalls = rpcCalls.filter((c) => c.method === "vsc.chat.send");
  assert.equal(sendCalls.length, 2);
  assert.equal((sendCalls[1].input as { model?: string }).model, deepseekId);
  assert.equal((sendCalls[1].input as { thinking?: string | null }).thinking, null);

  // Edit pending message q-mt-1 (claude + high) -> switch to DeepSeek -> converts safely to draft with model=deepseek, thinking=null, ZERO vsc.pending.edit
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-mt-1" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-model-toggle" }).props.onPress();
  });
  act(() => {
    renderer.root.findByProps({ testID: `vsc-followup-model-opt-${deepseekId}` }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("改为 DeepSeek 执行");
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "must never call vsc.pending.edit");
  const draftAfterSwitch = getMemoryChatDraft(sessionUri);
  assert.equal(draftAfterSwitch?.prompt, "改为 DeepSeek 执行");
  assert.equal(draftAfterSwitch?.model, deepseekId);
  assert.equal(draftAfterSwitch?.thinking, null);

  act(() => {
    renderer.unmount();
  });
});

test("consumed pending-message edit preserves unsent text as draft without auto-sending or recreating, and initialSessionUri overrides persisted newChatOpen", async () => {
  const sessionUri = "ahp-session:/race-11111111-0000-0000-0000-000000000001";
  const chatUri = "ahp-chat:/race-22222222-0000-0000-0000-000000000001";
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  let rejectEditAsGone = false;

  const makeRaceDetail = (pendingMessages: SessionDetail["pendingMessages"]): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Queue Race Test",
    provider: "copilotcli",
    status: 1,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "openrouter/provider/deepseek-r1",
    modifiedAt: "2026-11-27T01:00:00Z",
    createdAt: "2026-11-27T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: 1, statusKey: "running", statusLabel: "running", modifiedAt: "2026-11-27T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages,
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-27T01:00:00Z",
        userText: "task",
        model: "openrouter/provider/deepseek-r1",
        toolCalls: [],
        assistantParts: ["运行中…"],
        reasoningParts: [],
        finalAssistantText: "运行中…",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          defaultModel: "openrouter/provider/deepseek-r1",
          defaultThinking: null,
          models: [
            { id: "openrouter/provider/deepseek-r1", name: "DeepSeek Chat", policyState: "enabled", thinkingLevels: [], isDefault: true },
          ],
          folders: [],
        };
      }
      if (method === "vsc.compose.draft.get") return { draft: null };
      if (method === "vsc.chat-draft.get") return { draft: null };
      if (method === "vsc.chat-draft.save") return { saved: true };
      if (method === "vsc.pending.edit") {
        if (rejectEditAsGone) {
          throw new Error("该排队消息已被消费或移除（PENDING_MESSAGE_GONE）");
        }
        return { resource: sessionUri, chatUri, id: "x", kind: "queued", text: "ok", message: "已更新", deduplicated: false };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeRaceDetail([{ id: "q-race-1", kind: "queued", text: "原始排队内容", model: null, thinking: null }]),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-27T01:00:00Z",
        });
      }
      return () => {};
    },
  });

  // First mount with openComposeOnMount=true to set persistedNavState.newChatOpen=true, then unmount
  const first = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  act(() => {
    first.renderer.unmount();
  });

  // Remount with explicit initialSessionUri -> must clear newChatOpen and land directly on ChatDetail
  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-chat-detail" }), "initialSessionUri must open chat detail even if newChatOpen was previously persisted");

  // Scenario A: Snapshot removes q-race-1 while user is actively editing it
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-race-1" }).props.onPress();
  });
  const unsentA = "我写了很久的新修改内容，绝对不能丢！";
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText(unsentA);
  });
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeRaceDetail([]),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:01:00Z",
    });
    await new Promise((r) => setTimeout(r, 25));
  });

  // Composer must stay open with unsent text preserved as draft, notice visible, and ZERO send/edit RPCs fired!
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-editor" }), "composer must remain open to preserve unsent text");
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-consumed-notice" }), "must explain why editing switched to draft");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-pending-save-edit" }).length, 0, "must exit pending-edit mode");
  const savedDraftCallsA = rpcCalls.filter((c) => c.method === "vsc.chat-draft.save");
  assert.ok(
    savedDraftCallsA.some((c) => (c.input as { draft?: { prompt?: string } })?.draft?.prompt === unsentA),
    "unsent edited text must be persisted as a per-chat draft",
  );
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0, "must NEVER auto-send preserved draft");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "must NEVER recreate consumed queue item");
  assertAllTextThemed(renderer.root, DARK_THEME);

  // Scenario B: Save while q-race-2 is still queued -> converts safely to distinct draft without calling vsc.pending.edit or vsc.chat.send,
  // explicitly explains original queued item is unchanged, AND updates notice on late transition when q-race-2 later leaves the queue!
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeRaceDetail([{ id: "q-race-2", kind: "queued", text: "第二条排队", model: null, thinking: null }]),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:02:00Z",
    });
    await new Promise((r) => setTimeout(r, 15));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-race-2" }).props.onPress();
  });
  const unsentB = "仍在队列时保存为草稿的修改内容";
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText(unsentB);
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-editor" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-preserved-edits-banner" }));
  const stillQueuedNoticeNode = renderer.root.findByProps({ testID: "vsc-pending-still-queued-notice" });
  const stillQueuedNoticeText = String(stillQueuedNoticeNode.props.children);
  assert.match(stillQueuedNoticeText, /不会被修改|原内容执行/, "still-queued notice must explicitly say original queued message is unchanged");
  const savedDraftCallsB = rpcCalls.filter((c) => c.method === "vsc.chat-draft.save");
  assert.ok(
    savedDraftCallsB.some((c) => {
      const d = (c.input as { draft?: { prompt?: string; preservedEdits?: Array<{ text?: string }> } })?.draft;
      return d?.prompt === unsentA && Boolean(d?.preservedEdits?.some((pe) => pe.text === unsentB));
    }),
    "saving while queued must preserve edited text distinctly in preservedEdits without overwriting existing ordinary draft",
  );
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "must NEVER dispatch vsc.pending.edit");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0, "must NEVER auto-send in save handler");

  // Late transition: q-race-2 now disappears from queue -> notice updates live to consumed state, draft stays intact, ZERO auto-send
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeRaceDetail([]),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:02:10Z",
    });
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-consumed-notice" }), "late transition must update notice to consumed");
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, unsentA);
  assert.equal(getMemoryChatDraft(sessionUri)?.preservedEdits?.[0].text, unsentB);
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0);
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });
});

test("safe pending-edit UX preserves dual drafts across unmount/reopen, uses truthful running vs idle confirmation, and visibly surfaces draft save errors/conflicts without data loss", async () => {
  const sessionUri = "ahp-session:/dual-draft-1";
  const chatUri = "ahp-chat:/dual-draft-c1";
  const oldDraftText = "previous ordinary follow-up draft";
  const editedQueueText = "edited queued text that must not be lost";

  let storedDiskDraft: Record<string, unknown> | null = {
    sessionUri,
    prompt: oldDraftText,
    model: null,
    thinking: null,
    inputDrafts: {},
    updatedAt: "2026-11-27T01:00:00.000Z",
    revision: 1,
  };
  let saveMode: "ok" | "conflict" | "error" = "ok";
  let getShouldFail = false;
  const savedDraftHistory: Array<{ prompt?: string; preservedEdits?: Array<{ id: string; text: string }>; revision?: number; updatedAt?: string }> = [];
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  const rpcCalls: Array<{ method: string; input: unknown }> = [];

  const makeDetail = (
    pendingMessages: SessionDetail["pendingMessages"],
    statusKey: "running" | "idle" = "running",
  ): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Dual Draft Preservation",
    provider: "copilotcli",
    status: statusKey === "running" ? 1 : 33,
    statusKey,
    statusLabel: statusKey,
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-27T01:00:00Z",
    createdAt: "2026-11-27T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: statusKey === "running" ? 1 : 33, statusKey, statusLabel: statusKey, modifiedAt: "2026-11-27T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages,
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-27T01:00:00Z",
        userText: "task",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: [statusKey === "running" ? "running" : "done"],
        reasoningParts: [],
        finalAssistantText: statusKey === "running" ? "running" : "done",
        inputRequests: [],
        errors: [],
        state: statusKey === "running" ? "running" : "complete",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
          folders: [],
        };
      }
      if (method === "vsc.compose.draft.get") return { draft: null };
      if (method === "vsc.chat-draft.get") {
        if (getShouldFail) throw new Error("chat-drafts.json is corrupted (invalid JSON)");
        return { draft: storedDiskDraft };
      }
      if (method === "vsc.chat-draft.save") {
        if (saveMode === "error") {
          throw new Error("disk full EIO");
        }
        if (saveMode === "conflict") {
          return {
            saved: false,
            reason: "conflict",
            currentRevision: 50,
            currentUpdatedAt: "2026-11-27T02:00:00.000Z",
            currentDraft: {
              sessionUri,
              prompt: "other device unsent draft",
              model: null,
              thinking: null,
              revision: 50,
              updatedAt: "2026-11-27T02:00:00.000Z",
            },
          };
        }
        const d = (input as { draft: Record<string, unknown> | null; revision?: number }).draft;
        const rev = (d?.revision as number | undefined) ?? (input as { revision?: number }).revision ?? 1;
        storedDiskDraft = d;
        if (d) savedDraftHistory.push(d as (typeof savedDraftHistory)[number]);
        return { saved: true, reason: "ok", currentRevision: rev, currentUpdatedAt: (d?.updatedAt as string) ?? new Date().toISOString() };
      }
      if (method === "vsc.chat.send") {
        const inp = input as { mode?: string; model?: string };
        return {
          resource: sessionUri,
          chatUri,
          turnId: "t-new",
          pendingId: inp.mode === "queue" ? "q-new" : inp.mode === "steer" ? "s-new" : null,
          mode: inp.mode === "steer" ? "steering" : inp.mode === "queue" ? "queued" : "turn",
          title: "Dual Draft Preservation",
          model: inp.model || "claude-opus-4.6",
          thinking: null,
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail([{ id: "q1", kind: "queued", text: "original queued", model: null, thinking: null }], "running"),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-27T01:00:00Z",
        });
      }
      return () => {};
    },
  });

  // 1. Pre-existing ordinary draft + pending edit save while still queued -> preserves BOTH distinctly with ZERO vsc.pending.edit & ZERO auto-send
  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, oldDraftText);

  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q1" }).props.onPress();
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-non-atomic-hint" }));
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText(editedQueueText);
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "must NEVER dispatch vsc.pending.edit");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0, "must NEVER auto-send in save handler");
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-editor" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-preserved-edits-banner" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-still-queued-notice" }));
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, oldDraftText, "ordinary draft must remain completely untouched");
  assert.equal(getMemoryChatDraft(sessionUri)?.preservedEdits?.[0].text, editedQueueText);

  // 2. Running-state confirmation: in a running conversation, queueing the converted edit shows running-state confirmation (NOT idle!)
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-queue" }).props.onPress();
  });
  const runningConfirmTitle = String(renderer.root.findByProps({ testID: "vsc-followup-confirm-title" }).props.children);
  assert.match(runningConfirmTitle, /运行中.*排队/, "running conversation confirmation must NOT be mislabeled as idle");
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-back" }).props.onPress();
  });

  // 3. Conversation finishes (becomes idle) -> user chooses ordinary follow-up confirmation -> sends ONLY the recovered text, preserving old ordinary draft!
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail([], "idle"),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:00:20Z",
    });
    await new Promise((r) => setTimeout(r, 20));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-next" }).props.onPress();
  });
  const idleConfirmTitle = String(renderer.root.findByProps({ testID: "vsc-followup-confirm-title" }).props.children);
  assert.match(idleConfirmTitle, /发送追问/);

  // Flip back to running while confirm is open -> must immediately switch away from idle label!
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail([], "running"),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:00:25Z",
    });
    await new Promise((r) => setTimeout(r, 15));
  });
  const flippedTitle = String(renderer.root.findByProps({ testID: "vsc-followup-confirm-title" }).props.children);
  assert.match(flippedTitle, /非空闲|正在运行/, "must never mislabel a newly-running conversation as idle");
  assert.ok(renderer.root.findByProps({ testID: "vsc-followup-confirm-queue" }));

  // Return to idle and confirm ordinary follow-up send
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail([], "idle"),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-27T01:00:30Z",
    });
    await new Promise((r) => setTimeout(r, 15));
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  const sendCalls = rpcCalls.filter((c) => c.method === "vsc.chat.send");
  assert.equal(sendCalls.length, 1);
  assert.equal((sendCalls[0].input as { mode?: string; prompt?: string }).mode, "send");
  assert.equal((sendCalls[0].input as { prompt?: string }).prompt, editedQueueText);
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, oldDraftText, "sending recovered draft must leave pre-existing ordinary draft intact");

  // 4. Draft conflict & storage failure UI: server conflict warns visibly and "合并保留两者" keeps BOTH conflicting drafts!
  saveMode = "conflict";
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  const localConflictText = "local unsent text during conflict";
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText(localConflictText);
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-draft-save-warning" }), "server conflict rejection must show visible warning");
  assert.ok(renderer.root.findByProps({ testID: "vsc-draft-keep-both" }), "conflict warning must offer Keep Both resolution");
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, localConflictText, "unsent text must remain in memory on conflict");

  saveMode = "ok";
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-draft-keep-both" }).props.onPress();
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-draft-save-warning" }).length, 0, "warning clears after successful merge save");
  const afterMerge = getMemoryChatDraft(sessionUri);
  assert.equal(afterMerge?.prompt, localConflictText);
  assert.ok(
    afterMerge?.conflictSnapshots?.some((s) => s.prompt === "other device unsent draft"),
    "Keep Both must preserve the conflicting server draft as a separate whole snapshot without discarding either side",
  );

  // 5. Draft save RPC rejection shows warning + Retry succeeds
  saveMode = "error";
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText(localConflictText + " v2");
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 420));
  });
  assert.ok(renderer.root.findByProps({ testID: "vsc-draft-save-warning" }), "RPC persistence error must show visible warning");
  saveMode = "ok";
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-draft-retry-save" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-draft-save-warning" }).length, 0);

  // Unmount & reopen: persisted dual drafts survive from daemon disk!
  act(() => {
    renderer.unmount();
  });
  clearAllMemoryChatDrafts();
  const reopened = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, localConflictText + " v2");
  assert.ok(getMemoryChatDraft(sessionUri)?.conflictSnapshots?.some((s) => s.prompt === "other device unsent draft"));
  act(() => {
    reopened.renderer.unmount();
  });

  // 6. Corrupted draft file read failure surfaces visible error banner (never silently swallowed)
  clearAllMemoryChatDrafts();
  getShouldFail = true;
  const corruptView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.ok(corruptView.renderer.root.findByProps({ testID: "vsc-draft-load-error" }), "corrupted draft read failure must surface visibly");
  assertAllTextThemed(corruptView.renderer.root, DARK_THEME);
  act(() => {
    corruptView.renderer.unmount();
  });
});

test("end-to-end real draft handlers: local typing never fabricates server ACK or overwrites remote draft, late GET surfaces conflict, lossless Keep Both preserves same-id edits & divergent question answers, and destructive overwrite requires two-step confirmation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-comp-e2e-drafts-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  const sessionUri = "ahp-session:/e2e-cross-client-1";
  const chatUri = "ahp-chat:/e2e-cross-client-c1";

  const makeSimpleDetail = (): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Cross-Client E2E",
    provider: "copilotcli",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    folder: "C:\\work\\demo",
    folderName: "demo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-27T11:00:00Z",
    createdAt: "2026-11-27T10:50:00Z",
    chats: [
      {
        resource: chatUri,
        title: "Main",
        status: 33,
        statusKey: "idle",
        statusLabel: "idle",
        modifiedAt: "2026-11-27T11:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [
      {
        id: "ask-e2e",
        kind: "chatInput",
        chatUri,
        label: "待回答",
        requestId: "req-e2e",
        title: "确认选项",
        message: "请选择",
        questions: [
          {
            id: "q1",
            kind: "single-select",
            title: "策略",
            message: "策略？",
            options: [
              { id: "local-opt", label: "本地选项" },
              { id: "remote-opt", label: "远端选项" },
            ],
          },
        ],
      },
    ],
    pendingMessages: [],
    activeClients: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  let holdGetPromise: (() => void) | null = null;
  let holdNextGet = false;

  try {
    setHarness({
      rpc: async (method, input) => {
        if (method === "vsc.chat-draft.get") {
          if (holdNextGet) {
            holdNextGet = false;
            await new Promise<void>((resolve) => {
              holdGetPromise = resolve;
            });
          }
          return handleGetChatDraft(input as Parameters<typeof handleGetChatDraft>[0]);
        }
        if (method === "vsc.chat-draft.save") {
          return handleSaveChatDraft(input as Parameters<typeof handleSaveChatDraft>[0]);
        }
        if (method === "vsc.draft.get") {
          return handleGetComposeDraft();
        }
        if (method === "vsc.draft.save") {
          return handleSaveComposeDraft(input as Parameters<typeof handleSaveComposeDraft>[0]);
        }
        if (method === "vsc.compose.options") {
          return {
            connected: true,
            hostError: null,
            defaultModel: "claude-opus-4.6",
            defaultThinking: null,
            models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
            folders: [],
          };
        }
        throw new Error("unexpected rpc: " + method);
      },
      subscribe: (method, _input, onEvent) => {
        if (method === "vsc.chat.watch") {
          onEvent({
            type: "snapshot",
            detail: makeSimpleDetail(),
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-27T11:00:00Z",
          });
        }
        return () => {};
      },
    });

    // Part A (Repro 1 exact end-to-end flow): empty mount -> remote client saves rev 1 -> local types twice -> remote preserved!
    const { renderer } = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 0, "empty slot GET must record authoritative generation 0");

    // Different remote client saves revision 1 on the real server
    const remoteSave = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: "remote client unsent draft",
        model: null,
        thinking: null,
        inputDrafts: { "req-e2e": { q1: { selected: "remote-opt" } } },
        preservedEdits: [
          {
            id: "shared-edit-1",
            kind: "queued",
            text: "remote edit sharing id",
            savedAt: "2026-11-27T11:00:05.000Z",
          },
        ],
        clientId: "other-phone-client",
        revision: 1,
        updatedAt: "2026-11-27T11:00:05.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(remoteSave.saved, true);
    assert.equal(remoteSave.currentRevision, 1);

    // Local user opens composer and types TWICE before debounce fires
    act(() => {
      renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
    });
    act(() => {
      findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("local keystroke 1");
    });
    // Local cache MUST NOT fabricate server ACK 1!
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 0, "first local edit must NEVER advance server ACK");
    act(() => {
      findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("local keystroke 2");
      renderer.root.findByProps({ testID: "vsc-q-opt-q1-0" }).props.onPress();
    });
    assert.equal(getServerAckDraftVersion(sessionUri)?.revision, 0, "second local edit must NEVER advance server ACK");

    // Let debounce fire -> real server MUST reject as conflict and preserve remote draft!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    const diskAfterLocalTyping = await handleGetChatDraft({ sessionUri });
    assert.equal(diskAfterLocalTyping.draft?.prompt, "remote client unsent draft", "remote draft must remain completely untouched on disk");
    assert.equal(diskAfterLocalTyping.currentRevision, 1);

    // Conflict UI shows preview, safe Keep Both, and two-step overwrite — NEVER a casual single-tap retry overwrite!
    assert.ok(renderer.root.findByProps({ testID: "vsc-draft-save-warning" }));
    assert.ok(renderer.root.findByProps({ testID: "vsc-draft-conflict-preview" }));
    assert.ok(renderer.root.findByProps({ testID: "vsc-draft-keep-both" }));
    assert.equal(
      renderer.root.findAllByProps({ testID: "vsc-draft-retry-save" }).length,
      0,
      "conflict state must NEVER show casual single-tap retry overwrite",
    );

    // Explicit two-step overwrite: Step 1 asks confirmation (does NOT overwrite yet), Cancel backs out cleanly
    act(() => {
      renderer.root.findByProps({ testID: "vsc-draft-overwrite-ask" }).props.onPress();
    });
    assert.ok(renderer.root.findByProps({ testID: "vsc-draft-overwrite-confirm" }));
    assert.equal((await handleGetChatDraft({ sessionUri })).draft?.prompt, "remote client unsent draft", "asking overwrite must not touch disk");
    act(() => {
      renderer.root.findByProps({ testID: "vsc-draft-overwrite-cancel" }).props.onPress();
    });

    // Safe "保留两份草稿" keeps local active draft untouched and stores remote as an exact whole snapshot!
    await act(async () => {
      renderer.root.findByProps({ testID: "vsc-draft-keep-both" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(renderer.root.findAllByProps({ testID: "vsc-draft-save-warning" }).length, 0);
    const mergedOnDisk = await handleGetChatDraft({ sessionUri });
    assert.equal(mergedOnDisk.currentRevision, 2);
    assert.equal(mergedOnDisk.draft?.prompt, "local keystroke 2");
    assert.equal(mergedOnDisk.draft?.conflictSnapshots?.length, 1);
    const snap = mergedOnDisk.draft?.conflictSnapshots?.[0];
    assert.equal(snap?.prompt, "remote client unsent draft");
    assert.equal(snap?.preservedEdits?.[0].id, "shared-edit-1");
    assert.equal(snap?.preservedEdits?.[0].text, "remote edit sharing id");
    assert.equal(
      snap?.inputDrafts?.["req-e2e"]?.q1?.selected,
      "remote-opt",
      "divergent remote question answer must be preserved as exact structured data during Keep Both",
    );

    // Trigger another conflict and verify explicit two-step overwrite succeeds ONLY after vsc-draft-overwrite-yes
    const remoteRev3 = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: "remote rev 3 draft",
        model: null,
        thinking: null,
        clientId: "other-phone-client",
        revision: 3,
        updatedAt: "2026-11-27T11:02:00.000Z",
      },
      expectedRevision: 2,
    });
    assert.equal(remoteRev3.saved, true);

    act(() => {
      findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("local intentional overwrite");
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.ok(renderer.root.findByProps({ testID: "vsc-draft-save-warning" }));
    assert.equal((await handleGetChatDraft({ sessionUri })).draft?.prompt, "remote rev 3 draft");
    act(() => {
      renderer.root.findByProps({ testID: "vsc-draft-overwrite-ask" }).props.onPress();
    });
    await act(async () => {
      renderer.root.findByProps({ testID: "vsc-draft-overwrite-yes" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    const afterExplicitOverwrite = await handleGetChatDraft({ sessionUri });
    assert.equal(afterExplicitOverwrite.draft?.prompt, "local intentional overwrite");
    assert.equal(afterExplicitOverwrite.currentRevision, 4);

    act(() => {
      renderer.unmount();
    });

    // Part B: Late authoritative GET arriving AFTER local typing started must NOT advance ACK or overwrite remote draft!
    clearAllMemoryChatDrafts();
    resetShellNavigationStateForTests();
    holdNextGet = true;
    const lateView = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    // User types locally BEFORE GET resolves
    act(() => {
      lateView.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
    });
    act(() => {
      findNativeInput(lateView.renderer.root, "vsc-followup-input").props.onChangeText("typed before late GET resolved");
    });
    // Now release the authoritative GET containing remote draft rev 4 ("local intentional overwrite")
    await act(async () => {
      holdGetPromise?.();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(getServerAckDraftVersion(sessionUri), null, "late GET arriving after local typing must NEVER advance server ACK");
    assert.ok(lateView.renderer.root.findByProps({ testID: "vsc-draft-save-warning" }), "late divergent GET must surface conflict immediately");

    // Let debounce fire -> server MUST reject and preserve rev 4 on disk!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 420));
    });
    assert.equal((await handleGetChatDraft({ sessionUri })).draft?.prompt, "local intentional overwrite");

    act(() => {
      lateView.renderer.unmount();
    });
  } finally {
    clearServerDedupeState();
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("post-unmount draft save failure warning persists on reopen for both ChatDetail and NewChatComposer, and NewChatComposer surfaces draft GET errors plus safe conflict UX", async () => {
  const sessionUri = "ahp-session:/unmount-warn-1";
  const chatUri = "ahp-chat:/unmount-warn-c1";
  const defer = {
    rejectChatSave: null as ((err: Error) => void) | null,
    rejectComposeSave: null as ((err: Error) => void) | null,
  };
  let composeGetMode: "empty" | "error" | "ok" = "empty";
  let composeSaveMode: "defer_fail" | "conflict" | "ok" = "defer_fail";
  const savedComposeDrafts: Array<Record<string, unknown> | null> = [];

  setHarness({
    rpc: async (method, input) => {
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
          folders: [{ path: "C:\\work\\repo", name: "repo", sessionCount: 1 }],
        };
      }
      if (method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.chat-draft.save") {
        return new Promise((_resolve, reject) => {
          defer.rejectChatSave = reject;
        });
      }
      if (method === "vsc.draft.get") {
        if (composeGetMode === "error") {
          throw new Error("draft.json is corrupted (invalid JSON)");
        }
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.draft.save") {
        if (composeSaveMode === "defer_fail") {
          return new Promise((_resolve, reject) => {
            defer.rejectComposeSave = reject;
          });
        }
        if (composeSaveMode === "conflict") {
          return {
            saved: false,
            reason: "conflict",
            currentRevision: 5,
            currentUpdatedAt: "2026-11-27T12:00:00.000Z",
            currentDraft: {
              title: "Remote Title",
              prompt: "Remote unsent compose prompt",
              cwd: "C:\\work\\repo",
              workspaceless: false,
              model: "claude-opus-4.6",
              thinking: null,
              revision: 5,
              updatedAt: "2026-11-27T12:00:00.000Z",
            },
          };
        }
        const d = (input as { draft: Record<string, unknown> | null }).draft;
        savedComposeDrafts.push(d);
        return {
          saved: true,
          reason: "ok",
          currentRevision: 6,
          currentUpdatedAt: "2026-11-27T12:01:00.000Z",
          currentDraft: d,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        onEvent({
          type: "snapshot",
          detail: {
            resource: sessionUri,
            chatUri,
            defaultChat: chatUri,
            title: "Unmount Warn Chat",
            provider: "copilotcli",
            status: 33,
            statusKey: "idle",
            statusLabel: "idle",
            folder: "C:\\work\\repo",
            folderName: "repo",
            workspaceless: false,
            model: "claude-opus-4.6",
            modifiedAt: "2026-11-27T11:00:00Z",
            createdAt: "2026-11-27T10:50:00Z",
            chats: [{ resource: chatUri, title: "Main", status: 33, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-11-27T11:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
            inputNeeded: [],
            pendingMessages: [],
            activeClients: [],
            turns: [],
            totalTurns: 0,
            turnOffset: 0,
            source: "ahp",
            activity: null,
            health: null,
          },
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-27T11:00:00Z",
        });
      }
      return () => {};
    },
  });

  // 1. ChatDetail: type -> unmount -> deferred save fails AFTER unmount -> reopen IMMEDIATELY shows vsc-draft-save-warning!
  const chatView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
  act(() => {
    chatView.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onChangeText("unsent before unmount");
  });
  // Unmount triggers flushPendingChatDraft -> RPC starts in flight
  act(() => {
    chatView.renderer.unmount();
  });
  assert.ok(defer.rejectChatSave, "unmount flush must dispatch in-flight save RPC");
  // Save fails AFTER component unmounted!
  defer.rejectChatSave(new Error("EIO disk full after unmount"));
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(getMemoryDraftSaveWarning(sessionUri), "post-unmount failure must persist warning in module memory");

  // Reopen ChatDetail -> warning is immediately visible without losing unsent memory draft!
  const chatReopen = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  assert.ok(chatReopen.renderer.root.findByProps({ testID: "vsc-draft-save-warning" }), "reopened chat must show persisted post-unmount save failure warning");
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, "unsent before unmount");
  act(() => {
    chatReopen.renderer.unmount();
  });

  // 2. NewChatComposer: unmount -> deferred save fails AFTER unmount -> reopen immediately shows vsc-new-draft-save-warning!
  const compView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });
  act(() => {
    findNativeInput(compView.renderer.root, "vsc-new-title-input").props.onChangeText("Local Title");
    findNativeInput(compView.renderer.root, "vsc-new-prompt-input").props.onChangeText("Local unsent compose prompt");
  });
  act(() => {
    compView.renderer.unmount();
  });
  assert.ok(defer.rejectComposeSave, "unmount flush must dispatch in-flight compose save RPC");
  defer.rejectComposeSave(new Error("EIO compose write failed"));
  await new Promise((r) => setTimeout(r, 25));
  assert.ok(getMemoryComposeSaveWarning(), "post-unmount compose failure must persist in module memory");

  // Reopen compose -> warning visible; then trigger conflict & verify preview + Keep Both + two-step overwrite!
  composeSaveMode = "conflict";
  const compReopen = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.ok(compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-save-warning" }));
  // Retry error save -> server returns conflict
  await act(async () => {
    compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-retry-save" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.ok(compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-conflict-preview" }), "compose conflict must display remote preview");
  assert.ok(compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-keep-both" }), "compose conflict must offer safe Keep Both");
  assert.equal(
    compReopen.renderer.root.findAllByProps({ testID: "vsc-new-draft-retry-save" }).length,
    0,
    "compose conflict must NEVER offer casual single-tap overwrite retry",
  );
  // Two-step overwrite confirm opens and cancels safely
  act(() => {
    compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-overwrite-ask" }).props.onPress();
  });
  assert.ok(compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-overwrite-confirm" }));
  act(() => {
    compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-overwrite-cancel" }).props.onPress();
  });
  // Keep Both preserves local active payload untouched & stores remote as a distinct whole snapshot
  composeSaveMode = "ok";
  await act(async () => {
    compReopen.renderer.root.findByProps({ testID: "vsc-new-draft-keep-both" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.equal(compReopen.renderer.root.findAllByProps({ testID: "vsc-new-draft-save-warning" }).length, 0);
  const mergedCompose = savedComposeDrafts.at(-1);
  assert.equal(mergedCompose?.prompt, "Local unsent compose prompt", "active compose prompt must NEVER be concatenated with remote draft");
  assert.equal(mergedCompose?.title, "Local Title");
  const preservedComposeList = mergedCompose?.preservedDrafts as Array<Record<string, unknown>> | undefined;
  assert.equal(preservedComposeList?.length, 1);
  assert.equal(preservedComposeList?.[0].title, "Remote Title");
  assert.equal(preservedComposeList?.[0].prompt, "Remote unsent compose prompt");
  assert.equal(preservedComposeList?.[0].cwd, "C:\\work\\repo");
  assert.equal(preservedComposeList?.[0].model, "claude-opus-4.6");
  assert.equal(getComposeServerAckVersion()?.revision, 6);
  act(() => {
    compReopen.renderer.unmount();
  });

  // 3. NewChatComposer: corrupted draft.json GET failure surfaces vsc-new-draft-load-error visibly without overwriting disk!
  clearMemoryComposeDraft();
  resetShellNavigationStateForTests();
  composeGetMode = "error";
  const saveCountBeforeErr = savedComposeDrafts.length;
  const corruptCompose = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });
  assert.ok(corruptCompose.renderer.root.findByProps({ testID: "vsc-new-draft-load-error" }), "compose draft GET failure must render visibly");
  assert.equal(savedComposeDrafts.length, saveCountBeforeErr, "GET error must NEVER overwrite disk");
  assertAllTextThemed(corruptCompose.renderer.root, DARK_THEME);
  act(() => {
    corruptCompose.renderer.unmount();
  });
});

test("pending-edit conversion notice stays truthful before async disk save settles and transitions only after RPC result", async () => {
  const sessionUri = "ahp-session:/truthful-pending-notice";
  const chatUri = "ahp-chat:/truthful-pending-c1";
  let resolveSave: ((res: { saved: boolean; reason: "ok"; currentRevision: number; currentUpdatedAt: string }) => void) | null = null;

  setHarness({
    rpc: async (method) => {
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
          folders: [],
        };
      }
      if (method === "vsc.chat-draft.get") return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      if (method === "vsc.chat-draft.save") {
        return new Promise((resolve) => {
          resolveSave = resolve;
        });
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        onEvent({
          type: "snapshot",
          detail: {
            resource: sessionUri,
            chatUri,
            defaultChat: chatUri,
            title: "Truthful Notice Test",
            provider: "copilotcli",
            status: 1,
            statusKey: "running",
            statusLabel: "running",
            folder: "C:\\work\\repo",
            folderName: "repo",
            workspaceless: false,
            model: "claude-opus-4.6",
            modifiedAt: "2026-11-27T12:00:00Z",
            createdAt: "2026-11-27T11:55:00Z",
            chats: [{ resource: chatUri, title: "Main", status: 1, statusKey: "running", statusLabel: "running", modifiedAt: "2026-11-27T12:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
            inputNeeded: [],
            pendingMessages: [{ id: "q-truth-1", kind: "queued", text: "original queued", model: null, thinking: null }],
            activeClients: [],
            turns: [],
            totalTurns: 0,
            turnOffset: 0,
            source: "ahp",
            activity: null,
            health: null,
          },
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-27T12:00:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });

  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-truth-1" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("edited queued content");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
  });

  // Before the async disk save RPC settles, notice MUST say "正在保存到本地" — NOT "已保存"!
  const noticeWhilePending = renderer.root
    .findByProps({ testID: "vsc-pending-still-queued-notice" })
    .findAllByType("Text" as never)
    .map((n) => String(n.props.children))
    .join("");
  assert.match(noticeWhilePending, /正在保存到本地/, "must truthfully indicate save is still in progress before RPC settles");
  assert.doesNotMatch(noticeWhilePending, /已保存/, "must NOT claim saved to disk before RPC settles");
  assert.ok(resolveSave, "save RPC should be in flight");

  // Now settle the disk save -> notice transitions truthfully to "已保存到本地"
  await act(async () => {
    resolveSave!({ saved: true, reason: "ok", currentRevision: 1, currentUpdatedAt: "2026-11-27T12:00:05.000Z" });
    await new Promise((r) => setTimeout(r, 20));
  });
  const noticeAfterSettled = renderer.root
    .findByProps({ testID: "vsc-pending-still-queued-notice" })
    .findAllByType("Text" as never)
    .map((n) => String(n.props.children))
    .join("");
  assert.match(noticeAfterSettled, /已保存到本地/, "should confirm saved only after async RPC succeeds");

  act(() => {
    renderer.unmount();
  });
});

test("whole-snapshot Keep Both end-to-end with real React + real handlers preserves exact whitespace, workspace/model/thinking, structured answers, survives unmount/restart and active send/clear, and restores non-destructively without auto-send", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-comp-whole-snap-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  const sessionUri = "ahp-session:/whole-snap-chat-1";
  const chatUri = "ahp-chat:/whole-snap-c1";
  const deepseekId = "openrouter/provider/deepseek-r1";
  const claudeId = "claude-opus-4.6";
  const rpcLog: Array<{ method: string; input: unknown }> = [];

  try {
    setHarness({
      rpc: async (method, input) => {
        rpcLog.push({ method, input });
        if (method === "vsc.draft.get") {
          return handleGetComposeDraft();
        }
        if (method === "vsc.draft.save") {
          return handleSaveComposeDraft(input as Parameters<typeof handleSaveComposeDraft>[0]);
        }
        if (method === "vsc.chat-draft.get") {
          return handleGetChatDraft(input as Parameters<typeof handleGetChatDraft>[0]);
        }
        if (method === "vsc.chat-draft.save") {
          return handleSaveChatDraft(input as Parameters<typeof handleSaveChatDraft>[0]);
        }
        if (method === "vsc.compose.options") {
          return {
            connected: true,
            hostError: null,
            provider: "copilotcli",
            defaultModel: claudeId,
            defaultThinking: null,
            models: [
              { id: claudeId, name: "Claude Opus 4.6", policyState: "enabled", thinkingLevels: ["low", "high"], isDefault: true },
              { id: deepseekId, name: "DeepSeek Chat", policyState: "enabled", thinkingLevels: [], isDefault: false },
            ],
            folders: [
              { path: "C:\\work\\local-proj", name: "local-proj", sessionCount: 2 },
              { path: "C:\\work\\remote-proj", name: "remote-proj", sessionCount: 1 },
            ],
          };
        }
        if (method === "vsc.chat.create") {
          const inp = input as { title?: string; model?: string; cwd?: string | null; workspaceless?: boolean };
          return {
            resource: sessionUri,
            chatUri,
            title: inp.title || "Created",
            model: inp.model || claudeId,
            folder: inp.workspaceless ? "(workspaceless)" : inp.cwd || "C:\\work\\local-proj",
            workspaceless: Boolean(inp.workspaceless),
            deduplicated: false,
          };
        }
        if (method === "vsc.chat.send") {
          const inp = input as { model?: string };
          return {
            resource: sessionUri,
            chatUri,
            turnId: "t-sent-1",
            mode: "turn",
            title: "Whole Snapshot Chat",
            model: inp.model || claudeId,
            thinking: null,
            deduplicated: false,
          };
        }
        throw new Error("unexpected rpc: " + method);
      },
      subscribe: (method, _input, onEvent) => {
        if (method === "vsc.chat.watch") {
          onEvent({
            type: "snapshot",
            detail: {
              resource: sessionUri,
              chatUri,
              defaultChat: chatUri,
              title: "Whole Snapshot Chat",
              provider: "copilotcli",
              status: 33,
              statusKey: "idle",
              statusLabel: "idle",
              folder: "C:\\work\\local-proj",
              folderName: "local-proj",
              workspaceless: false,
              model: claudeId,
              modifiedAt: "2026-11-27T13:00:00Z",
              createdAt: "2026-11-27T12:55:00Z",
              chats: [{ resource: chatUri, title: "Main", status: 33, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-11-27T13:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
              inputNeeded: [
                {
                  id: "ask-snap",
                  kind: "chatInput",
                  chatUri,
                  label: "待回答",
                  requestId: "req-snap",
                  title: "选择",
                  message: "选择策略",
                  questions: [
                    {
                      id: "q1",
                      kind: "single-select",
                      title: "模式",
                      message: "模式？",
                      allowFreeformInput: true,
                      options: [
                        { id: "opt-local", label: "本地" },
                        { id: "opt-remote", label: "远端" },
                      ],
                    },
                  ],
                },
              ],
              pendingMessages: [],
              activeClients: [],
              turns: [],
              totalTurns: 0,
              turnOffset: 0,
              source: "ahp",
              activity: null,
              health: null,
            },
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-27T13:00:00Z",
          });
        }
        return () => {};
      },
    });

    // ── Part A: NewChatComposer real-handler Keep Both, restart, clear/send preservation, & restore ──
    const comp = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });

    // Remote client writes a conflicting compose draft with exact leading spaces, different cwd & model
    const remoteComposeSave = await handleSaveComposeDraft({
      draft: {
        title: "  Remote Indented Title",
        prompt: "    def remote_fn():\n      return 42",
        cwd: "C:\\work\\remote-proj",
        workspaceless: false,
        model: deepseekId,
        thinking: null,
        clientId: "other-device",
        revision: 1,
        updatedAt: "2026-11-27T13:00:05.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(remoteComposeSave.saved, true);

    // Local user types exact indented local compose draft with Claude + thinking high in local-proj
    act(() => {
      findNativeInput(comp.renderer.root, "vsc-new-title-input").props.onChangeText("Local Title");
    });
    act(() => {
      findNativeInput(comp.renderer.root, "vsc-new-prompt-input").props.onChangeText("  def local_fn():\n    return 1");
    });
    act(() => {
      comp.renderer.root.findByProps({ testID: "vsc-thinking-high" }).props.onPress();
    });

    // Let debounce fire -> real server rejects as conflict!
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.ok(comp.renderer.root.findByProps({ testID: "vsc-new-draft-keep-both" }));

    // User clicks "保留两份内容" -> active payload UNCHANGED; remote stored verbatim in preservedDrafts!
    await act(async () => {
      comp.renderer.root.findByProps({ testID: "vsc-new-draft-keep-both" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(comp.renderer.root.findAllByProps({ testID: "vsc-new-draft-save-warning" }).length, 0);

    const diskAfterComposeKeep = await handleGetComposeDraft();
    assert.equal(diskAfterComposeKeep.draft?.title, "Local Title");
    assert.equal(diskAfterComposeKeep.draft?.prompt, "  def local_fn():\n    return 1");
    assert.equal(diskAfterComposeKeep.draft?.cwd, "C:\\work\\local-proj");
    assert.equal(diskAfterComposeKeep.draft?.model, claudeId);
    assert.equal(diskAfterComposeKeep.draft?.thinking, "high");
    assert.equal(diskAfterComposeKeep.draft?.preservedDrafts?.length, 1);
    const savedRemoteComp = diskAfterComposeKeep.draft!.preservedDrafts![0];
    assert.equal(savedRemoteComp.title, "  Remote Indented Title");
    assert.equal(savedRemoteComp.prompt, "    def remote_fn():\n      return 42");
    assert.equal(savedRemoteComp.cwd, "C:\\work\\remote-proj");
    assert.equal(savedRemoteComp.workspaceless, false);
    assert.equal(savedRemoteComp.model, deepseekId);
    assert.equal(savedRemoteComp.thinking, null);
    assert.equal(rpcLog.filter((r) => r.method === "vsc.chat.create").length, 0, "Keep Both must NEVER auto-send");

    // Simulate full unmount + app/backend restart -> preserved snapshot survives!
    act(() => {
      comp.renderer.unmount();
    });
    clearMemoryComposeDraft();
    clearServerDedupeState();
    resetShellNavigationStateForTests();

    const compRestarted = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 45));
    });
    assert.ok(compRestarted.renderer.root.findByProps({ testID: "vsc-new-preserved-drafts" }));
    assert.ok(compRestarted.renderer.root.findByProps({ testID: `vsc-new-preserved-item-${savedRemoteComp.id}` }));

    // Clearing the active compose draft MUST NOT delete the retained recovery snapshot!
    act(() => {
      compRestarted.renderer.root.findByProps({ testID: "vsc-new-clear-draft" }).props.onPress();
    });
    await act(async () => {
      compRestarted.renderer.root.findByProps({ testID: "vsc-new-clear-confirm" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    const diskAfterComposeClear = await handleGetComposeDraft();
    assert.equal(diskAfterComposeClear.draft?.prompt, "");
    assert.equal(diskAfterComposeClear.draft?.preservedDrafts?.length, 1, "clearing active compose draft must NOT erase retained recovery snapshots");
    assert.equal(diskAfterComposeClear.draft?.preservedDrafts?.[0].prompt, "    def remote_fn():\n      return 42");

    // Restoring the snapshot loads exact remote title, indented prompt, cwd, and model without auto-sending!
    await act(async () => {
      compRestarted.renderer.root.findByProps({ testID: `vsc-new-preserved-restore-${savedRemoteComp.id}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(findNativeInput(compRestarted.renderer.root, "vsc-new-title-input").props.defaultValue, "  Remote Indented Title");
    assert.equal(findNativeInput(compRestarted.renderer.root, "vsc-new-prompt-input").props.defaultValue, "    def remote_fn():\n      return 42");
    const diskAfterRestore = await handleGetComposeDraft();
    assert.equal(diskAfterRestore.draft?.cwd, "C:\\work\\remote-proj");
    assert.equal(diskAfterRestore.draft?.model, deepseekId);
    assert.equal(rpcLog.filter((r) => r.method === "vsc.chat.create").length, 0, "restore must NEVER auto-send");

    act(() => {
      compRestarted.renderer.unmount();
    });

    // ── Part B: ChatDetail real-handler Keep Both, restart, active send preservation, & restore ──
    clearAllMemoryChatDrafts();
    resetShellNavigationStateForTests();
    const chat = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });

    // Remote client writes a conflicting chat draft with exact leading spaces, same-id steering edit, and remote question answer
    const remoteChatSave = await handleSaveChatDraft({
      sessionUri,
      draft: {
        sessionUri,
        prompt: "    remote chat prompt",
        model: deepseekId,
        thinking: null,
        mode: "steer",
        inputDrafts: { "req-snap": { q1: { selected: "opt-remote", freeform: "  remote answer note" } } },
        preservedEdits: [
          {
            id: "same-edit-id",
            kind: "steering",
            text: "  shared edit text",
            model: deepseekId,
            thinking: null,
            savedAt: "2026-11-27T13:01:00.000Z",
          },
        ],
        clientId: "other-device",
        revision: 1,
        updatedAt: "2026-11-27T13:01:00.000Z",
      },
      expectedRevision: 0,
    });
    assert.equal(remoteChatSave.saved, true);

    // Local user types exact indented local chat prompt + selects local question answer
    act(() => {
      chat.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
    });
    act(() => {
      findNativeInput(chat.renderer.root, "vsc-followup-input").props.onChangeText("  local chat prompt");
      chat.renderer.root.findByProps({ testID: "vsc-q-opt-q1-0" }).props.onPress();
    });
    await act(async () => {
      await new Promise((r) => setTimeout(r, 450));
    });
    assert.ok(chat.renderer.root.findByProps({ testID: "vsc-draft-keep-both" }));

    // Click Keep Both -> local stays untouched; remote preserved as exact whole snapshot!
    await act(async () => {
      chat.renderer.root.findByProps({ testID: "vsc-draft-keep-both" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    const chatDiskKeep = await handleGetChatDraft({ sessionUri });
    assert.equal(chatDiskKeep.draft?.prompt, "  local chat prompt");
    assert.equal(chatDiskKeep.draft?.inputDrafts?.["req-snap"]?.q1?.selected, "opt-local");
    assert.equal(chatDiskKeep.draft?.conflictSnapshots?.length, 1);
    const remoteChatSnap = chatDiskKeep.draft!.conflictSnapshots![0];
    assert.equal(remoteChatSnap.prompt, "    remote chat prompt");
    assert.equal(remoteChatSnap.model, deepseekId);
    assert.equal(remoteChatSnap.mode, "steer");
    assert.equal(remoteChatSnap.inputDrafts?.["req-snap"]?.q1?.selected, "opt-remote");
    assert.equal(remoteChatSnap.inputDrafts?.["req-snap"]?.q1?.freeform, "  remote answer note");
    assert.equal(remoteChatSnap.preservedEdits?.[0].kind, "steering");
    assert.equal(remoteChatSnap.preservedEdits?.[0].model, deepseekId);

    // Simulate unmount + restart -> conflict snapshot survives!
    act(() => {
      chat.renderer.unmount();
    });
    clearAllMemoryChatDrafts();
    clearServerDedupeState();
    resetShellNavigationStateForTests();

    const chatRestarted = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.ok(chatRestarted.renderer.root.findByProps({ testID: "vsc-chat-conflict-snapshots" }));

    // Send the active local draft -> active prompt clears, while conflictSnapshots stays durably preserved on disk!
    act(() => {
      chatRestarted.renderer.root.findByProps({ testID: "vsc-followup-next" }).props.onPress();
    });
    await act(async () => {
      chatRestarted.renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(rpcLog.filter((r) => r.method === "vsc.chat.send").length, 1);
    const chatDiskAfterSend = await handleGetChatDraft({ sessionUri });
    assert.equal(chatDiskAfterSend.draft?.prompt, "");
    assert.equal(chatDiskAfterSend.draft?.conflictSnapshots?.length, 1, "sending active chat draft must NEVER erase retained conflictSnapshots");

    // Restore the retained conflict snapshot -> exact remote prompt, model, structured answers & edits return to editor (ZERO auto-send)!
    await act(async () => {
      chatRestarted.renderer.root.findByProps({ testID: `vsc-restore-chat-snap-${remoteChatSnap.id}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(findNativeInput(chatRestarted.renderer.root, "vsc-followup-input").props.defaultValue, "    remote chat prompt");
    assert.equal(chatRestarted.renderer.root.findByProps({ testID: "vsc-q-opt-q1-1" }).props.accessibilityState.selected, true);
    assert.equal(rpcLog.filter((r) => r.method === "vsc.chat.send").length, 1, "restoring chat snapshot must NEVER auto-send");
    const chatDiskRestored = await handleGetChatDraft({ sessionUri });
    assert.equal(chatDiskRestored.draft?.prompt, "    remote chat prompt");
    assert.equal(chatDiskRestored.draft?.model, deepseekId);
    assert.equal(chatDiskRestored.draft?.inputDrafts?.["req-snap"]?.q1?.freeform, "  remote answer note");
    assert.equal(chatDiskRestored.draft?.preservedEdits?.[0].kind, "steering");
    // Outgoing active input draft (`opt-local`) was preserved as a swap snapshot; verify explicit discard removes it durably across restart!
    const swapSnaps = chatDiskRestored.draft?.conflictSnapshots ?? [];
    assert.equal(swapSnaps.length, 1, "restoring over active inputDraft must preserve outgoing draft as a swap snapshot");
    const swapId = swapSnaps[0].id;
    assert.equal(swapSnaps[0].inputDrafts?.["req-snap"]?.q1?.selected, "opt-local");

    // Rapid swap back -> preserves `"    remote chat prompt"` with a distinct unique ID (no duplicate IDs!)
    await act(async () => {
      chatRestarted.renderer.root.findByProps({ testID: `vsc-restore-chat-snap-${swapId}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    const chatAfterSecondSwap = await handleGetChatDraft({ sessionUri });
    assert.equal(chatAfterSecondSwap.draft?.conflictSnapshots?.length, 1);
    const secondSwapId = chatAfterSecondSwap.draft!.conflictSnapshots![0].id;
    assert.notEqual(secondSwapId, swapId, "consecutive swaps must assign unique non-colliding snapshot IDs");
    assert.equal(chatAfterSecondSwap.draft!.conflictSnapshots![0].prompt, "    remote chat prompt");

    // Explicit user discard removes the snapshot durably on disk even across restart!
    await act(async () => {
      chatRestarted.renderer.root.findByProps({ testID: `vsc-discard-chat-snap-${secondSwapId}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    clearServerDedupeState();
    const chatAfterExplicitDiscard = await handleGetChatDraft({ sessionUri });
    assert.equal(chatAfterExplicitDiscard.draft?.conflictSnapshots ?? undefined, undefined, "explicit snapshot discard must remove snapshot durably");

    act(() => {
      chatRestarted.renderer.unmount();
    });
  } finally {
    clearServerDedupeState();
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Issue 1 regression: submitting a draft edited from a queued item auto-removes matching original queued item, skips on send failure, warns on already-consumed item, and persists origin across reopen", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-comp-issue1-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  const sessionUri = "ahp-session:/issue1-queue-rm-1";
  const chatUri = "ahp-chat:/issue1-queue-rm-c1";
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  const toasts: Array<{ level: string; msg: string }> = [];
  let sendShouldFail = false;
  let removeMode: "removed" | "already_consumed" = "removed";
  let currentPending: NonNullable<SessionDetail["pendingMessages"]> = [
    { id: "q-orig-1", kind: "queued", text: "旧排队任务 1", model: null, thinking: null },
    { id: "q-keep-2", kind: "queued", text: "后续排队任务 2", model: null, thinking: null },
  ];
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;

  const makeDetail = (statusKey: "running" | "idle" = "running"): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Issue 1 Queue Dedup",
    provider: "copilotcli",
    status: statusKey === "running" ? 8 : 33,
    statusKey,
    statusLabel: statusKey,
    folder: "C:\\work\\demo",
    folderName: "demo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T01:00:00Z",
    createdAt: "2026-11-28T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: statusKey === "running" ? 8 : 33, statusKey, statusLabel: statusKey, modifiedAt: "2026-11-28T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages: currentPending,
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T01:00:00Z",
        userText: "running turn",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: ["working"],
        reasoningParts: [],
        finalAssistantText: "working",
        inputRequests: [],
        errors: [],
        state: statusKey === "running" ? "running" : "complete",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  try {
    setHarness({
      onToast: (ev) => toasts.push(ev),
      rpc: async (method, input) => {
        rpcCalls.push({ method, input });
        if (method === "vsc.chat-draft.get") return handleGetChatDraft(input as Parameters<typeof handleGetChatDraft>[0]);
        if (method === "vsc.chat-draft.save") return handleSaveChatDraft(input as Parameters<typeof handleSaveChatDraft>[0]);
        if (method === "vsc.draft.get") return handleGetComposeDraft();
        if (method === "vsc.compose.options") {
          return {
            connected: true,
            hostError: null,
            provider: "copilotcli",
            defaultModel: "claude-opus-4.6",
            defaultThinking: null,
            models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
            folders: [],
          };
        }
        if (method === "vsc.chat.send") {
          if (sendShouldFail) throw new Error("AHP send failed");
          const inp = input as { mode?: string };
          return {
            resource: sessionUri,
            chatUri,
            turnId: "t-new",
            pendingId: inp.mode === "queue" ? "q-new" : null,
            mode: inp.mode === "queue" ? "queued" : inp.mode === "steer" ? "steering" : "turn",
            title: "Issue 1 Queue Dedup",
            model: "claude-opus-4.6",
            thinking: null,
            deduplicated: false,
          };
        }
        if (method === "vsc.pending.remove") {
          const inp = input as { id: string; kind: "steering" | "queued"; expectedTextHash?: string };
          if (removeMode === "already_consumed") {
            return {
              resource: sessionUri,
              chatUri,
              id: inp.id,
              kind: inp.kind,
              removed: false,
              status: "already_consumed",
              message: "原排队项已被执行，请注意重复。",
              deduplicated: false,
            };
          }
          currentPending = currentPending.filter((p) => p.id !== inp.id);
          return {
            resource: sessionUri,
            chatUri,
            id: inp.id,
            kind: inp.kind,
            removed: true,
            status: "removed",
            message: "已移除排队消息。",
            deduplicated: false,
          };
        }
        throw new Error("unexpected rpc: " + method);
      },
      subscribe: (method, _input, onEvent) => {
        if (method === "vsc.chat.watch") {
          pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
          onEvent({
            type: "snapshot",
            detail: makeDetail("running"),
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-28T01:00:00Z",
          });
        }
        return () => {};
      },
    });

    const { renderer } = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 30));
    });

    // 1. Edit q-orig-1 -> save as draft -> unmount & reopen (disk persistence of sourcePending!)
    act(() => {
      renderer.root.findByProps({ testID: "vsc-pending-edit-q-orig-1" }).props.onPress();
    });
    act(() => {
      findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("修改后的排队任务 1");
    });
    await act(async () => {
      renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
      await new Promise((r) => setTimeout(r, 35));
    });
    act(() => {
      renderer.unmount();
    });
    clearAllMemoryChatDrafts();
    resetShellNavigationStateForTests();

    // Reopen from disk -> previous turn just ended (idle), but q-orig-1 is still in pendingMessages!
    const reopened = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });
    await act(async () => {
      pushDetailEvent?.({
        type: "snapshot",
        detail: makeDetail("idle"),
        fallback: false,
        versionWarning: null,
        updatedAt: "2026-11-28T01:00:10Z",
      });
      await new Promise((r) => setTimeout(r, 20));
    });

    // 2. Submit FAILS -> MUST NOT remove original queued item!
    sendShouldFail = true;
    act(() => {
      reopened.renderer.root.findByProps({ testID: "vsc-followup-next" }).props.onPress();
    });
    await act(async () => {
      reopened.renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
      await new Promise((r) => setTimeout(r, 30));
    });
    assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 0, "failed send must NEVER remove original queued item");

    // 3. Submit SUCCEEDS -> MUST auto-remove q-orig-1 with expectedTextHash (and never touch q-keep-2)
    sendShouldFail = false;
    await act(async () => {
      reopened.renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    const rmCalls = rpcCalls.filter((c) => c.method === "vsc.pending.remove");
    assert.equal(rmCalls.length, 1, "successful submit of draft edited from queued item must auto-remove original queued item");
    const rmInput = rmCalls[0].input as { id: string; kind: string; expectedTextHash?: string };
    assert.equal(rmInput.id, "q-orig-1");
    assert.equal(rmInput.kind, "queued");
    assert.ok(typeof rmInput.expectedTextHash === "string" && rmInput.expectedTextHash.length === 64, "must include SHA-256 originalTextHash");

    // 4. Race case: previous turn ends and host already executed q-keep-2 at submit time -> warn "原排队项已被执行，请注意重复"
    await act(async () => {
      pushDetailEvent?.({
        type: "snapshot",
        detail: makeDetail("running"),
        fallback: false,
        versionWarning: null,
        updatedAt: "2026-11-28T01:00:20Z",
      });
      await new Promise((r) => setTimeout(r, 20));
    });
    act(() => {
      reopened.renderer.root.findByProps({ testID: "vsc-pending-edit-q-keep-2" }).props.onPress();
    });
    act(() => {
      findNativeInput(reopened.renderer.root, "vsc-followup-input").props.onChangeText("修改后的任务 2");
    });
    await act(async () => {
      reopened.renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
      await new Promise((r) => setTimeout(r, 30));
    });
    removeMode = "already_consumed";
    act(() => {
      reopened.renderer.root.findByProps({ testID: "vsc-followup-queue" }).props.onPress();
    });
    await act(async () => {
      reopened.renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.ok(
      toasts.some((t) => /原排队项已被执行，请注意重复/.test(t.msg)),
      `expected duplicate-execution warning toast, got: ${JSON.stringify(toasts)}`,
    );

    act(() => {
      reopened.renderer.unmount();
    });
  } finally {
    clearServerDedupeState();
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Issue 2 UI regression: ChatList renders tool_running and tool_long_running neutrally without yellow statusWarning badge or border", async () => {
  const runningSessions: SessionSummary[] = [
    {
      ...SAMPLE_SESSIONS[0],
      resource: "ahp-session:/toolrun1-0000-0000-0000-000000000001",
      title: "PowerShell 后台任务",
      status: 8,
      statusKey: "running",
      statusLabel: "running",
      health: {
        state: "tool_running" as never,
        label: "工具运行中 · 已 12 分",
        detail: "正在执行 read_powershell",
      },
    },
    {
      ...SAMPLE_SESSIONS[0],
      resource: "ahp-session:/toolrun2-0000-0000-0000-000000000002",
      title: "超长工具任务",
      status: 8,
      statusKey: "running",
      statusLabel: "running",
      health: {
        state: "tool_long_running" as never,
        label: "工具已运行很久 · 2小时",
        detail: "工具已运行 2 小时",
      },
    },
  ];

  setHarness({
    rpc: async () => ({ draft: null }),
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: runningSessions.length,
          sessions: runningSessions,
          updatedAt: "2026-11-28T01:00:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });

  const pill1 = renderer.root.findByProps({ testID: "vsc-session-health-toolrun1" });
  const row1 = renderer.root.findByProps({ testID: "vsc-session-row-toolrun1" });
  assert.notEqual(flattenStyle(pill1.props.style).borderColor, DARK_THEME.colors.statusWarning, "tool_running pill must NOT be yellow statusWarning");
  assert.notEqual(flattenStyle(row1.props.style).borderColor, DARK_THEME.colors.statusWarning, "tool_running card border must NOT be yellow statusWarning");
  const pill1Text = pill1.findByType("Text" as never).props.children;
  assert.match(String(pill1Text), /工具运行中/);

  const pill2 = renderer.root.findByProps({ testID: "vsc-session-health-toolrun2" });
  const row2 = renderer.root.findByProps({ testID: "vsc-session-row-toolrun2" });
  assert.notEqual(flattenStyle(pill2.props.style).borderColor, DARK_THEME.colors.statusWarning, "tool_long_running pill must NOT be yellow statusWarning");
  assert.notEqual(flattenStyle(row2.props.style).borderColor, DARK_THEME.colors.statusWarning, "tool_long_running card border must NOT be yellow statusWarning");
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });
});

test("Issue 3 & 4 regression: on-demand thinking hint, dismiss-keyboard button, compact keyboard toolbar with submit above input, first-entry keyboard offset, and reliable scroll/keyboard header collapse", async () => {
  const deepseekId = "openrouter/provider/deepseek-r1";
  const sessionUri = "ahp-session:/ux-issue34-1";
  const chatUri = "ahp-chat:/ux-issue34-c1";
  let dismissCalls = 0;
  let measureCallCount = 0;

  const makeDetail = (overrides: Partial<SessionDetail> = {}): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "手机端输入区与头部折叠测试",
    provider: "copilotcli",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: deepseekId,
    modifiedAt: "2026-11-28T01:00:00Z",
    createdAt: "2026-11-28T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: 33, statusKey: "idle", statusLabel: "idle", modifiedAt: "2026-11-28T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T00:58:00Z",
        userText: "测试滚动折叠与键盘布局",
        model: deepseekId,
        toolCalls: [],
        assistantParts: ["长回复内容"],
        reasoningParts: [],
        finalAssistantText: "长回复内容",
        inputRequests: [],
        errors: [],
        state: "complete",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
    ...overrides,
  });

  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  setHarness({
    onKeyboardDismiss: () => {
      dismissCalls += 1;
    },
    onMeasureInWindow: () => {
      measureCallCount += 1;
      // Simulate first mount returning transient y=0, subsequent post-mount measurement returning real host header y=126
      return measureCallCount === 1 ? { x: 0, y: 0, width: 390, height: 844 } : { x: 0, y: 126, width: 390, height: 718 };
    },
    rpc: async (method) => {
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: deepseekId,
          defaultThinking: null,
          models: [
            { id: deepseekId, name: "DeepSeek Chat", policyState: "enabled", thinkingLevels: [], isDefault: true },
          ],
          folders: [{ path: "C:\\work\\repo", name: "repo", sessionCount: 1 }],
        };
      }
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      if (method === "vsc.draft.save" || method === "vsc.chat-draft.save") return { saved: true, reason: "ok", currentRevision: 1 };
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T01:00:00Z",
        });
      }
      return () => {};
    },
  });

  // 1. Issue 3A: NewChatComposer must NOT show always-visible thinking-unavailable hint; only on-demand tap reveals it
  const newView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    newView.renderer.root.findAllByProps({ testID: "vsc-new-thinking-unavailable" }).length,
    0,
    "NewChatComposer must NOT permanently render muted thinking-unavailable hint below model selector",
  );
  act(() => {
    newView.renderer.root.findByProps({ testID: "vsc-new-thinking-info-toggle" }).props.onPress();
  });
  assert.ok(newView.renderer.root.findByProps({ testID: "vsc-new-thinking-unavailable" }), "tapping info icon must reveal thinking-unavailable explanation on demand");
  act(() => {
    newView.renderer.unmount();
  });

  // 2. Issue 3B & 4: First entry to ChatDetail — post-mount measurement updates keyboardVerticalOffset without needing Back + Re-enter
  measureCallCount = 0;
  const chatView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 200));
  });
  const kavFirstEntry = chatView.renderer.root.findByType("KeyboardAvoidingView" as never);
  assert.equal(kavFirstEntry.props.keyboardVerticalOffset, 126, "first entry must re-measure real window Y after transient initial y=0");

  // 3. Issue 4A: Smooth 60fps scroll-down (5px increments!) must collapse header into single-line bar
  const scrollView = chatView.renderer.root.findByProps({ testID: "vsc-detail-scroll" });
  assert.equal(chatView.renderer.root.findAllByProps({ testID: "vsc-header-collapsed-bar" }).length, 0);
  act(() => {
    scrollView.props.onScrollBeginDrag();
    for (let y = 10; y <= 100; y += 5) {
      scrollView.props.onScroll({
        nativeEvent: {
          contentOffset: { y },
          contentSize: { height: 2000 },
          layoutMeasurement: { height: 600 },
        },
      });
    }
    scrollView.props.onScrollEndDrag();
  });
  assert.ok(chatView.renderer.root.findByProps({ testID: "vsc-header-collapsed-bar" }), "smooth incremental scroll-down must collapse header");
  assert.equal(chatView.renderer.root.findAllByProps({ testID: "vsc-markdown-toggle" }).length, 0, "collapsed header must hide bulky toolbar");

  // 4. Issue 4B: Collapsed bar still shows required input/health badges when present
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail({
        statusKey: "input",
        status: 24,
        inputNeeded: SAMPLE_DETAIL.inputNeeded,
        health: { state: "stalled_client_tool", label: "可能卡住（客户端工具无响应）", detail: "hung" },
      }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-28T01:00:05Z",
    });
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.ok(chatView.renderer.root.findByProps({ testID: "vsc-header-collapsed-input-badge" }), "collapsed bar must still surface pending input badge");
  assert.ok(chatView.renderer.root.findByProps({ testID: "vsc-header-health-badge" }), "collapsed bar must still surface health alert badge");

  // 5. Issue 4C: Tapping collapsed strip expands header cleanly
  act(() => {
    chatView.renderer.root.findByProps({ testID: "vsc-header-expand-toggle" }).props.onPress();
  });
  assert.equal(chatView.renderer.root.findAllByProps({ testID: "vsc-header-collapsed-bar" }).length, 0);
  assert.ok(chatView.renderer.root.findByProps({ testID: "vsc-markdown-toggle" }));

  // Reset to idle for composer tests
  await act(async () => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail({ statusKey: "idle", inputNeeded: [], health: null }),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-28T01:00:08Z",
    });
    await new Promise((r) => setTimeout(r, 15));
  });

  // 6. Issue 3C & 4D: Opening composer + keyboard collapses header by default, keeps submit button ABOVE input in compact bar, and dismiss-keyboard calls Keyboard.dismiss() without losing draft
  act(() => {
    chatView.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onChangeText("测试键盘收起不丢草稿");
  });
  const emitKb = (globalThis as Record<string, unknown>).__VSC_EMIT_KEYBOARD__ as (t: string, ev?: unknown) => void;
  act(() => {
    emitKb("keyboardDidShow", { endCoordinates: { height: 336, screenY: 508 } });
  });
  assert.ok(chatView.renderer.root.findByProps({ testID: "vsc-header-collapsed-bar" }), "keyboard open must collapse header by default");

  // Verify submit button (`vsc-followup-next`) renders BEFORE `vsc-followup-input` inside `vsc-followup-editor` when keyboard is open!
  const editor = chatView.renderer.root.findByProps({ testID: "vsc-followup-editor" });
  const allEditorTestIds = editor
    .findAll((node) => typeof node.props?.testID === "string")
    .map((node) => String(node.props.testID));
  const submitIdx = allEditorTestIds.indexOf("vsc-followup-next");
  const inputIdx = allEditorTestIds.indexOf("vsc-followup-input");
  assert.ok(submitIdx >= 0 && inputIdx >= 0 && submitIdx < inputIdx, `submit button must appear before input when keyboard is open (order: ${JSON.stringify(allEditorTestIds)})`);

  // Tap dismiss keyboard -> calls Keyboard.dismiss() and preserves draft text (IME-safe uncontrolled input never resets!)
  const dismissBtn = chatView.renderer.root.findByProps({ testID: "vsc-followup-dismiss-keyboard" });
  act(() => {
    dismissBtn.props.onPress();
    emitKb("keyboardDidHide", {});
  });
  assert.equal(dismissCalls, 1, "dismiss-keyboard button must call Keyboard.dismiss()");
  assert.equal(getMemoryChatDraft(sessionUri)?.prompt, "测试键盘收起不丢草稿", "dismissing keyboard must preserve draft without loss");
  assert.equal(chatView.renderer.root.findByProps({ testID: "vsc-followup-next" }).props.disabled, false, "composer must retain typed text after keyboard dismiss");
  assertAllTextInputsImeSafe(chatView.renderer.root);
  assertAllTextThemed(chatView.renderer.root, DARK_THEME);

  act(() => {
    chatView.renderer.unmount();
  });
});

test("Issue 5 regression: editing a queued item auto-saves & flushes before Back/unmount, AppState background flushes debounced draft, and fast Back->Re-enter during in-flight save avoids false conflict", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "vsc-comp-issue5-"));
  const prevState = process.env.VSC_BRIDGE_STATE_DIR;
  process.env.VSC_BRIDGE_STATE_DIR = tmp;
  clearServerDedupeState();

  const sessionUri = "ahp-session:/issue5-autosave-1";
  const chatUri = "ahp-chat:/issue5-autosave-c1";
  let holdNextSave = false;
  let releaseHeldSave: (() => void) | null = null;
  const pendingItems: NonNullable<SessionDetail["pendingMessages"]> = [
    { id: "q-edit-1", kind: "queued", text: "原始追问排队 1", model: null, thinking: null },
  ];

  const makeDetail = (): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "Issue 5 Draft AutoSave",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T01:00:00Z",
    createdAt: "2026-11-28T00:55:00Z",
    chats: [{ resource: chatUri, title: "Main", status: 8, statusKey: "running", statusLabel: "running", modifiedAt: "2026-11-28T01:00:00Z", isDefault: true, originKind: "user", interactivity: "interactive" }],
    inputNeeded: [],
    pendingMessages: pendingItems,
    activeClients: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  try {
    setHarness({
      rpc: async (method, input) => {
        if (method === "vsc.chat-draft.get") return handleGetChatDraft(input as Parameters<typeof handleGetChatDraft>[0]);
        if (method === "vsc.chat-draft.save") {
          if (holdNextSave) {
            holdNextSave = false;
            await new Promise<void>((resolve) => {
              releaseHeldSave = resolve;
            });
          }
          return handleSaveChatDraft(input as Parameters<typeof handleSaveChatDraft>[0]);
        }
        if (method === "vsc.draft.get") return handleGetComposeDraft();
        if (method === "vsc.compose.options") {
          return {
            connected: true,
            hostError: null,
            provider: "copilotcli",
            defaultModel: "claude-opus-4.6",
            defaultThinking: null,
            models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: ["high"], isDefault: true }],
            folders: [],
          };
        }
        throw new Error("unexpected rpc: " + method);
      },
      subscribe: (method, _input, onEvent) => {
        if (method === "vsc.sessions.watch") {
          onEvent({
            type: "snapshot",
            codeVersion: "1.147.0",
            protocolVersion: "1.2.0",
            fallback: false,
            versionWarning: null,
            totalCount: 1,
            sessions: [
              {
                ...SAMPLE_SESSIONS[0],
                resource: sessionUri,
                defaultChat: chatUri,
                title: "Issue 5 Draft AutoSave",
                status: 8,
                statusKey: "running",
                statusLabel: "running",
              },
            ],
            updatedAt: "2026-11-28T01:00:00Z",
          });
        }
        if (method === "vsc.chat.watch") {
          onEvent({
            type: "snapshot",
            detail: makeDetail(),
            fallback: false,
            versionWarning: null,
            updatedAt: "2026-11-28T01:00:00Z",
          });
        }
        return () => {};
      },
    });

    // 1. Enter chat, tap "编辑" on 排队 #1, type edits WITHOUT tapping "保存为追问草稿", immediately tap Back!
    const { renderer } = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 35));
    });
    act(() => {
      renderer.root.findByProps({ testID: "vsc-pending-edit-q-edit-1" }).props.onPress();
    });
    act(() => {
      findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("编辑了排队 1 但直接点返回");
    });
    await act(async () => {
      renderer.root.findByProps({ testID: "vsc-detail-back" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });

    // Must have flushed to real disk with BOTH edited text AND sourcePending origin!
    const diskAfterBack = await handleGetChatDraft({ sessionUri });
    assert.equal(diskAfterBack.draft?.prompt, "编辑了排队 1 但直接点返回", "editing queued item must auto-save & flush on Back");
    const diskSource = (diskAfterBack.draft as Record<string, unknown> | null)?.sourcePending as { id?: string; originalTextHash?: string } | undefined;
    assert.equal(diskSource?.id, "q-edit-1", "source pending ID must be persisted with draft");
    assert.ok(typeof diskSource?.originalTextHash === "string" && diskSource.originalTextHash.length === 64, "source originalTextHash must be persisted");

    // Re-enter after clearing memory cache (proves full disk restoration!)
    act(() => {
      renderer.unmount();
    });
    clearAllMemoryChatDrafts();
    resetShellNavigationStateForTests();

    const reopened = renderWithQuery(
      React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(
      findNativeInput(reopened.renderer.root, "vsc-followup-input").props.defaultValue,
      "编辑了排队 1 但直接点返回",
      "re-entering chat must restore edited queued-item draft from disk",
    );

    // 2. AppState background flushes debounced typing immediately (well before 350ms timer)
    act(() => {
      findNativeInput(reopened.renderer.root, "vsc-followup-input").props.onChangeText("切后台前最后一次输入");
    });
    const emitAppState = (globalThis as Record<string, unknown>).__VSC_EMIT_APPSTATE__ as (s: string) => void;
    await act(async () => {
      emitAppState("background");
      await new Promise((r) => setTimeout(r, 40));
    });
    const diskAfterBg = await handleGetChatDraft({ sessionUri });
    assert.equal(diskAfterBg.draft?.prompt, "切后台前最后一次输入", "AppState background must flush debounced draft immediately");
    act(() => {
      emitAppState("active");
    });

    // 3. Fast Back -> Re-enter while own save is still in-flight (disk still has previous rev): NO false conflict!
    holdNextSave = true;
    act(() => {
      findNativeInput(reopened.renderer.root, "vsc-followup-input").props.onChangeText("快速返回重进测试内容");
    });
    act(() => {
      reopened.renderer.root.findByProps({ testID: "vsc-detail-back" }).props.onPress();
    });
    // Immediately tap row to re-enter BEFORE held save finishes
    await act(async () => {
      reopened.renderer.root.findByProps({ testID: "vsc-session-row-issue5-a" }).props.onPress();
      await new Promise((r) => setTimeout(r, 40));
    });
    assert.equal(
      reopened.renderer.root.findAllByProps({ testID: "vsc-draft-save-warning" }).length,
      0,
      "re-entering while own flushed save is still in flight must NOT trigger a false conflict warning",
    );
    assert.equal(
      findNativeInput(reopened.renderer.root, "vsc-followup-input").props.defaultValue,
      "快速返回重进测试内容",
    );
    await act(async () => {
      releaseHeldSave?.();
      await new Promise((r) => setTimeout(r, 40));
    });
    const diskAfterInflight = await handleGetChatDraft({ sessionUri });
    assert.equal(diskAfterInflight.draft?.prompt, "快速返回重进测试内容");

    act(() => {
      reopened.renderer.unmount();
    });
  } finally {
    clearServerDedupeState();
    clearAllMemoryChatDrafts();
    clearComposeDraftStore();
    if (prevState === undefined) delete process.env.VSC_BRIDGE_STATE_DIR;
    else process.env.VSC_BRIDGE_STATE_DIR = prevState;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Mobile round-2 Issue 1 regression: manual removal of queued/steering items requires 80-char preview confirmation with >=44px spaced buttons, keeps removed text recoverable without auto-send/pending.edit, and auto-remove after edited-draft send provides 找回原排队消息", async () => {
  const sessionUri = "ahp-session:/r2-issue1-remove-1";
  const chatUri = "ahp-chat:/r2-issue1-remove-c1";
  const longQueuedText =
    "这是一条超过八十个字符的排队追问消息用于验证二次确认弹窗里会准确截取前八十个字符并附带省略号而且移除确认后依然可以通过撤销按钮完整找回原文不会丢失任何字句内容结尾标记XYZ";
  const expectedPreview80 = formatPendingPreview80(longQueuedText);
  assert.equal(Array.from(expectedPreview80).length, 81, "80 chars + ellipsis");
  assert.ok(expectedPreview80.endsWith("…"));

  const steerText = "插队指令：先输出当前测试结果再继续下一步";
  const autoRemoveOrigText = "原排队任务：稍后执行完整回归测试";
  const rpcCalls: Array<{ method: string; input: unknown }> = [];
  let pendingItems: NonNullable<SessionDetail["pendingMessages"]> = [
    { id: "q-long-1", kind: "queued", text: longQueuedText, model: "claude-opus-4.6", thinking: "high" },
    { id: "st-1", kind: "steering", text: steerText, model: null, thinking: null },
    { id: "q-auto-1", kind: "queued", text: autoRemoveOrigText, model: null, thinking: null },
  ];
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;

  const makeDetail = (): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "排队移除二次确认与撤销找回",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T03:00:00Z",
    createdAt: "2026-11-28T02:55:00Z",
    chats: [
      {
        resource: chatUri,
        title: "Main",
        status: 8,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: "2026-11-28T03:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [],
    pendingMessages: [...pendingItems],
    activeClients: [],
    turns: [],
    totalTurns: 0,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.chat-draft.get" || method === "vsc.draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.chat-draft.save" || method === "vsc.draft.save") {
        return { saved: true, reason: "ok", currentRevision: rpcCalls.length, currentUpdatedAt: new Date().toISOString() };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [
            { id: "claude-opus-4.6", name: "Claude Opus 4.6", policyState: "enabled", thinkingLevels: ["low", "medium", "high"], isDefault: true },
          ],
          folders: [],
        };
      }
      if (method === "vsc.pending.remove") {
        const inp = input as { id: string; kind: "steering" | "queued" };
        pendingItems = pendingItems.filter((pm) => pm.id !== inp.id);
        pushDetailEvent?.({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: new Date().toISOString(),
        });
        return {
          resource: sessionUri,
          chatUri,
          id: inp.id,
          kind: inp.kind,
          removed: true,
          status: "removed",
          message: "已移除排队消息。",
          deduplicated: false,
        };
      }
      if (method === "vsc.chat.send") {
        const inp = input as { model?: string; thinking?: string | null; mode?: string };
        return {
          resource: sessionUri,
          chatUri,
          turnId: "t-sent-1",
          pendingId: "q-new-1",
          mode: inp.mode === "steer" ? "steering" : "queued",
          title: "排队移除二次确认与撤销找回",
          model: inp.model || "claude-opus-4.6",
          thinking: inp.thinking ?? null,
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T03:00:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  // 1. Touch target anti-mis-tap check: edit & remove buttons >= 44px and separated
  const editBtn = renderer.root.findByProps({ testID: "vsc-pending-edit-q-long-1" });
  const removeBtn = renderer.root.findByProps({ testID: "vsc-pending-remove-q-long-1" });
  assert.ok(Number(flattenStyle(editBtn.props.style).minHeight) >= 44, "pending edit button must be >= 44px");
  assert.ok(Number(flattenStyle(removeBtn.props.style).minHeight) >= 44, "pending remove button must be >= 44px");
  const actionRowStyle = flattenStyle(
    renderer.root.findByProps({ testID: "vsc-pending-actions-q-long-1" }).props.style,
  );
  assert.ok(Number(actionRowStyle.gap) >= 12, "pending action buttons must have generous separation gap");

  // 2. Tapping remove on queued item MUST NOT dispatch RPC immediately; shows first 80 chars preview
  act(() => {
    removeBtn.props.onPress();
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 0, "must NOT remove without confirmation");
  const confirmCard = renderer.root.findByProps({ testID: "vsc-pending-remove-confirm" });
  assert.ok(confirmCard);
  const previewNode = renderer.root.findByProps({ testID: "vsc-pending-remove-preview" });
  assert.equal(previewNode.props.children, expectedPreview80, "confirm dialog must show exact first 80 chars + ellipsis");
  assertAllTextThemed(renderer.root, DARK_THEME);

  // 3. Cancel keeps item intact
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-no" }).props.onPress();
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-pending-remove-confirm" }).length, 0);
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 0);

  // 4. Confirm removal -> shows recovery banner, and restoring loads text into draft losslessly without auto-send or vsc.pending.edit
  act(() => {
    renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("用户原本正在输入的草稿");
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-long-1" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 1);
  assert.ok(renderer.root.findByProps({ testID: "vsc-removed-pending-banner" }), "must render recovery banner after removal");
  assertAllTextThemed(renderer.root, DARK_THEME);
  const restoreBtn = renderer.root.findByProps({ testID: "vsc-restore-removed-pending-q-long-1" });
  await act(async () => {
    restoreBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    findNativeInput(renderer.root, "vsc-followup-input").props.defaultValue,
    longQueuedText,
    "undo/restore must place full removed text into follow-up draft",
  );
  assert.equal(
    getMemoryChatDraft(sessionUri)?.conflictSnapshots?.some((s) => s.prompt === "用户原本正在输入的草稿"),
    true,
    "restoring removed queued message must preserve pre-existing unsent draft losslessly in snapshots",
  );
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0, "restore must NEVER auto-send");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "restore must NEVER call non-atomic vsc.pending.edit");

  // 5. Steering item ALSO requires two-step confirmation and is recoverable after confirmation
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-st-1" }).props.onPress();
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 1, "steering withdraw must require confirmation");
  assert.equal(
    renderer.root.findByProps({ testID: "vsc-pending-remove-preview" }).props.children,
    steerText,
  );
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 2);
  assert.ok(renderer.root.findByProps({ testID: "vsc-restore-removed-pending-st-1" }), "withdrawn steering item must be recoverable");
  act(() => {
    renderer.root.findByProps({ testID: "vsc-dismiss-removed-pending-st-1" }).props.onPress();
  });

  // 6. Auto-removal after edited-draft send needs NO confirmation, yet surfaces 找回原排队消息 recovery button
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-auto-1" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("修改后的新排队内容");
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-save-edit" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-followup-queue" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-followup-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-pending-remove-confirm" }).length, 0, "auto-remove must not prompt confirmation");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.remove").length, 3, "auto-remove should execute silently after send");
  const autoRestoreBtn = renderer.root.findByProps({ testID: "vsc-restore-removed-pending-q-auto-1" });
  const autoRestoreLabel = autoRestoreBtn.findByType("Text" as never).props.children;
  assert.match(String(autoRestoreLabel), /找回原排队消息/);
  await act(async () => {
    autoRestoreBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    findNativeInput(renderer.root, "vsc-followup-input").props.defaultValue,
    autoRemoveOrigText,
    "找回原排队消息 must restore original queued text into follow-up draft",
  );
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0);
  assertAllTextInputsImeSafe(renderer.root);
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });
});

test("Mobile round-2 Issue 2 regression: multiline inputs keep stable IME-safe geometry across keyboard toggle, disable scrollEnabled while content fits, block mid-selection contentSize/scrollToEnd/LayoutAnimation/keyboardFrame churn, and pause outer ScrollView during selection", async () => {
  const sessionUri = "ahp-session:/r2-issue2-select-1";
  const chatUri = "ahp-chat:/r2-issue2-select-c1";
  let measureCount = 0;
  let scrollToEndCount = 0;
  let layoutAnimCount = 0;
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;

  const makeDetail = (replyText: string): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "文本选择防反向滚动测试",
    provider: "copilotcli",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T03:00:00Z",
    createdAt: "2026-11-28T02:55:00Z",
    chats: [
      {
        resource: chatUri,
        title: "Main",
        status: 24,
        statusKey: "input",
        statusLabel: "input",
        modifiedAt: "2026-11-28T03:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [
      {
        id: "in-text-1",
        kind: "chatInput",
        label: "请补充说明",
        requestId: "req-text-1",
        chatUri,
        questions: [{ id: "q-free", kind: "text", message: "请输入详细补充" }],
      },
    ],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T02:58:00Z",
        userText: "测试",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: [replyText],
        reasoningParts: [],
        finalAssistantText: replyText,
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    onMeasureInWindow: () => {
      measureCount += 1;
      return { x: 0, y: 120, width: 390, height: 724 };
    },
    onScrollToEnd: () => {
      scrollToEndCount += 1;
    },
    onLayoutAnimation: () => {
      layoutAnimCount += 1;
    },
    rpc: async (method) => {
      if (method === "vsc.chat-draft.get" || method === "vsc.draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.chat-draft.save" || method === "vsc.draft.save") {
        return { saved: true, reason: "ok", currentRevision: 1 };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: [], isDefault: true }],
          folders: [],
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail("第一段流式回复"),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T03:00:00Z",
        });
      }
      return () => {};
    },
  });

  // 1. ChatDetail composer input: constant height/padding across focus & keyboard, no scrollEnabled while content fits, no churn on selection
  const chatView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 450));
  });

  const detailScroll = chatView.renderer.root.findByProps({ testID: "vsc-detail-scroll" });
  assert.equal(detailScroll.props.keyboardDismissMode, "on-drag", "detail ScrollView must avoid iOS interactive dismiss competing with downward selection drags");
  assert.equal(detailScroll.props.scrollEnabled, true);
  // Complete initial mount layout measurement so streaming follow suppression is tested cleanly
  act(() => {
    detailScroll.props.onContentSizeChange(390, 1200);
  });

  act(() => {
    chatView.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  const inputBeforeKb = findNativeInput(chatView.renderer.root, "vsc-followup-input");
  const styleBefore = flattenStyle(inputBeforeKb.props.style);
  assert.equal(inputBeforeKb.props.value, undefined, "must remain IME-safe uncontrolled");
  assert.equal(inputBeforeKb.props.scrollEnabled, false, "short multiline input must start with scrollEnabled=false so UITextView cannot counter-scroll during selection");

  const emitKb = (globalThis as Record<string, unknown>).__VSC_EMIT_KEYBOARD__ as (t: string, ev?: unknown) => void;
  act(() => {
    inputBeforeKb.props.onFocus?.({});
    emitKb("keyboardDidShow", { endCoordinates: { height: 336, screenY: 508 } });
  });
  const inputAfterKb = findNativeInput(chatView.renderer.root, "vsc-followup-input");
  const styleAfter = flattenStyle(inputAfterKb.props.style);
  assert.equal(styleAfter.minHeight, styleBefore.minHeight, "composerInput minHeight must stay constant when keyboard opens");
  assert.equal(styleAfter.maxHeight, styleBefore.maxHeight, "composerInput maxHeight must stay constant when keyboard opens (no 160->96 shrink)");
  assert.equal(styleAfter.padding, styleBefore.padding, "composerInput padding/textContainerInset must stay constant when keyboard opens");
  assert.ok(Number(styleAfter.maxHeight) >= 140, "composerInput maxHeight must leave enough height outside iOS edge auto-scroll zone");

  // keyboardDidChangeFrame (e.g. iOS selection Edit/Shortcut bar resize) MUST NOT re-trigger measureInWindow once top offset is known
  const measuresBeforeFrame = measureCount;
  act(() => {
    emitKb("keyboardDidChangeFrame", { endCoordinates: { height: 372, screenY: 472 } });
    emitKb("keyboardDidChangeFrame", { endCoordinates: { height: 336, screenY: 508 } });
  });
  assert.equal(measureCount, measuresBeforeFrame, "keyboardDidChangeFrame must NOT churn measureInWindow once measuredTop is known");

  // Enter active text selection -> onContentSizeChange must NOT flip scrollEnabled mid-selection, and streaming must NOT call scrollToEnd or LayoutAnimation
  const scrollCallsBeforeSel = scrollToEndCount;
  const animsBeforeSel = layoutAnimCount;
  act(() => {
    inputAfterKb.props.onSelectionChange?.({ nativeEvent: { selection: { start: 0, end: 10 } } });
  });
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onContentSizeChange?.({
      nativeEvent: { contentSize: { width: 320, height: 240 } },
    });
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail("第一段流式回复 + 选择期间到达的新流式内容"),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-28T03:00:05Z",
    });
    detailScroll.props.onContentSizeChange(390, 1600);
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    false,
    "onContentSizeChange must NOT mutate scrollEnabled while user is actively selecting text",
  );
  assert.equal(scrollToEndCount, scrollCallsBeforeSel, "must NOT scrollToEnd while user is selecting text");
  assert.equal(layoutAnimCount, animsBeforeSel, "must NOT trigger LayoutAnimation while user is selecting text");

  // Collapse selection WITHOUT a fake second onContentSizeChange (mirrors real RN 0.81
  // iOS Fabric where onContentSizeChange arrives before onSelectionChange and clamped
  // Yoga maxHeight does not fire again): cached overflow must flush automatically.
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 10, end: 10 } },
    });
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    true,
    "collapsing selection MUST flush cached overflow and enable scrollEnabled without a second onContentSizeChange",
  );

  // Clearing text resets scrollEnabled back to false; blurring from an overflowing active
  // selection (with neither onSelectionChange nor a second onContentSizeChange) must also recover scrollEnabled=true.
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onChangeText?.("");
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    false,
    "clearing text must reset scrollEnabled to false",
  );
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 0, end: 5 } },
    });
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onContentSizeChange?.({
      nativeEvent: { contentSize: { width: 320, height: 260 } },
    });
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    false,
    "scrollEnabled must stay false while selection range is still active",
  );
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onBlur?.({});
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    true,
    "blurring from active selection must flush cached overflow and restore scrollEnabled=true",
  );

  // Pasting overflowing multi-line text over an active selection emits onChangeText;
  // scrollEnabled must enable immediately so long pasted text is never stuck unscrollable.
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onChangeText?.("");
  });
  assert.equal(findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled, false);
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onFocus?.({});
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 0, end: 4 } },
    });
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onChangeText?.(
      Array.from({ length: 12 }, (_, i) => `粘贴的长文本第 ${i + 1} 行内容`).join("\n"),
    );
  });
  assert.equal(
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.scrollEnabled,
    true,
    "pasting overflowing text over an active selection must immediately enable scrollEnabled",
  );
  act(() => {
    findNativeInput(chatView.renderer.root, "vsc-followup-input").props.onBlur?.({});
  });

  // 2. InputRequestPanel multiline text selection locks outer vsc-detail-scroll
  const qTextInput = findNativeInput(chatView.renderer.root, "vsc-q-text-q-free");
  act(() => {
    qTextInput.props.onSelectionChange?.({ nativeEvent: { selection: { start: 0, end: 6 } } });
  });
  assert.equal(
    chatView.renderer.root.findByProps({ testID: "vsc-detail-scroll" }).props.scrollEnabled,
    false,
    "selecting text inside InputRequestPanel must pause outer detail ScrollView",
  );
  act(() => {
    qTextInput.props.onBlur?.({});
  });
  assert.equal(
    chatView.renderer.root.findByProps({ testID: "vsc-detail-scroll" }).props.scrollEnabled,
    true,
    "blurring InputRequestPanel input must re-enable outer detail ScrollView",
  );
  act(() => {
    chatView.renderer.unmount();
  });

  // 3. NewChatComposer multiline prompt selection locks outer ScrollView & avoids keyboardDismissMode="interactive"
  const composeView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, openComposeOnMount: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  const composeScroll = composeView.renderer.root.findByProps({ testID: "vsc-new-chat-scroll" });
  assert.equal(composeScroll.props.keyboardDismissMode, "on-drag");
  assert.equal(composeScroll.props.scrollEnabled, true);
  const newPromptInput = findNativeInput(composeView.renderer.root, "vsc-new-prompt-input");
  assert.equal(newPromptInput.props.value, undefined);
  assert.equal(newPromptInput.props.scrollEnabled, false);
  act(() => {
    newPromptInput.props.onSelectionChange?.({ nativeEvent: { selection: { start: 1, end: 8 } } });
  });
  assert.equal(
    composeView.renderer.root.findByProps({ testID: "vsc-new-chat-scroll" }).props.scrollEnabled,
    false,
    "selecting text inside NewChatComposer prompt must pause outer ScrollView",
  );
  act(() => {
    newPromptInput.props.onSelectionChange?.({ nativeEvent: { selection: { start: 8, end: 8 } } });
  });
  assert.equal(
    composeView.renderer.root.findByProps({ testID: "vsc-new-chat-scroll" }).props.scrollEnabled,
    true,
  );
  assertAllTextInputsImeSafe(composeView.renderer.root);
  act(() => {
    composeView.renderer.unmount();
  });
});

test("Mobile round-2 Issue 3 regression: ChatList pins needs-input banner & respects search/scroll guards; VscodeChatsShell respects 稍后 dismissal across unchanged resumes and defers prompt while typing", async () => {
  const scrollOffsets: Array<{ testID?: string; opts?: { offset?: number; animated?: boolean } }> = [];
  const idleSession: SessionSummary = {
    ...SAMPLE_SESSIONS[1],
    resource: "ahp-session:/idle-aaa11111",
    defaultChat: "ahp-chat:/idle-aaa11111-c1",
    title: "最近刚改过的空闲对话",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    modifiedAt: "2026-11-28T05:00:00Z",
    active: false,
  };
  let currentNeedsInput: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/need-bbb22222",
    defaultChat: "ahp-chat:/need-bbb22222-c1",
    title: "等待回答的关键任务",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    modifiedAt: "2026-11-28T04:55:00Z",
    active: true,
  };
  let pushSessionsEvent: ((ev: SessionsWatchEvent) => void) | null = null;

  setHarness({
    onFlatListScrollToOffset: (ev) => {
      scrollOffsets.push(ev);
    },
    rpc: async (method) => {
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: [], isDefault: true }],
          folders: [],
        };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: [idleSession, currentNeedsInput],
          updatedAt: "2026-11-28T05:01:00Z",
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        pushSessionsEvent = onEvent as (ev: SessionsWatchEvent) => void;
        // Deliberately send newer idle session BEFORE older needs-input session
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: [idleSession, currentNeedsInput],
          updatedAt: "2026-11-28T05:01:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        onEvent({
          type: "snapshot",
          detail: {
            ...SAMPLE_DETAIL,
            resource: req.sessionUri,
            title: req.sessionUri === currentNeedsInput.resource ? currentNeedsInput.title : idleSession.title,
            statusKey: req.sessionUri === currentNeedsInput.resource ? "input" : "idle",
            inputNeeded: req.sessionUri === currentNeedsInput.resource ? SAMPLE_DETAIL.inputNeeded : [],
          },
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T05:01:00Z",
        });
      }
      return () => {};
    },
  });

  // 1. ChatList pins needs-input banner AND puts needs-input row first, scrolling to top on mount
  const listView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.ok(listView.renderer.root.findByProps({ testID: "vsc-needs-input-banner" }), "must render top pinned needs-input banner");
  assert.ok(listView.renderer.root.findByProps({ testID: "vsc-needs-input-focused-badge" }), "must auto-focus newest needs-input session on mount");
  assertAllTextThemed(listView.renderer.root, DARK_THEME);
  const rows = listView.renderer.root
    .findAllByType("Pressable" as never)
    .filter(
      (n) =>
        typeof n.props?.testID === "string" &&
        n.props.testID.startsWith("vsc-session-row-"),
    );
  assert.equal(rows[0]?.props.testID, "vsc-session-row-need-bbb", "needs-input row must be pinned above newer idle row");

  const emitAppState = (globalThis as Record<string, unknown>).__VSC_EMIT_APPSTATE__ as (s: string) => void;

  // Banner stays visible during search, AND foreground resume while searching MUST NOT yank scroll position
  act(() => {
    findNativeInput(listView.renderer.root, "vsc-list-search").props.onChangeText("不存在的关键词");
  });
  assert.ok(listView.renderer.root.findByProps({ testID: "vsc-needs-input-banner" }), "pinned banner must stay visible during search");
  const scrollCountDuringSearch = scrollOffsets.length;
  act(() => {
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(scrollOffsets.length, scrollCountDuringSearch, "foreground resume must NOT auto-scroll while search query is active");

  // Clear search, focus search input -> new needs-input timestamp + resume MUST NOT yank scroll while typing search
  act(() => {
    listView.renderer.root.findByProps({ testID: "vsc-list-search-clear" }).props.onPress();
    findNativeInput(listView.renderer.root, "vsc-list-search").props.onFocus?.({});
  });
  const scrollCountSearchFocused = scrollOffsets.length;
  currentNeedsInput = { ...currentNeedsInput, modifiedAt: "2026-11-28T05:02:00Z" };
  act(() => {
    pushSessionsEvent?.({
      type: "snapshot",
      codeVersion: "1.147.0",
      protocolVersion: "1.2.0",
      fallback: false,
      versionWarning: null,
      totalCount: 2,
      sessions: [idleSession, currentNeedsInput],
      updatedAt: "2026-11-28T05:02:00Z",
    });
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(scrollOffsets.length, scrollCountSearchFocused, "must NOT auto-scroll while search input is focused");
  act(() => {
    findNativeInput(listView.renderer.root, "vsc-list-search").props.onBlur?.({});
  });

  // Scrolled down browsing list -> foreground resume MUST NOT yank user back to offset 0
  act(() => {
    listView.renderer.root
      .findByProps({ testID: "vsc-chat-flatlist" })
      .props.onScroll?.({ nativeEvent: { contentOffset: { y: 260 } } });
  });
  const scrollCountWhenBrowsingDown = scrollOffsets.length;
  currentNeedsInput = { ...currentNeedsInput, modifiedAt: "2026-11-28T05:03:00Z" };
  act(() => {
    pushSessionsEvent?.({
      type: "snapshot",
      codeVersion: "1.147.0",
      protocolVersion: "1.2.0",
      fallback: false,
      versionWarning: null,
      totalCount: 2,
      sessions: [idleSession, currentNeedsInput],
      updatedAt: "2026-11-28T05:03:00Z",
    });
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(scrollOffsets.length, scrollCountWhenBrowsingDown, "foreground resume must NOT yank scroll when user scrolled down");

  // Back near top (y=0) with an unscrolled new prompt -> foreground resume scrolls to 0 ONCE, then stops for unchanged prompt
  act(() => {
    listView.renderer.root
      .findByProps({ testID: "vsc-chat-flatlist" })
      .props.onScroll?.({ nativeEvent: { contentOffset: { y: 0 } } });
  });
  const scrollCountAtTop = scrollOffsets.length;
  act(() => {
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(scrollOffsets.length, scrollCountAtTop + 1, "foreground resume near top with new needs-input prompt must scroll to offset 0");
  assert.equal(scrollOffsets[scrollOffsets.length - 1]?.opts?.offset, 0);
  act(() => {
    emitAppState("background");
    emitAppState("active");
  });
  assert.equal(scrollOffsets.length, scrollCountAtTop + 1, "repeated foreground resume with unchanged prompt must NOT redundantly scroll");

  // 1-tap open from pinned banner opens the target needs-input chat directly
  await act(async () => {
    listView.renderer.root.findByProps({ testID: "vsc-needs-input-open-latest" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.ok(listView.renderer.root.findByProps({ testID: "vsc-chat-detail" }));
  act(() => {
    listView.renderer.unmount();
  });

  // 2. When VscodeChatsShell is showing idle chat A:
  //    (a) tapping 稍后 MUST keep prompt suppressed across foreground resumes while modifiedAt is unchanged
  //    (b) when a genuinely NEW/updated needs-input arrives while user is focused in input, defer banner until blur
  resetShellNavigationStateForTests();
  const detailView = renderWithQuery(
    React.createElement(VscodeChatsShell, {
      theme: DARK_THEME,
      compact: true,
      initialSessionUri: idleSession.resource,
    }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.ok(
    detailView.renderer.root.findByProps({ testID: "vsc-shell-needs-input-prompt" }),
    "shell viewing an idle chat must prompt when another chat needs input on mount",
  );
  assertAllTextThemed(detailView.renderer.root, DARK_THEME);

  // Dismiss via 稍后 -> unchanged foreground resume MUST NOT nag/re-pop!
  act(() => {
    detailView.renderer.root.findByProps({ testID: "vsc-shell-dismiss-needs-input" }).props.onPress();
  });
  assert.equal(detailView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length, 0);
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    detailView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "foreground resume with unchanged modifiedAt MUST NOT re-surface prompt after user clicked 稍后",
  );

  // Open follow-up input and focus it, then advance modifiedAt -> banner MUST be deferred while typing/focused (no layout push)
  act(() => {
    detailView.renderer.root.findByProps({ testID: "vsc-open-followup" }).props.onPress();
  });
  act(() => {
    findNativeInput(detailView.renderer.root, "vsc-followup-input").props.onFocus?.({});
  });
  currentNeedsInput = { ...currentNeedsInput, modifiedAt: "2026-11-28T05:10:00Z" };
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    detailView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "must defer layout-pushing foreground prompt while user has an input focused",
  );

  // Blur input -> deferred prompt for the updated needs-input session now appears cleanly!
  act(() => {
    findNativeInput(detailView.renderer.root, "vsc-followup-input").props.onBlur?.({});
  });
  assert.ok(
    detailView.renderer.root.findByProps({ testID: "vsc-shell-needs-input-prompt" }),
    "updated needs-input prompt must surface once input interaction ends",
  );

  await act(async () => {
    detailView.renderer.root.findByProps({ testID: "vsc-shell-switch-needs-input" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    detailView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "switching to the needs-input chat must dismiss the shell prompt",
  );
  assertAllTextThemed(detailView.renderer.root, DARK_THEME);
  act(() => {
    detailView.renderer.unmount();
  });
});

test("Acceptance fixes #1 & #5 regression: manual pending removal sends expectedTextHash, handles already_consumed/content_mismatch without fake recovery, blocks synchronous double-tap re-entrancy, isolates cross-session results, and enforces 10-minute TTL", async () => {
  const sessionA = "ahp-session:/sessa111-0000-0000-0000-000000000001";
  const chatA = "ahp-chat:/sessa111-c1";
  const sessionB = "ahp-session:/sessb222-0000-0000-0000-000000000002";
  const chatB = "ahp-chat:/sessb222-c1";

  const pendingA: NonNullable<SessionDetail["pendingMessages"]> = [
    { id: "q-lock-1", kind: "queued", text: "测试同步防重入与哈希校验的排队项一", model: null, thinking: null },
    { id: "q-consumed-2", kind: "queued", text: "已经被宿主开始执行的排队项二", model: null, thinking: null },
    { id: "q-mismatch-3", kind: "queued", text: "内容已发生变化的排队项三", model: null, thinking: null },
    { id: "q-cross-4", kind: "queued", text: "切会话期间正在移除的排队项四", model: null, thinking: null },
  ];

  const makeDetail = (uri: string): SessionDetail => ({
    resource: uri,
    chatUri: uri === sessionA ? chatA : chatB,
    defaultChat: uri === sessionA ? chatA : chatB,
    title: uri === sessionA ? "会话A" : "会话B",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T06:00:00Z",
    createdAt: "2026-11-28T05:50:00Z",
    chats: [
      {
        resource: uri === sessionA ? chatA : chatB,
        title: "Main",
        status: 8,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: "2026-11-28T06:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [],
    pendingMessages: uri === sessionA ? [...pendingA] : [],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T05:58:00Z",
        userText: "运行中任务",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: ["处理中…"],
        reasoningParts: [],
        finalAssistantText: "处理中…",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  const sessionsList: SessionSummary[] = [
    {
      ...SAMPLE_SESSIONS[0],
      resource: sessionA,
      defaultChat: chatA,
      title: "会话A",
      status: 8,
      statusKey: "running",
      statusLabel: "running",
    },
    {
      ...SAMPLE_SESSIONS[1],
      resource: sessionB,
      defaultChat: chatB,
      title: "会话B",
      status: 8,
      statusKey: "running",
      statusLabel: "running",
    },
  ];

  const removeCalls: Array<{
    requestId?: string;
    sessionUri?: string;
    id: string;
    kind: string;
    expectedTextHash?: string;
  }> = [];
  const toasts: Array<{ level: string; msg: string; opts?: { variant?: string } }> = [];
  const heldResolvers = new Map<string, (val: unknown) => void>();

  setHarness({
    onToast: (ev) => {
      toasts.push(ev);
    },
    rpc: async (method, input) => {
      if (method === "vsc.chat-draft.get" || method === "vsc.draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.chat-draft.save") {
        return { saved: true, reason: "ok", currentRevision: 1 };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: sessionsList,
          updatedAt: "2026-11-28T06:00:00Z",
        };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: [], isDefault: true }],
          folders: [],
        };
      }
      if (method === "vsc.pending.remove") {
        const inp = input as {
          requestId?: string;
          sessionUri?: string;
          id: string;
          kind: "steering" | "queued";
          expectedTextHash?: string;
        };
        removeCalls.push(inp);
        if (inp.id === "q-lock-1" || inp.id === "q-cross-4") {
          return await new Promise((resolve) => {
            heldResolvers.set(inp.id, resolve);
          });
        }
        if (inp.id === "q-consumed-2") {
          return {
            resource: sessionA,
            chatUri: chatA,
            id: inp.id,
            kind: inp.kind,
            removed: false,
            status: "already_consumed",
            message: "该排队项已被执行",
            deduplicated: false,
          };
        }
        if (inp.id === "q-mismatch-3") {
          return {
            resource: sessionA,
            chatUri: chatA,
            id: inp.id,
            kind: inp.kind,
            removed: false,
            status: "content_mismatch",
            message: "该排队项内容已变化",
            deduplicated: false,
          };
        }
        throw new Error("unexpected remove id: " + inp.id);
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: sessionsList,
          updatedAt: "2026-11-28T06:00:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        onEvent({
          type: "snapshot",
          detail: makeDetail(req.sessionUri),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T06:00:00Z",
        });
      }
      return () => {};
    },
  });

  // Mount in wide split mode so ChatDetail stays mounted across session A -> session B switch
  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: false, initialSessionUri: sessionA }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  // 1. Synchronous double-tap re-entrancy lock (#5) + exact expectedTextHash (#1)
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-lock-1" }).props.onPress();
  });
  // Two back-to-back synchronous taps before any microtask/re-render; then flush
  // microtasks so TanStack Query's `await this.options.onMutate?.(...)` proceeds into mutationFn.
  await act(async () => {
    const yesBtn = renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" });
    yesBtn.props.onPress();
    yesBtn.props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(removeCalls.length, 1, "synchronous double-tap must dispatch vsc.pending.remove only ONCE");
  assert.equal(
    removeCalls[0]?.expectedTextHash,
    hashPendingMessageText(pendingA[0].text),
    "manual pending removal MUST send exact SHA-256 expectedTextHash",
  );
  assert.ok(removeCalls[0]?.requestId && removeCalls[0].requestId.startsWith("rmq-"));

  // Resolve q-lock-1 -> recovery banner appears & enforces 10-minute TTL
  await act(async () => {
    heldResolvers.get("q-lock-1")?.({
      resource: sessionA,
      chatUri: chatA,
      id: "q-lock-1",
      kind: "queued",
      removed: true,
      status: "removed",
      message: "已移除排队消息。",
      deduplicated: false,
    });
    await new Promise((r) => setTimeout(r, 25));
  });
  const activeBeforeTtl = getActiveRemovedPendingRecordsForTests(sessionA);
  assert.equal(activeBeforeTtl.length, 1);
  assert.equal(activeBeforeTtl[0]?.id, "q-lock-1");
  const expiredAfterTtl = getActiveRemovedPendingRecordsForTests(
    sessionA,
    activeBeforeTtl[0].removedAtMs + REMOVED_PENDING_RETENTION_MS + 1,
  );
  assert.equal(expiredAfterTtl.length, 0, "removed pending recovery record must expire after 10 minutes");

  // 2. already_consumed (#1): must NOT create recovery item, must warn clearly
  toasts.length = 0;
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-consumed-2" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    removeCalls[1]?.expectedTextHash,
    hashPendingMessageText(pendingA[1].text),
  );
  assert.equal(
    renderer.root.findAllByProps({ testID: "vsc-removed-pending-item-q-consumed-2" }).length,
    0,
    "already_consumed MUST NOT add item to removed-pending recovery banner",
  );
  const consumedWarnNode = renderer.root.findByProps({ testID: "vsc-pending-already-executed-notice" });
  const consumedWarnText = consumedWarnNode.findAllByType("Text" as never).map((n) => String(n.props.children)).join(" ");
  assert.match(consumedWarnText, /已被宿主开始执行|未能移除/);
  assert.equal(toasts[toasts.length - 1]?.opts?.variant, "warning", "already_consumed must show warning toast, not success");

  // 3. content_mismatch (#1): must NOT create recovery item, must warn clearly
  toasts.length = 0;
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-mismatch-3" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    removeCalls[2]?.expectedTextHash,
    hashPendingMessageText(pendingA[2].text),
  );
  assert.equal(
    renderer.root.findAllByProps({ testID: "vsc-removed-pending-item-q-mismatch-3" }).length,
    0,
    "content_mismatch MUST NOT add item to removed-pending recovery banner",
  );
  const mismatchWarnNode = renderer.root.findByProps({ testID: "vsc-pending-already-executed-notice" });
  const mismatchWarnText = mismatchWarnNode.findAllByType("Text" as never).map((n) => String(n.props.children)).join(" ");
  assert.match(mismatchWarnText, /内容已变化|未执行移除/);
  assert.equal(toasts[toasts.length - 1]?.opts?.variant, "warning", "content_mismatch must show warning toast, not success");

  // 4. Cross-session isolation (#5): start removing q-cross-4 in sessionA, switch to sessionB BEFORE resolve
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-cross-4" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(removeCalls.length, 4);
  assert.equal(removeCalls[3]?.sessionUri, sessionA);

  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-session-row-sessb222" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  // Now resolve sessionA's in-flight removal while viewing sessionB
  await act(async () => {
    heldResolvers.get("q-cross-4")?.({
      resource: sessionA,
      chatUri: chatA,
      id: "q-cross-4",
      kind: "queued",
      removed: true,
      status: "removed",
      message: "已移除排队消息。",
      deduplicated: false,
    });
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    renderer.root.findAllByProps({ testID: "vsc-removed-pending-banner" }).length,
    0,
    "sessionA's late removal result MUST NOT pollute sessionB's UI state",
  );
  assert.equal(
    getActiveRemovedPendingRecordsForTests(sessionB).length,
    0,
    "sessionA's late removal record MUST NOT be stored under sessionB",
  );
  assert.equal(
    getActiveRemovedPendingRecordsForTests(sessionA).some((r) => r.id === "q-cross-4"),
    true,
    "sessionA's late removal record must still be saved under originating sessionA",
  );
  assertAllTextThemed(renderer.root, DARK_THEME);
  act(() => {
    renderer.unmount();
  });
});

test("Acceptance fixes #3 & #6 regression: restoring removed pending item during editingPending preserves preEditNormalDraftRef, modified edit text, and >6 conflictSnapshots without truncation; compact keyboard collapses secondary banners and caps visible removed rows", async () => {
  const sessionUri = "ahp-session:/fix36-lossless-1";
  const chatUri = "ahp-chat:/fix36-lossless-c1";
  let pendingItems: NonNullable<SessionDetail["pendingMessages"]> = [
    { id: "q-edit-1", kind: "queued", text: "排队编辑原文一", model: null, thinking: null },
    { id: "q-rm-1", kind: "queued", text: "被移除排队消息一", model: null, thinking: null },
    { id: "q-rm-2", kind: "queued", text: "被移除排队消息二", model: null, thinking: null },
  ];
  const preExistingSnapshots = Array.from({ length: 7 }, (_, i) => ({
    id: `snap-existing-${i + 1}`,
    prompt: `已有历史快照草稿-${i + 1}`,
    model: null,
    thinking: null,
    savedAt: `2026-11-28T06:0${i}:00Z`,
  }));
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  let dismissCalls = 0;
  let saveRev = 1;
  const rpcCalls: Array<{ method: string; input: unknown }> = [];

  const makeDetail = (): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "无损恢复与小屏横幅折叠",
    provider: "copilotcli",
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T06:10:00Z",
    createdAt: "2026-11-28T06:00:00Z",
    chats: [
      {
        resource: chatUri,
        title: "Main",
        status: 8,
        statusKey: "running",
        statusLabel: "running",
        modifiedAt: "2026-11-28T06:10:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [],
    pendingMessages: [...pendingItems],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T06:09:00Z",
        userText: "继续",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: ["执行中…"],
        reasoningParts: [],
        finalAssistantText: "执行中…",
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    onKeyboardDismiss: () => {
      dismissCalls += 1;
    },
    rpc: async (method, input) => {
      rpcCalls.push({ method, input });
      if (method === "vsc.chat-draft.get") {
        return {
          draft: {
            sessionUri,
            prompt: "原有普通追问草稿-绝不能丢",
            model: null,
            thinking: null,
            conflictSnapshots: preExistingSnapshots,
            revision: 1,
            updatedAt: "2026-11-28T06:09:30Z",
          },
          currentRevision: 1,
          currentUpdatedAt: "2026-11-28T06:09:30Z",
        };
      }
      if (method === "vsc.draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 0,
          sessions: [],
          updatedAt: "2026-11-28T06:10:00Z",
        };
      }
      if (method === "vsc.chat-draft.save") {
        saveRev += 1;
        return { saved: true, reason: "ok", currentRevision: saveRev };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          provider: "copilotcli",
          defaultModel: "claude-opus-4.6",
          defaultThinking: null,
          models: [{ id: "claude-opus-4.6", name: "Claude", policyState: "enabled", thinkingLevels: [], isDefault: true }],
          folders: [],
        };
      }
      if (method === "vsc.pending.remove") {
        const inp = input as { id: string; kind: "steering" | "queued" };
        pendingItems = pendingItems.filter((pm) => pm.id !== inp.id);
        pushDetailEvent?.({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: new Date().toISOString(),
        });
        return {
          resource: sessionUri,
          chatUri,
          id: inp.id,
          kind: inp.kind,
          removed: true,
          status: "removed",
          message: "已移除排队消息。",
          deduplicated: false,
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail(),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T06:10:00Z",
        });
      }
      return () => {};
    },
  });

  const { renderer } = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 40));
  });

  // Remove two pending items so multiple recovery records exist
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-rm-1" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-q-rm-2" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });

  // Fix #6A: default shows only the latest 1 removed-pending item + expand toggle.
  // Note: mock-env.mjs wraps View in React.forwardRef, so findAllByProps (deep: true)
  // matches both ForwardRef(View) and host "View"; findByProps uses expectOne({ deep: false })
  // to assert strictly 1 rendered component instance (throws on 0 or >=2).
  assert.ok(
    renderer.root.findByProps({ testID: "vsc-removed-pending-item-q-rm-2" }),
    "latest removed pending item must render exactly once",
  );
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-removed-pending-item-q-rm-1" }).length, 0);
  const expandToggle = renderer.root.findByProps({ testID: "vsc-removed-pending-expand-toggle" });
  act(() => {
    expandToggle.props.onPress();
  });
  assert.ok(
    renderer.root.findByProps({ testID: "vsc-removed-pending-item-q-rm-1" }),
    "expanding removed pending banner must render older item exactly once",
  );
  assertAllTextThemed(renderer.root, DARK_THEME);

  // Fix #6B: on compact screen when keyboard opens, secondary banners collapse into 1 summary bar
  const emitKb = (globalThis as Record<string, unknown>).__VSC_EMIT_KEYBOARD__ as (t: string, ev?: unknown) => void;
  act(() => {
    emitKb("keyboardDidShow", { endCoordinates: { height: 336, screenY: 508 } });
  });
  const summaryBar = renderer.root.findByProps({ testID: "vsc-compact-banners-summary" });
  assert.ok(summaryBar, "compact keyboard open must collapse stacked secondary banners into single summary bar");
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-pending-messages" }).length, 0);
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-removed-pending-banner" }).length, 0);
  assert.equal(renderer.root.findAllByProps({ testID: "vsc-chat-conflict-snapshots" }).length, 0);
  assertAllTextThemed(renderer.root, DARK_THEME);
  act(() => {
    summaryBar.props.onPress();
    emitKb("keyboardDidHide", {});
  });
  assert.equal(dismissCalls, 1, "tapping compact banners summary must dismiss keyboard");
  assert.ok(renderer.root.findByProps({ testID: "vsc-pending-messages" }));
  assert.ok(renderer.root.findByProps({ testID: "vsc-removed-pending-banner" }));

  // Fix #3: Enter editingPending mode (stashing "原有普通追问草稿-绝不能丢" in preEditNormalDraftRef),
  // modify the queued text, then click 撤销/放回草稿 on q-rm-2.
  // MUST preserve BOTH preEditNormalDraftRef AND the modified editingPending text AND all 7 pre-existing snapshots (no .slice(0, 6)!).
  act(() => {
    renderer.root.findByProps({ testID: "vsc-pending-edit-q-edit-1" }).props.onPress();
  });
  act(() => {
    findNativeInput(renderer.root, "vsc-followup-input").props.onChangeText("排队项修改中的未提交内容");
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "vsc-restore-removed-pending-q-rm-2" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });

  assert.equal(
    findNativeInput(renderer.root, "vsc-followup-input").props.defaultValue,
    "被移除排队消息二",
    "restored removed pending text must load into composer",
  );
  const snapshots = getMemoryChatDraft(sessionUri)?.conflictSnapshots ?? [];
  assert.equal(snapshots.length, 9, "must preserve all 7 existing snapshots + preEditNormalDraft + modified editingPending draft (ZERO .slice(0, 6) truncation)");
  assert.ok(snapshots.some((s) => s.prompt === "原有普通追问草稿-绝不能丢"), "preEditNormalDraftRef ordinary draft MUST NOT be lost");
  assert.ok(snapshots.some((s) => s.prompt === "排队项修改中的未提交内容"), "modified editingPending text MUST NOT be lost");
  for (let i = 1; i <= 7; i += 1) {
    assert.ok(
      snapshots.some((s) => s.id === `snap-existing-${i}` && s.prompt === `已有历史快照草稿-${i}`),
      `pre-existing snapshot #${i} must survive without truncation`,
    );
  }
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.chat.send").length, 0, "restore must never auto-send");
  assert.equal(rpcCalls.filter((c) => c.method === "vsc.pending.edit").length, 0, "restore must never call non-atomic vsc.pending.edit");
  assertAllTextInputsImeSafe(renderer.root);
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });
});

test("Accept2 New Issue #1 regression: ImeSafeTextInput resets selectionActiveRef & calls onSelectionActiveChange(false) on resetRevision remount (without onBlur), imperative clear(), and unmount; unlocks outer ScrollView, streaming, and scrollEnabled", async () => {
  // Part A: Direct ImeSafeTextInput state machine — no onBlur emitted on remount/clear/unmount (mirrors RN 0.81 Fabric)
  const selEvents: boolean[] = [];
  const inputRef = React.createRef<ImeSafeTextInputHandle>();
  // 140 CJK chars without newlines: wraps past maxHeight=148 on mobile, yet estimateInitialOverflow returns false (< 172 chars)
  const wrappedCjkNoNewlines = "中文长文本测试段落内容".repeat(14);
  let directRenderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    directRenderer = TestRenderer.create(
      <ImeSafeTextInput
        ref={inputRef}
        testID="ime-reset-direct"
        multiline
        style={{ minHeight: 80, maxHeight: 148 }}
        initialValue="初始短文本"
        resetRevision={0}
        onSelectionActiveChange={(active) => {
          selEvents.push(active);
        }}
      />,
    );
  });
  assert.equal(findNativeInput(directRenderer.root, "ime-reset-direct").props.scrollEnabled, false);

  // Enter selection range
  act(() => {
    findNativeInput(directRenderer.root, "ime-reset-direct").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 0, end: 4 } },
    });
  });
  assert.deepEqual(selEvents, [true]);

  // Increment resetRevision WITHOUT firing onBlur or onSelectionChange (real RN 0.81 Fabric unmounts old TextInput silently)
  act(() => {
    directRenderer.update(
      <ImeSafeTextInput
        ref={inputRef}
        testID="ime-reset-direct"
        multiline
        style={{ minHeight: 80, maxHeight: 148 }}
        initialValue={wrappedCjkNoNewlines}
        resetRevision={1}
        onSelectionActiveChange={(active) => {
          selEvents.push(active);
        }}
      />,
    );
  });
  assert.deepEqual(
    selEvents,
    [true, false],
    "resetRevision remount during active selection MUST reset selectionActiveRef and notify onSelectionActiveChange(false) without onBlur",
  );
  // Subsequent onContentSizeChange on the newly mounted TextInput MUST enable scrollEnabled cleanly
  act(() => {
    findNativeInput(directRenderer.root, "ime-reset-direct").props.onContentSizeChange?.({
      nativeEvent: { contentSize: { width: 320, height: 220 } },
    });
  });
  assert.equal(
    findNativeInput(directRenderer.root, "ime-reset-direct").props.scrollEnabled,
    true,
    "onContentSizeChange after resetRevision remount MUST NOT be blocked by stale selectionActiveRef",
  );

  // Imperative clear() during active selection (without onBlur/onSelectionChange) must also release selection and reset overflow
  act(() => {
    findNativeInput(directRenderer.root, "ime-reset-direct").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 2, end: 12 } },
    });
  });
  assert.deepEqual(selEvents, [true, false, true]);
  act(() => {
    inputRef.current?.clear();
  });
  assert.deepEqual(
    selEvents,
    [true, false, true, false],
    "imperative clear() during active selection must notify onSelectionActiveChange(false)",
  );
  assert.equal(
    findNativeInput(directRenderer.root, "ime-reset-direct").props.scrollEnabled,
    false,
    "imperative clear() must reset scrollEnabled to false for empty text",
  );
  act(() => {
    findNativeInput(directRenderer.root, "ime-reset-direct").props.onContentSizeChange?.({
      nativeEvent: { contentSize: { width: 320, height: 220 } },
    });
  });
  assert.equal(
    findNativeInput(directRenderer.root, "ime-reset-direct").props.scrollEnabled,
    true,
    "onContentSizeChange after clear() must still enable scrollEnabled cleanly",
  );

  // Unmount during active selection (without onBlur) must notify onSelectionActiveChange(false)
  act(() => {
    findNativeInput(directRenderer.root, "ime-reset-direct").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 0, end: 5 } },
    });
  });
  assert.deepEqual(selEvents, [true, false, true, false, true]);
  act(() => {
    directRenderer.unmount();
  });
  assert.deepEqual(
    selEvents,
    [true, false, true, false, true, false],
    "unmounting during active selection must notify onSelectionActiveChange(false)",
  );

  // Part B: End-to-end ChatDetail + InputRequestPanel — selecting inside freeform input then tapping
  // a single-select option increments freeformRevs (resetRevision) with NO onBlur; outer ScrollView
  // MUST unlock and subsequent streaming snapshots MUST render instead of staying frozen.
  const sessionUri = "ahp-session:/accept2-ime-reset-1";
  const chatUri = "ahp-chat:/accept2-ime-reset-c1";
  let pushDetailEvent: ((ev: ChatWatchEvent) => void) | null = null;
  const makeDetail = (replyText: string): SessionDetail => ({
    resource: sessionUri,
    chatUri,
    defaultChat: chatUri,
    title: "选字重挂载解锁测试",
    provider: "copilotcli",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    folder: "C:\\work\\repo",
    folderName: "repo",
    workspaceless: false,
    model: "claude-opus-4.6",
    modifiedAt: "2026-11-28T09:00:00Z",
    createdAt: "2026-11-28T08:55:00Z",
    chats: [
      {
        resource: chatUri,
        title: "Main",
        status: 24,
        statusKey: "input",
        statusLabel: "input",
        modifiedAt: "2026-11-28T09:00:00Z",
        isDefault: true,
        originKind: "user",
        interactivity: "interactive",
      },
    ],
    inputNeeded: [
      {
        id: "in-sel-1",
        kind: "chatInput",
        label: "请选择方案",
        requestId: "req-sel-1",
        chatUri,
        questions: [
          {
            id: "q-sel",
            kind: "single-select",
            message: "选一个方案",
            allowFreeformInput: true,
            options: [{ id: "opt-a", label: "方案 A" }],
          },
        ],
      },
    ],
    pendingMessages: [],
    activeClients: [],
    turns: [
      {
        id: "t-1",
        turnNumber: 1,
        startedAt: "2026-11-28T08:58:00Z",
        userText: "测试",
        model: "claude-opus-4.6",
        toolCalls: [],
        assistantParts: [replyText],
        reasoningParts: [],
        finalAssistantText: replyText,
        inputRequests: [],
        errors: [],
        state: "running",
      },
    ],
    totalTurns: 1,
    turnOffset: 0,
    source: "ahp",
    activity: null,
    health: null,
  });

  setHarness({
    rpc: async (method) => {
      if (method === "vsc.chat-draft.get" || method === "vsc.draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.chat-draft.save") {
        return { saved: true, reason: "ok", currentRevision: 1 };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 0,
          sessions: [],
          updatedAt: "2026-11-28T09:00:00Z",
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        pushDetailEvent = onEvent as (ev: ChatWatchEvent) => void;
        onEvent({
          type: "snapshot",
          detail: makeDetail("初始流式回复"),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T09:00:00Z",
        });
      }
      return () => {};
    },
  });

  const view = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true, initialSessionUri: sessionUri }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  // Type into freeform input and start text selection -> outer detail ScrollView locks
  act(() => {
    findNativeInput(view.renderer.root, "vsc-q-freeform-q-sel").props.onChangeText?.("自定义补充文本");
    findNativeInput(view.renderer.root, "vsc-q-freeform-q-sel").props.onSelectionChange?.({
      nativeEvent: { selection: { start: 0, end: 4 } },
    });
  });
  assert.equal(
    view.renderer.root.findByProps({ testID: "vsc-detail-scroll" }).props.scrollEnabled,
    false,
    "active selection inside InputRequestPanel freeform input must lock detail ScrollView",
  );

  // Tap single-select option directly (increments freeformRevs -> resetRevision WITHOUT firing onBlur)
  act(() => {
    view.renderer.root.findByProps({ testID: "vsc-q-opt-q-sel-0" }).props.onPress();
  });
  assert.equal(
    view.renderer.root.findByProps({ testID: "vsc-detail-scroll" }).props.scrollEnabled,
    true,
    "resetRevision remount from tapping option MUST immediately unlock outer detail ScrollView",
  );

  // Push new streaming snapshot -> MUST render live (not frozen in deferredSnapshotRef)
  act(() => {
    pushDetailEvent?.({
      type: "snapshot",
      detail: makeDetail("选字重置后实时恢复的新回复"),
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-28T09:00:05Z",
    });
  });
  const mdPreview = view.renderer.root.findByProps({ testID: "vsc-turn-md-0-preview" });
  const hostMd = mdPreview.findByType("HostMarkdown" as never);
  assert.match(
    String(hostMd.props.markdown),
    /选字重置后实时恢复的新回复/,
    "streaming updates must resume immediately after resetRevision",
  );

  act(() => {
    view.renderer.unmount();
  });
});

test("Accept2 New Issue #2 & non-blocking #1 regression: VscodeChatsShell multi-session dismissed key set does not hide other waiting sessions, clears stale banners, avoids re-popping dismissed sessions, prunes/caps at 50, and wide-mode switch resets removePendingMutation.isPending", async () => {
  // 1. Capacity cap check on recordDismissedInputKey (keeps latest 50 keys, LRU order)
  const capSet = new Set<string>();
  for (let i = 1; i <= MAX_DISMISSED_INPUT_KEYS + 5; i += 1) {
    recordDismissedInputKey(capSet, `key-${i}`);
  }
  assert.equal(capSet.size, MAX_DISMISSED_INPUT_KEYS, "dismissed key set must be capped at 50");
  assert.equal(capSet.has("key-1"), false, "oldest key must be evicted once cap is exceeded");
  assert.equal(capSet.has("key-5"), false);
  assert.equal(capSet.has("key-6"), true);
  assert.equal(capSet.has(`key-${MAX_DISMISSED_INPUT_KEYS + 5}`), true);

  // 2. Multi-session VscodeChatsShell scenarios (1: miss C, 2: stale D banner, 3: B re-pops after B+D dismissed)
  const sessionA: SessionSummary = {
    ...SAMPLE_SESSIONS[1],
    resource: "ahp-session:/multia11-0000-0000-0000-000000000001",
    defaultChat: "ahp-chat:/multia11-c1",
    title: "当前空闲会话A",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    modifiedAt: "2026-11-28T10:00:00Z",
    active: false,
  };
  const sessionB: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/multib22-0000-0000-0000-000000000002",
    defaultChat: "ahp-chat:/multib22-c1",
    title: "需输入会话B",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    modifiedAt: "2026-11-28T10:05:00Z",
    active: true,
  };
  const sessionC: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/multic33-0000-0000-0000-000000000003",
    defaultChat: "ahp-chat:/multic33-c1",
    title: "需输入会话C",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    modifiedAt: "2026-11-28T10:04:00Z",
    active: true,
  };
  const sessionD: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/multid44-0000-0000-0000-000000000004",
    defaultChat: "ahp-chat:/multid44-c1",
    title: "需输入会话D",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    modifiedAt: "2026-11-28T10:06:00Z",
    active: true,
  };

  let activeSessions: SessionSummary[] = [sessionA, sessionB, sessionC];
  const heldRemovals = new Map<string, (val: unknown) => void>();

  const makeWideDetail = (uri: string): SessionDetail => ({
    ...SAMPLE_DETAIL,
    resource: uri,
    chatUri: uri === sessionA.resource ? sessionA.defaultChat : sessionB.defaultChat,
    defaultChat: uri === sessionA.resource ? sessionA.defaultChat : sessionB.defaultChat,
    title: uri === sessionA.resource ? sessionA.title : sessionB.title,
    status: 8,
    statusKey: "running",
    statusLabel: "running",
    inputNeeded: [],
    pendingMessages:
      uri === sessionA.resource
        ? [{ id: "q-wide-a1", kind: "queued", text: "会话A排队项", model: null, thinking: null }]
        : uri === sessionB.resource
          ? [{ id: "q-wide-b1", kind: "queued", text: "会话B排队项", model: null, thinking: null }]
          : [],
  });

  setHarness({
    rpc: async (method, input) => {
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: activeSessions.length,
          sessions: [...activeSessions],
          updatedAt: "2026-11-28T10:07:00Z",
        };
      }
      if (method === "vsc.pending.remove") {
        const inp = input as { id: string };
        return await new Promise((resolve) => {
          heldRemovals.set(inp.id, resolve);
        });
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: activeSessions.length,
          sessions: [...activeSessions],
          updatedAt: "2026-11-28T10:07:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        onEvent({
          type: "snapshot",
          detail: makeWideDetail(req.sessionUri),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T10:07:00Z",
        });
      }
      return () => {};
    },
  });

  const emitAppState = (globalThis as Record<string, unknown>).__VSC_EMIT_APPSTATE__ as (s: string) => void;
  const promptTextOf = (root: ReactTestInstance) =>
    root
      .findByProps({ testID: "vsc-shell-needs-input-prompt" })
      .findAllByType("Text" as never)
      .map((n) => String(n.props.children))
      .join(" ");

  const shellView = renderWithQuery(
    React.createElement(VscodeChatsShell, {
      theme: DARK_THEME,
      compact: false,
      initialSessionUri: sessionA.resource,
    }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });

  // Scenario 1: B (10:05) shows first; dismissing B MUST NOT hide C (10:04) on next check
  assert.match(promptTextOf(shellView.renderer.root), /需输入会话B/);
  act(() => {
    shellView.renderer.root.findByProps({ testID: "vsc-shell-dismiss-needs-input" }).props.onPress();
  });
  assert.equal(shellView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length, 0);

  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.match(
    promptTextOf(shellView.renderer.root),
    /需输入会话C/,
    "dismissing B MUST NOT mask still-waiting session C",
  );
  // Dismiss C too -> now both B and C are dismissed
  act(() => {
    shellView.renderer.root.findByProps({ testID: "vsc-shell-dismiss-needs-input" }).props.onPress();
  });
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(shellView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length, 0);

  // Scenario 2: D (10:06) enters input -> banner shows D; D is answered on PC (without clicking 稍后) -> stale D banner MUST clear!
  activeSessions = [sessionA, sessionB, sessionC, sessionD];
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.match(promptTextOf(shellView.renderer.root), /需输入会话D/);

  activeSessions = [
    sessionA,
    sessionB,
    sessionC,
    { ...sessionD, status: 8, statusKey: "running", statusLabel: "running" },
  ];
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    shellView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "when D is handled on PC and only dismissed B/C remain, stale D banner MUST clear immediately",
  );

  // Scenario 3: Both B and D2 are dismissed; when D2 finishes on PC, unchanged B MUST NOT re-pop!
  const sessionD2: SessionSummary = { ...sessionD, modifiedAt: "2026-11-28T10:07:00Z" };
  activeSessions = [sessionA, sessionB, sessionD2];
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.match(promptTextOf(shellView.renderer.root), /需输入会话D/);
  act(() => {
    shellView.renderer.root.findByProps({ testID: "vsc-shell-dismiss-needs-input" }).props.onPress();
  });
  activeSessions = [
    sessionA,
    sessionB,
    { ...sessionD2, status: 33, statusKey: "idle", statusLabel: "idle" },
  ];
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    shellView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "after dismissing both B and D2 and D2 exiting input, unchanged dismissed B MUST NOT re-pop",
  );

  // Old key for D2 was pruned when D2 exited input, so if D2 enters input again it prompts cleanly while B stays dismissed
  activeSessions = [sessionA, sessionB, sessionD2];
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.match(promptTextOf(shellView.renderer.root), /需输入会话D/);

  // 3. Non-blocking #1: Wide-mode session switch resets removePendingMutation.isPending so new session's remove button is NOT grayed out
  act(() => {
    shellView.renderer.root.findByProps({ testID: "vsc-pending-remove-q-wide-a1" }).props.onPress();
  });
  await act(async () => {
    shellView.renderer.root.findByProps({ testID: "vsc-pending-remove-confirm-yes" }).props.onPress();
    await new Promise((r) => setTimeout(r, 15));
  });
  assert.equal(
    shellView.renderer.root.findByProps({ testID: "vsc-pending-remove-q-wide-a1" }).props.disabled,
    true,
    "in-flight removal on session A should disable session A's remove button",
  );
  // Switch to session B in wide mode BEFORE session A's RPC resolves
  await act(async () => {
    shellView.renderer.root.findByProps({ testID: "vsc-session-row-multib22" }).props.onPress();
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(
    shellView.renderer.root.findByProps({ testID: "vsc-pending-remove-q-wide-b1" }).props.disabled,
    false,
    "switching sessions in wide mode must call removePendingMutation.reset() so new session's remove button is NOT grayed out",
  );

  // Settle held removal on A -> still records under A without polluting B
  await act(async () => {
    heldRemovals.get("q-wide-a1")?.({
      resource: sessionA.resource,
      chatUri: sessionA.defaultChat,
      id: "q-wide-a1",
      kind: "queued",
      removed: true,
      status: "removed",
      message: "已移除排队消息。",
      deduplicated: false,
    });
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.equal(getActiveRemovedPendingRecordsForTests(sessionA.resource).some((r) => r.id === "q-wide-a1"), true);
  assert.equal(getActiveRemovedPendingRecordsForTests(sessionB.resource).length, 0);
  assertAllTextThemed(shellView.renderer.root, DARK_THEME);

  act(() => {
    shellView.renderer.unmount();
  });
});

test("recordDismissedInputKey LRU refresh, !res.connected dismissal retention, Paseo 0.18+ client.onNotificationOpen routing & repeated push-tap navigation", async () => {
  // 1. Low-priority follow-up: duplicate dismissal refreshes LRU order so the refreshed key is NOT evicted first
  const lruSet = new Set<string>();
  recordDismissedInputKey(lruSet, "k-1", 3);
  recordDismissedInputKey(lruSet, "k-2", 3);
  recordDismissedInputKey(lruSet, "k-3", 3);
  // Re-dismiss k-1 -> order becomes [k-2, k-3, k-1]
  recordDismissedInputKey(lruSet, "k-1", 3);
  assert.deepEqual(Array.from(lruSet), ["k-2", "k-3", "k-1"]);
  // Adding k-4 must evict k-2 (true LRU), NOT k-1
  recordDismissedInputKey(lruSet, "k-4", 3);
  assert.deepEqual(Array.from(lruSet), ["k-3", "k-1", "k-4"]);
  assert.equal(lruSet.has("k-2"), false);
  assert.equal(lruSet.has("k-1"), true);

  // 2. buildNotificationOpenScreenInput extracts session + notificationId cleanly and always marks explicit list fallback
  resetShellNavigationStateForTests();
  assert.deepEqual(
    buildNotificationOpenScreenInput({
      type: "opened",
      notificationId: "vsc-n-1",
      data: { session: "ahp-session:/target-1", reason: "input" },
    }),
    { screenId: "chats", params: { session: "ahp-session:/target-1", notif: "vsc-n-1" } },
  );
  assert.deepEqual(
    buildNotificationOpenScreenInput({
      type: "opened",
      notificationId: "vsc-n-2",
      data: {},
    }),
    { screenId: "chats", params: { list: "1", notif: "vsc-n-2" } },
  );
  const fallbackNoId1 = buildNotificationOpenScreenInput({ type: "opened" });
  const fallbackNoId2 = buildNotificationOpenScreenInput({ type: "opened" });
  assert.equal(fallbackNoId1.screenId, "chats");
  assert.equal(fallbackNoId1.params.list, "1");
  assert.ok(fallbackNoId1.params.notif.length > 0, "fallback list navigation must synthesize a notif key");
  assert.notEqual(
    fallbackNoId1.params.notif,
    fallbackNoId2.params.notif,
    "consecutive fallback notifications without notificationId must receive distinct notif keys",
  );

  // 3. index.client.tsx contribute() degrades gracefully on Paseo 0.17.4 (no onNotificationOpen)
  const cleanup017 = contributeClient({
    addScreen() {},
    addSidebarHeaderItem() {},
    addWorkspacePanel() {},
    addCommandCenterItem() {},
  } as never);
  cleanup017();

  // 4. index.client.tsx contribute() on Paseo 0.18+ registers onNotificationOpen, routes openScreen, and cleans up
  type OpenHandler018 = (ctx: {
    event: { type: "opened"; notificationId: string; data?: Record<string, unknown> };
    openScreen: (input: { screenId: string; params?: Record<string, string> }) => void;
  }) => void;
  const registeredOpenHandlers: OpenHandler018[] = [];
  let removedOpenHandler = false;
  const cleanup018 = contributeClient({
    addScreen() {},
    addSidebarHeaderItem() {},
    addWorkspacePanel() {},
    addCommandCenterItem() {},
    onNotificationOpen(fn: OpenHandler018) {
      registeredOpenHandlers.push(fn);
      return () => {
        removedOpenHandler = true;
      };
    },
  } as never);
  assert.equal(registeredOpenHandlers.length, 1, "0.18+ client must register onNotificationOpen handler");
  const openedScreens: Array<{ screenId: string; params?: Record<string, string> }> = [];
  registeredOpenHandlers[0]({
    event: {
      type: "opened",
      notificationId: "vsc-tap-99",
      data: { session: "ahp-session:/tap-target", reason: "toolConfirmation" },
    },
    openScreen: (inp) => openedScreens.push(inp),
  });
  assert.deepEqual(openedScreens, [
    { screenId: "chats", params: { session: "ahp-session:/tap-target", notif: "vsc-tap-99" } },
  ]);
  cleanup018();
  assert.equal(removedOpenHandler, true, "cleanup must remove onNotificationOpen handler");

  // 5. Low-priority follow-up: !res.connected must NOT clear dismissedInputKeysRef (prevents prompt re-pop on reconnect)
  //    + VscodeChatsScreen re-opens target chat on repeated push tap (new params.notif even when params.session unchanged)
  const sessionA: SessionSummary = {
    ...SAMPLE_SESSIONS[1],
    resource: "ahp-session:/reconn-a1",
    defaultChat: "ahp-chat:/reconn-a1-c",
    title: "当前空闲对话A",
    status: 33,
    statusKey: "idle",
    statusLabel: "idle",
    modifiedAt: "2026-11-28T11:00:00Z",
    active: false,
  };
  const sessionB: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/reconn-b2",
    defaultChat: "ahp-chat:/reconn-b2-c",
    title: "需输入对话B",
    status: 24,
    statusKey: "input",
    statusLabel: "input",
    modifiedAt: "2026-11-28T11:05:00Z",
    active: true,
  };

  let hostConnected = true;
  const makeDetail = (uri: string): SessionDetail => ({
    ...SAMPLE_DETAIL,
    resource: uri,
    chatUri: uri === sessionA.resource ? sessionA.defaultChat : sessionB.defaultChat,
    defaultChat: uri === sessionA.resource ? sessionA.defaultChat : sessionB.defaultChat,
    title: uri === sessionA.resource ? sessionA.title : sessionB.title,
    status: uri === sessionB.resource ? 24 : 33,
    statusKey: uri === sessionB.resource ? "input" : "idle",
    statusLabel: uri === sessionB.resource ? "input" : "idle",
    inputNeeded: [],
    pendingMessages: [],
  });

  setHarness({
    rpc: async (method) => {
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.sessions.list") {
        return hostConnected
          ? {
              connected: true,
              hostError: null,
              codeVersion: "1.147.0",
              protocolVersion: "1.2.0",
              fallback: false,
              versionWarning: null,
              totalCount: 2,
              sessions: [sessionA, sessionB],
              updatedAt: "2026-11-28T11:06:00Z",
            }
          : {
              connected: false,
              hostError: "VS Code agent host is not running",
              codeVersion: null,
              protocolVersion: null,
              fallback: false,
              versionWarning: null,
              totalCount: 0,
              sessions: [],
              updatedAt: "2026-11-28T11:06:05Z",
            };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: [sessionA, sessionB],
          updatedAt: "2026-11-28T11:06:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        onEvent({
          type: "snapshot",
          detail: makeDetail(req.sessionUri),
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T11:06:00Z",
        });
      }
      return () => {};
    },
  });

  const emitAppState = (globalThis as Record<string, unknown>).__VSC_EMIT_APPSTATE__ as (s: string) => void;
  const screenView = renderWithQuery(
    React.createElement(VscodeChatsScreen, {
      theme: DARK_THEME,
      layout: { compact: true, platform: "ios" },
      params: { session: sessionA.resource, notif: "vsc-tap-1" },
    } as never),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 35));
  });

  // Banner shows B -> user taps 稍后 (dismiss B)
  assert.ok(screenView.renderer.root.findByProps({ testID: "vsc-shell-needs-input-prompt" }));
  act(() => {
    screenView.renderer.root.findByProps({ testID: "vsc-shell-dismiss-needs-input" }).props.onPress();
  });
  assert.equal(screenView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length, 0);

  // Host briefly becomes unreachable (!res.connected, sessions: [])
  hostConnected = false;
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  // Host reconnects -> B is unchanged, MUST NOT re-pop!
  hostConnected = true;
  await act(async () => {
    emitAppState("background");
    emitAppState("active");
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.equal(
    screenView.renderer.root.findAllByProps({ testID: "vsc-shell-needs-input-prompt" }).length,
    0,
    "host unreachable (!res.connected) must NOT clear dismissedInputKeysRef and re-pop dismissed B on reconnect",
  );

  // User taps Back to chat list (compact mode) while route params.session is still sessionA
  act(() => {
    screenView.renderer.root.findByProps({ testID: "vsc-detail-back" }).props.onPress();
  });
  assert.ok(
    screenView.renderer.root.findByProps({ testID: "vsc-chat-list" }),
    "user should be back on the chat list",
  );

  // Second push notification for the SAME sessionA arrives with a fresh params.notif ("vsc-tap-2")
  await act(async () => {
    screenView.renderer.update(
      React.createElement(
        QueryClientProvider,
        { client: screenView.qc },
        React.createElement(VscodeChatsScreen, {
          theme: DARK_THEME,
          layout: { compact: true, platform: "ios" },
          params: { session: sessionA.resource, notif: "vsc-tap-2" },
        } as never),
      ),
    );
    await new Promise((r) => setTimeout(r, 35));
  });
  assert.ok(
    screenView.renderer.root.findByProps({ testID: "vsc-detail-scroll" }),
    "tapping a new push notification for the same session (new params.notif) MUST re-open ChatDetail",
  );

  act(() => {
    screenView.renderer.unmount();
  });
});

test("sanitizeSessionUriParam, buildNotificationOpenScreenInput & VscodeChatsScreen reject malformed/slash-only/oversized/prototype session params and stay on chat list without mounting ChatDetail", async () => {
  resetShellNavigationStateForTests();
  // 1. Direct unit checks on sanitizeSessionUriParam
  assert.equal(sanitizeSessionUriParam("ahp-session:/1a2b3c4d-0000"), "ahp-session:/1a2b3c4d-0000");
  assert.equal(sanitizeSessionUriParam("  ahp-session:/trim-ok  "), "ahp-session:/trim-ok");
  for (const bad of [
    "",
    "   ",
    "__proto__",
    "constructor",
    "prototype",
    "javascript:alert(1)",
    "file:///C:/secret",
    "ahp-chat:/1234",
    "ahp-session:/",
    "ahp-session://",
    "ahp-session:///",
    "ahp-session:////",
    "ahp-session:/has space",
    "ahp-session:/has\nnewline",
    `ahp-session:/${"Exponent" + "PushToken[LEAK]"}`,
    "ahp-session:/" + "a".repeat(MAX_SESSION_URI_CHARS),
    123,
    null,
    undefined,
  ]) {
    assert.equal(sanitizeSessionUriParam(bad), null, `must reject invalid session: ${String(bad)}`);
  }

  // 2. buildNotificationOpenScreenInput falls back to explicit list + notif params on invalid/empty session
  for (const badSession of [
    "",
    "   ",
    "__proto__",
    "javascript:alert(1)",
    "ahp-chat:/c1",
    "ahp-session:/",
    "ahp-session:///",
    "ahp-session:/" + "x".repeat(600),
  ]) {
    assert.deepEqual(
      buildNotificationOpenScreenInput({
        type: "opened",
        notificationId: "vsc-bad-1",
        data: { session: badSession },
      }),
      { screenId: "chats", params: { list: "1", notif: "vsc-bad-1" } },
      `invalid session ${JSON.stringify(badSession.slice(0, 32))} must fall back to explicit list navigation`,
    );
  }

  // 3. VscodeChatsScreen with invalid/empty/whitespace/slash-only params.session stays on chat list and NEVER mounts ChatDetail
  //    (even if a valid session was previously visited in persistedNavState!)
  const watchedChatUris: string[] = [];
  setHarness({
    rpc: async (method) => {
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-28T12:00:00Z",
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-28T12:00:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        watchedChatUris.push(req.sessionUri);
        onEvent({
          type: "snapshot",
          detail: { ...SAMPLE_DETAIL, resource: req.sessionUri },
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T12:00:00Z",
        });
      }
      return () => {};
    },
  });

  // First mount with valid session so persistedNavState records it, then unmount
  const seedView = renderWithQuery(
    React.createElement(VscodeChatsScreen, {
      theme: DARK_THEME,
      layout: { compact: true, platform: "ios" },
      params: { session: SAMPLE_SESSIONS[0].resource },
    } as never),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.ok(seedView.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
  act(() => {
    seedView.renderer.unmount();
  });
  watchedChatUris.length = 0;

  // Now mount with malformed / empty / whitespace / slash-only params.session -> MUST stay on chat list
  for (const badParams of [
    { session: "__proto__", notif: "vsc-bad-nav" },
    { session: "" },
    { session: "   " },
    { session: "ahp-session:///" },
  ] as Array<Record<string, string>>) {
    // Re-seed persistedNavState before each check so every case proves persisted detail is cleared
    const reseed = renderWithQuery(
      React.createElement(VscodeChatsScreen, {
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        params: { session: SAMPLE_SESSIONS[0].resource },
      } as never),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    act(() => {
      reseed.renderer.unmount();
    });
    watchedChatUris.length = 0;

    const invalidMountView = renderWithQuery(
      React.createElement(VscodeChatsScreen, {
        theme: DARK_THEME,
        layout: { compact: true, platform: "ios" },
        params: badParams,
      } as never),
    );
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20));
    });
    assert.ok(
      invalidMountView.renderer.root.findByProps({ testID: "vsc-chat-list" }),
      `bad params ${JSON.stringify(badParams)} must show chat list`,
    );
    assert.equal(invalidMountView.renderer.root.findAllByProps({ testID: "vsc-detail-scroll" }).length, 0);
    assert.deepEqual(watchedChatUris, [], `invalid params ${JSON.stringify(badParams)} must never subscribe vsc.chat.watch`);
    act(() => {
      invalidMountView.renderer.unmount();
    });
  }

  // Update from valid session to invalid params.session -> MUST return to chat list & unmount ChatDetail
  const invalidUpdateView = renderWithQuery(
    React.createElement(VscodeChatsScreen, {
      theme: DARK_THEME,
      layout: { compact: true, platform: "ios" },
      params: { session: SAMPLE_SESSIONS[0].resource, notif: "vsc-good-1" },
    } as never),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.ok(invalidUpdateView.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));

  await act(async () => {
    invalidUpdateView.renderer.update(
      React.createElement(
        QueryClientProvider,
        { client: invalidUpdateView.qc },
        React.createElement(VscodeChatsScreen, {
          theme: DARK_THEME,
          layout: { compact: true, platform: "ios" },
          params: { session: "javascript:alert(1)", notif: "vsc-bad-2" },
        } as never),
      ),
    );
    await new Promise((r) => setTimeout(r, 25));
  });
  assert.ok(invalidUpdateView.renderer.root.findByProps({ testID: "vsc-chat-list" }));
  assert.equal(invalidUpdateView.renderer.root.findAllByProps({ testID: "vsc-detail-scroll" }).length, 0);

  act(() => {
    invalidUpdateView.renderer.unmount();
  });
});

test("end-to-end notification routing (contributeClient onNotificationOpen -> openScreen -> VscodeChatsScreen & declarative open.params) opens explicit list on invalid/stripped payloads, handles repeated clicks, and preserves ordinary sidebar restoration", async () => {
  resetShellNavigationStateForTests();
  clearMemoryComposeDraft();
  clearComposeDraftStore();

  const watchedChatUris: string[] = [];
  setHarness({
    rpc: async (method) => {
      if (method === "vsc.draft.get" || method === "vsc.chat-draft.get") {
        return { draft: null, currentRevision: 0, currentUpdatedAt: null };
      }
      if (method === "vsc.compose.options") {
        return {
          connected: true,
          hostError: null,
          defaultModel: "gpt-5",
          models: [{ id: "gpt-5", name: "GPT-5", provider: "copilotcli", thinkingLevels: [] }],
          folders: [{ path: "C:\\work\\alpha", name: "alpha" }],
        };
      }
      if (method === "vsc.sessions.list") {
        return {
          connected: true,
          hostError: null,
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-28T12:10:00Z",
        };
      }
      throw new Error("unexpected rpc: " + method);
    },
    subscribe: (method, input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: SAMPLE_SESSIONS.length,
          sessions: SAMPLE_SESSIONS,
          updatedAt: "2026-11-28T12:10:00Z",
        });
      } else if (method === "vsc.chat.watch") {
        const req = input as { sessionUri: string };
        watchedChatUris.push(req.sessionUri);
        onEvent({
          type: "snapshot",
          detail: { ...SAMPLE_DETAIL, resource: req.sessionUri },
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-11-28T12:10:00Z",
        });
      }
      return () => {};
    },
  });

  // Wire the real contributeClient() registration: addScreen("chats") + onNotificationOpen(...)
  type OpenHandler = (ctx: {
    event: { type: "opened"; notificationId?: string; data?: Record<string, unknown> };
    openScreen: (input: { screenId: string; params?: Record<string, string> }) => void;
  }) => void;
  const registeredScreens: Array<React.ComponentType<any>> = [];
  const registeredOnOpens: OpenHandler[] = [];
  const cleanup = contributeClient({
    addScreen(def: { id: string; Component: React.ComponentType<any> }) {
      if (def.id === "chats") registeredScreens.push(def.Component);
    },
    addSidebarHeaderItem() {},
    addWorkspacePanel() {},
    addCommandCenterItem() {},
    onNotificationOpen(fn: OpenHandler) {
      registeredOnOpens.push(fn);
      return () => {};
    },
  } as never);

  assert.equal(registeredScreens.length, 1, "contributeClient must register the chats screen");
  assert.equal(registeredOnOpens.length, 1, "contributeClient must register onNotificationOpen");
  const ChatsScreen = registeredScreens[0];
  assert.equal(ChatsScreen, VscodeChatsScreen, "registered chats screen must be VscodeChatsScreen");
  const onNotificationOpen = registeredOnOpens[0];

  let activeView: ReturnType<typeof renderWithQuery> | null = null;
  const renderScreen = async (params: Record<string, string>) => {
    if (!activeView) {
      activeView = renderWithQuery(
        React.createElement(ChatsScreen, {
          theme: DARK_THEME,
          layout: { compact: true, platform: "ios" },
          params,
        } as never),
      );
    } else {
      await act(async () => {
        activeView!.renderer.update(
          React.createElement(
            QueryClientProvider,
            { client: activeView!.qc },
            React.createElement(ChatsScreen, {
              theme: DARK_THEME,
              layout: { compact: true, platform: "ios" },
              params,
            } as never),
          ),
        );
      });
    }
    await act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  };
  const unmountScreen = () => {
    if (activeView) {
      const v = activeView;
      activeView = null;
      act(() => {
        v.renderer.unmount();
      });
    }
  };
  const triggerNotificationOpen = async (event: {
    type: "opened";
    notificationId?: string;
    data?: Record<string, unknown>;
  }) => {
    let routed: { screenId: string; params?: Record<string, string> } | null = null;
    onNotificationOpen({
      event,
      openScreen: (inp) => {
        routed = inp;
      },
    });
    assert.ok(routed, "onNotificationOpen must call openScreen");
    const target = routed as { screenId: string; params?: Record<string, string> };
    assert.equal(target.screenId, "chats");
    await renderScreen(target.params ?? {});
    return target;
  };
  const assertOnChatListOnly = (contextMsg: string) => {
    assert.ok(activeView, `${contextMsg}: screen must be mounted`);
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-chat-list" }), `${contextMsg}: must render vsc-chat-list`);
    assert.equal(
      activeView!.renderer.root.findAllByProps({ testID: "vsc-detail-scroll" }).length,
      0,
      `${contextMsg}: must NOT mount ChatDetail`,
    );
    assert.equal(
      activeView!.renderer.root.findAllByProps({ testID: "vsc-new-chat-screen" }).length,
      0,
      `${contextMsg}: must NOT mount NewChatComposer`,
    );
  };

  try {
    // ── A. Saved old ChatDetail in persistedNavState + invalid notification callback ──
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    unmountScreen();
    watchedChatUris.length = 0;

    for (const badSession of ["__proto__", "ahp-session:///", "", "   "]) {
      // Re-seed old ChatDetail before each invalid notification check
      await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
      unmountScreen();
      watchedChatUris.length = 0;

      const routed = await triggerNotificationOpen({
        type: "opened",
        notificationId: `vsc-invalid-${badSession.length}`,
        data: { session: badSession },
      });
      assert.equal(routed.params?.list, "1");
      assert.ok(routed.params?.notif);
      assertOnChatListOnly(`saved old detail + callback invalid session ${JSON.stringify(badSession)}`);
      assert.deepEqual(watchedChatUris, [], "must not subscribe vsc.chat.watch for old detail on invalid callback");

      // Unmount and re-enter via ordinary sidebar ({}) -> persisted old detail MUST have been cleared
      unmountScreen();
      await renderScreen({});
      assertOnChatListOnly(`sidebar re-entry after cleared persisted detail (${JSON.stringify(badSession)})`);
      unmountScreen();
    }

    // ── B. Saved NewChatComposer in persistedNavState + invalid notification callback ──
    await renderScreen({ compose: "1" });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-new-chat-screen" }));
    unmountScreen();

    await triggerNotificationOpen({
      type: "opened",
      notificationId: "vsc-clear-compose-1",
      data: { session: "ahp-session:///" },
    });
    assertOnChatListOnly("saved NewChatComposer + callback invalid session");
    unmountScreen();
    await renderScreen({});
    assertOnChatListOnly("sidebar re-entry after cleared persisted NewChatComposer");
    unmountScreen();

    // ── C. Already-mounted ChatDetail & already-mounted NewChatComposer + invalid notification ──
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    await triggerNotificationOpen({
      type: "opened",
      // Omitted notificationId exercises monotonic fallback nav key
      data: { session: "   " },
    });
    assertOnChatListOnly("already-mounted ChatDetail + whitespace session without notificationId");

    // ── D. Repeated invalid notifications after user manually reopens a detail from the list ──
    const rowShortId = shortIdFromUri(SAMPLE_SESSIONS[0].resource);
    await act(async () => {
      activeView!.renderer.root.findByProps({ testID: `vsc-session-row-${rowShortId}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 25));
    });
    assert.ok(
      activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }),
      "user tapping chat row must reopen ChatDetail",
    );

    // Second invalid notification (with explicit new notificationId)
    await triggerNotificationOpen({
      type: "opened",
      notificationId: "vsc-repeat-bad-2",
      data: { session: "" },
    });
    assertOnChatListOnly("repeated invalid notification #2 (explicit id) after reopening detail");

    // User reopens ChatDetail a second time, then third invalid notification arrives WITHOUT notificationId
    await act(async () => {
      activeView!.renderer.root.findByProps({ testID: `vsc-session-row-${rowShortId}` }).props.onPress();
      await new Promise((r) => setTimeout(r, 25));
    });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    await triggerNotificationOpen({
      type: "opened",
      data: { session: "ahp-session:///" },
    });
    assertOnChatListOnly("repeated invalid notification #3 (no id, monotonic fallback) after reopening detail");
    unmountScreen();

    // Already-mounted NewChatComposer -> invalid callback switches directly to chat list
    await renderScreen({ compose: "1" });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-new-chat-screen" }));
    await triggerNotificationOpen({
      type: "opened",
      notificationId: "vsc-mounted-compose-bad",
      data: { session: "" },
    });
    assertOnChatListOnly("already-mounted NewChatComposer + empty session callback");
    unmountScreen();

    // ── E. Oversized multi-byte session stripped by REAL buildPluginPushData & buildPaseoNativeNotificationInput ──
    const oversizedUri = "ahp-session:/" + "汉".repeat(360);
    const directPushPayload = buildPluginPushData({
      sessionUri: oversizedUri,
      guideKind: "chatInput",
      notificationId: "vsc-oversized-direct-1",
    });
    assert.deepEqual(directPushPayload.open, {
      type: "screen",
      screenId: "chats",
      params: { list: "1", notif: "vsc-oversized-direct-1" },
    });
    assert.equal(directPushPayload.data.session, undefined);
    assert.ok(Buffer.byteLength(JSON.stringify(directPushPayload.open), "utf8") <= 1024);
    assert.ok(Buffer.byteLength(JSON.stringify(directPushPayload.data), "utf8") <= 1024);

    // E1. Callback path on saved old detail (unmounted)
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    unmountScreen();
    watchedChatUris.length = 0;
    await triggerNotificationOpen({
      type: "opened",
      notificationId: directPushPayload.notificationId,
      data: directPushPayload.data as Record<string, unknown>,
    });
    assertOnChatListOnly("oversized stripped payload via callback (saved old detail)");
    assert.deepEqual(watchedChatUris, []);
    unmountScreen();

    // E2. Callback path on already-mounted detail
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    await triggerNotificationOpen({
      type: "opened",
      notificationId: directPushPayload.notificationId,
      data: directPushPayload.data as Record<string, unknown>,
    });
    assertOnChatListOnly("oversized stripped payload via callback (mounted detail)");
    unmountScreen();

    // E3. Declarative open.params path on saved old detail (unmounted)
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    unmountScreen();
    watchedChatUris.length = 0;
    await renderScreen(directPushPayload.open.params);
    assertOnChatListOnly("oversized stripped payload via declarative open.params (saved old detail)");
    assert.deepEqual(watchedChatUris, []);
    unmountScreen();

    // E4. Declarative open.params path from buildPaseoNativeNotificationInput on already-mounted detail
    const nativePayload = buildPaseoNativeNotificationInput({
      title: "超长会话",
      stateText: "等待你的回答",
      sessionUri: oversizedUri,
      guideKind: "chatInput",
      dedupeKey: "dedupe-oversized-e2e",
      notificationId: "vsc-oversized-native-2",
    });
    assert.ok(nativePayload.open && nativePayload.open.type === "screen");
    assert.deepEqual(nativePayload.open.params, { list: "1", notif: "vsc-oversized-native-2" });
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    await renderScreen(nativePayload.open.params!);
    assertOnChatListOnly("oversized stripped native payload via declarative open.params (mounted detail)");
    unmountScreen();

    // ── F. Ordinary sidebar entry (params = {}) MUST retain intended navigation restoration ──
    await renderScreen({ session: SAMPLE_SESSIONS[0].resource });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }));
    unmountScreen();

    // Re-enter via ordinary sidebar with empty params -> restores visited ChatDetail (iOS edge-swipe recovery)
    await renderScreen({});
    assert.ok(
      activeView!.renderer.root.findByProps({ testID: "vsc-detail-scroll" }),
      "ordinary sidebar entry ({}) must restore previously selected ChatDetail",
    );
    unmountScreen();

    // Same for composer restoration on ordinary sidebar entry
    await renderScreen({ compose: "1" });
    assert.ok(activeView!.renderer.root.findByProps({ testID: "vsc-new-chat-screen" }));
    unmountScreen();
    await renderScreen({});
    assert.ok(
      activeView!.renderer.root.findByProps({ testID: "vsc-new-chat-screen" }),
      "ordinary sidebar entry ({}) must restore open NewChatComposer",
    );
    unmountScreen();
  } finally {
    unmountScreen();
    cleanup();
    resetShellNavigationStateForTests();
  }
});

test("Background waiting neutral badge & mobile read-only Delegated Task Panel (live progress, refresh, collapse, completed summary/warnings, zero cancel actions)", async () => {
  const bgSession: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/bgwait01-0000-0000-0000-000000000001",
    title: "整理季度构建报告",
    status: 40,
    statusKey: "running",
    statusLabel: "running",
    health: {
      state: "background_waiting",
      label: "后台运行中 · 已 22 分",
      detail: "正在等待后台任务完成通知。",
      reasonCode: "background_work_waiting",
    },
  };
  const agySession: SessionSummary = {
    ...SAMPLE_SESSIONS[0],
    resource: "ahp-session:/agylive1-0000-0000-0000-000000000002",
    title: "Demo plugin task",
    status: 40,
    statusKey: "running",
    statusLabel: "running",
    health: {
      state: "delegated_running",
      label: "委派任务运行中",
      detail: "gemini-2.5-pro 运行中",
      reasonCode: "delegated_agy",
      agyRun: {
        runId: "bridge-20260115-stallprog",
        alive: true,
        status: "running",
        healthState: "running",
        model: "gemini-2.5-pro",
        cwd: "C:\\work\\demo-app",
        startedAt: "2026-01-15T10:00:00Z",
        updatedAt: "2026-01-15T10:03:17Z",
        elapsedSeconds: 197,
        lastLine: "says: 正在编写回归测试",
        steps: 24,
        toolSteps: 11,
        changesSummary: null,
        matchConfidence: "exact",
      },
    },
  };

  setHarness({
    rpc: async () => ({ draft: null }),
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.sessions.watch") {
        onEvent({
          type: "snapshot",
          codeVersion: "1.147.0",
          protocolVersion: "1.2.0",
          fallback: false,
          versionWarning: null,
          totalCount: 2,
          sessions: [bgSession, agySession],
          updatedAt: "2026-01-15T10:03:17Z",
        });
      }
      return () => {};
    },
  });

  // 1. ChatList renders background_waiting & delegated_running neutrally (no yellow statusWarning)
  const listView = renderWithQuery(
    React.createElement(VscodeChatsShell, { theme: DARK_THEME, compact: true }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  const bgPill = listView.renderer.root.findByProps({ testID: "vsc-session-health-bgwait01" });
  const bgRow = listView.renderer.root.findByProps({ testID: "vsc-session-row-bgwait01" });
  assert.notEqual(flattenStyle(bgPill.props.style).borderColor, DARK_THEME.colors.statusWarning);
  assert.notEqual(flattenStyle(bgRow.props.style).borderColor, DARK_THEME.colors.statusWarning);
  assert.match(String(bgPill.findByType("Text" as never).props.children), /后台运行中/);

  const agyPill = listView.renderer.root.findByProps({ testID: "vsc-session-health-agylive1" });
  const agyRow = listView.renderer.root.findByProps({ testID: "vsc-session-row-agylive1" });
  assert.notEqual(flattenStyle(agyPill.props.style).borderColor, DARK_THEME.colors.statusWarning);
  assert.notEqual(flattenStyle(agyRow.props.style).borderColor, DARK_THEME.colors.statusWarning);
  assertAllTextThemed(listView.renderer.root, DARK_THEME);
  act(() => {
    listView.renderer.unmount();
  });

  // 2. ChatDetail renders read-only Delegated Task Panel with live vsc.agy.progress data, refresh, collapse, and zero cancel controls
  let agyProgressCalls = 0;
  let progressResponse: Record<string, unknown> = {
    found: true,
    updatedAt: "2026-01-15T10:07:10Z",
    run: {
      runId: "agy-emu-runner-task-a1b2c3",
      alive: true,
      status: "running",
      healthState: "running",
      model: "gemini-2.5-pro",
      requestedModel: "gemini-2.5-pro",
      startedAt: "2026-01-15T10:00:00Z",
      updatedAt: "2026-01-15T10:07:00Z",
      lastActivityAt: "2026-01-15T10:06:35Z",
      lastActivitySecondsAgo: 25,
      elapsedSeconds: 420,
      steps: 18,
      toolSteps: 9,
      activeActivity: "run_command: npm run test:e2e",
      changesSummary: null,
      finishedReason: null,
      warnings: [],
      errorMessage: null,
      stallReason: null,
      entries: [
        { seq: 14, ts: "2026-01-15T10:05:30Z", elapsedSeconds: 330, kind: "says", summary: "says: Resuming integration suite" },
        { seq: 15, ts: "2026-01-15T10:06:35Z", elapsedSeconds: 395, kind: "cmd_start", summary: "cmd start: npm run test:e2e" },
        { seq: 16, ts: "2026-01-15T10:07:00Z", elapsedSeconds: 420, kind: "heartbeat", summary: "heartbeat elapsed=420s steps=18 tools=9" },
      ],
    },
  };

  let emitChatEvent: ((ev: unknown) => void) | null = null;
  setHarness({
    rpc: async (method, input) => {
      if (method === "vsc.agy.progress") {
        agyProgressCalls += 1;
        assert.equal((input as { runId: string }).runId, "agy-emu-runner-task-a1b2c3");
        return progressResponse;
      }
      if (method === "vsc.chat-draft.get") return { draft: null };
      if (method === "vsc.compose.options") {
        return { connected: true, hostError: null, provider: "copilotcli", defaultModel: null, defaultThinking: null, models: [], folders: [] };
      }
      return {};
    },
    subscribe: (method, _input, onEvent) => {
      if (method === "vsc.chat.watch") {
        emitChatEvent = onEvent;
        onEvent({
          type: "snapshot",
          fallback: false,
          versionWarning: null,
          updatedAt: "2026-01-15T10:07:00Z",
          detail: {
            resource: "ahp-session:/a1000001-0000-4000-8000-000000000001",
            defaultChat: "ahp-chat:/c1000001-0000-4000-8000-000000000001",
            chatUri: "ahp-chat:/c1000001-0000-4000-8000-000000000001",
            title: "整理季度构建报告",
            provider: "copilotcli",
            status: 40,
            statusKey: "running",
            statusLabel: "running",
            folder: "C:\\work\\emu-suite",
            folderName: "emu-suite",
            workspaceless: false,
            model: "gpt-4.1",
            modifiedAt: "2026-01-15T10:00:00.000Z",
            createdAt: "2026-01-15T09:50:00.000Z",
            chats: [
              {
                resource: "ahp-chat:/c1000001-0000-4000-8000-000000000001",
                title: "整理季度构建报告",
                status: 8,
                statusKey: "running",
                statusLabel: "running",
                modifiedAt: "2026-01-15T10:00:00.000Z",
                isDefault: true,
              },
            ],
            inputNeeded: [],
            pendingMessages: [],
            backgroundWork: [
              {
                id: "shell:agy-emu-runner",
                kind: "shell",
                label: "Start delegated verification",
                command: "$runId = 'agy-emu-runner-task-a1b2c3'",
                startedAt: "2026-01-15T10:00:00.000Z",
                shellId: "agy-emu-runner",
                attachment: "attached",
              },
            ],
            turns: [
              {
                id: "t-demo-6",
                turnNumber: 6,
                startedAt: "2026-01-15T10:00:00.000Z",
                userText: "运行端到端验证",
                model: "gpt-4.1",
                toolCalls: [],
                assistantParts: ["已启动后台委派验证任务。"],
                finalAssistantText: "已启动后台委派验证任务。",
                inputRequests: [],
                errors: [],
                state: "running",
              },
            ],
            totalTurns: 6,
            turnOffset: 5,
            source: "ahp",
            activity: null,
            health: {
              state: "delegated_running",
              label: "委派任务运行中",
              detail: "gemini-2.5-pro（agy-emu-runner-task-a1b2c3）",
              reasonCode: "delegated_agy",
              agyRun: {
                runId: "agy-emu-runner-task-a1b2c3",
                alive: true,
                status: "running",
                healthState: "running",
                model: "gemini-2.5-pro",
                cwd: "C:\\work\\emu-suite",
                startedAt: "2026-01-15T10:00:00Z",
                updatedAt: "2026-01-15T10:07:00Z",
                elapsedSeconds: 420,
                lastLine: "heartbeat elapsed=420s",
                steps: 18,
                toolSteps: 9,
                changesSummary: null,
                matchConfidence: "weak",
              },
            },
          },
        });
      }
      return () => {};
    },
  });

  const detailView = renderWithQuery(
    React.createElement(ChatDetail, {
      theme: DARK_THEME,
      compact: true,
      sessionUri: "ahp-session:/a1000001-0000-4000-8000-000000000001",
      initialTitle: "整理季度构建报告",
    }),
  );
  await act(async () => {
    await new Promise((r) => setTimeout(r, 30));
  });

  assert.equal(agyProgressCalls, 1, "detail open must fetch vsc.agy.progress on demand");
  assert.equal(detailView.renderer.root.findAllByProps({ testID: "vsc-health-alert" }).length, 0, "delegated_running must NOT show yellow stall alert");
  const card = detailView.renderer.root.findByProps({ testID: "vsc-agy-run-card" });
  const cardTexts = card.findAllByType("Text" as never).map((t) => String(t.props.children)).join(" ");
  assert.match(cardTexts, /后台委派任务/);
  assert.match(cardTexts, /运行中/);
  assert.match(cardTexts, /agy-emu-runner-task-a1b2c3/);
  assert.match(cardTexts, /gemini-2.5-pro/);
  assert.match(cardTexts, /18 步/);
  assert.match(cardTexts, /9 工具/);
  assert.match(cardTexts, /Resuming integration suite/);
  assert.ok(detailView.renderer.root.findByProps({ testID: "vsc-agy-weak-match" }));
  assert.ok(detailView.renderer.root.findByProps({ testID: "vsc-agy-progress-list" }));

  // Strictly read-only: NO cancel/stop/kill buttons inside the delegated task card
  const cardButtons = card.findAllByType("Pressable" as never);
  for (const btn of cardButtons) {
    const label = String(btn.props.accessibilityLabel || "");
    assert.doesNotMatch(label, /取消|停止|终止|kill|cancel|stop/i, "Delegated Task Panel must be strictly read-only");
  }

  // Toggle collapse hides progress list; toggle back shows it
  act(() => {
    detailView.renderer.root.findByProps({ testID: "vsc-agy-toggle-progress" }).props.onPress();
  });
  assert.equal(detailView.renderer.root.findAllByProps({ testID: "vsc-agy-progress-list" }).length, 0);
  act(() => {
    detailView.renderer.root.findByProps({ testID: "vsc-agy-toggle-progress" }).props.onPress();
  });
  assert.ok(detailView.renderer.root.findByProps({ testID: "vsc-agy-progress-list" }));

  // Transition to completed with warnings + tap refresh -> renders summary status & warnings
  progressResponse = {
    found: true,
    updatedAt: "2026-11-28T13:10:00Z",
    run: {
      ...(progressResponse.run as Record<string, unknown>),
      alive: false,
      status: "ok_with_warning",
      healthState: "warning",
      finishedReason: "completed",
      changesSummary: "+2 ~1 -0",
      warnings: ["SUBAGENT_ACTIONS_UNLISTED: 1 worker action"],
    },
  };
  await act(async () => {
    detailView.renderer.root.findByProps({ testID: "vsc-agy-refresh" }).props.onPress();
    await new Promise((r) => setTimeout(r, 30));
  });
  assert.ok(agyProgressCalls >= 2, "refresh button must refetch vsc.agy.progress");
  assert.ok(detailView.renderer.root.findByProps({ testID: "vsc-agy-summary-status" }));
  const warnBox = detailView.renderer.root.findByProps({ testID: "vsc-agy-warnings" });
  const warnText = warnBox.findAllByType("Text" as never).map((t) => String(t.props.children)).join(" ");
  assert.match(warnText, /SUBAGENT_ACTIONS_UNLISTED/);

  // Also test background_waiting neutral rendering on ChatDetail
  await act(async () => {
    emitChatEvent?.({
      type: "snapshot",
      fallback: false,
      versionWarning: null,
      updatedAt: "2026-11-28T13:12:00Z",
      detail: {
        resource: "ahp-session:/a1000001-0000-4000-8000-000000000001",
        defaultChat: "ahp-chat:/c1000001-0000-4000-8000-000000000001",
        chatUri: "ahp-chat:/c1000001-0000-4000-8000-000000000001",
        title: "整理季度构建报告",
        provider: "copilotcli",
        status: 40,
        statusKey: "running",
        statusLabel: "running",
        folder: "C:\\work\\emu-suite",
        folderName: "emu-suite",
        workspaceless: false,
        model: "gpt-4.1",
        modifiedAt: "2026-11-28T10:06:44.873Z",
        createdAt: "2026-11-28T04:02:16.930Z",
        chats: [],
        inputNeeded: [],
        pendingMessages: [],
        turns: [],
        totalTurns: 0,
        turnOffset: 0,
        source: "ahp",
        activity: null,
        health: {
          state: "background_waiting",
          label: "后台运行中 · 已 25 分",
          detail: "正在等待后台任务完成通知。",
          reasonCode: "background_work_waiting",
          agyRun: null,
        },
      },
    });
    await new Promise((r) => setTimeout(r, 20));
  });
  assert.equal(detailView.renderer.root.findAllByProps({ testID: "vsc-health-alert" }).length, 0);
  assert.ok(detailView.renderer.root.findByProps({ testID: "vsc-health-tool-running" }));
  assertAllTextThemed(detailView.renderer.root, DARK_THEME);

  act(() => {
    detailView.renderer.unmount();
  });
});

test("Acceptance Medium 1 UI regression: AgyTaskPanel displays real failure states with summary.detail, non-checkmark icon for unknown, and all delegated runner progress kinds", () => {
  // 1. Failed run (network_error with PROXY_FALLBACK warning & summary.detail) -> XCircle + danger border + errorMessage visible
  const failedRun = {
    runId: "agy-ui-fail-net",
    alive: false,
    status: "network_error",
    healthState: "failed" as const,
    model: "gemini-2.5-pro",
    requestedModel: "gemini-2.5-pro",
    cwd: "C:\\work\\repo",
    startedAt: "2026-11-28T12:00:00Z",
    updatedAt: "2026-11-28T12:01:00Z",
    lastActivityAt: "2026-11-28T12:01:00Z",
    lastActivitySecondsAgo: 60,
    elapsedSeconds: 60,
    lastLine: "warning PROXY_FALLBACK",
    steps: 2,
    toolSteps: 0,
    activeActivity: null,
    changesSummary: null,
    finishedReason: null,
    warnings: ["PROXY_FALLBACK: proxy 407"],
    errorMessage: "proxyconnect tcp: connection refused",
    stallReason: null,
    entries: [
      { seq: 1, ts: "2026-11-28T12:00:10Z", elapsedSeconds: 10, kind: "warning", summary: "warning PROXY_FALLBACK: proxy 407 -> direct" },
      { seq: 2, ts: "2026-11-28T12:00:20Z", elapsedSeconds: 20, kind: "step_error", summary: "step error: transient RPC error" },
      { seq: 3, ts: "2026-11-28T12:00:30Z", elapsedSeconds: 30, kind: "subagent_start", summary: "subagent start: research" },
      { seq: 4, ts: "2026-11-28T12:00:40Z", elapsedSeconds: 40, kind: "workflow_start", summary: "workflow start: audit" },
      { seq: 5, ts: "2026-11-28T12:00:45Z", elapsedSeconds: 45, kind: "swarm_start", summary: "swarm added worker-1" },
      { seq: 6, ts: "2026-11-28T12:00:50Z", elapsedSeconds: 50, kind: "timeout", summary: "idle timeout (1800.0s)" },
    ],
  };

  let renderer!: TestRenderer.ReactTestRenderer;
  act(() => {
    renderer = TestRenderer.create(
      React.createElement(AgyTaskPanel, {
        theme: DARK_THEME,
        agyRun: failedRun,
        progress: failedRun,
        isFetching: false,
        onRefresh: () => {},
      }),
    );
  });

  const pillText = renderer.root
    .findByProps({ testID: "vsc-agy-status-pill" })
    .findAllByType("Text" as never)
    .map((n) => String(n.props.children))
    .join("");
  assert.match(pillText, /失败（network_error）/);
  const errNode = renderer.root.findByProps({ testID: "vsc-agy-error" });
  const errText = errNode.findAllByType("Text" as never).map((n) => String(n.props.children)).join("");
  assert.match(errText, /proxyconnect tcp: connection refused/);

  const progressList = renderer.root.findByProps({ testID: "vsc-agy-progress-list" });
  const listTexts = progressList.findAllByType("Text" as never).map((n) => String(n.props.children));
  assert.ok(listTexts.includes("告警"), "kind=warning must display label 告警");
  assert.ok(listTexts.includes("错误"), "kind=step_error must display label 错误");
  assert.ok(listTexts.includes("子代理"), "kind=subagent_start must display label 子代理");
  assert.ok(listTexts.includes("工作流"), "kind=workflow_start must display label 工作流");
  assert.ok(listTexts.includes("协作"), "kind=swarm_start must display label 协作");
  assert.ok(listTexts.includes("超时"), "kind=timeout must display label 超时");

  // Verify warning & step_error & timeout kind colors are warning/danger (not generic accent)
  const warnLabelNode = progressList.findAllByType("Text" as never).find((n) => n.props.children === "告警");
  assert.equal(flattenStyle(warnLabelNode?.props.style).color, DARK_THEME.colors.statusWarning);
  const errLabelNode = progressList.findAllByType("Text" as never).find((n) => n.props.children === "错误");
  assert.equal(flattenStyle(errLabelNode?.props.style).color, DARK_THEME.colors.statusDanger);
  const timeoutLabelNode = progressList.findAllByType("Text" as never).find((n) => n.props.children === "超时");
  assert.equal(flattenStyle(timeoutLabelNode?.props.style).color, DARK_THEME.colors.statusDanger);
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });

  // 2. Unknown terminal state must NOT use CheckCircle2 checkmark icon!
  const unknownRun = {
    ...failedRun,
    runId: "agy-ui-unknown",
    status: "unknown",
    healthState: "unknown" as const,
    warnings: [],
    errorMessage: null,
    entries: [],
  };
  act(() => {
    renderer = TestRenderer.create(
      React.createElement(AgyTaskPanel, {
        theme: DARK_THEME,
        agyRun: unknownRun,
        progress: unknownRun,
        isFetching: false,
        onRefresh: () => {},
      }),
    );
  });
  const icons = renderer.root.findAllByType("Icon" as never).map((n) => n.props.name);
  assert.ok(!icons.includes("CheckCircle2"), `unknown status must NEVER render CheckCircle2 icon (got ${icons.join(",")})`);
  assert.ok(icons.includes("HelpCircle"), `unknown status should render HelpCircle icon (got ${icons.join(",")})`);
  assertAllTextThemed(renderer.root, DARK_THEME);

  act(() => {
    renderer.unmount();
  });
});

test("ChatDetail clears restored followUpModel once delayed composeOptionsQuery loads blockedModels", async () => {
  const sessionUri = "ahp-session:/00000000-0000-4000-8000-0000000000f9";
  let resolveOptions!: (val: unknown) => void;
  const optionsPromise = new Promise((resolve) => {
    resolveOptions = resolve;
  });

  setHarness({
    rpc: async (method) => {
      if (method === "vsc.sessions.list") {
        return {
          items: [
            {
              ...SAMPLE_SESSIONS[0],
              resource: sessionUri,
              title: "延迟模型策略测试",
              statusKey: "idle",
              statusLabel: "idle",
            },
          ],
          fallback: false,
          versionWarning: null,
        };
      }
      if (method === "vsc.chat-draft.get") {
        return {
          found: true,
          draft: {
            sessionUri,
            prompt: "恢复草稿文本",
            model: "blocked-model-x",
            thinking: null,
            updatedAt: "2026-01-15T10:00:00Z",
            revision: 1,
          },
          revision: 1,
        };
      }
      if (method === "vsc.chat-draft.save") {
        return { saved: true, conflict: false, draft: null, revision: 2 };
      }
      if (method === "vsc.compose.options") {
        return optionsPromise;
      }
      if (method === "vsc.compose.draft.get") {
        return { draft: null };
      }
      return {};
    },
    subscribe: (method, _input, emit) => {
      if (method === "vsc.chat.watch") {
        queueMicrotask(() => {
          emit({
            type: "snapshot",
            updatedAt: "2026-01-15T10:00:00Z",
            fallback: false,
            versionWarning: null,
            detail: {
              ...SAMPLE_DETAIL,
              resource: sessionUri,
              title: "延迟模型策略测试",
              statusKey: "idle",
              statusLabel: "idle",
              model: "claude-sonnet-4.5",
              inputNeeded: [],
              turns: [],
            },
          });
        });
      }
      return () => {};
    },
  });

  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  let renderer!: TestRenderer.ReactTestRenderer;
  await act(async () => {
    renderer = TestRenderer.create(
      React.createElement(
        QueryClientProvider,
        { client: qc },
        React.createElement(VscodeChatsShell, {
          theme: DARK_THEME,
          compact: true,
          initialSessionUri: sessionUri,
        }),
      ),
    );
    await new Promise((r) => setTimeout(r, 30));
  });

  const toggleBefore = renderer.root
    .findByProps({ testID: "vsc-followup-model-toggle" })
    .findAllByType("Text" as never)
    .map((n) => String(n.props.children))
    .join(" ");
  assert.match(toggleBefore, /blocked-model-x/);

  await act(async () => {
    resolveOptions({
      connected: true,
      hostError: null,
      provider: "copilotcli",
      defaultModel: "claude-sonnet-4.5",
      defaultThinking: null,
      blockedModels: ["blocked-model-x"],
      models: [
        { id: "claude-sonnet-4.5", name: "Claude Sonnet 4.5", policyState: "enabled", thinkingLevels: [], isDefault: true },
        { id: "blocked-model-x", name: "Blocked Model X", policyState: "enabled", thinkingLevels: [], isDefault: false },
      ],
      folders: [],
    });
    await new Promise((r) => setTimeout(r, 30));
  });

  const toggleAfter = renderer.root
    .findByProps({ testID: "vsc-followup-model-toggle" })
    .findAllByType("Text" as never)
    .map((n) => String(n.props.children))
    .join(" ");
  assert.doesNotMatch(toggleAfter, /blocked-model-x/);
  assert.match(toggleAfter, /claude-sonnet-4\.5|Claude Sonnet 4\.5/);

  act(() => {
    renderer.unmount();
  });
  qc.clear();
});
