import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { FolderMapping, FsEntry } from "../contract";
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
export type MappingMatch = { mapping: FolderMapping; relative: string };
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
  exhaustive: boolean,
  results: Map<string, ComparisonStatus>,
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

  async function recordMissingChildren(match: MappingMatch, side: "local" | "server") {
    if (!exhaustive || signal.aborted) return;
    const listing = side === "local"
      ? await localDirectory(match).catch(() => null)
      : await remoteDirectory(match).catch(() => null);
    if (listing === null) return;
    for (const [name, entry] of listing.entries) {
      const relative = joinRel(match.relative, name);
      const child = { mapping: match.mapping, relative };
      results.set(comparisonKey(child), side);
      if (entry.kind === "dir" || entry.kind === "directory") await recordMissingChildren(child, side);
    }
    for (const relative of listing.includes) await compare({ mapping: match.mapping, relative });
  }

  async function compareDirectory(match: MappingMatch): Promise<ComparisonStatus> {
    const [local, remote] = await Promise.all([localDirectory(match), remoteDirectory(match)]);
    if (local === null && remote === null) return "unknown";
    if (local === null || remote === null) {
      const side = local === null ? "server" : "local";
      await recordMissingChildren(match, side);
      return side;
    }
    let changed = false;
    let incomplete = remote.truncated;
    const paths = [...new Set([...remote.entries.keys(), ...local.entries.keys()])].map((name) => joinRel(match.relative, name));
    for (const relative of new Set([...paths, ...local.includes, ...remote.includes])) {
      if (signal.aborted) return "unknown";
      const status = await compare({ mapping: match.mapping, relative });
      if (status === "local" || status === "server" || status === "changed") {
        if (!exhaustive) return "changed";
        changed = true;
      } else if (status !== "same" && status !== "excluded") incomplete = true;
    }
    return changed ? "changed" : incomplete ? "unknown" : "same";
  }

  async function check(match: MappingMatch): Promise<ComparisonStatus> {
    if (match.relative === "") return compareDirectory(match);

    const parent = { mapping: match.mapping, relative: parentRel(match.relative) };
    const [localParent, remoteParent] = await Promise.all([localDirectory(parent), remoteDirectory(parent)]);
    const name = baseName(match.relative);
    const local = localParent?.entries.get(name);
    const remote = remoteParent?.entries.get(name);
    if (local === undefined) {
      if (remote?.kind === "dir") await recordMissingChildren(match, "server");
      return remote === undefined ? "unknown" : "server";
    }
    if (remote === undefined) {
      if (remoteParent?.truncated) return "unknown";
      if (local.kind === "directory") await recordMissingChildren(match, "local");
      return "local";
    }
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
      result = result.then((status) => {
        results.set(key, status);
        return status;
      });
      difference.set(key, result);
    }
    return result;
  }

  return compare;
}

export function useMappedComparison({
  mount, localRoot, localEntries, remoteEntries, mappings, remoteRead, refreshVersion, active,
}: {
  mount: string | undefined;
  localRoot: LocalFolderHandle | null;
  localEntries: readonly VisibleComparisonEntry[];
  remoteEntries: readonly VisibleComparisonEntry[];
  mappings: readonly FolderMapping[];
  remoteRead: ReadRemoteFolder;
  refreshVersion: number;
  active: boolean;
}) {
  const scope = useMemo(() => ({ mount, localRoot, mappings, remoteRead, refreshVersion }), [mount, localRoot, mappings, remoteRead, refreshVersion]);
  const [comparison, setComparison] = useState<{ scope: typeof scope; results: ReadonlyMap<string, ComparisonStatus> }>();
  const results = comparison?.scope === scope ? comparison.results : noResults;
  const [checkingAll, setCheckingAll] = useState(false);
  const session = useRef<{
    scope: typeof scope;
    controller: AbortController;
    run: ReturnType<typeof limitReads>;
    latest: Map<string, number>;
    sequence: number;
    checkingAll: boolean;
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    session.current = { scope, controller, run: limitReads(4), latest: new Map(), sequence: 0, checkingAll: false };
    setComparison(undefined);
    setCheckingAll(false);
    return () => {
      controller.abort();
      session.current = null;
    };
  }, [scope]);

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
      for (const key of pending) next.set(key, "pending");
      return { scope, results: next };
    });
    if (all) {
      current.checkingAll = true;
      setCheckingAll(true);
    }

    const completed = new Map<string, ComparisonStatus>();
    const compare = createComparison(localRoot, mappings, remoteRead, controller.signal, run, all, completed);
    if (all) {
      // Check visible rows first so their own results exist even under a one-sided folder.
      for (const match of matches) {
        if (controller.signal.aborted) return;
        await compare(match);
      }
    } else {
      await Promise.all(matches.map(compare));
    }
    if (controller.signal.aborted) return;
    for (const key of completed.keys()) {
      if ((!all && !pending.has(key)) || (latest.get(key) ?? 0) > version) completed.delete(key);
      else latest.set(key, version);
    }
    setComparison((previous) => ({
      scope,
      results: new Map([...(previous?.scope === scope ? previous.results : noResults), ...completed]),
    }));
    if (all) {
      current.checkingAll = false;
      setCheckingAll(false);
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
    if (!active) return;
    const files = visibleMatches.filter(({ file }) => file).map(({ match }) => match);
    void check(files, false);
  }, [active, check, visibleMatches]);

  const checkPaths = (side: "local" | "remote", paths: readonly string[]) => {
    const matches = paths.flatMap((path) => {
      const match = matchMapping(mappings, side, path);
      return match?.mapping.localRoot === undefined || isExcludedFromIndex(match, mappings) ? [] : [match];
    });
    void check(matches, false);
  };
  const ready = mount !== undefined && localRoot !== null;
  return {
    statuses,
    ready,
    checkingAll,
    checkPaths,
    checkPath(side: "local" | "remote", path: string) {
      checkPaths(side, [path]);
    },
    checkAll() {
      const roots = mappings.filter((mapping) => mapping.localRoot !== undefined).flatMap((mapping) => {
        const root = { mapping, relative: "" };
        return isExcludedFromIndex(root, mappings)
          ? (mapping.comparisonIncludes ?? []).map((relative) => ({ mapping, relative }))
          : [root];
      });
      void check([...visibleMatches.map(({ match }) => match), ...roots], true);
    },
  };
}
