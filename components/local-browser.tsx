import { Fragment, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type DragEvent, type ReactNode, type RefObject } from "react";
import { experimental_copyToClipboard, useRpc, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { usePortalScopeProps } from "../lib/portal-scope";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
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
import { isWindowsProjectPath, projectFolderHandle, projectFilePath, validProjectEntryName, type ProjectFolderHandle } from "./project-files";
import { workspaceGitContract, type GitDestination } from "../lib/git-contract";
import { ComparisonDot } from "./comparison-dot";
import { FileTypeIcon, LocalFileTypeIcon } from "./file-type-icon";
import { comparisonLabels, isExcluded, matchMapping, type ComparisonStatus, type VisibleComparisonEntry } from "./compare-files";
import type { FolderMapping } from "../contract";
import { mappingRelative } from "./project-folders";
import { cn } from "@/lib/utils";
import { editLocalGitignore, useLocalGit } from "./local-git";
import { gitStatusColors, gitStatusLabels, useProjectGitTree } from "./git-file-data";
import { useWorkspaceToast } from "./workspace-toast";
import { ConfirmDialog } from "./confirm-dialog";
import { ProjectFolderPicker } from "./project-folder-picker";
import { FolderPathDialog } from "./folder-path-dialog";
import { focusFileTree, navigateFileTree, revealTreeRow, useFileTreeRefreshShortcut } from "./file-tree-keyboard";
import type { FileAction as MenuAction, FileMenuGroup as MenuGroup } from "./file-menu";
import { fileRowSurface, fileRowTint, FileTreeIcon, fileTreeColumns, fileTreeName, fileTreeRowStyle, fileTreeSlot } from "./file-tree-layout";
import { createFileNameSearch, FileNameSearch, fileNamePattern, highlightFileName } from "./file-name-search";
import { ProjectSelectionDiff } from "./project-selection-diff";
import { baseName, errorMessage, joinRel, parentRel, parsePathInput, segmentsRel } from "./utils";

export type SelectedLocalFile = { handle: LocalFileHandle; path: string };

export type SelectedProjectEntry = { entry: LocalEntry; path: string };
type LocalTreeRow = SelectedProjectEntry & { depth: number };
type TransferMode = "move" | "copy";
type Transfer = { mode: TransferMode; sources: LocalTreeRow[]; destination?: string };
export type LocalFileActions = (items: SelectedProjectEntry[], directory?: string) => MenuGroup[];
type Confirmation = { title: string; description: string; label: string; danger?: boolean; run: () => void };
type NameOperation = { kind: "file" | "folder"; parent: string } | { kind: "rename"; parent: string; from: string };

function selectionLabel(items: readonly SelectedProjectEntry[]) {
  return items.length === 1 ? `“${baseName(items[0].path)}”` : `${items.length} items`;
}
const fileMenuItem = "cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-accent data-[disabled]:opacity-50";

export function LocalBrowser({
  treeRef,
  actionRef,
  onFilesChanged,
  projectPathPrefix = "",
  switchTree,
  remoteConnected,
  refreshVersion,
  onDirectoryChange,
  onUpload,
  onDownload,
  onOpenGit,
  onFindInFiles,
  renderRepositoryControls,
  projectId,
  repository,
  gitDestination,
  relativePath,
  mappedPath,
  onNavigate,
  checkoutBrowser,
  initialSelection,
  onVisibleEntries,
  onProjectRootChange,
  mappings = [],
  statuses,
  onCheckStatuses,
  comparisonRuleSaving,
  onSetComparisonExcluded,
  onOpenFile,
  onPreviewFile,
}: {
  treeRef?: RefObject<HTMLDivElement | null>;
  actionRef?: RefObject<LocalFileActions | null>;
  onFilesChanged?: () => void;
  projectPathPrefix?: string;
  switchTree?: (backward: boolean) => boolean;
  remoteConnected: boolean;
  refreshVersion: number;
  onDirectoryChange: (directory: LocalFolderHandle | null) => void;
  onUpload: (files: SelectedLocalFile[], emptyFolders?: string[]) => Promise<void>;
  onDownload?: (entries: SelectedProjectEntry[]) => Promise<void>;
  onOpenGit?: () => void;
  onFindInFiles?: (relativeDir: string) => void;
  renderRepositoryControls?: (path: string | undefined, clearSelection: () => void, refresh: number) => ReactNode;
  projectId?: string;
  repository?: { hostId: string; rootPath: string };
  gitDestination?: GitDestination;
  relativePath?: string;
  mappedPath?: string;
  onNavigate?: (path: string) => void;
  checkoutBrowser?: { rootPath: string; prefix: string; folder: LocalFolderHandle; navigate: (path: string, selectPath?: string) => void };
  initialSelection?: string;
  onVisibleEntries?: (entries: readonly VisibleComparisonEntry[]) => void;
  onProjectRootChange?: (root: ProjectFolderHandle | null) => void;
  mappings?: readonly FolderMapping[];
  statuses?: ReadonlyMap<string, ComparisonStatus>;
  onCheckStatuses?: (paths: readonly string[]) => void;
  comparisonRuleSaving?: boolean;
  onSetComparisonExcluded?: (paths: string[], excluded: boolean) => void;
  onOpenFile: (file: LocalFileHandle, path: string, view?: "local") => void;
  onPreviewFile?: (file: LocalFileHandle, path: string) => void;
}) {
  const [contextPath, setContextPath] = useState<string | null>(null);
  const sdk = useSdk();
  const rpc = useRpc<typeof workspaceGitContract>();
  const portalScope = usePortalScopeProps();
  const toast = useWorkspaceToast(true);
  const projectFiles = projectId !== undefined;
  const supported = !projectFiles && canPickLocalDirectory();
  const [projectRoot, setProjectRoot] = useState<ProjectFolderHandle | null>(null);
  const [projectRetry, setProjectRetry] = useState(0);
  const [saved, setSaved] = useState<LocalDirectory | null>(null);
  const [trail, setTrail] = useState<LocalFolderHandle[]>([]);
  const [pathPickerOpen, setPathPickerOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [listing, setListing] = useState<{ folder: LocalFolderHandle; entries: LocalEntry[] } | null>(null);
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set());
  const ownTree = useRef<HTMLDivElement>(null);
  const tree = treeRef ?? ownTree;
  const pendingParent = useRef<string | null>(initialSelection ?? null);
  const selectionAnchor = useRef<string | null>(null);
  const activePath = useRef<string | null>(null);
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
  const folder = relativePath === undefined ? trail.at(-1) ?? null
    : relativePath === "" ? root : resolved?.folder ?? null;
  const selectionFolder = relativePath === undefined ? folder : root;
  const missing = resolved !== null && folder === null;
  const entries = listing?.folder === folder ? listing?.entries : undefined;
  const localPath = relativePath === undefined ? trail.slice(1).map(({ name }) => name) : segmentsRel(relativePath);
  const checkoutDepth = segmentsRel(checkoutBrowser?.prefix ?? "").length;
  const breadcrumbs = [...segmentsRel(checkoutBrowser?.prefix ?? ""), ...localPath];
  const pathPickerRoot = checkoutBrowser?.folder ?? root;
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
  const searchPattern = fileNamePattern(query);
  const selectedRows = rows.filter(({ path }) => selected.has(path));
  const contextRows = selected.has(contextPath ?? "") ? selectedRows : rows.filter(({ path }) => path === contextPath);
  const refreshSelection = () => onCheckStatuses?.(selectedRows.map(({ path }) => path));
  const refreshShortcut = useFileTreeRefreshShortcut(tree, refreshSelection);
  const gitRefresh = manualRefresh + refreshVersion + mutationRefresh;
  const gitInfo = useProjectGitTree(root === null ? undefined : gitDestination, gitRefresh);
  const localGitDirectory = localPath.join("/");
  const { statuses: localGitInfo, initialized: localGitInitialized } = useLocalGit(projectFiles ? null : root, rows, localGitDirectory, gitRefresh);
  const gitStatus = (path: string) => projectFiles ? gitInfo(path) : localGitInfo.get(joinRel(localGitDirectory, path));

  const { hostId, rootPath } = repository ?? {};
  const canManage = projectRoot !== null && hostId !== undefined && rootPath !== undefined && gitDestination !== undefined;
  const windows = rootPath !== undefined && isWindowsProjectPath(rootPath);
  const comparable = (path: string) => windows ? path.toLowerCase() : path;
  const validName = validProjectEntryName(newName, windows);
  useEffect(() => {
    if (hostId === undefined || rootPath === undefined || gitDestination === undefined) return;
    const controller = new AbortController();
    setOpening(true);
    setError(null);
    const readDirectory = (path: string) => rpc.call("project_directory", { ...gitDestination, path });
    void readDirectory("").then((initial) => {
      if (!controller.signal.aborted) {
        setProjectRoot(projectFolderHandle(sdk, hostId, initial.directory, readDirectory, initial));
      }
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    }).finally(() => {
      if (!controller.signal.aborted) setOpening(false);
    });
    return () => controller.abort();
  }, [sdk, rpc, hostId, rootPath, gitDestination, projectRetry]);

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
    setError(null);
    if (relativePath === "") return;
    let active = true;
    const openRootOnFailure = relativePath === mappedPath ? onNavigate : undefined;
    void lookupLocalDirectory(root, relativePath).then((next) => {
      if (!active) return;
      if (next === null && openRootOnFailure !== undefined) openRootOnFailure("");
      else setMappedFolder({ path: relativePath, root, folder: next });
    }).catch((cause) => {
      if (!active) return;
      if (openRootOnFailure !== undefined) openRootOnFailure("");
      else {
        setMappedFolder(null);
        setError(errorMessage(cause));
      }
    });
    return () => { active = false; };
  }, [root, relativePath, mappedPath, onNavigate, manualRefresh, refreshVersion]);

  useEffect(() => {
    if (onVisibleEntries === undefined) return;
    onVisibleEntries(rows.map(({ path, entry }) => ({ path, file: entry.kind === "file" })));
  }, [rows, onVisibleEntries]);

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
    activePath.current = null;
    setContextPath(null);
  }, [selectionFolder, relativePath]);

  useEffect(() => {
    if (entries === undefined) return;
    const listedPaths = new Set(rows.map(({ path }) => path));
    setSelected((previous) => {
      const present = [...previous].filter((path) => listedPaths.has(path));
      return present.length === previous.size ? previous : new Set(present);
    });
  }, [entries, rows]);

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

  const goToCrumb = (index: number) => {
    if (checkoutBrowser !== undefined && index < checkoutDepth) {
      checkoutBrowser.navigate(breadcrumbs.slice(0, index).join("/"));
    } else if (relativePath === undefined) {
      navigate(trail.slice(0, index + 1));
    } else {
      onNavigate?.(breadcrumbs.slice(checkoutDepth, index).join("/"));
    }
  };

  const readPathFolders = useCallback(async (path: string) => {
    const directory = pathPickerRoot === null ? null : await lookupLocalDirectory(pathPickerRoot, path);
    if (directory === null) throw new Error("This folder is unavailable.");
    const entries = await listLocalDirectory(directory);
    return { folders: entries.flatMap(({ kind, handle }) => kind === "directory" ? [handle.name] : []) };
  }, [pathPickerRoot]);

  const choosePath = async (path: string) => {
    if (checkoutBrowser !== undefined) {
      const prefix = checkoutBrowser.prefix;
      const withinRepository = mappingRelative(windows ? prefix.toLowerCase() : prefix, windows ? path.toLowerCase() : path) !== null;
      if (withinRepository) onNavigate?.(segmentsRel(path).slice(checkoutDepth).join("/"));
      else checkoutBrowser.navigate(path);
    } else if (relativePath !== undefined) {
      onNavigate?.(path);
    } else if (root !== null) {
      const next = [root];
      let directory = root;
      for (const segment of segmentsRel(path)) {
        directory = await directory.getDirectoryHandle(segment);
        next.push(directory);
      }
      navigate(next);
    }
    setPathPickerOpen(false);
  };

  const parseLocalPath = (value: string) => {
    const base = checkoutBrowser?.rootPath ?? rootPath ?? "/";
    if (!windows) return parsePathInput(value, base);
    const path = value.trim().replaceAll("\\", "/");
    const normalizedRoot = base.replaceAll("\\", "/").replace(/\/+$/, "");
    const folded = path.toLowerCase();
    const foldedRoot = normalizedRoot.toLowerCase();
    if (folded === foldedRoot || folded.startsWith(foldedRoot + "/")) {
      return parsePathInput(path.slice(normalizedRoot.length), "/");
    }
    if (/^[a-z]:|^\/\//i.test(path)) throw new Error("Choose a folder inside the project root.");
    return parsePathInput(path, "/");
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
      if (activePath.current?.startsWith(path + "/")) activePath.current = path;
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

  const selectRow = (path: string, keys?: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, toggle = false) => {
    activePath.current = path;
    const additive = keys?.ctrlKey || keys?.metaKey;
    const start = keys?.shiftKey ? rows.findIndex((row) => row.path === selectionAnchor.current) : -1;
    const end = start >= 0 ? rows.findIndex((row) => row.path === path) : -1;
    if (start >= 0 && end >= 0) {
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

  const search = createFileNameSearch({
    rows, name: ({ entry }) => entry.handle.name, query, setQuery, activePath, tree,
    select: ({ path }) => selectRow(path),
  });

  useEffect(() => {
    const path = pendingParent.current;
    if (path === null || !rows.some((row) => row.path === path)) return;
    pendingParent.current = null;
    selectionAnchor.current = path;
    activePath.current = path;
    setSelected(new Set([path]));
    revealTreeRow(tree.current, path);
  }, [tree, rows]);

  const revealParent = () => {
    if (relativePath !== undefined && relativePath !== "" && onNavigate !== undefined) {
      pendingParent.current = relativePath;
      setQuery("");
      onNavigate(parentRel(relativePath));
    } else if (relativePath === "" && checkoutBrowser !== undefined) {
      setQuery("");
      checkoutBrowser.navigate(parentRel(checkoutBrowser.prefix), checkoutBrowser.prefix);
    } else if (relativePath === undefined && trail.length > 1) {
      pendingParent.current = trail.at(-1)!.name;
      setQuery("");
      navigate(trail.slice(0, -1));
    }
  };

  const prepareContext = (path: string) => {
    if (!selected.has(path)) {
      selectionAnchor.current = path;
      activePath.current = path;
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
      onFilesChanged?.();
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

  const startCreate = (kind: "file" | "folder", parent = viewRoot) => {
    setOperationError(null);
    setNewName("");
    setCreate({ kind, parent });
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
    const visit = async ({ path, entry }: SelectedProjectEntry, rootItem = false) => {
      const match = matchMapping(mappings, "local", path);
      if (match !== undefined && isExcluded(match)) {
        if (rootItem) throw new Error(`Excluded from mapping: ${path}`);
        return;
      }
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
    for (const item of topEntries(items)) await visit(item, true);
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

  const gitIgnoreMenu = ({ path, entry }: SelectedProjectEntry): MenuAction[] => {
    const name = baseName(path).toLowerCase();
    if (name === ".gitignore" || path.toLowerCase().split("/").includes(".git") || entry.handle.kind === "directory" && entry.handle.gitRepository) return [];
    const status = gitStatus(path);
    if (status !== "ignored" && status !== "untracked" && entry.kind !== "directory") return [];
    const ignored = status !== "ignored";
    return [{
      label: ignored ? "Add to .gitignore" : "Remove from .gitignore",
      run: () => void runOperation(async () => {
        try {
          const directory = entry.kind === "directory";
          if (gitDestination !== undefined) {
            const result = await rpc.call("git_action", { ...gitDestination, action: { kind: "set-ignore", path, directory, ignored } });
            if (result.exitCode !== 0) throw new Error(result.output || "Could not update .gitignore.");
          } else if (root !== null) {
            await editLocalGitignore(root, joinRel(localGitDirectory, path), directory, ignored);
          }
        } catch (cause) {
          toast.error(errorMessage(cause));
        }
      }),
    }];
  };

  const menuGroups = (items: LocalTreeRow[]): MenuGroup[] => {
    if (items.length === 0) return [];
    const single = items.length === 1 ? items[0] : undefined;
    const ignoreActions = single === undefined ? [] : gitIgnoreMenu(single);
    if (!projectFiles) return ignoreActions.length ? [{ actions: ignoreActions }] : [];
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
      if (onFindInFiles) main.push({ label: "Find in files…", run: () => onFindInFiles(single.path) });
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
    const hasExcluded = mapped.some((entry) => entry.excluded);
    const server: MenuAction[] = [
      { label: "Download from server", disabled: !remoteConnected || onDownload === undefined || mapped.length !== items.length || hasExcluded,
        run: () => setConfirmation({
          title: "Download from server?",
          description: "Matching server files will replace local copies in the selection.",
          label: "Download", run: () => void runOperation(async () => { await onDownload?.(topEntries(items)); }),
        }) },
      { label: "Upload to server", disabled: !remoteConnected || hasExcluded, run: () => void runOperation(() => sendSelected(items)) },
    ];
    if (onCheckStatuses !== undefined && items.some(({ path }) => statuses?.has(path) && statuses.get(path) !== "excluded")) {
      server.unshift({ label: "Refresh comparison status", run: () => onCheckStatuses(items.map(({ path }) => path)) });
    }
    if (onSetComparisonExcluded !== undefined) {
      for (const excluded of [false, true]) {
        const paths = mapped.filter((entry) => entry.excluded !== excluded).map(({ item }) => item.path);
        if (paths.length === 0) continue;
        server.push({
          label: excluded ? "Exclude from comparison" : "Include in comparison",
          disabled: comparisonRuleSaving,
          run: () => void onSetComparisonExcluded(paths, excluded),
        });
      }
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
    git.push(...ignoreActions);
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
    const paths: MenuAction[] = [];
    if (single && rootPath !== undefined) {
      const addPath = (label: string, value: string) => paths.push({
        label, run: () => void experimental_copyToClipboard({ text: value || "." }),
      });
      addPath("Copy full path", projectFilePath(rootPath, single.path));
      const projectPath = joinRel(projectPathPrefix, single.path);
      addPath("Copy project-relative path", projectPath);
      const match = matchMapping(mappings, "local", single.path);
      if (match) {
        const originalRoot = match.mapping.checkoutLocalRoot;
        const relative = originalRoot === undefined ? match.relative : mappingRelative(originalRoot, projectPath) ?? match.relative;
        addPath("Copy mapping-relative path", relative);
      }
    }
    return [{ actions: main }, { label: "Deployment", actions: server },
      ...(paths.length ? [{ label: "Copy path", actions: paths }] : []), { label: "Git", actions: git }];
  };

  useImperativeHandle(actionRef, () => (items, directory) => {
    if (!canManage || operationBusy) return [];
    if (items.length > 0) return menuGroups(items.map((item) => ({ ...item, depth: 0 })));
    if (directory === undefined) return [];
    return [{ actions: [
      { label: "New file", run: () => startCreate("file", directory) },
      { label: "New folder", run: () => startCreate("folder", directory) },
      ...(onFindInFiles ? [{ label: "Find in files…", run: () => onFindInFiles(directory) }] : []),
    ] }];
  });
  const activeMenu = menuGroups(contextRows);
  const transferDestination = transfer?.destination;
  const contextFilePath = rootPath === undefined ? undefined : projectFilePath(rootPath,
    activePath.current !== null && selected.has(activePath.current) ? activePath.current : viewRoot);

  return (
    <section aria-label="Local files" {...refreshShortcut} onClickCapture={(event) => focusFileTree(event, tree.current)} className="@container flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="shrink-0 space-y-1 border-b border-border/70 bg-card/30 p-1">
        <div className="flex flex-wrap items-center gap-1 px-1">
          <div className="mr-auto flex min-w-0 flex-wrap items-center gap-1.5">
            <h2 className="shrink-0 text-xs font-medium">Local files</h2>
            {renderRepositoryControls?.(contextFilePath, () => {
              activePath.current = null;
              selectionAnchor.current = null;
              setSelected(new Set());
            }, refreshVersion + manualRefresh + mutationRefresh)}
          </div>
          {canManage && folder !== null ? (
            <>
              <Button variant="outline" size="sm" className="h-5.5 px-1.5 text-xs pointer-coarse:h-9" disabled={operationBusy} onClick={() => startCreate("file")}>New file</Button>
              <Button variant="outline" size="sm" className="h-5.5 px-1.5 text-xs pointer-coarse:h-9" disabled={operationBusy} onClick={() => startCreate("folder")}>New folder</Button>
            </>
          ) : null}
          {supported ? (
            <Button variant="outline" size="sm" className="h-5.5 px-1.5 text-xs pointer-coarse:h-9" disabled={opening} onClick={() => void openFolder(false)}>
              Choose folder
            </Button>
          ) : null}
          {root !== null ? (
            <Button variant="ghost" size="icon" className="size-5.5 pointer-coarse:size-9" aria-label="Reload local files" title="Reload local files" onClick={() => setManualRefresh((value) => value + 1)}>
              <Icon name="RotateCcw" className="size-3.5" />
            </Button>
          ) : null}
        </div>
        {root !== null && (
          <div className="flex items-center gap-1">
            <div className="flex min-w-0 flex-1 items-center gap-1">
              <nav aria-label="Local path" className="flex h-6 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-input/80 bg-background/60 px-0.5 pointer-coarse:h-9">
                <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8" aria-label="Choose local path"
                  title="Go to local folder" aria-haspopup="dialog" onClick={() => setPathPickerOpen(true)}>
                  <Icon name="FolderOpen" aria-hidden="true" />
                </Button>
                <Button variant="ghost" size="sm" className={cn("h-5 shrink-0 gap-0.5 px-1 text-xs pointer-coarse:h-8", dropPath === "" && "bg-accent ring-1 ring-ring")}
                  aria-label="Local root" aria-current={breadcrumbs.length === 0 ? "location" : undefined} title={checkoutBrowser?.rootPath ?? rootPath ?? root.name}
                  onClick={() => goToCrumb(0)} {...(canManage && checkoutDepth === 0 ? dropTarget("") : {})}>
                  <span>Root</span>
                </Button>
                {breadcrumbs.length > 1 && (
                  <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8 @lg:hidden"
                    aria-label="Go to parent folder" title={breadcrumbs.slice(0, -1).join("/")} onClick={() => goToCrumb(breadcrumbs.length - 1)}>
                    <Icon name="ArrowUp" aria-hidden="true" />
                  </Button>
                )}
                {breadcrumbs.map((part, index) => {
                  const path = breadcrumbs.slice(0, index + 1).join("/");
                  const dropFolder = index + 1 < checkoutDepth ? undefined : breadcrumbs.slice(checkoutDepth, index + 1).join("/");
                  const current = index === breadcrumbs.length - 1;
                  return (
                    <span key={path} className={cn("min-w-0 items-center", current ? "flex" : "hidden @lg:flex")}>
                      <Icon name="ChevronRight" className="hidden size-3 shrink-0 text-muted-foreground @lg:block" />
                      <Button variant="ghost" size="sm" className={cn("h-5 min-w-0 gap-0.5 px-1 text-xs pointer-coarse:h-8", dropPath === dropFolder && "bg-accent ring-1 ring-ring")}
                        aria-current={current ? "location" : undefined} title={path}
                        onClick={() => current ? setPathPickerOpen(true) : goToCrumb(index + 1)}
                        {...(canManage && dropFolder !== undefined ? dropTarget(dropFolder) : {})}>
                        <span className="max-w-32 truncate">{part}</span>
                      </Button>
                    </span>
                  );
                })}
              </nav>
            </div>
            <FileNameSearch {...search} switchTree={switchTree} />
          </div>
        )}
      {!canManage && folder !== null && selectedRows.length > 0 ? (
        <div className="flex shrink-0 items-center justify-between gap-1 px-1 py-0.5">
          <span className="shrink-0 text-xs text-muted-foreground" aria-live="polite">{selectedRows.length} selected</span>
          <div className="flex min-w-0 overflow-x-auto justify-end gap-1">
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={!remoteConnected || operationBusy || selectedRows.some(({ path }) => {
              const match = matchMapping(mappings, "local", path);
              return match !== undefined && isExcluded(match);
            })}
              onClick={() => void runOperation(() => sendSelected(selectedRows))}>
              Upload to server
            </Button>
          </div>
        </div>
      ) : null}
      </div>
      {pathPickerRoot !== null && pathPickerOpen && (
        <FolderPathDialog side="local" initialPath={breadcrumbs.join("/")}
          rootName={`${pathPickerRoot.name} (root)`} parsePath={parseLocalPath} readFolders={readPathFolders}
          onClose={() => setPathPickerOpen(false)} onChoose={choosePath} />
      )}
      <div ref={tree} tabIndex={0} role="group" aria-label="Local file tree"
        onKeyDown={(event) => navigateFileTree(event, {
          rows, currentPath: activePath.current, expanded,
          isFolder: ({ entry }) => entry.kind === "directory",
          toggleFolder: ({ path, entry }) => { if (entry.kind === "directory") void expandDirectory(path, entry.handle); },
          activate: ({ path, entry }) => {
            if (entry.kind === "directory") void expandDirectory(path, entry.handle);
            else onOpenFile(entry.handle, path);
          },
          select: ({ path }, keys) => selectRow(path, keys),
          revealParent, switchTree, search,
        })}
        className={cn("min-h-0 flex-1 overflow-auto p-1 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-blue-500/50", dropPath === viewRoot && "ring-1 ring-inset ring-ring")}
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
          <ContextMenuTrigger asChild disabled={!canManage && !localGitInitialized}>
          <ul className={cn(fileTreeColumns, "overflow-x-auto divide-y divide-border/60 rounded-lg border border-border/80 bg-card")} onContextMenuCapture={(event) => {
            const path = (event.target as Element).closest<HTMLElement>("[data-local-path]")?.dataset.localPath;
            if (path === undefined || (!canManage && !localGitInitialized)) {
              setContextPath(null);
              event.stopPropagation();
              return;
            }
            prepareContext(path);
          }}>
            {rows.map((row) => {
              const { entry, path, depth } = row;
              const name = entry.handle.name;
              const highlightedName = highlightFileName(name, searchPattern);
              const match = matchMapping(mappings, "local", path);
              const mapped = match !== undefined;
              const status = statuses?.get(path);
              const tint = remoteConnected && status === "excluded"
                ? "excluded"
                : remoteConnected && relativePath !== undefined && !mapped
                  ? "unmapped"
                  : undefined;
              const checkSelection = selected.has(path) && selectedRows.length > 1;
              const git = gitStatus(path);
              const gitTitle = git === undefined || git === "ignored" ? undefined : `Git: ${gitStatusLabels[git]}`;
              return (
                <li key={path} data-tree-path={path} data-local-path={path} data-selected={selected.has(path) || undefined}
                  draggable={canManage && !operationBusy}
                  onClickCapture={(event) => {
                    if (!event.currentTarget.contains(event.target as Node) || !(event.shiftKey || event.ctrlKey || event.metaKey)) return;
                    event.preventDefault();
                    event.stopPropagation();
                    selectRow(path, event);
                  }}
                  onClick={(event) => {
                    const target = event.target as Element;
                    const control = target.closest("button,input");
                    if (!event.currentTarget.contains(target) || (control !== null && !control.hasAttribute("data-select-row"))) return;
                    selectRow(path, event);
                    if (!event.altKey && event.detail <= 1 && entry.kind === "file") onPreviewFile?.(entry.handle, path);
                  }}
                  onDoubleClick={(event) => {
                    if (event.shiftKey || event.ctrlKey || event.metaKey) return;
                    const target = event.target as Element;
                    const control = target.closest("button,input");
                    if (!event.currentTarget.contains(target) || (control !== null && !control.hasAttribute("data-activate-row"))) return;
                    if (entry.kind === "directory") void expandDirectory(path, entry.handle);
                    else onOpenFile(entry.handle, path);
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
                  "relative flex min-h-[22px] items-center gap-1 pr-1 text-xs leading-4 pointer-coarse:min-h-10 pointer-coarse:text-sm",
                  fileRowSurface(tint),
                  dropPath === path && "bg-accent ring-1 ring-inset ring-ring",
                )} style={{ ...fileTreeRowStyle(depth), ...fileRowTint(tint) }}>
                  <input type="checkbox" className="peer sr-only" aria-label={`Select ${name}`} checked={selected.has(path)}
                    onClick={(event) => { if (!(event.shiftKey || event.ctrlKey || event.metaKey)) selectRow(path, event, true); }}
                    onChange={() => { /* Click and keyboard activation share the selection handler. */ }} />
                  {entry.kind === "directory" ? (
                    <>
                      <button type="button" data-select-row aria-label={`${expanded.has(path) ? "Collapse" : "Expand"} ${name}`} aria-expanded={expanded.has(path)} className={cn(fileTreeSlot, "grid h-(--file-tree-slot) place-items-center rounded border-0 p-0 hover:bg-accent")} onClick={() => void expandDirectory(path, entry.handle)}>
                        <Icon name="ChevronRight" className={cn("size-3.5", expanded.has(path) && "rotate-90")} />
                      </button>
                      <button type="button" data-select-row data-activate-row data-git-status={git} title={gitTitle} aria-label={name} className={cn(fileTreeName, "rounded-sm text-left peer-focus-visible:ring-1 peer-focus-visible:ring-ring pointer-coarse:min-h-9")}
                        aria-expanded={expanded.has(path)}>
                        <FileTreeIcon><FileTypeIcon kind="dir" name={name} gitRepository={entry.handle.gitRepository} /></FileTreeIcon>
                        <span className={cn("truncate", git && gitStatusColors[git])}>{highlightedName}</span>
                      </button>
                    </>
                  ) : (
                    <>
                      <span aria-hidden="true" className={fileTreeSlot} />
                      <button type="button" data-select-row data-activate-row data-git-status={git} title={gitTitle} aria-label={name} className={cn(fileTreeName, "rounded-sm text-left hover:underline peer-focus-visible:ring-1 peer-focus-visible:ring-ring pointer-coarse:min-h-9 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                      )}>
                        <FileTreeIcon><LocalFileTypeIcon file={entry.handle} /></FileTreeIcon>
                        <span className={cn("truncate", git && gitStatusColors[git])}>{highlightedName}</span>
                      </button>
                    </>
                  )}
                  <ComparisonDot name={name} status={status} checkSelection={checkSelection}
                    onCheck={onCheckStatuses === undefined ? undefined : checkSelection ? refreshSelection : () => onCheckStatuses([path])} />
                  {canManage || localGitInitialized && gitIgnoreMenu(row).length > 0 ? (
                    <DropdownMenu.Root onOpenChange={(open) => { if (open) prepareContext(path); }}>
                      <DropdownMenu.Trigger asChild>
                        <Button variant="ghost" size="icon" className="ml-auto size-5 shrink-0 pointer-coarse:size-9" aria-label={`Actions for ${name}`} disabled={operationBusy}>
                          <Icon name="MoreHorizontal" className="size-4" />
                        </Button>
                      </DropdownMenu.Trigger>
                      <DropdownMenu.Portal>
                        <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                          {path === contextPath ? activeMenu.map((group, index) => group.label === undefined ? (
                            <DropdownMenu.Group key="file">
                              {group.actions.map(({ label, disabled, run }) => (
                                <DropdownMenu.Item key={label} className={fileMenuItem} disabled={disabled || operationBusy} onSelect={run}>{label}</DropdownMenu.Item>
                              ))}
                            </DropdownMenu.Group>
                          ) : (
                            <Fragment key={group.label}>
                              {index > 0 && activeMenu[index - 1]?.label === undefined ? <DropdownMenu.Separator className="my-1 h-px bg-border" /> : null}
                              <DropdownMenu.Sub>
                                <DropdownMenu.SubTrigger className={cn(fileMenuItem, "flex items-center data-[state=open]:bg-accent")}>
                                  <span>{group.label}</span>
                                  <Icon name="ChevronRight" className="ml-auto size-3.5 text-muted-foreground" />
                                </DropdownMenu.SubTrigger>
                                <DropdownMenu.Portal>
                                  <DropdownMenu.SubContent {...portalScope} sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                                    {group.actions.map(({ label, disabled, run }) => (
                                      <DropdownMenu.Item key={label} className={fileMenuItem} disabled={disabled || operationBusy} onSelect={run}>{label}</DropdownMenu.Item>
                                    ))}
                                  </DropdownMenu.SubContent>
                                </DropdownMenu.Portal>
                              </DropdownMenu.Sub>
                            </Fragment>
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
              {activeMenu.map((group, index) => group.label === undefined ? (
                <div key="file" role="group" aria-label="File operations">
                  {group.actions.map(({ label, disabled, run }) => (
                    <ContextMenuItem key={label} disabled={disabled || operationBusy} onSelect={run}>{label}</ContextMenuItem>
                  ))}
                </div>
              ) : (
                <Fragment key={group.label}>
                  {index > 0 && activeMenu[index - 1]?.label === undefined ? <ContextMenuSeparator /> : null}
                  <ContextMenuSub>
                    <ContextMenuSubTrigger>{group.label}</ContextMenuSubTrigger>
                    <ContextMenuSubContent>
                      {group.actions.map(({ label, disabled, run }) => (
                        <ContextMenuItem key={label} disabled={disabled || operationBusy} onSelect={run}>{label}</ContextMenuItem>
                      ))}
                    </ContextMenuSubContent>
                  </ContextMenuSub>
                </Fragment>
              ))}
            </ContextMenuContent>
          )}
          </ContextMenu>
        ) : null}
      </div>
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
