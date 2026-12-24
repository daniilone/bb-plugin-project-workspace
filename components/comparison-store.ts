import { useSyncExternalStore } from "react";
import type { IndexEntry } from "../lib/comparison-index-contract";
import type { ComparisonProgress, ComparisonStatus } from "./compare-files";

export interface MappingSnapshotState {
  local: Map<string, IndexEntry>;
  remote: Map<string, IndexEntry>;
  localComplete: Set<string>;
  remoteComplete: Set<string>;
  localListed: Set<string>;
  remoteListed: Set<string>;
  scannedAt: Map<string, number>;
}

export interface ComparisonScopeSnapshot {
  results: ReadonlyMap<string, ComparisonStatus>;
  checkingAll: boolean;
  indexing: boolean;
  backgroundProgress: ComparisonProgress | null;
  manualProgress: ComparisonProgress | null;
  indexError: string | null;
}

export interface ComparisonScopeState {
  results: ReadonlyMap<string, ComparisonStatus>;
  snapshots: Map<string, MappingSnapshotState>;
  indexed: boolean;
  checkingAll: boolean;
  indexing: boolean;
  backgroundProgress: ComparisonProgress | null;
  manualProgress: ComparisonProgress | null;
  indexError: string | null;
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
  indexError: null,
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

export function createMappingSnapshotState(): MappingSnapshotState {
  return {
    local: new Map(),
    remote: new Map(),
    localComplete: new Set(),
    remoteComplete: new Set(),
    localListed: new Set(),
    remoteListed: new Set(),
    scannedAt: new Map(),
  };
}

export function getOrCreateMappingSnapshot(state: ComparisonScopeState, mappingId: string): MappingSnapshotState {
  let snapshot = state.snapshots.get(mappingId);
  if (snapshot === undefined) {
    snapshot = createMappingSnapshotState();
    state.snapshots.set(mappingId, snapshot);
  }
  return snapshot;
}

function isUnderPrefix(path: string, prefix: string): boolean {
  if (!path) return false;
  if (!prefix) return true;
  return path.startsWith(prefix + "/");
}

function isDirectChild(path: string, prefix: string): boolean {
  if (!path) return false;
  if (!prefix) return !path.includes("/");
  if (!path.startsWith(prefix + "/")) return false;
  return !path.slice(prefix.length + 1).includes("/");
}

/**
 * Incrementally merge fresh entries for a prefix into one side of a unified snapshot.
 * Only writes entries whose kind, size, or mtimeMs changed (or that are new), and
 * removes deleted entries when the scan for this prefix is complete.
 */
export function mergeSnapshotSubtree(
  entries: Map<string, IndexEntry>,
  completeSet: Set<string>,
  listedSet: Set<string>,
  prefix: string,
  incoming: readonly IndexEntry[],
  options: { recursive: boolean; complete: boolean },
): boolean {
  const seen = new Set<string>();
  let changed = false;
  if (prefix !== "") {
    const existingDir = entries.get(prefix);
    if (!existingDir || existingDir.kind !== "dir") {
      entries.set(prefix, { path: prefix, kind: "dir", size: 0, mtimeMs: null });
      changed = true;
    }
  }
  for (const entry of incoming) {
    seen.add(entry.path);
    const prev = entries.get(entry.path);
    if (!prev || prev.kind !== entry.kind || prev.size !== entry.size || prev.mtimeMs !== entry.mtimeMs) {
      entries.set(entry.path, entry);
      changed = true;
    }
  }
  if (options.complete) {
    if (options.recursive) {
      for (const existingPath of [...entries.keys()]) {
        if (isUnderPrefix(existingPath, prefix) && !seen.has(existingPath)) {
          entries.delete(existingPath);
          changed = true;
        }
      }
      if (!completeSet.has(prefix)) {
        completeSet.add(prefix);
        changed = true;
      }
    } else {
      const removedDirs: string[] = [];
      for (const existingPath of [...entries.keys()]) {
        if (isDirectChild(existingPath, prefix) && !seen.has(existingPath)) {
          const prev = entries.get(existingPath);
          entries.delete(existingPath);
          changed = true;
          if (prev?.kind === "dir") removedDirs.push(existingPath);
        }
      }
      for (const dir of removedDirs) {
        for (const existingPath of [...entries.keys()]) {
          if (isUnderPrefix(existingPath, dir)) entries.delete(existingPath);
        }
        for (const p of [...completeSet]) {
          if (p === dir || isUnderPrefix(p, dir)) completeSet.delete(p);
        }
        for (const p of [...listedSet]) {
          if (p === dir || isUnderPrefix(p, dir)) listedSet.delete(p);
        }
      }
    }
    if (!listedSet.has(prefix)) {
      listedSet.add(prefix);
      changed = true;
    }
  } else if (options.recursive && completeSet.has(prefix)) {
    completeSet.delete(prefix);
    changed = true;
  }
  return changed;
}

export function createComparisonScopeState(): ComparisonScopeState {
  return {
    results: emptyResults,
    snapshots: new Map(),
    indexed: false,
    checkingAll: false,
    indexing: false,
    backgroundProgress: null,
    manualProgress: null,
    indexError: null,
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
    indexError: state.indexError,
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
