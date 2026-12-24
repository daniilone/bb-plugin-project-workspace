import { useEffect, useMemo, useRef, useState, type RefObject } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSub, ContextMenuSubContent, ContextMenuSubTrigger, ContextMenuTrigger } from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import type { FolderMapping } from "../contract";
import { isExcluded, type ComparisonStatus, type ReadRemoteFolder, type VisibleComparisonEntry } from "./compare-files";
import { ComparisonDot } from "./comparison-dot";
import { FileActionsDropdown, FileMenuItems } from "./file-menu";
import { gitStatusColors, gitStatusLabels, useProjectGitTree } from "./git-file-data";
import type { GitDestination } from "../lib/git-contract";
import { FileTypeIcon, LocalFileTypeIcon } from "./file-type-icon";
import { focusFileTree, navigateFileTree } from "./file-tree-keyboard";
import { fileRowSurface, fileRowTint, fileTreeColumns, fileTreeRowStyle, fileTreeSlot } from "./file-tree-layout";
import type { LocalFileActions, SelectedProjectEntry } from "./local-browser";
import { listLocalDirectory, lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { mappingPath } from "./project-folders";
import type { RemoteFileActions, RemoteSelection } from "./remote-browser";
import { errorMessage, joinRel, parentRel, parsePathInput, segmentsRel } from "./utils";

import { FolderPathDialog } from "./folder-path-dialog";

type HybridRow = {
  path: string;
  name: string;
  local?: SelectedProjectEntry;
  remote?: RemoteSelection;
  folder: boolean;
};

function remoteMissing(error: unknown): boolean {
  return /(?:not found|no such file|not a directory)/i.test(errorMessage(error));
}

export function HybridBrowser({
  localRoot, gitDestination, mapping, readRemote, refreshVersion, treeRef, localActions, remoteActions,
  localStatuses, remoteStatuses, onLocalEntries, onRemoteEntries, onOpen, onCheck,
}: {
  localRoot: LocalFolderHandle | null;
  gitDestination?: GitDestination;
  mapping: FolderMapping;
  readRemote?: ReadRemoteFolder;
  refreshVersion: number;
  treeRef: RefObject<HTMLDivElement | null>;
  localActions: RefObject<LocalFileActions | null>;
  remoteActions: RefObject<RemoteFileActions | null>;
  localStatuses: ReadonlyMap<string, ComparisonStatus>;
  remoteStatuses: ReadonlyMap<string, ComparisonStatus>;
  onLocalEntries: (entries: VisibleComparisonEntry[]) => void;
  onRemoteEntries: (entries: VisibleComparisonEntry[]) => void;
  onOpen: (local?: SelectedProjectEntry, remote?: RemoteSelection, preview?: boolean) => void;
  onCheck: (side: "local" | "remote", path: string) => void;
}) {
  const [directory, setDirectory] = useState("");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [pickerOpen, setPickerOpen] = useState(false);
  const [reload, setReload] = useState(0);
  const [query, setQuery] = useState("");
  const gitInfo = useProjectGitTree(localRoot === null ? undefined : gitDestination, refreshVersion + reload);
  const [selection, setSelection] = useState<string[]>([]);
  const [context, setContext] = useState<string>();
  const anchor = useRef<string | undefined>(undefined);
  const activePath = useRef<string | undefined>(undefined);
  const readDirectory = useMemo(() => {
    const cache = new Map<string, ReturnType<typeof load>>();
    async function load(path: string) {
      const localPath = mapping.localRoot === undefined ? undefined : mappingPath(mapping.localRoot, path);
      const remotePath = mappingPath(mapping.remoteRoot, path);
      const [local, remote] = await Promise.allSettled([
        localPath !== undefined && localRoot !== null
          ? lookupLocalDirectory(localRoot, localPath).then((folder) => folder ? listLocalDirectory(folder) : null)
          : Promise.resolve(null),
        readRemote?.(remotePath).catch((error) => {
          if (remoteMissing(error)) return { entries: [], truncated: false };
          throw error;
        }),
      ]);
      const rows = new Map<string, HybridRow>();
      if (localPath !== undefined && local.status === "fulfilled") {
        for (const entry of local.value ?? []) {
          const name = entry.handle.name;
          rows.set(name, { path: joinRel(path, name), name, local: { entry, path: joinRel(localPath, name) }, folder: entry.kind === "directory" });
        }
      }
      if (remote.status === "fulfilled") {
        for (const entry of remote.value?.entries ?? []) {
          if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) continue;
          const row = rows.get(entry.name);
          rows.set(entry.name, { ...row, path: joinRel(path, entry.name), name: entry.name,
            remote: { entry, path: joinRel(remotePath, entry.name) }, folder: row?.folder === true || entry.kind === "dir" });
        }
      }
      const errors = [local, remote].flatMap((result) => result.status === "rejected" ? [errorMessage(result.reason)] : []);
      const truncated = remote.status === "fulfilled" && remote.value?.truncated === true;
      if (truncated) errors.push("Server listing is incomplete");
      return { rows: [...rows.values()].sort((a, b) => Number(b.folder) - Number(a.folder) || a.name.localeCompare(b.name)),
        localExists: local.status === "fulfilled" && local.value !== null, errors, truncated };
    }
    return (path: string) => {
      const pending = cache.get(path) ?? load(path);
      cache.set(path, pending);
      return pending;
    };
  }, [mapping.localRoot, mapping.remoteRoot, localRoot, readRemote, refreshVersion, reload]);
  type Directory = Awaited<ReturnType<typeof readDirectory>>;
  const [listings, setListings] = useState<{ read: typeof readDirectory; entries: Map<string, Directory> }>();
  useEffect(() => {
    let active = true;
    void Promise.all([directory, ...expanded].map(async (path) => {
      const listing = await readDirectory(path);
      if (!active) return;
      setListings((previous) => {
        const entries = previous?.read === readDirectory ? previous.entries : undefined;
        if (entries?.get(path) === listing) return previous;
        return { read: readDirectory, entries: new Map([...(entries ?? []), [path, listing]]) };
      });
    }));
    return () => { active = false; };
  }, [directory, expanded, readDirectory]);

  const currentListings = listings?.read === readDirectory ? listings.entries : undefined;
  const listing = currentListings?.get(directory);
  const rows = useMemo(() => {
    const result: (HybridRow & { depth: number; complete: boolean })[] = [];
    const visit = (path: string, depth: number) => {
      const listing = currentListings?.get(path);
      if (!listing) return;
      for (const row of listing.rows) {
        result.push({ ...row, depth, complete: listing.errors.length === 0 });
        if (expanded.has(row.path)) visit(row.path, depth + 1);
      }
    };
    visit(directory, 0);
    return result;
  }, [currentListings, directory, expanded]);

  useEffect(() => {
    onLocalEntries(rows.flatMap(({ local }) => local ? [{ path: local.path, file: local.entry.kind === "file" }] : []));
    onRemoteEntries(rows.flatMap(({ remote }) => remote ? [{ path: remote.path, file: remote.entry.kind === "file" }] : []));
  }, [rows, onLocalEntries, onRemoteEntries]);

  const readFolders = useMemo(() => async (path: string) => {
    const listing = await readDirectory(path);
    if (listing.errors.length > 0 && listing.rows.length === 0) throw new Error(listing.errors[0]);
    return { folders: listing.rows.filter((row) => row.folder).map((row) => row.name), truncated: listing.truncated };
  }, [readDirectory]);
  const visible = rows.filter(({ name }) => name.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const selected = rows.filter(({ path }) => selection.includes(path));
  const localDirectory = mapping.localRoot === undefined ? undefined : mappingPath(mapping.localRoot, directory);
  const mappedDirectory = mappingPath(mapping.remoteRoot, directory);
  const [toolbarOpen, setToolbarOpen] = useState(false);

  const getMenus = (row?: HybridRow, items: HybridRow[] = selected) => {
    const local = items.flatMap(({ local }) => local ? [local] : []);
    const remote = items.flatMap(({ remote }) => remote ? [remote] : []);
    const currentRemote = row?.remote ?? remote.at(-1) ?? null;
    const result = [];
    if (local.length || items.length === 0 && listing?.localExists) {
      const groups = localActions.current?.(local, localDirectory) ?? [];
      if (groups.length) result.push({ label: "Local", groups });
    }
    if (currentRemote || items.length === 0 && readRemote) {
      const groups = remoteActions.current?.(currentRemote, remote, mappedDirectory) ?? [];
      if (groups.length) result.push({ label: "Server", groups });
    }
    return result;
  };
  const navigate = (path: string) => {
    setDirectory(path);
    setExpanded(new Set());
    setSelection([]);
    setContext(undefined);
    setQuery("");
    activePath.current = undefined;
    anchor.current = undefined;
  };
  const toggleFolder = (row: HybridRow) => {
    const next = new Set(expanded);
    if (next.delete(row.path)) {
      for (const path of next) if (path.startsWith(row.path + "/")) next.delete(path);
      setSelection((paths) => paths.filter((path) => !path.startsWith(row.path + "/")));
    } else next.add(row.path);
    setExpanded(next);
  };
  const activate = (row: HybridRow) => {
    if (row.folder) toggleFolder(row);
    else onOpen(row.local, row.remote);
  };
  const select = (row: HybridRow, keys: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean }) => {
    activePath.current = row.path;
    if (keys.shiftKey && anchor.current !== undefined) {
      const start = visible.findIndex(({ path }) => path === anchor.current);
      const end = visible.findIndex(({ path }) => path === row.path);
      if (start >= 0 && end >= 0) {
        setSelection(visible.slice(Math.min(start, end), Math.max(start, end) + 1).map(({ path }) => path));
        return;
      }
    }
    anchor.current = row.path;
    setSelection((previous) => keys.ctrlKey || keys.metaKey
      ? (previous.includes(row.path) ? previous.filter((path) => path !== row.path) : [...previous, row.path])
      : [row.path]);
  };
  const contextRow = rows.find(({ path }) => path === context);
  const contextItems = contextRow && !selection.includes(contextRow.path) ? [contextRow] : selected;
  const crumbs = segmentsRel(directory);
  return <section aria-label="Hybrid files" className="flex h-full min-h-0 flex-col bg-background">
    <div className="flex min-h-8 shrink-0 items-center gap-1 border-b border-border px-2 text-xs">
      <nav aria-label="Hybrid path" className="flex h-6 min-w-0 flex-1 items-center overflow-hidden rounded-md border border-input/80">
        <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0" aria-label="Choose mapped path"
          title="Go to mapped folder" aria-haspopup="dialog" onClick={() => setPickerOpen(true)}><Icon name="FolderOpen" /></Button>
        <Button type="button" variant="ghost" size="sm" className="h-5 shrink-0 px-1 text-xs"
          aria-label="Mapping root" aria-current={directory === "" ? "location" : undefined} onClick={() => navigate("")}>Root</Button>
        {directory !== "" && <Button type="button" variant="ghost" size="icon" className="size-5 shrink-0" aria-label="Go to parent folder"
          onClick={() => navigate(parentRel(directory))}><Icon name="ArrowUp" /></Button>}
        {crumbs.map((name, index) => {
          const path = crumbs.slice(0, index + 1).join("/");
          return <Button key={path} type="button" variant="ghost" size="sm" className="h-5 min-w-0 px-1 text-xs"
            aria-current={path === directory ? "location" : undefined} onClick={() => navigate(path)}><span className="truncate">{name}</span></Button>;
        })}
      </nav>
      {selected.length > 0 && <span className="shrink-0 text-muted-foreground" aria-live="polite">{selected.length} selected</span>}
      <input type="search" aria-label="Search hybrid files" placeholder="Search" value={query} onChange={(event) => setQuery(event.target.value)}
        className="h-6 w-20 min-w-0 rounded border border-input px-1" />
      <Button type="button" variant="ghost" size="icon" className="size-6 shrink-0" aria-label="Reload hybrid files"
        onClick={() => setReload((version) => version + 1)}><Icon name="RotateCcw" /></Button>
      <DropdownMenu.Root open={toolbarOpen} onOpenChange={setToolbarOpen}>
        <DropdownMenu.Trigger asChild><Button type="button" variant="ghost" size="icon" className="size-6 shrink-0"
          aria-label="File actions"><Icon name="MoreHorizontal" /></Button></DropdownMenu.Trigger>
        {toolbarOpen && <FileActionsDropdown menus={getMenus()} />}
      </DropdownMenu.Root>
    </div>
    {pickerOpen && <FolderPathDialog side="hybrid" initialPath={directory} rootName={mapping.name}
      parsePath={(value) => parsePathInput(value, "/")} readFolders={readFolders}
      onClose={() => setPickerOpen(false)} onChoose={(path) => { navigate(path); setPickerOpen(false); }} />}
    {[...new Set([directory, ...expanded].flatMap((path) => currentListings?.get(path)?.errors ?? []))].map((error) => <p key={error} role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>)}
    <ContextMenu>
      <ContextMenuTrigger asChild>
        <div ref={treeRef} role="group" aria-label="Hybrid file tree" tabIndex={0} className="min-h-0 flex-1 overflow-y-auto p-1 focus-visible:ring-1 focus-visible:ring-ring"
          onContextMenuCapture={(event) => setContext((event.target as Element).closest<HTMLElement>("[data-hybrid-key]")?.dataset.hybridKey)}
          onClickCapture={(event) => focusFileTree(event, treeRef.current)}
          onKeyDown={(event) => navigateFileTree(event, {
            rows: visible, currentPath: activePath.current ?? null, expanded, isFolder: (row) => row.folder,
            toggleFolder, activate, select, revealParent: () => { if (directory !== "") navigate(parentRel(directory)); },
            search: { query, change: setQuery, step: (direction) => {
              const index = visible.findIndex(({ path }) => path === activePath.current);
              const next = visible[Math.max(0, Math.min(visible.length - 1, index + direction))];
              if (next) select(next, { shiftKey: false, ctrlKey: false, metaKey: false });
            } },
          })}>
          {!listing ? <p role="status" className="px-2 py-1 text-xs text-muted-foreground">Loading files…</p>
            : visible.length === 0 ? <p className="px-2 py-1 text-xs text-muted-foreground">No files found</p> : null}
          <ul className={cn(fileTreeColumns, "divide-y divide-border/60 rounded bg-card")}>
            {visible.map((row) => {
              const checked = selection.includes(row.path);
              const status = (row.local && localStatuses.get(row.local.path)) ?? (row.remote && remoteStatuses.get(row.remote.path));
              const tint = status === "excluded" || isExcluded({ mapping, relative: row.path }) ? "excluded"
                : row.local && !row.remote && readRemote && row.complete ? "local"
                : !row.local && row.complete ? "server" : undefined;
              const open = expanded.has(row.path);
              const git = row.local === undefined ? undefined : gitInfo(row.local.path);
              return <li key={row.path} data-hybrid-key={row.path} data-tree-path={row.path} data-selected={checked || undefined} data-presence={row.local ? row.remote ? "both" : "local" : "server"}
                title={tint === "local" ? "Local only" : tint === "server" ? "Server only" : undefined}
                className={cn("flex min-h-[22px] items-center gap-1 pr-1 text-xs pointer-coarse:min-h-10",
                  fileRowSurface(tint))}
                style={{ ...fileTreeRowStyle(row.depth), ...fileRowTint(tint) }}
                onClick={(event) => {
                  select(row, event);
                  if (!row.folder && !event.shiftKey && !event.ctrlKey && !event.metaKey && !event.altKey && event.detail <= 1) {
                    onOpen(row.local, row.remote, true);
                  }
                }}
                onDoubleClick={(event) => { if (!event.shiftKey && !event.ctrlKey && !event.metaKey) activate(row); }}>
                {row.folder ? <button type="button" className={cn(fileTreeSlot, "grid place-items-center rounded hover:bg-accent")}
                  aria-expanded={open} aria-label={(open ? "Collapse " : "Expand ") + row.name}
                  onClick={(event) => { event.stopPropagation(); toggleFolder(row); }}
                  onDoubleClick={(event) => event.stopPropagation()}>
                  <Icon name="ChevronRight" className={cn("size-3.5", open && "rotate-90")} />
                </button> : <span aria-hidden="true" className={fileTreeSlot} />}
                <div className="flex min-w-0 max-w-full items-center gap-1">
                  <button type="button" data-select-row aria-label={row.name} data-git-status={git}
                    title={git === undefined || git === "ignored" ? undefined : `Git: ${gitStatusLabels[git]}`} className="flex min-w-0 max-w-full items-center gap-2 text-left"
                    onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); activate(row); } }}>
                    {row.local?.entry.kind === "file" && !row.folder ? <LocalFileTypeIcon file={row.local.entry.handle} /> :
                      <FileTypeIcon kind={row.folder ? "dir" : row.remote?.entry.kind ?? "file"} name={row.name} />}
                    <span className={cn("truncate", git && gitStatusColors[git])}>{row.name}</span>
                  </button>
                  {status && <span onClick={(event) => event.stopPropagation()}>
                    <ComparisonDot name={row.name} status={status} onCheck={() => {
                      if (row.local) onCheck("local", row.local.path);
                      else if (row.remote) onCheck("remote", row.remote.path);
                    }} />
                  </span>}
                </div>
              </li>;
            })}
          </ul>
        </div>
      </ContextMenuTrigger>
      <ContextMenuContent>
        {contextRow && <ContextMenuItem onSelect={() => activate(contextRow)}>
          {contextRow.folder ? (expanded.has(contextRow.path) ? "Collapse folder" : "Expand folder")
            : contextRow.local && contextRow.remote ? "Open differences" : "Open file"}
        </ContextMenuItem>}
        {getMenus(contextRow, contextItems).map(({ label, groups }) => <ContextMenuSub key={label}>
          <ContextMenuSubTrigger>{label}</ContextMenuSubTrigger>
          <ContextMenuSubContent><FileMenuItems groups={groups} /></ContextMenuSubContent>
        </ContextMenuSub>)}
      </ContextMenuContent>
    </ContextMenu>
  </section>;
}
