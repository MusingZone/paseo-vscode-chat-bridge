import type {
  ChatWatchEvent,
  SessionDetail,
  ToolCall,
  Turn,
  TurnPatch,
} from "./contracts";

type Delta = Extract<ChatWatchEvent, { type: "delta" }>;

export function diffChatWindow(
  previous: SessionDetail,
  next: SessionDetail,
): Pick<Delta, "meta" | "upsert" | "turnOrder"> | null {
  if (previous.resource !== next.resource || previous.chatUri !== next.chatUri) return null;
  const old = new Map(previous.turns.map((turn) => [turn.id, turn]));
  const { turns, ...meta } = next;
  const turnOrder = turns.map((turn) => turn.id);
  if (old.size !== previous.turns.length || new Set(turnOrder).size !== turns.length) return null;
  const upsert = turns.filter((turn) => old.get(turn.id) !== turn);
  // When all content changed (e.g. a host resync), prefer a fresh baseline.
  if (upsert.length > 0 && upsert.length === turns.length) return null;
  return { meta, turnOrder, upsert };
}

function equalJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  return JSON.stringify(a) === JSON.stringify(b);
}

function equalToolCall(a: ToolCall, b: ToolCall): boolean {
  return (
    a.id === b.id &&
    a.name === b.name &&
    a.displayName === b.displayName &&
    a.arg === b.arg &&
    a.status === b.status &&
    (a.contributorKind ?? null) === (b.contributorKind ?? null) &&
    (a.contributorClientId ?? null) === (b.contributorClientId ?? null) &&
    (a.errorMessage ?? null) === (b.errorMessage ?? null) &&
    (a.filePath ?? null) === (b.filePath ?? null) &&
    equalJson(a.filePaths, b.filePaths) &&
    (a.lineStart ?? null) === (b.lineStart ?? null) &&
    (a.lineEnd ?? null) === (b.lineEnd ?? null) &&
    (a.detail ?? null) === (b.detail ?? null) &&
    (a.detailsOmitted ?? false) === (b.detailsOmitted ?? false)
  );
}

function equalStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true;
  if ((a?.length ?? 0) !== (b?.length ?? 0)) return false;
  const left = a ?? [];
  const right = b ?? [];
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

type StringAppendPatch = {
  baseLength: number;
  lastAppend?: string;
  append?: string[];
};

function diffStringArray(
  previous: readonly string[] | undefined,
  next: readonly string[] | undefined,
): StringAppendPatch | "fallback" | null {
  if (equalStringArray(previous, next)) return null;
  if (next === undefined) return "fallback";
  const before = previous ?? [];
  if (next.length === before.length) {
    if (before.length === 0) return "fallback";
    for (let index = 0; index < before.length - 1; index += 1) {
      if (before[index] !== next[index]) return "fallback";
    }
    const last = before.at(-1) ?? "";
    const nextLast = next.at(-1) ?? "";
    if (!nextLast.startsWith(last)) return "fallback";
    return {
      baseLength: before.length,
      lastAppend: nextLast.slice(last.length),
    };
  }
  if (next.length < before.length) return "fallback";
  for (let index = 0; index < before.length; index += 1) {
    if (before[index] !== next[index]) {
      if (index !== before.length - 1) return "fallback";
      const nextLast = next[index] ?? "";
      if (!nextLast.startsWith(before[index])) return "fallback";
      return {
        baseLength: before.length,
        lastAppend: nextLast.slice(before[index].length),
        append: next.slice(before.length),
      };
    }
  }
  return {
    baseLength: before.length,
    append: next.slice(before.length),
  };
}

const TURN_REPLACE_KEYS = [
  "turnNumber",
  "startedAt",
  "completedAt",
  "userText",
  "model",
  "requestedModel",
  "requestedThinking",
  "requestedThinkingSource",
  "thinking",
  "thinkingSource",
  "usage",
  "agyRunIds",
  "finalAssistantText",
  "inputRequests",
  "errors",
  "state",
] as const;

function diffTurnPatch(previous: Turn, next: Turn): TurnPatch | null | "fallback" {
  if (previous.id !== next.id) return "fallback";
  const replace: NonNullable<TurnPatch["replace"]> = {};
  for (const key of TURN_REPLACE_KEYS) {
    if (!equalJson(previous[key], next[key])) {
      if (next[key] === undefined) return "fallback";
      (replace as Record<string, unknown>)[key] = next[key];
    }
  }
  const assistantParts = diffStringArray(previous.assistantParts, next.assistantParts);
  if (assistantParts === "fallback") return "fallback";
  const reasoningParts = diffStringArray(previous.reasoningParts, next.reasoningParts);
  if (reasoningParts === "fallback") return "fallback";

  const previousTools = previous.toolCalls;
  const nextTools = next.toolCalls;
  if (nextTools.length < previousTools.length) return "fallback";
  const toolCallPatches: NonNullable<TurnPatch["toolCallPatches"]> = [];
  for (let index = 0; index < nextTools.length; index += 1) {
    const before = previousTools[index];
    const after = nextTools[index];
    if (!before || !equalToolCall(before, after)) {
      toolCallPatches.push({ index, toolCall: after });
    }
  }
  if (toolCallPatches.length > 48) return "fallback";
  const hasReplace = Object.keys(replace).length > 0;
  if (
    !hasReplace &&
    !assistantParts &&
    !reasoningParts &&
    toolCallPatches.length === 0 &&
    previousTools.length === nextTools.length
  ) {
    return null;
  }
  return {
    id: next.id,
    ...(hasReplace ? { replace } : {}),
    ...(assistantParts ? { assistantParts } : {}),
    ...(reasoningParts ? { reasoningParts } : {}),
    ...(previousTools.length !== nextTools.length ? { toolCallCount: nextTools.length } : {}),
    ...(toolCallPatches.length > 0 ? { toolCallPatches } : {}),
  };
}

export function diffChatWindowPatched(
  previous: SessionDetail,
  next: SessionDetail,
): Pick<Delta, "meta" | "upsert" | "turnOrder" | "turnPatches"> | null {
  if (previous.resource !== next.resource || previous.chatUri !== next.chatUri) return null;
  const old = new Map(previous.turns.map((turn) => [turn.id, turn]));
  const { turns, ...meta } = next;
  const turnOrder = turns.map((turn) => turn.id);
  if (old.size !== previous.turns.length || new Set(turnOrder).size !== turns.length) return null;
  const upsert: Turn[] = [];
  const turnPatches: TurnPatch[] = [];
  for (const turn of turns) {
    const previousTurn = old.get(turn.id);
    if (!previousTurn) {
      upsert.push(turn);
      continue;
    }
    if (previousTurn === turn) continue;
    const patch = diffTurnPatch(previousTurn, turn);
    if (patch === "fallback") {
      upsert.push(turn);
    } else if (patch) {
      turnPatches.push(patch);
    }
  }
  if (
    upsert.length > 0 &&
    upsert.length === turns.length &&
    turnPatches.length === 0
  ) {
    return null;
  }
  return { meta, turnOrder, upsert, turnPatches };
}

function applyStringArrayPatch(
  previous: readonly string[] | undefined,
  patch: StringAppendPatch,
): string[] | null {
  const base = previous ?? [];
  if (base.length !== patch.baseLength) return null;
  const next = [...base];
  if (patch.lastAppend !== undefined) {
    if (next.length === 0) return null;
    next[next.length - 1] += patch.lastAppend;
  }
  if (patch.append) next.push(...patch.append);
  return next;
}

function applyTurnPatch(previous: Turn, patch: TurnPatch): Turn | null {
  if (previous.id !== patch.id) return null;
  let assistantParts = previous.assistantParts;
  if (patch.assistantParts) {
    const next = applyStringArrayPatch(assistantParts, patch.assistantParts);
    if (!next) return null;
    assistantParts = next;
  }
  let reasoningParts = previous.reasoningParts;
  if (patch.reasoningParts) {
    const next = applyStringArrayPatch(reasoningParts, patch.reasoningParts);
    if (!next) return null;
    reasoningParts = next;
  }
  const nextToolCount = patch.toolCallCount ?? previous.toolCalls.length;
  let toolCalls = previous.toolCalls;
  if (patch.toolCallPatches || patch.toolCallCount !== undefined) {
    toolCalls = previous.toolCalls.slice(0, nextToolCount);
    while (toolCalls.length < nextToolCount) {
      toolCalls.push(undefined as unknown as ToolCall);
    }
    for (const change of patch.toolCallPatches ?? []) {
      if (change.index < 0 || change.index >= nextToolCount) return null;
      toolCalls[change.index] = change.toolCall;
    }
    if (toolCalls.some((tool) => !tool)) return null;
  }
  return {
    ...previous,
    ...(patch.replace ?? {}),
    assistantParts,
    ...(reasoningParts === undefined ? {} : { reasoningParts }),
    toolCalls,
  };
}

export function applyChatWindowDelta(previous: SessionDetail, delta: Delta): SessionDetail | null {
  if (previous.resource !== delta.meta.resource || previous.chatUri !== delta.meta.chatUri) return null;
  const available = new Map(previous.turns.map((turn) => [turn.id, turn]));
  const ordered = new Set(delta.turnOrder);
  const upserted = new Set<string>();
  if (ordered.size !== delta.turnOrder.length) return null;
  for (const turn of delta.upsert) {
    if (!ordered.has(turn.id) || upserted.has(turn.id)) return null;
    upserted.add(turn.id);
    available.set(turn.id, turn);
  }
  for (const patch of delta.turnPatches ?? []) {
    if (!ordered.has(patch.id) || upserted.has(patch.id)) return null;
    const current = available.get(patch.id);
    if (!current) return null;
    const next = applyTurnPatch(current, patch);
    if (!next) return null;
    available.set(patch.id, next);
    upserted.add(patch.id);
  }
  const turns = [];
  for (const id of delta.turnOrder) {
    const turn = available.get(id);
    if (!turn) return null;
    turns.push(turn);
  }
  return { ...delta.meta, turns };
}
