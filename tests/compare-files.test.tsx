// @vitest-environment jsdom
import { act, renderHook, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { diffSnapshots, useMappedComparison, type RemoteListing } from "../components/compare-files";
import { createMappingSnapshotState, mergeSnapshotSubtree, resetComparisonStore, useBackgroundSyncPreference } from "../components/comparison-store";
import type { TreeSnapshot } from "../lib/comparison-index-contract";
import type { FolderMapping } from "../contract";
import type { LocalFileHandle, LocalFolderHandle } from "../components/local-files";

type TreeNode = { [name: string]: number | TreeNode };

function snapshot(entries: Array<[string, "file" | "dir", number]>, complete = true): TreeSnapshot {
  return { root: "", generation: 1, scannedAt: 0, complete, entries: entries.map(([path, kind, size]) => ({ path, kind, size, mtimeMs: null })) };
}

describe("snapshot comparison", () => {
  it("compares files and nested folders, including rules and incomplete indexes", () => {
    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "", comparisonExcludes: ["ignored"], comparisonIncludes: ["ignored/keep.txt"] };
    const local = snapshot([["dir", "dir", 0], ["dir/a", "file", 1], ["ignored/keep.txt", "file", 2], ["ignored/skip", "file", 1]]);
    const remote = snapshot([["dir", "dir", 0], ["dir/a", "file", 2], ["ignored/keep.txt", "file", 2], ["ignored/skip", "file", 8]]);
    const result = diffSnapshots(local, remote, mapping, [mapping]);
    expect(result.get("dir/a")).toBe("changed");
    expect(result.get("dir")).toBe("changed");
    expect(result.get("ignored/keep.txt")).toBe("same");
    expect(result.get("ignored/skip")).toBe("excluded");
    expect(diffSnapshots(snapshot([], false), snapshot([]), mapping, [mapping]).get("")).toBe("unknown");
  });

  it("retains paths from overlapping selective refreshes", async () => {
    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "" };
    const mappings = [mapping];
    const entries = [{ path: "a", file: true }, { path: "b", file: true }];
    const local = snapshot([["a", "file", 1], ["b", "file", 1]]);
    let remote = local;
    let resolveOld!: (value: TreeSnapshot) => void;
    const indexLocal = vi.fn(async () => local);
    const indexRemote = vi.fn(() => Promise.resolve(remote));
    const remoteRead = async (): Promise<RemoteListing> => ({ entries: [], truncated: false });
    const { result } = renderHook(() => useMappedComparison({ mount: "m", localRoot: null, localEntries: entries, remoteEntries: entries, mappings, remoteRead, refreshVersion: 0, active: true, indexLocal, indexRemote }));
    await waitFor(() => expect(result.current.statuses.local.get("a")).toBe("same"));
    indexRemote.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }));
    act(() => result.current.refreshPaths("local", ["a"]));
    await waitFor(() => expect(resolveOld).toBeDefined());
    remote = snapshot([["a", "file", 2], ["b", "file", 2]]);
    act(() => result.current.refreshPaths("local", ["b"]));
    await waitFor(() => { expect(result.current.statuses.local.get("a")).toBe("changed"); expect(result.current.statuses.local.get("b")).toBe("changed"); });
    await act(async () => resolveOld(local));
    expect(result.current.statuses.local.get("a")).toBe("changed");
  });

  it("keeps old results during refresh and discards stale index responses", async () => {
    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "" };
    const mappings = [mapping];
    const entries = [{ path: "dir", file: false }, { path: "dir/a", file: true }, { path: "other", file: true }];
    const local = snapshot([["dir", "dir", 0], ["dir/a", "file", 1], ["other", "file", 1]]);
    let remote = local;
    let resolveOld: ((value: TreeSnapshot) => void) | undefined;
    const indexLocal = vi.fn(async () => local);
    const indexRemote = vi.fn(() => Promise.resolve(remote));
    const remoteRead = async (): Promise<RemoteListing> => ({ entries: [], truncated: false });
    const { result } = renderHook(() => useMappedComparison({ mount: "m", localRoot: null, localEntries: entries, remoteEntries: entries, mappings, remoteRead, refreshVersion: 0, active: true, indexLocal, indexRemote }));
    await waitFor(() => expect(result.current.statuses.local.get("dir/a")).toBe("same"));
    indexRemote.mockImplementationOnce(() => new Promise((resolve) => { resolveOld = resolve; }));
    act(() => result.current.refreshAll(true));
    await waitFor(() => expect(resolveOld).toBeDefined());
    expect(result.current.statuses.local.get("dir/a")).toBe("same");
    remote = snapshot([["dir", "dir", 0], ["dir/a", "file", 2], ["other", "file", 1]]);
    act(() => result.current.refreshPaths("local", ["dir/a"]));
    await waitFor(() => expect(result.current.statuses.local.get("dir/a")).toBe("changed"));
    expect(result.current.statuses.local.get("dir")).toBe("changed");
    expect(result.current.statuses.local.get("other")).toBe("same");
    await act(async () => resolveOld!(local));
    expect(result.current.statuses.local.get("dir/a")).toBe("changed");
  });

  it("tracks indexing state and stops applying results when background indexing is disabled", async () => {
    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "" };
    const mappings = [mapping];
    const entries = [{ path: "a", file: true }];
    const local = snapshot([["a", "file", 1]]);
    let resolveRemote!: (value: TreeSnapshot) => void;
    const indexLocal = vi.fn(async () => local);
    const indexRemote = vi.fn(() => new Promise<TreeSnapshot>((resolve) => { resolveRemote = resolve; }));
    const remoteRead = async (): Promise<RemoteListing> => ({ entries: [], truncated: false });
    const { result, rerender } = renderHook(
      ({ enabled }: { enabled: boolean }) => useMappedComparison({
        mount: "m",
        localRoot: null,
        localEntries: entries,
        remoteEntries: entries,
        mappings,
        remoteRead,
        refreshVersion: 0,
        active: true,
        indexLocal: enabled ? indexLocal : undefined,
        indexRemote: enabled ? indexRemote : undefined,
      }),
      { initialProps: { enabled: false } },
    );

    expect(indexLocal).not.toHaveBeenCalled();
    expect(indexRemote).not.toHaveBeenCalled();
    expect(result.current.indexing).toBe(false);

    rerender({ enabled: true });
    await waitFor(() => expect(result.current.indexing).toBe(true));
    expect(indexLocal).toHaveBeenCalledTimes(1);
    expect(indexRemote).toHaveBeenCalledTimes(1);

    rerender({ enabled: false });
    await waitFor(() => expect(result.current.indexing).toBe(false));
    await act(async () => resolveRemote(snapshot([["a", "file", 2]])));
    expect(result.current.statuses.local.get("a")).toBe("unknown");
  });
});

function makeLocalFolder(name: string, tree: TreeNode): LocalFolderHandle {
  const entries = Object.entries(tree).map(([entryName, value]): LocalFileHandle | LocalFolderHandle => {
    if (typeof value === "number") {
      return {
        kind: "file",
        name: entryName,
        size: value,
        getFile: async () => new File([new Uint8Array(value)], entryName),
        createWritable: async () => { throw new Error("read-only"); },
      };
    }
    return makeLocalFolder(entryName, value);
  });
  return {
    kind: "directory",
    name,
    async *keys() {
      for (const entry of entries) yield entry.name;
    },
    async *values() {
      for (const entry of entries) yield entry;
    },
    async getDirectoryHandle(target: string) {
      const found = entries.find((entry) => entry.kind === "directory" && entry.name === target);
      if (!found || found.kind !== "directory") throw new DOMException("Not found", "NotFoundError");
      return found;
    },
    async getFileHandle(target: string) {
      const found = entries.find((entry) => entry.kind === "file" && entry.name === target);
      if (!found || found.kind !== "file") throw new DOMException("Not found", "NotFoundError");
      return found;
    },
  };
}

function makeRemoteReader(tree: TreeNode) {
  const reads: string[] = [];
  const read = vi.fn(async (path: string): Promise<RemoteListing> => {
    reads.push(path);
    let node: TreeNode | number | undefined = tree;
    for (const part of path.split("/").filter(Boolean)) {
      if (typeof node !== "object" || node === null) { node = undefined; break; }
      node = node[part];
    }
    if (typeof node !== "object" || node === null) throw new Error(`${path}: not found`);
    return {
      entries: Object.entries(node).map(([name, value]) =>
        typeof value === "number"
          ? { name, kind: "file" as const, size: value, mtimeMs: null, mode: null }
          : { name, kind: "dir" as const, size: 0, mtimeMs: null, mode: null },
      ),
      truncated: false,
    };
  });
  return { read, reads };
}

describe("useMappedComparison checkAll", () => {
  it("checks only currently visible entries, stops on first difference, and skips one-sided subtrees", async () => {
    const localRoot = makeLocalFolder("root", {
      opened: {
        "changed-dir": {
          "a-deep-dir": { "inner.txt": 10 },
          "diff.txt": 10,
        },
        "local-only-dir": {
          nested: { "only.txt": 5 },
        },
      },
      "other-unopened": {
        deep: { "file.txt": 1 },
      },
    });
    const remote = makeRemoteReader({
      opened: {
        "changed-dir": {
          "a-deep-dir": { "inner.txt": 10 },
          "diff.txt": 99,
        },
      },
      "other-unopened": {
        deep: { "file.txt": 1 },
      },
    });
    const mappings: FolderMapping[] = [{ id: "m1", name: "Main", localRoot: "", remoteRoot: "" }];
    const localEntries = [
      { path: "opened/changed-dir", file: false },
      { path: "opened/local-only-dir", file: false },
    ];
    const remoteEntries = [
      { path: "opened/changed-dir", file: false },
    ];

    const { result } = renderHook(() => useMappedComparison({
      mount: "prod",
      localRoot,
      localEntries,
      remoteEntries,
      mappings,
      remoteRead: remote.read,
      refreshVersion: 0,
      active: true,
    }));

    act(() => {
      result.current.checkAll();
    });

    await waitFor(() => {
      expect(result.current.checkingAll).toBe(false);
      expect(result.current.statuses.local.get("opened/changed-dir")).toBe("changed");
      expect(result.current.statuses.local.get("opened/local-only-dir")).toBe("local");
    });

    // Did not crawl mapping root or unopened sibling folders.
    expect(remote.reads).not.toContain("");
    expect(remote.reads).not.toContain("other-unopened");
    expect(remote.reads).not.toContain("other-unopened/deep");
    // Stopped on diff.txt without descending into a-deep-dir.
    expect(remote.reads).not.toContain("opened/changed-dir/a-deep-dir");
    // Did not crawl into one-sided folder.
    expect(remote.reads).not.toContain("opened/local-only-dir");
    expect(remote.reads).not.toContain("opened/local-only-dir/nested");
  });
});

describe("persistent comparison store and progress", () => {
  afterEach(() => {
    resetComparisonStore();
  });

  it("remembers background sync preference per project and keeps in-flight indexing across project switches", async () => {
    const { result: pref, rerender: rerenderPref } = renderHook(
      ({ key }: { key: string }) => useBackgroundSyncPreference(key),
      { initialProps: { key: "proj-a:prod" } },
    );
    expect(pref.current[0]).toBe(false);
    act(() => pref.current[1](true));
    expect(pref.current[0]).toBe(true);

    rerenderPref({ key: "proj-b:stage" });
    expect(pref.current[0]).toBe(false);

    rerenderPref({ key: "proj-a:prod" });
    expect(pref.current[0]).toBe(true);

    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "" };
    const mappings = [mapping];
    const entries = [{ path: "a", file: true }];
    let resolveLocalA!: (value: TreeSnapshot) => void;
    let resolveRemoteA!: (value: TreeSnapshot) => void;
    const indexLocalA = vi.fn(() => new Promise<TreeSnapshot>((resolve) => { resolveLocalA = resolve; }));
    const indexRemoteA = vi.fn(() => new Promise<TreeSnapshot>((resolve) => { resolveRemoteA = resolve; }));
    const remoteRead = async (): Promise<RemoteListing> => ({ entries: [], truncated: false });

    const { result, rerender } = renderHook(
      ({ project }: { project: "a" | "b" }) => useMappedComparison({
        cacheKey: project === "a" ? "proj-a:prod" : "proj-b:stage",
        mount: project === "a" ? "prod" : "stage",
        localRoot: null,
        localEntries: entries,
        remoteEntries: entries,
        mappings,
        remoteRead,
        refreshVersion: 0,
        active: true,
        indexLocal: project === "a" ? indexLocalA : undefined,
        indexRemote: project === "a" ? indexRemoteA : undefined,
      }),
      { initialProps: { project: "a" as "a" | "b" } },
    );

    await waitFor(() => expect(result.current.backgroundProgress).toEqual({
      completed: 0,
      total: 2,
      label: "Scanning local & server…",
    }));
    expect(result.current.manualProgress).toBeNull();

    await act(async () => resolveLocalA(snapshot([["a", "file", 1]])));
    await waitFor(() => expect(result.current.backgroundProgress).toEqual({
      completed: 1,
      total: 2,
      label: "Scanning server…",
    }));

    // Switch to project B while project A is still scanning the server.
    rerender({ project: "b" });
    expect(result.current.indexing).toBe(false);
    expect(result.current.backgroundProgress).toBeNull();

    // Project A finishes while project B is active.
    await act(async () => resolveRemoteA(snapshot([["a", "file", 2]])));

    // Switch back to project A: results are already cached without re-indexing.
    rerender({ project: "a" });
    expect(result.current.statuses.local.get("a")).toBe("changed");
    expect(result.current.backgroundProgress).toBeNull();
    expect(indexLocalA).toHaveBeenCalledTimes(1);
    expect(indexRemoteA).toHaveBeenCalledTimes(1);
  });

  it("tracks manual check progress separately from background sync progress", async () => {
    const localRoot = makeLocalFolder("root", { "a.txt": 10, "b.txt": 20 });
    let releaseRemote!: () => void;
    const gate = new Promise<void>((resolve) => { releaseRemote = resolve; });
    const remoteRead = vi.fn(async (): Promise<RemoteListing> => {
      await gate;
      return {
        entries: [
          { name: "a.txt", kind: "file", size: 10, mtimeMs: null, mode: null },
          { name: "b.txt", kind: "file", size: 99, mtimeMs: null, mode: null },
        ],
        truncated: false,
      };
    });
    const mappings: FolderMapping[] = [{ id: "m1", name: "Main", localRoot: "", remoteRoot: "" }];
    const entries = [{ path: "a.txt", file: true }, { path: "b.txt", file: true }];

    const { result } = renderHook(() => useMappedComparison({
      cacheKey: "proj-manual:prod",
      mount: "prod",
      localRoot,
      localEntries: entries,
      remoteEntries: entries,
      mappings,
      remoteRead,
      refreshVersion: 0,
      active: false,
    }));

    act(() => result.current.checkAll());
    await waitFor(() => expect(result.current.manualProgress).toEqual({
      completed: 0,
      total: 2,
      label: "Checking folders & files…",
    }));
    expect(result.current.backgroundProgress).toBeNull();

    await act(async () => releaseRemote());
    await waitFor(() => {
      expect(result.current.checkingAll).toBe(false);
      expect(result.current.manualProgress).toBeNull();
      expect(result.current.statuses.local.get("a.txt")).toBe("same");
      expect(result.current.statuses.local.get("b.txt")).toBe("changed");
    });
  });

  it("tracks manual Check all via manualProgress even when background sync is enabled", async () => {
    const mapping: FolderMapping = { id: "m", name: "M", localRoot: "", remoteRoot: "" };
    const mappings = [mapping];
    const entries = [{ path: "a", file: true }];
    let resolveRemote!: (value: TreeSnapshot) => void;
    const indexLocal = vi.fn(async () => snapshot([["a", "file", 1]]));
    const indexRemote = vi.fn(async () => snapshot([["a", "file", 1]]));
    const remoteRead = async (): Promise<RemoteListing> => ({ entries: [], truncated: false });

    const { result } = renderHook(() => useMappedComparison({
      cacheKey: "proj-index-manual:prod",
      mount: "prod",
      localRoot: null,
      localEntries: entries,
      remoteEntries: entries,
      mappings,
      remoteRead,
      refreshVersion: 0,
      active: true,
      indexLocal,
      indexRemote,
    }));

    await waitFor(() => expect(result.current.statuses.local.get("a")).toBe("same"));
    expect(result.current.backgroundProgress).toBeNull();

    indexRemote.mockImplementationOnce(() => new Promise<TreeSnapshot>((resolve) => { resolveRemote = resolve; }));
    act(() => result.current.checkAll());

    await waitFor(() => expect(result.current.manualProgress).toEqual({
      completed: 1,
      total: 2,
      label: "Scanning server…",
    }));
    expect(result.current.backgroundProgress).toBeNull();
    expect(result.current.checkingAll).toBe(true);

    await act(async () => resolveRemote(snapshot([["a", "file", 2]])));
    await waitFor(() => {
      expect(result.current.checkingAll).toBe(false);
      expect(result.current.manualProgress).toBeNull();
      expect(result.current.statuses.local.get("a")).toBe("changed");
    });
  });

  it("incrementally merges snapshot subtrees by mtimeMs, additions, and deletions", () => {
    const snap = createMappingSnapshotState();
    const initial = [
      { path: "src", kind: "dir" as const, size: 0, mtimeMs: null },
      { path: "src/a.ts", kind: "file" as const, size: 10, mtimeMs: 1000 },
      { path: "src/b.ts", kind: "file" as const, size: 20, mtimeMs: 2000 },
    ];
    expect(mergeSnapshotSubtree(snap.local, snap.localComplete, snap.localListed, "src", initial, { recursive: true, complete: true })).toBe(true);
    // Re-merging identical entries reports no change.
    expect(mergeSnapshotSubtree(snap.local, snap.localComplete, snap.localListed, "src", initial, { recursive: true, complete: true })).toBe(false);
    // Update mtimeMs of a.ts, remove b.ts, add c.ts.
    const next = [
      { path: "src", kind: "dir" as const, size: 0, mtimeMs: null },
      { path: "src/a.ts", kind: "file" as const, size: 10, mtimeMs: 3000 },
      { path: "src/c.ts", kind: "file" as const, size: 5, mtimeMs: 4000 },
    ];
    expect(mergeSnapshotSubtree(snap.local, snap.localComplete, snap.localListed, "src", next, { recursive: true, complete: true })).toBe(true);
    expect(snap.local.get("src/a.ts")?.mtimeMs).toBe(3000);
    expect(snap.local.has("src/b.ts")).toBe(false);
    expect(snap.local.get("src/c.ts")?.size).toBe(5);
  });

  it("colors root files, one-sided folders, and each shared subfolder progressively as it completes", async () => {
    const localRoot = makeLocalFolder("root", {
      "root.txt": 10,
      "only-local": { "x.txt": 1 },
      fast: { "ok.txt": 5 },
      slow: { "diff.txt": 7 },
    });
    const remote = makeRemoteReader({
      "root.txt": 10,
      fast: { "ok.txt": 5 },
      slow: { "diff.txt": 99 },
    });
    const mappings: FolderMapping[] = [{ id: "m", name: "Main", localRoot: "", remoteRoot: "" }];
    const localEntries = [
      { path: "root.txt", file: true },
      { path: "only-local", file: false },
      { path: "fast", file: false },
      { path: "slow", file: false },
    ];
    const remoteEntries = [
      { path: "root.txt", file: true },
      { path: "fast", file: false },
      { path: "slow", file: false },
    ];
    let resolveSlowRemote!: (value: TreeSnapshot) => void;
    const indexLocal = vi.fn(async (_m: FolderMapping, subpath?: string) => {
      if (subpath === "fast") return snapshot([["ok.txt", "file", 5]]);
      if (subpath === "slow") return snapshot([["diff.txt", "file", 7]]);
      return snapshot([]);
    });
    const indexRemote = vi.fn((_m: FolderMapping, _force?: boolean, subpath?: string) => {
      if (subpath === "fast") return Promise.resolve(snapshot([["ok.txt", "file", 5]]));
      if (subpath === "slow") return new Promise<TreeSnapshot>((resolve) => { resolveSlowRemote = resolve; });
      return Promise.resolve(snapshot([]));
    });

    const { result } = renderHook(() => useMappedComparison({
      cacheKey: "proj-progressive:prod",
      mount: "prod",
      localRoot,
      localEntries,
      remoteEntries,
      mappings,
      remoteRead: remote.read,
      refreshVersion: 0,
      active: true,
      indexLocal,
      indexRemote,
    }));

    // Root file, one-sided folder, and fast subfolder are already colored while slow is still scanning!
    await waitFor(() => {
      expect(result.current.statuses.local.get("root.txt")).toBe("same");
      expect(result.current.statuses.local.get("only-local")).toBe("local");
      expect(result.current.statuses.local.get("fast")).toBe("same");
      expect(result.current.statuses.local.get("slow")).toBe("unknown");
      expect(result.current.backgroundProgress?.completed).toBe(1);
      expect(result.current.backgroundProgress?.total).toBe(2);
    });
    // One-sided folder was never scanned.
    expect(indexLocal).not.toHaveBeenCalledWith(expect.anything(), "only-local");
    expect(indexRemote).not.toHaveBeenCalledWith(expect.anything(), expect.anything(), "only-local");

    await act(async () => resolveSlowRemote(snapshot([["diff.txt", "file", 99]])));
    await waitFor(() => {
      expect(result.current.statuses.local.get("slow")).toBe("changed");
      expect(result.current.statuses.local.get("fast")).toBe("same");
      expect(result.current.backgroundProgress).toBeNull();
    });
  });

  it("turns an opened folder green when all its files match, even without background sync", async () => {
    const localRoot = makeLocalFolder("root", {
      docs: {
        "a.txt": 10,
        "b.txt": 20,
      },
    });
    const remote = makeRemoteReader({
      docs: {
        "a.txt": 10,
        "b.txt": 20,
      },
    });
    const mappings: FolderMapping[] = [{ id: "m", name: "Main", localRoot: "", remoteRoot: "" }];
    const collapsed = [{ path: "docs", file: false }];
    const expanded = [
      { path: "docs", file: false },
      { path: "docs/a.txt", file: true },
      { path: "docs/b.txt", file: true },
    ];

    const { result, rerender } = renderHook(
      ({ entries }: { entries: typeof collapsed }) => useMappedComparison({
        cacheKey: "proj-open-dir:prod",
        mount: "prod",
        localRoot,
        localEntries: entries,
        remoteEntries: entries,
        mappings,
        remoteRead: remote.read,
        refreshVersion: 0,
        active: true,
      }),
      { initialProps: { entries: collapsed } },
    );

    // Before expanding, docs is unverified.
    expect(result.current.statuses.local.get("docs")).toBe("unknown");

    // User expands docs: its files are checked via the unified snapshot, and docs itself turns green!
    rerender({ entries: expanded });
    await waitFor(() => {
      expect(result.current.statuses.local.get("docs/a.txt")).toBe("same");
      expect(result.current.statuses.local.get("docs/b.txt")).toBe("same");
      expect(result.current.statuses.local.get("docs")).toBe("same");
    });
  });

  it("subdivides a timed-out folder into its child subfolders like a spider", async () => {
    const localRoot = makeLocalFolder("root", {
      big: {
        "top.txt": 5,
        sub1: { "a.txt": 10 },
        sub2: { "b.txt": 20 },
      },
    });
    const remote = makeRemoteReader({
      big: {
        "top.txt": 5,
        sub1: { "a.txt": 10 },
        sub2: { "b.txt": 20 },
      },
    });
    const mappings: FolderMapping[] = [{ id: "m", name: "Main", localRoot: "", remoteRoot: "" }];
    const entries = [
      { path: "big", file: false },
      { path: "big/top.txt", file: true },
      { path: "big/sub1", file: false },
      { path: "big/sub2", file: false },
    ];
    const indexLocal = vi.fn(async (_m: FolderMapping, subpath?: string) => {
      if (subpath === "big/sub1") return snapshot([["a.txt", "file", 10]]);
      if (subpath === "big/sub2") return snapshot([["b.txt", "file", 20]]);
      return snapshot([]);
    });
    const indexRemote = vi.fn(async (_m: FolderMapping, _force?: boolean, subpath?: string) => {
      if (subpath === "big") throw new Error("Index scan timed out");
      if (subpath === "big/sub1") return snapshot([["a.txt", "file", 10]]);
      if (subpath === "big/sub2") return snapshot([["b.txt", "file", 20]]);
      return snapshot([]);
    });

    const { result } = renderHook(() => useMappedComparison({
      cacheKey: "proj-subdivide:prod",
      mount: "prod",
      localRoot,
      localEntries: entries,
      remoteEntries: entries,
      mappings,
      remoteRead: remote.read,
      refreshVersion: 0,
      active: true,
      indexLocal,
      indexRemote,
    }));

    await waitFor(() => {
      expect(result.current.indexing).toBe(false);
      expect(result.current.indexError).toBeNull();
      expect(result.current.statuses.local.get("big/top.txt")).toBe("same");
      expect(result.current.statuses.local.get("big/sub1")).toBe("same");
      expect(result.current.statuses.local.get("big/sub2")).toBe("same");
      expect(result.current.statuses.local.get("big")).toBe("same");
    });
    expect(indexRemote).toHaveBeenCalledWith(expect.anything(), false, "big");
    expect(indexRemote).toHaveBeenCalledWith(expect.anything(), false, "big/sub1");
    expect(indexRemote).toHaveBeenCalledWith(expect.anything(), false, "big/sub2");
  });
});
