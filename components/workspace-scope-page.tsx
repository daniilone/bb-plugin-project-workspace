import { useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import {
  formatWorkspacePluginTabKey,
  parseWorkspacePluginTabKey,
  type WorkspaceTabContext,
} from "../lib/workspace-extensions";
import {
  environmentsForSpace,
  isGlobalPluginEnabled,
  isSpacePluginEnabled,
  projectIdsForEnvironment,
  projectIdsForSpace,
  type HierarchyAction,
  type WorkspaceHierarchy,
} from "../lib/workspace-hierarchy";
import { EmptyState, LoadingState } from "./empty-state";
import { ProjectThreads } from "./project-threads";
import { errorMessage } from "./utils";
import {
  useWorkspaceExtensions,
  useWorkspaceExtensionTabs,
  WorkspacePluginTabHost,
} from "./workspace-plugin-tab";
import type { WorkspaceProject } from "./workspace-projects";
import {
  environmentPluginTabPath,
  environmentThreadsPath,
  spacePluginsPath,
  spacePluginTabPath,
  spaceThreadsPath,
  WORKSPACE_PATH,
  type WorkspaceScopeRoute,
} from "./workspace-route";
import { PROJECT_PICKER_PATH, rememberSettingsScopeTarget } from "./workspace-state";

export function WorkspaceScopePage({
  route,
  hierarchy,
  hierarchyLoaded,
  projects,
  onMutate,
}: {
  route: WorkspaceScopeRoute;
  hierarchy: WorkspaceHierarchy;
  hierarchyLoaded: boolean;
  projects: WorkspaceProject[] | null;
  onMutate: (action: HierarchyAction) => Promise<unknown>;
}) {
  const navigate = useBbNavigate();
  const [syncing, setSyncing] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);
  const registeredTabs = useWorkspaceExtensionTabs(route.kind);
  const allExtensions = useWorkspaceExtensions();
  const registeredTabByKey = useMemo(
    () => new Map(registeredTabs.map((tab) => [tab.key, tab])),
    [registeredTabs],
  );

  if (!hierarchyLoaded) {
    return <LoadingState label="Loading workspace…" />;
  }

  const space = route.kind === "space"
    ? hierarchy.spaces.find((item) => item.id === route.id)
    : (() => {
        const env = hierarchy.environments.find((item) => item.id === route.id);
        return env ? hierarchy.spaces.find((item) => item.id === env.spaceId) : undefined;
      })();
  const environment = route.kind === "environment"
    ? hierarchy.environments.find((item) => item.id === route.id)
    : undefined;

  if (route.kind === "space" && !space) {
    return (
      <main className="h-full overflow-auto p-6">
        <EmptyState
          icon="FolderOpen"
          title="Workspace not found"
          description="This workspace may have been removed."
          action={
            <Button variant="outline" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true })}>
              Back to overview
            </Button>
          }
        />
      </main>
    );
  }

  if (route.kind === "environment" && !environment) {
    return (
      <main className="h-full overflow-auto p-6">
        <EmptyState
          icon="FolderOpen"
          title="Environment not found"
          description="This environment may have been removed."
          action={
            <Button variant="outline" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true })}>
              Back to overview
            </Button>
          }
        />
      </main>
    );
  }

  const backingProjectId = route.kind === "space" ? space!.backingProjectId : environment!.backingProjectId;
  const scopeId = route.kind === "space" ? space!.id : environment!.id;
  const scopeName = route.kind === "space" ? space!.name : environment!.name;
  const routeBase = route.kind === "space" ? `space/${space!.id}` : `environment/${environment!.id}`;
  const parentSpaceId = space?.id ?? null;
  const isPluginActiveHere = (pluginId: string) => (
    parentSpaceId !== null
      ? isSpacePluginEnabled(hierarchy, parentSpaceId, pluginId)
      : isGlobalPluginEnabled(hierarchy, pluginId)
  );
  const enabledPluginTabs = registeredTabs
    .filter((tab) => isPluginActiveHere(tab.pluginId))
    .map((tab) => tab.key);
  const activePluginTabKey = route.pluginTab
    ? formatWorkspacePluginTabKey(route.pluginTab.pluginId, route.pluginTab.tabId)
    : null;
  const isPluginsView = route.kind === "space" && route.view === "plugins";
  const isThreadsView = activePluginTabKey === null && !isPluginsView;
  const threadsPath = route.kind === "space"
    ? spaceThreadsPath(space!.id)
    : environmentThreadsPath(environment!.id);
  const activeSpacePluginDisabled = route.pluginTab !== undefined && !isPluginActiveHere(route.pluginTab.pluginId);
  const tabContext: WorkspaceTabContext = {
    scopeKind: route.kind,
    scopeId,
    scopeName,
    projectId: null,
    backingProjectId,
    spaceId: space?.id ?? null,
    environmentId: environment?.id ?? null,
  };
  const childProjectIds = route.kind === "space"
    ? projectIdsForSpace(hierarchy, space!.id)
    : projectIdsForEnvironment(hierarchy, environment!.id);
  const childProjectNames = childProjectIds
    .map((id) => projects?.find((project) => project.id === id)?.name)
    .filter((name): name is string => Boolean(name));
  const envCount = route.kind === "space" ? environmentsForSpace(hierarchy, space!.id).length : 0;

  const syncFolders = async () => {
    setSyncing(true);
    setSyncError(null);
    try {
      await onMutate(
        route.kind === "space"
          ? { action: "sync_folders", spaceId: space!.id }
          : { action: "sync_folders", environmentId: environment!.id },
      );
    } catch (cause) {
      setSyncError(errorMessage(cause));
    } finally {
      setSyncing(false);
    }
  };

  return (
    <main className="flex h-full min-h-0 min-w-0 flex-col @container">
      <header className="shrink-0 border-b border-border px-4 py-2 @3xl:py-3">
        <div className="flex flex-wrap items-center gap-2">
          <div className="mr-auto min-w-0">
            <div className="flex flex-wrap items-center gap-1.5 text-xs text-muted-foreground">
              <span>{route.kind === "space" ? "Workspace" : "Environment"}</span>
              {route.kind === "environment" && space && (
                <>
                  <span aria-hidden="true">/</span>
                  <button
                    type="button"
                    className="truncate hover:text-foreground hover:underline"
                    onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceThreadsPath(space.id) })}
                  >
                    {space.name}
                  </button>
                </>
              )}
            </div>
            <h1 className="min-w-0 truncate text-lg font-semibold" title={route.kind === "space" ? space!.name : environment!.name}>
              {route.kind === "space" ? space!.name : environment!.name}
            </h1>
          </div>
          <div className="flex items-center gap-2 text-xs text-muted-foreground">
            {route.kind === "space" ? (
              <span>
                {envCount} {envCount === 1 ? "environment" : "environments"} · {childProjectIds.length} {childProjectIds.length === 1 ? "project" : "projects"}
              </span>
            ) : (
              <span title={childProjectNames.join(", ") || undefined}>
                {childProjectIds.length} {childProjectIds.length === 1 ? "project" : "projects"}
                {childProjectNames.length > 0 ? `: ${childProjectNames.slice(0, 3).join(", ")}${childProjectNames.length > 3 ? "…" : ""}` : ""}
              </span>
            )}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2 text-xs"
              disabled={syncing}
              title="Synchronize nested project folders for threads in this scope"
              onClick={() => void syncFolders()}
            >
              <Icon name="RefreshCw" className={syncing ? "size-3.5 animate-spin" : "size-3.5"} aria-hidden="true" />
              <span>Sync folders</span>
            </Button>
          </div>
        </div>
        {syncError !== null && <p role="alert" className="mt-1 text-xs text-destructive">{syncError}</p>}
        <nav aria-label="Workspace sections" className="mt-1 flex items-center gap-1 overflow-x-auto p-1 @3xl:mt-2 @3xl:flex-wrap @3xl:p-0">
          <Button
            variant={isThreadsView ? "secondary" : "ghost"}
            aria-pressed={isThreadsView}
            size="sm"
            className="h-9 shrink-0 px-2 text-xs @3xl:h-7 @3xl:px-3"
            onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: threadsPath })}
          >
            Threads
          </Button>
          {enabledPluginTabs.map((tabKey) => {
            const parsed = parseWorkspacePluginTabKey(tabKey);
            if (!parsed) return null;
            const registered = registeredTabByKey.get(tabKey);
            const active = activePluginTabKey === tabKey;
            const targetPath = route.kind === "space"
              ? spacePluginTabPath(scopeId, parsed.pluginId, parsed.tabId)
              : environmentPluginTabPath(scopeId, parsed.pluginId, parsed.tabId);
            return (
              <Button
                key={tabKey}
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                size="sm"
                className="h-9 shrink-0 gap-1.5 px-2 text-xs @3xl:h-7 @3xl:px-3"
                title={registered ? `${registered.title} (${parsed.pluginId})` : `${tabKey} (unavailable)`}
                onClick={(event) => {
                  event.currentTarget.scrollIntoView?.({ block: "nearest", inline: "nearest" });
                  navigate.toPluginPanel(WORKSPACE_PATH, { subPath: targetPath });
                }}
              >
                {registered?.icon ? <Icon name={registered.icon} className="size-3.5 shrink-0" aria-hidden="true" /> : null}
                <span>{registered?.title ?? parsed.tabId}</span>
              </Button>
            );
          })}
          {route.kind === "space" ? (
            <Button
              variant={isPluginsView ? "secondary" : "ghost"}
              aria-pressed={isPluginsView}
              size="sm"
              className="h-9 shrink-0 px-2 text-xs @3xl:h-7 @3xl:px-3"
              onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spacePluginsPath(space!.id) })}
            >
              Plugins
            </Button>
          ) : null}
        </nav>
      </header>
      {isPluginsView ? (
        <SpacePluginsPanel
          spaceId={space!.id}
          spaceName={space!.name}
          hierarchy={hierarchy}
          extensions={allExtensions}
          onMutate={onMutate}
          onOpenSettings={() => {
            rememberSettingsScopeTarget({ kind: "space", id: space!.id });
            navigate.experimental_toSettings();
          }}
        />
      ) : activeSpacePluginDisabled ? (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
          <EmptyState
            icon="Blocks"
            title="Plugin disabled in this workspace"
            description={`Plugin “${route.pluginTab!.pluginId}” is disabled for workspace “${space!.name}” or disabled globally in Project Workspace settings.`}
            action={(
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spacePluginsPath(space!.id) })}
              >
                Open workspace plugins
              </Button>
            )}
          />
        </div>
      ) : activePluginTabKey !== null ? (
        <WorkspacePluginTabHost tabKey={activePluginTabKey} context={tabContext} />
      ) : (
        <ProjectThreads
          key={`${backingProjectId}:${route.threadId ?? ""}`}
          projectId={backingProjectId}
          initialThread={route.threadId}
          routeBase={routeBase}
        />
      )}
    </main>
  );
}

function SpacePluginsPanel({
  spaceId,
  spaceName,
  hierarchy,
  extensions,
  onMutate,
  onOpenSettings,
}: {
  spaceId: string;
  spaceName: string;
  hierarchy: WorkspaceHierarchy;
  extensions: ReturnType<typeof useWorkspaceExtensions>;
  onMutate: (action: HierarchyAction) => Promise<unknown>;
  onOpenSettings: () => void;
}) {
  const [savingPluginId, setSavingPluginId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const extensionByPluginId = useMemo(
    () => new Map(extensions.map((ext) => [ext.pluginId, ext])),
    [extensions],
  );

  const globallyEnabledPluginIds = hierarchy.enabledPlugins;

  const toggle = async (pluginId: string, nextEnabled: boolean) => {
    setSavingPluginId(pluginId);
    setError(null);
    try {
      await onMutate({
        action: "set_space_plugin_enabled",
        spaceId,
        pluginId,
        enabled: nextEnabled,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSavingPluginId(null);
    }
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-2xl space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Plugins in {spaceName}</h2>
            <p className="text-xs text-muted-foreground">
              Only plugins enabled globally in Project Workspace appear here. You can disable any of them for this workspace individually.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onOpenSettings}>
            Workspace settings
          </Button>
        </div>

        {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}

        {globallyEnabledPluginIds.length === 0 ? (
          <EmptyState
            icon="Blocks"
            title="No plugins enabled"
            description="Enable plugins globally in Project Workspace settings to make them available across workspaces."
            action={(
              <Button type="button" variant="outline" size="sm" onClick={onOpenSettings}>
                Open Project Workspace settings
              </Button>
            )}
          />
        ) : (
          <div className="space-y-2">
            {globallyEnabledPluginIds.map((pluginId) => {
              const ext = extensionByPluginId.get(pluginId);
              const enabled = isSpacePluginEnabled(hierarchy, spaceId, pluginId);
              const busy = savingPluginId === pluginId;
              const spaceTabs = ext?.tabs.filter((tab) => tab.scopes.includes("space")) ?? [];
              return (
                <label
                  key={pluginId}
                  className="flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3.5 text-sm hover:bg-accent/40"
                >
                  <Checkbox
                    checked={enabled}
                    disabled={savingPluginId !== null}
                    onCheckedChange={() => void toggle(pluginId, !enabled)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2 font-medium">
                      <span className="truncate">{ext?.name ?? pluginId}</span>
                      {ext && ext.name !== pluginId ? (
                        <span className="font-mono text-[11px] font-normal text-muted-foreground">{pluginId}</span>
                      ) : null}
                      {!ext ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">Not loaded</span>
                      ) : null}
                      {busy ? <span className="text-[11px] font-normal text-muted-foreground">Saving…</span> : null}
                    </div>
                    {ext?.description ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">{ext.description}</p>
                    ) : null}
                    {spaceTabs.length > 0 ? (
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        Tabs: {spaceTabs.map((t) => t.title).join(", ")}
                      </p>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
