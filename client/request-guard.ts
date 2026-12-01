import { useEffect, useLayoutEffect, useState } from "react";

/**
 * Immutable context token captured at the moment an async operation begins
 * (mutation, query, timer, rAF, native layout measurement, or subscription task).
 * Callbacks validate this token against the owning guard before applying UI or
 * cache side effects so slow/out-of-order completions can NEVER overwrite newer
 * sessions, newer mounts, or newer user edits.
 */
export interface RequestToken<TScope = string, TSnapshot = undefined> {
  readonly id: number;
  readonly channel: string;
  readonly scope: TScope;
  readonly scopeGen: number;
  readonly snapshot: TSnapshot;
}

export interface RequestGuardController<TScope = string> {
  /** Starts a guarded operation in `channel`, recording current `scope`, `scopeGen`, and optional `snapshot`. */
  begin<TSnapshot = undefined>(
    channel: string,
    snapshot?: TSnapshot,
    opts?: { lock?: boolean },
  ): RequestToken<TScope, TSnapshot>;
  /** True iff `channel` currently holds an active in-flight lock in the current scope. */
  isLocked(channel: string): boolean;
  /** Releases `channel`'s lock ONLY if `token` is still the active lock holder. */
  release(token: RequestToken<TScope, unknown>): void;
  /** True iff the owning component/controller is still mounted. */
  isMounted(): boolean;
  /** True iff mounted AND `scopeGen` (and `scope`) has not changed since `token` began. */
  isScopeCurrent(token: RequestToken<TScope, unknown>): boolean;
  /** True iff mounted AND `predicate(currentScope, token.scope)` holds (useful for session-only vs session+chat checks). */
  matchesScope(
    token: RequestToken<TScope, unknown>,
    predicate: (currentScope: TScope, tokenScope: TScope) => boolean,
  ): boolean;
  /** True iff mounted, scope is still current, AND no newer `begin(channel)` superseded `token`. */
  isLatest(token: RequestToken<TScope, unknown>): boolean;
  /** True iff no newer `begin(channel)` superseded `token` (independent of mount/scope). */
  isLatestInChannel(token: RequestToken<TScope, unknown>): boolean;
  /** Invalidates all prior tokens and clears any active lock in `channel`. */
  invalidateChannel(channel: string): void;
  /** Updates the active scope; when changed, bumps `scopeGen` and clears channel locks for the new scope. */
  setScope(nextScope: TScope): void;
  /** Returns the current scope snapshot. */
  getScope(): TScope;
  /** Returns the current monotonic scope generation. */
  getScopeGen(): number;
  /** Lifecycle markers (StrictMode-safe). */
  markMounted(): void;
  markUnmounted(): void;
}

/**
 * Pure (non-React) factory for `RequestGuardController`, safe for unit tests and
 * pure-RN client code (zero DOM / Node dependencies).
 */
export function createRequestGuard<TScope = string>(
  initialScope: TScope,
  scopeEquals: (a: TScope, b: TScope) => boolean = Object.is,
): RequestGuardController<TScope> {
  let mounted = true;
  let currentScope = initialScope;
  let scopeGen = 1;
  let seq = 0;
  const latestByChannel = new Map<string, number>();
  const lockByChannel = new Map<string, number>();

  const controller: RequestGuardController<TScope> = {
    begin<TSnapshot = undefined>(
      channel: string,
      snapshot?: TSnapshot,
      opts?: { lock?: boolean },
    ): RequestToken<TScope, TSnapshot> {
      seq += 1;
      const id = seq;
      latestByChannel.set(channel, id);
      if (opts?.lock) {
        lockByChannel.set(channel, id);
      }
      return {
        id,
        channel,
        scope: currentScope,
        scopeGen,
        snapshot: snapshot as TSnapshot,
      };
    },

    isLocked(channel: string): boolean {
      return lockByChannel.has(channel);
    },

    release(token: RequestToken<TScope, unknown>): void {
      if (lockByChannel.get(token.channel) === token.id) {
        lockByChannel.delete(token.channel);
      }
    },

    isMounted(): boolean {
      return mounted;
    },

    isScopeCurrent(token: RequestToken<TScope, unknown>): boolean {
      return mounted && token.scopeGen === scopeGen && scopeEquals(currentScope, token.scope);
    },

    matchesScope(
      token: RequestToken<TScope, unknown>,
      predicate: (cur: TScope, tok: TScope) => boolean,
    ): boolean {
      return mounted && predicate(currentScope, token.scope);
    },

    isLatest(token: RequestToken<TScope, unknown>): boolean {
      return (
        mounted &&
        token.scopeGen === scopeGen &&
        scopeEquals(currentScope, token.scope) &&
        latestByChannel.get(token.channel) === token.id
      );
    },

    isLatestInChannel(token: RequestToken<TScope, unknown>): boolean {
      return latestByChannel.get(token.channel) === token.id;
    },

    invalidateChannel(channel: string): void {
      seq += 1;
      latestByChannel.set(channel, seq);
      lockByChannel.delete(channel);
    },

    setScope(nextScope: TScope): void {
      if (scopeEquals(currentScope, nextScope)) return;
      currentScope = nextScope;
      scopeGen += 1;
      lockByChannel.clear();
    },

    getScope(): TScope {
      return currentScope;
    },

    getScopeGen(): number {
      return scopeGen;
    },

    markMounted(): void {
      mounted = true;
    },

    markUnmounted(): void {
      mounted = false;
      lockByChannel.clear();
    },
  };

  return controller;
}

/**
 * Unified React hook exposing a permanently stable `RequestGuardController` that:
 * 1. Tracks mount/unmount cleanly (StrictMode double-invoke safe).
 * 2. Syncs `scope` in `useLayoutEffect` (zero render-phase ref mutations).
 * 3. Automatically increments `scopeGen` and clears per-channel locks when `scope`
 *    changes (e.g. session switch, chat switch, modal reopen, card itemKey switch,
 *    or compact/wide layout transition).
 */
export function useLatestRequestGuard<TScope = string>(
  scope: TScope,
  scopeEquals?: (a: TScope, b: TScope) => boolean,
): RequestGuardController<TScope> {
  const [guard] = useState(() => createRequestGuard(scope, scopeEquals));

  useLayoutEffect(() => {
    guard.setScope(scope);
  });

  useEffect(() => {
    guard.markMounted();
    return () => {
      guard.markUnmounted();
    };
  }, [guard]);

  return guard;
}
