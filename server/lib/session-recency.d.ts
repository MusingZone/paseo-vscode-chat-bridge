interface SessionRecencyInput {
  resource: string;
  status?: number;
  statusKey?: string;
  createdAt?: string | null;
  modifiedAt?: string | null;
  contentActivityAt?: string | null;
}

interface SessionRecencyOptions {
  stateDir?: string | null;
  maxBytes?: number;
  concurrency?: number;
  rowsBySession?: Map<
    string,
    Array<{
      chatUri: string;
      chatOrder: number;
      parentChat: string | null;
      sdkSessionId: string | null;
    }>
  >;
}

export function clearSessionRecencyCacheForTests(): void;

export function readLatestSessionContentAt(
  sdkSessionId: string,
  options?: { stateDir?: string | null; maxBytes?: number },
): Promise<string | null>;

export function enrichSessionContentActivity<T extends SessionRecencyInput>(
  sessions: readonly T[],
  options?: SessionRecencyOptions,
): Promise<Array<T & { contentActivityAt: string | null }>>;
