import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { FolderMapping, FsEntry } from "../contract";
import type { IndexEntry, TreeSnapshot } from "../lib/comparison-index-contract";
import {
  createComparisonScopeState,
  getComparisonScopeSnapshot,
  getOrCreateComparisonScope,
  getOrCreateMappingSnapshot,
  mergeSnapshotSubtree,
  subscribeComparisonScope,
  updateComparisonScope,
  type ComparisonScopeSnapshot,
  type ComparisonScopeState,
  type MappingSnapshotState,
} from "./comparison-store";
import { listLocalDirectory, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { mappingPath, mappingRelative } from "./project-folders";
import { baseName, errorMessage, joinRel, parentRel } from "./utils";

export type ComparisonStatus = "same" | "changed" | "local" | "server" | "pending" | "unknown" | "excluded";
export interface ComparisonProgress {
  completed: number;
  total: number;
  label: string;
}
export const comparisonLabels: Record<ComparisonStatus, string> = {
  same: "Same size",
  changed: "Different",
  local: "Local only",
  server: "Server only",
  pending: "Checking…",
  unknown: "Unverified",
  excluded: "Excluded from comparison",
};
export const comparisonColors: Record<Exclude<ComparisonStatus, "excluded">, string> = {
  same: "bg-emerald-500",
  changed: "bg-amber-400",
  local: "bg-red-500",
  server: "bg-red-500",
  pending: "bg-muted-foreground/40",
  unknown: "bg-muted-foreground/40",
};

export type RemoteListing = { entries: FsEntry[]; truncated: boolean };
export type ReadRemoteFolder = (path: string) => Promise<RemoteListing>;
export type MappingMatch = { mapping: RepositoryMapping; relative: string };
export type VisibleComparisonEntry = { path: string; file: boolean };
const noResults: ReadonlyMap<string, ComparisonStatus> = new Map();

type RepositoryMapping = FolderMapping & { checkoutLocalRoot?: string; checkoutRemoteRoot?: string };

export function matchMapping(mappings: readonly RepositoryMapping[], side: "local" | "remote", path: string): MappingMatch | undefined {
  let best: MappingMatch | undefined;
  let longest = -1;
  for (const mapping of mappings) {
    const root = side === "local" ? mapping.localRoot : mapping.remoteRoot;
    const checkoutRoot = side === "local" ? mapping.checkoutLocalRoot : mapping.checkoutRemoteRoot;
    if (root === undefined) continue;
    const specificity = (checkoutRoot ?? root).length;
    if (specificity <= longest) continue;
    const relative = mappingRelative(root, path);
    if (relative !== null) {
      best = { mapping, relative };
      longest = specificity;
    }
  }
  return best;
}

export function mappingsInRepository(mappings: readonly FolderMapping[], prefix: string): readonly RepositoryMapping[] {
  if (prefix === "") return mappings;
  return mappings.flatMap((mapping): RepositoryMapping[] => {
    if (mapping.localRoot === undefined) return [mapping];
    const localRoot = mappingRelative(prefix, mapping.localRoot);
    if (localRoot !== null) return [{ ...mapping, localRoot, checkoutLocalRoot: mapping.localRoot }];

    const serverOnly = { ...mapping, localRoot: undefined };
    const remotePrefix = mappingRelative(mapping.localRoot, prefix);
    if (remotePrefix === null) return [serverOnly];
    const scopedRules = (paths: readonly string[] = []) => paths.flatMap((path) => {
      const relative = mappingRelative(remotePrefix, path);
      return relative === null ? [] : [relative];
    });
    const comparisonExcludes = new Set(scopedRules(mapping.comparisonExcludes));
    if (isExcluded({ mapping, relative: remotePrefix })) comparisonExcludes.add("");
    // Keep the rest of this server folder mapped for remote-only operations.
    return [{
      ...mapping,
      localRoot: "",
      remoteRoot: mappingPath(mapping.remoteRoot, remotePrefix),
      checkoutLocalRoot: mapping.localRoot,
      checkoutRemoteRoot: mapping.remoteRoot,
      comparisonExcludes: [...comparisonExcludes],
      comparisonIncludes: scopedRules(mapping.comparisonIncludes),
    }, serverOnly];
  });
}

export function isExcluded({ mapping, relative }: MappingMatch): boolean {
  const nearest = (paths: readonly string[]) => paths.reduce((length, path) =>
    mappingRelative(path, relative) === null ? length : Math.max(length, path.length), -1);
  return nearest(mapping.comparisonExcludes ?? []) > nearest(mapping.comparisonIncludes ?? []);
}

function isExcludedFromIndex(match: MappingMatch, mappings: readonly FolderMapping[]): boolean {
  if (isExcluded(match)) return true;
  const { mapping, relative } = match;
  const remote = matchMapping(mappings, "remote", mappingPath(mapping.remoteRoot, relative));
  const local = mapping.localRoot === undefined ? undefined
    : matchMapping(mappings, "local", mappingPath(mapping.localRoot, relative));
  return (remote !== undefined && isExcluded(remote)) || (local !== undefined && isExcluded(local));
}

export function setComparisonExcluded(mapping: FolderMapping, relative: string, excluded: boolean): FolderMapping {
  const comparisonExcludes = (mapping.comparisonExcludes ?? []).filter((path) => path !== relative);
  const comparisonIncludes = (mapping.comparisonIncludes ?? []).filter((path) =>
    path !== relative && (!excluded || mappingRelative(relative, path) === null));
  const next = { ...mapping, comparisonExcludes, comparisonIncludes };
  if (isExcluded({ mapping: next, relative }) !== excluded) {
    (excluded ? comparisonExcludes : comparisonIncludes).push(relative);
  }
  return next;
}

function comparisonKey(match: MappingMatch): string {
  return JSON.stringify([match.mapping.id, match.relative]);
}

/** Compare index entries using mapping-relative paths. */
export function diffSnapshots(local: TreeSnapshot, remote: TreeSnapshot, mapping: FolderMapping, mappings: readonly FolderMapping[]): Map<string, ComparisonStatus> {
  const left = new Map(local.entries.map((entry) => [entry.path, entry]));
  const right = new Map(remote.entries.map((entry) => [entry.path, entry]));
  const paths = new Set([...left.keys(), ...right.keys(), ""]);
  for (const path of [...paths]) {
    let parent = path;
    while (parent !== "") { parent = parentRel(parent); paths.add(parent); }
  }
  const result = new Map<string, ComparisonStatus>();
  const descendants = new Map<string, { different: boolean; unknown: boolean }>();
  for (const path of [...paths].sort((a, b) => b.split("/").length - a.split("/").length || b.length - a.length)) {
    const match = { mapping, relative: path };
    const l = left.get(path), r = right.get(path);
    let status: ComparisonStatus;
    if (isExcludedFromIndex(match, mappings)) status = "excluded";
    else if (path === "" || l?.kind === "dir" || r?.kind === "dir") {
      const children = descendants.get(path);
      if (l && r && l.kind !== r.kind) status = "changed";
      else if (children?.different) status = "changed";
      else if (!local.complete || !remote.complete || children?.unknown) status = "unknown";
      else if (path !== "" && (!l || !r)) status = l ? "local" : "server";
      else status = "same";
    } else if (!l) status = !local.complete ? "unknown" : "server";
    else if (!r) status = !remote.complete ? "unknown" : "local";
    else status = l.kind === r.kind && l.size === r.size ? "same" : "changed";
    result.set(path, status);
    if (path) {
      const child = descendants.get(path);
      const parent = parentRel(path);
      const aggregate = descendants.get(parent) ?? { different: false, unknown: false };
      aggregate.different ||= !!child?.different || status === "changed" || status === "local" || status === "server";
      aggregate.unknown ||= !!child?.unknown || status === "unknown";
      descendants.set(parent, aggregate);
    }
  }
  return result;
}

function limitReads(max: number) {
  const queued: (() => void)[] = [];
  let inFlight = 0;
  return async <T>(operation: () => Promise<T>): Promise<T> => {
    if (inFlight >= max) await new Promise<void>((resolve) => queued.push(resolve));
    else inFlight++;
    try {
      return await operation();
    } finally {
      const next = queued.shift();
      if (next) next();
      else inFlight--;
    }
  };
}

function createComparison(
  localRoot: LocalFolderHandle,
  mappings: readonly FolderMapping[],
  remoteRead: ReadRemoteFolder,
  signal: AbortSignal,
  run: ReturnType<typeof limitReads>,
  snapshots?: Map<string, MappingSnapshotState>,
) {
  function memo<T>(read: (directory: MappingMatch) => Promise<T>) {
    const reads = new Map<string, Promise<T>>();
    return (directory: MappingMatch) => {
      const key = comparisonKey(directory);
      let result = reads.get(key);
      if (result === undefined) {
        result = run(() => {
          signal.throwIfAborted();
          return read(directory);
        });
        reads.set(key, result);
      }
      return result;
    };
  }

  const excluded = (match: MappingMatch) => isExcludedFromIndex(match, mappings);
  function index<T>(directory: MappingMatch, entries: T[], name: (entry: T) => string) {
    const indexed = new Map<string, T>();
    const skipped = new Set<string>();
    for (const entry of entries) {
      const key = name(entry);
      if (excluded({ mapping: directory.mapping, relative: joinRel(directory.relative, key) })) skipped.add(key);
      else indexed.set(key, entry);
    }
    const includes = (directory.mapping.comparisonIncludes ?? []).filter((path) => {
      const descendant = mappingRelative(directory.relative, path);
      if (descendant === null) return false;
      const separator = descendant.indexOf("/");
      return separator !== -1 && skipped.has(descendant.slice(0, separator));
    });
    return { entries: indexed, includes };
  }

  const localDirectory = memo(async (match) => {
    const directory = await lookupLocalDirectory(localRoot, mappingPath(match.mapping.localRoot ?? "", match.relative));
    if (directory === null) return null;
    const listed = await listLocalDirectory(directory);
    if (snapshots) {
      let snap = snapshots.get(match.mapping.id);
      if (!snap) {
        snap = {
          local: new Map(),
          remote: new Map(),
          localComplete: new Set(),
          remoteComplete: new Set(),
          localListed: new Set(),
          remoteListed: new Set(),
          scannedAt: new Map(),
        };
        snapshots.set(match.mapping.id, snap);
      }
      const levelEntries: IndexEntry[] = [];
      for (const item of listed) {
        const path = joinRel(match.relative, item.handle.name);
        if (item.kind === "directory") levelEntries.push({ path, kind: "dir", size: 0, mtimeMs: null });
        else {
          let size = item.handle.size;
          let mtimeMs: number | null = null;
          if (size === undefined) {
            const file = await item.handle.getFile();
            size = file.size;
            mtimeMs = Number.isFinite(file.lastModified) ? file.lastModified : null;
          }
          levelEntries.push({ path, kind: "file", size, mtimeMs });
        }
      }
      mergeSnapshotSubtree(snap.local, snap.localComplete, snap.localListed, match.relative, levelEntries, { recursive: false, complete: true });
    }
    return index(match, listed, (entry) => entry.handle.name);
  });
  const remoteDirectory = memo(async (match) => {
    try {
      const result = await remoteRead(mappingPath(match.mapping.remoteRoot, match.relative));
      if (snapshots) {
        let snap = snapshots.get(match.mapping.id);
        if (!snap) {
          snap = {
            local: new Map(),
            remote: new Map(),
            localComplete: new Set(),
            remoteComplete: new Set(),
            localListed: new Set(),
            remoteListed: new Set(),
            scannedAt: new Map(),
          };
          snapshots.set(match.mapping.id, snap);
        }
        mergeSnapshotSubtree(
          snap.remote, snap.remoteComplete, snap.remoteListed,
          match.relative, toRemoteLevelEntries(match.relative, result.entries),
          { recursive: false, complete: !result.truncated },
        );
      }
      return { ...index(match, result.entries, (entry) => entry.name), truncated: result.truncated };
    } catch (cause) {
      if (errorMessage(cause).endsWith(": not found")) return null;
      throw cause;
    }
  });
  const difference = new Map<string, Promise<ComparisonStatus>>();

  async function compareDirectory(match: MappingMatch): Promise<ComparisonStatus> {
    const [local, remote] = await Promise.all([localDirectory(match), remoteDirectory(match)]);
    if (local === null && remote === null) return "unknown";
    if (local === null || remote === null) return local === null ? "server" : "local";

    let incomplete = remote.truncated;
    const names = [...new Set([...remote.entries.keys(), ...local.entries.keys()])];
    const quick: string[] = [];
    const subdirectories: string[] = [];
    for (const name of names) {
      const relative = joinRel(match.relative, name);
      if (local.entries.get(name)?.kind === "directory" && remote.entries.get(name)?.kind === "dir") {
        subdirectories.push(relative);
      } else {
        quick.push(relative);
      }
    }
    for (const relative of new Set([...quick, ...subdirectories, ...local.includes, ...remote.includes])) {
      if (signal.aborted) return "unknown";
      const status = await compare({ mapping: match.mapping, relative });
      if (status === "local" || status === "server" || status === "changed") return "changed";
      if (status !== "same" && status !== "excluded") incomplete = true;
    }
    return incomplete ? "unknown" : "same";
  }

  async function check(match: MappingMatch): Promise<ComparisonStatus> {
    if (match.relative === "") return compareDirectory(match);

    const parent = { mapping: match.mapping, relative: parentRel(match.relative) };
    const [localParent, remoteParent] = await Promise.all([localDirectory(parent), remoteDirectory(parent)]);
    const name = baseName(match.relative);
    const local = localParent?.entries.get(name);
    const remote = remoteParent?.entries.get(name);
    if (local === undefined) return remote === undefined ? "unknown" : "server";
    if (remote === undefined) return remoteParent?.truncated ? "unknown" : "local";
    if (local.kind === "directory" && remote.kind === "dir") return compareDirectory(match);
    if (local.kind === "file" && remote.kind === "file") {
      const localSize = local.handle.size ?? await run(async () => {
        signal.throwIfAborted();
        return (await local.handle.getFile()).size;
      });
      return localSize === remote.size ? "same" : "changed";
    }
    return remote.kind === "dir" || remote.kind === "file" ? "changed" : "unknown";
  }

  function compare(match: MappingMatch): Promise<ComparisonStatus> {
    const key = comparisonKey(match);
    let result = difference.get(key);
    if (result === undefined) {
      result = excluded(match) ? Promise.resolve("excluded") : check(match).catch(() => "unknown" as const);
      difference.set(key, result);
    }
    return result;
  }

  return compare;
}

function isCovered(completeSet: ReadonlySet<string>, path: string): boolean {
  if (completeSet.has("") || completeSet.has(path)) return true;
  let current = path;
  while (current !== "") {
    current = parentRel(current);
    if (completeSet.has(current)) return true;
  }
  return false;
}

function isParentKnown(listedSet: ReadonlySet<string>, completeSet: ReadonlySet<string>, path: string): boolean {
  const parent = path === "" ? "" : parentRel(path);
  return listedSet.has(parent) || isCovered(completeSet, parent);
}

/** Compare unified per-mapping snapshots supporting progressive subtree completeness. */
export function diffUnifiedSnapshot(
  snapshot: MappingSnapshotState,
  mapping: FolderMapping,
  mappings: readonly FolderMapping[],
): Map<string, ComparisonStatus> {
  const paths = new Set([...snapshot.local.keys(), ...snapshot.remote.keys(), ""]);
  for (const path of [...paths]) {
    let parent = path;
    while (parent !== "") { parent = parentRel(parent); paths.add(parent); }
  }
  const result = new Map<string, ComparisonStatus>();
  const descendants = new Map<string, { different: boolean; unknown: boolean }>();
  for (const path of [...paths].sort((a, b) => b.split("/").length - a.split("/").length || b.length - a.length)) {
    const match = { mapping, relative: path };
    const l = snapshot.local.get(path), r = snapshot.remote.get(path);
    let status: ComparisonStatus;
    const isDir = path === "" || l?.kind === "dir" || r?.kind === "dir" || descendants.has(path)
      || snapshot.localListed.has(path) || snapshot.remoteListed.has(path)
      || snapshot.localComplete.has(path) || snapshot.remoteComplete.has(path);
    if (isExcludedFromIndex(match, mappings)) status = "excluded";
    else if (isDir) {
      const children = descendants.get(path);
      if (l && r && l.kind !== r.kind) status = "changed";
      else if (path !== "" && !l && r) status = isParentKnown(snapshot.localListed, snapshot.localComplete, path) ? "server" : "unknown";
      else if (path !== "" && l && !r) status = isParentKnown(snapshot.remoteListed, snapshot.remoteComplete, path) ? "local" : "unknown";
      else if (children?.different) status = "changed";
      else {
        const localKnown = isCovered(snapshot.localComplete, path) || snapshot.localListed.has(path);
        const remoteKnown = isCovered(snapshot.remoteComplete, path) || snapshot.remoteListed.has(path);
        status = (!localKnown || !remoteKnown || children?.unknown) ? "unknown" : "same";
      }
    } else if (!l) status = isParentKnown(snapshot.localListed, snapshot.localComplete, path) ? "server" : "unknown";
    else if (!r) status = isParentKnown(snapshot.remoteListed, snapshot.remoteComplete, path) ? "local" : "unknown";
    else status = l.kind === r.kind && l.size === r.size ? "same" : "changed";
    result.set(path, status);
    if (path) {
      const child = descendants.get(path);
      const parent = parentRel(path);
      const aggregate = descendants.get(parent) ?? { different: false, unknown: false };
      aggregate.different ||= !!child?.different || status === "changed" || status === "local" || status === "server";
      aggregate.unknown ||= !!child?.unknown || status === "unknown";
      descendants.set(parent, aggregate);
    }
  }
  return result;
}

function prefixEntries(prefix: string, entries: readonly IndexEntry[]): IndexEntry[] {
  if (!prefix) return [...entries];
  return entries.map((entry) => ({ ...entry, path: joinRel(prefix, entry.path) }));
}

function hasIncludedDescendant(mapping: FolderMapping, relative: string): boolean {
  return (mapping.comparisonIncludes ?? []).some((inc) => {
    const desc = mappingRelative(relative, inc);
    return desc !== null && desc !== "";
  });
}

async function listLocalLevelEntries(
  localRoot: LocalFolderHandle,
  mapping: FolderMapping,
  prefix: string,
  signal: AbortSignal,
): Promise<IndexEntry[] | null> {
  signal.throwIfAborted();
  const directory = await lookupLocalDirectory(localRoot, mappingPath(mapping.localRoot ?? "", prefix));
  if (directory === null) return null;
  const listed = await listLocalDirectory(directory);
  const result: IndexEntry[] = [];
  for (const item of listed) {
    signal.throwIfAborted();
    const path = joinRel(prefix, item.handle.name);
    if (item.kind === "directory") {
      result.push({ path, kind: "dir", size: 0, mtimeMs: null });
    } else {
      let size = item.handle.size;
      let mtimeMs: number | null = null;
      if (size === undefined) {
        const file = await item.handle.getFile();
        size = file.size;
        mtimeMs = Number.isFinite(file.lastModified) ? file.lastModified : null;
      }
      result.push({ path, kind: "file", size, mtimeMs });
    }
  }
  return result;
}

function toRemoteLevelEntries(prefix: string, entries: readonly FsEntry[]): IndexEntry[] {
  const result: IndexEntry[] = [];
  for (const entry of entries) {
    if (entry.kind !== "file" && entry.kind !== "dir") continue;
    result.push({
      path: joinRel(prefix, entry.name),
      kind: entry.kind,
      size: entry.kind === "dir" ? 0 : entry.size,
      mtimeMs: entry.mtimeMs,
    });
  }
  return result;
}

function stageProgressLabel(localDone: number, remoteDone: number, totalTargets: number): string {
  if (localDone >= totalTargets && remoteDone >= totalTargets) return "Comparing…";
  if (localDone >= totalTargets) return "Scanning server…";
  if (remoteDone >= totalTargets) return "Scanning local…";
  return "Scanning local & server…";
}

export function useMappedComparison({
  cacheKey, mount, localRoot, localEntries, remoteEntries, mappings, remoteRead, refreshVersion, active, indexLocal, indexRemote,
}: {
  cacheKey?: string;
  mount: string | undefined;
  localRoot: LocalFolderHandle | null;
  localEntries: readonly VisibleComparisonEntry[];
  remoteEntries: readonly VisibleComparisonEntry[];
  mappings: readonly FolderMapping[];
  remoteRead: ReadRemoteFolder;
  refreshVersion: number;
  active: boolean;
  indexLocal?: (mapping: FolderMapping, subpath?: string) => Promise<TreeSnapshot>;
  indexRemote?: (mapping: FolderMapping, force?: boolean, subpath?: string) => Promise<TreeSnapshot>;
}) {
  const scope = useMemo(() => ({ cacheKey, mount, localRoot, mappings, remoteRead }), [cacheKey, mount, localRoot, mappings, remoteRead]);
  const persistent = cacheKey !== undefined;
  const externalSnapshot = useSyncExternalStore(
    useCallback((listener) => subscribeComparisonScope(cacheKey, listener), [cacheKey]),
    () => getComparisonScopeSnapshot(cacheKey),
    () => getComparisonScopeSnapshot(undefined),
  );
  const [localState, setLocalState] = useState<{ scope: typeof scope; snapshot: ComparisonScopeSnapshot }>();
  const snapshot = persistent
    ? externalSnapshot
    : (localState?.scope === scope ? localState.snapshot : {
      results: noResults,
      checkingAll: false,
      indexing: false,
      backgroundProgress: null,
      manualProgress: null,
      indexError: null,
    });
  const { results, checkingAll, indexing, backgroundProgress, manualProgress, indexError } = snapshot;

  const session = useRef<{
    scope: typeof scope;
    state: ComparisonScopeState;
    run: ReturnType<typeof limitReads>;
  } | null>(null);

  if (session.current?.scope !== scope) {
    const state = persistent ? getOrCreateComparisonScope(cacheKey) : createComparisonScopeState();
    session.current = { scope, state, run: limitReads(4) };
  }

  const commitState = useCallback((
    current: { scope: typeof scope; state: ComparisonScopeState },
    mutate: (state: ComparisonScopeState) => void,
  ) => {
    updateComparisonScope(current.state, current.scope.cacheKey, mutate);
    if (current.scope.cacheKey === undefined && session.current === current) {
      setLocalState({ scope: current.scope, snapshot: current.state.snapshot });
    }
  }, []);

  useEffect(() => {
    const current = session.current;
    if (!current || persistent) return;
    setLocalState({ scope: current.scope, snapshot: current.state.snapshot });
    return () => {
      current.state.controller.abort();
      current.state.indexController?.abort();
      current.state.indexController = null;
    };
  }, [scope, persistent]);

  const indexingEnabled = Boolean(indexLocal && indexRemote);
  const previousIndexing = useRef<{ cacheKey?: string; enabled: boolean }>({ cacheKey, enabled: indexingEnabled });
  useEffect(() => {
    const prev = previousIndexing.current;
    previousIndexing.current = { cacheKey, enabled: indexingEnabled };
    if (indexingEnabled) return;
    // Only abort indexing when it was disabled for the same scope (or in ephemeral mode),
    // not when switching to a different project cacheKey.
    if (persistent && prev.cacheKey !== cacheKey) return;
    const current = session.current;
    if (!current) return;
    current.state.indexController?.abort();
    current.state.indexController = null;
    commitState(current, (state) => {
      state.backgroundCount = 0;
      state.indexing = false;
      state.backgroundProgress = null;
    });
  }, [cacheKey, indexingEnabled, persistent, commitState]);

  const statuses = useMemo(() => {
    const visible = { local: new Map<string, ComparisonStatus>(), remote: new Map<string, ComparisonStatus>() };
    for (const side of ["local", "remote"] as const) {
      for (const { path } of side === "local" ? localEntries : remoteEntries) {
        const match = matchMapping(mappings, side, path);
        if (match === undefined) continue;
        if (isExcludedFromIndex(match, mappings)) visible[side].set(path, "excluded");
        else if (match.mapping.localRoot !== undefined) visible[side].set(path, results.get(comparisonKey(match)) ?? "unknown");
      }
    }
    return visible;
  }, [localEntries, remoteEntries, mappings, results]);

  const check = useCallback(async (matches: readonly MappingMatch[], all: boolean) => {
    const current = session.current;
    if (matches.length === 0 || current?.scope !== scope || localRoot === null || mount === undefined || (all && current.state.checkingAll)) return;
    const { state, run } = current;
    const { controller, latest } = state;
    const version = ++state.sequence;
    const pending = new Set(matches.map(comparisonKey));
    for (const key of pending) latest.set(key, version);
    const total = matches.length;
    let completed = 0;
    commitState(current, (target) => {
      const next = new Map(target.results);
      for (const key of pending) if (all || !next.has(key)) next.set(key, "pending");
      target.results = next;
      if (all) {
        target.manualCount += 1;
        target.checkingAll = true;
        target.manualProgress = { completed: 0, total, label: "Checking folders & files…" };
      }
    });

    const compare = createComparison(localRoot, mappings, remoteRead, controller.signal, run, state.snapshots);
    try {
      await Promise.all(matches.map(async (match) => {
        const key = comparisonKey(match);
        const status = await compare(match);
        completed += 1;
        if (controller.signal.aborted) return;
        commitState(current, (target) => {
          if ((latest.get(key) ?? 0) <= version) {
            latest.set(key, version);
            const next = new Map(target.results);
            const snap = target.snapshots.get(match.mapping.id);
            if (snap) {
              const diff = diffUnifiedSnapshot(snap, match.mapping, mappings);
              for (const [relative, diffStatus] of diff) {
                const diffKey = comparisonKey({ mapping: match.mapping, relative });
                if (diffStatus !== "unknown" || !next.has(diffKey)) next.set(diffKey, diffStatus);
              }
            }
            next.set(key, status);
            target.results = next;
          }
          if (all && target.checkingAll) {
            target.manualProgress = { completed, total, label: "Checking folders & files…" };
          }
        });
      }));
    } finally {
      if (all) {
        commitState(current, (target) => {
          target.manualCount = Math.max(0, target.manualCount - 1);
          if (target.manualCount === 0) {
            target.checkingAll = false;
            target.manualProgress = null;
          }
        });
      }
    }
  }, [scope, localRoot, mappings, mount, remoteRead, commitState]);

  const visibleMatches = useMemo(() => {
    const matches = new Map<string, { match: MappingMatch; file: boolean }>();
    for (const side of ["local", "remote"] as const) {
      for (const { path, file } of side === "local" ? localEntries : remoteEntries) {
        const match = matchMapping(mappings, side, path);
        if (match?.mapping.localRoot === undefined || isExcludedFromIndex(match, mappings)) continue;
        const key = comparisonKey(match);
        matches.set(key, { match, file: file || matches.get(key)?.file === true });
      }
    }
    return [...matches.values()];
  }, [localEntries, remoteEntries, mappings]);

  const syncDirectoryLevel = useCallback(async (mapping: FolderMapping, dir: string) => {
    const current = session.current;
    if (!current || current.scope !== scope || localRoot === null || mount === undefined) return;
    const { state } = current;
    const signal = state.controller.signal;
    const snapshot = getOrCreateMappingSnapshot(state, mapping.id);
    snapshot.scannedAt.set(dir, Date.now());
    try {
      const [localDirEntries, remoteListing] = await Promise.all([
        listLocalLevelEntries(localRoot, mapping, dir, signal).catch(() => null),
        remoteRead(mappingPath(mapping.remoteRoot, dir)).catch(() => null),
      ]);
      if (signal.aborted) return;
      let changed = false;
      if (localDirEntries !== null) {
        changed = mergeSnapshotSubtree(
          snapshot.local, snapshot.localComplete, snapshot.localListed,
          dir, localDirEntries, { recursive: false, complete: true },
        ) || changed;
      }
      if (remoteListing !== null) {
        changed = mergeSnapshotSubtree(
          snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
          dir, toRemoteLevelEntries(dir, remoteListing.entries), { recursive: false, complete: !remoteListing.truncated },
        ) || changed;
      }
      if (changed || state.results.size === 0) {
        const diff = diffUnifiedSnapshot(snapshot, mapping, mappings);
        commitState(current, (target) => {
          const next = new Map(target.results);
          for (const [relative, status] of diff) {
            const key = comparisonKey({ mapping, relative });
            if (status !== "unknown" || !next.has(key)) next.set(key, status);
          }
          target.results = next;
        });
      }
    } catch {
      // Ignore transient directory listing failures.
    }
  }, [scope, localRoot, mount, remoteRead, mappings, commitState]);

  useEffect(() => {
    if (!active || (indexLocal && indexRemote) || localRoot === null || mount === undefined) return;
    const rootMappings = new Map<string, FolderMapping>();
    for (const { match, file } of visibleMatches) {
      if (!file || parentRel(match.relative) !== "") continue;
      if (!rootMappings.has(match.mapping.id)) rootMappings.set(match.mapping.id, match.mapping);
    }
    for (const mapping of rootMappings.values()) {
      void syncDirectoryLevel(mapping, "");
    }
  }, [active, localRoot, mount, visibleMatches, indexLocal, indexRemote, syncDirectoryLevel]);

  const applyMappingDiff = useCallback((
    current: { scope: typeof scope; state: ComparisonScopeState },
    mapping: FolderMapping,
    snapshot: MappingSnapshotState,
    selection?: ReadonlySet<string>,
    markIndexed = false,
  ) => {
    const diff = diffUnifiedSnapshot(snapshot, mapping, mappings);
    commitState(current, (target) => {
      const next = new Map(target.results);
      if (selection) {
        for (const relative of selection) next.delete(comparisonKey({ mapping, relative }));
      } else {
        for (const key of next.keys()) {
          try { if (JSON.parse(key)[0] === mapping.id) next.delete(key); } catch { /* ignore */ }
        }
      }
      for (const [relative, status] of diff) {
        if (!selection || selection.has(relative)) next.set(comparisonKey({ mapping, relative }), status);
      }
      target.results = next;
      if (markIndexed) target.indexed = true;
    });
  }, [mappings, commitState]);

  const refreshSubtree = useCallback(async (mapping: FolderMapping, subpath: string, force = true) => {
    const current = session.current;
    if (!current || current.scope !== scope || !indexLocal || !indexRemote || !mount) return;
    const { state } = current;
    if (!state.indexController || state.indexController.signal.aborted) state.indexController = new AbortController();
    const activeIndexSignal = state.indexController.signal;
    const snapshot = getOrCreateMappingSnapshot(state, mapping.id);
    snapshot.scannedAt.set(subpath, Date.now());
    try {
      const [local, remote] = await Promise.all([
        indexLocal(mapping, subpath),
        indexRemote(mapping, force, subpath),
      ]);
      if (state.controller.signal.aborted || activeIndexSignal.aborted) return;
      if (local.error || remote.error) return;
      const localChanged = mergeSnapshotSubtree(
        snapshot.local, snapshot.localComplete, snapshot.localListed,
        subpath, prefixEntries(subpath, local.entries), { recursive: true, complete: local.complete },
      );
      const remoteChanged = mergeSnapshotSubtree(
        snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
        subpath, prefixEntries(subpath, remote.entries), { recursive: true, complete: remote.complete },
      );
      if (localChanged || remoteChanged || state.results.size === 0) {
        applyMappingDiff(current, mapping, snapshot);
      }
    } catch {
      // Keep existing snapshot results if a subfolder refresh fails.
    }
  }, [scope, mount, indexLocal, indexRemote, applyMappingDiff]);

  const refreshIndex = useCallback(async (force = false, selection?: { side: "local" | "remote"; paths: readonly string[] }, all = false) => {
    const current = session.current;
    if (!current || current.scope !== scope || !indexLocal || !indexRemote || !mount || (all && current.state.checkingAll)) return;
    if (!all && !selection && current.state.backgroundCount > 0) return;
    const targets = mappings.filter((mapping) => mapping.localRoot !== undefined && (!selection || selection.paths.some((path) => matchMapping(mappings, selection.side, path)?.mapping.id === mapping.id)));
    if (targets.length === 0) return;
    const { state } = current;
    const version = ++state.sequence;
    if (!state.indexController || state.indexController.signal.aborted) state.indexController = new AbortController();
    const activeIndexSignal = state.indexController.signal;
    const setProgress = (progress: ComparisonProgress) => {
      commitState(current, (target) => {
        if (all) target.manualProgress = progress;
        else target.backgroundProgress = progress;
      });
    };

    const totalStages = targets.length * 2;
    let localDone = 0;
    let remoteDone = 0;
    const updateStageProgress = () => setProgress({
      completed: localDone + remoteDone,
      total: totalStages,
      label: stageProgressLabel(localDone, remoteDone, targets.length),
    });

    commitState(current, (target) => {
      target.indexError = null;
      if (all) {
        target.manualCount += 1;
        target.checkingAll = true;
        target.manualProgress = { completed: 0, total: totalStages, label: stageProgressLabel(0, 0, targets.length) };
      } else {
        target.backgroundCount += 1;
        target.indexing = true;
        target.backgroundProgress = { completed: 0, total: totalStages, label: stageProgressLabel(0, 0, targets.length) };
      }
    });

    try {
      await Promise.all(targets.map(async (mapping) => {
        const marker = `index:${mapping.id}`;
        let pending = state.pendingPaths.get(mapping.id);
        if (!pending) { pending = new Set(); state.pendingPaths.set(mapping.id, pending); }
        if (selection) for (const path of selection.paths) {
          const match = matchMapping(mappings, selection.side, path);
          if (match?.mapping.id === mapping.id) pending.add(match.relative);
        }
        state.latest.set(marker, version);
        const snapshot = getOrCreateMappingSnapshot(state, mapping.id);

        const runFullMappingIndex = async () => {
          const [local, remote] = await Promise.all([
            indexLocal(mapping).then((result) => {
              localDone += 1;
              if (!state.controller.signal.aborted && !activeIndexSignal.aborted) updateStageProgress();
              return result;
            }),
            indexRemote(mapping, force).then((result) => {
              remoteDone += 1;
              if (!state.controller.signal.aborted && !activeIndexSignal.aborted) updateStageProgress();
              return result;
            }),
          ]);
          if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return;
          if (local.error || remote.error) {
            if (state.results.size === 0) throw new Error(local.error ?? remote.error);
            return;
          }
          mergeSnapshotSubtree(
            snapshot.local, snapshot.localComplete, snapshot.localListed,
            "", local.entries, { recursive: true, complete: local.complete },
          );
          mergeSnapshotSubtree(
            snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
            "", remote.entries, { recursive: true, complete: remote.complete },
          );
          snapshot.scannedAt.set("", Date.now());
          const selected = new Set<string>();
          if (selection) for (const path of pending) {
            let relative = path;
            for (;;) { selected.add(relative); if (!relative) break; relative = parentRel(relative); }
          }
          state.pendingPaths.delete(mapping.id);
          applyMappingDiff(current, mapping, snapshot, selection ? selected : undefined, !selection);
        };

        try {
          // Progressive folder-by-folder indexing when we have localRoot and no selective subset:
          // 1) Immediately list root on both sides so root files and one-sided folders color right away.
          // 2) Scan each shared top-level folder and commit its status to the unified snapshot as soon as it finishes.
          if (!selection && localRoot !== null) {
            const [localRootEntries, remoteListing] = await Promise.all([
              listLocalLevelEntries(localRoot, mapping, "", activeIndexSignal).catch(() => null),
              remoteRead(mapping.remoteRoot).catch(() => null),
            ]);
            if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return;
            if (localRootEntries !== null && remoteListing !== null && !remoteListing.truncated) {
              const remoteRootEntries = toRemoteLevelEntries("", remoteListing.entries);
              mergeSnapshotSubtree(
                snapshot.local, snapshot.localComplete, snapshot.localListed,
                "", localRootEntries, { recursive: false, complete: true },
              );
              mergeSnapshotSubtree(
                snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
                "", remoteRootEntries, { recursive: false, complete: true },
              );
              applyMappingDiff(current, mapping, snapshot);

              const localDirs = new Set(localRootEntries.filter((e) => e.kind === "dir").map((e) => e.path));
              const remoteDirs = new Set(remoteRootEntries.filter((e) => e.kind === "dir").map((e) => e.path));
              const sharedDirs = [...localDirs].filter((dir) =>
                remoteDirs.has(dir) && (
                  !isExcludedFromIndex({ mapping, relative: dir }, mappings) || hasIncludedDescendant(mapping, dir)
                ),
              );

              if (sharedDirs.length === 0) {
                snapshot.localComplete.add("");
                snapshot.remoteComplete.add("");
                snapshot.scannedAt.set("", Date.now());
                state.pendingPaths.delete(mapping.id);
                applyMappingDiff(current, mapping, snapshot, undefined, true);
                return;
              }

              let completedDirs = 0;
              let totalDirs = sharedDirs.length;
              let allComplete = true;
              const queue = [...sharedDirs];
              const subdivided = new Set<string>();
              setProgress({ completed: 0, total: totalDirs, label: "Scanning folders…" });

              const subdivideDir = async (dir: string): Promise<boolean> => {
                if (subdivided.has(dir) || dir.split("/").length >= 8) return false;
                subdivided.add(dir);
                const [localDirEntries, remoteDirListing] = await Promise.all([
                  listLocalLevelEntries(localRoot, mapping, dir, activeIndexSignal).catch(() => null),
                  remoteRead(mappingPath(mapping.remoteRoot, dir)).catch(() => null),
                ]);
                if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return true;
                if (localDirEntries === null || remoteDirListing === null || remoteDirListing.truncated) return false;
                const remoteDirEntries = toRemoteLevelEntries(dir, remoteDirListing.entries);
                mergeSnapshotSubtree(
                  snapshot.local, snapshot.localComplete, snapshot.localListed,
                  dir, localDirEntries, { recursive: false, complete: true },
                );
                mergeSnapshotSubtree(
                  snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
                  dir, remoteDirEntries, { recursive: false, complete: true },
                );
                applyMappingDiff(current, mapping, snapshot);
                const childLocalDirs = new Set(localDirEntries.filter((e) => e.kind === "dir").map((e) => e.path));
                const childRemoteDirs = new Set(remoteDirEntries.filter((e) => e.kind === "dir").map((e) => e.path));
                const childSharedDirs = [...childLocalDirs].filter((child) =>
                  childRemoteDirs.has(child) && (
                    !isExcludedFromIndex({ mapping, relative: child }, mappings) || hasIncludedDescendant(mapping, child)
                  ),
                );
                if (childSharedDirs.length === 0) {
                  snapshot.localComplete.add(dir);
                  snapshot.remoteComplete.add(dir);
                  snapshot.scannedAt.set(dir, Date.now());
                  applyMappingDiff(current, mapping, snapshot);
                  return true;
                }
                queue.unshift(...childSharedDirs);
                totalDirs += childSharedDirs.length;
                return true;
              };

              const worker = async () => {
                while (queue.length > 0) {
                  if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return;
                  const dir = queue.shift()!;
                  try {
                    const [localSub, remoteSub] = await Promise.all([
                      indexLocal(mapping, dir),
                      indexRemote(mapping, force, dir),
                    ]);
                    if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return;
                    if (localSub.error || remoteSub.error) {
                      const msg = localSub.error ?? remoteSub.error ?? "Index scan failed";
                      const isTimeout = /timed out/i.test(msg);
                      if (isTimeout && await subdivideDir(dir)) {
                        // Subdivided into child folders; they will be scanned next.
                      } else {
                        allComplete = false;
                        commitState(current, (target) => { target.indexError = `${dir}: ${msg}`; });
                      }
                    } else {
                      mergeSnapshotSubtree(
                        snapshot.local, snapshot.localComplete, snapshot.localListed,
                        dir, prefixEntries(dir, localSub.entries), { recursive: true, complete: localSub.complete },
                      );
                      mergeSnapshotSubtree(
                        snapshot.remote, snapshot.remoteComplete, snapshot.remoteListed,
                        dir, prefixEntries(dir, remoteSub.entries), { recursive: true, complete: remoteSub.complete },
                      );
                      snapshot.scannedAt.set(dir, Date.now());
                      applyMappingDiff(current, mapping, snapshot);
                      if (!localSub.complete || !remoteSub.complete) {
                        if (!(await subdivideDir(dir))) allComplete = false;
                      }
                    }
                  } catch (cause) {
                    const msg = errorMessage(cause);
                    const isTimeout = /timed out/i.test(msg);
                    if (isTimeout && await subdivideDir(dir)) {
                      // Subdivided into child folders; they will be scanned next.
                    } else {
                      allComplete = false;
                      commitState(current, (target) => { target.indexError = `${dir}: ${msg}`; });
                    }
                  } finally {
                    completedDirs += 1;
                    if (!state.controller.signal.aborted && !activeIndexSignal.aborted && state.latest.get(marker) === version) {
                      setProgress({
                        completed: completedDirs,
                        total: totalDirs,
                        label: completedDirs < totalDirs ? `Scanning ${dir}…` : "Finalizing…",
                      });
                    }
                  }
                }
              };

              await worker();
              if (state.controller.signal.aborted || activeIndexSignal.aborted || state.latest.get(marker) !== version) return;
              if (allComplete) {
                snapshot.localComplete.add("");
                snapshot.remoteComplete.add("");
                snapshot.scannedAt.set("", Date.now());
              }
              state.pendingPaths.delete(mapping.id);
              applyMappingDiff(current, mapping, snapshot, undefined, allComplete);
              return;
            }
          }

          await runFullMappingIndex();
        } catch (cause) {
          if (!state.controller.signal.aborted && !activeIndexSignal.aborted) {
            commitState(current, (target) => { target.indexError = errorMessage(cause); });
            const matches = selection ? selection.paths.flatMap((path) => {
              const match = matchMapping(mappings, selection.side, path);
              return match?.mapping.id === mapping.id ? [match] : [];
            }) : visibleMatches.filter(({ match, file }) => file && match.mapping.id === mapping.id).map(({ match }) => match);
            void check(matches, false);
          }
        }
      }));
    } finally {
      commitState(current, (target) => {
        if (all) {
          target.manualCount = Math.max(0, target.manualCount - 1);
          if (target.manualCount === 0) {
            target.checkingAll = false;
            target.manualProgress = null;
          }
        } else {
          target.backgroundCount = Math.max(0, target.backgroundCount - 1);
          if (target.backgroundCount === 0) {
            target.indexing = false;
            target.backgroundProgress = null;
          }
        }
      });
    }
  }, [scope, localRoot, mappings, mount, remoteRead, indexLocal, indexRemote, check, visibleMatches, commitState, applyMappingDiff]);

  // When the user manually expands a folder, refresh that newly opened subfolder into the unified snapshot.
  const seenExpandedDirs = useRef<{ scope: typeof scope; dirs: Set<string> }>({ scope, dirs: new Set() });
  useEffect(() => {
    if (seenExpandedDirs.current.scope !== scope) {
      seenExpandedDirs.current = { scope, dirs: new Set() };
    }
    if (!active) return;
    const current = session.current;
    if (!current || current.scope !== scope) return;
    const newlyOpened: Array<{ mapping: FolderMapping; relative: string }> = [];
    for (const { match } of visibleMatches) {
      const parent = match.relative === "" ? "" : parentRel(match.relative);
      if (parent === "") continue;
      const key = comparisonKey({ mapping: match.mapping, relative: parent });
      if (seenExpandedDirs.current.dirs.has(key)) continue;
      seenExpandedDirs.current.dirs.add(key);
      if (isExcludedFromIndex({ mapping: match.mapping, relative: parent }, mappings)) continue;
      const snapshot = getOrCreateMappingSnapshot(current.state, match.mapping.id);
      const alreadyComplete = isCovered(snapshot.localComplete, parent) && isCovered(snapshot.remoteComplete, parent);
      const lastScanned = snapshot.scannedAt.get(parent) ?? (alreadyComplete ? snapshot.scannedAt.get("") ?? 0 : 0);
      if (!alreadyComplete || Date.now() - lastScanned >= 15_000) {
        newlyOpened.push({ mapping: match.mapping, relative: parent });
      }
    }
    for (const target of newlyOpened) {
      if (indexLocal && indexRemote) void refreshSubtree(target.mapping, target.relative, true);
      else void syncDirectoryLevel(target.mapping, target.relative);
    }
  }, [active, scope, visibleMatches, mappings, indexLocal, indexRemote, refreshSubtree, syncDirectoryLevel]);

  const previousIndexTrigger = useRef<{ cacheKey?: string; enabled: boolean; refreshVersion: number }>({
    cacheKey,
    enabled: false,
    refreshVersion,
  });
  useEffect(() => {
    if (!active || !indexLocal || !indexRemote || !mount) {
      previousIndexTrigger.current = { cacheKey, enabled: false, refreshVersion };
      return;
    }
    const prev = previousIndexTrigger.current;
    previousIndexTrigger.current = { cacheKey, enabled: true, refreshVersion };
    const current = session.current;
    const justEnabledSameScope = prev.cacheKey === cacheKey && !prev.enabled;
    const refreshChanged = prev.cacheKey === cacheKey && prev.refreshVersion !== refreshVersion;
    if (!persistent || justEnabledSameScope || refreshChanged || (!current?.state.indexed && (current?.state.backgroundCount ?? 0) === 0)) {
      void refreshIndex();
    }
  }, [active, cacheKey, persistent, refreshIndex, refreshVersion, indexLocal, indexRemote]);

  const previousRefresh = useRef(refreshVersion);
  useEffect(() => {
    if (previousRefresh.current !== refreshVersion && active && !(indexLocal && indexRemote)) void check(visibleMatches.map(({ match }) => match), false);
    previousRefresh.current = refreshVersion;
  }, [refreshVersion, active, indexLocal, indexRemote, check, visibleMatches]);

  const checkPaths = (side: "local" | "remote", paths: readonly string[]) => {
    if (indexLocal && indexRemote) { void refreshIndex(true, { side, paths }); return; }
    const matches = paths.flatMap((path) => {
      const match = matchMapping(mappings, side, path);
      if (match?.mapping.localRoot === undefined || isExcludedFromIndex(match, mappings)) return [];
      const result = [match];
      let relative = match.relative;
      while (relative) { relative = parentRel(relative); result.push({ mapping: match.mapping, relative }); }
      return result;
    });
    void check(matches, false);
  };
  const ready = mount !== undefined && (localRoot !== null || !!(indexLocal && indexRemote));
  return {
    statuses,
    ready,
    checkingAll,
    indexing,
    backgroundProgress,
    manualProgress,
    indexError,
    checkPaths,
    refreshPaths: checkPaths,
    refreshAll(force = false) { if (indexLocal && indexRemote) void refreshIndex(force); else void check(visibleMatches.map(({ match }) => match), false); },
    checkPath(side: "local" | "remote", path: string) {
      checkPaths(side, [path]);
    },
    checkAll() {
      if (indexLocal && indexRemote) void refreshIndex(true, undefined, true);
      else void check(visibleMatches.map(({ match }) => match), true);
    },
  };
}
