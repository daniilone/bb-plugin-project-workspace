import { useSyncExternalStore } from "react";
import type { ComparisonProgress, ComparisonStatus } from "./compare-files";

export interface ComparisonScopeSnapshot {
  results: ReadonlyMap<string, ComparisonStatus>;
  checkingAll: boolean;
  indexing: boolean;
  backgroundProgress: ComparisonProgress | null;
  manualProgress: ComparisonProgress | null;
}

export interface ComparisonScopeState {
  results: ReadonlyMap<string, ComparisonStatus>;
  indexed: boolean;
  checkingAll: boolean;
  indexing: boolean;
  backgroundProgress: ComparisonProgress | null;
  manualProgress: ComparisonProgress | null;
  latest: Map<string, number>;
  pendingPaths: Map<string, Set<string>>;
  sequence: number;
  backgroundCount: number;
  manualCount: number;
  controller: AbortController;
  indexController: AbortController | null;
  snapshot: ComparisonScopeSnapshot;
}

const emptyResults: ReadonlyMap<string, ComparisonStatus> = new Map();
const emptySnapshot: ComparisonScopeSnapshot = {
  results: emptyResults,
  checkingAll: false,
  indexing: false,
  backgroundProgress: null,
  manualProgress: null,
};

const backgroundSyncEnabled = new Set<string>();
const syncListeners = new Set<() => void>();

const scopes = new Map<string, ComparisonScopeState>();
const scopeListeners = new Map<string, Set<() => void>>();

function notifySync(): void {
  for (const listener of syncListeners) listener();
}

function notifyScope(key: string): void {
  const listeners = scopeListeners.get(key);
  if (listeners === undefined) return;
  for (const listener of listeners) listener();
}

export function createComparisonScopeState(): ComparisonScopeState {
  return {
    results: emptyResults,
    indexed: false,
    checkingAll: false,
    indexing: false,
    backgroundProgress: null,
    manualProgress: null,
    latest: new Map(),
    pendingPaths: new Map(),
    sequence: 0,
    backgroundCount: 0,
    manualCount: 0,
    controller: new AbortController(),
    indexController: null,
    snapshot: emptySnapshot,
  };
}

export function updateComparisonScope(
  state: ComparisonScopeState,
  cacheKey: string | undefined,
  mutate: (state: ComparisonScopeState) => void,
): void {
  mutate(state);
  state.snapshot = {
    results: state.results,
    checkingAll: state.checkingAll,
    indexing: state.indexing,
    backgroundProgress: state.backgroundProgress,
    manualProgress: state.manualProgress,
  };
  if (cacheKey !== undefined) notifyScope(cacheKey);
}

export function getOrCreateComparisonScope(cacheKey: string): ComparisonScopeState {
  let state = scopes.get(cacheKey);
  if (state === undefined) {
    state = createComparisonScopeState();
    scopes.set(cacheKey, state);
  }
  return state;
}

export function getComparisonScopeSnapshot(cacheKey: string | undefined): ComparisonScopeSnapshot {
  if (cacheKey === undefined) return emptySnapshot;
  return scopes.get(cacheKey)?.snapshot ?? emptySnapshot;
}

export function subscribeComparisonScope(cacheKey: string | undefined, listener: () => void): () => void {
  if (cacheKey === undefined) return () => {};
  let listeners = scopeListeners.get(cacheKey);
  if (listeners === undefined) {
    listeners = new Set();
    scopeListeners.set(cacheKey, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) scopeListeners.delete(cacheKey);
  };
}

export function cancelComparisonIndexing(cacheKey: string | undefined): void {
  if (cacheKey === undefined) return;
  const state = scopes.get(cacheKey);
  if (state === undefined) return;
  state.indexController?.abort();
  state.indexController = null;
  updateComparisonScope(state, cacheKey, (target) => {
    target.backgroundCount = 0;
    target.indexing = false;
    target.backgroundProgress = null;
    if (target.manualCount > 0 && target.checkingAll && target.manualProgress !== null) {
      target.manualCount = 0;
      target.checkingAll = false;
      target.manualProgress = null;
    }
  });
}

export function isBackgroundSyncEnabled(syncKey: string | undefined): boolean {
  return syncKey !== undefined && backgroundSyncEnabled.has(syncKey);
}

export function setBackgroundSyncEnabled(syncKey: string | undefined, enabled: boolean): void {
  if (syncKey === undefined) return;
  const had = backgroundSyncEnabled.has(syncKey);
  if (had === enabled) return;
  if (enabled) backgroundSyncEnabled.add(syncKey);
  else backgroundSyncEnabled.delete(syncKey);
  notifySync();
}

export function useBackgroundSyncPreference(syncKey: string | undefined): [boolean, (next: boolean | ((previous: boolean) => boolean)) => void] {
  const enabled = useSyncExternalStore(
    (listener) => {
      syncListeners.add(listener);
      return () => { syncListeners.delete(listener); };
    },
    () => isBackgroundSyncEnabled(syncKey),
    () => false,
  );
  const setEnabled = (next: boolean | ((previous: boolean) => boolean)) => {
    if (syncKey === undefined) return;
    const value = typeof next === "function" ? next(isBackgroundSyncEnabled(syncKey)) : next;
    setBackgroundSyncEnabled(syncKey, value);
  };
  return [enabled, setEnabled];
}

/** Test hook: wipe remembered background sync flags and comparison caches. */
export function resetComparisonStore(): void {
  for (const state of scopes.values()) {
    state.controller.abort();
    state.indexController?.abort();
  }
  scopes.clear();
  scopeListeners.clear();
  backgroundSyncEnabled.clear();
  notifySync();
}
