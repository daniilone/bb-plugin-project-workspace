// Remote directory browser: breadcrumb navigation, dir listing, row
// actions (open, rename, delete), a name filter, and a right-click context
// menu with the create tools (new file / new folder), uploads, and downloads.
// Uploads hand off to the shared upload store; their progress lives in the
// left sidebar's "Upload Status" section.
import { useCallback, useEffect, useMemo, useRef, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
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
  ContextMenuItem,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "./confirm-dialog";
import { clearDirtyDraft, getDirtyDraft } from "./draft-store";
import { EmptyState, LoadingState } from "./empty-state";
import { copyRemoteToLocal, downloadUrl, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { ComparisonDot } from "./comparison-dot";
import { FileTypeIcon, PhpFileTypeIcon } from "./file-type-icon";
import { isPhpFile, PHP_ICON_READ_BYTES } from "./php-file-kind";
import { comparisonLabels, matchMapping, type ComparisonStatus } from "./compare-files";
import { mappingPath } from "./project-folders";
import { enqueueUploads, getUploads, isActive, subscribeUploads } from "./upload-store";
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

type RemoteSelection = { entry: FsEntry; path: string };

type BrowserDialog =
  | { kind: "file" }
  | { kind: "folder" }
  | { kind: "rename"; entry: FsEntry; path: string };

export function RemoteBrowser({
  config,
  confirmDelete = true,
  initialPath = "",
  onCwdChange,
  localDirectory,
  mappedLocalRoot,
  onLocalCopy,
  mappings = [],
  statuses,
  onCheckStatus,
  onVisiblePaths,
  onCompare,
  projectId,
  onProjectTool,
  refreshVersion,
}: {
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
  mappings?: readonly FolderMapping[];
  statuses?: ReadonlyMap<string, ComparisonStatus>;
  onCheckStatus?: (path: string) => void;
  onVisiblePaths?: (paths: readonly string[]) => void;
  onCompare?: (path: string, entry: FsEntry) => boolean;
  projectId?: string;
  onProjectTool?: (target: { kind: "editor" | "terminal"; mount: string; path: string; name: string }) => void;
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
  const [filter, setFilter] = useState("");
  const filterQuery = filter.trim().toLowerCase();
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<{ path: string; message: string } | null>(null);
  const error = loadError?.path === cwd ? loadError.message : null;
  const [truncated, setTruncated] = useState(false);
  const cache = useRef(new Map<string, { entries: FsEntry[]; truncated: boolean }>());
  const firstCwdLoad = useRef(true);
  const lastRefresh = useRef(refreshVersion);

  // In-place folder expansion (chevron) vs. row click (navigate): expanded
  // dirs are keyed root-relative so they survive breadcrumb navigation.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [children, setChildren] = useState<Record<string, { entries: FsEntry[] | null; error: string | null }>>({});
  const childrenCache = useRef(new Map<string, FsEntry[]>());
  const childrenLoading = useRef(new Set<string>());

  const [dialog, setDialog] = useState<BrowserDialog | null>(null);
  const [dialogError, setDialogError] = useState<string | null>(null);
  const [dialogBusy, setDialogBusy] = useState(false);
  const [deleteTarget, setDeleteTarget] = useState<{ entry: FsEntry; path: string } | null>(null);
  /** Download target: a row, or the current folder when `entry` is null. */
  const [confirmDownload, setConfirmDownload] = useState<{ entry: FsEntry | null; path: string } | null>(null);
  /** Directory the pending file picker will upload into. */
  const uploadTarget = useRef("");
  const uploadFileInput = useRef<HTMLInputElement | null>(null);
  const [busy, setBusy] = useState(false);
  const [selection, setSelection] = useState<RemoteSelection[]>([]);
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
  const [pathDraft, setPathDraft] = useState(initialPath ?? "");
  const [pathEditing, setPathEditing] = useState(false);
  const [pathError, setPathError] = useState<string | null>(null);

  useEffect(() => {
    setPathDraft(cwd);
    setPathEditing(false);
    setPathError(null);
  }, [cwd]);

  const startEditingPath = () => {
    setPathDraft(cwd);
    setPathError(null);
    setPathEditing(true);
  };

  const cancelEditingPath = () => {
    setPathEditing(false);
    setPathDraft(cwd);
    setPathError(null);
  };

  const submitPath = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    try {
      const next = parsePathInput(pathDraft, config.root ?? "/");
      setPathEditing(false);
      setPathDraft(next);
      setPathError(null);
      navigate(next);
    } catch (cause) {
      setPathError(errorMessage(cause));
    }
  };

  const renameTarget =
    dialog !== null && dialog.kind === "rename" ? { entry: dialog.entry, path: dialog.path } : null;
  const mount = config.name;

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
  }, [cwd]);

  const visiblePaths = useMemo(() => {
    const paths: string[] = [];
    const visit = (listing: FsEntry[], parent: string) => {
      for (const entry of listing) {
        const path = joinRel(parent, entry.name);
        paths.push(path);
        const nested = children[path]?.entries;
        if (entry.kind === "dir" && nested && expanded.has(path)) visit(nested, path);
      }
    };
    if (currentEntries !== null) visit(currentEntries, cwd);
    return paths;
  }, [currentEntries, cwd, children, expanded]);

  useEffect(() => {
    onVisiblePaths?.(visiblePaths);
  }, [onVisiblePaths, visiblePaths]);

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

  const openTab = (mount: string, path: string, name: string) => {
    if (onProjectTool) {
      onProjectTool({ kind: "editor", mount, path, name });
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

  const openFile = (path: string, name: string) => {
    // Reopening a file that still has an unsaved draft asks what to do with
    // it instead of silently restoring or silently discarding it.
    if (getDirtyDraft(mount, path) !== undefined) {
      setPendingOpen({ mount, path, name });
      return;
    }
    openTab(mount, path, name);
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
      childrenLoading.current.add(path);
      void (async () => {
        try {
          const result = await rpc.call("fs_list", { mount, path: path === "" ? "." : path });
          childrenCache.current.set(path, result.entries);
          setChildren((prev) => ({ ...prev, [path]: { entries: result.entries, error: null } }));
        } catch (cause) {
          setChildren((prev) => ({ ...prev, [path]: { entries: null, error: errorMessage(cause) } }));
        } finally {
          childrenLoading.current.delete(path);
        }
      })();
    },
    [rpc, mount],
  );

  const toggleExpand = (path: string) => {
    if (!expanded.has(path)) loadChildren(path);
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
    setDialogBusy(true);
    setDialogError(null);
    try {
      const parent = contextEntry !== null ? (contextEntry.entry.kind === "dir" ? contextEntry.path : parentRel(contextEntry.path)) : cwd;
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

  // The browser downloads through the plugin's HTTP route: streaming a file
  // or a folder ZIP through RPC would mean buffering it as JSON. The
  // confirmation dialog hands the URL to the host's save-file helper.
  const downloadTarget = async (target: { entry: FsEntry | null; path: string }) => {
    const isDir = target.entry === null || target.entry.kind === "dir";
    const folderName = cwd === "" ? mount : cwd.slice(cwd.lastIndexOf("/") + 1);
    const base = target.entry?.name ?? folderName;
    const fileName = isDir ? `${base}.zip` : base;
    const url = downloadUrl(pluginId, mount, target.path);
    try {
      const outcome = await experimental_saveFile({ fileName, url });
      if (outcome === "failed") toast.error(`Could not start download of ${fileName}`);
      else toast.success(`Downloading ${fileName}`);
    } catch (cause) {
      toast.error(`Download failed: ${errorMessage(cause)}`);
    }
  };

  const copySelection = async () => {
    if ((mappedLocalRoot ?? localDirectory) === null || copying) return;
    setCopying(true);
    try {
      for (const { entry, path } of selection) {
        const name = entry.kind === "dir" ? `${entry.name}.zip` : entry.name;
        try {
          let destination = localDirectory;
          const match = matchMapping(mappings, "remote", path);
          if (match !== undefined) {
            if (mappedLocalRoot == null || match.mapping.localRoot === undefined) throw new Error("Choose the project’s mapped local folder first.");
            const target = mappingPath(match.mapping.localRoot, match.relative);
            destination = await lookupLocalDirectory(mappedLocalRoot, parentRel(target), true);
          }
          if (destination === null) throw new Error("The destination folder is unavailable.");
          const savedName = await copyRemoteToLocal(destination, name, downloadUrl(pluginId, mount, path), match === undefined ? "keep-both" : "create");
          toast.success(`Saved ${savedName} in ${destination.name}`);
        } catch (cause) {
          toast.error(`Could not save ${name}: ${errorMessage(cause)}`);
        }
      }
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
  // a finished (or canceled) upload may have added, replaced, or partly
  // written files in the directory being browsed.
  useEffect(() => {
    let wasActive = getUploads().some(
      (job) => job.mount === mount && isActive(job.status),
    );
    return subscribeUploads(() => {
      const active = getUploads().some(
        (job) => job.mount === mount && isActive(job.status),
      );
      if (wasActive && !active) invalidate();
      wasActive = active;
    });
  }, [mount, invalidate]);

  /** Open the host file picker; the chosen files upload into `createParent`. */
  const chooseUpload = () => {
    uploadTarget.current = createParent;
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

  if (!config.connected) {
    return null; // the page renders the pick-a-mount hint instead
  }

  const canCopyToLocal = (mappedLocalRoot ?? localDirectory) !== null;
  const crumbs = segmentsRel(cwd);

  // Directory the create menu will target: a right-clicked folder/file, or
  // the current directory when the click hit empty space.
  const createParent = contextEntry !== null ? (contextEntry.entry.kind === "dir" ? contextEntry.path : parentRel(contextEntry.path)) : cwd;
  const createParentLabel = createParent === "" ? "/" : createParent;
  const actions = [
    { label: "New file", run: () => setDialog({ kind: "file" }) },
    { label: "New folder", run: () => setDialog({ kind: "folder" }) },
    { label: "Upload file", run: chooseUpload },
    { label: downloadLabel(contextEntry), run: () => setConfirmDownload(contextEntry ?? { entry: null, path: cwd }) },
    { label: "Open terminal", run: () => openTerminal(createParent, createParentLabel) },
  ];
  if (contextEntry !== null) {
    const target = contextEntry;
    if (onCompare !== undefined && target.entry.kind !== "dir") {
      actions.push({ label: "Edit server file", run: () => openFile(target.path, target.entry.name) });
    }
    actions.push(
      { label: "Rename", run: () => setDialog({ kind: "rename", ...target }) },
      { label: "Delete", run: () => requestDelete(target) },
      { label: "Copy Relative Path", run: () => copyPathToClipboard(target.path, "Relative path copied") },
      { label: "Copy Path", run: () => copyPathToClipboard(absoluteRemotePath(config.root ?? "/", target.path), "Path copied") },
    );
  }

  // Recursive row builder: expanded dirs render their children inline under
  // the row (indented); hover rename/delete buttons are on top-level rows
  // only — the context menu offers them for all rows including expanded
  // children. The name filter hides entries (files and folders alike)
  // whose name doesn't match, but keeps an expanded ancestor visible when a
  // matching descendant lives inside it.
  const matchesFilter = (entry: FsEntry) =>
    filterQuery === "" || entry.name.toLowerCase().includes(filterQuery);

  const hasMatchingDescendant = (path: string): boolean => {
    const child = children[path];
    if (child === undefined || child.entries === null) return false;
    return child.entries.some((entry) => {
      if (matchesFilter(entry)) return true;
      if (entry.kind !== "dir") return false;
      const childPath = joinRel(path, entry.name);
      return expanded.has(childPath) && hasMatchingDescendant(childPath);
    });
  };

  const listingRows: ReactNode[] = [];
  let visibleMatchCount = 0;
  const buildRows = (dirEntries: FsEntry[], dirPath: string, depth: number) => {
    const visible =
      filterQuery === ""
        ? dirEntries
        : dirEntries.filter((entry) => {
            if (matchesFilter(entry)) return true;
            if (entry.kind !== "dir") return false;
            const path = joinRel(dirPath, entry.name);
            return expanded.has(path) && hasMatchingDescendant(path);
          });
    const factor = sortDir === "asc" ? 1 : -1;
    const sorted = [...visible].sort((a, b) => {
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
      if (filterQuery !== "" && matchesFilter(entry)) visibleMatchCount += 1;
      listingRows.push(
        <li
          key={path}
          data-mapped={mapped || undefined}
          title={status === "excluded" ? comparisonLabels.excluded : undefined}
          className={cn(
            "group flex items-center gap-2 py-1.5 pr-2 transition-colors hover:bg-accent/40",
            depth === 0 && "rounded-md",
            projectId !== undefined && !mapped && "bg-orange-500/5 hover:bg-orange-500/10",
            status === "excluded" && "bg-violet-500/10 hover:bg-violet-500/15",
          )}
          style={{ paddingInlineStart: `min(${8 + depth * 14}px, 24%)` }}
          onContextMenu={() => setContextEntry({ entry, path })}
          onPointerDown={(event) => {
            if (event.pointerType !== "mouse") setContextEntry({ entry, path });
          }}
        >
          {canCopyToLocal ? (
            entry.kind !== "other" ? (
              <input
                type="checkbox"
                aria-label={`Select ${entry.name}`}
                checked={selection.some((item) => item.path === path)}
                onChange={(event) => {
                  const checked = event.currentTarget.checked;
                  setSelection((previous) => checked
                    ? [...previous, { entry, path }]
                    : previous.filter((item) => item.path !== path));
                }}
              />
            ) : <span className="w-3 shrink-0" />
          ) : null}
          {isDir ? (
            <button
              type="button"
              className="flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
              aria-label={isOpen ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
              title={isOpen ? `Collapse ${entry.name}` : `Expand ${entry.name}`}
              onClick={() => toggleExpand(path)}
            >
              <Icon
                name="ChevronRight"
                className={cn("size-4 transition-transform", isOpen && "rotate-90")}
              />
            </button>
          ) : (
            <span className="size-6 shrink-0" />
          )}
          <div className="flex min-w-0 flex-1 items-center gap-2">
          <button
            type="button"
            className="flex min-w-0 items-center gap-2 rounded-sm text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => {
              if (isDir) navigate(path);
              else if (!onCompare?.(path, entry)) openFile(path, entry.name);
            }}
            title={isDir ? `Open ${entry.name}` : onCompare && mapped ? `Compare ${entry.name}` : `Edit ${entry.name}`}
          >
            {entry.kind === "file" && entry.size > 0 && entry.size <= PHP_ICON_READ_BYTES && isPhpFile(entry.name)
              ? <RemotePhpIcon entry={entry} path={path} readSource={readPhpSource} />
              : <FileTypeIcon kind={entry.kind} name={entry.name} />}
            <span className="truncate">{entry.name}</span>
          </button>
          <ComparisonDot name={entry.name} status={status} onCheck={match?.mapping.localRoot !== undefined && onCheckStatus !== undefined ? () => onCheckStatus(path) : undefined} />
          </div>
          <span className="hidden w-20 shrink-0 text-right font-mono text-[11px] tabular-nums text-muted-foreground @sm:block">
            {isDir ? "" : formatBytes(entry.size)}
          </span>
          <span className="hidden w-24 shrink-0 text-right text-[11px] tabular-nums text-muted-foreground @lg:block">
            {formatMtime(entry.mtimeMs)}
          </span>
          <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 @lg:pointer-fine:hidden" aria-label={`Actions for ${entry.name}`} aria-haspopup="dialog" onClick={() => showActions({ entry, path })}>
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </Button>
          <div className="hidden w-14 shrink-0 items-center justify-end gap-0.5 @lg:pointer-fine:flex">
            {depth === 0 ? (
              <>
                <Button
                  variant="ghost"
                  size="icon"
                  className="size-6 text-muted-foreground/70 hover:text-foreground"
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
                  className="size-6 text-muted-foreground/70 hover:text-destructive"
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
            style={{ paddingLeft: 8 + (depth + 1) * 14 }}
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
            style={{ paddingLeft: 8 + (depth + 1) * 14 }}
          >
            {child.error}
          </li>,
        );
      } else if (child.entries !== null && child.entries.length === 0) {
        listingRows.push(
          <li
            key={`${path}:empty`}
            className="py-2 pr-3 text-xs italic text-muted-foreground"
            style={{ paddingLeft: 8 + (depth + 1) * 14 }}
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

  return (
    <div className="@container flex h-full min-h-0 flex-col bg-background">
      {/* Explorer-style address bar: crumbs by default, edits in place on
          click. The filter/refresh tools sit on their own row below. */}
      <div className="border-b border-border/70 bg-card/30">
        <form className="flex items-center gap-1.5 px-3 py-1.5" onSubmit={submitPath}>
          {pathEditing ? (
            <>
              <Input
                autoFocus
                value={pathDraft}
                onChange={(event) => {
                  setPathDraft(event.target.value);
                  setPathError(null);
                }}
                onKeyDown={(event) => {
                  if (event.key === "Escape") {
                    event.preventDefault();
                    cancelEditingPath();
                  }
                }}
                placeholder="Type a path and press Enter"
                aria-label="Go to path"
                aria-invalid={pathError !== null}
                spellCheck={false}
                className="h-9 min-w-0 text-base @lg:h-7 @lg:text-xs"
              />
              <Button
                type="submit"
                variant="outline"
                size="sm"
                className="h-9 shrink-0 px-2 text-xs @lg:h-7"
              >
                Go
              </Button>
              <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 @lg:size-7" aria-label="Cancel path editing" onClick={cancelEditingPath}>
                <Icon name="X" aria-hidden="true" />
              </Button>
            </>
          ) : (
            <>
              <div
                className="flex h-9 min-w-0 flex-1 cursor-text items-center gap-1 overflow-hidden rounded-md border border-input/80 bg-background/60 px-1 @lg:h-7"
                onClick={startEditingPath}
                title="Click to type a path"
              >
                <Button
                  variant="ghost"
                  size="sm"
                  type="button"
                  className={cn("h-8 shrink-0 px-1.5 text-xs @lg:h-6", cwd === "" && "text-foreground")}
                  onClick={(event) => {
                    event.stopPropagation();
                    navigate("");
                  }}
                  aria-label="Mount root"
                >
                  <Icon name="Terminal" className="mr-1 size-3.5" />
                  <span className={cn("truncate @lg:max-w-24", cwd === "" ? "max-w-32" : "hidden @lg:block")}>{mount}</span>
                </Button>
                {crumbs.length > 1 ? (
                  <Button type="button" variant="ghost" size="icon" className="size-8 shrink-0 @lg:hidden" aria-label="Go to parent folder" title={parentRel(cwd)} onClick={(event) => {
                    event.stopPropagation();
                    navigate(parentRel(cwd));
                  }}>
                    <Icon name="ArrowUp" aria-hidden="true" />
                  </Button>
                ) : null}
                {crumbs.map((segment, index) => {
                  const path = crumbs.slice(0, index + 1).join("/");
                  const last = index === crumbs.length - 1;
                  return (
                    <span key={path} className={cn("min-w-0 items-center", last ? "flex" : "hidden @lg:flex")}>
                      <Icon name="ChevronRight" className="hidden size-3 shrink-0 text-muted-foreground @lg:block" />
                      <Button
                        variant="ghost"
                        size="sm"
                        type="button"
                        className={cn("h-8 min-w-0 px-1.5 text-xs @lg:h-6", last && "text-foreground")}
                        aria-current={last ? "location" : undefined}
                        title={segment}
                        onClick={(event) => {
                          event.stopPropagation();
                          navigate(path);
                        }}
                      >
                        <span className="max-w-32 truncate">{segment}</span>
                      </Button>
                    </span>
                  );
                })}
              </div>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-9 shrink-0 @lg:size-7"
                aria-label="Edit path"
                title="Type a path"
                onClick={(event) => {
                  event.preventDefault();
                  startEditingPath();
                }}
              >
                <Icon name="EditFile" aria-hidden="true" />
              </Button>
            </>
          )}
        </form>
        {pathError === null ? null : (
          <p className="px-3 pb-1.5 text-xs text-destructive">{pathError}</p>
        )}
        <div className="flex items-center gap-1.5 px-3 pb-1.5">
          <div className="relative min-w-0 flex-1">
            <Input
              value={filter}
              onChange={(event) => setFilter(event.target.value)}
              placeholder="Filter this folder"
              aria-label="Filter by name"
              className="h-9 pr-7 text-base @lg:h-7 @lg:text-xs"
            />
            {filter === "" ? null : (
              <button
                type="button"
                aria-label="Clear filter"
                title="Clear filter"
                className="absolute right-1 top-1/2 flex size-5 -translate-y-1/2 items-center justify-center rounded text-muted-foreground hover:bg-state-hover hover:text-foreground"
                onClick={() => setFilter("")}
              >
                <Icon name="X" className="size-3" />
              </button>
            )}
          </div>
          {filterQuery === "" ? null : (
            <span
              className="shrink-0 text-[11px] tabular-nums text-muted-foreground"
              aria-live="polite"
            >
              {visibleMatchCount} {visibleMatchCount === 1 ? "match" : "matches"}
            </span>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-7 text-muted-foreground hover:text-foreground"
            aria-label="Reload"
            title="Reload"
            onClick={invalidate}
          >
            <Icon name="RotateCcw" className="size-3.5" />
          </Button>
          <Button type="button" variant="ghost" size="icon" className="size-9 shrink-0 @lg:pointer-fine:hidden" aria-label="Folder actions" aria-haspopup="dialog" onClick={() => showActions(null)}>
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </Button>
        </div>
      </div>

      {/* Listing — right-click anywhere (rows, headers, empty space) opens
          the create menu: new file / new folder. Right-clicking a folder
          entry creates inside that folder instead of the current directory. */}
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div
            className="min-h-0 flex-1 overflow-y-auto p-2"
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
            ) : currentEntries !== null && listingRows.length === 0 ? (
              <EmptyState
                icon="FolderOpen"
                title={`No matches for "${filter}"`}
                description="Try a different name, or reset the filter to see everything again."
                action={
                  <Button variant="outline" size="sm" onClick={() => setFilter("")}>
                    Reset filter
                  </Button>
                }
              />
            ) : (
              <>
                <ul className="divide-y divide-border/60 overflow-hidden rounded-lg border border-border/80 bg-card">
                  <li className="flex items-center gap-2 border-b border-border/60 bg-muted/40 px-3 py-1.5 text-[11px] font-medium text-muted-foreground">
                    {canCopyToLocal ? <span className="w-3 shrink-0" aria-hidden /> : null}
                    <span className="size-6 shrink-0" />
                    {(["name", "size", "mtimeMs"] as const).map((key) => (
                      <button
                        key={key}
                        type="button"
                        className={cn(
                          "rounded-sm font-medium transition-colors hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                          key === "name" && "flex min-w-0 flex-1 items-center gap-1 text-left",
                          key === "size" && "hidden w-20 shrink-0 text-right @sm:block",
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
                    <span className="w-9 shrink-0 @lg:pointer-fine:w-14" aria-hidden />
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
          {actions.map(({ label, run }) => <ContextMenuItem key={label} onSelect={run}>{label}</ContextMenuItem>)}
        </ContextMenuContent>
      </ContextMenu>

      {canCopyToLocal ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5">
          <span className="text-xs text-muted-foreground" aria-live="polite">{selection.length} selected</span>
          <Button variant="outline" size="sm" className="h-7 text-xs" disabled={copying || selection.length === 0} onClick={() => void copySelection()}>
            {copying ? "Copying…" : "Copy to local folder"}
          </Button>
        </div>
      ) : null}

      <Dialog open={actionsOpen} onOpenChange={setActionsOpen}>
        <DialogContent className="max-h-[85dvh] max-w-sm overflow-y-auto">
          <DialogHeader>
            <DialogTitle className="break-all pr-8">{contextEntry?.entry.name ?? "Folder actions"}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-1">
            {actions.map(({ label, run }) => (
              <Button key={label} type="button" variant="ghost" className="h-10 justify-start px-2" onClick={() => {
                setActionsOpen(false);
                run();
              }}>{label}</Button>
            ))}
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
          (cwd === "" ? mount : cwd.slice(cwd.lastIndexOf("/") + 1))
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
