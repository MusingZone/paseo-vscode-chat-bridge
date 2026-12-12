import type {
  ComposerSelectionPreference,
  ModelOption,
  TurnThinkingSource,
} from "../shared/contracts";
import { findHostDefaultEligibleModel, isPolicyBlockedModelId } from "../shared/formatters";

export interface ComposerPreferenceSnapshot {
  lastSelection: ComposerSelectionPreference | null;
  thinkingByModel: Record<string, string | null>;
}

export function requiresLowRiskActionConfirmation(policy: unknown): boolean {
  return policy !== "high_risk_only";
}

/**
 * Legacy memory preference helpers kept as safe no-ops for backward API
 * compatibility with existing exports/tests. Accepted sends persist per-model
 * tiers on the server; unsent selections remain scoped to their draft, and
 * existing conversations still inherit their own model and tier.
 */
export function peekMemoryComposerPreference(): ComposerPreferenceSnapshot {
  return { lastSelection: null, thinkingByModel: {} };
}

export function hydrateComposerPreferenceFromServer(_input: {
  lastSelection?: ComposerSelectionPreference | null;
  thinkingByModel?: Record<string, string | null> | null;
}): void {
  // Intentionally no-op: New Chat defaults come from persisted config.json settings
  // and follow-ups inherit each specific conversation's own last-used model & tier.
}

export function recordExplicitComposerModelSelection(
  _modelId: string,
  _thinking: string | null,
): ComposerSelectionPreference | null {
  return null;
}

export function recordExplicitThinkingSelection(
  _modelId: string,
  _thinking: string | null,
): {
  thinkingForModel: { model: string; thinking: string | null };
  updatedLastSelection: ComposerSelectionPreference | null;
} | null {
  return null;
}

export function clearComposerPreferenceMemoryForTests(): void {
  // No cross-conversation module memory exists to clear.
}

function findEligibleModel(
  eligible: readonly ModelOption[],
  id: string | null | undefined,
): ModelOption | null {
  if (!id || !id.trim()) return null;
  const lower = id.trim().toLowerCase();
  return eligible.find((m) => m.id.toLowerCase() === lower) ?? null;
}

function normalizeTier(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim().toLowerCase();
  return trimmed || null;
}

function classifyUnavailableReason(
  modelId: string,
  blockedModels: readonly string[],
  allModels?: readonly ModelOption[],
): "blocked" | "hidden" | "unavailable" {
  const lower = modelId.trim().toLowerCase();
  const raw = allModels?.find((m) => m.id.toLowerCase() === lower);
  if (isPolicyBlockedModelId(modelId, blockedModels, raw?.name)) return "blocked";
  return raw?.hiddenInVscode ? "hidden" : "unavailable";
}

export function rememberedModelThinking(
  model: ModelOption,
  preferences: Readonly<Record<string, string | null>> | null | undefined,
): { found: boolean; thinking: string | null } {
  if (!preferences || model.thinkingLevels.length === 0) return { found: false, thinking: null };
  const entry = Object.entries(preferences).find(
    ([id]) => id.toLowerCase() === model.id.toLowerCase(),
  );
  if (!entry) return { found: false, thinking: null };
  if (entry[1] === null) return { found: true, thinking: null };
  const tier = normalizeTier(entry[1]);
  return tier && model.thinkingLevels.includes(tier)
    ? { found: true, thinking: tier }
    : { found: false, thinking: null };
}

export type NewChatThinkingStatus =
  | "explicit"
  | "native_default"
  | "model_unsupported"
  | "configured_tier_dropped";

export interface NewChatModelResolution {
  model: ModelOption | null;
  thinking: string | null;
  source: "draft" | "configured_default" | "product_default" | "host_default" | "none";
  /** Non-null when a draft or configured default model was unavailable or policy-blocked. */
  fellBackFrom: string | null;
  fellBackReason: "blocked" | "hidden" | "unavailable" | null;
  thinkingStatus: NewChatThinkingStatus;
  fellBackThinkingFrom: string | null;
}

/**
 * Pure deterministic model/thinking resolver for NewChatComposer:
 *   1. Restored unsent New Chat compose draft model/tier (if eligible & available on host)
 *   2. Persisted configured defaultModel / defaultThinking from plugin settings (`config.json`)
 *   3. Host default (`isDefault` -> `policyState === "enabled"` -> first eligible) with native default tier
 * The caller applies an accepted per-model tier preference only when there is
 * no restored draft.
 */
export function resolveNewChatModelAndThinking(params: {
  draftModel?: string | null;
  draftThinking?: string | null;
  userTouchedThinking?: boolean;
  models: readonly ModelOption[];
  blockedModels?: readonly string[];
  defaultModel?: string | null;
  defaultModelConfigured?: boolean;
  recommendedDefaultModel?: string | null;
  defaultThinking?: string | null;
}): NewChatModelResolution {
  const blocked = params.blockedModels ?? [];
  const eligible = params.models.filter((m) => !isPolicyBlockedModelId(m.id, blocked, m.name));
  const visible = eligible.filter((m) => !m.hiddenInVscode);
  if (eligible.length === 0) {
    return {
      model: null,
      thinking: null,
      source: "none",
      fellBackFrom: null,
      fellBackReason: null,
      thinkingStatus: "native_default",
      fellBackThinkingFrom: null,
    };
  }

  let fellBackFrom: string | null = null;
  let fellBackReason: "blocked" | "hidden" | "unavailable" | null = null;

  // 1. Active unsent compose draft selection
  const draftId = params.draftModel?.trim() || "";
  if (draftId) {
    const matchedDraft = findEligibleModel(eligible, draftId);
    if (matchedDraft) {
      if (matchedDraft.thinkingLevels.length === 0) {
        return {
          model: matchedDraft,
          thinking: null,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: "model_unsupported",
          fellBackThinkingFrom: normalizeTier(params.draftThinking),
        };
      }
      const draftTier = normalizeTier(params.draftThinking);
      if (draftTier && matchedDraft.thinkingLevels.includes(draftTier)) {
        return {
          model: matchedDraft,
          thinking: draftTier,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: "explicit",
          fellBackThinkingFrom: null,
        };
      }
      if (draftTier && !matchedDraft.thinkingLevels.includes(draftTier)) {
        return {
          model: matchedDraft,
          thinking: null,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: "configured_tier_dropped",
          fellBackThinkingFrom: draftTier,
        };
      }
      return {
        model: matchedDraft,
        thinking: null,
        source: "draft",
        fellBackFrom: null,
        fellBackReason: null,
        thinkingStatus: "native_default",
        fellBackThinkingFrom: null,
      };
    }
    fellBackFrom = draftId;
    fellBackReason = classifyUnavailableReason(draftId, blocked, params.models);
  }

  // 2. Explicit persisted plugin setting (`config.json` / `VSC_DEFAULT_MODEL`)
  const configuredId = params.defaultModel?.trim() || "";
  const isExplicitConfig = params.defaultModelConfigured !== false && Boolean(configuredId);
  if (isExplicitConfig) {
    const matchedConfigured = findEligibleModel(visible, configuredId);
    if (matchedConfigured) {
      const cfgTier = normalizeTier(params.defaultThinking);
      if (matchedConfigured.thinkingLevels.length === 0) {
        return {
          model: matchedConfigured,
          thinking: null,
          source: "configured_default",
          fellBackFrom,
          fellBackReason,
          thinkingStatus: "model_unsupported",
          fellBackThinkingFrom: cfgTier,
        };
      }
      if (cfgTier && matchedConfigured.thinkingLevels.includes(cfgTier)) {
        return {
          model: matchedConfigured,
          thinking: cfgTier,
          source: "configured_default",
          fellBackFrom,
          fellBackReason,
          thinkingStatus: "explicit",
          fellBackThinkingFrom: null,
        };
      }
      if (cfgTier) {
        return {
          model: matchedConfigured,
          thinking: null,
          source: "configured_default",
          fellBackFrom,
          fellBackReason,
          thinkingStatus: "configured_tier_dropped",
          fellBackThinkingFrom: cfgTier,
        };
      }
      return {
        model: matchedConfigured,
        thinking: null,
        source: "configured_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: "native_default",
        fellBackThinkingFrom: null,
      };
    }
    if (!fellBackFrom) {
      fellBackFrom = configuredId;
      fellBackReason = classifyUnavailableReason(configuredId, blocked, params.models);
    }
  }

  if (!isExplicitConfig) {
    const matchedProduct = findEligibleModel(visible, configuredId);
    const cfgTier = normalizeTier(params.defaultThinking);
    if (matchedProduct) {
      if (matchedProduct.thinkingLevels.length === 0) {
        return {
          model: matchedProduct,
          thinking: null,
          source: "product_default",
          fellBackFrom,
          fellBackReason,
          thinkingStatus: "model_unsupported",
          fellBackThinkingFrom: cfgTier,
        };
      }
      if (cfgTier && matchedProduct.thinkingLevels.includes(cfgTier)) {
        return {
          model: matchedProduct,
          thinking: cfgTier,
          source: "product_default",
          fellBackFrom,
          fellBackReason,
          thinkingStatus: "explicit",
          fellBackThinkingFrom: null,
        };
      }
      return {
        model: matchedProduct,
        thinking: null,
        source: "product_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: cfgTier ? "configured_tier_dropped" : "native_default",
        fellBackThinkingFrom: cfgTier,
      };
    }
    if (!fellBackFrom && findEligibleModel(eligible, configuredId)?.hiddenInVscode) {
      fellBackFrom = configuredId;
      fellBackReason = "hidden";
    }
  }

  // Host default / first eligible model (prefers un-clobbered host recommendedDefaultModel)
  const hostFallback =
    findEligibleModel(visible, params.recommendedDefaultModel) ||
    findHostDefaultEligibleModel(visible, blocked);

  if (!hostFallback) {
    return {
      model: null,
      thinking: null,
      source: "none",
      fellBackFrom,
      fellBackReason,
      thinkingStatus: "native_default",
      fellBackThinkingFrom: null,
    };
  }

  // When running in Auto (host default) mode with no model fallback, honor an
  // explicitly configured defaultThinking tier (or truthfully report if dropped).
  if (!fellBackFrom && !isExplicitConfig) {
    const cfgTier = normalizeTier(params.defaultThinking);
    if (hostFallback.thinkingLevels.length === 0) {
      return {
        model: hostFallback,
        thinking: null,
        source: "host_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: cfgTier ? "configured_tier_dropped" : "model_unsupported",
        fellBackThinkingFrom: cfgTier,
      };
    }
    if (cfgTier && hostFallback.thinkingLevels.includes(cfgTier)) {
      return {
        model: hostFallback,
        thinking: cfgTier,
        source: "host_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: "explicit",
        fellBackThinkingFrom: null,
      };
    }
    if (cfgTier) {
      return {
        model: hostFallback,
        thinking: null,
        source: "host_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: "configured_tier_dropped",
        fellBackThinkingFrom: cfgTier,
      };
    }
  }

  return {
    model: hostFallback,
    thinking: null,
    source: "host_default",
    fellBackFrom,
    fellBackReason,
    thinkingStatus: hostFallback.thinkingLevels.length === 0 ? "model_unsupported" : "native_default",
    fellBackThinkingFrom: null,
  };
}

export type FollowUpThinkingStatus =
  | "user_override"
  | "inherited_explicit"
  | "inherited_default"
  | "host_unexposed"
  | "tier_unsupported"
  | "model_unsupported"
  | "native_default";

export interface FollowUpModelResolution {
  model: ModelOption | null;
  thinking: string | null;
  source: "draft" | "chat" | "configured_default" | "host_default" | "none";
  /** Non-null when the draft or existing chat model was unavailable/blocked and we fell back. */
  fellBackFrom: string | null;
  fellBackReason: "blocked" | "hidden" | "unavailable" | null;
  /** Truthful explanation of where `thinking` came from (never fabricates host tier). */
  thinkingStatus: FollowUpThinkingStatus;
  /** Non-null when the conversation's or draft's previous tier was unsupported by the resolved model. */
  fellBackThinkingFrom: string | null;
}

/**
 * Pure deterministic model/thinking resolver for ChatDetail follow-up composer:
 *   1. Intentional per-chat draft / queued-edit selection (if eligible & available on host)
 *   2. THIS specific conversation's own last-used model (`chatModel`) AND last-used
 *      reasoning tier (`chatThinking` / `chatThinkingSource`) — NEVER leaks preferences
 *      from other conversations and NEVER claims a tier was used when the host did not expose one!
 *   3. Fallback when chat has no model or its inherited model is unavailable/blocked:
 *      configured default -> host default.
 */
export function resolveFollowUpModelAndThinking(params: {
  draftModel?: string | null;
  draftThinking?: string | null;
  userTouchedThinking?: boolean;
  editingPending?: boolean;
  chatModel?: string | null;
  chatThinking?: string | null;
  chatThinkingSource?: TurnThinkingSource | null;
  models: readonly ModelOption[];
  blockedModels?: readonly string[];
  defaultModel?: string | null;
  defaultModelConfigured?: boolean;
  recommendedDefaultModel?: string | null;
  defaultThinking?: string | null;
}): FollowUpModelResolution {
  const blocked = params.blockedModels ?? [];
  const eligible = params.models.filter((m) => !isPolicyBlockedModelId(m.id, blocked, m.name));
  const visible = eligible.filter((m) => !m.hiddenInVscode);
  if (eligible.length === 0) {
    return {
      model: null,
      thinking: null,
      source: "none",
      fellBackFrom: null,
      fellBackReason: null,
      thinkingStatus: "native_default",
      fellBackThinkingFrom: null,
    };
  }

  let fellBackFrom: string | null = null;
  let fellBackReason: "blocked" | "hidden" | "unavailable" | null = null;

  const draftId = params.draftModel?.trim() || "";
  const chatId = params.chatModel?.trim() || "";
  const draftTier = normalizeTier(params.draftThinking);
  const chatTier = normalizeTier(params.chatThinking);
  const chatTierSource: TurnThinkingSource = params.chatThinkingSource ?? "host_unexposed";

  const resolveInheritedThinkingForChatModel = (
    model: ModelOption,
    honorUserTouch: boolean,
  ): {
    thinking: string | null;
    thinkingStatus: FollowUpThinkingStatus;
    fellBackThinkingFrom: string | null;
  } => {
    if (model.thinkingLevels.length === 0) {
      return {
        thinking: null,
        thinkingStatus: "model_unsupported",
        fellBackThinkingFrom: honorUserTouch ? draftTier : chatTier,
      };
    }
    if (honorUserTouch) {
      if (draftTier === null) {
        return {
          thinking: null,
          thinkingStatus: "user_override",
          fellBackThinkingFrom: null,
        };
      }
      if (model.thinkingLevels.includes(draftTier)) {
        return {
          thinking: draftTier,
          thinkingStatus: "user_override",
          fellBackThinkingFrom: null,
        };
      }
      return {
        thinking: null,
        thinkingStatus: "tier_unsupported",
        fellBackThinkingFrom: draftTier,
      };
    }
    if (chatTier !== null && chatTierSource !== "host_unexposed") {
      if (model.thinkingLevels.includes(chatTier)) {
        return {
          thinking: chatTier,
          thinkingStatus:
            chatTierSource === "default" ? "inherited_default" : "inherited_explicit",
          fellBackThinkingFrom: null,
        };
      }
      return {
        thinking: null,
        thinkingStatus: "tier_unsupported",
        fellBackThinkingFrom: chatTier,
      };
    }
    return {
      thinking: null,
      thinkingStatus: "host_unexposed",
      fellBackThinkingFrom: null,
    };
  };

  // 1. Intentional per-chat draft / editing-pending model selection
  if (draftId) {
    const matchedDraft = findEligibleModel(eligible, draftId);
    if (matchedDraft) {
      const sameAsChat = Boolean(chatId && matchedDraft.id.toLowerCase() === chatId.toLowerCase());
      const hasExplicitDraftTier = Boolean(
        params.userTouchedThinking || params.editingPending || draftTier !== null,
      );
      if (matchedDraft.thinkingLevels.length === 0) {
        return {
          model: matchedDraft,
          thinking: null,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: "model_unsupported",
          fellBackThinkingFrom: draftTier,
        };
      }
      if (hasExplicitDraftTier) {
        if (draftTier === null) {
          return {
            model: matchedDraft,
            thinking: null,
            source: "draft",
            fellBackFrom: null,
            fellBackReason: null,
            thinkingStatus: "user_override",
            fellBackThinkingFrom: null,
          };
        }
        if (matchedDraft.thinkingLevels.includes(draftTier)) {
          return {
            model: matchedDraft,
            thinking: draftTier,
            source: "draft",
            fellBackFrom: null,
            fellBackReason: null,
            thinkingStatus: "user_override",
            fellBackThinkingFrom: null,
          };
        }
        return {
          model: matchedDraft,
          thinking: null,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: "tier_unsupported",
          fellBackThinkingFrom: draftTier,
        };
      }
      if (sameAsChat) {
        const inherited = resolveInheritedThinkingForChatModel(matchedDraft, false);
        return {
          model: matchedDraft,
          thinking: inherited.thinking,
          source: "draft",
          fellBackFrom: null,
          fellBackReason: null,
          thinkingStatus: inherited.thinkingStatus,
          fellBackThinkingFrom: inherited.fellBackThinkingFrom,
        };
      }
      return {
        model: matchedDraft,
        thinking: null,
        source: "draft",
        fellBackFrom: null,
        fellBackReason: null,
        thinkingStatus: "native_default",
        fellBackThinkingFrom: null,
      };
    }
    fellBackFrom = draftId;
    fellBackReason = classifyUnavailableReason(draftId, blocked, params.models);
  }

  // 2. Existing conversation's own last-used model AND reasoning tier
  if (chatId) {
    const matchedChat = findEligibleModel(eligible, chatId);
    if (matchedChat) {
      const honorUserTouch = Boolean(
        params.userTouchedThinking || params.editingPending || draftTier !== null,
      );
      const inherited = resolveInheritedThinkingForChatModel(matchedChat, honorUserTouch);
      return {
        model: matchedChat,
        thinking: inherited.thinking,
        source: "chat",
        fellBackFrom,
        fellBackReason,
        thinkingStatus: inherited.thinkingStatus,
        fellBackThinkingFrom: inherited.fellBackThinkingFrom,
      };
    }
    if (!fellBackFrom) {
      fellBackFrom = chatId;
      fellBackReason = classifyUnavailableReason(chatId, blocked, params.models);
    }
  }

  // 3. Fallback when chat has no model or its inherited model is unavailable/blocked:
  //    configured default -> host default
  const configuredId = params.defaultModel?.trim() || "";
  const isExplicitConfig = params.defaultModelConfigured !== false && Boolean(configuredId);
  if (isExplicitConfig) {
    const matchedConfigured = findEligibleModel(visible, configuredId);
    if (matchedConfigured) {
      const cfgTier = normalizeTier(params.defaultThinking);
      const validCfgTier =
        cfgTier && matchedConfigured.thinkingLevels.includes(cfgTier) ? cfgTier : null;
      return {
        model: matchedConfigured,
        thinking: validCfgTier,
        source: "configured_default",
        fellBackFrom,
        fellBackReason,
        thinkingStatus:
          matchedConfigured.thinkingLevels.length === 0 ? "model_unsupported" : "native_default",
        fellBackThinkingFrom: null,
      };
    }
  }

  const hostFallback =
    findEligibleModel(visible, params.recommendedDefaultModel) ||
    findHostDefaultEligibleModel(visible, blocked);

  if (!hostFallback) {
    return {
      model: null,
      thinking: null,
      source: "none",
      fellBackFrom,
      fellBackReason,
      thinkingStatus: "native_default",
      fellBackThinkingFrom: null,
    };
  }

  const autoCfgTier = !isExplicitConfig ? normalizeTier(params.defaultThinking) : null;
  const validAutoCfgTier =
    autoCfgTier && hostFallback.thinkingLevels.includes(autoCfgTier) ? autoCfgTier : null;

  return {
    model: hostFallback,
    thinking: validAutoCfgTier,
    source: "host_default",
    fellBackFrom,
    fellBackReason,
    thinkingStatus:
      hostFallback.thinkingLevels.length === 0 ? "model_unsupported" : "native_default",
    fellBackThinkingFrom: null,
  };
}
