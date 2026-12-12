import type { ChatWatchEvent, SessionDetail } from "./contracts";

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
  const turns = [];
  for (const id of delta.turnOrder) {
    const turn = available.get(id);
    if (!turn) return null;
    turns.push(turn);
  }
  return { ...delta.meta, turns };
}
