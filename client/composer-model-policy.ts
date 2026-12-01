import type { ComposerSelectionPreference, ModelOption } from "../shared/contracts";
import { isPolicyBlockedModelId } from "../shared/formatters";

export interface ComposerPreferenceSnapshot {
  lastSelection: ComposerSelectionPreference | null;
  thinkingByModel: Record<string, string | null>;
}

const MAX_MEMORY_THINKING_MODELS = 32;

let memoryLastSelection: ComposerSelectionPreference | null = null;
const memoryThinkingByModel = new Map<string, string | null>();
let memoryHasExplicitLocalSelection = false;

function normalizeModelKey(modelId: string): string {
  return modelId.trim().toLowerCase();
}

function lookupThinkingForModel(
  thinkingByModel: Readonly<Record<string, string | null>> | null | undefined,
  modelId: string,
): { found: boolean; value: string | null } {
  if (!thinkingByModel) return { found: false, value: null };
  const target = normalizeModelKey(modelId);
  if (!target) return { found: false, value: null };
  for (const [k, v] of Object.entries(thinkingByModel)) {
    if (normalizeModelKey(k) === target) {
      return { found: true, value: typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null };
    }
  }
  return { found: false, value: null };
}

/** Pure read-only snapshot (safe to call in render/useState initializers without side effects). */
export function peekMemoryComposerPreference(): ComposerPreferenceSnapshot {
  const thinkingObj: Record<string, string | null> = {};
  for (const [k, v] of memoryThinkingByModel.entries()) {
    thinkingObj[k] = v;
  }
  return {
    lastSelection: memoryLastSelection ? { ...memoryLastSelection } : null,
    thinkingByModel: thinkingObj,
  };
}

/**
 * Merges server-persisted preferences into module memory without clobbering
 * fresher explicit selections already made in the current app session.
 */
export function hydrateComposerPreferenceFromServer(input: {
  lastSelection?: ComposerSelectionPreference | null;
  thinkingByModel?: Record<string, string | null> | null;
}): void {
  if (input.thinkingByModel && typeof input.thinkingByModel === "object") {
    for (const [k, v] of Object.entries(input.thinkingByModel)) {
      const trimmedKey = k.trim();
      if (!trimmedKey) continue;
      if (memoryThinkingByModel.has(trimmedKey)) continue;
      memoryThinkingByModel.set(
        trimmedKey,
        typeof v === "string" && v.trim() ? v.trim().toLowerCase() : null,
      );
    }
    while (memoryThinkingByModel.size > MAX_MEMORY_THINKING_MODELS) {
      const oldest = memoryThinkingByModel.keys().next().value;
      if (oldest === undefined) break;
      memoryThinkingByModel.delete(oldest);
    }
  }
  if (!memoryHasExplicitLocalSelection && input.lastSelection?.model?.trim()) {
    const serverTs = Date.parse(input.lastSelection.updatedAt || "") || 0;
    const memTs = memoryLastSelection ? Date.parse(memoryLastSelection.updatedAt || "") || 0 : -1;
    if (!memoryLastSelection || serverTs >= memTs) {
      memoryLastSelection = {
        model: input.lastSelection.model.trim(),
        thinking:
          typeof input.lastSelection.thinking === "string" && input.lastSelection.thinking.trim()
            ? input.lastSelection.thinking.trim().toLowerCase()
            : null,
        updatedAt: input.lastSelection.updatedAt || new Date().toISOString(),
      };
    }
  }
}

/** Records an explicit user model selection from either NewChatComposer or ChatDetail. */
export function recordExplicitComposerModelSelection(
  modelId: string,
  thinking: string | null,
): ComposerSelectionPreference | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const normalizedThinking =
    typeof thinking === "string" && thinking.trim() ? thinking.trim().toLowerCase() : null;
  const pref: ComposerSelectionPreference = {
    model: trimmed,
    thinking: normalizedThinking,
    updatedAt: new Date().toISOString(),
  };
  memoryLastSelection = pref;
  memoryHasExplicitLocalSelection = true;
  memoryThinkingByModel.delete(trimmed);
  memoryThinkingByModel.set(trimmed, normalizedThinking);
  while (memoryThinkingByModel.size > MAX_MEMORY_THINKING_MODELS) {
    const oldest = memoryThinkingByModel.keys().next().value;
    if (oldest === undefined) break;
    memoryThinkingByModel.delete(oldest);
  }
  return pref;
}

/**
 * Records an explicit user thinking-level choice for a specific model (including explicit
 * `null` for model default). Does NOT overwrite `lastSelection.model` when the user only
 * adjusted thinking on an inherited existing-chat model, unless `lastSelection` is unset or
 * already points at the same model.
 */
export function recordExplicitThinkingSelection(
  modelId: string,
  thinking: string | null,
): {
  thinkingForModel: { model: string; thinking: string | null };
  updatedLastSelection: ComposerSelectionPreference | null;
} | null {
  const trimmed = modelId.trim();
  if (!trimmed) return null;
  const normalizedThinking =
    typeof thinking === "string" && thinking.trim() ? thinking.trim().toLowerCase() : null;
  memoryThinkingByModel.delete(trimmed);
  memoryThinkingByModel.set(trimmed, normalizedThinking);
  while (memoryThinkingByModel.size > MAX_MEMORY_THINKING_MODELS) {
    const oldest = memoryThinkingByModel.keys().next().value;
    if (oldest === undefined) break;
    memoryThinkingByModel.delete(oldest);
  }
  let updatedLastSelection: ComposerSelectionPreference | null = null;
  if (
    memoryLastSelection &&
    normalizeModelKey(memoryLastSelection.model) === normalizeModelKey(trimmed)
  ) {
    memoryLastSelection = {
      model: memoryLastSelection.model,
      thinking: normalizedThinking,
      updatedAt: new Date().toISOString(),
    };
    memoryHasExplicitLocalSelection = true;
    updatedLastSelection = memoryLastSelection;
  }
  return {
    thinkingForModel: { model: trimmed, thinking: normalizedThinking },
    updatedLastSelection,
  };
}

export function clearComposerPreferenceMemoryForTests(): void {
  memoryLastSelection = null;
  memoryThinkingByModel.clear();
  memoryHasExplicitLocalSelection = false;
}

function findEligibleModel(
  eligible: readonly ModelOption[],
  id: string | null | undefined,
): ModelOption | null {
  if (!id || !id.trim()) return null;
  const lower = id.trim().toLowerCase();
  return eligible.find((m) => m.id.toLowerCase() === lower) ?? null;
}

function resolveValidThinkingForModel(params: {
  model: ModelOption;
  explicitThinking: string | null;
  hasExplicitThinking: boolean;
  thinkingByModel?: Readonly<Record<string, string | null>> | null;
  defaultThinking?: string | null;
}): string | null {
  const { model, explicitThinking, hasExplicitThinking, thinkingByModel, defaultThinking } = params;
  if (!Array.isArray(model.thinkingLevels) || model.thinkingLevels.length === 0) {
    return null;
  }
  if (hasExplicitThinking) {
    if (explicitThinking === null) return null;
    const norm = explicitThinking.trim().toLowerCase();
    if (norm && model.thinkingLevels.includes(norm)) return norm;
  }
  const remembered = lookupThinkingForModel(thinkingByModel, model.id);
  if (remembered.found) {
    if (remembered.value === null) return null;
    if (model.thinkingLevels.includes(remembered.value)) return remembered.value;
  }
  const defThink = defaultThinking?.trim().toLowerCase() ?? null;
  if (model.isDefault && defThink && model.thinkingLevels.includes(defThink)) {
    return defThink;
  }
  return null;
}

export interface NewChatModelResolution {
  model: ModelOption | null;
  thinking: string | null;
  source: "draft" | "last_used" | "configured_default" | "host_default" | "none";
  /** Non-null when a preferred model (draft or last-used) was unavailable or policy-blocked. */
  fellBackFrom: string | null;
}

/**
 * Pure deterministic model/thinking resolver for NewChatComposer:
 *   1. Restored compose draft model (if eligible & available on host)
 *   2. Last explicitly used valid selection (persisted across chats & relaunches)
 *   3. Machine-configured defaultModel (`config.json` / `VSC_DEFAULT_MODEL`)
 *   4. Host default (`isDefault` -> `policyState === "enabled"` -> first eligible)
 */
export function resolveNewChatModelAndThinking(params: {
  draftModel?: string | null;
  draftThinking?: string | null;
  userTouchedThinking?: boolean;
  models: readonly ModelOption[];
  blockedModels?: readonly string[];
  lastSelection?: ComposerSelectionPreference | null;
  thinkingByModel?: Readonly<Record<string, string | null>> | null;
  defaultModel?: string | null;
  defaultThinking?: string | null;
}): NewChatModelResolution {
  const blocked = params.blockedModels ?? [];
  const eligible = params.models.filter((m) => !isPolicyBlockedModelId(m.id, blocked, m.name));
  if (eligible.length === 0) {
    return { model: null, thinking: null, source: "none", fellBackFrom: null };
  }

  let fellBackFrom: string | null = null;

  const draftId = params.draftModel?.trim() || "";
  if (draftId) {
    const matchedDraft = findEligibleModel(eligible, draftId);
    if (matchedDraft) {
      const thinking = resolveValidThinkingForModel({
        model: matchedDraft,
        explicitThinking: params.draftThinking ?? null,
        hasExplicitThinking: Boolean(params.userTouchedThinking || Boolean(params.draftThinking)),
        thinkingByModel: params.thinkingByModel,
        defaultThinking: params.defaultThinking,
      });
      return { model: matchedDraft, thinking, source: "draft", fellBackFrom: null };
    }
    fellBackFrom = draftId;
  }

  const lastId = params.lastSelection?.model?.trim() || "";
  if (lastId) {
    const matchedLast = findEligibleModel(eligible, lastId);
    if (matchedLast) {
      const thinking = resolveValidThinkingForModel({
        model: matchedLast,
        explicitThinking: params.lastSelection?.thinking ?? null,
        hasExplicitThinking: true,
        thinkingByModel: params.thinkingByModel,
        defaultThinking: params.defaultThinking,
      });
      return { model: matchedLast, thinking, source: "last_used", fellBackFrom };
    }
    if (!fellBackFrom) fellBackFrom = lastId;
  }

  const configuredId = params.defaultModel?.trim() || "";
  if (configuredId) {
    const matchedConfigured = findEligibleModel(eligible, configuredId);
    if (matchedConfigured) {
      const thinking = resolveValidThinkingForModel({
        model: matchedConfigured,
        explicitThinking: null,
        hasExplicitThinking: false,
        thinkingByModel: params.thinkingByModel,
        defaultThinking: params.defaultThinking,
      });
      return { model: matchedConfigured, thinking, source: "configured_default", fellBackFrom };
    }
  }

  const hostFallback =
    eligible.find((m) => m.isDefault) ||
    eligible.find((m) => m.policyState === "enabled") ||
    eligible[0] ||
    null;

  if (!hostFallback) {
    return { model: null, thinking: null, source: "none", fellBackFrom };
  }

  const thinking = resolveValidThinkingForModel({
    model: hostFallback,
    explicitThinking: null,
    hasExplicitThinking: false,
    thinkingByModel: params.thinkingByModel,
    defaultThinking: params.defaultThinking,
  });
  return { model: hostFallback, thinking, source: "host_default", fellBackFrom };
}

export interface FollowUpModelResolution {
  model: ModelOption | null;
  thinking: string | null;
  source: "draft" | "chat" | "last_used" | "configured_default" | "host_default" | "none";
  /** Non-null when the draft or existing chat model was unavailable/blocked and we fell back. */
  fellBackFrom: string | null;
}

/**
 * Pure deterministic model/thinking resolver for ChatDetail follow-up composer:
 *   1. Explicit per-chat draft / editing-pending model (if eligible & available on host)
 *   2. Existing chat's own `chatModel` (`detail.model`, if eligible & available on host —
 *      NEVER silently changes an existing chat's valid model!)
 *   3. Last explicitly used valid selection (used when chat has no model or its model is
 *      unavailable/blocked on the host)
 *   4. Machine-configured defaultModel (`config.json` / `VSC_DEFAULT_MODEL`)
 *   5. Host default (`isDefault` -> `policyState === "enabled"` -> first eligible)
 */
export function resolveFollowUpModelAndThinking(params: {
  draftModel?: string | null;
  draftThinking?: string | null;
  userTouchedThinking?: boolean;
  editingPending?: boolean;
  chatModel?: string | null;
  models: readonly ModelOption[];
  blockedModels?: readonly string[];
  lastSelection?: ComposerSelectionPreference | null;
  thinkingByModel?: Readonly<Record<string, string | null>> | null;
  defaultModel?: string | null;
  defaultThinking?: string | null;
}): FollowUpModelResolution {
  const blocked = params.blockedModels ?? [];
  const eligible = params.models.filter((m) => !isPolicyBlockedModelId(m.id, blocked, m.name));
  if (eligible.length === 0) {
    return { model: null, thinking: null, source: "none", fellBackFrom: null };
  }

  let fellBackFrom: string | null = null;

  const draftId = params.draftModel?.trim() || "";
  if (draftId) {
    const matchedDraft = findEligibleModel(eligible, draftId);
    if (matchedDraft) {
      const thinking = resolveValidThinkingForModel({
        model: matchedDraft,
        explicitThinking: params.draftThinking ?? null,
        hasExplicitThinking: Boolean(
          params.userTouchedThinking || params.editingPending || params.draftThinking,
        ),
        thinkingByModel: params.editingPending ? null : params.thinkingByModel,
        defaultThinking: params.editingPending ? null : params.defaultThinking,
      });
      return { model: matchedDraft, thinking, source: "draft", fellBackFrom: null };
    }
    fellBackFrom = draftId;
  }

  const chatId = params.chatModel?.trim() || "";
  if (chatId) {
    const matchedChat = findEligibleModel(eligible, chatId);
    if (matchedChat) {
      const thinking = resolveValidThinkingForModel({
        model: matchedChat,
        explicitThinking: params.draftThinking ?? null,
        hasExplicitThinking: Boolean(
          params.userTouchedThinking || params.editingPending || params.draftThinking,
        ),
        thinkingByModel: params.editingPending ? null : params.thinkingByModel,
        defaultThinking: params.editingPending ? null : params.defaultThinking,
      });
      return { model: matchedChat, thinking, source: "chat", fellBackFrom };
    }
    if (!fellBackFrom) fellBackFrom = chatId;
  }

  const lastId = params.lastSelection?.model?.trim() || "";
  if (lastId) {
    const matchedLast = findEligibleModel(eligible, lastId);
    if (matchedLast) {
      const thinking = resolveValidThinkingForModel({
        model: matchedLast,
        explicitThinking: params.lastSelection?.thinking ?? null,
        hasExplicitThinking: true,
        thinkingByModel: params.thinkingByModel,
        defaultThinking: params.defaultThinking,
      });
      return { model: matchedLast, thinking, source: "last_used", fellBackFrom };
    }
    if (!fellBackFrom) fellBackFrom = lastId;
  }

  const configuredId = params.defaultModel?.trim() || "";
  if (configuredId) {
    const matchedConfigured = findEligibleModel(eligible, configuredId);
    if (matchedConfigured) {
      const thinking = resolveValidThinkingForModel({
        model: matchedConfigured,
        explicitThinking: null,
        hasExplicitThinking: false,
        thinkingByModel: params.thinkingByModel,
        defaultThinking: params.defaultThinking,
      });
      return { model: matchedConfigured, thinking, source: "configured_default", fellBackFrom };
    }
  }

  const hostFallback =
    eligible.find((m) => m.isDefault) ||
    eligible.find((m) => m.policyState === "enabled") ||
    eligible[0] ||
    null;

  if (!hostFallback) {
    return { model: null, thinking: null, source: "none", fellBackFrom };
  }

  const thinking = resolveValidThinkingForModel({
    model: hostFallback,
    explicitThinking: null,
    hasExplicitThinking: false,
    thinkingByModel: params.thinkingByModel,
    defaultThinking: params.defaultThinking,
  });
  return { model: hostFallback, thinking, source: "host_default", fellBackFrom };
}
