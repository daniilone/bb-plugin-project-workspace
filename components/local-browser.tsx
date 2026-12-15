import { useEffect, useMemo, useRef, useState } from "react";
import { useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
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
import { openProjectFolder, type ProjectFolderHandle } from "./project-files";
import type { GitDestination } from "../lib/git-contract";
import { ComparisonDot } from "./comparison-dot";
import { FileTypeIcon, LocalFileTypeIcon } from "./file-type-icon";
import { comparisonLabels, isExcluded, matchMapping, type ComparisonStatus } from "./compare-files";
import type { FolderMapping } from "../contract";
import { cn } from "@/lib/utils";
import { gitStatusColors, gitStatusLabels, useProjectGitTree } from "./git-file-data";
import { errorMessage, joinRel, segmentsRel } from "./utils";

export type SelectedLocalFile = { handle: LocalFileHandle; path: string };

type LocalTreeRow = { entry: LocalEntry; path: string; depth: number };

export function LocalBrowser({
  remoteConnected,
  refreshVersion,
  onDirectoryChange,
  onUpload,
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
  onUpload: (files: SelectedLocalFile[]) => Promise<void>;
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
  onSetComparisonExcluded?: (path: string, excluded: boolean) => void;
  onOpenFile: (file: LocalFileHandle, path: string) => void;
}) {
  const [contextPath, setContextPath] = useState<string | null>(null);
  const contextMatch = contextPath === null ? undefined : matchMapping(mappings, "local", contextPath);
  const contextExcluded = contextMatch !== undefined && isExcluded(contextMatch);
  const sdk = useSdk();
  const projectFiles = projectId !== undefined;
  const supported = !projectFiles && canPickLocalDirectory();
  const [projectRoot, setProjectRoot] = useState<ProjectFolderHandle | null>(null);
  const [projectRetry, setProjectRetry] = useState(0);
  const [saved, setSaved] = useState<LocalDirectory | null>(null);
  const [trail, setTrail] = useState<LocalFolderHandle[]>([]);
  const [listing, setListing] = useState<{ folder: LocalFolderHandle; entries: LocalEntry[] } | null>(null);
  const [selected, setSelected] = useState<SelectedLocalFile[]>([]);
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const [childFolders, setChildFolders] = useState<Record<string, LocalEntry[]>>({});
  const openDirectories = useRef(new Map<string, LocalFolderHandle>());
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [manualRefresh, setManualRefresh] = useState(0);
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
  const gitInfo = useProjectGitTree(root === null ? undefined : gitDestination, manualRefresh + refreshVersion);

  const { hostId, rootPath } = repository ?? {};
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
    setSelected([]);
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
    setSelected([]);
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
  }, [folder, manualRefresh, refreshVersion]);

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
        setSelected([]);
        setError(errorMessage(cause));
      }
    });
    return () => { active = false; };
  }, [folder, manualRefresh, refreshVersion]);

  const navigate = (next: LocalFolderHandle[]) => {
    setTrail(next);
    setSelected([]);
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

  const sendSelected = async () => {
    setUploading(true);
    try {
      await onUpload(selected);
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setUploading(false);
    }
  };

  return (
    <section aria-label="Local files" className="flex h-full min-h-0 min-w-0 flex-col bg-background">
      <div className="border-b border-border/70 bg-card/30 px-3 py-1.5">
        <div className="flex flex-wrap items-center gap-1.5">
          <h2 className="mr-auto text-xs font-medium">Local files</h2>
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
            {[root.name, ...localPath].map((part, index) => (
              <Button key={index} variant="ghost" size="sm" className="h-6 px-1 text-xs" aria-current={index === localPath.length ? "location" : undefined} onClick={() => onNavigate?.(localPath.slice(0, index).join("/"))}>
                {index > 0 ? <Icon name="ChevronRight" className="size-3" /> : null}
                {part}
              </Button>
            ))}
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
      <div className="min-h-0 flex-1 overflow-auto p-2">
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
          <ContextMenuTrigger asChild disabled={onSetComparisonExcluded === undefined}>
          <ul className="divide-y divide-border/60 rounded-lg border border-border/80 bg-card" onContextMenuCapture={(event) => {
            const path = (event.target as Element).closest<HTMLElement>("[data-local-path]")?.dataset.localPath;
            if (path === undefined || matchMapping(mappings, "local", path) === undefined) {
              setContextPath(null);
              event.stopPropagation();
              return;
            }
            setContextPath(path);
          }}>
            {rows.map(({ entry, path, depth }) => {
              const name = entry.handle.name;
              const match = matchMapping(mappings, "local", path);
              const mapped = match !== undefined;
              const status = statuses?.get(path);
              const git = gitInfo(path);
              const gitTitle = git === undefined ? undefined : `Git: ${gitStatusLabels[git]}`;
              return (
                <li key={path} data-local-path={path} data-mapped={mapped || undefined} title={status === "excluded" ? comparisonLabels.excluded : undefined} className={cn(
                  "flex items-center gap-2 py-1.5 pr-2 text-sm hover:bg-accent/40",
                  remoteConnected && relativePath !== undefined && !mapped && "bg-orange-500/5 hover:bg-orange-500/10",
                  remoteConnected && status === "excluded" && "bg-violet-500/10 hover:bg-violet-500/15",
                )} style={{ paddingInlineStart: `min(${8 + depth * 15}px, 24%)` }}>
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
                      <input type="checkbox" aria-label={name} title={`Select ${name} for upload`} checked={selected.some((file) => file.path === path)} onChange={(event) => {
                        const checked = event.currentTarget.checked;
                        setSelected((previous) => checked ? [...previous, { handle: entry.handle, path }] : previous.filter((file) => file.path !== path));
                      }} />
                      <button type="button" data-git-status={git} title={gitTitle} className={cn("flex min-w-0 items-center gap-2 rounded-sm text-left hover:underline focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                        git && gitStatusColors[git],
                      )} onClick={() => onOpenFile(entry.handle, path)}>
                        <LocalFileTypeIcon file={entry.handle} />
                        <span className="truncate">{name}</span>
                      </button>
                    </>
                  )}
                  <ComparisonDot name={name} status={status} onCheck={match?.mapping.localRoot !== undefined && onCheckStatus !== undefined ? () => onCheckStatus(path) : undefined} />
                </li>
              );
            })}
          </ul>
          </ContextMenuTrigger>
          {contextMatch === undefined ? null : (
            <ContextMenuContent>
              <ContextMenuItem disabled={comparisonRuleSaving} onSelect={() => {
                if (contextPath !== null) onSetComparisonExcluded?.(contextPath, !contextExcluded);
              }}>
                {contextExcluded ? "Include in comparison" : "Exclude from comparison"}
              </ContextMenuItem>
            </ContextMenuContent>
          )}
          </ContextMenu>
        ) : null}
      </div>
      {folder !== null ? (
        <div className="flex items-center justify-between gap-2 border-t border-border/70 px-3 py-1.5">
          <span className="text-xs text-muted-foreground" aria-live="polite">{selected.length} selected</span>
          <Button variant="outline" size="sm" className="h-7 text-xs" disabled={!remoteConnected || selected.length === 0 || uploading} onClick={() => void sendSelected()}>
            Upload to server
          </Button>
        </div>
      ) : null}
    </section>
  );
}
