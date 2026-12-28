import { defineRpc } from "@getpaseo/plugin";
import { z } from "zod";

export const AutoTasksHealthSchema = z.enum(["ok", "degraded", "error", "disabled"]);
export type AutoTasksHealth = z.infer<typeof AutoTasksHealthSchema>;

export const AutoTasksActionIdSchema = z.enum([
  "post-reply",
  "redraft",
  "retry",
  "merge",
  "close",
  "resolve",
  "ignore",
]);
export type AutoTasksActionId = z.infer<typeof AutoTasksActionIdSchema>;

export const AutoTasksActionInputSchema = z.object({
  field: z.literal("note"),
  label: z.string(),
  required: z.boolean(),
  maxLength: z.number().int().positive().max(10_000),
}).strict();

export const AutoTasksActionSchema = z.object({
  id: AutoTasksActionIdSchema,
  label: z.string(),
  enabled: z.boolean(),
  disabledReason: z.string().nullable().optional(),
  risk: z.enum([
    "public",
    "local-draft",
    "local-agent",
    "public-irreversible",
    "destructive-local",
  ]),
  public: z.boolean(),
  irreversible: z.boolean(),
  confirmation: z.object({
    kind: z.enum(["full-text", "replacement-preview", "target-impact"]),
    title: z.string(),
    impact: z.string(),
  }).strict(),
  input: AutoTasksActionInputSchema.nullable(),
}).strict();
export type AutoTasksAction = z.infer<typeof AutoTasksActionSchema>;

export const AutoTasksFindingSchema = z.object({
  severity: z.string(),
  file: z.string(),
  line: z.number().int().nonnegative().nullable(),
  detail: z.string(),
  summary: z.string(),
}).strict();
export type AutoTasksFinding = z.infer<typeof AutoTasksFindingSchema>;

export const AutoTasksCheckSchema = z.object({
  command: z.string(),
  where: z.string(),
  result: z.string(),
  note: z.string(),
}).strict();

export const AutoTasksAttentionItemSchema = z.object({
  id: z.string().min(1).max(320),
  taskId: z.string(),
  kind: z.enum(["pull-request-review", "issue-review"]),
  state: z.literal("awaiting_user"),
  title: z.string(),
  subtitle: z.string(),
  updatedAt: z.string(),
  revision: z.string(),
  target: z.object({
    key: z.string(),
    url: z.string().url(),
  }).strict(),
  review: z.object({
    verdict: z.string(),
    security: z.string(),
    ci: z.string(),
    majorFindings: z.number().int().nonnegative(),
    testsPassed: z.number().int().nonnegative().nullable(),
    testsTotal: z.number().int().nonnegative().nullable(),
  }).strict(),
  report: z.object({
    id: z.string(),
    summary: z.string(),
    findings: z.array(AutoTasksFindingSchema),
    checks: z.array(AutoTasksCheckSchema),
    failToPass: z.object({
      base_failed: z.boolean().nullable().optional(),
      fix_passed: z.boolean().nullable().optional(),
      pr_passed: z.boolean().nullable().optional(),
      evidence: z.string().nullable().optional(),
    }).passthrough(),
  }).strict(),
  reply: z.object({
    id: z.string(),
    sha256: z.string(),
    text: z.string(),
    finalText: z.string(),
    postedAt: z.string().nullable(),
    postedSha256: z.string().nullable(),
  }).strict(),
  actions: z.array(AutoTasksActionSchema),
}).strict();
export type AutoTasksAttentionItem = z.infer<typeof AutoTasksAttentionItemSchema>;

export const AutoTasksTaskSchema = z.object({
  id: z.string(),
  name: z.string(),
  placement: z.enum(["main", "ended", "shelf"]),
  health: AutoTasksHealthSchema,
  state: z.string(),
  enabled: z.boolean(),
  busy: z.boolean(),
  lastRun: z.string().nullable(),
  lastRunShort: z.string(),
  nextRun: z.string().nullable(),
  nextRunShort: z.string(),
  result: z.string().nullable(),
  digest: z.array(z.string()),
  brief: z.string(),
  warningSummary: z.string(),
  errorCount: z.number().int().nonnegative(),
  schedule: z.object({
    name: z.string(),
    state: z.string(),
    lastRun: z.string().nullable(),
    lastResult: z.union([z.number(), z.string(), z.null()]),
    nextRun: z.string().nullable(),
  }).nullable(),
  incidents: z.array(z.object({
    name: z.string(),
    outcome: z.string(),
    summary: z.string(),
  }).strict()),
  logSummary: z.array(z.string()),
}).strict();
export type AutoTasksTask = z.infer<typeof AutoTasksTaskSchema>;

export const AutoTasksSnapshotSchema = z.object({
  schemaVersion: z.literal(1),
  generatedAt: z.string(),
  revision: z.string(),
  host: z.object({
    id: z.string(),
    displayName: z.string(),
    capabilities: z.array(z.string()),
  }).strict(),
  health: z.object({
    tasks: AutoTasksHealthSchema,
    presentation: AutoTasksHealthSchema,
    push: AutoTasksHealthSchema,
    watchdog: AutoTasksHealthSchema,
    overall: AutoTasksHealthSchema,
  }).strict(),
  needsActionCount: z.number().int().nonnegative(),
  attentionItems: z.array(AutoTasksAttentionItemSchema),
  tasks: z.array(AutoTasksTaskSchema),
  system: z.object({
    watchdog: z.object({
      health: AutoTasksHealthSchema,
      lastRun: z.string().nullable(),
      nextRun: z.string().nullable(),
    }).strict(),
    push: z.object({
      health: AutoTasksHealthSchema,
      pending: z.number().int().nonnegative(),
      lastDelivery: z.string().nullable(),
    }).strict(),
  }).strict(),
}).strict();
export type AutoTasksSnapshot = z.infer<typeof AutoTasksSnapshotSchema>;

export const AutoTasksSnapshotResultSchema = z.object({
  snapshot: AutoTasksSnapshotSchema.nullable(),
  sourceState: z.enum(["fresh", "stale", "unavailable"]),
  lastGoodAt: z.string().nullable(),
  errorCode: z.string().nullable(),
  errorMessage: z.string().nullable(),
}).strict();
export type AutoTasksSnapshotResult = z.infer<typeof AutoTasksSnapshotResultSchema>;

export const AutoTasksActionPayloadSchema = z.object({
  kind: z.literal("host-action"),
  actionId: AutoTasksActionIdSchema,
  target: z.object({
    key: z.string(),
    url: z.string().url(),
  }).strict(),
  body: z.string().nullable(),
  draftBefore: z.string().nullable(),
  note: z.string().nullable(),
  mergeMethod: z.enum(["squash"]).nullable(),
  deleteBranch: z.boolean().nullable(),
  resultingState: z.string().nullable(),
  draftSha256: z.string().nullable(),
}).strict();
export type AutoTasksActionPayload = z.infer<typeof AutoTasksActionPayloadSchema>;

export const AutoTasksActionPreviewSchema = z.object({
  requestId: z.string(),
  hostId: z.string(),
  itemId: z.string(),
  itemRevision: z.string(),
  actionId: AutoTasksActionIdSchema,
  action: AutoTasksActionSchema,
  payload: AutoTasksActionPayloadSchema,
  payloadHash: z.string(),
  confirmationToken: z.string(),
  expiresAt: z.string(),
}).strict();
export type AutoTasksActionPreview = z.infer<typeof AutoTasksActionPreviewSchema>;

export const AutoTasksActionResultSchema = z.object({
  status: z.enum(["executed", "deduplicated", "precondition_blocked", "failed"]),
  requestId: z.string(),
  auditId: z.string().nullable(),
  message: z.string(),
  itemId: z.string(),
  actionId: AutoTasksActionIdSchema,
  postState: z.object({
    itemPresent: z.boolean(),
    itemRevision: z.string().nullable(),
    draftSha256: z.string().nullable(),
    postedAt: z.string().nullable(),
  }).strict(),
}).strict();
export type AutoTasksActionResult = z.infer<typeof AutoTasksActionResultSchema>;

export const autoTasksSnapshotRpc = defineRpc({
  name: "auto-tasks.snapshot.get",
  input: z.object({
    forceRefresh: z.boolean().optional(),
  }).strict(),
  output: AutoTasksSnapshotResultSchema,
});

export const autoTasksActionPreviewRpc = defineRpc({
  name: "auto-tasks.action.preview",
  input: z.object({
    requestId: z.string().regex(/^[A-Za-z0-9._-]{8,128}$/),
    itemId: z.string().min(1).max(320),
    actionId: AutoTasksActionIdSchema,
    expectedSnapshotRevision: z.string(),
    expectedItemRevision: z.string(),
    note: z.string().max(2000).optional(),
  }).strict(),
  output: AutoTasksActionPreviewSchema,
});

export const autoTasksActionExecuteRpc = defineRpc({
  name: "auto-tasks.action.execute",
  input: z.object({
    requestId: z.string().regex(/^[A-Za-z0-9._-]{8,128}$/),
    confirmationToken: z.string().min(16).max(256),
    payloadHash: z.string().regex(/^sha256:[a-f0-9]{64}$/),
  }).strict(),
  output: AutoTasksActionResultSchema,
});
