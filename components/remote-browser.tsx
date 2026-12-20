// Remote directory browser: breadcrumb navigation, dir listing, row
// actions (open, rename, delete), name search, and a right-click context
// menu with the create tools (new file / new folder), uploads, and downloads.
// Uploads hand off to the shared upload store; their progress lives in the
// left sidebar's "Upload Status" section.
import { useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type ChangeEvent, type ReactNode, type RefObject } from "react";
import {
  experimental_copyToClipboard,
  experimental_saveFile,
  experimental_useAppPanel,
  experimental_usePluginId,
  useRpc,
} from "@get-bb/plugin-sdk/app";
import { useWorkspaceToast } from "./workspace-toast";
import type { rpcContract } from "../server";
import { type ConfigView, type FolderMapping, type FsEntry } from "../contract";
import { Button } from "@/components/ui/button";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "./confirm-dialog";
import { clearDirtyDraft, getDirtyDraft } from "./draft-store";
import { EmptyState, LoadingState } from "./empty-state";
import { collectDownload, openDownload, trackZipFile } from "./download";
import { copyRemoteToLocal, downloadUrl, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { FolderPathDialog } from "./folder-path-dialog";
import { focusFileTree, navigateFileTree, revealTreeRow, useFileTreeRefreshShortcut } from "./file-tree-keyboard";
import { FileMenuItems, type FileAction, type FileMenuGroup } from "./file-menu";
import { fileRowSurface, fileRowTint, FileTreeIcon, fileTreeColumns, fileTreeName, fileTreeRowStyle, fileTreeSlot } from "./file-tree-layout";
import { createFileNameSearch, FileNameSearch, fileNamePattern, highlightFileName } from "./file-name-search";
import { ComparisonDot } from "./comparison-dot";
import { FileTypeIcon, PhpFileTypeIcon } from "./file-type-icon";
import { isPhpFile, PHP_ICON_READ_BYTES } from "./php-file-kind";
import { comparisonLabels, isExcluded, matchMapping, type ComparisonStatus, type VisibleComparisonEntry } from "./compare-files";
import { mappingPath, mappingRelative } from "./project-folders";
import { enqueueUploads, getUploads, isActive, runDownload, subscribeUploads } from "./upload-store";
import { absoluteRemotePath, errorMessage, formatBytes, formatMtime, formatTerminalTarget, joinRel, parentRel, parsePathInput, segmentsRel } from "./utils";

function RemotePhpIcon({ entry, path, readSource }: {
  entry: FsEntry;
  path: string;
  readSource: (path: string) => Promise<string>;
}) {
  // A fresh listing invalidates the preview even if the filename is unchanged.
  const read = useCallback(() => readSource(path), [entry, path, readSource]);
  return <PhpFileTypeIcon name={entry.name} read={read} />;
}

/** A small labeled-input dialog used for new file / new folder / rename. */
function NameDialog({
  open,
  title,
  description,
  initial,
  placeholder,
  confirmLabel,
  busy,
  error,
  onSubmit,
  onClose,
}: {
  open: boolean;
  title: string;
  description?: string;
  initial: string;
  placeholder: string;
  confirmLabel: string;
  busy: boolean;
  error: string | null;
  onSubmit: (value: string) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState(initial);
  useEffect(() => {
    if (open) setValue(initial);
  }, [open, initial]);
  const clean = value.trim();
  const invalid =
    clean === "" || clean === "." || clean === ".." || clean.includes("/");
  const submit = () => {
    if (invalid) return;
    onSubmit(clean);
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="w-full max-w-sm">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          {description === undefined ? null : <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        <Input
          autoFocus
          value={value}
          onChange={(event) => setValue(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") submit();
          }}
          placeholder={placeholder}
          aria-label={title}
        />
        {error === null ? null : <p className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || invalid}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export type RemoteSelection = { entry: FsEntry; path: string };

export type RemoteFileActions = (entry: RemoteSelection | null, items: RemoteSelection[], directory?: string) => FileMenuGroup[];
type BrowserDialog =
  | { kind: "file" | "folder"; parent: string }
  | { kind: "rename"; entry: FsEntry; path: string };

export function RemoteBrowser({
  treeRef,
  actionRef,
  onFilesChanged,
  switchTree,
  config,
  confirmDelete = true,
  initialPath = "",
  onCwdChange,
  localDirectory,
  mappedLocalRoot,
  onLocalCopy,
  onDownloadToLocal,
  onUploadFromLocal,
  mappings = [],
  statuses,
  onCheckStatuses,
  onVisibleEntries,
  comparisonRuleSaving,
  onSetComparisonExcluded,
  projectId,
  onProjectTool,
  onOpenEditor,
  onFindInFiles,
  isEditorOpen,
  refreshVersion,
}: {
  treeRef?: RefObject<HTMLDivElement | null>;
  actionRef?: RefObject<RemoteFileActions | null>;
  onFilesChanged?: () => void;
  switchTree?: (backward: boolean) => boolean;
  /** Must be connected to browse (the page only mounts it when connected). */
  config: ConfigView;
  /** Ask for confirmation before deleting remote files and folders. */
  confirmDelete?: boolean;
  /** Directory to land on at mount (restored from the session store). */
  initialPath?: string;
  onCwdChange?: (cwd: string) => void;
  localDirectory: LocalFolderHandle | null;
  mappedLocalRoot?: LocalFolderHandle | null;
  onLocalCopy: () => void;
  onDownloadToLocal?: (items: RemoteSelection[]) => Promise<void>;
  onUploadFromLocal?: (items: RemoteSelection[]) => Promise<void>;
  mappings?: readonly FolderMapping[];
  statuses?: ReadonlyMap<string, ComparisonStatus>;
  onCheckStatuses?: (paths: readonly string[]) => void;
  onVisibleEntries?: (entries: readonly VisibleComparisonEntry[]) => void;
  comparisonRuleSaving?: boolean;
  onSetComparisonExcluded?: (paths: string[], excluded: boolean) => void;
  projectId?: string;
  isEditorOpen?: (mount: string, path: string) => boolean;
  onFindInFiles?: (relativeDir: string) => void;
  onOpenEditor?: (target: { mount: string; path: string; name: string; preview: boolean }) => void;
  onProjectTool?: (target: { kind: "terminal"; mount: string; path: string; name: string }) => void;
  refreshVersion?: number;
}) {
  const toast = useWorkspaceToast(projectId !== undefined);
  const rpc = useRpc<typeof rpcContract>();
  const panel = experimental_useAppPanel();
  const pluginId = experimental_usePluginId();
  const readPhpSource = useCallback(async (path: string) => {
    const file = await rpc.call("fs_read", { mount: config.name, path, maxBytes: PHP_ICON_READ_BYTES });
    return file.content;
  }, [config.name, rpc]);

  type SortKey = "name" | "size" | "mtimeMs";
  type SortDir = "asc" | "desc";
  const sortLabel: Record<SortKey, string> = {
    name: "Name",
    size: "Size",
    mtimeMs: "Last modified",
  };
  const [sortKey, setSortKey] = useState<SortKey>(() => {
    try {
      const value = window.localStorage.getItem("project-workspace:sortKey");
      if (value === "name" || value === "size" || value === "mtimeMs") return value;
    } catch {
      // storage unavailable: keep the default
    }
    return "name";
  });
  const [sortDir, setSortDir] = useState<SortDir>(() => {
    try {
      const value = window.localStorage.getItem("project-workspace:sortDir");
      if (value === "asc" || value === "desc") return value;
    } catch {
      // storage unavailable: keep the default
    }
    return "asc";
  });
  const toggleSort = (key: SortKey) => {
    if (key === sortKey) {
      const next = sortDir === "asc" ? "desc" : "asc";
      setSortDir(next);
      try {
        window.localStorage.setItem("project-workspace:sortDir", next);
      } catch {
        // storage unavailable: sort persists for the session only
      }
      return;
    }
    const initial: SortDir = key === "mtimeMs" ? "desc" : "asc";
    setSortKey(key);
    setSortDir(initial);
    try {
      window.localStorage.setItem("project-workspace:sortKey", key);
      window.localStorage.setItem("project-workspace:sortDir", initial);
    } catch {
      // storage unavailable: sort persists for the session only
    }
  };

  const [cwd, setCwd] = useState(initialPath ?? "");
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [query, setQuery] = useState("");
  const searchPattern = fileNamePattern(query);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<{ path: string; message: string } | null>(null);
  const error = loadError?.path === cwd ? loadError.message : null;
  const [truncated, setTruncated] = useState(false);
  const cache = useRef(new Map<string, { entries: FsEntry[]; truncated: boolean }>());
  const firstCwdLoad = useRef(true);
  const lastRefresh = useRef(refreshVersion);

  // Expanded folders are keyed root-relative so they survive path navigation.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [children, setChildren] = useState<Record<string, { entries: FsEntry[] | null; error: string | null }>>({});
  const childrenCache = useRef(new Map<string, FsEntry[]>());
  const childrenLoading = useRef(new Map<string, symbol>());

  const [dialog, setDialog] = useState<BrowserDialog | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ entry: FsEntry; path: string } | null>(null);
  /** Download target: a row, or the current folder when `entry` is null. */
  const [confirmDownload, setConfirmDownload] = useState<{ entry: FsEntry | null; path: string } | null>(null);
  const [confirmMappedDownload, setConfirmMappedDownload] = useState<RemoteSelection[] | null>(null);
  /** Directory the pending file picker will upload into. */
  const uploadTarget = useRef("");
  const uploadFileInput = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<RemoteSelection[]>([]);
  const ownTree = useRef<HTMLDivElement>(null);
  const tree = treeRef ?? ownTree;
  const pendingParent = useRef<string | null>(null);
  const selectionAnchor = useRef<string | null>(null);
  const activePath = useRef<string | null>(null);
  const [copying, setCopying] = useState(false);
  const [pendingOpen, setPendingOpen] = useState<{
    mount: string;
    path: string;
    name: string;
  } | null>(null);

  const [contextEntry, setContextEntry] = useState<RemoteSelection | null>(null);
  const [actionsOpen, setActionsOpen] = useState(false);
  const showActions = (target: RemoteSelection | null) => {
    setContextEntry(target);
    setActionsOpen(true);
  };
  const [pathPickerOpen, setPathPickerOpen] = useState(false);

  const renameTarget =
    dialog?.kind === "rename" ? { entry: dialog.entry, path: dialog.path } : null;
  const mount = config.name;

  const readPathFolders = useCallback(async (path: string) => {
    const listing = await rpc.call("fs_list", { mount, path: path || "." });
    return {
      ...listing,
      folders: listing.entries.filter((entry) => entry.kind === "dir").map((entry) => entry.name),
    };
  }, [rpc, mount]);

  const navigate = (path: string) => {
    if (path !== cwd) setSelection([]);
    setCwd(path);
    onCwdChange?.(path);
  };

  // Entries are tagged with the directory that produced them; the listing only
  // renders when that matches `cwd`. Without this, a navigation awaiting its
  // response would keep rendering the previous directory's entries under the
  // new path — and a second click on the same row (fast double-click) would
  // descend into a bogus doubled path (e.g. "example/example").
  const [entriesPath, setEntriesPath] = useState<string | null>(null);
  const loadSeq = useRef(0);

  const load = useCallback(
    async (path: string, force = false) => {
      // Supersede any in-flight listing: a slow response for an earlier
      // directory must not land after a faster later one and overwrite it.
      const token = ++loadSeq.current;
      const cached = cache.current.get(path);
      if (cached !== undefined && !force) {
        setEntries(cached.entries);
        setEntriesPath(path);
        setTruncated(cached.truncated);
        setLoadError(null);
        setLoading(false);
        return;
      }
      setLoading(true);
      setLoadError(null);
      setEntries(null);
      setEntriesPath(null);
      try {
        const result = await rpc.call("fs_list", { mount, path: path === "" ? "." : path });
        if (token !== loadSeq.current) return;
        cache.current.set(path, { entries: result.entries, truncated: result.truncated });
        setEntries(result.entries);
        setEntriesPath(path);
        setTruncated(result.truncated);
      } catch (cause) {
        if (token !== loadSeq.current) return;
        setLoadError({ path, message: errorMessage(cause) });
        setEntries(null);
        setEntriesPath(null);
        cache.current.delete(path);
      } finally {
        if (token === loadSeq.current) setLoading(false);
      }
    },
    [rpc, mount],
  );

  // The loaded directory's entries, or null while `cwd` is still loading.
  const currentEntries = entriesPath === cwd ? entries : null;

  useEffect(() => {
    setSelection([]);
    selectionAnchor.current = null;
    activePath.current = null;
  }, [cwd]);

  const visibleEntries = useMemo(() => {
    const visible: VisibleComparisonEntry[] = [];
    const visit = (listing: FsEntry[], parent: string) => {
      for (const entry of listing) {
        const path = joinRel(parent, entry.name);
        visible.push({ path, file: entry.kind === "file" });
        const nested = children[path]?.entries;
        if (entry.kind === "dir" && nested && expanded.has(path)) visit(nested, path);
      }
    };
    if (currentEntries !== null) visit(currentEntries, cwd);
    return visible;
  }, [currentEntries, cwd, children, expanded]);

  useEffect(() => {
    onVisibleEntries?.(visibleEntries);
  }, [onVisibleEntries, visibleEntries]);

  // Fresh state per mount: reset the cache and load the (restored) directory.
  useEffect(() => {
    cache.current = new Map();
    childrenCache.current.clear();
    childrenLoading.current.clear();
    setChildren({});
    setExpanded(new Set());
    void load(cwd);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- mount-scoped: cwd is the initialPath at mount
  }, [mount, load]);

  // Navigate on breadcrumb/dir clicks; the mount initial load happens above.
  useEffect(() => {
    if (firstCwdLoad.current) {
      firstCwdLoad.current = false;
      return;
    }
    void load(cwd);
  }, [cwd, load]);

  const openTab = (mount: string, path: string, name: string, preview = false) => {
    if (onOpenEditor) {
      onOpenEditor({ mount, path, name, preview });
      return;
    }
    panel.openTab({
      tab: { id: "editor", context: { kind: "nav-panel", panelId: "project-workspace-ssh" }, availability: "action" },
      params: { mount, path },
      title: name,
    });
  };

  const openTerminal = (dirPath: string, label: string) => {
    if (onProjectTool) {
      onProjectTool({ kind: "terminal", mount, path: dirPath || ".", name: `Terminal · ${label}` });
      return;
    }
    panel.openTab({
      tab: { id: "terminal", context: { kind: "nav-panel", panelId: "project-workspace-ssh" }, availability: "action" },
      params: { mount, path: dirPath },
      // Lead with the SSH endpoint so tabs for different hosts are easy to
      // tell apart; the shell's starting directory follows.
      title: `${formatTerminalTarget(config)} · ${label}`,
    });
  };

  const openFile = (path: string, name: string, preview = false) => {
    // Reopening a file that still has an unsaved draft asks what to do with
    // it instead of silently restoring or silently discarding it.
    if (!isEditorOpen?.(mount, path) && getDirtyDraft(mount, path) !== undefined) {
      setPendingOpen({ mount, path, name });
      return;
    }
    openTab(mount, path, name, preview);
  };

  const keepDraftAndOpen = () => {
    if (pendingOpen === null) return;
    const { mount: m, path: p, name: n } = pendingOpen;
    setPendingOpen(null);
    openTab(m, p, n);
  };

  const discardDraftAndOpen = () => {
    if (pendingOpen === null) return;
    const { mount: m, path: p, name: n } = pendingOpen;
    clearDirtyDraft(m, p);
    setPendingOpen(null);
    openTab(m, p, n);
  };

  /** Fetch a folder's children once for in-place expansion. */
  const loadChildren = useCallback(
    (path: string) => {
      if (childrenCache.current.has(path) || childrenLoading.current.has(path)) return;
      setChildren((prev) => ({ ...prev, [path]: { entries: null, error: null } }));
      const token = Symbol();
      childrenLoading.current.set(path, token);
      void (async () => {
        try {
          const result = await rpc.call("fs_list", { mount, path: path === "" ? "." : path });
          if (childrenLoading.current.get(path) !== token) return;
          childrenCache.current.set(path, result.entries);
          setChildren((prev) => ({ ...prev, [path]: { entries: result.entries, error: null } }));
        } catch (cause) {
          if (childrenLoading.current.get(path) !== token) return;
          setChildren((prev) => ({ ...prev, [path]: { entries: null, error: errorMessage(cause) } }));
        } finally {
          if (childrenLoading.current.get(path) === token) childrenLoading.current.delete(path);
        }
      })();
    },
    [rpc, mount],
  );

  const toggleExpand = (path: string) => {
    if (expanded.has(path)) {
      setSelection((previous) => previous.filter((entry) => !entry.path.startsWith(path + "/")));
      if (selectionAnchor.current?.startsWith(path + "/")) selectionAnchor.current = path;
      if (activePath.current?.startsWith(path + "/")) activePath.current = path;
    } else {
      loadChildren(path);
    }
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const invalidate = useCallback(() => {
    cache.current.clear();
    childrenCache.current.clear();
    childrenLoading.current.clear();
    setChildren({});
    for (const path of expanded) loadChildren(path);
    void load(cwd, true);
  }, [cwd, load, expanded, loadChildren]);

  useEffect(() => {
    if (refreshVersion === lastRefresh.current) return;
    lastRefresh.current = refreshVersion;
    invalidate();
  }, [refreshVersion, invalidate]);

  /** Entries of the directory a create targets: the current listing or an
   * expanded folder's children. An unloaded folder is listed first so the
   * duplicate check always looks at the destination, not at `cwd` (which may
   * hold a same-named file while the target folder does not). */
  const listTargetEntries = async (path: string): Promise<FsEntry[]> => {
    const known =
      path === cwd
        ? currentEntries
        : (children[path]?.entries ?? childrenCache.current.get(path) ?? null);
    if (known !== null) return known;
    const result = await rpc.call("fs_list", { mount, path: path === "" ? "." : path });
    return result.entries;
  };

  const createEntry = async (value: string, kind: "file" | "folder") => {
    if (dialog?.kind !== kind) return;
    const { parent } = dialog;
    setDialogBusy(true);
    setDialogError(null);
    try {
      const path = joinRel(parent, value);
      if (kind === "folder") {
        await rpc.call("fs_mkdir", { mount, path });
      } else {
        const siblings = await listTargetEntries(parent);
        if (siblings.some((entry) => entry.name === value)) {
          throw new Error(`"${value}" already exists here`);
        }
        await rpc.call("fs_write", { mount, path, content: "" });
      }
      toast.success(kind === "folder" ? `Created folder ${value}` : `Created ${value}`);
      setDialog(null);
      invalidate();
      onFilesChanged?.();
    } catch (cause) {
      setDialogError(errorMessage(cause));
    } finally {
      setDialogBusy(false);
    }
  };

  const renameEntry = async (value: string) => {
    if (renameTarget === null) return;
    setDialogBusy(true);
    setDialogError(null);
    try {
      const parent = parentRel(renameTarget.path);
      await rpc.call("fs_rename", {
        mount,
        from: renameTarget.path,
        to: joinRel(parent, value),
      });
      toast.success(`Renamed to ${value}`);
      setDialog(null);
      invalidate();
      onFilesChanged?.();
    } catch (cause) {
      setDialogError(errorMessage(cause));
    } finally {
      setDialogBusy(false);
    }
  };

  const deleteEntry = async (target: { entry: FsEntry; path: string }) => {
    const { entry, path } = target;
    setBusy(true);
    try {
      await rpc.call("fs_delete", { mount, path });
      toast.success(`Deleted ${entry.name}`);
      invalidate();
      onFilesChanged?.();
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setBusy(false);
      setDeleteTarget(null);
    }
  };

  /** Delete now, or open the confirmation dialog when it is enabled. */
  const requestDelete = (target: { entry: FsEntry; path: string }) => {
    if (confirmDelete) {
      setDeleteTarget(target);
      return;
    }
    void deleteEntry(target);
  };

  const downloadTarget = async (target: { entry: FsEntry | null; path: string }) => {
    const isDir = target.entry === null || target.entry.kind === "dir";
    const folderName = target.path === "" ? mount : target.path.slice(target.path.lastIndexOf("/") + 1);
    const base = target.entry?.name ?? folderName;
    const fileName = isDir ? `${base}.zip` : base;
    const url = downloadUrl(pluginId, mount, target.path);
    try {
      await runDownload({ mount, projectId, name: fileName, path: target.path, target: parentRel(target.path) }, async (progress) => {
        const requestUrl = isDir ? `${url}&transfer=${crypto.randomUUID()}` : url;
        const response = await openDownload(requestUrl, progress.control.signal);
        const stopTracking = isDir ? trackZipFile(requestUrl, progress) : undefined;
        try {
          const blob = await collectDownload(response, progress);
          await progress.control.checkpoint();
          progress.control.beginCommit();
          const outcome = await experimental_saveFile({ fileName, blob });
          if (outcome === "failed") throw new Error(`Could not save ${fileName}`);
        } finally {
          stopTracking?.();
        }
      });
    } catch (cause) {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) toast.error(`Download failed: ${errorMessage(cause)}`);
    }
  };

  const copySelection = async (selection: RemoteSelection[]) => {
    if ((mappedLocalRoot ?? localDirectory) === null || copying) return;
    setCopying(true);
    try {
      const name = selection.length === 1 ? selection[0]!.entry.name : `${selection.length} selected items`;
      await runDownload({ mount, projectId, name, path: selection[0]?.path ?? cwd, target: cwd }, async (progress) => {
        const failures: string[] = [];
        for (const { entry, path } of selection) {
          await progress.control.checkpoint();
          const zip = entry.kind === "dir";
          const name = zip ? `${entry.name}.zip` : entry.name;
          progress.current(name);
          try {
            let destination = localDirectory;
            const match = matchMapping(mappings, "remote", path);
            if (match !== undefined) {
              if (mappedLocalRoot == null || match.mapping.localRoot === undefined) throw new Error("Choose the project’s mapped local folder first.");
              const target = mappingPath(match.mapping.localRoot, match.relative);
              destination = await lookupLocalDirectory(mappedLocalRoot, parentRel(target), true);
            }
            if (destination === null) throw new Error("The destination folder is unavailable.");
            const savedName = await copyRemoteToLocal(destination, name, downloadUrl(pluginId, mount, path), match === undefined ? "keep-both" : "create", progress, selection.length !== 1, zip);
            toast.success(`Saved ${savedName} in ${destination.name}`);
          } catch (cause) {
            progress.control.signal.throwIfAborted();
            const message = `Could not save ${name}: ${errorMessage(cause)}`;
            failures.push(message);
            toast.error(message);
          }
        }
        if (failures.length > 0) throw new Error(failures.join(" • "));
      });
    } catch {
      // Errors are recorded in the transfer panel and reported beside the failed file.
    } finally {
      setCopying(false);
      onLocalCopy();
    }
  };

  const downloadLabel = (target: { entry: FsEntry | null } | null): string =>
    target === null || target.entry === null || target.entry.kind === "dir"
      ? "Download folder"
      : "Download file";

  /** Copy text into the clipboard of the device showing this panel. */
  const copyPathToClipboard = (text: string, successMessage: string) => {
    void experimental_copyToClipboard({ text }).then((copiedPath) => {
      if (copiedPath) toast.success(successMessage);
      else toast.error("Could not copy to the clipboard");
    });
  };

  // Refresh the listing once this mount has no more queued/running uploads:
  // completed uploads may have added or replaced files in the current directory.
  useEffect(() => {
    let wasActive = getUploads().some(
      (job) => job.mount === mount && isActive(job.status),
    );
    return subscribeUploads(() => {
      const active = getUploads().some(
        (job) => job.mount === mount && isActive(job.status),
      );
      if (wasActive && !active) {
        invalidate();
        onFilesChanged?.();
      }
      wasActive = active;
    });
  }, [mount, invalidate, onFilesChanged]);

  /** Open the host file picker; the chosen files upload into `createParent`. */
  const chooseUpload = (parent: string) => {
    uploadTarget.current = parent;
    const input = uploadFileInput.current;
    if (input === null) return;
    input.value = "";
    input.click();
  };

  // Read the picked FileList BEFORE clearing the input: resetting `value`
  // empties the live FileList, so copying first is what lets a re-selection
  // (same pick) and a genuine selection both work.
  const handleUploadSelection = (event: ChangeEvent<HTMLInputElement>) => {
    const input = event.target;
    const files = Array.from(input.files ?? []);
    input.value = "";
    if (files.length === 0) return;
    enqueueUploads({ pluginId, mount, target: uploadTarget.current, files, projectId });
  };

  const canCopyToLocal = (mappedLocalRoot ?? localDirectory) !== null;
  const mappedTransferMode = onDownloadToLocal !== undefined || onUploadFromLocal !== undefined;
  const canTransferItems = (items: RemoteSelection[]) => items.length > 0 && items.every(({ entry, path }) => {
    if (entry.kind === "other") return false;
    const match = matchMapping(mappings, "remote", path);
    return match !== undefined && match.mapping.localRoot !== undefined && !isExcluded(match);
  });
  const runMappedTransfer = async (action: ((items: RemoteSelection[]) => Promise<void>) | undefined, items: RemoteSelection[], failurePrefix: string) => {
    if (!action || copying) return;
    setCopying(true);
    try {
      await action(items);
    } catch (cause) {
      toast.error(`${failurePrefix}: ${errorMessage(cause)}`);
    } finally {
      setCopying(false);
    }
  };
  const selectedPaths = new Set(selection.map(({ path }) => path));
  const refreshSelection = () => onCheckStatuses?.(selection.map(({ path }) => path));
  const refreshShortcut = useFileTreeRefreshShortcut(tree, refreshSelection);
  const crumbs = segmentsRel(cwd);

  const menuGroups = (target: RemoteSelection | null, items: RemoteSelection[], directory = cwd): FileMenuGroup[] => {
    const parent = target === null ? directory : target.entry.kind === "dir" ? target.path : parentRel(target.path);
    const deployment: FileAction[] = [];
    if (mappedTransferMode) {
      const transferItems: RemoteSelection[] = items.length > 0
        ? items
        : target !== null
          ? [target]
          : [{ entry: { name: segmentsRel(directory).at(-1) ?? mount, kind: "dir", size: 0, mtimeMs: null, mode: null }, path: directory }];
      const allowed = canTransferItems(transferItems);
      deployment.push(
        {
          label: "Download to local",
          disabled: !onDownloadToLocal || !allowed || copying,
          run: () => setConfirmMappedDownload(transferItems),
        },
        {
          label: "Upload from local",
          disabled: !onUploadFromLocal || !allowed || copying,
          run: () => void runMappedTransfer(onUploadFromLocal, transferItems, "Upload failed"),
        },
      );
    } else {
      deployment.push(
        { label: "Upload file", run: () => chooseUpload(parent) },
        { label: downloadLabel(target), run: () => setConfirmDownload(target ?? { entry: null, path: directory }) },
      );
      if (canCopyToLocal && items.length > 0) {
        deployment.push({ label: "Copy to local folder", disabled: copying, run: () => void copySelection(items) });
      }
    }
    if (onCheckStatuses && items.some(({ path }) => statuses?.has(path) && statuses.get(path) !== "excluded")) {
      deployment.push({ label: "Refresh comparison status", run: () => onCheckStatuses(items.map(({ path }) => path)) });
    }
    const match = matchMapping(mappings, "remote", target?.path ?? directory);
    if (match && onSetComparisonExcluded) {
      const excluded = isExcluded(match);
      deployment.push({
        label: excluded ? "Include in comparison" : "Exclude from comparison",
        disabled: comparisonRuleSaving,
        run: () => onSetComparisonExcluded([target?.path ?? directory], !excluded),
      });
    }

    const actions: FileAction[] = [];
    if (onFindInFiles && (target === null || target.entry.kind === "dir")) {
      actions.push({ label: "Find in files…", run: () => onFindInFiles(target === null ? directory : target.path) });
    }
    const paths: FileAction[] = [];
    if (target) {
      if (target.entry.kind !== "dir" && target.entry.kind !== "other") {
        actions.push({ label: "Edit server file", run: () => openFile(target.path, target.entry.name) });
      }
      actions.push(
        { label: "Rename", run: () => setDialog({ kind: "rename", ...target }) },
        { label: "Delete", run: () => requestDelete(target) },
      );
      paths.push({ label: "Copy full path", run: () => copyPathToClipboard(absoluteRemotePath(config.resolvedRoot ?? config.root ?? "/", target.path), "Path copied") });
      if (match) {
        const originalRoot = match.mapping.checkoutRemoteRoot;
        const relative = originalRoot === undefined ? match.relative : mappingRelative(originalRoot, target.path) ?? match.relative;
        paths.push({ label: "Copy mapping-relative path", run: () => copyPathToClipboard(relative || ".", "Mapping-relative path copied") });
      } else {
        paths.push({ label: "Copy mount-relative path", run: () => copyPathToClipboard(target.path, "Mount-relative path copied") });
      }
    }
    return [
      ...(actions.length ? [{ actions }] : []),
      { label: "Create", actions: [
        { label: "New file", run: () => setDialog({ kind: "file", parent }) },
        { label: "New folder", run: () => setDialog({ kind: "folder", parent }) },
      ] },
      { label: "Deployment", actions: deployment },
      ...(paths.length ? [{ label: "Copy path", actions: paths }] : []),
      { actions: [{ label: "Open terminal", run: () => openTerminal(parent, parent || "/") }] },
    ];
  };

  useImperativeHandle(actionRef, () => menuGroups);
  const groups = menuGroups(contextEntry, contextEntry === null ? [] : selectedPaths.has(contextEntry.path) ? selection : [contextEntry]);
  const createParentLabel = dialog && dialog.kind !== "rename" ? dialog.parent || "/" : "/";

  // Recursive row builder: expanded dirs render their children inline under
  // the row (indented); hover rename/delete buttons are on top-level rows
  // only — the context menu offers them for all rows including expanded
  // children.

  const listingRows: ReactNode[] = [];
  const selectableRows: RemoteSelection[] = [];
  function selectRow(item: RemoteSelection, keys?: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }, toggle = false) {
    activePath.current = item.path;
    const additive = keys?.ctrlKey || keys?.metaKey;
    const start = keys?.shiftKey ? selectableRows.findIndex(({ path }) => path === selectionAnchor.current) : -1;
    const end = start >= 0 ? selectableRows.findIndex(({ path }) => path === item.path) : -1;
    if (start >= 0 && end >= 0) {
      const range = selectableRows.slice(Math.min(start, end), Math.max(start, end) + 1);
      setSelection((previous) => additive
        ? [...new Map([...previous, ...range].map((entry) => [entry.path, entry])).values()]
        : range);
      return;
    }
    selectionAnchor.current = item.path;
    if (!additive && !toggle) {
      setSelection([item]);
      return;
    }
    setSelection((previous) => previous.some(({ path }) => path === item.path)
      ? previous.filter(({ path }) => path !== item.path)
      : [...previous, item]);
  }

  const buildRows = (dirEntries: FsEntry[], dirPath: string, depth: number) => {
    const factor = sortDir === "asc" ? 1 : -1;
    const sorted = [...dirEntries].sort((a, b) => {
      const byKind = Number(b.kind === "dir") - Number(a.kind === "dir");
      if (byKind !== 0) return byKind;
      const compare =
        sortKey === "name"
          ? a.name.localeCompare(b.name)
          : sortKey === "size"
            ? (a.size - b.size) || a.name.localeCompare(b.name)
            : (a.mtimeMs ?? -1) - (b.mtimeMs ?? -1) || a.name.localeCompare(b.name);
      return compare * factor;
    });
    for (const entry of sorted) {
      const path = joinRel(dirPath, entry.name);
      const isDir = entry.kind === "dir";
      const isOpen = isDir && expanded.has(path);
      const child = children[path];
      const match = matchMapping(mappings, "remote", path);
      const mapped = match !== undefined;
      const status = statuses?.get(path);
      const tint = status === "excluded" ? "excluded" : projectId !== undefined && !mapped ? "unmapped" : undefined;
      const selectable = entry.kind !== "other";
      const item = { entry, path };
      const selected = selectedPaths.has(path);
      const checkSelection = selected && selection.length > 1;
      if (selectable) selectableRows.push(item);
      listingRows.push(
        <li
          key={path}
          data-tree-path={path}
          data-mapped={mapped || undefined}
          data-selected={selected || undefined}
          title={status === "excluded" ? comparisonLabels.excluded : undefined}
          className={cn(
            "group relative flex min-h-[22px] items-center gap-1 pr-1 text-xs leading-4 pointer-coarse:min-h-10 pointer-coarse:text-sm",
            !tint && "transition-colors",
            depth === 0 && "rounded-md",
            fileRowSurface(tint),
          )}
          style={{ ...fileTreeRowStyle(depth), ...fileRowTint(tint) }}
          onContextMenu={() => setContextEntry({ entry, path })}
          onClickCapture={(event) => {
            if (!selectable || !event.currentTarget.contains(event.target as Node) || !(event.shiftKey || event.ctrlKey || event.metaKey)) return;
            event.preventDefault();
            event.stopPropagation();
            selectRow(item, event);
          }}
          onClick={(event) => {
            const target = event.target as Element;
            const control = target.closest("button,input");
            if (!selectable || !event.currentTarget.contains(target) || (control !== null && !control.hasAttribute("data-select-row"))) return;
            selectRow(item);
            if (onOpenEditor && !event.altKey && event.detail <= 1 && !isDir) openFile(path, entry.name, true);
          }}
          onDoubleClick={(event) => {
            if (event.shiftKey || event.ctrlKey || event.metaKey) return;
            const target = event.target as Element;
            const control = target.closest("button,input");
            if (!event.currentTarget.contains(target) || (control !== null && !control.hasAttribute("data-activate-row"))) return;
            if (isDir) toggleExpand(path);
            else openFile(path, entry.name);
          }}
          onPointerDown={(event) => {
            if (event.pointerType !== "mouse") setContextEntry({ entry, path });
          }}
        >
          {selectable && (
            <input type="checkbox" className="peer sr-only" aria-label={`Select ${entry.name}`}
              checked={selected} onChange={() => selectRow(item, undefined, true)} />
          )}
          {isDir ? (
            <button
              type="button"
              data-select-row
              className={cn(fileTreeSlot, "flex h-(--file-tree-slot) items-center justify-center rounded-md border-0 p-0 text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring")}
              aria-label={isOpen ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
              onClick={() => toggleExpand(path)}
            >
              <Icon
                name="ChevronRight"
                className={cn("size-3.5 transition-transform", isOpen && "rotate-90")}
              />
            </button>
          ) : (
            <span aria-hidden="true" className={fileTreeSlot} />
          )}
          <div className="flex min-w-0 flex-1 items-center gap-1 rounded-sm peer-focus-visible:ring-1 peer-focus-visible:ring-ring">
          <button
            type="button"
            data-select-row
            data-activate-row
            aria-label={entry.name}
            className={cn(fileTreeName, "rounded-sm text-left pointer-coarse:min-h-9 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring")}
            aria-expanded={isDir ? isOpen : undefined}
            title={isDir ? `${isOpen ? "Collapse" : "Expand"} ${entry.name}` : `Edit ${entry.name}`}
          >
            <FileTreeIcon>
              {entry.kind === "file" && entry.size > 0 && entry.size <= PHP_ICON_READ_BYTES && isPhpFile(entry.name)
                ? <RemotePhpIcon entry={entry} path={path} readSource={readPhpSource} />
                : <FileTypeIcon kind={entry.kind} name={entry.name} />}
            </FileTreeIcon>
            <span className="truncate">{selectable ? highlightFileName(entry.name, searchPattern) : entry.name}</span>
          </button>
          <ComparisonDot name={entry.name} status={status} checkSelection={checkSelection}
            onCheck={onCheckStatuses === undefined ? undefined : checkSelection ? refreshSelection : () => onCheckStatuses([path])} />
          </div>
          <span className="hidden w-16 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground @sm:block">
            {isDir ? "" : formatBytes(entry.size)}
          </span>
          <span className="hidden w-24 shrink-0 whitespace-nowrap text-right text-[11px] tabular-nums text-muted-foreground @lg:block">
            {formatMtime(entry.mtimeMs)}
          </span>
          <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-9 @lg:pointer-fine:hidden" aria-label={`Actions for ${entry.name}`} aria-haspopup="dialog" onClick={() => showActions({ entry, path })}>
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </Button>
          <div className="hidden w-11 shrink-0 items-center justify-end gap-0.5 @lg:pointer-fine:flex">
            {depth === 0 ? (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-5 text-muted-foreground/70 hover:text-foreground"
                  aria-label={`Rename "${entry.name}"`}
                  title={`Rename ${entry.name}`}
                  onClick={() => {
                    setDialogError(null);
                    setDialog({ kind: "rename", entry, path });
                  }}
                >
                  <Icon name="EditFile" className="size-3.5" />
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-5 text-muted-foreground/70 hover:text-destructive"
                  aria-label={`Delete "${entry.name}"`}
                  title={`Delete ${entry.name}`}
                  onClick={() => requestDelete({ entry, path })}
                >
                  <Icon name="Trash2" className="size-3.5" />
                </Button>
              </>
            ) : null}
          </div>
        </li>,
      );
      if (!isOpen) continue;
      if (child === undefined || (child.entries === null && child.error === null)) {
        listingRows.push(
          <li
            key={`${path}:loading`}
            className="flex items-center gap-1.5 py-2 pr-3 text-xs text-muted-foreground"
            style={fileTreeRowStyle(depth + 2)}
          >
            <Icon name="Spinner" className="size-3 animate-spin" />
            Loading {path}…
          </li>,
        );
      } else if (child.error !== null) {
        listingRows.push(
          <li
            key={`${path}:error`}
            className="py-2 pr-3 text-xs text-destructive"
            style={fileTreeRowStyle(depth + 2)}
          >
            {child.error}
          </li>,
        );
      } else if (child.entries !== null && child.entries.length === 0) {
        listingRows.push(
          <li
            key={`${path}:empty`}
            className="py-2 pr-3 text-xs italic text-muted-foreground"
            style={fileTreeRowStyle(depth + 2)}
          >
            Empty
          </li>,
        );
      } else if (child.entries !== null) {
        buildRows(child.entries, path, depth + 1);
      }
    }
  };
  if (currentEntries !== null) buildRows(currentEntries, cwd, 0);
  const search = createFileNameSearch({
    rows: selectableRows, name: ({ entry }) => entry.name, query, setQuery, activePath, tree, select: selectRow,
  });

  useEffect(() => {
    const path = pendingParent.current;
    if (path === null) return;
    const item = selectableRows.find((entry) => entry.path === path);
    if (item === undefined) return;
    pendingParent.current = null;
    selectionAnchor.current = item.path;
    activePath.current = item.path;
    setSelection([item]);
    revealTreeRow(tree.current, item.path);
  });

  if (!config.connected && config.connectionState !== "reconnecting") {
    return null; // the page renders the pick-a-mount hint instead
  }

  return (
    <div {...refreshShortcut} onClickCapture={(event) => focusFileTree(event, tree.current)} className="@container flex h-full min-h-0 flex-col bg-background">
      <div className="flex shrink-0 items-center gap-1 border-b border-border/70 bg-card/30 p-1">
        <div className="flex min-w-0 flex-1 items-center gap-1">
          <nav aria-label="Server path" className="flex h-6 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-input/80 bg-background/60 px-0.5 pointer-coarse:h-9">
            <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8"
              aria-label="Edit path" title="Go to server folder" aria-haspopup="dialog" onClick={() => setPathPickerOpen(true)}>
              <Icon name="Terminal" aria-hidden="true" />
            </Button>
            <Button variant="ghost" size="sm" className="h-5 shrink-0 gap-0.5 px-1 text-xs pointer-coarse:h-8"
              onClick={() => navigate("")} aria-label="Mount root"
              aria-current={cwd === "" ? "location" : undefined}>
              <span className="max-w-24 truncate">{mount}</span>
            </Button>
            {crumbs.length > 1 && (
              <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0 pointer-coarse:size-8 @lg:hidden"
                aria-label="Go to parent folder" title={parentRel(cwd)} onClick={() => navigate(parentRel(cwd))}>
                <Icon name="ArrowUp" aria-hidden="true" />
              </Button>
            )}
            {crumbs.map((segment, index) => {
              const path = crumbs.slice(0, index + 1).join("/");
              const last = index === crumbs.length - 1;
              return (
                <span key={path} className={cn("min-w-0 items-center", last ? "flex" : "hidden @lg:flex")}>
                  <Icon name="ChevronRight" className="hidden size-3 shrink-0 text-muted-foreground @lg:block" />
                  <Button variant="ghost" size="sm" className="h-5 min-w-0 gap-0.5 px-1 text-xs pointer-coarse:h-8"
                    aria-current={last ? "location" : undefined} title={segment}
                    onClick={() => last ? setPathPickerOpen(true) : navigate(path)}>
                    <span className="max-w-32 truncate">{segment}</span>
                  </Button>
                </span>
              );
            })}
          </nav>
        </div>
        <div className="flex min-w-0 items-center gap-1 has-[input]:flex-1">
          <FileNameSearch {...search} switchTree={switchTree} />
          <Button
            variant="ghost"
            size="icon"
            className="size-6 shrink-0 text-muted-foreground hover:text-foreground pointer-coarse:size-9"
            aria-label="Reload"
            title="Reload"
            onClick={invalidate}
          >
            <Icon name="RotateCcw" className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon" className="size-6 shrink-0 pointer-coarse:size-9 @lg:pointer-fine:hidden" aria-label="Folder actions" aria-haspopup="dialog" onClick={() => showActions(null)}>
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {selection.length > 0 ? (
        <div className="flex shrink-0 items-center justify-between gap-1 bg-card/30 px-2 py-0.5">
          <span className="text-xs text-muted-foreground" aria-live="polite">{selection.length} selected</span>
          {mappedTransferMode ? (
            <Button
              variant="outline"
              size="sm"
              className="h-6 px-2 text-xs pointer-coarse:h-9"
              disabled={!onDownloadToLocal || copying || !canTransferItems(selection)}
              onClick={() => setConfirmMappedDownload(selection)}
            >
              {copying ? "Downloading…" : "Download to local"}
            </Button>
          ) : (
            <Button variant="outline" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={!canCopyToLocal || copying} onClick={() => void copySelection(selection)}>
              {copying ? "Copying…" : "Copy to local folder"}
            </Button>
          )}
        </div>
      ) : null}

      {pathPickerOpen && (
        <FolderPathDialog side="server" initialPath={cwd} rootName={mount}
          parsePath={(value) => parsePathInput(value, config.root ?? "/")} readFolders={readPathFolders}
          onClose={() => setPathPickerOpen(false)} onChoose={(path, listing) => {
            cache.current.set(path, listing);
            navigate(path);
            setPathPickerOpen(false);
          }} />
      )}

      {/* Listing — right-click anywhere (rows, headers, empty space) opens
          the create menu: new file / new folder. Right-clicking a folder
          entry creates inside that folder instead of the current directory. */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            ref={tree} tabIndex={0} role="group" aria-label="Server file tree"
            className="min-h-0 flex-1 overflow-y-auto p-1 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-blue-500/50"
            onKeyDown={(event) => navigateFileTree(event, {
              rows: selectableRows, currentPath: activePath.current, expanded,
              isFolder: ({ entry }) => entry.kind === "dir",
              toggleFolder: ({ path }) => toggleExpand(path),
              activate: ({ path, entry }) => {
                if (entry.kind === "dir") toggleExpand(path);
                else openFile(path, entry.name);
              },
              select: selectRow,
              revealParent: () => {
                if (cwd === "") return;
                pendingParent.current = cwd;
                setQuery("");
                navigate(parentRel(cwd));
              },
              switchTree, search,
            })}
            onContextMenuCapture={() => setContextEntry(null)}
            onPointerDownCapture={(event) => {
              if (event.pointerType !== "mouse") setContextEntry(null);
            }}
          >
            {loading && currentEntries === null ? (
              <LoadingState label={`Loading ${cwd === "" ? "/" : cwd}…`} />
            ) : error !== null ? (
              <EmptyState
                icon="FolderOpen"
                title="Could not load this folder"
                description={error}
                action={
                  <Button variant="outline" size="sm" onClick={() => void load(cwd, true)}>
                    Retry
                  </Button>
                }
              />
            ) : currentEntries !== null && currentEntries.length === 0 ? (
              <EmptyState
                icon="FolderOpen"
                title="Empty directory"
                description="This folder has no files or folders."
              />
            ) : (
              <>
                <ul className={cn(fileTreeColumns, "overflow-x-auto divide-y divide-border/60 rounded-lg border border-border/80 bg-card @sm:[--file-tree-row-content:12rem] @lg:[--file-tree-row-content:18rem]")}>
                  <li className="flex min-h-[22px] items-center gap-1 border-b border-border/60 bg-muted/40 px-1 pointer-coarse:min-h-9 text-[11px] font-medium text-muted-foreground">
                    <span aria-hidden="true" className={fileTreeSlot} />
                    {(["name", "size", "mtimeMs"] as const).map((key) => (
                      <button
                        key={key}
                        type="button"
                        className={cn(
                          "rounded-sm font-medium transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring pointer-coarse:min-h-8",
                          key === "name" && "flex min-w-0 flex-1 items-center gap-1 text-left",
                          key === "size" && "hidden w-16 shrink-0 text-right @sm:block",
                          key === "mtimeMs" && "hidden w-24 shrink-0 text-right @lg:block",
                          sortKey === key && "text-foreground",
                        )}
                        onClick={() => toggleSort(key)}
                        aria-label={`Sort by ${sortLabel[key].toLowerCase()}`}
                      >
                        {sortLabel[key]}
                        {sortKey === key ? (sortDir === "asc" ? " ↑" : " ↓") : null}
                      </button>
                    ))}
                    <span className="w-5 shrink-0 pointer-coarse:w-9 @lg:pointer-fine:w-11" aria-hidden />
                  </li>
                  {listingRows}
                </ul>
                {truncated ? (
                  <p className="mt-2 rounded-md border border-border/60 bg-muted/30 px-2 py-1.5 text-center text-[11px] text-muted-foreground">
                    List truncated (2000 entries shown)
                  </p>
                ) : null}
              </>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <FileMenuItems groups={groups} />
        </ContextMenuContent>
      </ContextMenu>

      <Dialog open={actionsOpen} onOpenChange={setActionsOpen}>
        <DialogContent className="max-h-[85dvh] max-w-sm overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="break-all pr-8">{contextEntry?.entry.name ?? "Folder actions"}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-1">
            {groups.map((group, index) => <div key={group.label ?? index} className="grid gap-0.5">
              {group.label && <span className="px-2 text-xs text-muted-foreground">{group.label}</span>}
              {group.actions.map(({ label, run, disabled }) => (
                <Button key={label} type="button" variant="ghost" className="h-9 justify-start px-2" disabled={disabled} onClick={() => {
                  setActionsOpen(false);
                  run();
                }}>{label}</Button>
              ))}
            </div>)}
          </div>
        </DialogContent>
      </Dialog>
      {/* Dialogs */}
      <input
        ref={uploadFileInput}
        type="file"
        multiple
        hidden
        aria-label="Choose files to upload"
        onChange={handleUploadSelection}
      />
      <NameDialog
        open={dialog !== null && dialog.kind === "file"}
        title="New file"
        description={`In ${createParentLabel}`}
        initial=""
        placeholder="file.txt"
        confirmLabel="Create"
        busy={dialogBusy}
        error={dialogError}
        onSubmit={(value) => void createEntry(value, "file")}
        onClose={() => { setDialog(null); setContextEntry(null); }}
      />
      <NameDialog
        open={dialog !== null && dialog.kind === "folder"}
        title="New folder"
        description={`In ${createParentLabel}`}
        initial=""
        placeholder="folder"
        confirmLabel="Create"
        busy={dialogBusy}
        error={dialogError}
        onSubmit={(value) => void createEntry(value, "folder")}
        onClose={() => { setDialog(null); setContextEntry(null); }}
      />
      <NameDialog
        open={renameTarget !== null}
        title="Rename"
        initial={renameTarget?.entry.name ?? ""}
        placeholder="new-name"
        confirmLabel="Rename"
        busy={dialogBusy}
        error={dialogError}
        onSubmit={(value) => void renameEntry(value)}
        onClose={() => setDialog(null)}
      />
      <ConfirmDialog
        open={pendingOpen !== null}
        title="Unsaved draft"
        description={
          pendingOpen === null ? undefined : (
            <>
              <span className="font-mono">{pendingOpen.path}</span> has an
              unsaved draft. Keep editing the draft, or discard it and reload
              from the server?
            </>
          )
        }
        confirmLabel="Discard"
        extraAction={{ label: "Keep draft", onClick: keepDraftAndOpen }}
        onConfirm={discardDraftAndOpen}
        onClose={() => setPendingOpen(null)}
      />
      <ConfirmDialog
        open={confirmDownload !== null}
        title={`Download ${
          confirmDownload?.entry?.name ??
          (confirmDownload?.path ? confirmDownload.path.slice(confirmDownload.path.lastIndexOf("/") + 1) : mount)
        }?`}
        description={
          confirmDownload === null ? undefined : confirmDownload.entry === null ||
            confirmDownload.entry.kind === "dir" ? (
            <>
              <span className="font-mono">
                {confirmDownload.path === "" ? "/" : confirmDownload.path}
              </span>{" "}
              and everything inside it will be downloaded as a ZIP archive.
              Large folders take a while to stream.
            </>
          ) : (
            <>
              Download <span className="font-mono">{confirmDownload.path}</span> (
              {formatBytes(confirmDownload.entry.size)}) from{" "}
              <span className="font-mono">{config.host}</span>?
            </>
          )
        }
        confirmLabel="Download"
        confirmVariant="default"
        onConfirm={() => {
          if (confirmDownload !== null) void downloadTarget(confirmDownload);
        }}
        onClose={() => setConfirmDownload(null)}
      />
      <ConfirmDialog
        open={confirmMappedDownload !== null}
        title="Download to local?"
        description="Matching server files will replace local copies in the selection."
        confirmLabel="Download"
        confirmVariant="default"
        onConfirm={() => {
          if (confirmMappedDownload !== null) {
            void runMappedTransfer(onDownloadToLocal, confirmMappedDownload, "Download failed");
          }
        }}
        onClose={() => setConfirmMappedDownload(null)}
      />
      <ConfirmDialog
        open={deleteTarget !== null}
        title={`Delete ${deleteTarget?.entry.name ?? ""}?`}
        description={
          deleteTarget !== null && deleteTarget.entry.kind === "dir"
            ? "The whole directory and its contents will be deleted remotely. This cannot be undone."
            : "This file will be deleted remotely. This cannot be undone."
        }
        confirmLabel="Delete"
        onConfirm={() => {
          if (deleteTarget !== null) void deleteEntry(deleteTarget);
        }}
        onClose={() => setDeleteTarget(null)}
      />
    </div>
  );
}
