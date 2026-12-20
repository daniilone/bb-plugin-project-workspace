import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { toast } from "sonner";
import { experimental_usePluginId, useRealtime } from "@get-bb/plugin-sdk/app";
import {
  EMPTY_WORKSPACE_PLUGIN_STATE,
  getWorkspaceExtensionRegistry,
} from "../lib/workspace-extensions";
import {
  EMPTY_WORKSPACE_HIERARCHY,
  WORKSPACE_HIERARCHY_CHANGED,
  WORKSPACE_HIERARCHY_ROUTE,
  workspaceHierarchyResponseSchema,
  workspaceHierarchySchema,
  workspacePluginStateFromHierarchy,
  type HierarchyAction,
  type WorkspaceHierarchy,
  type WorkspaceHierarchyResponse,
} from "../lib/workspace-hierarchy";
import { errorMessage } from "./utils";
import { refreshWorkspaceProjects } from "./workspace-projects";

let revision = 0;
let cachedHierarchy: WorkspaceHierarchy | null = null;
const listeners = new Set<() => void>();

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function snapshot() {
  return revision;
}

export function refreshWorkspaceHierarchy() {
  revision += 1;
  for (const listener of listeners) listener();
}

export function resetWorkspaceHierarchyCache() {
  cachedHierarchy = null;
  getWorkspaceExtensionRegistry().setPluginState(EMPTY_WORKSPACE_PLUGIN_STATE);
  revision += 1;
  for (const listener of listeners) listener();
}

function setSharedHierarchy(next: WorkspaceHierarchy) {
  cachedHierarchy = next;
  getWorkspaceExtensionRegistry().setPluginState(workspacePluginStateFromHierarchy(next, true));
  revision += 1;
  for (const listener of listeners) listener();
}

async function readHierarchyResponse(response: Response): Promise<WorkspaceHierarchyResponse> {
  const data = await response.json().catch(() => null);
  if (!response.ok) {
    const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
      ? data.error
      : `Could not load or update workspace hierarchy (${response.status})`;
    throw new Error(message);
  }
  const parsed = workspaceHierarchyResponseSchema.safeParse(data);
  if (parsed.success) return parsed.data;
  return workspaceHierarchySchema.parse({});
}

export function useWorkspaceHierarchy() {
  const pluginId = experimental_usePluginId();
  const url = `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${WORKSPACE_HIERARCHY_ROUTE}`;
  const currentRevision = useSyncExternalStore(subscribe, snapshot, snapshot);
  const [hierarchy, setHierarchy] = useState<WorkspaceHierarchy>(() => cachedHierarchy ?? EMPTY_WORKSPACE_HIERARCHY);
  const [loaded, setLoaded] = useState(() => cachedHierarchy !== null);
  const [error, setError] = useState<string | null>(null);

  useRealtime(WORKSPACE_HIERARCHY_CHANGED, () => {
    refreshWorkspaceHierarchy();
  });

  useEffect(() => {
    if (cachedHierarchy !== null) {
      setHierarchy(cachedHierarchy);
      setLoaded(true);
    }
    const controller = new AbortController();
    void fetch(url, { signal: controller.signal })
      .then(readHierarchyResponse)
      .then((next) => {
        if (controller.signal.aborted) return;
        const clean: WorkspaceHierarchy = {
          spaces: next.spaces,
          environments: next.environments,
          projectAssignments: next.projectAssignments,
          archivedBackingProjectIds: next.archivedBackingProjectIds,
          scopePluginTabs: next.scopePluginTabs,
          scopeTabOrders: next.scopeTabOrders,
          enabledPlugins: next.enabledPlugins,
          disabledSpacePlugins: next.disabledSpacePlugins,
          disabledBuiltInTabs: next.disabledBuiltInTabs,
          disabledSpaceBuiltInTabs: next.disabledSpaceBuiltInTabs,
        };
        cachedHierarchy = clean;
        getWorkspaceExtensionRegistry().setPluginState(workspacePluginStateFromHierarchy(clean, true));
        setHierarchy(clean);
        setLoaded(true);
        setError(null);
      })
      .catch((cause) => {
        if (!controller.signal.aborted) {
          setError(errorMessage(cause));
          setLoaded(true);
        }
      });
    return () => controller.abort();
  }, [url, currentRevision]);

  const mutate = useCallback(async (action: HierarchyAction): Promise<WorkspaceHierarchyResponse> => {
    const response = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(action),
    });
    const next = await readHierarchyResponse(response);
    const clean: WorkspaceHierarchy = {
      spaces: next.spaces,
      environments: next.environments,
      projectAssignments: next.projectAssignments,
      archivedBackingProjectIds: next.archivedBackingProjectIds,
      scopePluginTabs: next.scopePluginTabs,
      scopeTabOrders: next.scopeTabOrders,
      enabledPlugins: next.enabledPlugins,
      disabledSpacePlugins: next.disabledSpacePlugins,
      disabledBuiltInTabs: next.disabledBuiltInTabs,
      disabledSpaceBuiltInTabs: next.disabledSpaceBuiltInTabs,
    };
    setSharedHierarchy(clean);
    if (
      action.action === "create_space"
      || action.action === "rename_space"
      || action.action === "delete_space"
      || action.action === "create_environment"
      || action.action === "rename_environment"
      || action.action === "delete_environment"
    ) {
      refreshWorkspaceProjects();
    }
    if (next.syncWarnings && next.syncWarnings.length > 0) {
      toast.warning(next.syncWarnings[0]);
    }
    return next;
  }, [url]);

  return {
    hierarchy,
    loaded,
    error,
    refresh: refreshWorkspaceHierarchy,
    mutate,
  };
}
