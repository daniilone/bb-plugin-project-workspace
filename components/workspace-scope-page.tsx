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
  TOGGLEABLE_BUILT_IN_TABS,
  environmentsForSpace,
  isGlobalBuiltInTabEnabled,
  isGlobalPluginEnabled,
  isSpaceBuiltInTabEnabled,
  isSpacePluginEnabled,
  projectIdsForEnvironment,
  projectIdsForSpace,
  sortTabsByOrder,
  tabOrderForScope,
  type HierarchyAction,
  type ToggleableBuiltInTab,
  type WorkspaceHierarchy,
  type WorkspaceTabOrderKey,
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
  builtInTabMeta,
  environmentPluginTabPath,
  environmentThreadsPath,
  spacePluginTabPath,
  spaceSettingsPath,
  spaceThreadsPath,
  WORKSPACE_PATH,
  workspaceViews,
  type SpaceSettingsTab,
  type WorkspaceScopeRoute,
} from "./workspace-route";
import { PROJECT_PICKER_PATH, rememberSettingsScopeTarget } from "./workspace-state";
import { WorkspaceTabOrderDialog, type SortableWorkspaceTab } from "./workspace-tab-order-dialog";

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
  const [tabOrderDialogOpen, setTabOrderDialogOpen] = useState(false);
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
  const defaultScopeTabs: SortableWorkspaceTab[] = [
    {
      key: "threads",
      title: workspaceViews.threads.title,
      icon: workspaceViews.threads.icon,
    },
    ...enabledPluginTabs.flatMap((tabKey): SortableWorkspaceTab[] => {
      const parsed = parseWorkspacePluginTabKey(tabKey);
      if (!parsed) return [];
      const registered = registeredTabByKey.get(tabKey);
      return [{
        key: tabKey as WorkspaceTabOrderKey,
        title: registered?.title ?? parsed.tabId,
        icon: registered?.icon,
        badge: parsed.pluginId,
      }];
    }),
    ...(route.kind === "space"
      ? [{
          key: "settings" as const,
          title: "Settings",
          icon: "Settings",
        }]
      : []),
  ];
  const savedTabOrder = tabOrderForScope(hierarchy, route.kind, scopeId);
  const orderedScopeTabs = sortTabsByOrder(defaultScopeTabs, savedTabOrder);
  const activePluginTabKey = route.pluginTab
    ? formatWorkspacePluginTabKey(route.pluginTab.pluginId, route.pluginTab.tabId)
    : null;
  const isSettingsView = route.kind === "space" && route.view === "settings";
  const activeSettingsTab: SpaceSettingsTab = route.settingsTab ?? "general";
  const isThreadsView = activePluginTabKey === null && !isSettingsView;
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
                {envCount > 0 ? `${envCount} ${envCount === 1 ? "environment" : "environments"} · ` : ""}
                {childProjectIds.length} {childProjectIds.length === 1 ? "project" : "projects"}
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
          {orderedScopeTabs.map((tab) => {
            if (tab.key === "threads") {
              return (
                <Button
                  key={tab.key}
                  variant={isThreadsView ? "secondary" : "ghost"}
                  aria-pressed={isThreadsView}
                  size="sm"
                  className="h-9 shrink-0 gap-1.5 px-2 text-xs @3xl:h-7 @3xl:px-3"
                  onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: threadsPath })}
                >
                  <Icon name={workspaceViews.threads.icon} className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>{workspaceViews.threads.title}</span>
                </Button>
              );
            }
            if (tab.key === "settings" && route.kind === "space") {
              return (
                <Button
                  key={tab.key}
                  variant={isSettingsView ? "secondary" : "ghost"}
                  aria-pressed={isSettingsView}
                  size="sm"
                  className="h-9 shrink-0 gap-1.5 px-2 text-xs @3xl:h-7 @3xl:px-3"
                  onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceSettingsPath(space!.id) })}
                >
                  <Icon name="Settings" className="size-3.5 shrink-0" aria-hidden="true" />
                  <span>Settings</span>
                </Button>
              );
            }
            const parsed = parseWorkspacePluginTabKey(tab.key);
            if (!parsed) return null;
            const registered = registeredTabByKey.get(tab.key);
            const active = activePluginTabKey === tab.key;
            const targetPath = route.kind === "space"
              ? spacePluginTabPath(scopeId, parsed.pluginId, parsed.tabId)
              : environmentPluginTabPath(scopeId, parsed.pluginId, parsed.tabId);
            return (
              <Button
                key={tab.key}
                variant={active ? "secondary" : "ghost"}
                aria-pressed={active}
                size="sm"
                className="h-9 shrink-0 gap-1.5 px-2 text-xs @3xl:h-7 @3xl:px-3"
                title={registered ? `${registered.title} (${parsed.pluginId})` : `${tab.key} (unavailable)`}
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
          <Button
            type="button"
            variant="ghost"
            size="sm"
            aria-label="Sort tabs"
            title="Sort tabs"
            className="h-9 w-9 shrink-0 p-0 text-muted-foreground hover:text-foreground @3xl:h-7 @3xl:w-7"
            onClick={() => setTabOrderDialogOpen(true)}
          >
            <Icon name="Settings" className="size-3.5 shrink-0" aria-hidden="true" />
          </Button>
        </nav>
      </header>
      {isSettingsView ? (
        <SpaceSettingsPanel
          spaceId={space!.id}
          spaceName={space!.name}
          activeTab={activeSettingsTab}
          hierarchy={hierarchy}
          extensions={allExtensions}
          onSelectTab={(tab) => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceSettingsPath(space!.id, tab) })}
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
                onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceSettingsPath(space!.id, "plugins") })}
              >
                Open workspace settings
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
      {tabOrderDialogOpen ? (
        <WorkspaceTabOrderDialog
          scopeKind={route.kind}
          scopeName={scopeName}
          tabs={orderedScopeTabs}
          defaultOrder={defaultScopeTabs.map((tab) => tab.key)}
          hasCustomOrder={savedTabOrder.length > 0}
          onSave={async (tabOrder) => {
            await onMutate({
              action: "set_scope_tab_order",
              scopeKind: route.kind,
              scopeId,
              tabOrder,
            });
          }}
          onClose={() => setTabOrderDialogOpen(false)}
        />
      ) : null}
    </main>
  );
}

function SpaceSettingsPanel({
  spaceId,
  spaceName,
  activeTab,
  hierarchy,
  extensions,
  onSelectTab,
  onMutate,
  onOpenSettings,
}: {
  spaceId: string;
  spaceName: string;
  activeTab: SpaceSettingsTab;
  hierarchy: WorkspaceHierarchy;
  extensions: ReturnType<typeof useWorkspaceExtensions>;
  onSelectTab: (tab: SpaceSettingsTab) => void;
  onMutate: (action: HierarchyAction) => Promise<unknown>;
  onOpenSettings: () => void;
}) {
  return (
    <div className="min-h-0 flex-1 overflow-auto p-4 md:p-6">
      <div className="mx-auto max-w-2xl space-y-5">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h2 className="text-base font-semibold">Settings for {spaceName}</h2>
            <p className="text-xs text-muted-foreground">
              Changes here apply to this entire workspace, including its environments and projects.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={onOpenSettings}>
            Global plugin settings
          </Button>
        </div>

        <div role="tablist" aria-label="Workspace settings tabs" className="flex items-center gap-1 border-b border-border pb-2">
          <Button
            type="button"
            role="tab"
            aria-selected={activeTab === "general"}
            variant={activeTab === "general" ? "secondary" : "ghost"}
            size="sm"
            className="h-8 gap-1.5 px-3 text-xs"
            onClick={() => onSelectTab("general")}
          >
            <Icon name="Settings" className="size-3.5 shrink-0" aria-hidden="true" />
            <span>General</span>
          </Button>
          <Button
            type="button"
            role="tab"
            aria-selected={activeTab === "plugins"}
            variant={activeTab === "plugins" ? "secondary" : "ghost"}
            size="sm"
            className="h-8 gap-1.5 px-3 text-xs"
            onClick={() => onSelectTab("plugins")}
          >
            <Icon name="Blocks" className="size-3.5 shrink-0" aria-hidden="true" />
            <span>Plugins</span>
          </Button>
        </div>

        {activeTab === "general" ? (
          <SpaceGeneralSettingsTab
            spaceId={spaceId}
            hierarchy={hierarchy}
            onMutate={onMutate}
          />
        ) : (
          <SpacePluginsSettingsTab
            spaceId={spaceId}
            hierarchy={hierarchy}
            extensions={extensions}
            onMutate={onMutate}
            onOpenSettings={onOpenSettings}
          />
        )}
      </div>
    </div>
  );
}

function SpaceGeneralSettingsTab({
  spaceId,
  hierarchy,
  onMutate,
}: {
  spaceId: string;
  hierarchy: WorkspaceHierarchy;
  onMutate: (action: HierarchyAction) => Promise<unknown>;
}) {
  const [savingTab, setSavingTab] = useState<ToggleableBuiltInTab | null>(null);
  const [error, setError] = useState<string | null>(null);

  const toggleTab = async (tab: ToggleableBuiltInTab, nextEnabled: boolean) => {
    setSavingTab(tab);
    setError(null);
    try {
      await onMutate({
        action: "set_space_builtin_tab_enabled",
        spaceId,
        tab,
        enabled: nextEnabled,
      });
    } catch (cause) {
      setError(errorMessage(cause));
    } finally {
      setSavingTab(null);
    }
  };

  return (
    <div role="tabpanel" className="space-y-4">
      <div>
        <h3 className="text-sm font-medium">Built-in project tabs</h3>
        <p className="text-xs text-muted-foreground">
          Turn off built-in tabs you do not need for projects in this workspace. Threads is always enabled.
        </p>
      </div>

      {error !== null && <p role="alert" className="text-xs text-destructive">{error}</p>}

      <div className="space-y-2">
        {TOGGLEABLE_BUILT_IN_TABS.map((tab) => {
          const meta = builtInTabMeta[tab];
          const globallyEnabled = isGlobalBuiltInTabEnabled(hierarchy, tab);
          const enabled = isSpaceBuiltInTabEnabled(hierarchy, spaceId, tab);
          const busy = savingTab === tab;
          return (
            <label
              key={tab}
              className={
                globallyEnabled
                  ? "flex cursor-pointer items-start gap-3 rounded-lg border border-border bg-card p-3.5 text-sm hover:bg-accent/40"
                  : "flex cursor-not-allowed items-start gap-3 rounded-lg border border-border/70 bg-muted/30 p-3.5 text-sm opacity-75"
              }
            >
              <Checkbox
                checked={enabled}
                disabled={!globallyEnabled || savingTab !== null}
                onCheckedChange={() => void toggleTab(tab, !enabled)}
                className="mt-0.5"
              />
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-2 font-medium">
                  <Icon name={meta.icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                  <span className="truncate">{meta.title}</span>
                  {!globallyEnabled ? (
                    <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">
                      Disabled globally
                    </span>
                  ) : null}
                  {busy ? <span className="text-[11px] font-normal text-muted-foreground">Saving…</span> : null}
                </div>
                <p className="mt-0.5 text-xs text-muted-foreground">
                  {globallyEnabled
                    ? meta.description
                    : `${meta.description} Enable it in global plugin settings to turn it on here.`}
                </p>
              </div>
            </label>
          );
        })}
      </div>
    </div>
  );
}

function SpacePluginsSettingsTab({
  spaceId,
  hierarchy,
  extensions,
  onMutate,
  onOpenSettings,
}: {
  spaceId: string;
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
    <div role="tabpanel" className="space-y-4">
      <div>
        <h3 className="text-sm font-medium">External plugins</h3>
        <p className="text-xs text-muted-foreground">
          Only plugins enabled globally in Project Workspace appear here. You can disable any of them for this workspace individually.
        </p>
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
  );
}
