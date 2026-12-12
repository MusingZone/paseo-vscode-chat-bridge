import type { ModelOption } from "../shared/contracts";

export interface ModelPickerGroup {
  label: string;
  models: ModelOption[];
}

export function modelThinkingLabel(model: ModelOption, thinking: string): string {
  return model.thinkingLabels?.[thinking] || thinking;
}

export function advertisedFusionStatus(
  models: readonly ModelOption[] | undefined,
  modelId: string | null | undefined,
): boolean | undefined {
  if (!modelId || !models) return undefined;
  const model = models?.find((item) => item.id.toLowerCase() === modelId.toLowerCase());
  if (!model) return undefined;
  if (model.isByok) return false;
  if (model.id.toLowerCase() === "auto") return true;
  const router = model.standaloneRoutingTierOf
    ? models.find((item) => item.id.toLowerCase() === model.standaloneRoutingTierOf?.toLowerCase())
    : model;
  if (!router) return undefined;
  return Boolean(
    !router.isByok &&
    router.thinkingKind === "routing" &&
    /^(?:github\s+)?copilot\s+fusion$/i.test(router.name.trim()),
  );
}

export function advertisedRoutingTierLabel(
  models: readonly ModelOption[] | undefined,
  modelId: string | null | undefined,
  thinking: string | null | undefined,
): string | undefined {
  if (!modelId) return undefined;
  const model = models?.find((item) => item.id.toLowerCase() === modelId.toLowerCase());
  if (!model) return undefined;
  if (thinking) return model.thinkingLabels?.[thinking];
  if (!model.standaloneRoutingTierOf) return undefined;
  return model.name.match(/\b(?:Standard|High|Max)\b/i)?.[0];
}

export function isVisibleStandaloneTierDuplicate(
  model: ModelOption,
  models: readonly ModelOption[],
): boolean {
  const parentId = model.standaloneRoutingTierOf?.toLowerCase();
  return Boolean(parentId && models.some(
    (parent) => parent.id.toLowerCase() === parentId && !parent.hiddenInVscode,
  ));
}

export function buildModelPickerGroups(
  models: readonly ModelOption[],
  recentModels: readonly string[],
  query: string,
): ModelPickerGroup[] {
  const search = query.trim().toLowerCase();
  const visible = models.filter((model) =>
    !model.hiddenInVscode &&
    !isVisibleStandaloneTierDuplicate(model, models) &&
    (!search || [
      model.id,
      model.name,
      model.group || "",
      ...model.thinkingLevels,
      ...model.thinkingLevels.map((level) => `${model.name} ${modelThinkingLabel(model, level)}`),
    ].some((value) => value.toLowerCase().includes(search))),
  );
  const modelsById = new Map(models.map((model) => [model.id.toLowerCase(), model] as const));
  const recentRank = new Map<string, number>();
  for (const [index, id] of recentModels.entries()) {
    const model = modelsById.get(id.toLowerCase());
    const parentId = model?.standaloneRoutingTierOf;
    const key = (
      model && parentId && isVisibleStandaloneTierDuplicate(model, models) ? parentId : id
    ).toLowerCase();
    if (!recentRank.has(key)) recentRank.set(key, index);
  }
  const recent = visible
    .filter((model) => recentRank.has(model.id.toLowerCase()))
    .sort((a, b) =>
      (recentRank.get(a.id.toLowerCase()) ?? recentModels.length) -
      (recentRank.get(b.id.toLowerCase()) ?? recentModels.length),
    )
    .slice(0, 5);
  const recentIds = new Set(recent.map((model) => model.id.toLowerCase()));
  const groups = new Map<string, ModelOption[]>();
  for (const model of visible) {
    if (recentIds.has(model.id.toLowerCase())) continue;
    const label = model.group || "其他模型";
    const group = groups.get(label) ?? [];
    group.push(model);
    groups.set(label, group);
  }
  const rest = [...groups.entries()]
    .sort(([a], [b]) => {
      const priority = (label: string) =>
        label === "自动路由" ? 0
          : label === "Copilot · 强大" ? 1
            : label === "Copilot · 通用" ? 2
              : label === "Copilot · 轻量" ? 3
                : label === "Copilot" ? 4 : 5;
      return priority(a) - priority(b) || a.localeCompare(b);
    })
    .map(([label, items]) => ({
      label,
      models: items.sort((a, b) =>
        (recentRank.get(a.id.toLowerCase()) ?? recentModels.length) -
        (recentRank.get(b.id.toLowerCase()) ?? recentModels.length),
      ),
    }));
  return recent.length > 0 ? [{ label: "最近使用", models: recent }, ...rest] : rest;
}
