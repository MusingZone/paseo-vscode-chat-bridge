import { createHash, randomBytes, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { execCommand } from "@getpaseo/plugin/server";
import type {
  AutoTasksAction,
  AutoTasksActionPreview,
  AutoTasksActionResult,
  AutoTasksAttentionItem,
  AutoTasksSnapshot,
  AutoTasksSnapshotResult,
} from "../shared/auto-tasks";
import {
  AutoTasksActionSchema,
  AutoTasksSnapshotSchema,
} from "../shared/auto-tasks";

const SNAPSHOT_TTL_MS = 20_000;
const HOST_TIMEOUT_MS = 20_000;
const TOKEN_TTL_MS = 5 * 60_000;
const MAX_NOTE_LENGTH = 2_000;
const MAX_TEXT_LENGTH = 12_000;

type JsonRecord = Record<string, unknown>;

export type AutoTasksProblemCode =
  | "HOST_FILES_UNAVAILABLE"
  | "HOST_CONTRACT_INVALID"
  | "ACTION_DISABLED"
  | "STALE_ITEM"
  | "CONFIRMATION_EXPIRED"
  | "CONFIRMATION_REUSED"
  | "CONFIRMATION_MISMATCH"
  | "HOST_ACTION_FAILED"
  | "POST_STATE_UNVERIFIED";

export class AutoTasksProblem extends Error {
  constructor(
    readonly code: AutoTasksProblemCode,
    message: string,
  ) {
    super(message);
    this.name = "AutoTasksProblem";
  }
}

function record(value: unknown): JsonRecord {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as JsonRecord)
    : {};
}

function text(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nullableText(value: unknown): string | null {
  return typeof value === "string" && value ? value : null;
}

function number(value: unknown, fallback = 0): number {
  return typeof value === "number" && Number.isFinite(value) ? value : fallback;
}

function bool(value: unknown): boolean {
  return value === true;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function bound(value: unknown, max = 12_000): string {
  const normalized = text(value);
  return normalized.length > max ? normalized.slice(0, max - 1) + "…" : normalized;
}

function redactLocalPaths(value: unknown, max = 1_000): string {
  return bound(value, max * 2)
    .replace(/[A-Za-z]:\\(?:[^\s"'<>|]+\\)+[^\s"'<>|]*/g, "[local path]")
    .replace(/\\\\[^\s"'<>|]+\\[^\s"'<>|]+/g, "[local path]")
    .slice(0, max);
}

function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize);
  if (value && typeof value === "object") {
    const out: JsonRecord = {};
    for (const key of Object.keys(value as JsonRecord).sort()) {
      out[key] = canonicalize((value as JsonRecord)[key]);
    }
    return out;
  }
  return value;
}

function payloadHash(value: unknown): string {
  const raw = JSON.stringify(canonicalize(value));
  return `sha256:${createHash("sha256").update(raw).digest("hex")}`;
}

function actionProblem(code: AutoTasksProblemCode, message: string): never {
  throw new AutoTasksProblem(code, message);
}

export function projectAutoTasksSnapshot(raw: unknown): AutoTasksSnapshot {
  const source = record(raw);
  if (source.schemaVersion !== 1) {
    actionProblem("HOST_CONTRACT_INVALID", "Auto Tasks host returned an unsupported schema version.");
  }
  const host = record(source.host);
  const health = record(source.health);
  const system = record(source.system);
  const attentionItems = list(source.attentionItems).map((rawItem) => {
    const item = record(rawItem);
    const target = record(item.target);
    const review = record(item.review);
    const report = record(item.report);
    const reply = record(item.reply);
    const actions = list(item.actions).map((rawAction) => {
      const action = record(rawAction);
      const confirmation = record(action.confirmation);
      const actionInput = action.input == null ? null : record(action.input);
      return AutoTasksActionSchema.parse({
        id: action.id,
        label: text(action.label),
        enabled: bool(action.enabled),
        disabledReason: nullableText(action.disabledReason),
        risk: action.risk,
        public: bool(action.public),
        irreversible: bool(action.irreversible),
        confirmation: {
          kind: confirmation.kind,
          title: text(confirmation.title),
          impact: text(confirmation.impact),
        },
        input: actionInput
          ? {
              field: actionInput.field,
              label: text(actionInput.label),
              required: bool(actionInput.required),
              maxLength: number(actionInput.maxLength, 2_000),
            }
          : null,
      });
    });
    return {
      id: text(item.id),
      taskId: text(item.taskId),
      kind: item.kind,
      state: item.state,
      title: bound(item.title),
      subtitle: bound(item.subtitle),
      updatedAt: text(item.updatedAt),
      revision: text(item.revision),
      target: {
        key: text(target.key),
        url: text(target.url),
      },
      review: {
        verdict: text(review.verdict),
        security: text(review.security),
        ci: text(review.ci),
        majorFindings: number(review.majorFindings),
        testsPassed: typeof review.testsPassed === "number" ? review.testsPassed : null,
        testsTotal: typeof review.testsTotal === "number" ? review.testsTotal : null,
      },
      report: {
        id: text(report.id),
        summary: bound(report.summary, MAX_TEXT_LENGTH),
        findings: list(report.findings).map((rawFinding) => {
          const finding = record(rawFinding);
          return {
            severity: text(finding.severity, "info"),
            file: bound(finding.file, 500),
            line: typeof finding.line === "number" ? finding.line : null,
            detail: bound(finding.detail, 4_000),
            summary: bound(finding.summary, 500),
          };
        }),
        checks: list(report.checks).map((rawCheck) => {
          const check = record(rawCheck);
          return {
            command: bound(check.command, 500),
            where: bound(check.where, 64),
            result: text(check.result, "unknown"),
            note: bound(check.note, 1_000),
          };
        }),
        failToPass: record(report.failToPass),
      },
      reply: {
        id: text(reply.id),
        sha256: text(reply.sha256),
        text: bound(reply.text, MAX_TEXT_LENGTH),
        finalText: bound(reply.finalText, MAX_TEXT_LENGTH),
        postedAt: nullableText(reply.postedAt),
        postedSha256: nullableText(reply.postedSha256),
      },
      actions,
    };
  });
  const projectedTasks = list(source.tasks).map((rawTask) => {
    const task = record(rawTask);
    const schedule = task.sched == null ? null : record(task.sched);
    return {
      id: text(task.id),
      name: text(task.name),
      placement: task.place,
      health: task.level === "warn"
        ? "error"
        : task.level === "pending"
          ? "degraded"
          : task.level === "off"
            ? "disabled"
            : "ok",
      state: text(task.verdict || task.level, "unknown"),
      enabled: task.enabled !== false,
      busy: bool(task.busy),
      lastRun: nullableText(task.lastRun),
      lastRunShort: text(task.lastRunShort),
      nextRun: nullableText(task.nextRun),
      nextRunShort: text(task.nextRunShort),
      result: nullableText(task.result),
      digest: list(task.digest).map((entry) => bound(entry, 1_000)),
      brief: bound(task.brief, 500),
      warningSummary: redactLocalPaths(list(task.errors)[0] ?? task.text, 500),
      errorCount: list(task.errors).length,
      schedule: schedule
        ? {
            name: text(schedule.name),
            state: text(schedule.state),
            lastRun: nullableText(schedule.lastRun),
            lastResult: typeof schedule.lastResult === "number" || typeof schedule.lastResult === "string"
              ? schedule.lastResult
              : null,
            nextRun: nullableText(schedule.nextRun),
          }
        : null,
      incidents: list(task.incidents).map((rawIncident) => {
        const incident = record(rawIncident);
        return {
          name: text(incident.name),
          outcome: text(incident.outcome),
          summary: bound(incident.summary, 1_000),
        };
      }),
      logSummary: list(task.logTail).slice(-6).map((line) => redactLocalPaths(line, 500)),
    };
  });

  const watchdog = record(system.watchdog);
  const push = record(system.push);
  const needsActionCount = attentionItems.filter(
    (item) => item.state === "awaiting_user" && item.actions.some((action) => action.enabled),
  ).length;

  return AutoTasksSnapshotSchema.parse({
    schemaVersion: 1,
    generatedAt: text(source.generatedAt),
    revision: text(source.revision),
    host: {
      id: text(host.id),
      displayName: text(host.displayName),
      capabilities: list(host.capabilities).map((entry) => text(entry)),
    },
    health: {
      tasks: health.tasks,
      presentation: health.presentation,
      push: health.push,
      watchdog: health.watchdog,
      overall: health.overall,
    },
    needsActionCount,
    attentionItems,
    tasks: projectedTasks,
    system: {
      watchdog: {
        health: watchdog.health,
        lastRun: nullableText(watchdog.lastRun),
        nextRun: nullableText(watchdog.nextRun),
      },
      push: {
        health: push.health,
        pending: number(push.pending),
        lastDelivery: nullableText(push.lastDelivery),
      },
    },
  });
}

interface AutoTasksHostPaths {
  root: string;
  dashboardScript: string;
  python: string;
  maintainerScript: string;
}

function fileExists(candidate: string): Promise<boolean> {
  return fs.stat(candidate).then((value) => value.isFile(), () => false);
}

async function firstExisting(candidates: Array<string | null | undefined>): Promise<string | null> {
  for (const candidate of candidates) {
    if (candidate && await fileExists(candidate)) return candidate;
  }
  return null;
}

async function discoverOneDriveHomes(homeDir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(homeDir, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isDirectory() && /^OneDrive(?:\s|$)/.test(entry.name))
      .map((entry) => path.join(homeDir, entry.name));
  } catch {
    return [];
  }
}

export async function resolveAutoTasksHostPaths(
  env: NodeJS.ProcessEnv = process.env,
  homeDir = os.homedir(),
): Promise<AutoTasksHostPaths> {
  const explicitRoot = env.AUTO_TASKS_ROOT?.trim();
  const oneDriveRoots = [env.OneDriveCommercial, env.ONEDRIVECOMMERCIAL, env.OneDrive]
    .filter((value, index, all): value is string => Boolean(value) && all.indexOf(value) === index);
  const discoveredOneDriveRoots = await discoverOneDriveHomes(homeDir);
  const roots = [
    explicitRoot,
    ...[...oneDriveRoots, ...discoveredOneDriveRoots].map(
      (base) => path.join(base, "Documents", "Codes", "auto-tasks"),
    ),
  ];
  const root = await firstExisting(roots.map((candidate) =>
    candidate ? path.join(candidate, "dashboard", "dashboard.py") : null,
  )).then((script) => script ? path.dirname(path.dirname(script)) : null);
  if (!root) {
    actionProblem("HOST_FILES_UNAVAILABLE", "Auto Tasks host files are not available to the Paseo daemon.");
  }
  const python = env.AUTO_TASKS_PYTHON?.trim()
    || env.AUTOTASKS_PY?.trim()
    || path.join(homeDir, "AppData", "Local", "Programs", "Python", "Python313", "python.exe");
  const resolvedPython = await fileExists(python) ? python : "python.exe";
  return {
    root,
    dashboardScript: path.join(root, "dashboard", "dashboard.py"),
    python: resolvedPython,
    maintainerScript: path.join(root, "repo-maintainer", "maintainer.py"),
  };
}

export function maintainerActionArgs(
  script: string,
  actionId: AutoTasksAction["id"],
  targetKey: string,
  note: string | null,
): string[] {
  const args = [script, `--${actionId}`, targetKey];
  if (actionId === "redraft" && note) args.push(`--note=${note}`);
  return args;
}

async function loadHostSnapshotFromCommand(): Promise<AutoTasksSnapshot> {
  const paths = await resolveAutoTasksHostPaths();
  let stdout = "";
  try {
    const result = await execCommand(
      paths.python,
      [paths.dashboardScript, "auto-tasks-v1-json"],
      {
        cwd: paths.root,
        env: process.env,
        timeout: HOST_TIMEOUT_MS,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
      } as never,
    );
    stdout = result.stdout;
  } catch (error) {
    throw new AutoTasksProblem(
      "HOST_FILES_UNAVAILABLE",
      `Auto Tasks snapshot command failed: ${redactLocalPaths(error instanceof Error ? error.message : String(error), 300)}`,
    );
  }
  try {
    return projectAutoTasksSnapshot(JSON.parse(stdout));
  } catch (error) {
    if (error instanceof AutoTasksProblem) throw error;
    throw new AutoTasksProblem(
      "HOST_CONTRACT_INVALID",
      `Auto Tasks snapshot did not satisfy the phone contract: ${redactLocalPaths(
        error instanceof Error ? error.message : String(error),
        300,
      )}`,
    );
  }
}

async function runMaintainerAction(
  actionId: AutoTasksAction["id"],
  targetKey: string,
  note: string | null,
): Promise<void> {
  const paths = await resolveAutoTasksHostPaths();
  // Call maintainer.py directly: a .cmd wrapper would force cmd.exe parsing of the owner's note.
  const args = maintainerActionArgs(paths.maintainerScript, actionId, targetKey, note);
  try {
    await execCommand(paths.python, args, {
      cwd: path.dirname(paths.maintainerScript),
      env: { ...process.env, PYTHONIOENCODING: "utf-8" },
      timeout: 60 * 60_000,
      maxBuffer: 1024 * 1024,
      shell: false,
      windowsHide: true,
    } as never);
  } catch (error) {
    throw new AutoTasksProblem(
      "HOST_ACTION_FAILED",
      `Host action ${actionId} failed: ${redactLocalPaths(error instanceof Error ? error.message : String(error), 300)}`,
    );
  }
}

interface ConfirmationRecord {
  requestId: string;
  token: string;
  hostId: string;
  itemId: string;
  itemRevision: string;
  action: AutoTasksAction;
  payload: AutoTasksActionPreview["payload"];
  payloadHash: string;
  targetKey: string;
  note: string | null;
  expiresAtMs: number;
  used: boolean;
}

interface RequestLedger {
  requestId: string;
  status: "running" | "executed" | "deduplicated" | "precondition_blocked" | "failed";
  auditId: string;
  startedAt: string;
  finishedAt?: string;
  result?: AutoTasksActionResult;
}

export interface AutoTasksServerOptions {
  snapshotLoader?: () => Promise<AutoTasksSnapshot>;
  actionRunner?: (
    actionId: AutoTasksAction["id"],
    targetKey: string,
    note: string | null,
  ) => Promise<void>;
  runtimeRoot?: string;
  now?: () => Date;
  tokenFactory?: () => string;
  auditIdFactory?: () => string;
  snapshotTtlMs?: number;
  tokenTtlMs?: number;
}

export interface AutoTasksPreviewInput {
  requestId: string;
  itemId: string;
  actionId: AutoTasksAction["id"];
  expectedSnapshotRevision: string;
  expectedItemRevision: string;
  note?: string;
}

export interface AutoTasksExecuteInput {
  requestId: string;
  confirmationToken: string;
  payloadHash: string;
}

function actionPayload(
  item: AutoTasksAttentionItem,
  action: AutoTasksAction,
  note: string | null,
): AutoTasksActionPreview["payload"] {
  const isPr = item.kind === "pull-request-review";
  return {
    kind: "host-action",
    actionId: action.id,
    target: item.target,
    body: action.id === "post-reply" || action.id === "resolve"
      ? item.reply.finalText
      : null,
    draftBefore: action.id === "redraft" ? item.reply.text : null,
    note: action.id === "redraft" ? note : null,
    mergeMethod: action.id === "merge" ? "squash" : null,
    deleteBranch: action.id === "merge" ? false : null,
    resultingState: action.id === "merge"
      ? "merged"
      : action.id === "close" || action.id === "resolve"
        ? "closed"
        : action.id === "ignore"
          ? "ignored"
          : action.id === "retry"
            ? "retry"
            : action.id === "redraft"
              ? "draft-replaced"
              : "reply-posted",
    draftSha256: item.reply.sha256 || null,
  };
}

export class AutoTasksServer {
  private cached:
    | { snapshot: AutoTasksSnapshot; loadedAtMs: number; lastGoodAt: string }
    | null = null;
  private confirmations = new Map<string, ConfirmationRecord>();
  private requestById = new Map<string, string>();
  private readonly snapshotLoader: NonNullable<AutoTasksServerOptions["snapshotLoader"]>;
  private readonly actionRunner: NonNullable<AutoTasksServerOptions["actionRunner"]>;
  private readonly runtimeRoot: string;
  private readonly now: () => Date;
  private readonly tokenFactory: () => string;
  private readonly auditIdFactory: () => string;
  private readonly snapshotTtlMs: number;
  private readonly tokenTtlMs: number;

  constructor(options: AutoTasksServerOptions = {}) {
    this.snapshotLoader = options.snapshotLoader ?? loadHostSnapshotFromCommand;
    this.actionRunner = options.actionRunner ?? runMaintainerAction;
    this.runtimeRoot = options.runtimeRoot ?? path.join(
      process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"),
      "auto-tasks",
      "common",
      "runtime",
    );
    this.now = options.now ?? (() => new Date());
    this.tokenFactory = options.tokenFactory ?? (() => randomBytes(32).toString("hex"));
    this.auditIdFactory = options.auditIdFactory ?? (() => `audit-${randomUUID()}`);
    this.snapshotTtlMs = options.snapshotTtlMs ?? SNAPSHOT_TTL_MS;
    this.tokenTtlMs = options.tokenTtlMs ?? TOKEN_TTL_MS;
  }

  private get clockMs(): number {
    return this.now().getTime();
  }

  private async readFreshSnapshot(): Promise<AutoTasksSnapshot> {
    const snapshot = AutoTasksSnapshotSchema.parse(await this.snapshotLoader());
    this.cached = {
      snapshot,
      loadedAtMs: this.clockMs,
      lastGoodAt: this.now().toISOString(),
    };
    return snapshot;
  }

  async snapshot(forceRefresh = false): Promise<AutoTasksSnapshotResult> {
    if (
      this.cached
      && !forceRefresh
      && this.clockMs - this.cached.loadedAtMs < this.snapshotTtlMs
    ) {
      return {
        snapshot: this.cached.snapshot,
        sourceState: "fresh",
        lastGoodAt: this.cached.lastGoodAt,
        errorCode: null,
        errorMessage: null,
      };
    }
    try {
      const snapshot = await this.readFreshSnapshot();
      return {
        snapshot,
        sourceState: "fresh",
        lastGoodAt: this.cached?.lastGoodAt ?? this.now().toISOString(),
        errorCode: null,
        errorMessage: null,
      };
    } catch (error) {
      const problem = error instanceof AutoTasksProblem
        ? error
        : new AutoTasksProblem("HOST_FILES_UNAVAILABLE", redactLocalPaths(
          error instanceof Error ? error.message : String(error),
          300,
        ));
      return {
        snapshot: this.cached?.snapshot ?? null,
        sourceState: this.cached ? "stale" : "unavailable",
        lastGoodAt: this.cached?.lastGoodAt ?? null,
        errorCode: problem.code,
        errorMessage: problem.message,
      };
    }
  }

  private purgeExpiredConfirmations(): void {
    for (const [token, entry] of this.confirmations) {
      if (entry.expiresAtMs <= this.clockMs) this.confirmations.delete(token);
    }
  }

  async preview(input: AutoTasksPreviewInput): Promise<AutoTasksActionPreview> {
    const existingToken = this.requestById.get(input.requestId);
    if (existingToken) {
      const existing = this.confirmations.get(existingToken);
      if (existing && !existing.used && existing.expiresAtMs > this.clockMs) {
        return {
          requestId: existing.requestId,
          hostId: existing.hostId,
          itemId: existing.itemId,
          itemRevision: existing.itemRevision,
          actionId: existing.action.id,
          action: existing.action,
          payload: existing.payload,
          payloadHash: existing.payloadHash,
          confirmationToken: existing.token,
          expiresAt: new Date(existing.expiresAtMs).toISOString(),
        };
      }
    }
    this.purgeExpiredConfirmations();
    const snapshot = await this.readFreshSnapshot();
    const item = snapshot.attentionItems.find((candidate) => candidate.id === input.itemId);
    if (!item) {
      actionProblem("STALE_ITEM", "The owner item is no longer available for action.");
    }
    if (item.revision !== input.expectedItemRevision) {
      actionProblem("STALE_ITEM", "The owner item changed. Refresh its details before continuing.");
    }
    const action = item.actions.find((candidate) => candidate.id === input.actionId);
    if (!action || !action.enabled) {
      actionProblem(
        "ACTION_DISABLED",
        action?.disabledReason || "This action is not enabled for the current item state.",
      );
    }
    const note = typeof input.note === "string" ? input.note : null;
    if (action.input?.required && !note?.trim()) {
      actionProblem("ACTION_DISABLED", `${action.input.label} is required.`);
    }
    if (note && note.length > MAX_NOTE_LENGTH) {
      actionProblem("ACTION_DISABLED", `The action note exceeds ${MAX_NOTE_LENGTH} characters.`);
    }
    const payload = actionPayload(item, action, note);
    const hash = payloadHash(payload);
    const token = this.tokenFactory();
    const expiresAtMs = this.clockMs + this.tokenTtlMs;
    const confirmation: ConfirmationRecord = {
      requestId: input.requestId,
      token,
      hostId: snapshot.host.id,
      itemId: item.id,
      itemRevision: item.revision,
      action,
      payload,
      payloadHash: hash,
      targetKey: item.target.key,
      note,
      expiresAtMs,
      used: false,
    };
    this.confirmations.set(token, confirmation);
    this.requestById.set(input.requestId, token);
    return {
      requestId: input.requestId,
      hostId: snapshot.host.id,
      itemId: item.id,
      itemRevision: item.revision,
      actionId: action.id,
      action,
      payload,
      payloadHash: hash,
      confirmationToken: token,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  private resultFor(
    status: AutoTasksActionResult["status"],
    entry: ConfirmationRecord,
    auditId: string | null,
    message: string,
    postSnapshot: AutoTasksSnapshot | null,
  ): AutoTasksActionResult {
    const item = postSnapshot?.attentionItems.find((candidate) => candidate.id === entry.itemId);
    return {
      status,
      requestId: entry.requestId,
      auditId,
      message,
      itemId: entry.itemId,
      actionId: entry.action.id,
      postState: {
        itemPresent: Boolean(item),
        itemRevision: item?.revision ?? null,
        draftSha256: item?.reply.sha256 ?? null,
        postedAt: item?.reply.postedAt ?? null,
      },
    };
  }

  private blocked(
    entry: ConfirmationRecord,
    auditId: string | null,
    message: string,
    snapshot: AutoTasksSnapshot | null = this.cached?.snapshot ?? null,
  ): AutoTasksActionResult {
    return this.resultFor("precondition_blocked", entry, auditId, message, snapshot);
  }

  private async auditBlocked(
    entry: ConfirmationRecord,
    auditId: string,
    code: string,
    message: string,
  ): Promise<void> {
    await this.appendAudit({
      id: auditId,
      requestId: entry.requestId,
      at: this.now().toISOString(),
      hostId: entry.hostId,
      itemId: entry.itemId,
      actionId: entry.action.id,
      result: "precondition_blocked",
      errorCategory: code,
      message,
    });
  }

  private async appendAudit(recordValue: JsonRecord): Promise<void> {
    await fs.mkdir(this.runtimeRoot, { recursive: true });
    await fs.appendFile(
      path.join(this.runtimeRoot, "action-audit.jsonl"),
      `${JSON.stringify(recordValue)}\n`,
      "utf8",
    );
  }

  private async reserveRequest(entry: ConfirmationRecord, auditId: string): Promise<AutoTasksActionResult | null> {
    const requestsDir = path.join(this.runtimeRoot, "action-requests");
    await fs.mkdir(requestsDir, { recursive: true });
    const requestPath = path.join(requestsDir, `${entry.requestId}.json`);
    let handle;
    try {
      handle = await fs.open(requestPath, "wx");
      await handle.writeFile(JSON.stringify({
        requestId: entry.requestId,
        status: "running",
        auditId,
        startedAt: this.now().toISOString(),
      } satisfies RequestLedger), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      try {
        const existing = JSON.parse(await fs.readFile(requestPath, "utf8")) as RequestLedger;
        if (existing.result) {
          return existing.status === "executed"
            ? { ...existing.result, status: "deduplicated" }
            : existing.result;
        }
      } catch {
        return this.blocked(entry, auditId, "A prior action request exists but its result cannot be read.");
      }
      return this.blocked(entry, auditId, "The same action request is already in progress.");
    } finally {
      await handle?.close();
    }
    return null;
  }

  private async finishRequest(entry: ConfirmationRecord, result: AutoTasksActionResult, auditId: string): Promise<void> {
    const requestPath = path.join(this.runtimeRoot, "action-requests", `${entry.requestId}.json`);
    await fs.writeFile(requestPath, JSON.stringify({
      requestId: entry.requestId,
      status: result.status,
      auditId,
      startedAt: this.now().toISOString(),
      finishedAt: this.now().toISOString(),
      result,
    } satisfies RequestLedger), "utf8");
  }

  private verifyPostState(
    entry: ConfirmationRecord,
    snapshot: AutoTasksSnapshot,
  ): { ok: boolean; message: string } {
    const item = snapshot.attentionItems.find((candidate) => candidate.id === entry.itemId);
    switch (entry.action.id) {
      case "post-reply":
        return item?.reply.postedSha256 === entry.payload.draftSha256
          && Boolean(item.reply.postedAt)
          ? { ok: true, message: "Reply posted and confirmed in host state." }
          : { ok: false, message: "The host did not confirm the reply post-state." };
      case "redraft":
        return item
          && item.revision !== entry.itemRevision
          && item.reply.sha256 !== entry.payload.draftSha256
          ? { ok: true, message: "Reply draft replacement was confirmed in host state." }
          : { ok: false, message: "The host did not confirm a replacement draft." };
      default:
        return !item
          ? { ok: true, message: "The tracked item no longer appears in the owner queue." }
          : { ok: false, message: "The tracked item did not reach the expected post-state." };
    }
  }

  async execute(input: AutoTasksExecuteInput): Promise<AutoTasksActionResult> {
    const entry = this.confirmations.get(input.confirmationToken);
    if (!entry) {
      actionProblem("CONFIRMATION_MISMATCH", "The confirmation token is invalid or no longer available.");
    }
    if (entry.requestId !== input.requestId) {
      actionProblem("CONFIRMATION_MISMATCH", "The confirmation token is bound to another request.");
    }
    const auditId = this.auditIdFactory();
    if (entry.payloadHash !== input.payloadHash) {
      await this.appendAudit({
        id: auditId,
        requestId: entry.requestId,
        at: this.now().toISOString(),
        itemId: entry.itemId,
        actionId: entry.action.id,
        result: "payload_hash_mismatch",
      });
      return this.blocked(entry, auditId, "The preview payload changed. Refresh and preview the action again.");
    }
    if (entry.expiresAtMs <= this.clockMs) {
      await this.appendAudit({
        id: auditId,
        requestId: entry.requestId,
        at: this.now().toISOString(),
        itemId: entry.itemId,
        actionId: entry.action.id,
        result: "confirmation_expired",
      });
      this.confirmations.delete(input.confirmationToken);
      return this.blocked(entry, auditId, "The one-time confirmation expired. Preview the action again.");
    }
    if (entry.used) {
      const deduplicated = await this.reserveRequest(entry, auditId);
      return deduplicated
        ?? this.blocked(entry, auditId, "This confirmation token was already used.");
    }

    let current: AutoTasksSnapshot;
    try {
      current = await this.readFreshSnapshot();
    } catch (error) {
      const message = `The host state could not be re-read before execution: ${error instanceof Error ? error.message : String(error)}`;
      await this.auditBlocked(entry, auditId, "HOST_REREAD_FAILED", message);
      return this.blocked(entry, auditId, message);
    }
    if (current.host.id !== entry.hostId) {
      const message = "The action is bound to a different host.";
      await this.auditBlocked(entry, auditId, "HOST_MISMATCH", message);
      return this.blocked(entry, auditId, message);
    }
    const currentItem = current.attentionItems.find((candidate) => candidate.id === entry.itemId);
    if (!currentItem || currentItem.revision !== entry.itemRevision) {
      const message = "The owner item changed after preview. Refresh and confirm again.";
      await this.auditBlocked(entry, auditId, "STALE_ITEM", message);
      return this.blocked(entry, auditId, message);
    }
    const currentAction = currentItem.actions.find((candidate) => candidate.id === entry.action.id);
    if (!currentAction?.enabled) {
      const message = currentAction?.disabledReason || "The action is no longer enabled.";
      await this.auditBlocked(entry, auditId, "ACTION_DISABLED", message);
      return this.blocked(entry, auditId, message);
    }

    const reserved = await this.reserveRequest(entry, auditId);
    if (reserved) return reserved;
    entry.used = true;
    const startedAt = this.now().toISOString();
    await this.appendAudit({
      id: auditId,
      requestId: entry.requestId,
      at: startedAt,
      hostId: entry.hostId,
      itemId: entry.itemId,
      actionId: entry.action.id,
      risk: entry.action.risk,
      expectedItemRevision: entry.itemRevision,
      payloadHash: entry.payloadHash,
      inputHash: entry.note ? payloadHash({ note: entry.note }) : null,
      commandReference: `repo-maintainer:${entry.action.id}`,
      result: "started",
    });
    let result: AutoTasksActionResult;
    try {
      await this.actionRunner(entry.action.id, entry.targetKey, entry.note);
      const post = await this.readFreshSnapshot();
      const verified = this.verifyPostState(entry, post);
      result = this.resultFor(
        verified.ok ? "executed" : "failed",
        entry,
        auditId,
        verified.message,
        post,
      );
    } catch (error) {
      result = this.resultFor(
        "failed",
        entry,
        auditId,
        redactLocalPaths(error instanceof Error ? error.message : String(error), 300),
        this.cached?.snapshot ?? null,
      );
    }
    const finishedAt = this.now().toISOString();
    await this.appendAudit({
      id: auditId,
      requestId: entry.requestId,
      at: finishedAt,
      hostId: entry.hostId,
      itemId: entry.itemId,
      actionId: entry.action.id,
      result: result.status,
      message: result.message,
      postItemPresent: result.postState.itemPresent,
      postItemRevision: result.postState.itemRevision,
    });
    await this.finishRequest(entry, result, auditId);
    return result;
  }
}

export const autoTasksServer = new AutoTasksServer();

export function handleGetAutoTasksSnapshot(
  input: { forceRefresh?: boolean },
): Promise<AutoTasksSnapshotResult> {
  return autoTasksServer.snapshot(input.forceRefresh === true);
}

export function handlePreviewAutoTasksAction(
  input: AutoTasksPreviewInput,
): Promise<AutoTasksActionPreview> {
  return autoTasksServer.preview(input);
}

export function handleExecuteAutoTasksAction(
  input: AutoTasksExecuteInput,
): Promise<AutoTasksActionResult> {
  return autoTasksServer.execute(input);
}
