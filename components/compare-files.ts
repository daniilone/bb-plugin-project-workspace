import { useEffect, useMemo, useRef, useState } from "react";
import { MAX_COMPARE_BYTES, type FolderMapping, type FsEntry } from "../contract";
import { downloadUrl, listLocalDirectory, lookupLocalDirectory, type LocalEntry, type LocalFolderHandle, type LocalFileHandle } from "./local-files";
import { mappingPath, mappingRelative } from "./project-folders";
import { baseName, errorMessage, joinRel, parentRel } from "./utils";

export type ComparisonStatus = "same" | "changed" | "local" | "server" | "pending" | "unknown" | "excluded";
export const comparisonLabels: Record<ComparisonStatus, string> = {
  same: "Identical",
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
  pluginId: string,
  mount: string,
  localRoot: LocalFolderHandle,
  remoteRead: ReadRemoteFolder,
  signal: AbortSignal,
  run: ReturnType<typeof limitReads>,
  exhaustive: boolean,
  results: Map<string, ComparisonStatus>,
) {
  function memo<T>(read: (path: string) => Promise<T>) {
    const reads = new Map<string, Promise<T>>();
    return (path: string) => {
      let result = reads.get(path);
      if (result === undefined) {
        result = run(() => {
          signal.throwIfAborted();
          return read(path);
        });
        reads.set(path, result);
      }
      return result;
    };
  }

  const localDirectory = memo(async (path): Promise<Map<string, LocalEntry> | null> => {
    const directory = await lookupLocalDirectory(localRoot, path);
    return directory === null ? null : new Map((await listLocalDirectory(directory)).map((entry) => [entry.handle.name, entry]));
  });
  const remoteDirectory = memo(async (path) => {
    try {
      const result = await remoteRead(path);
      return { entries: new Map(result.entries.map((entry) => [entry.name, entry])), truncated: result.truncated };
    } catch (cause) {
      if (errorMessage(cause).endsWith(": not found")) return null;
      throw cause;
    }
  });
  const difference = new Map<string, Promise<ComparisonStatus>>();

  async function compareFile(local: LocalFileHandle, path: string, size: number): Promise<ComparisonStatus> {
    const file = await local.getFile();
    if (file.size !== size) return "changed";
    if (file.size > MAX_COMPARE_BYTES || !crypto.subtle) return "unknown";
    const response = await fetch(downloadUrl(pluginId, mount, path, true), { signal });
    if (!response.ok) return "unknown";
    const data = await response.json() as { size: number; digest: string };
    if (file.size !== data.size) return "changed";
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", await file.arrayBuffer()));
    const hex = Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
    return hex === data.digest ? "same" : "changed";
  }

  async function recordMissingChildren(match: MappingMatch, side: "local" | "server") {
    if (!exhaustive || signal.aborted) return;
    const root = side === "local" ? match.mapping.localRoot ?? "" : match.mapping.remoteRoot;
    const path = mappingPath(root, match.relative);
    const entries = side === "local"
      ? await localDirectory(path).catch(() => null)
      : await remoteDirectory(path).then((listing) => listing?.entries).catch(() => null);
    if (entries == null) return;
    for (const [name, entry] of entries) {
      const relative = joinRel(match.relative, name);
      const child = { mapping: match.mapping, relative };
      const excluded = isExcluded(child);
      if (!excluded) results.set(comparisonKey(child), side);
      if ((entry.kind === "dir" || entry.kind === "directory") && (!excluded ||
        match.mapping.comparisonIncludes?.some((included) => mappingRelative(relative, included) !== null))) {
        await recordMissingChildren(child, side);
      }
    }
  }

  async function compareDirectory(match: MappingMatch, localPath: string, remotePath: string): Promise<ComparisonStatus> {
    const [local, remote] = await Promise.all([localDirectory(localPath), remoteDirectory(remotePath)]);
    if (local === null && remote === null) return "unknown";
    if (local === null || remote === null) {
      const side = local === null ? "server" : "local";
      await recordMissingChildren(match, side);
      return side;
    }
    let changed = false;
    let incomplete = remote.truncated;
    for (const name of new Set([...remote.entries.keys(), ...local.keys()])) {
      if (signal.aborted) return "unknown";
      const relative = joinRel(match.relative, name);
      const entry = { mapping: match.mapping, relative };
      const candidates = isExcluded(entry)
        ? (match.mapping.comparisonIncludes ?? []).filter((path) => path !== relative && mappingRelative(relative, path) !== null)
        : [relative];
      for (const path of candidates) {
        const status = await compare({ mapping: match.mapping, relative: path });
        if (status === "local" || status === "server" || status === "changed") {
          if (!exhaustive) return "changed";
          changed = true;
        } else if (status !== "same" && status !== "excluded") incomplete = true;
      }
    }
    return changed ? "changed" : incomplete ? "unknown" : "same";
  }

  async function check(match: MappingMatch): Promise<ComparisonStatus> {
    const localPath = mappingPath(match.mapping.localRoot ?? "", match.relative);
    const remotePath = mappingPath(match.mapping.remoteRoot, match.relative);
    if (match.relative === "") return compareDirectory(match, localPath, remotePath);

    const [localParent, remoteParent] = await Promise.all([localDirectory(parentRel(localPath)), remoteDirectory(parentRel(remotePath))]);
    const name = baseName(match.relative);
    const local = localParent?.get(name);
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
    if (local.kind === "directory" && remote.kind === "dir") return compareDirectory(match, localPath, remotePath);
    if (local.kind === "file" && remote.kind === "file") {
      return run(() => signal.aborted ? Promise.resolve("unknown") : compareFile(local.handle, remotePath, remote.size));
    }
    return remote.kind === "dir" || remote.kind === "file" ? "changed" : "unknown";
  }

  function compare(match: MappingMatch): Promise<ComparisonStatus> {
    const key = comparisonKey(match);
    let result = difference.get(key);
    if (result === undefined) {
      result = isExcluded(match) ? Promise.resolve("excluded") : check(match).catch(() => "unknown" as const);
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
  pluginId, mount, localRoot, localPaths, remotePaths, mappings, remoteRead,
}: {
  pluginId: string;
  mount: string | undefined;
  localRoot: LocalFolderHandle | null;
  localPaths: readonly string[];
  remotePaths: readonly string[];
  mappings: readonly FolderMapping[];
  remoteRead: ReadRemoteFolder;
}) {
  const scope = useMemo(() => ({ pluginId, mount, localRoot, mappings, remoteRead }), [pluginId, mount, localRoot, mappings, remoteRead]);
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
      for (const path of side === "local" ? localPaths : remotePaths) {
        const match = matchMapping(mappings, side, path);
        if (match?.mapping.localRoot === undefined) continue;
        const status = isExcluded(match) ? "excluded" : results.get(comparisonKey(match)) ?? "unknown";
        visible[side].set(path, status);
      }
    }
    return visible;
  }, [localPaths, remotePaths, mappings, results]);

  async function check(matches: readonly MappingMatch[], all: boolean, visible: readonly MappingMatch[] = []) {
    const current = session.current;
    if (current?.scope !== scope || localRoot === null || mount === undefined || (all && current.checkingAll)) return;
    const { controller, run, latest } = current;
    const version = ++current.sequence;
    const pending = [...matches, ...visible].map(comparisonKey);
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
    const compare = createComparison(pluginId, mount, localRoot, remoteRead, controller.signal, run, all, completed);
    // Start with visible rows so their exact statuses are known even when a
    // parent directory exists on only one side.
    for (const match of [...visible, ...matches]) {
      if (controller.signal.aborted) return;
      await compare(match);
    }
    if (controller.signal.aborted) return;
    for (const key of completed.keys()) {
      if ((!all && key !== pending[0]) || (latest.get(key) ?? 0) > version) completed.delete(key);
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
  }

  const ready = mount !== undefined && localRoot !== null;
  return {
    statuses,
    ready,
    checkingAll,
    checkPath(side: "local" | "remote", path: string) {
      const match = matchMapping(mappings, side, path);
      if (match?.mapping.localRoot === undefined || isExcluded(match)) return;
      void check([match], false);
    },
    checkAll() {
      const roots = mappings.filter((mapping) => mapping.localRoot !== undefined).flatMap((mapping) => {
        const root = { mapping, relative: "" };
        return isExcluded(root)
          ? (mapping.comparisonIncludes ?? []).map((relative) => ({ mapping, relative }))
          : [root];
      });
      const visible = new Map<string, MappingMatch>();
      for (const side of ["local", "remote"] as const) {
        for (const path of side === "local" ? localPaths : remotePaths) {
          const match = matchMapping(mappings, side, path);
          if (match?.mapping.localRoot !== undefined && !isExcluded(match)) visible.set(comparisonKey(match), match);
        }
      }
      void check(roots, true, [...visible.values()]);
    },
  };
}
