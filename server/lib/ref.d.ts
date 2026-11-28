import type { AhpSessionSummary } from './protocol.js';

export function resolveSessionRef(
  ref: string,
  sessions: AhpSessionSummary[],
  lastLs?: Array<{ index: number; resource: string }>
): { session: AhpSessionSummary; chatUri?: string };
