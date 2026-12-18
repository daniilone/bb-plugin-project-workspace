import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FolderMapping, FsEntry } from "../contract";
import type { TreeSnapshot } from "../lib/comparison-index-contract";
import { listLocalDirectory, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { mappingPath, mappingRelative } from "./project-folders";
import { baseName, errorMessage, joinRel, parentRel } from "./utils";

export type ComparisonStatus = "same" | "changed" | "local" | "server" | "pending" | "unknown" | "excluded";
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
    return directory === null ? null : index(match, await listLocalDirectory(directory), (entry) => entry.handle.name);
  });
  const remoteDirectory = memo(async (match) => {
    try {
      const result = await remoteRead(mappingPath(match.mapping.remoteRoot, match.relative));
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

export function useMappedComparison({
  mount, localRoot, localEntries, remoteEntries, mappings, remoteRead, refreshVersion, active, indexLocal, indexRemote,
}: {
  mount: string | undefined;
  localRoot: LocalFolderHandle | null;
  localEntries: readonly VisibleComparisonEntry[];
  remoteEntries: readonly VisibleComparisonEntry[];
  mappings: readonly FolderMapping[];
  remoteRead: ReadRemoteFolder;
  refreshVersion: number;
  active: boolean;
  indexLocal?: (mapping: FolderMapping) => Promise<TreeSnapshot>;
  indexRemote?: (mapping: FolderMapping, force?: boolean) => Promise<TreeSnapshot>;
}) {
  const scope = useMemo(() => ({ mount, localRoot, mappings, remoteRead }), [mount, localRoot, mappings, remoteRead]);
  const [comparison, setComparison] = useState<{ scope: typeof scope; results: ReadonlyMap<string, ComparisonStatus> }>();
  const results = comparison?.scope === scope ? comparison.results : noResults;
  const [checkingAll, setCheckingAll] = useState(false);
  const [indexing, setIndexing] = useState(false);
  const indexController = useRef<AbortController | null>(null);
  const session = useRef<{
    scope: typeof scope;
    controller: AbortController;
    run: ReturnType<typeof limitReads>;
    latest: Map<string, number>;
    pendingPaths: Map<string, Set<string>>;
    sequence: number;
    checkingAll: boolean;
    indexingCount: number;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    session.current = { scope, controller, run: limitReads(4), latest: new Map(), pendingPaths: new Map(), sequence: 0, checkingAll: false, indexingCount: 0 };
    setComparison(undefined);
    setCheckingAll(false);
    setIndexing(false);
    return () => {
      controller.abort();
      indexController.current?.abort();
      indexController.current = null;
      session.current = null;
    };
  }, [scope]);

  useEffect(() => {
    if (indexLocal && indexRemote) return;
    indexController.current?.abort();
    indexController.current = null;
    if (session.current) session.current.indexingCount = 0;
    setIndexing(false);
  }, [indexLocal, indexRemote]);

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
    if (matches.length === 0 || current?.scope !== scope || localRoot === null || mount === undefined || (all && current.checkingAll)) return;
    const { controller, run, latest } = current;
    const version = ++current.sequence;
    const pending = new Set(matches.map(comparisonKey));
    for (const key of pending) latest.set(key, version);
    setComparison((previous) => {
      const next = new Map(previous?.scope === scope ? previous.results : noResults);
      for (const key of pending) if (all || !next.has(key)) next.set(key, "pending");
      return { scope, results: next };
    });
    if (all) {
      current.checkingAll = true;
      setCheckingAll(true);
    }

    const compare = createComparison(localRoot, mappings, remoteRead, controller.signal, run);
    try {
      await Promise.all(matches.map(async (match) => {
        const key = comparisonKey(match);
        const status = await compare(match);
        if (controller.signal.aborted || (latest.get(key) ?? 0) > version) return;
        latest.set(key, version);
        setComparison((previous) => {
          const next = new Map(previous?.scope === scope ? previous.results : noResults);
          next.set(key, status);
          return { scope, results: next };
        });
      }));
    } finally {
      if (all && session.current === current) {
        current.checkingAll = false;
        setCheckingAll(false);
      }
    }
  }, [scope, localRoot, mappings, mount, remoteRead]);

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

  useEffect(() => {
    if (!active || (indexLocal && indexRemote)) return;
    const files = visibleMatches.filter(({ file }) => file).map(({ match }) => match);
    void check(files, false);
  }, [active, check, visibleMatches, indexLocal, indexRemote]);

  const refreshIndex = useCallback(async (force = false, selection?: { side: "local" | "remote"; paths: readonly string[] }, all = false) => {
    const current = session.current;
    if (!current || current.scope !== scope || !indexLocal || !indexRemote || !mount || (all && current.checkingAll)) return;
    const targets = mappings.filter((mapping) => mapping.localRoot !== undefined && (!selection || selection.paths.some((path) => matchMapping(mappings, selection.side, path)?.mapping.id === mapping.id)));
    if (targets.length === 0) return;
    const version = ++current.sequence;
    if (!indexController.current || indexController.current.signal.aborted) indexController.current = new AbortController();
    const activeIndexSignal = indexController.current.signal;
    current.indexingCount += 1;
    setIndexing(true);
    if (all) {
      current.checkingAll = true;
      setCheckingAll(true);
    }
    try {
      await Promise.all(targets.map(async (mapping) => {
        const marker = `index:${mapping.id}`;
        let pending = current.pendingPaths.get(mapping.id);
        if (!pending) { pending = new Set(); current.pendingPaths.set(mapping.id, pending); }
        if (selection) for (const path of selection.paths) {
          const match = matchMapping(mappings, selection.side, path);
          if (match?.mapping.id === mapping.id) pending.add(match.relative);
        }
        current.latest.set(marker, version);
        try {
          const [local, remote] = await Promise.all([indexLocal(mapping), indexRemote(mapping, force)]);
          if (current.controller.signal.aborted || activeIndexSignal.aborted || current.latest.get(marker) !== version) return;
          const diff = diffSnapshots(local, remote, mapping, mappings);
          const selected = new Set<string>();
          if (selection) for (const path of pending) {
            let relative = path;
            for (;;) { selected.add(relative); if (!relative) break; relative = parentRel(relative); }
          }
          current.pendingPaths.delete(mapping.id);
          setComparison((previous) => {
            const next = new Map(previous?.scope === scope ? previous.results : noResults);
            if (selection) for (const relative of selected) next.delete(comparisonKey({ mapping, relative }));
            else for (const key of next.keys()) { try { if (JSON.parse(key)[0] === mapping.id) next.delete(key); } catch { /* ignore */ } }
            for (const [relative, status] of diff) if (!selection || selected.has(relative)) next.set(comparisonKey({ mapping, relative }), status);
            return { scope, results: next };
          });
        } catch {
          if (!current.controller.signal.aborted && !activeIndexSignal.aborted) {
            const matches = selection ? selection.paths.flatMap((path) => {
              const match = matchMapping(mappings, selection.side, path);
              return match?.mapping.id === mapping.id ? [match] : [];
            }) : visibleMatches.filter(({ match, file }) => file && match.mapping.id === mapping.id).map(({ match }) => match);
            void check(matches, false);
          }
        }
      }));
    } finally {
      if (session.current === current) {
        current.indexingCount = Math.max(0, current.indexingCount - 1);
        if (current.indexingCount === 0) setIndexing(false);
        if (all) {
          current.checkingAll = false;
          setCheckingAll(false);
        }
      }
    }
  }, [scope, mappings, mount, indexLocal, indexRemote, check, visibleMatches]);

  useEffect(() => {
    if (!active) return;
    if (indexLocal && indexRemote) void refreshIndex();
  }, [active, refreshIndex, refreshVersion, indexLocal, indexRemote, check, visibleMatches]);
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
