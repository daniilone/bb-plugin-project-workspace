import { useEffect, useMemo, useRef, useState, type DragEvent } from "react";
import { useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { usePortalScopeProps } from "../lib/portal-scope";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import {
  canPickLocalDirectory,
  listLocalDirectory,
  localPermission,
  lookupLocalDirectory,
  pickLocalDirectory,
  rememberLocalDirectory,
  restoreLocalDirectory,
  type LocalDirectory,
  type LocalEntry,
  type LocalFolderHandle,
  type LocalFileHandle,
} from "./local-files";
import { isWindowsProjectPath, openProjectFolder, projectFilePath, validProjectEntryName, type ProjectFolderHandle } from "./project-files";
import { workspaceGitContract, type GitDestination } from "../lib/git-contract";
import { ComparisonDot } from "./comparison-dot";
import { FileTypeIcon, LocalFileTypeIcon } from "./file-type-icon";
import { comparisonLabels, isExcluded, matchMapping, type ComparisonStatus } from "./compare-files";
import type { FolderMapping } from "../contract";
import { cn } from "@/lib/utils";
import { gitStatusColors, gitStatusLabels, useProjectGitTree } from "./git-file-data";
import { ConfirmDialog } from "./confirm-dialog";
import { ProjectFolderPicker } from "./project-folder-picker";
import { ProjectSelectionDiff } from "./project-selection-diff";
import { baseName, errorMessage, joinRel, parentRel, segmentsRel } from "./utils";

export type SelectedLocalFile = { handle: LocalFileHandle; path: string };

export type SelectedProjectEntry = { entry: LocalEntry; path: string };
type LocalTreeRow = SelectedProjectEntry & { depth: number };
type TransferMode = "move" | "copy";
type Transfer = { mode: TransferMode; sources: LocalTreeRow[]; destination?: string };
type MenuAction = { label: string; disabled?: boolean; run: () => void };
type MenuGroup = { label?: string; actions: MenuAction[] };
type Confirmation = { title: string; description: string; label: string; danger?: boolean; run: () => void };
type NameOperation = { kind: "file" | "folder"; parent: string } | { kind: "rename"; parent: string; from: string };

function selectionLabel(items: readonly SelectedProjectEntry[]) {
  return items.length === 1 ? `“${baseName(items[0].path)}”` : `${items.length} items`;
}
const fileMenuItem = "cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent data-[disabled]:opacity-50";

export function LocalBrowser({
  remoteConnected,
  refreshVersion,
  onDirectoryChange,
  onUpload,
  onDownload,
  onOpenGit,
  projectId,
  repository,
  gitDestination,
  relativePath,
  onNavigate,
  onVisiblePaths,
  onProjectRootChange,
  mappings = [],
  statuses,
  onCheckStatus,
  comparisonRuleSaving,
  onSetComparisonExcluded,
  onOpenFile,
}: {
  remoteConnected: boolean;
  refreshVersion: number;
  onDirectoryChange: (directory: LocalFolderHandle | null) => void;
  onUpload: (files: SelectedLocalFile[], emptyFolders?: string[]) => Promise<void>;
  onDownload?: (entries: SelectedProjectEntry[]) => Promise<void>;
  onOpenGit?: () => void;
  projectId?: string;
  repository?: { hostId: string; rootPath: string };
  gitDestination?: GitDestination;
  relativePath?: string;
  onNavigate?: (path: string) => void;
  onVisiblePaths?: (paths: readonly string[]) => void;
  onProjectRootChange?: (root: ProjectFolderHandle | null) => void;
  mappings?: readonly FolderMapping[];
  statuses?: ReadonlyMap<string, ComparisonStatus>;
  onCheckStatus?: (path: string) => void;
  comparisonRuleSaving?: boolean;
  onSetComparisonExcluded?: (paths: string[], excluded: boolean) => void;
  onOpenFile: (file: LocalFileHandle, path: string, view?: "local") => void;
}) {
  const [contextPath, setContextPath] = useState<string | null>(null);
  const sdk = useSdk();
  const rpc = useRpc<typeof workspaceGitContract>();
  const portalScope = usePortalScopeProps();
  const projectFiles = projectId !== undefined;
  const supported = !projectFiles && canPickLocalDirectory();
  const [projectRoot, setProjectRoot] = useState<ProjectFolderHandle | null>(null);
  const [projectRetry, setProjectRetry] = useState(0);
  const [saved, setSaved] = useState<LocalDirectory | null>(null);
  const [trail, setTrail] = useState<LocalFolderHandle[]>([]);
  const [listing, setListing] = useState<{ folder: LocalFolderHandle; entries: LocalEntry[] } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const selectionAnchor = useRef<string | null>(null);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [childFolders, setChildFolders] = useState<Record<string, LocalEntry[]>>({});
  const openDirectories = useRef(new Map<string, LocalFolderHandle>());
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(0);
  const [mutationRefresh, setMutationRefresh] = useState(0);
  const [transfer, setTransfer] = useState<Transfer | null>(null);
  const [gitDiffPaths, setGitDiffPaths] = useState<string[] | null>(null);
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const dragging = useRef<LocalTreeRow[] | null>(null);
  const [dropPath, setDropPath] = useState<string | null>(null);
  const [create, setCreate] = useState<NameOperation | null>(null);
  const [newName, setNewName] = useState("");
  const [operationError, setOperationError] = useState<string | null>(null);
  const [operationBusy, setOperationBusy] = useState(false);
  const mutating = useRef(false);
  const [mappedFolder, setMappedFolder] = useState<{ path: string; root: LocalFolderHandle; folder: LocalFolderHandle | null } | null>(null);
  const root = projectFiles ? projectRoot : trail[0] ?? null;
  const resolved = mappedFolder?.path === relativePath && mappedFolder?.root === root ? mappedFolder : null;
  const folder = relativePath === undefined ? trail.at(-1) ?? null : resolved?.folder ?? null;
  const missing = resolved !== null && folder === null;
  const entries = listing?.folder === folder ? listing?.entries : undefined;
  const localPath = segmentsRel(relativePath ?? "");
  const viewRoot = relativePath ?? "";
  const rows = useMemo(() => {
    const result: LocalTreeRow[] = [];
    const visit = (items: LocalEntry[], parent: string, depth: number) => {
      for (const entry of items) {
        const path = joinRel(parent, entry.handle.name);
        result.push({ entry, path, depth });
        if (entry.kind === "directory" && expanded.has(path) && childFolders[path]) visit(childFolders[path], path, depth + 1);
      }
    };
    if (entries !== undefined) visit(entries, viewRoot, 0);
    return result;
  }, [entries, viewRoot, expanded, childFolders]);
  const selectedRows = rows.filter(({ path }) => selected.has(path));
  const contextRows = selected.has(contextPath ?? "") ? selectedRows : rows.filter(({ path }) => path === contextPath);
  const gitInfo = useProjectGitTree(root === null ? undefined : gitDestination, manualRefresh + refreshVersion + mutationRefresh);

  const { hostId, rootPath } = repository ?? {};
  const canManage = projectRoot !== null && hostId !== undefined && rootPath !== undefined && gitDestination !== undefined;
  const windows = rootPath !== undefined && isWindowsProjectPath(rootPath);
  const comparable = (path: string) => windows ? path.toLowerCase() : path;
  const validName = validProjectEntryName(newName, windows);
  useEffect(() => {
    if (hostId === undefined || rootPath === undefined) return;
    const controller = new AbortController();
    setOpening(true);
    setError(null);
    void openProjectFolder(sdk, hostId, rootPath, controller.signal).then((folder) => {
      if (!controller.signal.aborted) setProjectRoot(folder);
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setOpening(false);
    });
    return () => controller.abort();
  }, [sdk, hostId, rootPath, projectRetry]);

  useEffect(() => {
    if (!supported) return;
    let active = true;
    setOpening(true);
    void (async () => {
      try {
        const directory = await restoreLocalDirectory();
        if (directory === undefined || !active) return;
        setSaved(directory);
        if (await localPermission(directory) === "granted" && active) setTrail([directory]);
      } catch {
        // Folder history is optional if this client blocks IndexedDB.
      } finally {
        if (active) setOpening(false);
      }
    })();
    return () => { active = false; };
  }, [supported]);

  useEffect(() => {
    if (relativePath === undefined || root === null) return;
    let active = true;
    setSelected(new Set());
    setError(null);
    void lookupLocalDirectory(root, relativePath).then((next) => {
      if (active) setMappedFolder({ path: relativePath, root, folder: next });
    }).catch((cause) => {
      if (active) {
        setMappedFolder(null);
        setError(errorMessage(cause));
      }
    });
    return () => { active = false; };
  }, [root, relativePath, manualRefresh, refreshVersion]);

  useEffect(() => {
    if (onVisiblePaths === undefined) return;
    onVisiblePaths(rows.map(({ path }) => path));
  }, [rows, onVisiblePaths]);

  useEffect(() => {
    onProjectRootChange?.(projectRoot);
    return () => onProjectRootChange?.(null);
  }, [projectRoot, onProjectRootChange]);

  useEffect(() => {
    openDirectories.current.clear();
    setExpanded(new Set());
    setChildFolders({});
    setSelected(new Set());
    selectionAnchor.current = null;
    setContextPath(null);
  }, [folder]);

  useEffect(() => {
    let active = true;
    for (const [path, handle] of openDirectories.current) {
      void listLocalDirectory(handle).then((contents) => {
        if (active && openDirectories.current.get(path) === handle) setChildFolders((previous) => ({ ...previous, [path]: contents }));
      }).catch((cause) => {
        if (active) setError(errorMessage(cause));
      });
    }
    return () => { active = false; };
  }, [folder, manualRefresh, refreshVersion, mutationRefresh]);

  useEffect(() => {
    onDirectoryChange(folder);
    return () => onDirectoryChange(null);
  }, [folder, onDirectoryChange]);

  useEffect(() => {
    if (folder === null) return;
    let active = true;
    setError(null);
    void listLocalDirectory(folder).then((next) => {
      if (!active) return;
      setListing({ folder, entries: next });
    }).catch((cause) => {
      if (active) {
        setListing(null);
        setSelected(new Set());
        setError(errorMessage(cause));
      }
    });
    return () => { active = false; };
  }, [folder, manualRefresh, refreshVersion, mutationRefresh]);

  const navigate = (next: LocalFolderHandle[]) => {
    setTrail(next);
    setSelected(new Set());
    setError(null);
  };

  const openFolder = async (restore: boolean) => {
    setOpening(true);
    setError(null);
    try {
      if (restore && saved !== null) {
        if (await localPermission(saved, true) !== "granted") {
          setError("Allow access to this folder or choose another one.");
          return;
        }
        navigate([saved]);
      } else {
        const directory = await pickLocalDirectory();
        setSaved(directory);
        navigate([directory]);
        onNavigate?.("");
        void rememberLocalDirectory(directory).catch(() => {});
      }
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) setError(errorMessage(cause));
    } finally {
      setOpening(false);
    }
  };

  const expandDirectory = async (path: string, handle: LocalFolderHandle) => {
    if (expanded.has(path)) {
      openDirectories.current.delete(path);
      setExpanded((previous) => { const next = new Set(previous); next.delete(path); return next; });
      setSelected((previous) => new Set([...previous].filter((selectedPath) => !selectedPath.startsWith(path + "/"))));
      if (selectionAnchor.current?.startsWith(path + "/")) selectionAnchor.current = path;
      return;
    }
    openDirectories.current.set(path, handle);
    setExpanded((previous) => new Set(previous).add(path));
    try {
      const children = await listLocalDirectory(handle);
      if (openDirectories.current.get(path) === handle) setChildFolders((previous) => ({ ...previous, [path]: children }));
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  const contains = (parent: string, child: string) =>
    comparable(parent) === comparable(child) || comparable(child).startsWith(comparable(parent) + "/");

  const topEntries = (items: LocalTreeRow[]) => {
    const paths = new Set(items.map(({ path }) => comparable(path)));
    return items.filter(({ path }) => {
      for (let parent = parentRel(path); parent !== ""; parent = parentRel(parent)) {
        if (paths.has(comparable(parent))) return false;
      }
      return true;
    });
  };

  const selectRow = (path: string, keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, toggle = false) => {
    const additive = keys.ctrlKey || keys.metaKey;
    const start = rows.findIndex((row) => row.path === selectionAnchor.current);
    const end = rows.findIndex((row) => row.path === path);
    if (keys.shiftKey && start >= 0 && end >= 0) {
      const range = rows.slice(Math.min(start, end), Math.max(start, end) + 1).map((row) => row.path);
      setSelected((previous) => new Set(additive ? [...previous, ...range] : range));
      return;
    }
    selectionAnchor.current = path;
    setSelected((previous) => {
      if (!toggle && !additive) return new Set([path]);
      const next = new Set(previous);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const prepareContext = (path: string) => {
    if (!selected.has(path)) {
      selectionAnchor.current = path;
      setSelected(new Set([path]));
    }
    setContextPath(path);
  };

  const runOperation = async (operation: () => Promise<void>) => {
    if (mutating.current) return;
    mutating.current = true;
    setOperationBusy(true);
    setOperationError(null);
    try {
      await operation();
    } catch (cause) {
      setOperationError(errorMessage(cause));
    } finally {
      setMutationRefresh((value) => value + 1);
      mutating.current = false;
      setOperationBusy(false);
    }
  };

  const runBatch = async <T,>(items: readonly T[], path: (item: T) => string, operation: (item: T) => Promise<void>) => {
    const failures: string[] = [];
    for (const item of items) {
      try {
        await operation(item);
      } catch (cause) {
        failures.push(path(item) + ": " + errorMessage(cause));
      }
    }
    if (failures.length > 0) {
      throw new Error(`${items.length - failures.length} of ${items.length} completed. ${failures.join(" • ")}`);
    }
  };

  const startCreate = (kind: "file" | "folder") => {
    setOperationError(null);
    setNewName("");
    setCreate({ kind, parent: viewRoot });
  };

  const forgetPath = (source: string) => {
    for (const path of openDirectories.current.keys()) {
      if (contains(source, path)) openDirectories.current.delete(path);
    }
    setExpanded((previous) => new Set([...previous].filter((path) => !contains(source, path))));
    setSelected((previous) => new Set([...previous].filter((path) => !contains(source, path))));
  };

  const moveEntry = async (from: string, to: string) => {
    if (hostId === undefined || rootPath === undefined) return;
    await sdk.files.move({
      hostId, rootPath, sourcePath: projectFilePath(rootPath, from), destinationPath: projectFilePath(rootPath, to),
    });
    forgetPath(from);
  };

  const saveName = () => {
    if (!validName || create === null || hostId === undefined || rootPath === undefined ||
      (create.kind === "rename" && baseName(create.from) === newName)) return;
    const relative = joinRel(create.parent, newName);
    const path = projectFilePath(rootPath, relative);
    void runOperation(async () => {
      if (create.kind === "rename") {
        await moveEntry(create.from, relative);
      } else if (create.kind === "folder") {
        await sdk.files.mkdir({ hostId, rootPath, path, recursive: false });
      } else {
        const result = await sdk.files.write({ hostId, rootPath, path, content: "", expectedSha256: null });
        if (result.outcome === "conflict") throw new Error(`"${newName}" already exists here.`);
      }
      setCreate(null);
    });
  };

  const destinationError = (items: LocalTreeRow[], parent: string) => {
    if (items.some(({ path, entry }) => entry.kind === "directory" && contains(path, parent))) {
      return "Choose a destination outside the selected folders.";
    }
    if (items.some(({ path }) => comparable(parentRel(path)) === comparable(parent))) {
      return "The destination already contains a selected item.";
    }
    const names = items.map(({ path }) => comparable(baseName(path)));
    if (new Set(names).size !== names.length) return "Two selected items have the same name.";
  };

  const startTransfer = (mode: TransferMode, items: LocalTreeRow[], destination?: string) => {
    if (mutating.current || items.length === 0) return;
    setOperationError(null);
    const sources = topEntries(items);
    if (destination !== undefined) {
      const message = destinationError(sources, destination);
      if (message !== undefined) {
        setOperationError(message);
        return;
      }
    }
    setTransfer({ mode, sources, destination });
  };

  const doTransfer = (plan: Transfer, parent: string) => {
    if (gitDestination === undefined || projectRoot === null) return;
    setTransfer(null);
    void runOperation(async () => {
      const problem = destinationError(plan.sources, parent);
      if (problem !== undefined) throw new Error(problem);
      const target = await lookupLocalDirectory(projectRoot, parent);
      if (target === null) throw new Error("The destination folder is unavailable.");
      const names = new Set((await listLocalDirectory(target)).map(({ handle }) => comparable(handle.name)));
      const occupied = plan.sources.find(({ path }) => names.has(comparable(baseName(path))));
      if (occupied !== undefined) throw new Error(`"${baseName(occupied.path)}" already exists in the destination.`);
      await runBatch(plan.sources, ({ path }) => path, async ({ path }) => {
        const to = joinRel(parent, baseName(path));
        if (plan.mode === "move") await moveEntry(path, to);
        else await rpc.call("project_copy", { ...gitDestination, from: path, to });
      });
    });
  };

  const dropTarget = (path: string) => ({
    onDragOver: (event: DragEvent) => {
      const items = dragging.current;
      if (items === null || destinationError(items, path) !== undefined) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = "move";
      setDropPath(path);
    },
    onDragLeave: (event: DragEvent) => {
      if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) {
        setDropPath((previous) => previous === path ? null : previous);
      }
    },
    onDrop: (event: DragEvent) => {
      const items = dragging.current;
      if (items === null) return;
      event.preventDefault();
      event.stopPropagation();
      dragging.current = null;
      setDropPath(null);
      startTransfer("move", items, path);
    },
  });

  const removeEntries = (items: LocalTreeRow[]) => {
    if (hostId === undefined || rootPath === undefined) return;
    void runOperation(() => runBatch(items, ({ path }) => path, async ({ path, entry }) => {
      await sdk.files.remove({ hostId, rootPath, path: projectFilePath(rootPath, path), recursive: entry.kind === "directory" });
      forgetPath(path);
    }));
  };

  const sendSelected = async (items: LocalTreeRow[]) => {
    const files: SelectedLocalFile[] = [];
    const emptyFolders: string[] = [];
    const visit = async ({ path, entry }: SelectedProjectEntry) => {
      if (entry.kind === "file") {
        files.push({ handle: entry.handle, path });
        return;
      }
      // Resolve from the project root so linked folders are rejected by the same checks as navigation.
      const directory = projectRoot === null ? entry.handle : await lookupLocalDirectory(projectRoot, path);
      if (directory === null) throw new Error(`Folder unavailable: ${path}`);
      const children = await listLocalDirectory(directory);
      if (children.length === 0) emptyFolders.push(path);
      for (const child of children) {
        await visit({ path: joinRel(path, child.handle.name), entry: child });
      }
    };
    for (const item of topEntries(items)) await visit(item);
    await onUpload(files, emptyFolders);
  };

  const applyGit = (kind: "stage" | "unstage" | "discard" | "ours" | "theirs", items: LocalTreeRow[]) => {
    if (gitDestination === undefined) return;
    void runOperation(async () => {
      const snapshot = await rpc.call("git_snapshot", gitDestination);
      if (!snapshot.initialized) throw new Error("The selected folder is outside Git.");
      if (snapshot.fileCount > snapshot.files.length) throw new Error("The Git status is incomplete. Use the Git tab to review these changes.");
      const matches = (path: string) => items.some((item) => item.entry.kind === "directory" ? contains(item.path, path) : comparable(item.path) === comparable(path));
      const files = snapshot.files.filter((file) => {
        if (!matches(file.path) && (file.previousPath === null || !matches(file.previousPath))) return false;
        if (kind === "ours" || kind === "theirs") return file.conflict;
        if (kind === "stage") return file.untracked || file.working !== ".";
        if (file.conflict || file.untracked) return false;
        return kind === "unstage" ? file.index !== "." : file.working !== ".";
      });
      if (files.length === 0) throw new Error("No matching Git changes in the selection.");
      await runBatch(files, ({ path }) => path, async ({ path, previousPath }) => {
        const result = await rpc.call("git_action", { ...gitDestination, action: { kind, path, previousPath: kind === "stage" || kind === "unstage" ? previousPath : null } });
        if (result.exitCode !== 0) throw new Error(result.output || "Git operation failed.");
      });
    });
  };

  const menuGroups = (items: LocalTreeRow[]): MenuGroup[] => {
    if (items.length === 0) return [];
    const single = items.length === 1 ? items[0] : undefined;
    const mapped = items.flatMap((item) => {
      const match = matchMapping(mappings, "local", item.path);
      return match === undefined ? [] : [{ item, excluded: isExcluded(match) }];
    });
    const main: MenuAction[] = [];
    if (single?.entry.kind === "file") {
      const handle = single.entry.handle;
      main.push({ label: "View / Edit", run: () => onOpenFile(handle, single.path, "local") });
    } else if (single !== undefined) {
      main.push({ label: "Open folder", run: () => onNavigate?.(single.path) });
    }
    if (single !== undefined) {
      main.push({ label: "Rename", run: () => {
        setOperationError(null);
        setNewName(baseName(single.path));
        setCreate({ kind: "rename", parent: parentRel(single.path), from: single.path });
      } });
    }
    main.push(
      { label: "Move", run: () => startTransfer("move", items) },
      { label: "Copy", run: () => startTransfer("copy", items) },
      { label: "Delete", run: () => setConfirmation({
        title: "Delete selected items?",
        description: selectionLabel(topEntries(items)) + " will be permanently deleted, including any folder contents.",
        label: "Delete", danger: true, run: () => removeEntries(topEntries(items)),
      }) },
    );
    const server: MenuAction[] = [
      { label: "Download from server", disabled: !remoteConnected || onDownload === undefined || mapped.length !== items.length,
        run: () => setConfirmation({
          title: "Download from server?",
          description: "Matching server files will replace local copies in the selection.",
          label: "Download", run: () => void runOperation(async () => { await onDownload?.(topEntries(items)); }),
        }) },
      { label: "Upload to server", disabled: !remoteConnected, run: () => void runOperation(() => sendSelected(items)) },
    ];
    for (const excluded of [false, true]) {
      const paths = mapped.filter((entry) => entry.excluded !== excluded).map(({ item }) => item.path);
      server.push({
        label: excluded ? "Exclude from comparison" : "Include in comparison",
        disabled: comparisonRuleSaving || onSetComparisonExcluded === undefined || paths.length === 0,
        run: () => void onSetComparisonExcluded?.(paths, excluded),
      });
    }
    const git: MenuAction[] = [
      { label: "Git diff", run: () => setGitDiffPaths(topEntries(items).map(({ path }) => path)) },
      { label: "Stage changes", run: () => applyGit("stage", items) },
      { label: "Unstage changes", run: () => applyGit("unstage", items) },
      { label: "Discard working changes", run: () => setConfirmation({
        title: "Discard working changes?",
        description: "Git will restore tracked files in the selection from the index. Unstaged edits will be lost.",
        label: "Discard", danger: true, run: () => applyGit("discard", items),
      }) },
    ];
    if (items.some(({ path }) => gitInfo(path) === "conflict")) {
      for (const kind of ["ours", "theirs"] as const) {
        const label = kind === "ours" ? "Use ours" : "Use theirs";
        git.push({ label, run: () => setConfirmation({
          title: label + " for conflicts?",
          description: "Git will replace the conflicting working files with the selected version.",
          label, danger: true, run: () => applyGit(kind, items),
        }) });
      }
    }
    if (onOpenGit !== undefined) git.push({ label: "Open Git", run: onOpenGit });
    return [{ actions: main }, { label: "Server", actions: server }, { label: "Git", actions: git }];
  };

  const activeMenu = menuGroups(contextRows);
  const transferDestination = transfer?.destination;

  return (
    <section aria-label="Local files" className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="border-b border-border/70 bg-card/30 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <h2 className="mr-auto text-xs font-medium">Local files</h2>
          {canManage && folder !== null ? (
            <>
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={operationBusy} onClick={() => startCreate("file")}>New file</Button>
              <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={operationBusy} onClick={() => startCreate("folder")}>New folder</Button>
            </>
          ) : null}
          {supported ? (
            <Button variant="outline" size="sm" className="h-7 px-2 text-xs" disabled={opening} onClick={() => void openFolder(false)}>
              Choose folder
            </Button>
          ) : null}
          {root !== null ? (
            <Button variant="ghost" size="icon" className="size-7" aria-label="Reload local files" title="Reload local files" onClick={() => setManualRefresh((value) => value + 1)}>
              <Icon name="RotateCcw" className="size-3.5" />
            </Button>
          ) : null}
        </div>
        {root !== null && relativePath !== undefined ? (
          <nav aria-label="Local path" className="mt-1 flex items-center gap-1 overflow-x-auto">
            {[root.name, ...localPath].map((part, index) => {
              const path = localPath.slice(0, index).join("/");
              return (
                <Button key={index} variant="ghost" size="sm" className={cn("h-6 px-1 text-xs", dropPath === path && "bg-accent ring-1 ring-ring")}
                  aria-current={index === localPath.length ? "location" : undefined} onClick={() => onNavigate?.(path)}
                  {...(canManage ? dropTarget(path) : {})}>
                  {index > 0 ? <Icon name="ChevronRight" className="size-3" /> : null}
                  {part}
                </Button>
              );
            })}
          </nav>
        ) : trail.length > 0 ? (
          <nav aria-label="Local path" className="mt-1 flex items-center gap-1 overflow-x-auto">
            {trail.map((part, index) => (
              <Button key={index} variant="ghost" size="sm" className="h-6 px-1 text-xs" aria-current={part === folder ? "location" : undefined} onClick={() => navigate(trail.slice(0, index + 1))}>
                {index > 0 ? <Icon name="ChevronRight" className="size-3" /> : null}
                {part.name}
              </Button>
            ))}
          </nav>
        ) : null}
      </div>
      <div className={cn("min-h-0 flex-1 overflow-auto p-2", dropPath === viewRoot && "ring-1 ring-inset ring-ring")}
        onDragOver={(event) => {
          if (!(event.target as Element).closest("[data-local-path]")) dropTarget(viewRoot).onDragOver(event);
        }}
        onDragLeave={dropTarget(viewRoot).onDragLeave}
        onDrop={(event) => {
          if (!(event.target as Element).closest("[data-local-path]")) dropTarget(viewRoot).onDrop(event);
        }}>
        {create === null && operationError !== null ? <p role="alert" className="p-2 text-xs text-destructive">{operationError}</p> : null}
        {error !== null ? <p role="alert" className="p-2 text-xs text-destructive">{error}</p> : null}
        {projectFiles && root === null ? (
          repository === undefined ? (
            <p className="p-2 text-xs text-muted-foreground">Choose an available project repository.</p>
          ) : opening || error === null ? (
            <p className="p-2 text-xs text-muted-foreground">Opening project folder…</p>
          ) : <Button variant="outline" size="sm" onClick={() => setProjectRetry((value) => value + 1)}>Retry</Button>
        ) : !projectFiles && !supported ? (
          <p className="p-2 text-xs text-muted-foreground">Open BB in a compatible desktop browser over HTTPS to browse a local folder.</p>
        ) : missing ? (
          <p className="p-2 text-xs text-muted-foreground">Local folder not found.</p>
        ) : root === null ? (
          <div className="space-y-2 p-2 text-xs text-muted-foreground">
            <p>{opening ? "Opening local folder…" : "Choose a folder on this computer."}</p>
            {saved !== null && !opening ? (
              <Button variant="outline" size="sm" onClick={() => void openFolder(true)}>Reconnect {saved.name}</Button>
            ) : null}
          </div>
        ) : entries === undefined && error === null ? (
          <p className="p-2 text-xs text-muted-foreground">Loading local files…</p>
        ) : entries?.length === 0 ? (
          <p className="p-2 text-xs text-muted-foreground">Empty folder</p>
        ) : entries !== undefined ? (
          <ContextMenu>
          <ContextMenuTrigger asChild disabled={!canManage}>
          <ul className="divide-y divide-border/60 rounded-lg border border-border/80 bg-card" onContextMenuCapture={(event) => {
            const path = (event.target as Element).closest<HTMLElement>("[data-local-path]")?.dataset.localPath;
            if (path === undefined || !canManage) {
              setContextPath(null);
              event.stopPropagation();
              return;
            }
            prepareContext(path);
          }}>
            {rows.map((row) => {
              const { entry, path, depth } = row;
              const name = entry.handle.name;
              const match = matchMapping(mappings, "local", path);
              const mapped = match !== undefined;
              const status = statuses?.get(path);
              const git = gitInfo(path);
              const gitTitle = git === undefined ? undefined : `Git: ${gitStatusLabels[git]}`;
              return (
                <li key={path} data-local-path={path} data-selected={selected.has(path) || undefined}
                  draggable={canManage && !operationBusy}
                  onClickCapture={(event) => {
                    if (!canManage || !event.currentTarget.contains(event.target as Node) || !(event.shiftKey || event.ctrlKey || event.metaKey)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    selectRow(path, event);
                  }}
                  onClick={(event) => {
                    const target = event.target as Element;
                    if (canManage && event.currentTarget.contains(target) && !target.closest("button,input")) selectRow(path, event);
                  }}
                  onDragStart={(event) => {
                    if (!canManage || operationBusy) return;
                    if (!selected.has(path)) prepareContext(path);
                    dragging.current = topEntries(selected.has(path) ? selectedRows : [row]);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-bb-project-entry", path);
                  }}
                  onDragEnd={() => { dragging.current = null; setDropPath(null); }}
                  {...(canManage && entry.kind === "directory" ? dropTarget(path) : {})} data-mapped={mapped || undefined} title={status === "excluded" ? comparisonLabels.excluded : undefined} className={cn(
                  "flex items-center gap-2 py-1.5 pr-2 text-sm hover:bg-accent/40",
                  remoteConnected && relativePath !== undefined && !mapped && "bg-orange-500/5 hover:bg-orange-500/10",
                  remoteConnected && status === "excluded" && "bg-violet-500/10 hover:bg-violet-500/15",
                  selected.has(path) && "outline outline-1 -outline-offset-1 outline-ring",
                  dropPath === path && "bg-accent ring-1 ring-inset ring-ring",
                )} style={{ paddingInlineStart: `min(${8 + depth * 15}px, 24%)` }}>
                  {canManage || entry.kind === "file" ? (
                    <input type="checkbox" aria-label={name} title={`Select ${name}`} checked={selected.has(path)}
                      onClick={(event) => { if (!(event.shiftKey || event.ctrlKey || event.metaKey) || !canManage) selectRow(path, event, true); }}
                      onChange={() => { /* Click and keyboard activation share the selection handler. */ }} />
                  ) : null}
                  {entry.kind === "directory" ? (
                    <>
                      <button type="button" aria-label={`${expanded.has(path) ? "Collapse" : "Expand"} ${name}`} aria-expanded={expanded.has(path)} className="shrink-0 rounded p-0.5 hover:bg-accent max-md:grid max-md:size-8 max-md:place-items-center" onClick={() => void expandDirectory(path, entry.handle)}>
                        <Icon name="ChevronRight" className={cn("size-4", expanded.has(path) && "rotate-90")} />
                      </button>
                      <button type="button" data-git-status={git} title={gitTitle} className="flex min-w-0 items-center gap-2 text-left" onClick={() => {
                        if (relativePath === undefined) {
                          navigate([...trail, entry.handle]);
                        } else onNavigate?.(path);
                      }}>
                        <FileTypeIcon kind="dir" name={name} />
                        <span className={cn("truncate", git && gitStatusColors[git])}>{name}</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <button type="button" data-git-status={git} title={gitTitle} className={cn("flex min-w-0 items-center gap-2 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                        git && gitStatusColors[git],
                      )} onClick={() => onOpenFile(entry.handle, path)}>
                        <LocalFileTypeIcon file={entry.handle} />
                        <span className="truncate">{name}</span>
                      </button>
                    </>
                  )}
                  <ComparisonDot name={name} status={status} onCheck={match?.mapping.localRoot !== undefined && onCheckStatus !== undefined ? () => onCheckStatus(path) : undefined} />
                  {canManage ? (
                    <DropdownMenu.Root onOpenChange={(open) => { if (open) prepareContext(path); }}>
                      <DropdownMenu.Trigger asChild>
                        <Button variant="ghost" size="icon" className="ml-auto size-7 shrink-0" aria-label={`Actions for ${name}`} disabled={operationBusy}>
                          <Icon name="MoreHorizontal" className="size-4" />
                        </Button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                          {path === contextPath ? activeMenu.map((group) => (
                            <DropdownMenu.Group key={group.label ?? "file"}>
                              {group.label === undefined ? null : <>
                                <DropdownMenu.Separator className="my-1 h-px bg-border" />
                                <DropdownMenu.Label className="px-2 py-1 text-xs text-muted-foreground">{group.label}</DropdownMenu.Label>
                              </>}
                              {group.actions.map(({ label, disabled, run }) => (
                                <DropdownMenu.Item key={label} className={fileMenuItem} disabled={disabled || operationBusy} onSelect={run}>{label}</DropdownMenu.Item>
                              ))}
                            </DropdownMenu.Group>
                          )) : null}
                        </DropdownMenu.Content>
                      </DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  ) : null}
                </li>
              );
            })}
          </ul>
          </ContextMenuTrigger>
          {activeMenu.length === 0 ? null : (
            <ContextMenuContent>
              {activeMenu.map((group) => (
                <div key={group.label ?? "file"} role="group" aria-label={group.label ?? "File operations"}>
                  {group.label === undefined ? null : <>
                    <ContextMenuSeparator />
                    <div className="px-2 py-1 text-xs text-muted-foreground" aria-hidden="true">{group.label}</div>
                  </>}
                  {group.actions.map(({ label, disabled, run }) => (
                    <ContextMenuItem key={label} disabled={disabled || operationBusy} onSelect={run}>{label}</ContextMenuItem>
                  ))}
                </div>
              ))}
            </ContextMenuContent>
          )}
          </ContextMenu>
        ) : null}
      </div>
      {folder !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5">
          <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">{selectedRows.length} selected</span>
          <div className="flex flex-wrap justify-end gap-1">
            {canManage && selectedRows.length > 0 ? <>
              <Button variant="outline" size="sm" className="h-7 text-xs" disabled={operationBusy} onClick={() => startTransfer("move", selectedRows)}>Move</Button>
              <Button variant="outline" size="sm" className="h-7 text-xs" disabled={operationBusy} onClick={() => startTransfer("copy", selectedRows)}>Copy</Button>
            </> : null}
            <Button variant="outline" size="sm" className="h-7 text-xs" disabled={!remoteConnected || selectedRows.length === 0 || operationBusy}
              onClick={() => void runOperation(() => sendSelected(selectedRows))}>
              Upload to server
            </Button>
          </div>
        </div>
      ) : null}
      {transfer !== null && transfer.destination === undefined && projectRoot !== null ? (
        <ProjectFolderPicker
          root={projectRoot}
          initialPath={viewRoot}
          mode={transfer.mode}
          invalid={(path) => destinationError(transfer.sources, path)}
          onChoose={(destination) => setTransfer({ ...transfer, destination })}
          onClose={() => setTransfer(null)}
        />
      ) : null}
      {transfer !== null && transferDestination !== undefined ? (
        <ConfirmDialog
          open
          title={transfer.mode === "move" ? "Confirm move" : "Confirm copy"}
          description={`${transfer.mode === "move" ? "Move" : "Copy"} ${selectionLabel(transfer.sources)} to “${transferDestination || projectRoot?.name}”?`}
          confirmLabel={transfer.mode === "move" ? "Move" : "Copy"}
          confirmVariant="default"
          onConfirm={() => doTransfer(transfer, transferDestination)}
          onClose={() => setTransfer(null)}
        />
      ) : null}
      {gitDiffPaths !== null && gitDestination !== undefined ? (
        <ProjectSelectionDiff destination={gitDestination} paths={gitDiffPaths} onClose={() => setGitDiffPaths(null)} />
      ) : null}
      {confirmation !== null ? (
        <ConfirmDialog
          open
          title={confirmation.title}
          description={confirmation.description}
          confirmLabel={confirmation.label}
          confirmVariant={confirmation.danger ? "destructive" : "default"}
          onConfirm={confirmation.run}
          onClose={() => setConfirmation(null)}
        />
      ) : null}
      <Dialog open={create !== null} onOpenChange={(open) => {
        if (!open && !mutating.current) { setCreate(null); setOperationError(null); }
      }}>
        {create !== null ? (
          <DialogContent className="w-full max-w-sm">
            <DialogHeader>
              <DialogTitle>{create.kind === "rename" ? "Rename" : create.kind === "file" ? "New file" : "New folder"}</DialogTitle>
              <DialogDescription>Location: {create.parent || projectRoot?.name}</DialogDescription>
            </DialogHeader>
            <form className="space-y-4" onSubmit={(event) => { event.preventDefault(); saveName(); }}>
              <Input aria-label="Name" autoFocus value={newName} disabled={operationBusy} onChange={(event) => setNewName(event.target.value)} />
              {operationError !== null ? <p role="alert" className="text-sm text-destructive">{operationError}</p> : null}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={operationBusy} onClick={() => { setCreate(null); setOperationError(null); }}>Cancel</Button>
                <Button type="submit" disabled={!validName || operationBusy || (create.kind === "rename" && baseName(create.from) === newName)}>{create.kind === "rename" ? "Rename" : "Create"}</Button>
              </DialogFooter>
            </form>
          </DialogContent>
        ) : null}
      </Dialog>
    </section>
  );
}
