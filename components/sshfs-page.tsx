// SSH connections page: mount list on the left (add/edit/delete/connect), remote file
// browser on the right. Configuration is stored in the plugin's `configs`
// setting (JSON); secrets stay server-side.
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type PointerEvent as ReactPointerEvent } from "react";
import {
  experimental_saveFile,
  experimental_useAppPanel,
  experimental_usePluginId,
  useBbContext,
  useBbNavigate,
  useRealtime,
  useRpc,
  useSdk,
} from "@get-bb/plugin-sdk/app";
import { useWorkspaceToast } from "./workspace-toast";
import type { rpcContract } from "../server";
import type { workspaceGitContract } from "../lib/git-contract";
import type { LocalWatchSignal } from "../lib/comparison-index-contract";
import { type ConfigView, type FsEntry, type ProjectFolders, type SshFsConfig, type TmuxSession, DEFAULT_GROUP, SSHF_CHANGED, LOCAL_FS_CHANGED } from "../contract";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { ProjectThreads } from "./project-threads";
import { ProjectAgents } from "./project-agents";
import { ProjectAiUsagePage } from "./project-ai-usage";
import { ProjectGit, type GitFileLocation } from "./project-git";
import { useProjectRepositories } from "./project-repositories";
import { LocalRepositoryControls } from "./local-repository-controls";
import { parseWorkspaceRoute, projectViewPath, workspaceViews, type WorkspaceView, WORKSPACE_PATH } from "./workspace-route";
import { PROJECT_PICKER_PATH, readWorkspaceFolders, rememberWorkspaceFolder, rememberWorkspaceSubPath } from "./workspace-state";
import { SshTerminal } from "./ssh-terminal";
import { copyRemoteToLocal, downloadUrl, listLocalDirectory, lookupLocalDirectory, type LocalFileHandle, type LocalFolderHandle } from "./local-files";
import { HybridBrowser } from "./hybrid-browser";
import { LocalBrowser, type LocalFileActions, type SelectedLocalFile, type SelectedProjectEntry } from "./local-browser";
import { clearDirtyDraft, getDirtyDraft } from "./draft-store";
import { ComparableFile, type FileComparisonTarget, type ComparableFileView } from "./file-comparison";
import { isWindowsProjectPath, openProjectFile, projectFolderHandle, validProjectEntryName, type ProjectFolderHandle } from "./project-files";
import { comparisonLabels, isExcluded, mappingsInRepository, matchMapping, setComparisonExcluded, useMappedComparison, type RemoteListing, type VisibleComparisonEntry } from "./compare-files";
import { FolderMappingDialog, mappingPath, mappingRelative, projectWorkspace, readProjectBindings, storeProjectBindings, type FolderMapping } from "./project-folders";
import { RemoteBrowser, type RemoteFileActions, type RemoteSelection } from "./remote-browser";
import { ConfigDialog, type PasswordAction } from "./config-dialog";
import { ConfirmDialog } from "./confirm-dialog";
import { EmptyState, LoadingState } from "./empty-state";
import { ImportDialog } from "./import-dialog";
import type { ConnectionEntry } from "../lib/connection-file";
import { buildTmuxChatPrompt, TMUX_MISSING_MESSAGE, tmuxSessionNameForHost } from "../lib/tmux";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  expireStaleSessions,
  getLastSelectedMount,
  getMountCwd,
  getMountSession,
  markMountConnected,
  markMountDisconnected,
  setLastSelectedMount,
  setMountCwd,
} from "./session-store";
import { baseName, errorMessage, formatBytes, joinRel, parentRel } from "./utils";
import {
  cancelAllTransfers,
  cancelTransfer,
  clearFinishedTransfers,
  enqueueUploads,
  isActive,
  pauseTransfer,
  resumeTransfer,
  runDownload,
  useTransfers,
  type TransferView,
} from "./upload-store";

function useConfigs() {
  const rpc = useRpc<typeof rpcContract>();
  const [configs, setConfigs] = useState<ConfigView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(async () => {
    try {
      const result = await rpc.call("configs_list", null);
      setConfigs(result.configs);
      setError(null);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  }, [rpc]);
  useEffect(() => {
    void reload();
  }, [reload]);
  return { configs, error, reload };
}

/**
 * Group configs for the sidebar, keeping each group's connections in config
 * order. Configs saved before grouping existed fall back to DEFAULT_GROUP.
 */
type OpenFileTarget = FileComparisonTarget & { repositoryKey?: string };
type OpenFileTab = {
  id: string;
  project: string;
  target: OpenFileTarget;
  view: ComparableFileView;
  preview: boolean;
  dirty: boolean;
};

export function groupConfigs(
  configs: ConfigView[],
): Array<{ name: string; configs: ConfigView[] }> {
  const groups = new Map<string, ConfigView[]>();
  for (const config of configs) {
    const name = config.group ?? DEFAULT_GROUP;
    const bucket = groups.get(name);
    if (bucket === undefined) groups.set(name, [config]);
    else bucket.push(config);
  }
  return [...groups.entries()].map(([name, items]) => ({ name, configs: items }));
}

/** Unique group names in first-appearance order (dialog suggestions). */
function groupNames(configs: ConfigView[] | null): string[] {
  return groupConfigs(configs ?? []).map((group) => group.name);
}

type PreparedUpload = { path: string; file: File; replace?: boolean };

function repositoryPrefix({ checkoutPath, rootPath }: GitFileLocation): string {
  const windows = /^[a-z]:|^\\\\/i.test(checkoutPath);
  const normalize = (path: string) => (windows ? path.replaceAll("\\", "/") : path).replace(/\/$/, "");
  const checkout = normalize(checkoutPath);
  const repository = normalize(rootPath);
  if (checkout === "") return repository.replace(/^\//, "");
  const nested = windows ? mappingRelative(checkout.toLowerCase(), repository.toLowerCase()) : mappingRelative(checkout, repository);
  return nested ? repository.slice(-nested.length) : "";
}

export function SshFsPage({ subPath, projectName }: { subPath: string; projectName?: string }) {
  const transferGroup = useId();
  const rpc = useRpc<typeof rpcContract>();
  const { configs, error, reload } = useConfigs();
  const sdk = useSdk();
  const pluginId = experimental_usePluginId();
  const [localRefresh, setLocalRefresh] = useState(0);
  const { projectId } = useBbContext();
  const navigate = useBbNavigate();
  const project = parseWorkspaceRoute(subPath);
  const fileProject = project?.id ?? "";
  const repositories = useProjectRepositories(project?.id);
  const { checkout, location, destination, defaultCheckout } = repositories;
  const gitRpc = useRpc<typeof workspaceGitContract>();
  const heading = repositories.projectName ?? projectName;
  const repositoryKey = location === undefined ? undefined : JSON.stringify([location.hostId, location.checkoutPath, location.rootPath]);
  const treeKey = fileProject === "" ? "local" : repositoryKey ?? "loading";
  const localFolderKey = repositoryKey === undefined ? undefined : "local:" + repositoryKey;
  const prefix = location === undefined ? "" : repositoryPrefix(location);
  const checkoutBrowser = useMemo(() => {
    if (location === undefined || destination?.environmentId === undefined || prefix === "") return undefined;
    const rootPath = location.checkoutPath;
    const checkoutDestination = { projectId: destination.projectId, environmentId: destination.environmentId };
    return {
      rootPath,
      prefix,
      folder: projectFolderHandle(sdk, location.hostId, rootPath,
        (path) => gitRpc.call("project_directory", { ...checkoutDestination, path })),
    };
  }, [location, destination, prefix, sdk, gitRpc]);
  const toast = useWorkspaceToast(project !== null);
  const routeThread = project?.threadId;
  const [workspaceView, setWorkspaceView] = useState<WorkspaceView>(project?.view ?? "files");
  const [showMountsOnNarrowLayout, setShowMountsOnNarrowLayout] = useState(true);
  const [fileSide, setFileSide] = useState<"local" | "hybrid" | "server">(() => project === null ? "server" : "local");
  const localTree = useRef<HTMLDivElement>(null);
  const serverTree = useRef<HTMLDivElement>(null);
  const hybridTree = useRef<HTMLDivElement>(null);
  const localActions = useRef<LocalFileActions | null>(null);
  const remoteActions = useRef<RemoteFileActions | null>(null);
  const [navigatorWidth, setNavigatorWidth] = useState(() => Math.min(65, Math.max(20, loadNumber("navigatorWidth", 35))));
  useEffect(() => {
    try { window.localStorage.setItem("project-workspace:navigatorWidth", String(navigatorWidth)); } catch { /* Storage may be unavailable. */ }
  }, [navigatorWidth]);
  const focusTree = useCallback((side: "local" | "hybrid" | "server") => {
    const tree = side === "local" ? localTree : side === "hybrid" ? hybridTree : serverTree;
    if (tree.current === null) return false;
    setFileSide(side);
    tree.current.focus({ preventScroll: true });
    if (document.activeElement !== tree.current) {
      requestAnimationFrame(() => tree.current?.focus({ preventScroll: true }));
    }
    return true;
  }, []);
  const focusActiveFileTree = useCallback(() => {
    if (!focusTree(fileSide)) focusTree("local");
  }, [fileSide, focusTree]);
  const filesWereVisible = useRef(false);
  const lastFocusedFileTree = useRef<HTMLDivElement | null>(null);
  useLayoutEffect(() => {
    const filesVisible = fileProject !== "" && workspaceView === "files";
    const enteringFiles = filesVisible && !filesWereVisible.current;
    filesWereVisible.current = filesVisible;
    // Loading or switching repositories can replace the focused tree.
    const treeReplaced = lastFocusedFileTree.current?.isConnected === false && document.activeElement === document.body;
    if (filesVisible && (enteringFiles || treeReplaced)) focusActiveFileTree();
  }, [fileProject, workspaceView, treeKey, focusActiveFileTree]);
  const [projectTool, setProjectTool] = useState<{ kind: "terminal"; mount: string; path: string; name: string } | null>(null);
  const [bindings, setBindings] = useState(readProjectBindings);
  const workspaceWrites = useRef(new Map<string, number>());
  const [mappingToDelete, setMappingToDelete] = useState<{ projectId: string; id: string; name: string }>();
  const [mappingDialog, setMappingDialog] = useState<"add" | "edit" | null>(null);
  const [comparisonRuleSaving, setComparisonRuleSaving] = useState(false);
  const savingComparisonRule = useRef(false);
  const [projectFolders, setProjectFolders] = useState(() => fileProject === "" ? {} : readWorkspaceFolders(fileProject));
  const [entryOnCheckoutOpen, setEntryOnCheckoutOpen] = useState<{ key: string; path: string }>();
  useEffect(() => {
    if (entryOnCheckoutOpen !== undefined && entryOnCheckoutOpen.key === repositoryKey) setEntryOnCheckoutOpen(undefined);
  }, [entryOnCheckoutOpen, repositoryKey]);
  const changeFolder = useCallback((key: string, path: string) => {
    setProjectFolders((previous) => previous[key] === path ? previous : { ...previous, [key]: path });
    rememberWorkspaceFolder(fileProject, key, path);
  }, [fileProject]);
  const [rootState, setRootState] = useState<{ key: string; folder: ProjectFolderHandle | null }>();
  const [directoryState, setDirectoryState] = useState<{ key: string; folder: LocalFolderHandle | null }>();
  const localRoot = rootState?.key === repositoryKey ? rootState?.folder ?? null : null;
  const comparisonRoot = useMemo(() => localRoot ?? (location === undefined || destination === undefined
    ? null : projectFolderHandle(sdk, location.hostId, location.rootPath,
      (path) => gitRpc.call("project_directory", { ...destination, path }))), [sdk, gitRpc, localRoot, location, destination]);
  const localDirectory = directoryState?.key === treeKey ? directoryState.folder : null;
  const setLocalRoot = useCallback((folder: ProjectFolderHandle | null) => {
    if (repositoryKey !== undefined) setRootState((previous) => folder === null && previous?.key !== repositoryKey ? previous : { key: repositoryKey, folder });
  }, [repositoryKey]);
  const setLocalDirectory = useCallback((folder: LocalFolderHandle | null) => {
    setDirectoryState((previous) => folder === null && previous?.key !== treeKey ? previous : { key: treeKey, folder });
  }, [treeKey]);
  const [localEntries, setLocalEntries] = useState<readonly VisibleComparisonEntry[]>([]);
  const [remoteEntries, setRemoteEntries] = useState<readonly VisibleComparisonEntry[]>([]);
  const [fileTabs, setFileTabs] = useState<OpenFileTab[]>([]);
  const [activeFileId, setActiveFileId] = useState<string>();
  const [discardFileId, setDiscardFileId] = useState<string>();
  const projectTabs = fileTabs.filter((tab) => tab.project === fileProject);
  const activeFile = projectTabs.find((tab) => tab.id === activeFileId) ?? projectTabs.at(-1);
  const [confirmGitUpload, setConfirmGitUpload] = useState<{ mount: string; uploads: PreparedUpload[] }>();
  const [filesRefresh, setFilesRefresh] = useState(0);
  const [hybridRefresh, setHybridRefresh] = useState(0);
  const refreshHybrid = useCallback(() => setHybridRefresh((value) => value + 1), []);
  const [remoteRefresh, setRemoteRefresh] = useState(0);
  const binding = fileProject === "" ? undefined : bindings[fileProject];
  const mapping = binding?.mappings.find((entry) => entry.id === binding.activeMapping);
  const projectCwd = projectFolders.server ?? "";
  const getProjectCwd = useCallback(() => projectCwd, [projectCwd]);
  const checkoutMappings = useMemo(() => [...binding?.mappings ?? []].sort(
    (a, b) => Number(b.id === binding?.activeMapping) - Number(a.id === binding?.activeMapping),
  ), [binding]);
  const mappings = useMemo(() => mappingsInRepository(checkoutMappings, prefix), [checkoutMappings, prefix]);
  const hybridMapping = mappings.find((entry) => entry.id === mapping?.id && entry.localRoot !== undefined)
    ?? mappings.find((entry) => entry.id === mapping?.id);
  useEffect(() => {
    if (fileSide === "hybrid" && !hybridMapping) setFileSide("local");
  }, [fileSide, hybridMapping]);
  const mappedLocalPath = mappings.find(({ id, localRoot }) => id === binding?.activeMapping && localRoot !== undefined)?.localRoot;
  const relativePath = (localFolderKey === undefined ? undefined : projectFolders[localFolderKey])
    ?? (checkout && location?.rootPath === checkout.path && checkout.key === defaultCheckout?.key ? projectFolders.local : undefined)
    ?? mappedLocalPath ?? "";
  const mount = binding?.mount;
  const [backgroundSync, setBackgroundSync] = useState(false);
  useEffect(() => {
    setBackgroundSync(false);
  }, [fileProject, mount]);
  const readRemoteFolder = useCallback((path: string) => rpc.call("fs_list", { mount: mount!, path: path || "." }), [rpc, mount]);
  const indexLocal = useCallback((mapping: FolderMapping) => gitRpc.call("project_index", { ...destination!, path: mapping.localRoot || "", excludes: mapping.comparisonExcludes, includes: mapping.comparisonIncludes }), [gitRpc, destination]);
  const indexRemote = useCallback((mapping: FolderMapping, force?: boolean) => rpc.call("fs_index", { mount: mount!, path: mapping.remoteRoot || ".", excludes: mapping.comparisonExcludes, includes: mapping.comparisonIncludes, force }), [rpc, mount]);
  const { statuses, ready: canCheck, checkingAll, indexing, checkPath, checkPaths, checkAll, refreshAll, refreshPaths } = useMappedComparison({
    mount: configs?.some((config) => config.name === mount && (config.connected || config.connectionState === "reconnecting")) ? mount : undefined,
    localRoot,
    localEntries,
    remoteEntries,
    mappings,
    remoteRead: readRemoteFolder,
    refreshVersion: 0,
    indexLocal: backgroundSync && destination && location ? indexLocal : undefined,
    indexRemote: backgroundSync && destination && location ? indexRemote : undefined,
    active: workspaceView === "files",
  });
  const comparisonActions = useRef({ refreshAll, refreshPaths });
  comparisonActions.current = { refreshAll, refreshPaths };
  useEffect(() => {
    if (!backgroundSync || workspaceView !== "files" || !canCheck || !mappings.some((entry) => entry.localRoot !== undefined)) return;
    let last = 0;
    const refresh = () => { if (Date.now() - last >= 5000) { last = Date.now(); comparisonActions.current.refreshAll(true); } };
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [backgroundSync, workspaceView, canCheck, mappings]);
  useEffect(() => {
    if (!backgroundSync || workspaceView !== "files" || !mount || !configs?.some((config) => config.name === mount && config.connected)) return;
    const timer = setInterval(() => { if (document.visibilityState === "visible") comparisonActions.current.refreshAll(true); }, 60_000);
    return () => clearInterval(timer);
  }, [backgroundSync, workspaceView, mount, configs]);
  const watchIds = useRef(new Set<string>());
  useEffect(() => {
    if (!backgroundSync || !destination || !location || !mapping || mappedLocalPath === undefined) return;
    let stopped = false;
    let id: string | undefined;
    const start = async () => {
      try {
        const result = await gitRpc.call("project_watch_start", { ...destination, path: mappedLocalPath || "", ...(id ? { watchId: id } : {}) });
        if (stopped) { void gitRpc.call("project_watch_stop", { ...destination, watchId: result.watchId }); return; }
        if (id) watchIds.current.delete(id);
        id = result.watchId; watchIds.current.add(id);
      } catch { /* Index refresh remains available without a watcher. */ }
    };
    void start();
    const timer = setInterval(() => void start(), 180_000);
    return () => { stopped = true; clearInterval(timer); if (id) { watchIds.current.delete(id); void gitRpc.call("project_watch_stop", { ...destination, watchId: id }).catch(() => {}); } };
  }, [backgroundSync, destination, location, mapping, mappedLocalPath, gitRpc]);
  useRealtime(LOCAL_FS_CHANGED, (event) => {
    if (!backgroundSync) return;
    const payload = event as LocalWatchSignal;
    if (!payload) return;
    if (!watchIds.current.has(payload.watchId) || (payload.hostId && payload.hostId !== location?.hostId)) return;
    if (payload.kind === "changed" && payload.paths?.length) {
      const paths = payload.paths.map((path) => joinRel(payload.root === "." ? "" : payload.root, path));
      comparisonActions.current.refreshPaths("local", paths);
      if (paths.some((path) => parentRel(path) === relativePath)) setLocalRefresh((value) => value + 1);
    } else comparisonActions.current.refreshAll(true);
  });
  const pendingFileCheck = useRef<{ key: string; path: string } | undefined>(undefined);
  useEffect(() => {
    const pending = pendingFileCheck.current;
    if (pending === undefined) return;
    if (pending.key !== repositoryKey) pendingFileCheck.current = undefined;
    else if (canCheck) {
      pendingFileCheck.current = undefined;
      checkPath("local", pending.path);
    }
  }, [repositoryKey, canCheck, checkPath]);
  const comparisonCounts = useMemo(() => {
    const unique = new Map<string, ReturnType<typeof statuses.local.get>>();
    for (const side of ["local", "remote"] as const) {
      for (const [path, status] of statuses[side]) {
        const match = matchMapping(mappings, side, path);
        if (match !== undefined) unique.set(JSON.stringify([match.mapping.id, match.relative]), status);
      }
    }
    return [...unique.values()];
  }, [statuses, mappings]);

  const cacheWorkspace = useCallback((id: string, workspace: ProjectFolders) => {
    setBindings((previous) => ({ ...previous, [id]: workspace }));
    try { storeProjectBindings({ ...readProjectBindings(), [id]: workspace }); } catch {}
  }, []);

  useEffect(() => {
    if (fileProject === "") return;
    const controller = new AbortController();
    const version = workspaceWrites.current.get(fileProject);
    void projectWorkspace(pluginId, fileProject, undefined, controller.signal).then((workspace) => {
      if (!controller.signal.aborted && workspace !== null && workspaceWrites.current.get(fileProject) === version) {
        cacheWorkspace(fileProject, workspace);
      }
    }).catch(() => {});
    return () => controller.abort();
  }, [pluginId, fileProject, cacheWorkspace]);

  const persistWorkspace = async (id: string, workspace: ProjectFolders) => {
    const version = (workspaceWrites.current.get(id) ?? 0) + 1;
    workspaceWrites.current.set(id, version);
    const result = await projectWorkspace(pluginId, id, workspace);
    if (result === null) throw new Error("The server did not save the workspace.");
    if (workspaceWrites.current.get(id) !== version) return;
    cacheWorkspace(id, result);
    return result;
  };

  const [selected, setSelected] = useState<string | null>(null);
  const [busyName, setBusyName] = useState<string | null>(null);
  const [testingName, setTestingName] = useState<string | null>(null);
  // Per-mount tmux session state: sessions on the host, per-mount loading
  // flag, and whether the session list is expanded.
  const [tmuxSessions, setTmuxSessions] = useState<Record<string, TmuxSession[]>>({});
  const [tmuxLoading, setTmuxLoading] = useState<Record<string, boolean>>({});
  const [tmuxExpanded, setTmuxExpanded] = useState<Record<string, boolean>>({});
  /** Per mount: `tmux_list` failed because the local tmux binary is missing. */
  const [tmuxUnavailable, setTmuxUnavailable] = useState<Record<string, boolean>>({});
  const [tmuxCreate, setTmuxCreate] = useState<{ mount: string; initial: string } | null>(null);
  const [tmuxDelete, setTmuxDelete] = useState<{ mount: string; session: string } | null>(null);
  /** Mount whose tmux section found no local tmux binary (drives the info popup + inline hint). */
  const [tmuxMissing, setTmuxMissing] = useState<{ mount: string } | null>(null);
  /** `mount:session` of the tmux row whose chat thread is being created. */
  const [chatBusy, setChatBusy] = useState<string | null>(null);
  /** `mount:session` of the tmux row whose ssh connection is being reconnected. */
  const [tmuxReconnectBusy, setTmuxReconnectBusy] = useState<string | null>(null);
  const [configDialog, setConfigDialog] = useState<{ mode: "add" } | { mode: "edit"; config: ConfigView } | null>(null);
  const [confirmDelete, setConfirmDelete] = useState<ConfigView | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  /** Sidebar groups collapsed by the user; groups default to collapsed. */
  const [collapsedGroups, setCollapsedGroups] = useState<Record<string, boolean>>(loadCollapsedGroups);
  const [panelOpen, setPanelOpen] = useState(() => loadBoolean("panelOpen", true));
  const [panelWidth, setPanelWidth] = useState(() =>
    Math.min(512, Math.max(208, loadNumber("panelWidth", 288))),
  );
  const [rememberSeconds, setRememberSeconds] = useState(600);
  const [enableTmux, setEnableTmux] = useState(false);
  const [confirmDeleteFiles, setConfirmDeleteFiles] = useState(true);
  const autoReconnectAttempts = useRef(new Set<string>());
  /** Mounts whose connection was lost and are being recovered automatically. */
  const recoveringMounts = useRef(new Set<string>());
  /** Last observed tmux pane health per `mount:session`, for drop detection. */
  const tmuxHealth = useRef(new Map<string, TmuxSession["health"]>());
  const panel = experimental_useAppPanel();
  // tmux default session name derives from the mount's host (dots -> underscores).
  const defaultTmuxName = (name: string) => {
    const config = configs?.find((candidate) => candidate.name === name);
    return config === undefined ? "" : tmuxSessionNameForHost(config.host);
  };

  const loadTmuxSessions = useCallback(
    async (name: string) => {
      setTmuxLoading((s) => ({ ...s, [name]: true }));
      try {
        const { sessions } = await rpc.call("tmux_list", { name });
        const next = sessions ?? [];
        // Detect a pane whose ssh died since the previous poll. The first
        // observation only records the baseline (no toast for pre-existing
        // drops); later connected -> disconnected transitions raise one.
        for (const session of next) {
          const key = `${name}:${session.name}`;
          if (
            tmuxHealth.current.get(key) === "connected" &&
            session.health === "disconnected"
          ) {
            toast.info(
              `SSH connection in tmux session "${session.name}" dropped — reconnect to restore it.`,
            );
          }
        }
        const prefix = `${name}:`;
        for (const key of [...tmuxHealth.current.keys()]) {
          if (key.startsWith(prefix)) tmuxHealth.current.delete(key);
        }
        for (const session of next) {
          tmuxHealth.current.set(`${name}:${session.name}`, session.health);
        }
        setTmuxSessions((s) => ({ ...s, [name]: next }));
        setTmuxUnavailable((s) => (s[name] === true ? { ...s, [name]: false } : s));
      } catch (cause) {
        setTmuxSessions((s) => ({ ...s, [name]: [] }));
        // Keep the info popup / inline hint honest when the local tmux binary
        // is missing; any other list error stays silent as before.
        if (errorMessage(cause).includes(TMUX_MISSING_MESSAGE)) {
          setTmuxUnavailable((s) => ({ ...s, [name]: true }));
        }
      } finally {
        setTmuxLoading((s) => ({ ...s, [name]: false }));
      }
    },
    [rpc],
  );

  const openTmuxPanel = useCallback(
    (mount: string, sessionName: string) => {
      panel.openTab({
        tab: {
          id: "terminal",
          context: { kind: "nav-panel", panelId: "project-workspace-ssh" },
          availability: "action",
        },
        params: { mount, path: ".", tmuxSession: sessionName },
        title: `tmux: ${sessionName}`,
      });
    },
    [panel],
  );

  const createTmuxSession = useCallback(
    async (name: string, sessionName: string) => {
      try {
        await rpc.call("tmux_create", { name, session: sessionName });
        await loadTmuxSessions(name);
        toast.success(`tmux session "${sessionName}" created`);
      } catch (cause) {
        const message = errorMessage(cause);
        if (message.includes(TMUX_MISSING_MESSAGE)) {
          setTmuxUnavailable((s) => ({ ...s, [name]: true }));
          setTmuxMissing({ mount: name });
        } else {
          toast.error(`Failed to create tmux session: ${message}`);
        }
      }
    },
    [rpc, loadTmuxSessions, toast],
  );

  const deleteTmuxSession = useCallback(
    async (name: string, sessionName: string) => {
      try {
        await rpc.call("tmux_delete", { name, session: sessionName });
        toast.success(`tmux session "${sessionName}" deleted`);
      } catch (cause) {
        toast.error(`Failed to delete tmux session: ${errorMessage(cause)}`);
      } finally {
        await loadTmuxSessions(name);
      }
    },
    [rpc, loadTmuxSessions, toast],
  );

  /**
   * Reconnect a tmux session whose ssh connection dropped (network glitch):
   * respawns the pane's ssh in place, keeping the session and its layout.
   */
  const reconnectTmuxSession = useCallback(
    async (name: string, sessionName: string) => {
      const key = `${name}:${sessionName}`;
      setTmuxReconnectBusy(key);
      try {
        await rpc.call("tmux_reconnect", { name, session: sessionName });
        toast.success(`Reconnected tmux session "${sessionName}"`);
      } catch (cause) {
        toast.error(`Failed to reconnect tmux session: ${errorMessage(cause)}`);
      } finally {
        setTmuxReconnectBusy(null);
        await loadTmuxSessions(name);
      }
    },
    [rpc, loadTmuxSessions, toast],
  );

  const startTmuxChat = useCallback(
    async (config: ConfigView, session: TmuxSession) => {
      const key = `${config.name}:${session.name}`;
      const prompt = buildTmuxChatPrompt({ session: session.name });
      if (projectId === null) {
        // No project selected for this surface: fall back to the New thread
        // screen with the chat prompt prefilled; the user sends it.
        navigate.toCompose({ initialPrompt: prompt, focusPrompt: true });
        return;
      }
      setChatBusy(key);
      try {
        const thread = await sdk.threads.spawn({
          projectId,
          prompt,
          title: `SSH: ${config.name} (${session.name})`,
          environment: { type: "project-default" },
        });
        navigate.toThread(thread.id);
      } catch (cause) {
        toast.error(`Failed to start SSH chat: ${errorMessage(cause)}`);
      } finally {
        setChatBusy(null);
      }
    },
    [navigate, projectId, sdk, toast],
  );

  const sessionTitle = (session: TmuxSession) =>
    `${session.name}${session.attached ? " (attached)" : ""}`;

  // Session policy & settings: how long a mount's connection is remembered and whether tmux is enabled.
  const loadSettings = useCallback(async () => {
    try {
      const result = await rpc.call("settings_get", null);
      setRememberSeconds(result.sessionRememberSeconds);
      setEnableTmux(result.enableTmux);
      setConfirmDeleteFiles(result.confirmDelete);
    } catch {
      // ignore
    }
  }, [rpc]);

  useEffect(() => {
    void loadSettings();
  }, [loadSettings]);

  // Remember panel size/visibility across reloads (best-effort).
  useEffect(() => {
    try {
      window.localStorage.setItem("project-workspace:panelWidth", String(panelWidth));
      window.localStorage.setItem("project-workspace:panelOpen", panelOpen ? "1" : "0");
    } catch {
      // storage unavailable: panel state is session-only
    }
  }, [panelWidth, panelOpen]);

  // Remember each group's collapsed/expanded state across navigation and reloads.
  useEffect(() => {
    try {
      window.localStorage.setItem("project-workspace:collapsedGroups", JSON.stringify(collapsedGroups));
    } catch {
      // storage unavailable: group state is session-only
    }
  }, [collapsedGroups]);

  // Any change (this page, the CLI, another window) refreshes the list and settings.
  const reconnecting = useRef(new Set<string>());
  useRealtime(SSHF_CHANGED, (payload) => {
    const change = payload as
      | { kind?: unknown; name?: unknown; connected?: unknown; connectionState?: unknown; reason?: unknown; paths?: string[] }
      | null;
    if (change?.kind === "file") {
      if (change.name === mount && typeof change.name === "string") {
        if (backgroundSync) {
          if (change.paths?.length) comparisonActions.current.refreshPaths("remote", change.paths);
          else comparisonActions.current.refreshAll(true);
        }
        setRemoteRefresh((value) => value + 1);
      }
      return;
    }
    if (change?.kind === "state" && typeof change.name === "string") {
      if (change.connectionState === "reconnecting") reconnecting.current.add(change.name);
      if (change.connectionState === "connected" && reconnecting.current.delete(change.name) && change.name === mount && backgroundSync) comparisonActions.current.refreshAll(true);
    }
    // An unexpected transport loss (Wi-Fi drop, keepalive timeout) arrives
    // with reason "lost"; manual disconnects publish connected:false without
    // it. Only the former means "reconnecting in the background".
    if (
      change?.kind === "state" &&
      change.connected === false &&
      change.reason === "lost" &&
      (fileProject === "" || change.name === binding?.mount) &&
      typeof change.name === "string"
    ) {
      const willRecover = change.connectionState === "reconnecting" || rememberSeconds > 0;
      if (willRecover) recoveringMounts.current.add(change.name);
      toast.info(
        willRecover
          ? `Connection to ${change.name} lost — reconnecting…`
          : `Connection to ${change.name} lost`,
      );
    }
    void reload();
    void loadSettings();
  });

  // Drop a stale selection (config removed/renamed).
  useEffect(() => {
    if (configs === null) return;
    if (selected !== null && !configs.some((config) => config.name === selected)) {
      setSelected(null);
    }
  }, [configs, selected]);

  // Restore the last-visited mount when it is still connected (or fall back
  // to the first connected one). Never park on a disconnected mount: after
  // disconnecting everything, returning shows the neutral hint, not a
  // connection prompt.
  useEffect(() => {
    if (fileProject !== "" || selected !== null || configs === null) return;
    const remembered = getLastSelectedMount();
    const connected = configs.filter((config) => config.connected);
    const target =
      remembered !== null && connected.some((config) => config.name === remembered)
        ? remembered
        : connected[0]?.name ?? null;
    if (target !== null) {
      setSelected(target);
      setLastSelectedMount(target);
    }
  }, [fileProject, selected, configs]);

  // Session memory expires: once a disconnected mount's window has elapsed,
  // forget its directory so reconnecting lands on the mount root again
  // instead of a stale directory. Runs before the reconnect effect so a
  // mount pruned here is never silently reconnected.
  useEffect(() => {
    if (configs === null) return;
    expireStaleSessions(configs.map((config) => ({ ...config, connected: config.connected || config.connectionState === "reconnecting" })), rememberSeconds);
  }, [configs, rememberSeconds]);

  // Auto-reconnect mounts that were connected recently (session not ended)
  // but idle-closed while the page was away: restore the session silently.
  useEffect(() => {
    if (configs === null || rememberSeconds <= 0) return;
    const cutoff = Date.now() - rememberSeconds * 1000;
    for (const config of configs) {
      if (fileProject !== "" && config.name !== binding?.mount) continue;
      if (config.connected || (config.connectionState !== undefined && config.connectionState !== "disconnected") || autoReconnectAttempts.current.has(config.name)) continue;
      const session = getMountSession(config.name);
      if (session === undefined || session.lastConnectedAt === null) continue;
      if (session.lastConnectedAt < cutoff) continue;
      autoReconnectAttempts.current.add(config.name);
      void rpc
        .call("mounts_connect", { name: config.name })
        .then(() => {
          markMountConnected(config.name);
          // A successful recovery frees the mount for a future drop to be
          // recovered again; only report when this was a loss, not a silent
          // page-load restore of an idle-closed connection.
          autoReconnectAttempts.current.delete(config.name);
          if (recoveringMounts.current.delete(config.name)) {
            toast.success(`Reconnected ${config.name}`);
          }
          void reload();
        })
        .catch(() => {
          // Keep the `recovering` marker: a later `online` event retries and
          // reports the eventual recovery. The failed attempt itself stays
          // quiet so an offline page does not spam errors.
        });
    }
  }, [configs, rememberSeconds, rpc, reload, fileProject, binding?.mount, toast]);

  // When the browser comes back online, retry mounts that dropped during the
  // outage: their one auto-reconnect attempt may have fired while the network
  // was still down. Clearing the guard and reloading reruns the effect above.
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onOnline = () => {
      autoReconnectAttempts.current.clear();
      void reload();
    };
    window.addEventListener("online", onOnline);
    return () => window.removeEventListener("online", onOnline);
  }, [reload]);

  const activeMount = fileProject === "" ? selected : binding?.mount;
  const selectedConfig = configs?.find((config) => config.name === activeMount) ?? null;
  // A disconnected mount whose session is still remembered will be retried by
  // the auto-reconnect effect above; say so instead of asking for a manual
  // connect that the page is about to do anyway.
  const selectedSession = selectedConfig === null ? undefined : getMountSession(selectedConfig.name);
  const selectedWillReconnect =
    selectedConfig !== null &&
    !selectedConfig.connected &&
    rememberSeconds > 0 &&
    selectedSession?.lastConnectedAt != null &&
    selectedSession.lastConnectedAt >= Date.now() - rememberSeconds * 1000;
  const workspaceConfigs = fileProject === "" ? configs : configs?.filter((config) => config.name === binding?.mount) ?? null;
  const connectedTabs = configs === null ? [] : configs.filter((config) => config.connected || config.connectionState === "reconnecting");

  // Load tmux sessions for the selected connected mount.
  useEffect(() => {
    if (!enableTmux || fileProject !== "") return;
    if (selectedConfig === null || !selectedConfig.connected) return;
    void loadTmuxSessions(selectedConfig.name);
  }, [enableTmux, fileProject, selectedConfig, loadTmuxSessions]);

  // Keep the expanded tmux session list honest: sessions can die outside
  // bb (manual kill, ssh exit) and nothing publishes an event for that, so
  // poll the local tmux server while a mount's session list is visible.
  useEffect(() => {
    if (!enableTmux || configs === null || fileProject !== "") return;
    // Poll the selected mount even when its list is collapsed so a dropped
    // tmux ssh still raises an informational toast; other mounts only poll
    // while their list is visible.
    const open = configs.filter(
      (c) => c.connected && (c.name === selected || tmuxExpanded[c.name]),
    );
    if (open.length === 0) return;
    for (const c of open) void loadTmuxSessions(c.name);
    const timer = window.setInterval(() => {
      for (const c of open) void loadTmuxSessions(c.name);
    }, 5000);
    return () => window.clearInterval(timer);
  }, [enableTmux, configs, selected, tmuxExpanded, loadTmuxSessions, fileProject]);

  // Pointer-driven resize of the mounts panel (clamped, no layout thrash).
  const onResizeStart = (event: ReactPointerEvent<HTMLDivElement>) => {
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = panelWidth;
    const onMove = (move: PointerEvent) => {
      setPanelWidth(Math.min(512, Math.max(208, startWidth + move.clientX - startX)));
    };
    const onUp = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };

  const testConnection = async (name: string) => {
    setTestingName(name);
    try {
      const result = await rpc.call("mounts_test", { name });
      toast.success(`Connection OK (${result.latencyMs} ms)`);
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setTestingName(null);
    }
  };

  const select = (name: string) => {
    if (fileProject === "") {
      setSelected(name);
      setLastSelectedMount(name);
    }
  };

  const connect = async (name: string) => {
    setBusyName(name);
    try {
      await rpc.call("mounts_connect", { name });
      markMountConnected(name);
      // A manual connect ends any automatic recovery; its own toast is enough.
      autoReconnectAttempts.current.delete(name);
      recoveringMounts.current.delete(name);
      select(name);
      if (fileProject === "") {
        setFileSide("server");
        setShowMountsOnNarrowLayout(false);
      }
      toast.success(`Connected ${name}`);
      await reload();
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setBusyName(null);
    }
  };

  const disconnect = async (name: string) => {
    setBusyName(name);
    try {
      await rpc.call("mounts_disconnect", { name });
      markMountDisconnected(name);
      autoReconnectAttempts.current.delete(name);
      recoveringMounts.current.delete(name);
      // Forget tmux health for this mount so a later session list starts from
      // a fresh baseline instead of comparing against pre-disconnect panes.
      const prefix = `${name}:`;
      for (const key of [...tmuxHealth.current.keys()]) {
        if (key.startsWith(prefix)) tmuxHealth.current.delete(key);
      }
      toast.success(`Disconnected ${name}`);
      await reload();
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setBusyName(null);
    }
  };

  const saveConfig = async (config: SshFsConfig, passwordAction?: PasswordAction) => {
    if (configs === null) throw new Error("Configs not loaded yet");
    const exists = configs.some((candidate) => candidate.name === config.name);
    if (configDialog?.mode === "add" && exists) throw new Error("A connection with this name already exists.");
    const next: ConfigView[] = configs.map((candidate) =>
      candidate.name === config.name
        ? { ...config, connected: candidate.connected, hasPassword: candidate.hasPassword }
        : candidate,
    );
    if (!exists) next.push({ ...config, connected: false, hasPassword: false });
    await rpc.call("configs_save", { configs: next.map(stripConnected) });
    if (passwordAction !== undefined) {
      await rpc.call("secrets_set", {
        name: config.name,
        password: passwordAction.kind === "set" ? passwordAction.value : null,
      });
    }
    if (fileProject !== "") {
      await persistWorkspace(fileProject, {
        mappings: binding?.mappings ?? [],
        activeMapping: binding?.activeMapping ?? "",
        mount: config.name,
      });
    }
    toast.success(exists ? `Saved ${config.name}` : `Added ${config.name}`);
    setConfigDialog(null);
    select(config.name);
    // Saving a connection only persists it; connecting stays an explicit
    // action so editing a config (or adding one) never opens an SSH session
    // behind the user's back.
    await reload();
  };

  const deleteConfig = async () => {
    if (confirmDelete === null || configs === null) return;
    const target = confirmDelete;
    try {
      await rpc.call("configs_save", {
        configs: configs.filter((config) => config.name !== target.name).map(stripConnected),
      });
      toast.success(`Removed ${target.name}`);
      if (selected === target.name) setSelected(null);
      await reload();
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      setConfirmDelete(null);
    }
  };

  // Download every config plus its saved password/passphrase as a JSON file.
  // The export is server-side because only the server holds secrets; the file
  // contains plaintext credentials, so it is a credentials file.
  const exportConfigs = async () => {
    if (configs === null) return;
    try {
      const json = await rpc.call("configs_export", null);
      const outcome = await experimental_saveFile({
        fileName: "project-workspace-connections.json",
        blob: new Blob([json], { type: "application/json" }),
      });
      if (outcome === "failed") toast.error("Export failed");
      else toast.success(`Exported ${configs.length} config${configs.length === 1 ? "" : "s"}`);
    } catch (cause) {
      toast.error(`Export failed: ${errorMessage(cause)}`);
    }
  };

  const handleImport = async (incoming: ConnectionEntry[]) => {
    const result = await rpc.call("configs_import", { configs: incoming });
    setImportOpen(false);
    const total = result.added + result.updated;
    toast.success(`Imported ${total} config${total === 1 ? "" : "s"} (${result.added} added, ${result.updated} updated)`);
    await reload();
  };

  useEffect(() => {
    setWorkspaceView(project?.view ?? "files");
  }, [project?.view, routeThread]);

  const showWorkspaceView = (view: WorkspaceView) => {
    if (view === "files" && workspaceView === "files") focusActiveFileTree();
    setWorkspaceView(view);
    const path = projectViewPath(fileProject, view);
    rememberWorkspaceSubPath(path);
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: path });
  };

  const openMappedLocalFolder = (workspace: ProjectFolders) => {
    if (localFolderKey === undefined) return;
    const path = mappingsInRepository(workspace.mappings, prefix)
      .find(({ id, localRoot }) => id === workspace.activeMapping && localRoot !== undefined)?.localRoot;
    if (path !== undefined) changeFolder(localFolderKey, path);
  };

  const saveMapping = async (mount: string, next: FolderMapping) => {
    const mappings = binding?.mappings ?? [];
    const saved = await persistWorkspace(fileProject, {
      mount,
      activeMapping: next.id,
      mappings: mappings.some((entry) => entry.id === next.id)
        ? mappings.map((entry) => entry.id === next.id ? next : entry)
        : [...mappings, next],
    });
    if (saved !== undefined) openMappedLocalFolder(saved);
    setFilesRefresh((value) => value + 1);
  };

  const chooseMapping = async (id: string) => {
    if (binding === undefined || id === binding.activeMapping) return;
    try {
      const saved = await persistWorkspace(fileProject, { ...binding, activeMapping: id });
      if (saved !== undefined) openMappedLocalFolder(saved);
    } catch (cause) {
      toast.error(errorMessage(cause));
    }
  };

  const deleteMapping = async () => {
    if (mappingToDelete?.projectId !== fileProject || binding === undefined || savingComparisonRule.current) return;
    const remaining = binding.mappings.filter(({ id }) => id !== mappingToDelete.id);
    if (remaining.length === binding.mappings.length) return;
    savingComparisonRule.current = true;
    setComparisonRuleSaving(true);
    try {
      const activeMapping = binding.activeMapping === mappingToDelete.id ? remaining[0]?.id ?? "" : binding.activeMapping;
      await persistWorkspace(fileProject, { ...binding, mappings: remaining, activeMapping });
      toast.success(`Removed mapping ${mappingToDelete.name}`);
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      savingComparisonRule.current = false;
      setComparisonRuleSaving(false);
    }
  };

  const updateComparisonRule = async (side: "local" | "remote", paths: string[], excluded: boolean) => {
    if (binding === undefined || savingComparisonRule.current) return;
    const changes = paths.map((path) => matchMapping(checkoutMappings, side, side === "local" ? joinRel(prefix, path) : path));
    if (!changes.some((change) => change !== undefined)) return;
    savingComparisonRule.current = true;
    setComparisonRuleSaving(true);
    try {
      await persistWorkspace(fileProject, {
        ...binding,
        mappings: binding.mappings.map((entry) => changes.reduce((mapping, change) =>
          change?.mapping.id === mapping.id ? setComparisonExcluded(mapping, change.relative, excluded) : mapping, entry)),
      });
    } catch (cause) {
      toast.error(errorMessage(cause));
    } finally {
      savingComparisonRule.current = false;
      setComparisonRuleSaving(false);
    }
  };

  const navigateLocal = useCallback((next: string) => {
    if (localFolderKey !== undefined) changeFolder(localFolderKey, next);
  }, [localFolderKey, changeFolder]);

  const navigateCheckout = (path: string, selectPath?: string) => {
    if (checkoutBrowser === undefined || location === undefined) return;
    const checkoutKey = JSON.stringify([location.hostId, location.checkoutPath, location.checkoutPath]);
    setEntryOnCheckoutOpen(selectPath === undefined ? undefined : { key: checkoutKey, path: selectPath });
    changeFolder("local:" + checkoutKey, path);
    repositories.selectRepository("");
  };

  const mappedServerPath = (path: string, available: readonly FolderMapping[] = mappings) => {
    const match = matchMapping(available.filter(({ localRoot }) => localRoot !== path), "local", path);
    return match === undefined ? undefined : mappingPath(match.mapping.remoteRoot, match.relative);
  };

  const openFileTab = (target: OpenFileTarget, path: string, preview = false) => {
    const id = JSON.stringify([fileProject, target.repositoryKey, target.server ?? path]);
    const hasDraft = target.server !== undefined && getDirtyDraft(target.server.mount, target.server.path) !== undefined;
    setFileTabs((tabs) => {
      const retained = tabs.filter((tab) => tab.project !== fileProject || tab.id === id || !tab.preview || tab.dirty);
      const existing = retained.find((tab) => tab.id === id);
      if (existing) {
        return retained.map((tab) => tab.id === id
          ? { ...tab, view: target.initialView, preview: tab.preview && preview && !hasDraft }
          : tab);
      }
      return [...retained, { id, project: fileProject, target, view: target.initialView, preview: preview && !hasDraft, dirty: false }];
    });
    setActiveFileId(id);
    if (workspaceView !== "files") showWorkspaceView("files");
  };

  const pinFileTab = (id: string) => {
    setFileTabs((tabs) => tabs.map((tab) => tab.id === id && tab.preview ? { ...tab, preview: false } : tab));
  };

  const updateFileDirty = (id: string, dirty: boolean) => {
    setFileTabs((tabs) => {
      const tab = tabs.find((entry) => entry.id === id);
      if (!tab || (tab.dirty === dirty && (!dirty || !tab.preview))) return tabs;
      return tabs.map((entry) => entry.id === id ? { ...entry, dirty, preview: entry.preview && !dirty } : entry);
    });
  };

  const selectFileTab = (tab: OpenFileTab, view = tab.view) => {
    setActiveFileId(tab.id);
    if (view !== tab.view) {
      setFileTabs((tabs) => tabs.map((entry) => entry.id === tab.id ? { ...entry, view } : entry));
    }
  };

  const closeFileTab = (id: string) => {
    const server = projectTabs.find((tab) => tab.id === id)?.target.server;
    if (server !== undefined) clearDirtyDraft(server.mount, server.path);
    if (activeFile?.id === id) {
      const index = projectTabs.findIndex((tab) => tab.id === id);
      const next = projectTabs[index + 1] ?? projectTabs[index - 1];
      if (next === undefined) setActiveFileId(undefined);
      else selectFileTab(next);
    }
    setFileTabs((tabs) => tabs.filter((tab) => tab.id !== id));
  };

  const openLocalFile = (path: string, browserFile?: LocalFileHandle, view?: "local", available?: readonly FolderMapping[], preview = false) => {
    const file = comparisonRoot?.fileAt(path) ?? browserFile;
    if (file === undefined) return;
    const serverPath = mappedServerPath(path, available);
    const server = serverPath !== undefined && selectedConfig?.connected
      ? { mount: selectedConfig.name, path: serverPath }
      : undefined;
    if (!preview) {
      if (server !== undefined && !canCheck && repositoryKey !== undefined) {
        pendingFileCheck.current = { key: repositoryKey, path };
      } else checkPath("local", path);
    }
    openFileTab({
      name: file.name,
      localFile: file,
      repositoryKey,
      git: destination === undefined ? undefined : { ...destination, path },
      localRoot: comparisonRoot,
      relative: serverPath === undefined ? undefined : path,
      server,
      initialView: view ?? (server === undefined ? "local" : "diff"),
    }, path, preview);
  };

  const openServerComparison = (path: string, entry: Pick<FsEntry, "name" | "kind">, view?: "server", available = mappings, preview = false): boolean => {
    if (selectedConfig === null) return false;
    const match = matchMapping(available, "remote", path);
    if (match === undefined) return false;
    if (!preview && entry.kind === "file") checkPath("remote", path);
    const localPath = match.mapping.localRoot === undefined ? undefined : mappingPath(match.mapping.localRoot, match.relative);
    openFileTab({
      name: entry.name,
      repositoryKey,
      git: destination === undefined || localPath === undefined ? undefined : { ...destination, path: localPath },
      localRoot: localPath === undefined ? null : comparisonRoot,
      relative: localPath,
      server: { mount: selectedConfig.name, path },
      initialView: view ?? (comparisonRoot === null || localPath === undefined ? "server" : "diff"),
    }, path, preview);
    return true;
  };

  const queueLocalUploads = (mountName: string, uploads: PreparedUpload[]) => {
    const groups = new Map<string, { target: string; createOnly: boolean; files: File[] }>();
    for (const { path, file, replace } of uploads) {
      const target = parentRel(path);
      const createOnly = !replace;
      const key = JSON.stringify([target, createOnly]);
      const group = groups.get(key) ?? { target, createOnly, files: [] };
      group.files.push(file);
      groups.set(key, group);
    }
    for (const group of groups.values()) {
      enqueueUploads({ pluginId, mount: mountName, ...group, projectId: fileProject || undefined });
    }
    toast.success(`Queued ${uploads.length} ${uploads.length === 1 ? "file" : "files"} for the server`);
  };

  type MappedDownloadTarget = {
    label: string;
    path: string;
    kind: "file" | "directory";
    side: "local" | "remote";
  };

  const downloadMappedSelection = async (targets: MappedDownloadTarget[]) => {
    if (!selectedConfig?.connected || comparisonRoot === null || location === undefined) throw new Error("The project or its SSH connection is unavailable.");
    const root = comparisonRoot;
    const windows = isWindowsProjectPath(location.rootPath);
    const mountName = selectedConfig.name;

    const first = targets[0];
    if (!first) return;
    const aggregate = targets.length > 1 || first.kind === "directory";
    const name = targets.length === 1 ? first.label : `${targets.length} selected items`;
    await runDownload({ mount: mountName, projectId: fileProject || undefined, path: first.path, name, target: parentRel(first.path) }, async (progress) => {
      const downloadFile = async (local: string, remote: string) => {
        await progress.control.checkpoint();
        progress.current(local);
        const directory = await lookupLocalDirectory(root, parentRel(local), true);
        if (directory === null) throw new Error(`The local folder for ${local} is unavailable.`);
        const name = baseName(local);
        let mode: "replace" | "create" = "replace";
        try {
          await directory.getFileHandle(name);
        } catch (cause) {
          if (!(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause;
          mode = "create";
        }
        await copyRemoteToLocal(directory, name, downloadUrl(pluginId, mountName, remote), mode, progress, aggregate);
      };

      const downloadFolder = async (local: string, remote: string, mappingId: string): Promise<void> => {
        await progress.control.checkpoint();
        const listing = await rpc.call("fs_list", { mount: mountName, path: remote || "." });
        if (listing.truncated) throw new Error(`Server listing is incomplete for ${remote || "/"}.`);
        if (await lookupLocalDirectory(root, local, true) === null) throw new Error(`Folder unavailable: ${local}`);
        const entries = listing.entries.filter(({ kind }) => kind === "file" || kind === "dir");
        const names = new Set(entries.map(({ name }) => windows ? name.toLowerCase() : name));
        if (names.size !== entries.length || entries.some(({ name }) => !validProjectEntryName(name, windows))) {
          throw new Error("The server folder contains names that conflict or are invalid on this machine.");
        }
        for (const entry of entries) {
          const localChild = joinRel(local, entry.name);
          const childMatch = matchMapping(mappings, "local", localChild);
          if (childMatch?.mapping.id !== mappingId || isExcluded(childMatch)) continue;
          const remoteChild = joinRel(remote, entry.name);
          if (entry.kind === "dir") await downloadFolder(localChild, remoteChild, mappingId);
          else if (entry.kind === "file") await downloadFile(localChild, remoteChild);
        }
      };

      const failures: string[] = [];
      for (const { path, kind, side } of targets) {
        try {
          const match = matchMapping(mappings, side, path);
          if (match === undefined || match.mapping.localRoot === undefined) {
            throw new Error(side === "local" ? "Map this item to a server folder first." : "Map this item to a local folder first.");
          }
          if (isExcluded(match)) throw new Error("Excluded from mapping.");
          const local = side === "local" ? path : mappingPath(match.mapping.localRoot, match.relative);
          const remote = side === "remote" ? path : mappingPath(match.mapping.remoteRoot, match.relative);
          if (kind === "directory") await downloadFolder(local, remote, match.mapping.id);
          else await downloadFile(local, remote);
          checkPath(side, path);
        } catch (cause) {
          progress.control.signal.throwIfAborted();
          failures.push(path + ": " + errorMessage(cause));
        }
      }
      if (failures.length > 0) throw new Error(failures.join(" • "));
    }).catch((cause) => {
      if (!(cause instanceof DOMException && cause.name === "AbortError")) throw cause;
    });
  };

  const downloadLocalSelection = async (selection: SelectedProjectEntry[]) => {
    await downloadMappedSelection(selection.map(({ path, entry }) => ({
      label: baseName(path),
      path,
      kind: entry.kind === "directory" ? "directory" : "file",
      side: "local",
    })));
  };

  const downloadRemoteSelection = async (selection: RemoteSelection[]) => {
    try {
      await downloadMappedSelection(selection.map(({ path, entry }) => ({
        label: entry.name || baseName(path) || selectedConfig?.name || "folder",
        path,
        kind: entry.kind === "dir" ? "directory" : "file",
        side: "remote",
      })));
    } finally {
      setLocalRefresh((value) => value + 1);
      refreshHybrid();
    }
  };

  const uploadRemoteSelection = async (selection: RemoteSelection[]) => {
    if (!selectedConfig?.connected || comparisonRoot === null || location === undefined) {
      throw new Error("The project or its SSH connection is unavailable.");
    }
    const root = comparisonRoot;
    const files: SelectedLocalFile[] = [];
    const emptyFolders: string[] = [];
    const visitLocalFolder = async (localPath: string) => {
      const directory = await lookupLocalDirectory(root, localPath);
      if (directory === null) throw new Error(`Local folder not found: ${localPath || "/"}`);
      const children = await listLocalDirectory(directory);
      if (children.length === 0) {
        emptyFolders.push(localPath);
        return;
      }
      for (const child of children) {
        const childPath = joinRel(localPath, child.handle.name);
        const childMatch = matchMapping(mappings, "local", childPath);
        if (childMatch !== undefined && isExcluded(childMatch)) continue;
        if (child.kind === "file") files.push({ handle: child.handle, path: childPath });
        else await visitLocalFolder(childPath);
      }
    };
    for (const { path, entry } of selection) {
      const match = matchMapping(mappings, "remote", path);
      if (match === undefined || match.mapping.localRoot === undefined) throw new Error("Map this item to a local folder first.");
      if (isExcluded(match)) throw new Error("Excluded from mapping.");
      const localPath = mappingPath(match.mapping.localRoot, match.relative);
      if (entry.kind === "dir") {
        await visitLocalFolder(localPath);
      } else {
        const directory = await lookupLocalDirectory(root, parentRel(localPath));
        if (directory === null) throw new Error(`Local file not found: ${localPath}`);
        let handle: LocalFileHandle;
        try {
          handle = await directory.getFileHandle(baseName(localPath));
        } catch (cause) {
          if (cause instanceof DOMException && cause.name === "NotFoundError") {
            throw new Error(`Local file not found: ${localPath}`);
          }
          throw cause;
        }
        files.push({ handle, path: localPath });
      }
    }
    await uploadLocalFiles(files, emptyFolders);
  };

  const uploadLocalFiles = async (selection: SelectedLocalFile[], emptyFolders: string[] = []) => {
    if (!selectedConfig?.connected) throw new Error("Connect the SSH connection before uploading.");
    const mountName = selectedConfig.name;
    const fallback = fileProject === "" ? getMountCwd(mountName) : getProjectCwd();
    for (const path of emptyFolders) {
      const match = matchMapping(mappings, "local", path);
      if (match !== undefined && isExcluded(match)) throw new Error(`Excluded from mapping: ${path}`);
      const target = match === undefined ? joinRel(fallback, path) : mappingPath(match.mapping.remoteRoot, match.relative);
      if (target !== "") await rpc.call("fs_mkdir", { mount: mountName, path: target, recursive: true });
    }
    if (selection.length === 0) {
      if (emptyFolders.length > 0) toast.success("Created the selected folders on the server");
      return;
    }
    if (fileProject !== "" && location !== undefined) {
      await uploadProjectFiles(location, selection.map(({ path }) => path));
      return;
    }
    const uploads = await Promise.all(selection.map(async ({ handle }) => {
      const file = await handle.getFile();
      return { path: joinRel(fallback, file.name), file };
    }));
    queueLocalUploads(mountName, uploads);
  };

  const uploadProjectFiles = async (location: GitFileLocation, paths: string[]) => {
    if (!selectedConfig?.connected) throw new Error("Connect the project's SSH connection before uploading.");
    const mountName = selectedConfig.name;
    const prefix = repositoryPrefix(location);
    const targets = paths.map((path) => {
      const relativePath = joinRel(prefix, path);
      const match = matchMapping(checkoutMappings, "local", relativePath);
      if (match !== undefined && isExcluded(match)) throw new Error(`Excluded from mapping: ${relativePath}`);
      return mappedServerPath(relativePath, checkoutMappings) ?? joinRel(getProjectCwd(), relativePath);
    });
    const duplicate = targets.find((target, index) => targets.indexOf(target) !== index);
    if (duplicate !== undefined) throw new Error(`Multiple selected files map to the same server path: ${duplicate}`);

    const directories = new Map<string, Promise<RemoteListing>>();
    const listingAt = (directory: string) => {
      let listing = directories.get(directory);
      if (listing === undefined) {
        listing = rpc.call("fs_list", { mount: mountName, path: directory || "." }).catch((cause) => {
          if (errorMessage(cause).endsWith(": not found")) return { entries: [], truncated: false };
          throw new Error(`Could not check server folder ${directory || "."}: ${errorMessage(cause)}`);
        });
        directories.set(directory, listing);
      }
      return listing;
    };
    const replaceAt = async (target: string) => {
      const listing = await listingAt(parentRel(target));
      const entry = listing.entries.find(({ name }) => name === baseName(target));
      if (entry !== undefined) {
        if (entry.kind !== "file") throw new Error(`The server destination is not a regular file: ${target}`);
        return true;
      }
      if (!listing.truncated) return false;
      try {
        await rpc.call("fs_read", { mount: mountName, path: target, maxBytes: 1 });
        return true;
      } catch (cause) {
        const message = errorMessage(cause);
        if (/file is \d+ bytes \(max 1\)$/.test(message)) return true;
        if (message.endsWith(": not found")) return false;
        throw new Error(`Could not check server file ${target}: ${message}`);
      }
    };
    const uploads = await Promise.all(paths.map(async (path, index): Promise<PreparedUpload> => {
      const target = targets[index];
      const localFile = openProjectFile(sdk, location.hostId, location.rootPath, path);
      const file = await localFile.getFile().catch((cause) => {
        throw new Error(`Could not read ${path} for upload: ${errorMessage(cause)}`);
      });
      return { path: target, file, replace: await replaceAt(target) };
    }));
    if (uploads.some(({ replace }) => replace)) setConfirmGitUpload({ mount: mountName, uploads });
    else queueLocalUploads(mountName, uploads);
  };
  const replacedPaths = confirmGitUpload?.uploads.filter(({ replace }) => replace).map(({ path }) => path) ?? [];

  return (
    <div className="@container/ssh-layout flex h-full min-h-0 min-w-0">
      {/* Mount list (collapsible + resizable) */}
      {fileProject === "" ? (
        <>
          <aside
            style={{ "--mount-panel-width": `${panelWidth}px` } as CSSProperties}
            aria-label="Mounts"
            className={cn(
              "min-h-0 w-full shrink-0 flex-col bg-card @3xl/ssh-layout:w-[var(--mount-panel-width)] @3xl/ssh-layout:max-w-[55%] @3xl/ssh-layout:border-r @3xl/ssh-layout:border-border/70",
              showMountsOnNarrowLayout ? "flex" : "hidden",
              panelOpen ? "@3xl/ssh-layout:flex" : "@3xl/ssh-layout:hidden",
            )}
          >
        <div className="flex flex-wrap items-center gap-1 border-b border-border/70 px-2.5 py-2">
          <h2 className="mr-auto flex items-center gap-1.5 text-sm font-medium">
            Mounts
            <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
              {configs?.length ?? 0}
            </span>
          </h2>
          <div className="flex items-center gap-0.5">
            <Button
              variant="ghost"
              size="icon"
              className="size-6 text-muted-foreground hover:text-foreground max-md:size-9"
              aria-label="Add config"
              title="Add config"
              onClick={() => setConfigDialog({ mode: "add" })}
            >
              <Icon name="Plus" className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 text-muted-foreground hover:text-foreground max-md:size-9"
              aria-label="Export configs"
              title="Export configs as JSON"
              onClick={() => void exportConfigs()}
            >
              <Icon name="Download" className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-6 text-muted-foreground hover:text-foreground max-md:size-9"
              aria-label="Import configs"
              title="Import configs from JSON"
              onClick={() => setImportOpen(true)}
            >
              <Icon name="Upload" className="size-3.5" />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="hidden size-6 text-muted-foreground hover:text-foreground @3xl/ssh-layout:inline-flex"
              aria-label="Hide mounts panel"
              title="Hide mounts panel"
              onClick={() => setPanelOpen(false)}
            >
              <Icon name="PanelLeft" className="size-3.5" />
            </Button>
          </div>
        </div>
        <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border px-2 @3xl/ssh-layout:hidden">
          <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH })}>Back to projects</Button>
          <Button variant="ghost" size="sm" onClick={() => setShowMountsOnNarrowLayout(false)}>Browse files <Icon name="ChevronRight" aria-hidden="true" /></Button>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {error !== null ? (
            <EmptyState
              icon="Terminal"
              title="Could not load configs"
              description={error}
              className="min-h-40 p-4"
            />
          ) : workspaceConfigs === null ? (
            <LoadingState label="Loading configs…" className="py-6" />
          ) : workspaceConfigs.length === 0 ? (
            <EmptyState
              icon="Terminal"
              title="No SSH connection configs yet"
              description="Add one to mount a remote directory over SSH."
              action={
                <Button size="sm" onClick={() => setConfigDialog({ mode: "add" })}>
                  Add config
                </Button>
              }
              className="min-h-48 p-4"
            />
          ) : (
            <div className="space-y-3">
              {groupConfigs(workspaceConfigs).map((group) => {
                const collapsed = collapsedGroups[group.name] !== false;
                return (
                  <section key={group.name} className="space-y-1.5">
                    <button
                      type="button"
                      className="flex w-full items-center gap-1.5 rounded-sm px-1 text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring max-md:min-h-10"
                      aria-expanded={!collapsed}
                      aria-label={
                        collapsed ? `Expand group ${group.name}` : `Collapse group ${group.name}`
                      }
                      title={
                        collapsed ? `Expand group ${group.name}` : `Collapse group ${group.name}`
                      }
                      onClick={() =>
                        setCollapsedGroups((s) => ({ ...s, [group.name]: !collapsed }))
                      }
                    >
                      <Icon
                        name={collapsed ? "ChevronRight" : "ChevronDown"}
                        className="size-3.5 shrink-0 text-muted-foreground"
                      />
                      <span className="truncate text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                        {group.name}
                      </span>
                      <span className="shrink-0 rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                        {group.configs.length}
                      </span>
                    </button>
                    {collapsed ? null : (
                      <ul className="space-y-1.5">
                        {group.configs.map((config) => {
                const active = activeMount === config.name;
                const sessions = tmuxSessions[config.name] ?? [];
                const busy = busyName === config.name;
                return (
                  <li key={config.name}>
                    <div
                      className={cn(
                        "group rounded-lg border bg-card p-2.5 transition-colors",
                        active
                          ? "border-primary/50 bg-accent/30 shadow-sm"
                          : "border-border/70 hover:border-border hover:bg-muted/30",
                      )}
                    >
                      <button
                        type="button"
                        className="flex w-full items-start gap-2.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                        onClick={() => {
                          select(config.name);
                          if (config.connected) {
                            setFileSide("server");
                            setShowMountsOnNarrowLayout(false);
                          }
                        }}
                      >
                        <span
                          className={cn(
                            "mt-1.5 size-2 shrink-0 rounded-full",
                            config.connected ? "bg-emerald-500" : "bg-muted-foreground/40",
                          )}
                          title={config.connected ? "Connected" : "Disconnected"}
                        />
                        <span className="min-w-0 flex-1">
                          <span className="flex min-w-0 items-center gap-1.5">
                            <span className="truncate text-sm font-medium">{config.name}</span>
                            <span
                              className={cn(
                                "shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium leading-none",
                                config.connected
                                  ? "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
                                  : "bg-muted text-muted-foreground",
                              )}
                            >
                              {busy
                                ? config.connected
                                  ? "Disconnecting"
                                  : "Connecting"
                                : config.connected
                                  ? "Connected"
                                  : "Offline"}
                            </span>
                          </span>
                          <span
                            className="mt-1 block truncate font-mono text-[11px] text-muted-foreground"
                            title={`${config.host}:${config.port ?? 22}${config.root}`}
                          >
                            {config.host}
                            {config.port === undefined || config.port === 22 ? "" : `:${config.port}`}
                            <span className="px-1 text-muted-foreground/40">·</span>
                            {config.root}
                          </span>
                        </span>
                      </button>
                      <div className="mt-2 flex items-center gap-1">
                        <Button
                          variant={config.connected ? "outline" : "default"}
                          size="sm"
                          className="h-7 min-w-0 flex-1 gap-1.5 px-2 text-xs"
                          disabled={busy}
                          aria-label={config.connected ? "Disconnect" : "Connect"}
                          title={
                            busy
                              ? config.connected
                                ? "Disconnecting…"
                                : "Connecting…"
                              : config.connected
                                ? `Disconnect ${config.name}`
                                : `Connect ${config.name}`
                          }
                          onClick={() => {
                            if (config.connected) void disconnect(config.name);
                            else void connect(config.name);
                          }}
                        >
                          <Icon
                            name={busy ? "Spinner" : config.connected ? "LinkOff" : "Link"}
                            className={cn("size-3.5", busy && "animate-spin")}
                          />
                          <span className="truncate">
                            {busy
                              ? config.connected
                                ? "Disconnecting…"
                                : "Connecting…"
                              : config.connected
                                ? "Disconnect"
                                : "Connect"}
                          </span>
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          disabled={testingName === config.name}
                          aria-label={`Test ${config.name}`}
                          title={`Test connection to ${config.name}`}
                          onClick={() => void testConnection(config.name)}
                        >
                          <Icon
                            name="Plug02"
                            className={cn(
                              "size-3.5",
                              testingName === config.name && "animate-pulse text-foreground",
                            )}
                          />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-foreground"
                          aria-label={`Edit ${config.name}`}
                          title={`Edit ${config.name}`}
                          onClick={() => setConfigDialog({ mode: "edit", config })}
                        >
                          <Icon name="EditFile" className="size-3.5" />
                        </Button>
                        <Button
                          variant="ghost"
                          size="icon"
                          className="size-7 text-muted-foreground hover:text-destructive"
                          aria-label={`Delete ${config.name}`}
                          title={`Delete ${config.name}`}
                          onClick={() => setConfirmDelete(config)}
                        >
                          <Icon name="Trash2" className="size-3.5" />
                        </Button>
                      </div>
                      {config.connected && enableTmux ? (
                        <div className="mt-2 border-t border-border/60 pt-2">
                          <div className="mb-1.5 flex items-center justify-between gap-1">
                            <div className="flex min-w-0 items-center gap-1.5">
                              <span className="truncate text-[11px] font-medium text-muted-foreground">
                                Tmux sessions
                              </span>
                              <span className="rounded-full bg-muted px-1.5 py-0.5 text-[10px] tabular-nums text-muted-foreground">
                                {sessions.length}
                              </span>
                            </div>
                            <div className="flex items-center gap-0.5">
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-6 text-muted-foreground hover:text-foreground"
                                aria-label={`New tmux session for ${config.name}`}
                                title={`New tmux session for ${config.name}`}
                                onClick={() =>
                                  setTmuxCreate({ mount: config.name, initial: defaultTmuxName(config.name) })
                                }
                              >
                                <Icon name="Plus" className="size-3.5" />
                              </Button>
                              <Button
                                variant="ghost"
                                size="icon"
                                className="size-6 text-muted-foreground hover:text-foreground"
                                aria-label={
                                  tmuxExpanded[config.name]
                                    ? `Collapse tmux sessions for ${config.name}`
                                    : `Expand tmux sessions for ${config.name}`
                                }
                                title={
                                  tmuxExpanded[config.name] ? "Collapse tmux sessions" : "Expand tmux sessions"
                                }
                                onClick={() =>
                                  setTmuxExpanded((s) => ({
                                    ...s,
                                    [config.name]: !tmuxExpanded[config.name],
                                  }))
                                }
                              >
                                <Icon
                                  name={tmuxExpanded[config.name] ? "ChevronUp" : "ChevronDown"}
                                  className="size-4"
                                />
                              </Button>
                            </div>
                          </div>
                          {tmuxExpanded[config.name] ? (
                            tmuxUnavailable[config.name] ? (
                              <button
                                type="button"
                                className="w-full rounded-md bg-amber-500/10 px-2 py-1.5 text-left text-[11px] text-amber-700 hover:bg-amber-500/15 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring dark:text-amber-400"
                                onClick={() => setTmuxMissing({ mount: config.name })}
                              >
                                tmux is not installed on this machine. Click for install steps.
                              </button>
                            ) : sessions.length === 0 ? (
                              <p className="rounded-md bg-muted/30 px-2 py-1.5 text-[11px] text-muted-foreground">
                                No tmux sessions
                              </p>
                            ) : (
                              <ul className="space-y-0.5">
                                {sessions.map((session) => (
                                  <li
                                    key={session.name}
                                    className="flex items-center gap-1 rounded-md px-1 py-0.5 transition-colors hover:bg-accent/40"
                                  >
                                    <button
                                      type="button"
                                      className="flex min-w-0 flex-1 items-center gap-1.5 rounded-sm text-left focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                                      onClick={() => void openTmuxPanel(config.name, session.name)}
                                    >
                                      <span className="truncate text-xs">{session.name}</span>
                                      <span className="shrink-0 text-[10px] tabular-nums text-muted-foreground">
                                        {session.windows}w
                                      </span>
                                      {session.attached ? (
                                        <span className="shrink-0 rounded bg-emerald-500/10 px-1 py-0.5 text-[10px] leading-none text-emerald-600 dark:text-emerald-400">
                                          attached
                                        </span>
                                      ) : null}
                                      {session.health === "disconnected" ? (
                                        <span
                                          className="shrink-0 rounded bg-amber-500/10 px-1 py-0.5 text-[10px] leading-none text-amber-600 dark:text-amber-400"
                                          title="SSH connection dropped (the session is still alive)"
                                        >
                                          ssh down
                                        </span>
                                      ) : null}
                                    </button>
                                    {session.health === "disconnected" ? (
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="size-6 text-amber-600 hover:text-amber-500 dark:text-amber-400"
                                        disabled={tmuxReconnectBusy === `${config.name}:${session.name}`}
                                        aria-label={`Reconnect SSH for tmux session "${session.name}"`}
                                        title="Reconnect the dropped SSH connection (keeps the session)"
                                        onClick={() => void reconnectTmuxSession(config.name, session.name)}
                                      >
                                        <Icon name="RefreshCw" className="size-3" />
                                      </Button>
                                    ) : null}
                                    {session.ssh ? (
                                      <Button
                                        variant="ghost"
                                        size="icon"
                                        className="size-6 text-muted-foreground hover:text-foreground"
                                        disabled={chatBusy === `${config.name}:${session.name}`}
                                        aria-label={`Chat about ${config.name} via tmux session "${session.name}"`}
                                        title="Chat in a new BB thread through this tmux session"
                                        onClick={() => void startTmuxChat(config, session)}
                                      >
                                        <Icon name="MessageSquarePlus" className="size-3" />
                                      </Button>
                                    ) : null}
                                    <Button
                                      variant="ghost"
                                      size="icon"
                                      className="size-6 text-muted-foreground hover:text-destructive"
                                      aria-label={`Delete tmux session "${session.name}"`}
                                      title={`Delete tmux session "${session.name}"`}
                                      onClick={() => setTmuxDelete({ mount: config.name, session: session.name })}
                                    >
                                      <Icon name="Trash2" className="size-3" />
                                    </Button>
                                  </li>
                                ))}
                              </ul>
                            )
                          ) : null}
                        </div>
                      ) : null}
                    </div>
                  </li>
                );
                        })}
                      </ul>
                    )}
                  </section>
                );
              })}
            </div>
          )}
        </div>
        <details className="group border-t border-border/70 px-3 py-2 text-[11px] text-muted-foreground">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
            <span className="font-medium text-foreground/80">Secrets &amp; CLI</span>
            <Icon
              name="ChevronDown"
              className="ml-auto size-3 shrink-0 transition-transform group-open:rotate-180"
            />
          </summary>
          <div className="mt-2 space-y-1.5 leading-relaxed">
            <p>Passwords are stored server-side. Set one from the config dialog or the CLI:</p>
            <code className="block overflow-x-auto rounded bg-muted px-2 py-1 font-mono text-[10px]">
              bb plugin config project-workspace set secrets &#39;&#123;"name":&#123;"password":"…"&#125;&#125;&#39;
            </code>
          </div>
        </details>
          </aside>
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize mounts panel"
            className={cn("group/resizer relative hidden w-1 shrink-0 cursor-col-resize touch-none", panelOpen && "@3xl/ssh-layout:block")}
            onPointerDown={onResizeStart}
          >
            <div className="absolute inset-y-0 left-1/2 w-px -translate-x-1/2 bg-border transition-colors group-hover/resizer:bg-primary/50" />
          </div>
        </>
      ) : null}

      {/* Remote browser */}
      <main className={cn("@container min-h-0 min-w-0 flex-1 flex-col", fileProject === "" && showMountsOnNarrowLayout ? "hidden @3xl/ssh-layout:flex" : "flex")}>
        {!panelOpen && fileProject === "" ? (
          <div className="hidden items-center border-b border-border px-2 py-1.5 @3xl/ssh-layout:flex">
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              title="Show mounts panel"
              onClick={() => setPanelOpen(true)}
            >
              <Icon name="PanelLeft" className="size-3.5" />
              Mounts
            </Button>
          </div>
        ) : null}
        {fileProject === "" ? (
          <div className="flex shrink-0 flex-wrap items-center gap-1 border-b border-border px-2 py-1">
            <Button variant="ghost" size="sm" className="@3xl/ssh-layout:hidden" onClick={() => setShowMountsOnNarrowLayout(true)}>
              <Icon name="ChevronLeft" aria-hidden="true" /> Mounts
            </Button>
            <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH })}>Back to projects</Button>
          </div>
        ) : (
          <header aria-label="Current project" className="min-w-0 shrink-0 border-b border-border bg-card/40 px-2 py-1.5 @3xl:px-4 @3xl:py-3">
            <h1 className="min-w-0 truncate text-lg font-semibold" title={heading}>{heading ?? "Project workspace"}</h1>
            <nav aria-label="Workspace sections" className="mt-1 flex gap-1 overflow-x-auto p-1 @3xl:mt-2 @3xl:flex-wrap @3xl:p-0">
              {(Object.keys(workspaceViews) as WorkspaceView[]).map((view) => (
                <Button key={view} variant={workspaceView === view ? "secondary" : "ghost"} aria-pressed={workspaceView === view} size="sm" className="h-9 shrink-0 px-2 text-xs @3xl:h-7 @3xl:px-3" onClick={(event) => {
                  event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  showWorkspaceView(view);
                }}>{workspaceViews[view]}</Button>
              ))}
            </nav>
          </header>
        )}
        {workspaceView === "threads" && fileProject !== "" ? <ProjectThreads key={`${fileProject}:${routeThread ?? ""}`} projectId={fileProject} initialThread={routeThread} /> : null}
        {workspaceView === "agents" && fileProject !== "" ? <ProjectAgents key={fileProject} projectId={fileProject} /> : null}
        {workspaceView === "ai-usage" && fileProject !== "" ? <ProjectAiUsagePage key={fileProject} projectId={fileProject} /> : null}
        {workspaceView === "git" && fileProject !== "" ? <ProjectGit repositories={repositories} onOpenFile={openLocalFile} onUpload={selectedConfig?.connected ? uploadProjectFiles : undefined}
          onSshTerminal={selectedConfig?.connected && mapping !== undefined ? () => setProjectTool({
            kind: "terminal", mount: selectedConfig.name, path: mapping.remoteRoot || ".", name: "Git terminal",
          }) : undefined} /> : null}
        <div className={cn("min-h-0 min-w-0 flex-1 flex-col", workspaceView === "files" ? "flex" : "hidden")}>
        {fileProject === "" && connectedTabs.length > 0 ? (
          <div
            className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-border/70 bg-muted/30 px-2 pt-1.5"
            role="tablist"
            aria-label="Connected mounts"
          >
            {connectedTabs.map((config) => {
              const active = selected === config.name;
              return (
                <button
                  key={config.name}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => select(config.name)}
                  title={`${config.host} :${config.root}`}
                  className={cn(
                    "flex h-8 shrink-0 items-center gap-2 rounded-t-md border border-b-0 px-2.5 text-xs transition-colors focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                    active
                      ? "border-border/80 bg-card text-foreground"
                      : "border-transparent text-muted-foreground hover:bg-muted/60 hover:text-foreground",
                  )}
                >
                  <span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
                  <span className="max-w-40 truncate">{config.name}</span>
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="grid min-h-0 min-w-0 flex-1 grid-rows-[minmax(0,3fr)_minmax(0,7fr)] @2xl:grid-cols-[minmax(0,var(--navigator-width))_0.25rem_minmax(0,1fr)] @2xl:grid-rows-1"
          style={{ "--navigator-width": navigatorWidth + "%" } as CSSProperties}
          onFocus={(event) => {
            if (event.target === localTree.current || event.target === serverTree.current || event.target === hybridTree.current) {
              lastFocusedFileTree.current = event.target as HTMLDivElement;
            }
          }}>
          <div className="flex min-h-0 min-w-0 flex-col">
            <div className="relative flex min-h-8 shrink-0 items-center gap-1 border-b border-border px-1 py-0.5">
              <div role="group" aria-label="File browser" className="flex min-w-0 items-center gap-0.5">
                {(fileProject === "" ? ["local", "server"] as const : ["local", "hybrid", "server"] as const).map((side) => (
                  <Button key={side} type="button" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9"
                    variant={fileSide === side ? "secondary" : "ghost"} aria-pressed={fileSide === side}
                    disabled={side === "hybrid" && !hybridMapping}
                    title={side === "hybrid" && !hybridMapping ? "Create a folder mapping to use Hybrid" : undefined}
                    onClick={() => setFileSide(side)}>
                    {{ local: "Local", hybrid: "Hybrid", server: "Server" }[side]}
                  </Button>
                ))}
              </div>
              {fileProject !== "" && workspaceView === "files" && (
                <details className="ml-auto min-w-0">
                  <summary title="Connection, mapping and comparison" className="flex h-6 cursor-pointer list-none items-center gap-1 rounded px-1.5 text-xs hover:bg-state-hover [&::-webkit-details-marker]:hidden">
                    <Icon name="Settings" className="size-3.5 shrink-0" />
                    <span className="truncate">{mapping?.name ?? "File settings"}</span>
                  </summary>
                  <div className="absolute inset-x-1 top-full z-40 space-y-2 rounded-md border border-border bg-popover p-2 shadow-md">
                    <div role="group" aria-label="Server file settings" className="flex min-w-0 flex-col gap-2 py-1">
                      <div role="group" aria-label="Connection" className="flex flex-wrap items-center gap-1">
                        <Button variant="outline" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" onClick={() => setConfigDialog(selectedConfig === null ? { mode: "add" } : { mode: "edit", config: selectedConfig })}>SSH connection</Button>
                        {selectedConfig !== null && (
                          <>
                            <span className="max-w-32 truncate text-muted-foreground" title={selectedConfig.host}>{selectedConfig.host}</span>
                            <Button variant="ghost" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={busyName === selectedConfig.name} onClick={() => void (selectedConfig.connected ? disconnect(selectedConfig.name) : connect(selectedConfig.name))}>
                              {selectedConfig.connected ? "Disconnect" : "Connect"}
                            </Button>
                          </>
                        )}
                      </div>
                      <div role="group" aria-label="Mappings" className="flex flex-wrap items-center gap-1">
                        {binding !== undefined && binding.mappings.length > 0 && (
                          <label className="flex items-center gap-1.5">
                            Mapping
                            <select aria-label="Folder mapping" disabled={comparisonRuleSaving} value={mapping?.id ?? ""} onChange={(event) => void chooseMapping(event.target.value)} className="h-6 min-w-0 max-w-32 rounded-md border border-input bg-background px-1.5 text-xs pointer-coarse:h-9">
                              {binding.mappings.map((entry) => <option key={entry.id} value={entry.id}>{entry.name}</option>)}
                            </select>
                          </label>
                        )}
                        <Button variant="outline" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={selectedConfig === null || comparisonRuleSaving} onClick={() => setMappingDialog("add")}>Add mapping</Button>
                        {mapping !== undefined && <Button variant="ghost" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={comparisonRuleSaving} onClick={() => setMappingDialog("edit")}>Edit mapping</Button>}
                        {mapping !== undefined && (
                          <Button variant="ghost" size="sm" className="h-6 px-2 text-xs text-destructive pointer-coarse:h-9"
                            disabled={comparisonRuleSaving} onClick={() => setMappingToDelete({ projectId: fileProject, id: mapping.id, name: mapping.name })}>
                            Delete mapping
                          </Button>
                        )}
                      </div>
                    </div>
                    {mapping !== undefined ? (
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs" aria-live="polite">
                        <span className="break-all font-mono">{binding?.mount}:/{mapping.remoteRoot}</span>
                        {comparisonCounts.length === 0 ? <span className="text-muted-foreground">Visible files are checked by size. Check all to include subfolders.</span> : (
                          (["changed", "local", "server", "same", "pending", "unknown", "excluded"] as const).map((status) => {
                            const count = comparisonCounts.filter((value) => value === status).length;
                            return count === 0 ? null : <span key={status}>{count} {comparisonLabels[status].toLowerCase()}</span>;
                          })
                        )}
                        <div className="flex flex-wrap items-center gap-1">
                          <Button
                            variant={backgroundSync ? "secondary" : "outline"}
                            size="sm"
                            className="h-6 gap-1.5 px-2 text-xs pointer-coarse:h-9"
                            aria-pressed={backgroundSync}
                            disabled={!backgroundSync && (!canCheck || !mappings.some((entry) => entry.localRoot !== undefined))}
                            onClick={() => setBackgroundSync((value) => !value)}
                            title={backgroundSync ? "Stop background sync" : "Start background sync"}
                          >
                            <span className={cn("size-1.5 rounded-full", backgroundSync ? (indexing ? "animate-pulse bg-amber-500" : "bg-emerald-500") : "bg-muted-foreground/50")} aria-hidden="true" />
                            Background sync
                          </Button>
                          <Button variant="outline" size="sm" className="h-6 px-2 text-xs pointer-coarse:h-9" disabled={!canCheck || checkingAll || !mappings.some((entry) => entry.localRoot !== undefined)} onClick={checkAll}>
                            {checkingAll ? "Checking…" : "Check all"}
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </div>
                </details>
              )}
            </div>
            <div className={cn("min-h-0 min-w-0 flex-1", fileSide !== "local" && "hidden")}>
            <LocalBrowser
              treeRef={localTree}
              switchTree={(backward) => !backward && focusTree("server")}
              actionRef={localActions}
              onFilesChanged={refreshHybrid}
              key={JSON.stringify([fileProject, treeKey])}
              projectId={fileProject || undefined}
              projectPathPrefix={prefix}
              repository={location}
              gitDestination={destination}
              relativePath={fileProject === "" ? undefined : relativePath}
              mappedPath={mappedLocalPath}
              onNavigate={navigateLocal}
              checkoutBrowser={checkoutBrowser === undefined ? undefined : { ...checkoutBrowser, navigate: navigateCheckout }}
              initialSelection={entryOnCheckoutOpen?.key === repositoryKey ? entryOnCheckoutOpen?.path : undefined}
              onProjectRootChange={setLocalRoot}
              onVisibleEntries={fileProject === "" || fileSide === "hybrid" ? undefined : setLocalEntries}
              mappings={mappings}
              statuses={statuses.local}
              onCheckStatuses={canCheck ? (paths) => checkPaths("local", paths) : undefined}
              comparisonRuleSaving={comparisonRuleSaving}
              onSetComparisonExcluded={fileProject === "" ? undefined : (paths, excluded) => void updateComparisonRule("local", paths, excluded)}
              onOpenFile={(file, path) => openLocalFile(path, file, "local")}
              onPreviewFile={(file, path) => openLocalFile(path, file, "local", undefined, true)}
              onOpenGit={fileProject === "" ? undefined : () => showWorkspaceView("git")}
              renderRepositoryControls={fileProject === "" || workspaceView !== "files" ? undefined : (path, clearSelection, refresh) => (
                <LocalRepositoryControls repositories={repositories} path={path} refresh={refresh}
                  onSelectCurrent={() => { clearSelection(); navigateLocal(""); }}
                  onBranchChanged={() => setFilesRefresh((value) => value + 1)} />
              )}
              onDownload={fileProject === "" ? undefined : downloadLocalSelection}
              remoteConnected={selectedConfig?.connected === true}
              refreshVersion={localRefresh + filesRefresh}
              onDirectoryChange={setLocalDirectory}
              onUpload={uploadLocalFiles}
            />
          </div>
          <section aria-label="Server files" className={cn("min-h-0 min-w-0 flex-1 flex-col", fileSide === "server" ? "flex" : "hidden")}>
            <div className={cn("min-h-0 flex-1", !selectedConfig?.connected && "overflow-y-auto")}>
              {selectedConfig?.connectionState === "reconnecting" && <div role="status" className="px-3 py-1 text-xs text-muted-foreground">Reconnecting to {selectedConfig.name}…</div>}
              {selectedConfig === null || (!selectedConfig.connected && selectedConfig.connectionState !== "reconnecting") ? (
                <EmptyState
                  icon="FolderOpen"
                  title={
                    selectedConfig === null
                      ? fileProject === "" ? "No mount selected" : "Set up project SSH"
                      : selectedWillReconnect
                        ? `Reconnecting to ${selectedConfig.name}…`
                        : "Mount not connected"
                  }
                  description={
                    selectedConfig === null
                      ? fileProject !== "" ? "Configure this project's SSH connection to browse its server files." : `Pick a mount to browse its files${
                          subPath === "" ? "" : ` (subPath: ${subPath})`
                        }.`
                      : selectedWillReconnect
                        ? `${selectedConfig.name} lost its connection (network drop). Reconnecting automatically — if it does not return, connect it from the mounts list.`
                        : `${selectedConfig.name} is not connected. Connect it from the mounts list to browse its files.`
                  }
                  className="h-full"
                  action={fileProject !== "" && selectedConfig === null ? (
                    <Button variant="outline" size="sm" onClick={() => setConfigDialog({ mode: "add" })}>Set up SSH connection</Button>
                  ) : fileProject !== "" && selectedConfig !== null && !selectedWillReconnect ? (
                    <Button variant="outline" size="sm" disabled={busyName === selectedConfig.name} onClick={() => void connect(selectedConfig.name)}>
                      Connect project SSH
                    </Button>
                  ) : undefined}
                />
              ) : (
                <RemoteBrowser
                  treeRef={serverTree}
                  switchTree={() => focusTree("local")}
                  actionRef={remoteActions}
                  onFilesChanged={refreshHybrid}
                  // Remount on connect/disconnect so the tree starts fresh from
                  // the remembered directory.
                  key={JSON.stringify([selectedConfig.name, treeKey])}
                  config={selectedConfig}
                  confirmDelete={confirmDeleteFiles}
                  initialPath={fileProject === "" ? getMountCwd(selectedConfig.name) : projectCwd}
                  onCwdChange={(cwd) => {
                    if (fileProject === "") setMountCwd(selectedConfig.name, cwd);
                    else changeFolder("server", cwd);
                  }}
                  mappings={mappings}
                  onVisibleEntries={fileProject === "" || fileSide === "hybrid" ? undefined : setRemoteEntries}
                  comparisonRuleSaving={comparisonRuleSaving}
                  onSetComparisonExcluded={fileProject === "" ? undefined : (paths, excluded) => void updateComparisonRule("remote", paths, excluded)}
                  projectId={fileProject || undefined}
                  isEditorOpen={(mount, path) => projectTabs.some(({ target }) => target.server?.mount === mount && target.server.path === path)}
                  onOpenEditor={({ mount, path, name, preview }) => {
                    if (mount === selectedConfig.name && openServerComparison(path, { name, kind: "file" }, "server", undefined, preview)) return;
                    openFileTab({ name, repositoryKey, server: { mount, path }, initialView: "server" }, path, preview);
                  }}
                  onProjectTool={fileProject === "" ? undefined : setProjectTool}
                  statuses={statuses.remote}
                  onCheckStatuses={canCheck ? (paths) => checkPaths("remote", paths) : undefined}
                  refreshVersion={filesRefresh + remoteRefresh}
                  localDirectory={localDirectory}
                  mappedLocalRoot={fileProject === "" ? undefined : localRoot}
                  onLocalCopy={() => setLocalRefresh((value) => value + 1)}
                  onDownloadToLocal={fileProject === "" ? undefined : downloadRemoteSelection}
                  onUploadFromLocal={fileProject === "" ? undefined : uploadRemoteSelection}
                />
              )}
            </div>
          </section>
          {fileSide === "hybrid" && hybridMapping && (
            <div className="min-h-0 min-w-0 flex-1">
              <HybridBrowser key={JSON.stringify([treeKey, selectedConfig?.name, hybridMapping.id, hybridMapping.localRoot, hybridMapping.remoteRoot])}
                localRoot={comparisonRoot} mapping={hybridMapping} readRemote={selectedConfig?.connected ? readRemoteFolder : undefined}
                refreshVersion={localRefresh + filesRefresh + remoteRefresh + hybridRefresh}
                treeRef={hybridTree} localActions={localActions} remoteActions={remoteActions}
                localStatuses={statuses.local} remoteStatuses={statuses.remote}
                onLocalEntries={setLocalEntries} onRemoteEntries={setRemoteEntries} onCheck={checkPath}
                onOpen={(local, remote, preview) => {
                  if (local?.entry.kind === "file") openLocalFile(local.path, local.entry.handle, undefined, [hybridMapping], preview);
                  else if (remote && selectedConfig && remote.entry.kind !== "other") {
                    if (!openServerComparison(remote.path, remote.entry, undefined, [hybridMapping], preview)) {
                      openFileTab({ name: remote.entry.name, repositoryKey, server: { mount: selectedConfig.name, path: remote.path }, initialView: "server" }, remote.path, preview);
                    }
                  }
                }} />
            </div>
          )}
          </div>
            <div role="separator" aria-label="Resize file navigator" aria-orientation="vertical"
              aria-valuemin={20} aria-valuemax={65} aria-valuenow={navigatorWidth} tabIndex={0}
              className="hidden cursor-col-resize touch-none border-l border-border hover:bg-primary/30 focus-visible:bg-primary/30 @2xl:block"
              onPointerDown={(event) => {
                if (event.button !== 0) return;
                event.preventDefault();
                event.currentTarget.focus();
                event.currentTarget.setPointerCapture(event.pointerId);
              }}
              onPointerMove={(event) => {
                if (!event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const bounds = event.currentTarget.parentElement!.getBoundingClientRect();
                if (bounds.width > 0) setNavigatorWidth(Math.max(20, Math.min(65, Math.round((event.clientX - bounds.left) / bounds.width * 100))));
              }}
              onKeyDown={(event) => {
                if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                event.preventDefault();
                setNavigatorWidth((width) => Math.max(20, Math.min(65, width + (event.key === "ArrowLeft" ? -5 : 5))));
              }} />
            <section aria-label="File editor" className="flex min-h-0 min-w-0 flex-col border-t border-border @2xl:border-t-0">
              {activeFile === undefined ? (
                <EmptyState icon="FileText" title="No file open" description="Click a file to preview it. Double-click to keep it open." className="min-h-0 flex-1 overflow-auto" />
              ) : (
                <>
                  <div role="tablist" aria-label="Open files" className="flex shrink-0 overflow-x-auto border-b border-border bg-muted/30">
                    {projectTabs.map((tab) => {
                      const path = tab.target.git?.path ?? tab.target.relative ?? tab.target.server?.path ?? tab.target.name;
                      return (
                        <div key={tab.id} className={cn("flex min-w-0 shrink-0 items-center border-r border-border", tab.id === activeFile.id && "bg-background")}>
                          <Button type="button" role="tab" aria-selected={tab.id === activeFile.id} variant="ghost" size="sm"
                            title={tab.preview ? `${path} · Double-click to keep open` : path}
                            data-preview={tab.preview || undefined} className="max-w-48 rounded-none"
                            onClick={() => selectFileTab(tab)} onDoubleClick={() => pinFileTab(tab.id)}>
                            <span className={cn("truncate", tab.preview && "italic")}>{tab.target.name}</span>
                            {tab.dirty && <span aria-label="Unsaved changes" className="size-1.5 shrink-0 rounded-full bg-amber-500" />}
                          </Button>
                          <Button type="button" aria-label={`Close ${tab.target.name}`} variant="ghost" size="icon" className="mr-1 size-6"
                            onClick={() => tab.dirty ? setDiscardFileId(tab.id) : closeFileTab(tab.id)}>
                            <span aria-hidden="true">&times;</span>
                          </Button>
                        </div>
                      );
                    })}
                  </div>
                  {projectTabs.map((tab) => (
                    <div key={tab.id} role="tabpanel" aria-label={tab.target.git?.path ?? tab.target.relative ?? tab.target.name}
                      hidden={tab.id !== activeFile.id} className={cn("min-h-0 flex-1 flex-col", tab.id === activeFile.id && "flex")}>
                      <ComparableFile projectId={fileProject || undefined} target={tab.target} excluded={(() => {
                        const remoteMatch = tab.target.server && tab.target.server.mount === selectedConfig?.name
                          ? matchMapping(mappings, "remote", tab.target.server.path)
                          : undefined;
                        if (remoteMatch !== undefined && isExcluded(remoteMatch)) return true;
                        const localMatch = tab.target.relative !== undefined && tab.target.repositoryKey === repositoryKey
                          ? matchMapping(mappings, "local", tab.target.relative)
                          : undefined;
                        return localMatch !== undefined && isExcluded(localMatch);
                      })()} inlineView={{ view: tab.view, select: (view) => selectFileTab(tab, view) }}
                        onDirty={(dirty) => updateFileDirty(tab.id, dirty)}
                        onFilesChanged={() => {
                          setFilesRefresh((value) => value + 1);
                          if (tab.target.server !== undefined && tab.target.repositoryKey === repositoryKey &&
                              tab.target.server.mount === selectedConfig?.name) checkPath("remote", tab.target.server.path);
                        }} />
                    </div>
                  ))}
                </>
              )}
            </section>
        </div>
        </div>
        <div className={cn("relative shrink-0", workspaceView !== "files" && workspaceView !== "git" && "hidden")}>
          <TransferStatusPanel group={transferGroup} projectId={fileProject || undefined} direction="upload" />
          <TransferStatusPanel group={transferGroup} projectId={fileProject || undefined} direction="download" />
        </div>
      </main>

      <FolderMappingDialog
        open={mappingDialog !== null}
        mapping={mappingDialog === "edit" ? mapping ?? null : null}
        configs={workspaceConfigs ?? []}
        defaultMount={binding?.mount ?? ""}
        openServerPath={getProjectCwd}
        onClose={() => setMappingDialog(null)}
        onSave={saveMapping}
      />
      <ConfirmDialog open={mappingToDelete?.projectId === fileProject} title="Delete folder mapping?"
        description={mappingToDelete ? `Remove “${mappingToDelete.name}” from this project’s mappings. Your files stay in place.` : undefined}
        confirmLabel="Delete mapping" onConfirm={() => void deleteMapping()} onClose={() => setMappingToDelete(undefined)} />
      <ConfirmDialog open={discardFileId !== undefined} title="Discard unsaved changes?" confirmLabel="Discard changes"
        onConfirm={() => { if (discardFileId !== undefined) closeFileTab(discardFileId); }}
        onClose={() => setDiscardFileId(undefined)} />
      <ConfirmDialog open={confirmGitUpload !== undefined}
        title={replacedPaths.length === 1 ? "Replace server file?" : "Replace server files?"}
        description={<span className="block max-h-48 overflow-auto break-all">
          {replacedPaths.map((path) => <span key={path} className="block">{confirmGitUpload?.mount}:/{path}</span>)}
        </span>}
        confirmLabel={replacedPaths.length === 1 ? "Replace file" : "Replace files"}
        onClose={() => setConfirmGitUpload(undefined)}
        onConfirm={() => {
          if (confirmGitUpload !== undefined) queueLocalUploads(confirmGitUpload.mount, confirmGitUpload.uploads);
        }} />
      <Dialog open={projectTool !== null} onOpenChange={(open) => { if (!open) setProjectTool(null); }}>
        <DialogContent className="flex h-[85dvh] w-full max-w-none flex-col gap-0 overflow-hidden p-0 md:w-[95vw] md:max-w-[90rem]">
          <DialogHeader className="border-b border-border p-4 pr-10">
            <DialogTitle className="break-all">{projectTool?.name}</DialogTitle>
            <DialogDescription className="break-all">{projectTool?.mount}:/{projectTool?.path}</DialogDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1">
            {projectTool !== null && <SshTerminal params={projectTool} />}
          </div>
        </DialogContent>
      </Dialog>
      <ConfigDialog
        open={configDialog !== null}
        initial={configDialog !== null && configDialog.mode === "edit" ? configDialog.config : null}
        groups={groupNames(workspaceConfigs)}
        onClose={() => setConfigDialog(null)}
        onSave={saveConfig}
      />
      <ImportDialog
        open={importOpen}
        onClose={() => setImportOpen(false)}
        onImport={handleImport}
      />
      <ConfirmDialog
        open={confirmDelete !== null}
        title={`Remove ${confirmDelete?.name ?? ""}?`}
        description="The config (host, root) is removed; the connection is closed. Remote files are untouched."
        confirmLabel="Remove"
        onConfirm={() => void deleteConfig()}
        onClose={() => setConfirmDelete(null)}
      />
      <TmuxCreateDialog
        open={tmuxCreate !== null}
        mount={tmuxCreate?.mount ?? ""}
        initial={tmuxCreate?.initial ?? ""}
        onClose={() => setTmuxCreate(null)}
        onCreate={async (mount: string, name: string) => {
          setTmuxCreate(null);
          await createTmuxSession(mount, name);
        }}
      />
      <ConfirmDialog
        open={tmuxDelete !== null}
        title={`Delete tmux session "${tmuxDelete?.session ?? ""}"?`}
        description="This kills the local tmux session and its SSH connection. Anything running in the remote shell stops; the mount itself is unaffected."
        confirmLabel="Delete"
        onConfirm={() => {
          const target = tmuxDelete;
          if (target === null) return;
          setTmuxDelete(null);
          void deleteTmuxSession(target.mount, target.session);
        }}
        onClose={() => setTmuxDelete(null)}
      />
      <TmuxMissingDialog
        open={tmuxMissing !== null}
        mount={tmuxMissing?.mount ?? ""}
        onClose={() => setTmuxMissing(null)}
      />
    </div>
  );
}

function transferPercent(job: TransferView): number | undefined {
  if (job.status === "done") return 100;
  if (job.size === null) return undefined;
  return job.size === 0 ? 0 : Math.min(100, Math.floor(job.transferred / job.size * 100));
}

function TransferProgress({ job, className }: { job: TransferView; className?: string }) {
  const percent = transferPercent(job);
  return (
    <div
      className={cn("h-1 overflow-hidden rounded-full bg-muted", className)}
      role="progressbar"
      aria-label={`${job.direction === "upload" ? "Upload" : "Download"} progress for ${job.name}`}
      aria-valuenow={percent}
      aria-valuetext={transferBytes(job)}
    >
      <div
        className={cn(
          "h-full rounded-full transition-[width] duration-150",
          job.status === "error" ? "bg-destructive" : job.status === "done" ? "bg-emerald-500" : "bg-primary",
          percent === undefined && job.status === "downloading" && "animate-pulse",
        )}
        style={{ width: `${percent ?? (isActive(job.status) ? 35 : 0)}%` }}
      />
    </div>
  );
}

function transferBytes(job: TransferView): string {
  return job.size === null ? formatBytes(job.transferred) : `${formatBytes(job.transferred)} / ${formatBytes(job.size)}`;
}

function TransferStatusPanel({ group, projectId, direction }: {
  group: string;
  projectId?: string;
  direction: TransferView["direction"];
}) {
  const transfers = useTransfers().filter((job) => job.projectId === projectId && job.direction === direction);
  const [confirmClear, setConfirmClear] = useState(false);
  const active = transfers.filter((job) => isActive(job.status));
  const current = active.find(({ status }) => status !== "queued") ?? active[0] ?? transfers.at(-1);
  const finishedCount = transfers.length - active.length;
  const canCancel = active.some(({ status }) => status !== "committing" && status !== "canceling");
  const label = direction === "upload" ? "Upload Status" : "Download Status";

  return (
    <div className="flex min-w-0 items-center gap-1.5 border-t border-border/70 px-3 py-2 text-[11px] text-muted-foreground">
      <details
        name={group}
        className="group min-w-0 flex-1"
        onKeyDown={(event) => {
          const details = event.currentTarget;
          if (event.key !== "Escape" || !details.open) return;
          event.stopPropagation();
          details.open = false;
          details.querySelector("summary")?.focus();
        }}
      >
        <summary className="cursor-pointer list-none rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring [&::-webkit-details-marker]:hidden">
          <span className="flex h-4 items-center gap-1.5">
            <span className="shrink-0 font-medium text-foreground/80">{label}</span>
            <span className="min-w-0 flex-1 truncate text-primary">{active.length > 0 ? active.length : null}</span>
            {current && <span className="min-w-0 max-w-[50%] shrink truncate text-right tabular-nums">{transferBytes(current)}</span>}
            <Icon name="ChevronDown" className="size-3 shrink-0 group-open:rotate-180" />
          </span>
          {current ? <TransferProgress job={current} className="mt-1.5" /> : <div className="mt-1.5 h-1 rounded-full bg-muted" />}
        </summary>
        <div className="absolute inset-x-2 bottom-full z-30 ml-auto flex h-[min(16rem,40dvh)] max-w-sm flex-col rounded-md border border-border bg-popover p-2 text-popover-foreground shadow-lg">
          {transfers.length === 0 ? (
            <p className="flex-1 text-muted-foreground">No {direction}s yet.</p>
          ) : (
            <ul className="min-h-0 flex-1 space-y-1.5 overflow-y-auto pr-0.5">
              {transfers.map((job) => <TransferStatusRow key={job.id} job={job} />)}
            </ul>
          )}
          <div className="mt-1 h-5 shrink-0">
            {canCancel && (
              <button
                type="button"
                className="h-full rounded-sm px-1 text-[10px] text-muted-foreground underline-offset-2 hover:text-destructive hover:underline"
                onClick={() => cancelAllTransfers(projectId, direction)}
              >
                Cancel all
              </button>
            )}
          </div>
        </div>
      </details>
      <div className="size-5 shrink-0">
        {finishedCount > 0 && (
          <button
            type="button"
            aria-label="Clear finished transfers"
            title="Clear finished transfers"
            className="flex size-full items-center justify-center rounded hover:bg-state-hover hover:text-destructive focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
            onClick={() => setConfirmClear(true)}
          >
            <Icon name="Trash2" className="size-3" />
          </button>
        )}
      </div>
      <ConfirmDialog
        open={confirmClear}
        title={`Clear finished ${direction}s?`}
        description="Removes completed, failed, and canceled entries from this list."
        confirmLabel="Clear"
        confirmVariant="default"
        onConfirm={() => {
          clearFinishedTransfers(projectId, direction);
          setConfirmClear(false);
        }}
        onClose={() => setConfirmClear(false)}
      />
    </div>
  );
}

function TransferStatusRow({ job }: { job: TransferView }) {
  const running = job.status === "uploading" || job.status === "downloading";
  const paused = job.status === "paused";
  const canControl = running || paused || job.status === "queued";
  const percent = transferPercent(job);
  const status = {
    done: "Done", error: "Failed", canceled: "Canceled", paused: "Paused",
    committing: "Saving…", canceling: "Canceling…", queued: "Queued",
    uploading: percent === undefined ? "Uploading…" : `${percent}%`,
    downloading: percent === undefined ? "Downloading…" : `${percent}%`,
  }[job.status];
  const buttonClass = "flex size-5 shrink-0 items-center justify-center rounded hover:bg-state-hover hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
  return (
    <li className="rounded-md border border-border/60 bg-card/60 px-2 py-1.5">
      <div className="flex h-5 items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-xs text-foreground" title={job.path}>{job.name}</span>
        {canControl && (
          <>
            <button
              type="button"
              aria-label={`${paused ? "Resume" : "Pause"} ${job.direction} of ${job.name}`}
              title={paused ? "Resume" : "Pause"}
              className={buttonClass}
              onClick={() => paused ? resumeTransfer(job.id) : pauseTransfer(job.id)}
            >
              <Icon name={paused ? "Play" : "Pause"} className="size-3" />
            </button>
            <button
              type="button"
              aria-label={`Cancel ${job.direction} of ${job.name}`}
              title="Cancel"
              className={buttonClass}
              onClick={() => cancelTransfer(job.id)}
            >
              <Icon name="X" className="size-3" />
            </button>
          </>
        )}
      </div>
      {job.currentFile && <p className="truncate" title={job.currentFile}>{job.currentFile}</p>}
      <TransferProgress job={job} className="mt-1" />
      <p className="mt-1 flex items-center gap-1 text-[10px] tabular-nums">
        <span className={cn(job.status === "error" && "text-destructive", job.status === "done" && "text-emerald-600 dark:text-emerald-400")}>{status}</span>
        <span>·</span>
        <span>{transferBytes(job)}</span>
        <span>·</span>
        <span className="truncate font-mono" title={job.target || "/"}>{job.target || "/"}</span>
      </p>
      {job.error && <p className="mt-0.5 text-[10px] leading-snug text-destructive">{job.error}</p>}
    </li>
  );
}

function stripConnected(config: ConfigView): SshFsConfig {
  const { connected: _connected, connectionState: _connectionState, hasPassword: _hasPassword, resolvedRoot: _resolvedRoot, ...rest } = config;
  return rest;
}

function loadNumber(key: string, fallback: number): number {
  try {
    const raw = window.localStorage.getItem(`project-workspace:${key}`);
    if (raw === null) return fallback;
    const value = Number(raw);
    return Number.isFinite(value) && value > 0 ? value : fallback;
  } catch {
    return fallback;
  }
}

function loadBoolean(key: string, fallback: boolean): boolean {
  try {
    const raw = window.localStorage.getItem(`project-workspace:${key}`);
    return raw === null ? fallback : raw !== "0";
  } catch {
    return fallback;
  }
}

/** Read the persisted per-group collapse map; groups missing from it default to collapsed. */
function loadCollapsedGroups(): Record<string, boolean> {
  try {
    const raw = window.localStorage.getItem("project-workspace:collapsedGroups");
    if (raw === null) return {};
    const value: unknown = JSON.parse(raw);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return {};
    const groups: Record<string, boolean> = {};
    for (const [name, collapsed] of Object.entries(value)) {
      if (typeof collapsed === "boolean") groups[name] = collapsed;
    }
    return groups;
  } catch {
    return {};
  }
}

function TmuxCreateDialog({
  open,
  mount,
  initial,
  onClose,
  onCreate,
}: {
  open: boolean;
  mount: string;
  initial: string;
  onClose: () => void;
  onCreate: (mount: string, name: string) => void | Promise<void>;
}) {
  const [name, setName] = useState(initial);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (open) setName(initial);
  }, [open, initial]);
  const submit = () => {
    const trimmed = name.trim();
    if (trimmed === "") return;
    setBusy(true);
    void Promise.resolve(onCreate(mount, trimmed)).finally(() => setBusy(false));
  };
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-sm">
        <DialogHeader>
          <DialogTitle>New tmux session</DialogTitle>
          <DialogDescription>
            Create a tmux session for mount "{mount}". The name becomes the tmux
            session name used by terminal tabs and the sidebar list.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5 py-1">
          <Label htmlFor="tmux-session-name">Session name</Label>
          <Input
            id="tmux-session-name"
            value={name}
            onChange={(event) => setName(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter") submit();
            }}
            placeholder="tmux session name"
            autoFocus
          />
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Used by terminal tabs and the sessions list on the mounts panel.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose} disabled={busy}>
            Cancel
          </Button>
          <Button onClick={submit} disabled={busy || name.trim() === ""}>
            {busy ? (
              <>
                <Icon name="Spinner" className="size-3.5 animate-spin" />
                Creating…
              </>
            ) : (
              "Create"
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/**
 * Info popup shown when tmux sessions cannot start because the `tmux` binary
 * is missing on the machine running bb (tmux sessions are local, not on the
 * remote SSH host). Install steps per package manager, then retry.
 */
function TmuxMissingDialog({
  open,
  mount,
  onClose,
}: {
  open: boolean;
  mount: string;
  onClose: () => void;
}) {
  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <Icon name="AlertCircle" className="size-4 text-amber-500" />
            tmux is not installed
          </DialogTitle>
          <DialogDescription>
            tmux sessions for mount "{mount}" run on the machine running bb, not on the remote
            SSH host. That machine has no <code className="font-mono text-[11px]">tmux</code>{" "}
            binary, so the session could not be created.
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-2 py-1 text-sm">
          <p className="text-muted-foreground">Install tmux on the machine running bb, then try again:</p>
          <div className="space-y-1 rounded-md border border-border/70 bg-muted/30 p-2 font-mono text-[11px]">
            <p><span className="text-muted-foreground">Debian/Ubuntu ·</span> sudo apt install tmux</p>
            <p><span className="text-muted-foreground">Fedora/RHEL ·</span> sudo dnf install tmux</p>
            <p><span className="text-muted-foreground">Arch ·</span> sudo pacman -S tmux</p>
            <p><span className="text-muted-foreground">macOS ·</span> brew install tmux</p>
            <p><span className="text-muted-foreground">Windows/WSL ·</span> install inside the WSL distro</p>
          </div>
          <p className="text-[11px] leading-relaxed text-muted-foreground">
            Verify with <code className="font-mono">tmux -V</code>. You may need to restart bb after
            installing so it picks up the new binary.
          </p>
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={onClose}>
            Close
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
