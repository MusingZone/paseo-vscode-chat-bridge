import { defineRpc, defineSubscription } from "@getpaseo/plugin";
import { z } from "zod";

export const StatusKeySchema = z.enum(["input", "running", "error", "idle", "unknown"]);
export type StatusKey = z.infer<typeof StatusKeySchema>;

export const ChatSummarySchema = z.object({
  resource: z.string(),
  title: z.string(),
  status: z.number(),
  statusKey: StatusKeySchema,
  statusLabel: z.string(),
  isRead: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  modifiedAt: z.string().nullable(),
  isDefault: z.boolean().optional(),
  interactivity: z.string().nullable().optional(),
  originKind: z.string().nullable().optional(),
  parentChat: z.string().nullable().optional(),
  toolCallId: z.string().nullable().optional(),
});
export type ChatSummary = z.infer<typeof ChatSummarySchema>;

export const AgyRunHealthStateSchema = z.enum([
  "running",
  "completed",
  "warning",
  "failed",
  "stalled",
  "dead",
  "unknown",
]);
export type AgyRunHealthState = z.infer<typeof AgyRunHealthStateSchema>;

export const AgyConversationStateSchema = z.enum([
  "initializing",
  "ready",
  "not_found",
  "missing",
  "not_applicable",
]);
export type AgyConversationState = z.infer<typeof AgyConversationStateSchema>;

export const AgyRunStatusSchema = z.object({
  runId: z.string(),
  alive: z.boolean(),
  status: z.string(),
  model: z.string().nullable(),
  requestedModel: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  conversationState: AgyConversationStateSchema.optional(),
  cwd: z.string().nullable(),
  originCwd: z.string().nullable().optional(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastActivityAt: z.string().nullable().optional(),
  lastActivitySecondsAgo: z.number().nullable().optional(),
  elapsedSeconds: z.number().nullable(),
  lastLine: z.string().nullable(),
  steps: z.number().nullable().optional(),
  toolSteps: z.number().nullable(),
  activeActivity: z.string().nullable().optional(),
  changesSummary: z.string().nullable(),
  warnings: z.array(z.string()).optional(),
  errorMessage: z.string().nullable().optional(),
  finishedReason: z.string().nullable().optional(),
  healthState: AgyRunHealthStateSchema.optional(),
  stallReason: z.string().nullable().optional(),
  matchConfidence: z.enum(["exact", "weak"]).optional(),
  matchReason: z.string().nullable().optional(),
  parentRunId: z.string().nullable().optional(),
  isChildStage: z.boolean().optional(),
  stage: z.string().nullable().optional(),
  activeStage: z.string().nullable().optional(),
  activeChildRunId: z.string().nullable().optional(),
});
export type AgyRunStatus = z.infer<typeof AgyRunStatusSchema>;

export const AgyProgressEntrySchema = z.object({
  seq: z.number().nullable(),
  ts: z.string().nullable(),
  elapsedSeconds: z.number().nullable(),
  kind: z.string(),
  summary: z.string(),
});
export type AgyProgressEntry = z.infer<typeof AgyProgressEntrySchema>;

export const AgyRunProgressSchema = z.object({
  runId: z.string(),
  alive: z.boolean(),
  status: z.string(),
  healthState: AgyRunHealthStateSchema,
  model: z.string().nullable(),
  requestedModel: z.string().nullable().optional(),
  conversationId: z.string().nullable().optional(),
  conversationState: AgyConversationStateSchema.optional(),
  startedAt: z.string().nullable(),
  updatedAt: z.string().nullable(),
  lastActivityAt: z.string().nullable(),
  lastActivitySecondsAgo: z.number().nullable(),
  elapsedSeconds: z.number().nullable(),
  steps: z.number().nullable(),
  toolSteps: z.number().nullable(),
  activeActivity: z.string().nullable(),
  changesSummary: z.string().nullable(),
  finishedReason: z.string().nullable(),
  warnings: z.array(z.string()),
  errorMessage: z.string().nullable(),
  stallReason: z.string().nullable().optional(),
  parentRunId: z.string().nullable().optional(),
  isChildStage: z.boolean().optional(),
  stage: z.string().nullable().optional(),
  activeStage: z.string().nullable().optional(),
  activeChildRunId: z.string().nullable().optional(),
  entries: z.array(AgyProgressEntrySchema),
});
export type AgyRunProgress = z.infer<typeof AgyRunProgressSchema>;

export const BackgroundWorkItemSchema = z.object({
  id: z.string(),
  kind: z.string(),
  label: z.string().nullable().optional(),
  command: z.string().nullable().optional(),
  startedAt: z.string().nullable().optional(),
  shellId: z.string().nullable().optional(),
  attachment: z.string().nullable().optional(),
});
export type BackgroundWorkItem = z.infer<typeof BackgroundWorkItemSchema>;

export const SessionHealthStateSchema = z.enum([
  "healthy",
  "tool_running",
  "tool_long_running",
  "background_waiting",
  "stalled",
  "stalled_client_tool",
  "interrupted",
  "delegated_running",
]);
export type SessionHealthState = z.infer<typeof SessionHealthStateSchema>;

export const SessionHealthSchema = z.object({
  state: SessionHealthStateSchema,
  label: z.string(),
  detail: z.string().nullable(),
  reasonCode: z.string().nullable().optional(),
  stalledSeconds: z.number().nullable().optional(),
  stuckToolName: z.string().nullable().optional(),
  stuckClientId: z.string().nullable().optional(),
  canRetry: z.boolean().optional(),
  retryPrompt: z.string().nullable().optional(),
  failureKey: z.string().nullable().optional(),
  acknowledged: z.boolean().optional(),
  agyRun: AgyRunStatusSchema.nullable().optional(),
});
export type SessionHealth = z.infer<typeof SessionHealthSchema>;

export const SessionSummarySchema = z.object({
  resource: z.string(),
  defaultChat: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  status: z.number(),
  statusKey: StatusKeySchema,
  statusLabel: z.string(),
  active: z.boolean(),
  isRead: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  pinSource: z.enum(["local", "vscode"]).nullable().optional(),
  folder: z.string(),
  folderName: z.string().nullable(),
  workspaceless: z.boolean(),
  workingDirectories: z.array(z.string()),
  chatCount: z.number(),
  chats: z.array(ChatSummarySchema),
  model: z.string().nullable(),
  modelSource: z.literal("stored").optional(),
  external: z.boolean(),
  createdAt: z.string().nullable(),
  modifiedAt: z.string().nullable(),
  contentActivityAt: z.string().nullable().optional(),
  health: SessionHealthSchema.nullable().optional(),
});
export type SessionSummary = z.infer<typeof SessionSummarySchema>;

export const ToolCallSchema = z.object({
  id: z.string(),
  name: z.string(),
  displayName: z.string(),
  arg: z.string(),
  status: z.string(),
  contributorKind: z.string().nullable().optional(),
  contributorClientId: z.string().nullable().optional(),
  errorMessage: z.string().nullable().optional(),
  filePath: z.string().nullable().optional(),
  filePaths: z.array(z.string().min(1).max(2048)).max(32).optional(),
  lineStart: z.number().int().positive().nullable().optional(),
  lineEnd: z.number().int().positive().nullable().optional(),
  detail: z.string().nullable().optional(),
  detailsOmitted: z.boolean().optional(),
});
export type ToolCall = z.infer<typeof ToolCallSchema>;

export const TurnUsageSchema = z.object({
  model: z.string().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  credits: z.number().nullable(),
  sessionCredits: z.number().nullable(),
  cost: z.number().nullable(),
  durationMs: z.number().nullable(),
  outputTokensPerSecond: z.number().positive().nullable().optional(),
  modelCallCount: z.number().int().positive().nullable().optional(),
  models: z.array(z.string()).max(32).optional(),
});
export type TurnUsage = z.infer<typeof TurnUsageSchema>;

export const SessionUsageSchema = z.object({
  totalCredits: z.number().nullable(),
  totalInputTokens: z.number().nullable(),
  totalOutputTokens: z.number().nullable(),
  totalCacheReadTokens: z.number().nullable(),
  totalCost: z.number().nullable(),
  hasCredits: z.boolean(),
});
export type SessionUsage = z.infer<typeof SessionUsageSchema>;

export const TurnThinkingSourceSchema = z.enum(["explicit", "default", "host_unexposed"]);
export type TurnThinkingSource = z.infer<typeof TurnThinkingSourceSchema>;

export const TurnSchema = z.object({
  id: z.string(),
  turnNumber: z.number().int().positive(),
  startedAt: z.string().nullable(),
  completedAt: z.string().nullable().optional(),
  userText: z.string(),
  model: z.string().nullable(),
  requestedModel: z.string().nullable().optional(),
  requestedThinking: z.string().nullable().optional(),
  requestedThinkingSource: z.enum(["explicit", "default"]).optional(),
  thinking: z.string().nullable().optional(),
  thinkingSource: TurnThinkingSourceSchema.optional(),
  usage: TurnUsageSchema.nullable().optional(),
  toolCalls: z.array(ToolCallSchema),
  assistantParts: z.array(z.string()),
  reasoningParts: z.array(z.string()).optional(),
  agyRunIds: z.array(z.string()).optional(),
  finalAssistantText: z.string(),
  inputRequests: z.array(z.string()),
  errors: z.array(z.string()),
  state: z.string(),
});
export type Turn = z.infer<typeof TurnSchema>;

const StringArrayAppendPatchSchema = z.object({
  baseLength: z.number().int().nonnegative(),
  lastAppend: z.string().optional(),
  append: z.array(z.string()).optional(),
});

export const TurnPatchSchema = z.object({
  id: z.string(),
  replace: TurnSchema.omit({
    id: true,
    toolCalls: true,
    assistantParts: true,
    reasoningParts: true,
  }).partial().optional(),
  assistantParts: StringArrayAppendPatchSchema.optional(),
  reasoningParts: StringArrayAppendPatchSchema.optional(),
  toolCallCount: z.number().int().nonnegative().optional(),
  toolCallPatches: z.array(
    z.object({
      index: z.number().int().nonnegative(),
      toolCall: ToolCallSchema,
    }),
  ).optional(),
});
export type TurnPatch = z.infer<typeof TurnPatchSchema>;

export const PendingMessageSchema = z.object({
  id: z.string(),
  kind: z.enum(["steering", "queued"]),
  text: z.string(),
  model: z.string().nullable().optional(),
  thinking: z.string().nullable().optional(),
});
export type PendingMessage = z.infer<typeof PendingMessageSchema>;

export const InputQuestionOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
});
export type InputQuestionOption = z.infer<typeof InputQuestionOptionSchema>;

export const InputQuestionKindSchema = z.enum([
  "single-select",
  "multi-select",
  "text",
  "boolean",
  "number",
  "integer",
]);
export type InputQuestionKind = z.infer<typeof InputQuestionKindSchema>;

export const InputQuestionSchema = z.object({
  id: z.string(),
  kind: InputQuestionKindSchema,
  title: z.string().nullable().optional(),
  message: z.string(),
  description: z.string().nullable().optional(),
  required: z.boolean().optional(),
  allowFreeformInput: z.boolean().optional(),
  options: z.array(InputQuestionOptionSchema).optional(),
  defaultValue: z.union([z.string(), z.number(), z.boolean()]).nullable().optional(),
});
export type InputQuestion = z.infer<typeof InputQuestionSchema>;

export const ToolConfirmOptionSchema = z.object({
  id: z.string(),
  label: z.string(),
  description: z.string().nullable().optional(),
  kind: z.string().nullable().optional(),
});
export type ToolConfirmOption = z.infer<typeof ToolConfirmOptionSchema>;

export const PlanReviewSchema = z.object({
  title: z.string().nullable(),
  content: z.string(),
  planUri: z.string().nullable().optional(),
});
export type PlanReviewInfo = z.infer<typeof PlanReviewSchema>;

export const ShellAuthInfoSchema = z.object({
  program: z.string().nullable(),
  prompt: z.string().nullable(),
  command: z.string().nullable(),
});
export type ShellAuthInfo = z.infer<typeof ShellAuthInfoSchema>;

export const InputNeededItemSchema = z.object({
  id: z.string(),
  kind: z.enum(["chatInput", "toolConfirmation", "toolAuthentication", "other"]),
  chatUri: z.string().nullable(),
  label: z.string(),
  // chatInput fields
  requestId: z.string().nullable().optional(),
  title: z.string().nullable().optional(),
  message: z.string().nullable().optional(),
  description: z.string().nullable().optional(),
  url: z.string().nullable().optional(),
  planReview: PlanReviewSchema.nullable().optional(),
  shellAuth: ShellAuthInfoSchema.nullable().optional(),
  questions: z.array(InputQuestionSchema).optional(),
  // toolConfirmation fields
  turnId: z.string().nullable().optional(),
  toolCallId: z.string().nullable().optional(),
  toolName: z.string().nullable().optional(),
  toolDisplayName: z.string().nullable().optional(),
  toolInput: z.string().nullable().optional(),
  confirmationTitle: z.string().nullable().optional(),
  confirmationMessage: z.string().nullable().optional(),
  invocationMessage: z.string().nullable().optional(),
  disclaimer: z.string().nullable().optional(),
  riskAssessment: z.string().nullable().optional(),
  isResultConfirmation: z.boolean().optional(),
  toolOptions: z.array(ToolConfirmOptionSchema).optional(),
});
export type InputNeededItem = z.infer<typeof InputNeededItemSchema>;

export const ActiveClientSchema = z.object({
  clientId: z.string(),
  toolsCount: z.number(),
});
export type ActiveClient = z.infer<typeof ActiveClientSchema>;

export const SessionDetailSchema = z.object({
  resource: z.string(),
  defaultChat: z.string().nullable().optional(),
  chatUri: z.string().nullable(),
  title: z.string(),
  provider: z.string(),
  status: z.number(),
  statusKey: StatusKeySchema,
  statusLabel: z.string(),
  active: z.boolean().optional(),
  isRead: z.boolean().optional(),
  isArchived: z.boolean().optional(),
  isPinned: z.boolean().optional(),
  pinSource: z.enum(["local", "vscode"]).nullable().optional(),
  folder: z.string(),
  folderName: z.string().nullable(),
  workspaceless: z.boolean(),
  model: z.string().nullable(),
  thinking: z.string().nullable().optional(),
  thinkingSource: TurnThinkingSourceSchema.optional(),
  modifiedAt: z.string().nullable(),
  contentActivityAt: z.string().nullable().optional(),
  sessionModifiedAt: z.string().nullable().optional(),
  createdAt: z.string().nullable(),
  chats: z.array(ChatSummarySchema),
  activeClients: z.array(ActiveClientSchema).optional(),
  inputNeeded: z.array(InputNeededItemSchema),
  pendingMessages: z.array(PendingMessageSchema).optional(),
  backgroundWork: z.array(BackgroundWorkItemSchema).optional(),
  turns: z.array(TurnSchema),
  totalTurns: z.number().int().nonnegative(),
  turnOffset: z.number().int().nonnegative(),
  historyHasMore: z.boolean().optional(),
  historyLoadError: z.string().nullable().optional(),
  source: z.string(),
  activity: z.string().nullable(),
  sessionUsage: SessionUsageSchema.nullable().optional(),
  health: SessionHealthSchema.nullable().optional(),
});
export type SessionDetail = z.infer<typeof SessionDetailSchema>;

export const ModelOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  policyState: z.string().nullable(),
  thinkingLevels: z.array(z.string()),
  defaultThinking: z.string().nullable().optional(),
  isDefault: z.boolean(),
  hiddenInVscode: z.boolean().optional(),
  isByok: z.boolean().optional(),
  standaloneRoutingTierOf: z.string().optional(),
  group: z.string().optional(),
  thinkingKind: z.enum(["reasoning", "routing"]).optional(),
  thinkingLabels: z.record(z.string(), z.string()).optional(),
});
export type ModelOption = z.infer<typeof ModelOptionSchema>;

export const ModelCatalogBlockedExampleSchema = z.object({
  id: z.string(),
  name: z.string(),
});
export type ModelCatalogBlockedExample = z.infer<typeof ModelCatalogBlockedExampleSchema>;

export const ModelCatalogProviderSummarySchema = z.object({
  provider: z.string(),
  displayName: z.string().nullable().optional(),
  advertisedCount: z.number().int().nonnegative(),
  policyEligibleCount: z.number().int().nonnegative(),
  policyBlockedCount: z.number().int().nonnegative(),
  policyBlockedExamples: z.array(ModelCatalogBlockedExampleSchema),
});
export type ModelCatalogProviderSummary = z.infer<typeof ModelCatalogProviderSummarySchema>;

export const ModelCatalogStatusSchema = z.object({
  observedAt: z.string(),
  requestedProvider: z.string(),
  advertisedCount: z.number().int().nonnegative(),
  policyEligibleCount: z.number().int().nonnegative(),
  policyBlockedCount: z.number().int().nonnegative(),
  providers: z.array(ModelCatalogProviderSummarySchema),
});
export type ModelCatalogStatus = z.infer<typeof ModelCatalogStatusSchema>;

export const FolderOptionSchema = z.object({
  name: z.string(),
  path: z.string(),
  primaryPath: z.string().nullable().optional(),
  isWorktree: z.boolean().optional(),
  lastModified: z.string().nullable(),
  sessionCount: z.number(),
});
export type FolderOption = z.infer<typeof FolderOptionSchema>;

export const IMAGE_ATTACHMENT_MIMES = [
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/bmp",
] as const;
export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024;
export const MAX_FILE_ATTACHMENT_BYTES = 50 * 1024 * 1024;
export const MAX_MESSAGE_ATTACHMENTS = 6;
export const MAX_IMAGE_ATTACHMENTS = 4;

export const AttachmentSourceSchema = z.enum(["inbox", "workspace"]);
export type AttachmentSource = z.infer<typeof AttachmentSourceSchema>;

/**
 * A reference to a file on the PC. The phone never carries file bytes: the server
 * re-validates the reference at send time, then reads (and, for large photos, compresses) it.
 */
export const MessageAttachmentSchema = z.object({
  id: z.string().min(1).max(160),
  kind: z.enum(["image", "file"]),
  source: AttachmentSourceSchema,
  workspaceFolder: z.string().min(1).max(2048).nullable().optional(),
  displayName: z.string().min(1).max(256),
  path: z.string().min(1).max(2048),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative().max(MAX_FILE_ATTACHMENT_BYTES),
  thumbnailDataUrl: z.string().max(200_000).nullable().optional(),
});
export type MessageAttachment = z.infer<typeof MessageAttachmentSchema>;

export const AttachmentEntrySchema = z.object({
  source: AttachmentSourceSchema,
  kind: z.enum(["image", "file"]),
  path: z.string().min(1).max(2048),
  relativePath: z.string().min(1).max(2048),
  displayName: z.string().min(1).max(256),
  mimeType: z.string().min(1).max(128),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string().nullable(),
});
export type AttachmentEntry = z.infer<typeof AttachmentEntrySchema>;

export const listAttachmentsRpc = defineRpc({
  name: "vsc.attachments.list",
  input: z.object({
    source: AttachmentSourceSchema,
    workspaceFolder: z.string().min(1).max(2048).nullable().optional(),
    query: z.string().max(160).optional(),
    limit: z.number().int().min(1).max(60).optional(),
  }),
  output: z.object({
    source: AttachmentSourceSchema,
    root: z.string().nullable(),
    entries: z.array(AttachmentEntrySchema),
    truncated: z.boolean(),
  }),
});

export const selectAttachmentRpc = defineRpc({
  name: "vsc.attachments.select",
  input: z.object({
    source: AttachmentSourceSchema,
    workspaceFolder: z.string().min(1).max(2048).nullable().optional(),
    path: z.string().min(1).max(2048),
  }),
  output: z.object({
    attachment: MessageAttachmentSchema,
  }),
});

export const PreservedComposeDraftSchema = z.object({
  id: z.string(),
  title: z.string(),
  prompt: z.string(),
  cwd: z.string(),
  workspaceless: z.boolean(),
  model: z.string(),
  thinking: z.string().nullable(),
  savedAt: z.string(),
  sourceRevision: z.number().int().nonnegative().nullable().optional(),
  reason: z.string().optional(),
});
export type PreservedComposeDraft = z.infer<typeof PreservedComposeDraftSchema>;

export const ComposeDraftSchema = z.object({
  title: z.string(),
  prompt: z.string(),
  cwd: z.string(),
  workspaceless: z.boolean(),
  model: z.string(),
  thinking: z.string().nullable(),
  preservedDrafts: z.array(PreservedComposeDraftSchema).optional(),
  revision: z.number().int().nonnegative().optional(),
  clientId: z.string().optional(),
  updatedAt: z.string(),
});
export type ComposeDraft = z.infer<typeof ComposeDraftSchema>;

export const QuestionDraftStateSchema = z.object({
  selected: z.string().optional(),
  selectedMany: z.array(z.string()).optional(),
  freeform: z.string().optional(),
  text: z.string().optional(),
  booleanValue: z.boolean().optional(),
});
export type QuestionDraftState = z.infer<typeof QuestionDraftStateSchema>;

export const PendingMessageOriginSchema = z.object({
  id: z.string().min(1),
  kind: z.enum(["steering", "queued"]),
  originalTextHash: z.string().min(1),
  originalTextPreview: z.string().optional(),
});
export type PendingMessageOrigin = z.infer<typeof PendingMessageOriginSchema>;

export const PreservedQueueEditSchema = z.object({
  id: z.string(),
  kind: z.enum(["steering", "queued"]),
  text: z.string(),
  model: z.string().nullable().optional(),
  thinking: z.string().nullable().optional(),
  thinkingExplicit: z.boolean().optional(),
  originalTextHash: z.string().optional(),
  originalTextPreview: z.string().optional(),
  savedAt: z.string(),
  reason: z.string().optional(),
});
export type PreservedQueueEdit = z.infer<typeof PreservedQueueEditSchema>;

export const PreservedChatDraftSnapshotSchema = z.object({
  id: z.string(),
  prompt: z.string(),
  model: z.string().nullable(),
  thinking: z.string().nullable(),
  thinkingExplicit: z.boolean().optional(),
  mode: z.enum(["send", "steer", "queue"]).optional(),
  sourcePending: PendingMessageOriginSchema.nullable().optional(),
  inputDrafts: z.record(z.string(), z.record(z.string(), QuestionDraftStateSchema)).optional(),
  preservedEdits: z.array(PreservedQueueEditSchema).optional(),
  savedAt: z.string(),
  sourceRevision: z.number().int().nonnegative().nullable().optional(),
  reason: z.string().optional(),
});
export type PreservedChatDraftSnapshot = z.infer<typeof PreservedChatDraftSnapshotSchema>;

export const ChatDraftSchema = z.object({
  sessionUri: z.string(),
  prompt: z.string(),
  model: z.string().nullable(),
  thinking: z.string().nullable(),
  thinkingExplicit: z.boolean().optional(),
  mode: z.enum(["send", "steer", "queue"]).optional(),
  sourcePending: PendingMessageOriginSchema.nullable().optional(),
  activePreservedEditId: z.string().nullable().optional(),
  inputDrafts: z.record(z.string(), z.record(z.string(), QuestionDraftStateSchema)).optional(),
  preservedEdits: z.array(PreservedQueueEditSchema).optional(),
  conflictSnapshots: z.array(PreservedChatDraftSnapshotSchema).optional(),
  revision: z.number().int().nonnegative().optional(),
  clientId: z.string().optional(),
  updatedAt: z.string(),
});
export type ChatDraft = z.infer<typeof ChatDraftSchema>;

export const QuestionAnswerInputSchema = z.object({
  skipped: z.boolean().optional(),
  selected: z.string().optional(),
  selectedMany: z.array(z.string()).optional(),
  freeform: z.string().optional(),
  text: z.string().optional(),
  booleanValue: z.boolean().optional(),
  numberValue: z.number().optional(),
});
export type QuestionAnswerInput = z.infer<typeof QuestionAnswerInputSchema>;

// ─── RPC Contracts ──────────────────────────────────────────────────────────

export const listSessionsRpc = defineRpc({
  name: "vsc.sessions.list",
  input: z.object({
    active: z.boolean().optional(),
    cwd: z.string().optional(),
    archived: z.boolean().optional(),
  }),
  output: z.object({
    connected: z.boolean(),
    hostError: z.string().nullable(),
    codeVersion: z.string().nullable(),
    protocolVersion: z.string().nullable(),
    fallback: z.boolean(),
    versionWarning: z.string().nullable(),
    totalCount: z.number(),
    sessions: z.array(SessionSummarySchema),
    updatedAt: z.string(),
  }),
});

export const SessionSearchMatchSchema = z.object({
  sessionUri: z.string(),
  score: z.number(),
  field: z.enum(["prompt", "reply", "title", "folder", "model"]),
  snippet: z.string(),
  matchedAt: z.string().nullable(),
});
export type SessionSearchMatch = z.infer<typeof SessionSearchMatchSchema>;

export const searchSessionsRpc = defineRpc({
  name: "vsc.sessions.search",
  input: z.object({
    query: z.string().trim().min(1).max(160),
    limit: z.number().int().min(1).max(100).optional(),
    scope: z
      .enum(["all", "title", "folder", "model", "prompt", "reply"])
      .optional(),
  }),
  output: z.object({
    query: z.string(),
    matches: z.array(SessionSearchMatchSchema),
    indexedSessions: z.number().int().nonnegative(),
    totalSessions: z.number().int().nonnegative(),
    warming: z.boolean(),
    tookMs: z.number().nonnegative(),
  }),
});

export const SendReceiptSchema = z.object({
  status: z.enum(["accepted", "in_flight", "uncertain", "not_found"]),
  requestId: z.string().optional(),
  sessionUri: z.string().optional(),
  chatUri: z.string().nullable().optional(),
  mode: z.enum(["turn", "steering", "queued"]).optional(),
  turnId: z.string().optional(),
  pendingId: z.string().nullable().optional(),
  replacedPending: z
    .object({
      id: z.string(),
      kind: z.enum(["steering", "queued"]),
      removed: z.boolean(),
      status: z.enum(["removed", "already_consumed", "content_mismatch", "remove_failed"]).optional(),
      message: z.string().optional(),
    })
    .optional(),
});
export type SendReceipt = z.infer<typeof SendReceiptSchema>;

export const getSessionDetailRpc = defineRpc({
  name: "vsc.session.detail",
  input: z.object({
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    turns: z.number().int().min(1).max(50).optional(),
    checkSendRequestId: z.string().min(1).max(160).optional(),
    compactToolDetails: z.boolean().optional(),
  }),
  output: z.object({
    detail: SessionDetailSchema,
    fallback: z.boolean(),
    versionWarning: z.string().nullable(),
    updatedAt: z.string(),
    sendReceipt: SendReceiptSchema.optional(),
  }),
});

export const getChatToolDetailsRpc = defineRpc({
  name: "vsc.chat.tool-details",
  input: z.object({
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    turnId: z.string().min(1),
  }),
  output: z.object({
    sessionUri: z.string(),
    chatUri: z.string().nullable(),
    turnId: z.string(),
    toolCalls: z.array(ToolCallSchema),
    updatedAt: z.string(),
  }),
});

export const getAgyRunProgressRpc = defineRpc({
  name: "vsc.agy.progress",
  input: z.object({
    runId: z.string().min(1).max(120),
    maxEntries: z.number().int().min(1).max(15).optional(),
  }),
  output: z.object({
    found: z.boolean(),
    run: AgyRunProgressSchema.nullable(),
    updatedAt: z.string(),
  }),
});

export const ReadingPositionSchema = z.object({
  mode: z.enum(["bottom", "offset"]),
  offsetY: z.number().nonnegative(),
  contentHeight: z.number().nonnegative(),
  layoutHeight: z.number().nonnegative(),
  headerCollapsed: z.boolean().optional(),
  maxTurns: z.number().int().positive().max(50).optional(),
  outputSig: z.string().max(256).optional(),
  updatedAt: z.string(),
});
export type ReadingPosition = z.infer<typeof ReadingPositionSchema>;

export const ComposerSelectionPreferenceSchema = z.object({
  model: z.string().min(1).max(256),
  thinking: z.string().max(64).nullable(),
  updatedAt: z.string(),
});
export type ComposerSelectionPreference = z.infer<typeof ComposerSelectionPreferenceSchema>;

export const AcknowledgedFailureSchema = z.object({
  failureKey: z.string().min(1).max(256),
  summaryModifiedAt: z.string().nullable().optional(),
  chatModifiedAt: z.string().nullable().optional(),
  acknowledgedAt: z.string(),
});
export type AcknowledgedFailure = z.infer<typeof AcknowledgedFailureSchema>;

export const ReadStateOverrideSchema = z.object({
  isRead: z.boolean(),
  hostModifiedAt: z.string().nullable().optional(),
  hostAcked: z.boolean().optional(),
  updatedAt: z.string(),
});
export type ReadStateOverride = z.infer<typeof ReadStateOverrideSchema>;

export const PinStateOverrideSchema = z.object({
  isPinned: z.boolean(),
  hostSynced: z.boolean().optional(),
  hostAcked: z.boolean().optional(),
  hostPinnedAtWrite: z.boolean().optional(),
  updatedAt: z.string(),
});
export type PinStateOverride = z.infer<typeof PinStateOverrideSchema>;

export const SessionAliasRecordSchema = z.object({
  alias: z.string().min(1).max(40),
  updatedAt: z.string(),
});
export type SessionAliasRecord = z.infer<typeof SessionAliasRecordSchema>;

export const PcFileStateRecordSchema = z.object({
  path: z.string().min(1).max(2048),
  updatedAt: z.string(),
});
export type PcFileStateRecord = z.infer<typeof PcFileStateRecordSchema>;

export const InputPushDeliverySchema = z.object({
  delivery: z.enum(["delivered", "queued"]),
  updatedAt: z.string(),
});
export type InputPushDelivery = z.infer<typeof InputPushDeliverySchema>;

export const MobileDensitySchema = z.enum(["balanced", "compact", "conservative"]);
export type MobileDensity = z.infer<typeof MobileDensitySchema>;

export const LandscapeKeyboardModeSchema = z.enum(["focus", "compact", "legacy"]);
export type LandscapeKeyboardMode = z.infer<typeof LandscapeKeyboardModeSchema>;

export const UiStateSchema = z.object({
  version: z.literal(1),
  mobileDensity: MobileDensitySchema.optional(),
  landscapeKeyboardMode: LandscapeKeyboardModeSchema.optional(),
  lastComposerSelection: ComposerSelectionPreferenceSchema.nullable(),
  thinkingByModel: z.record(z.string(), z.string().nullable()),
  recentModels: z.array(z.string()).optional(),
  readingPositions: z.record(z.string(), ReadingPositionSchema),
  acknowledgedFailures: z.record(z.string(), AcknowledgedFailureSchema).optional(),
  readStateOverrides: z.record(z.string(), ReadStateOverrideSchema).optional(),
  pinStateOverrides: z.record(z.string(), PinStateOverrideSchema).optional(),
  sessionAliases: z.record(z.string(), SessionAliasRecordSchema).optional(),
  inputPushDeliveries: z.record(z.string(), InputPushDeliverySchema).optional(),
  pcPinnedFiles: z.array(PcFileStateRecordSchema).optional(),
  pcRecentlyOpenedFiles: z.array(PcFileStateRecordSchema).optional(),
});
export type UiState = z.infer<typeof UiStateSchema>;

export const getComposeOptionsRpc = defineRpc({
  name: "vsc.compose.options",
  input: z.object({
    provider: z.string().optional(),
    workspaceHint: z.string().max(2048).optional(),
    includeFolders: z.boolean().optional(),
  }),
  output: z.object({
    connected: z.boolean(),
    hostError: z.string().nullable(),
    provider: z.string(),
    defaultModel: z.string().nullable(),
    defaultModelConfigured: z.boolean().optional(),
    recommendedDefaultModel: z.string().nullable().optional(),
    defaultThinking: z.string().nullable(),
    droppedDefaultThinking: z.string().nullable().optional(),
    confirmationPolicy: z.enum(["required", "high_risk_only"]).optional(),
    blockedModels: z.array(z.string()).optional(),
    lastComposerSelection: ComposerSelectionPreferenceSchema.nullable().optional(),
    thinkingByModel: z.record(z.string(), z.string().nullable()).optional(),
    recentModels: z.array(z.string()).optional(),
    modelPreferencesWarning: z.string().nullable().optional(),
    modelCatalog: ModelCatalogStatusSchema.optional(),
    recommendedFolder: z.string().nullable().optional(),
    models: z.array(ModelOptionSchema),
    folders: z.array(FolderOptionSchema),
  }),
});

export const createChatRpc = defineRpc({
  name: "vsc.chat.create",
  input: z.object({
    requestId: z.string().min(1),
    cwd: z.string().nullable().optional(),
    workspaceless: z.boolean().optional(),
    prompt: z.string().min(1),
    title: z.string().optional(),
    model: z.string().min(1),
    thinking: z.string().nullable().optional(),
    thinkingExplicit: z.boolean().optional(),
    attachments: z.array(MessageAttachmentSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    allowWorktree: z.boolean().optional(),
    provider: z.string().optional(),
  }),
  output: z.object({
    title: z.string(),
    resource: z.string(),
    chatUri: z.string(),
    provider: z.string(),
    model: z.string(),
    modelId: z.string(),
    thinking: z.string().nullable(),
    workspaceless: z.boolean(),
    folder: z.string(),
    deduplicated: z.boolean(),
    modelPreferencesWarning: z.string().nullable().optional(),
  }),
});

export const sendFollowUpRpc = defineRpc({
  name: "vsc.chat.send",
  input: z.object({
    requestId: z.string().min(1),
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    prompt: z.string().min(1),
    model: z.string().optional(),
    thinking: z.string().nullable().optional(),
    thinkingExplicit: z.boolean().optional(),
    attachments: z.array(MessageAttachmentSchema).max(MAX_MESSAGE_ATTACHMENTS).optional(),
    mode: z.enum(["send", "steer", "queue"]).optional(),
    clientTurnId: z.string().min(1).max(80).optional(),
    clientPendingId: z.string().min(1).max(80).optional(),
    replacePending: z
      .object({
        id: z.string().min(1),
        kind: z.enum(["steering", "queued"]),
        expectedTextHash: z.string().min(1),
      })
      .optional(),
  }),
  output: z.object({
    resource: z.string(),
    chatUri: z.string(),
    turnId: z.string(),
    pendingId: z.string().nullable().optional(),
    mode: z.enum(["turn", "steering", "queued"]).optional(),
    title: z.string(),
    model: z.string(),
    thinking: z.string().nullable(),
    deduplicated: z.boolean(),
    modelPreferencesWarning: z.string().nullable().optional(),
    reconciled: z.boolean().optional(),
    replacedPending: z
      .object({
        id: z.string(),
        kind: z.enum(["steering", "queued"]),
        removed: z.boolean(),
        status: z.enum(["removed", "already_consumed", "content_mismatch", "remove_failed"]),
        message: z.string().optional(),
      })
      .optional(),
  }),
});

export const editPendingMessageRpc = defineRpc({
  name: "vsc.pending.edit",
  input: z.object({
    requestId: z.string().min(1),
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    id: z.string().min(1),
    kind: z.enum(["steering", "queued"]),
    prompt: z.string().min(1),
    model: z.string().optional(),
    thinking: z.string().nullable().optional(),
    thinkingExplicit: z.boolean().optional(),
  }),
  output: z.object({
    resource: z.string(),
    chatUri: z.string(),
    id: z.string(),
    kind: z.enum(["steering", "queued"]),
    text: z.string(),
    model: z.string().nullable().optional(),
    thinking: z.string().nullable().optional(),
    message: z.string(),
    deduplicated: z.boolean(),
  }),
});

export const removePendingMessageRpc = defineRpc({
  name: "vsc.pending.remove",
  input: z.object({
    requestId: z.string().min(1),
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    id: z.string().min(1),
    kind: z.enum(["steering", "queued"]),
    expectedTextHash: z.string().optional(),
  }),
  output: z.object({
    resource: z.string(),
    chatUri: z.string(),
    id: z.string(),
    kind: z.enum(["steering", "queued"]),
    removed: z.boolean().optional(),
    status: z.enum(["removed", "already_consumed", "content_mismatch"]).optional(),
    message: z.string(),
    deduplicated: z.boolean(),
  }),
});

export const releaseActiveClientRpc = defineRpc({
  name: "vsc.client.release",
  input: z.object({
    sessionUri: z.string().min(1),
    clientId: z.string().min(1),
  }),
  output: z.object({
    resource: z.string(),
    clientId: z.string(),
    message: z.string(),
  }),
});

export const stopChatRpc = defineRpc({
  name: "vsc.chat.stop",
  input: z.object({
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
  }),
  output: z.object({
    resource: z.string(),
    title: z.string(),
    cancelled: z.number(),
    message: z.string(),
  }),
});

export const answerInputRpc = defineRpc({
  name: "vsc.input.answer",
  input: z.object({
    requestId: z.string().min(1),
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    inputRequestId: z.string().min(1),
    response: z.enum(["accept", "decline", "cancel"]),
    answers: z.record(z.string(), QuestionAnswerInputSchema).optional(),
  }),
  output: z.object({
    resource: z.string(),
    chatUri: z.string(),
    inputRequestId: z.string(),
    response: z.enum(["accept", "decline", "cancel"]),
    message: z.string(),
    deduplicated: z.boolean(),
  }),
});

export const confirmToolRpc = defineRpc({
  name: "vsc.tool.confirm",
  input: z.object({
    requestId: z.string().min(1),
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    turnId: z.string().min(1),
    toolCallId: z.string().min(1),
    approved: z.boolean(),
    isResultConfirmation: z.boolean().optional(),
    selectedOptionId: z.string().nullable().optional(),
    reasonMessage: z.string().nullable().optional(),
  }),
  output: z.object({
    resource: z.string(),
    chatUri: z.string(),
    turnId: z.string(),
    toolCallId: z.string(),
    approved: z.boolean(),
    message: z.string(),
    deduplicated: z.boolean(),
  }),
});

export const getComposeDraftRpc = defineRpc({
  name: "vsc.draft.get",
  input: z.object({}),
  output: z.object({
    draft: ComposeDraftSchema.nullable(),
    currentRevision: z.number().int().nonnegative().nullable().optional(),
    currentUpdatedAt: z.string().nullable().optional(),
  }),
});

export const DraftSaveReasonSchema = z.enum(["ok", "stale", "conflict", "storage_error"]);
export type DraftSaveReason = z.infer<typeof DraftSaveReasonSchema>;

export const saveComposeDraftRpc = defineRpc({
  name: "vsc.draft.save",
  input: z.object({
    draft: ComposeDraftSchema.nullable(),
    revision: z.number().int().nonnegative().optional(),
    updatedAt: z.string().optional(),
    clientId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().nullable().optional(),
    expectedUpdatedAt: z.string().nullable().optional(),
    discardRecoverySnapshotIds: z.array(z.string().min(1)).optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    reason: DraftSaveReasonSchema.optional(),
    currentRevision: z.number().int().nonnegative().nullable().optional(),
    currentUpdatedAt: z.string().nullable().optional(),
    currentDraft: ComposeDraftSchema.nullable().optional(),
    error: z.string().optional(),
  }),
});

export const getChatDraftRpc = defineRpc({
  name: "vsc.chat-draft.get",
  input: z.object({
    sessionUri: z.string().min(1),
  }),
  output: z.object({
    draft: ChatDraftSchema.nullable(),
    currentRevision: z.number().int().nonnegative().nullable().optional(),
    currentUpdatedAt: z.string().nullable().optional(),
  }),
});

export const saveChatDraftRpc = defineRpc({
  name: "vsc.chat-draft.save",
  input: z.object({
    sessionUri: z.string().min(1),
    draft: ChatDraftSchema.nullable(),
    revision: z.number().int().nonnegative().optional(),
    updatedAt: z.string().optional(),
    clientId: z.string().optional(),
    expectedRevision: z.number().int().nonnegative().nullable().optional(),
    expectedUpdatedAt: z.string().nullable().optional(),
    discardRecoverySnapshotIds: z.array(z.string().min(1)).optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    reason: DraftSaveReasonSchema.optional(),
    currentRevision: z.number().int().nonnegative().nullable().optional(),
    currentUpdatedAt: z.string().nullable().optional(),
    currentDraft: ChatDraftSchema.nullable().optional(),
    error: z.string().optional(),
  }),
});

export const getUiStateRpc = defineRpc({
  name: "vsc.ui-state.get",
  input: z.object({
    sessionKey: z.string().min(1).max(512).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    state: UiStateSchema,
    readingPosition: ReadingPositionSchema.nullable().optional(),
    error: z.string().nullable().optional(),
  }),
});

export const saveUiStateRpc = defineRpc({
  name: "vsc.ui-state.save",
  input: z.object({
    mobileDensity: MobileDensitySchema.optional(),
    landscapeKeyboardMode: LandscapeKeyboardModeSchema.optional(),
    lastComposerSelection: ComposerSelectionPreferenceSchema.nullable().optional(),
    thinkingForModel: z
      .object({
        model: z.string().min(1).max(256),
        thinking: z.string().max(64).nullable(),
      })
      .optional(),
    readingPosition: z
      .object({
        key: z.string().min(1).max(512),
        position: ReadingPositionSchema.nullable(),
      })
      .optional(),
    acknowledgedFailure: z
      .object({
        sessionUri: z.string().min(1).max(512),
        chatUri: z.string().min(1).max(512).nullable().optional(),
        record: AcknowledgedFailureSchema.nullable(),
      })
      .optional(),
    readStateOverride: z
      .object({
        sessionUri: z.string().min(1).max(512),
        record: ReadStateOverrideSchema.nullable(),
      })
      .optional(),
    pinStateOverride: z
      .object({
        sessionUri: z.string().min(1).max(512),
        record: PinStateOverrideSchema.nullable(),
      })
      .optional(),
    sessionAlias: z
      .object({
        sessionUri: z.string().min(1).max(512),
        alias: z.string().max(40).nullable(),
      })
      .optional(),
    pcPinnedFile: z
      .object({
        path: z.string().min(1).max(2048),
        pinned: z.boolean(),
      })
      .optional(),
    pcRecentlyOpenedFile: z
      .object({
        path: z.string().min(1).max(2048),
      })
      .optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    error: z.string().nullable().optional(),
  }),
});

export const setSessionReadRpc = defineRpc({
  name: "vsc.session.set-read",
  input: z.object({
    requestId: z.string().max(160).optional(),
    sessionUri: z.string().min(1).max(512),
    isRead: z.boolean(),
    hostModifiedAt: z.string().nullable().optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    resource: z.string(),
    isRead: z.boolean(),
    hostSynced: z.boolean(),
    fallbackPersisted: z.boolean(),
    error: z.string().nullable().optional(),
  }),
});

export const renameSessionRpc = defineRpc({
  name: "vsc.session.rename",
  input: z.object({
    requestId: z.string().max(160).optional(),
    sessionUri: z.string().min(1).max(512),
    title: z.string().min(1).max(160),
  }),
  output: z.object({
    ok: z.boolean(),
    resource: z.string(),
    title: z.string(),
    hostSynced: z.boolean(),
    error: z.string().nullable().optional(),
  }),
});

export const setSessionPinnedRpc = defineRpc({
  name: "vsc.session.set-pinned",
  input: z.object({
    requestId: z.string().max(160).optional(),
    sessionUri: z.string().min(1).max(512),
    isPinned: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    resource: z.string(),
    isPinned: z.boolean(),
    pinSource: z.enum(["local", "vscode"]).nullable(),
    hostSynced: z.boolean(),
    hostSyncError: z.string().nullable().optional(),
    error: z.string().nullable().optional(),
  }),
});

export const setSessionArchivedRpc = defineRpc({
  name: "vsc.session.set-archived",
  input: z.object({
    requestId: z.string().max(160).optional(),
    sessionUri: z.string().min(1).max(512),
    isArchived: z.boolean(),
  }),
  output: z.object({
    ok: z.boolean(),
    resource: z.string(),
    isArchived: z.boolean(),
    hostSynced: z.boolean(),
    error: z.string().nullable().optional(),
  }),
});

export const deleteSessionRpc = defineRpc({
  name: "vsc.session.delete",
  input: z.object({
    requestId: z.string().max(160).optional(),
    sessionUri: z.string().min(1).max(512),
  }),
  output: z.object({
    ok: z.boolean(),
    resource: z.string(),
    deleted: z.boolean().optional(),
    uncertain: z.boolean().optional(),
    requestAccepted: z.boolean(),
    requiresHostConfirmation: z.boolean(),
    error: z.string().nullable().optional(),
  }),
});

export const FilePreviewKindSchema = z.enum([
  "html",
  "markdown",
  "text",
  "directory",
  "image",
  "binary",
  "too_large",
  "not_found",
  "access_denied",
  "error",
]);
export type FilePreviewKind = z.infer<typeof FilePreviewKindSchema>;

export const FilePreviewScopeSchema = z.enum([
  "workspace",
  "session_referenced",
  "external",
  "external_blocked",
  "unknown",
]);
export type FilePreviewScope = z.infer<typeof FilePreviewScopeSchema>;

export const FilePreviewDirectoryEntrySchema = z.object({
  name: z.string(),
  isDirectory: z.boolean(),
  path: z.string(),
  sizeBytes: z.number().int().nonnegative().nullable(),
});
export type FilePreviewDirectoryEntry = z.infer<typeof FilePreviewDirectoryEntrySchema>;

export const FilePreviewResultSchema = z.object({
  ok: z.boolean(),
  kind: FilePreviewKindSchema,
  resolvedPath: z.string().nullable(),
  displayPath: z.string(),
  relativePath: z.string().nullable(),
  fileName: z.string(),
  extension: z.string(),
  mimeType: z.string().nullable().optional(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  modifiedAt: z.string().nullable(),
  encoding: z.string().nullable().optional(),
  totalLines: z.number().int().nonnegative().nullable(),
  startLine: z.number().int().positive().nullable(),
  endLine: z.number().int().positive().nullable(),
  highlightStartLine: z.number().int().positive().nullable(),
  highlightEndLine: z.number().int().positive().nullable(),
  truncated: z.boolean(),
  content: z.string().nullable(),
  imageDataUrl: z.string().max(2_097_152).nullable().optional(),
  imageWidth: z.number().int().positive().nullable().optional(),
  imageHeight: z.number().int().positive().nullable().optional(),
  imageOptimized: z.boolean().optional(),
  entries: z.array(FilePreviewDirectoryEntrySchema).optional(),
  scope: FilePreviewScopeSchema,
  error: z.string().nullable().optional(),
  errorCode: z.string().nullable().optional(),
  sensitive: z.boolean().optional(),
  requiresSensitiveConfirmation: z.boolean().optional(),
});
export type FilePreviewResult = z.infer<typeof FilePreviewResultSchema>;

export const filePreviewRpc = defineRpc({
  name: "vsc.file.preview",
  input: z.object({
    sessionUri: z.string().min(1).max(512),
    chatUri: z.string().min(1).max(512).nullable().optional(),
    rawPath: z.string().min(1).max(2048),
    lineStart: z.number().int().positive().max(10_000_000).nullable().optional(),
    lineEnd: z.number().int().positive().max(10_000_000).nullable().optional(),
    windowStartLine: z.number().int().positive().max(10_000_000).nullable().optional(),
    maxLines: z.number().int().min(1).max(2000).optional(),
    maxBytes: z.number().int().min(1024).max(1_048_576).optional(),
    workspaceHint: z.string().max(1024).nullable().optional(),
    allowExternalAbsolute: z.boolean().optional(),
  }),
  output: FilePreviewResultSchema,
});

export const PcFileVersionSchema = z.object({
  path: z.string().min(1).max(2048),
  name: z.string().min(1).max(512),
  versionLabel: z.string().max(32),
  extension: z.string().max(32),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string(),
  sensitive: z.boolean(),
});
export type PcFileVersion = z.infer<typeof PcFileVersionSchema>;

export const PcFileItemSchema = z.object({
  path: z.string().min(1).max(2048),
  name: z.string().min(1).max(512),
  foldedName: z.string().min(1).max(512),
  extension: z.string().max(32),
  sizeBytes: z.number().int().nonnegative(),
  modifiedAt: z.string(),
  sensitive: z.boolean(),
  source: z.enum(["session_output", "chat_reference", "recent_open", "pinned"]),
  sessionUri: z.string().nullable(),
  sessionTitle: z.string().nullable(),
  versions: z.array(PcFileVersionSchema).optional(),
});
export type PcFileItem = z.infer<typeof PcFileItemSchema>;

export const PcFileGroupSchema = z.object({
  sessionUri: z.string().nullable(),
  title: z.string(),
  modifiedAt: z.string().nullable(),
  items: z.array(PcFileItemSchema),
  truncated: z.boolean(),
});
export type PcFileGroup = z.infer<typeof PcFileGroupSchema>;

export const PcQuickRootSchema = z.object({
  key: z.enum(["computer", "home", "desktop", "documents", "downloads", "workspace"]),
  label: z.string(),
  path: z.string().min(1).max(2048),
  available: z.boolean(),
});
export type PcQuickRoot = z.infer<typeof PcQuickRootSchema>;

export const PcFilesListResultSchema = z.object({
  ok: z.boolean(),
  groups: z.array(PcFileGroupSchema),
  pinned: z.array(PcFileItemSchema),
  recentlyOpened: z.array(PcFileItemSchema),
  quickRoots: z.array(PcQuickRootSchema),
  generatedAt: z.string(),
  warning: z.string().nullable(),
});
export type PcFilesListResult = z.infer<typeof PcFilesListResultSchema>;

export const listPcFilesRpc = defineRpc({
  name: "vsc.pc-files.list",
  input: z.object({
    sessionUri: z.string().min(1).max(512).optional(),
    chatUri: z.string().min(1).max(512).nullable().optional(),
    query: z.string().max(512).optional(),
    limit: z.number().int().min(1).max(1000).optional(),
  }),
  output: PcFilesListResultSchema,
});

export const PcPathKindSchema = z.enum([
  "file",
  "directory",
  "drive_root",
  "not_found",
  "access_denied",
  "error",
]);
export type PcPathKind = z.infer<typeof PcPathKindSchema>;

export const PcDirectoryEntrySchema = z.object({
  name: z.string().min(1).max(512),
  path: z.string().min(1).max(2048),
  isDirectory: z.boolean(),
  isSymlink: z.boolean(),
  sizeBytes: z.number().int().nonnegative().nullable(),
  modifiedAt: z.string().nullable(),
  sensitive: z.boolean(),
});
export type PcDirectoryEntry = z.infer<typeof PcDirectoryEntrySchema>;

export const resolvePcPathRpc = defineRpc({
  name: "vsc.pc-files.resolve",
  input: z.object({
    path: z.string().min(1).max(2048),
  }),
  output: z.object({
    ok: z.boolean(),
    kind: PcPathKindSchema,
    inputPath: z.string(),
    normalizedPath: z.string().nullable(),
    name: z.string(),
    sizeBytes: z.number().int().nonnegative().nullable(),
    modifiedAt: z.string().nullable(),
    sensitive: z.boolean(),
    error: z.string().nullable(),
    errorCode: z.string().nullable(),
    completions: z.array(PcDirectoryEntrySchema),
  }),
});

export const listPcDirectoryRpc = defineRpc({
  name: "vsc.pc-files.list-directory",
  input: z.object({
    path: z.string().min(1).max(2048),
    cursor: z.string().max(64).nullable().optional(),
    limit: z.number().int().min(1).max(200).optional(),
    sort: z.enum(["name", "modified"]).optional(),
  }),
  output: z.object({
    ok: z.boolean(),
    path: z.string(),
    parentPath: z.string().nullable(),
    entries: z.array(PcDirectoryEntrySchema),
    nextCursor: z.string().nullable(),
    totalCount: z.number().int().nonnegative(),
    capped: z.boolean(),
    error: z.string().nullable(),
    errorCode: z.string().nullable(),
  }),
});

export const previewPcFileRpc = defineRpc({
  name: "vsc.pc-files.preview",
  input: z.object({
    path: z.string().min(1).max(2048),
    confirmSensitive: z.boolean().optional(),
    windowStartLine: z.number().int().positive().max(10_000_000).nullable().optional(),
    maxLines: z.number().int().min(1).max(2000).optional(),
    maxBytes: z.number().int().min(1024).max(1_048_576).optional(),
  }),
  output: FilePreviewResultSchema,
});

export const BridgeSettingsPushStatusSchema = z.enum(["custom", "auto", "off"]);
export type BridgeSettingsPushStatus = z.infer<typeof BridgeSettingsPushStatusSchema>;

export const BridgePushHealthStateSchema = z.enum([
  "healthy",
  "warning",
  "error",
  "disabled",
  "unavailable",
]);
export type BridgePushHealthState = z.infer<typeof BridgePushHealthStateSchema>;

export const BridgePushHealthSchema = z.object({
  state: BridgePushHealthStateSchema,
  warningCodes: z.array(z.string().min(1).max(80)).max(20),
  helperConfigured: z.boolean(),
  tokenCount: z.number().int().nonnegative(),
  liveTokenCount: z.number().int().nonnegative(),
  cachedTokenCount: z.number().int().nonnegative(),
  freshTokenCount: z.number().int().nonnegative(),
  expiredTokenCount: z.number().int().nonnegative(),
  pendingCount: z.number().int().nonnegative(),
  lastAcceptedAt: z.string().nullable(),
  lastReceipt: z.enum(["delivered", "pending", "error"]).nullable(),
  lastFailureAt: z.string().nullable(),
  subscriptionExpiresAt: z.string().nullable(),
  subscriptionExpired: z.boolean(),
  notificationsEnabled: z.boolean().nullable(),
  pluginNotificationsEnabled: z.boolean().nullable(),
  pluginMuted: z.boolean(),
  daemonUp: z.boolean().nullable(),
  phoneDisplayVerified: z.literal(false),
  checkedAt: z.string(),
});
export type BridgePushHealth = z.infer<typeof BridgePushHealthSchema>;

export const BridgeSettingsSnapshotSchema = z.object({
  connected: z.boolean(),
  hostError: z.string().nullable(),
  provider: z.string(),
  defaultModel: z.string().nullable(),
  defaultModelEnvOverride: z.string().nullable(),
  effectiveDefaultModel: z.string().nullable(),
  automaticDefaultModel: z.string().nullable().optional(),
  hostDefaultModel: z.string().nullable(),
  defaultThinking: z.string().nullable(),
  effectiveDefaultThinking: z.string().nullable().optional(),
  automaticDefaultThinking: z.string().nullable().optional(),
  blockedModels: z.array(z.string()),
  effectiveBlockedModels: z.array(z.string()),
  blockedModelsEnvOverride: z.boolean(),
  notifyOnStall: z.boolean(),
  notifyOnComplete: z.boolean().optional(),
  enablePaseoDesktopNotifications: z.boolean(),
  pushStatus: BridgeSettingsPushStatusSchema,
  pushHealth: BridgePushHealthSchema.optional(),
  modelPreferencesWarning: z.string().nullable().optional(),
  modelCatalog: ModelCatalogStatusSchema.optional(),
  models: z.array(ModelOptionSchema),
});
export type BridgeSettingsSnapshot = z.infer<typeof BridgeSettingsSnapshotSchema>;

export const getBridgeSettingsRpc = defineRpc({
  name: "vsc.settings.get",
  input: z.object({
    provider: z.string().optional(),
  }),
  output: BridgeSettingsSnapshotSchema,
});

export const saveBridgeSettingsRpc = defineRpc({
  name: "vsc.settings.save",
  input: z.object({
    provider: z.string().optional(),
    defaultModel: z.string().max(256).nullable().optional(),
    defaultThinking: z.string().max(64).nullable().optional(),
    blockedModels: z.array(z.string().max(128)).max(64).optional(),
    notifyOnStall: z.boolean().optional(),
    notifyOnComplete: z.boolean().optional(),
    enablePaseoDesktopNotifications: z.boolean().optional(),
  }),
  output: z.object({
    saved: z.boolean(),
    error: z.string().nullable(),
    settings: BridgeSettingsSnapshotSchema.nullable(),
  }),
});

export const UsagePeriodFilterSchema = z.enum(["today", "7d", "30d", "all"]);
export type UsagePeriodFilter = z.infer<typeof UsagePeriodFilterSchema>;

export const UsageSourceStatusSchema = z.enum([
  "available",
  "loading",
  "stale",
  "partial",
  "empty",
  "expired_auth",
  "sso_required",
  "permission_denied",
  "offline",
  "unavailable",
  "error",
]);
export type UsageSourceStatus = z.infer<typeof UsageSourceStatusSchema>;

export const UsageSourceCategorySchema = z.enum([
  "allowance",
  "gateway_budget",
  "enterprise_portal",
  "local_telemetry",
]);
export type UsageSourceCategory = z.infer<typeof UsageSourceCategorySchema>;

export const UsageQuotaWindowSchema = z.object({
  id: z.string(),
  label: z.string(),
  used: z.number().nullable(),
  limit: z.number().nullable(),
  remaining: z.number().nullable(),
  percentUsed: z.number().nullable(),
  percentRemaining: z.number().nullable(),
  unit: z.string().nullable(),
  periodLabel: z.string().nullable(),
  resetsAt: z.string().nullable(),
  observedAt: z.string().nullable().optional(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
  note: z.string().nullable().optional(),
});
export type UsageQuotaWindow = z.infer<typeof UsageQuotaWindowSchema>;

export const UsageDetailFactSchema = z.object({
  id: z.string(),
  label: z.string(),
  value: z.string(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
  prominence: z.enum(["primary", "secondary"]).optional(),
});
export type UsageDetailFact = z.infer<typeof UsageDetailFactSchema>;

export const UsageBreakdownRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  sublabel: z.string().nullable().optional(),
  value: z.number().nullable(),
  valueLabel: z.string(),
  /** Bar length relative to the largest row, 0..1. */
  share: z.number().min(0).max(1).nullable().optional(),
  highlight: z.boolean().optional(),
  tone: z.enum(["default", "ok", "warning", "danger"]).optional(),
});
export type UsageBreakdownRow = z.infer<typeof UsageBreakdownRowSchema>;

export const UsageBreakdownSchema = z.object({
  id: z.string(),
  title: z.string(),
  note: z.string().nullable().optional(),
  unit: z.string().nullable().optional(),
  collapsedRows: z.number().int().min(1).max(40).optional(),
  rows: z.array(UsageBreakdownRowSchema).max(40),
});
export type UsageBreakdown = z.infer<typeof UsageBreakdownSchema>;

export const UsageSourceCardSchema = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string().nullable(),
  category: UsageSourceCategorySchema,
  provider: z.string().nullable(),
  status: UsageSourceStatusSchema,
  statusLabel: z.string(),
  statusMessage: z.string().nullable(),
  refreshState: z.enum(["idle", "refreshing", "failed"]).optional(),
  actionHint: z.string().nullable().optional(),
  observedAt: z.string().nullable(),
  refreshedAt: z.string().nullable().optional(),
  refreshIntervalSeconds: z.number().int().positive().nullable().optional(),
  sourceLabel: z.string(),
  limitations: z.array(z.string()),
  windows: z.array(UsageQuotaWindowSchema),
  facts: z.array(UsageDetailFactSchema),
  breakdowns: z.array(UsageBreakdownSchema).max(12).optional(),
  /** Paseo provider ids whose built-in quota card this card replaces (their live figures are merged in as a fact). */
  absorbProviders: z.array(z.string().max(80)).max(8).optional(),
  /** Display order; lower first. Cards without an order keep their relative position after ordered ones. */
  order: z.number().optional(),
});
export type UsageSourceCard = z.infer<typeof UsageSourceCardSchema>;

export const LocalModelUsageRowSchema = z.object({
  model: z.string(),
  provider: z.string(),
  sessionCount: z.number().int().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  credits: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  lastUsedAt: z.string().nullable(),
});
export type LocalModelUsageRow = z.infer<typeof LocalModelUsageRowSchema>;

export const LocalWorkspaceUsageRowSchema = z.object({
  workspaceLabel: z.string(),
  workspaceless: z.boolean(),
  sessionCount: z.number().int().nonnegative(),
  activeCount: z.number().int().nonnegative(),
  turnCount: z.number().int().nonnegative(),
  credits: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  lastUsedAt: z.string().nullable(),
});
export type LocalWorkspaceUsageRow = z.infer<typeof LocalWorkspaceUsageRowSchema>;

export const LocalSessionTelemetrySummarySchema = z.object({
  period: UsagePeriodFilterSchema,
  periodLabel: z.string(),
  hostConnected: z.boolean(),
  fallbackMode: z.boolean(),
  completeness: z.enum(["complete", "partial"]).optional(),
  targetSessions: z.number().int().nonnegative().optional(),
  scannedSessions: z.number().int().nonnegative(),
  deferredSessions: z.number().int().nonnegative().optional(),
  coveredRangeStartAt: z.string().nullable().optional(),
  coveredRangeEndAt: z.string().nullable().optional(),
  matchedSessions: z.number().int().nonnegative(),
  activeSessions: z.number().int().nonnegative(),
  totalTurns: z.number().int().nonnegative(),
  totalCredits: z.number().nullable(),
  totalInputTokens: z.number().nullable(),
  totalOutputTokens: z.number().nullable(),
  totalCacheReadTokens: z.number().nullable(),
  byModel: z.array(LocalModelUsageRowSchema),
  byWorkspace: z.array(LocalWorkspaceUsageRowSchema),
  observedAt: z.string(),
  limitations: z.array(z.string()),
});
export type LocalSessionTelemetrySummary = z.infer<typeof LocalSessionTelemetrySummarySchema>;

export const UsageDashboardSnapshotSchema = z.object({
  period: UsagePeriodFilterSchema,
  updatedAt: z.string(),
  configHintPath: z.string().nullable(),
  sourcesCompleteness: z.enum(["complete", "partial", "stale", "error"]).optional(),
  pendingSourcesMessage: z.string().nullable().optional(),
  sources: z.array(UsageSourceCardSchema),
  localTelemetry: LocalSessionTelemetrySummarySchema.nullable(),
});
export type UsageDashboardSnapshot = z.infer<typeof UsageDashboardSnapshotSchema>;

export const getUsageDashboardRpc = defineRpc({
  name: "vsc.usage.dashboard",
  input: z.object({
    period: UsagePeriodFilterSchema.optional(),
    forceRefresh: z.boolean().optional(),
    workspacePath: z.string().max(1024).nullable().optional(),
    /** Defaults to true; the dashboard UI sends false because it only shows online sources. */
    includeLocalTelemetry: z.boolean().optional(),
  }),
  output: UsageDashboardSnapshotSchema,
});

// ─── Live AHP Subscriptions (only open while mounted) ───────────────────────

export const SessionsWatchEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("snapshot"),
    codeVersion: z.string().nullable(),
    protocolVersion: z.string().nullable(),
    fallback: z.boolean(),
    versionWarning: z.string().nullable(),
    totalCount: z.number(),
    sessions: z.array(SessionSummarySchema),
    updatedAt: z.string(),
  }),
  z.object({
    type: z.literal("disconnected"),
    reason: z.string(),
    reconnecting: z.boolean().optional(),
    retryInMs: z.number().int().nonnegative().optional(),
    attempt: z.number().int().nonnegative().optional(),
    maxAttempts: z.number().int().nonnegative().optional(),
    updatedAt: z.string(),
  }),
]);
export type SessionsWatchEvent = z.infer<typeof SessionsWatchEventSchema>;

export const sessionsWatchSub = defineSubscription({
  name: "vsc.sessions.watch",
  input: z.object({
    nonce: z.number().int().nonnegative().optional(),
  }),
  event: SessionsWatchEventSchema,
});

export const ChatPreviewSchema = z.object({
  sessionUri: z.string(),
  chatUri: z.string(),
  prompt: z.string().max(600),
  reply: z.string().min(1).max(4200),
  truncated: z.boolean(),
  cached: z.boolean(),
});
export type ChatPreview = z.infer<typeof ChatPreviewSchema>;

const chatWatchIdSchema = z.string().min(1).max(36).optional();
export const ChatWatchEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("preview"),
    watchId: chatWatchIdSchema,
    preview: ChatPreviewSchema,
  }),
  z.object({
    type: z.literal("snapshot"),
    watchId: chatWatchIdSchema,
    detail: SessionDetailSchema,
    fallback: z.boolean(),
    versionWarning: z.string().nullable(),
    updatedAt: z.string(),
    snapshotSeq: z.number().int().nonnegative().optional(),
    streamId: z.string().optional(),
  }),
  z.object({
    type: z.literal("delta"),
    watchId: chatWatchIdSchema,
    streamId: z.string(),
    baseSeq: z.number().int().positive(),
    snapshotSeq: z.number().int().positive(),
    updatedAt: z.string(),
    meta: SessionDetailSchema.omit({ turns: true }),
    turnOrder: z.array(z.string()),
    upsert: z.array(TurnSchema),
    turnPatches: z.array(TurnPatchSchema).optional(),
  }),
  z.object({
    type: z.literal("disconnected"),
    watchId: chatWatchIdSchema,
    reason: z.string(),
    reconnecting: z.boolean().optional(),
    retryInMs: z.number().int().nonnegative().optional(),
    attempt: z.number().int().nonnegative().optional(),
    maxAttempts: z.number().int().nonnegative().optional(),
    updatedAt: z.string(),
  }),
]);
export type ChatWatchEvent = z.infer<typeof ChatWatchEventSchema>;

export const chatWatchSub = defineSubscription({
  name: "vsc.chat.watch",
  input: z.object({
    sessionUri: z.string().min(1),
    chatUri: z.string().nullable().optional(),
    maxTurns: z.number().int().min(1).max(50),
    nonce: z.number().int().nonnegative().optional(),
    delivery: z.enum(["progressive-v1", "progressive-v2"]).optional(),
    watchId: chatWatchIdSchema,
  }),
  event: ChatWatchEventSchema,
});
