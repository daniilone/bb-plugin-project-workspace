import { useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Icon } from "@/components/ui/icon";
import type { WorkspaceExtensionScope } from "../lib/workspace-extensions";
import {
  TOGGLEABLE_BUILT_IN_TABS,
  isGlobalBuiltInTabEnabled,
  isGlobalPluginEnabled,
  isSpaceBuiltInTabDisabledOverride,
  isSpacePluginDisabledOverride,
  type ToggleableBuiltInTab,
} from "../lib/workspace-hierarchy";
import { errorMessage } from "./utils";
import { useWorkspaceHierarchy } from "./workspace-hierarchy";
import { useWorkspaceExtensions } from "./workspace-plugin-tab";
import {
  builtInTabMeta,
  environmentThreadsPath,
  projectViewPath,
  spaceSettingsPath,
  WORKSPACE_PATH,
} from "./workspace-route";
import {
  PROJECT_PICKER_PATH,
  readSettingsScopeTarget,
} from "./workspace-state";

const SCOPE_LABELS: Record<WorkspaceExtensionScope, string> = {
  space: "Workspace",
  environment: "Environment",
  project: "Project",
};

export function WorkspaceSettingsSection() {
  const navigate = useBbNavigate();
  const { hierarchy, loaded: hierarchyLoaded, error: hierarchyError, mutate } = useWorkspaceHierarchy();
  const allExtensions = useWorkspaceExtensions();
  const initialTarget = useMemo(() => readSettingsScopeTarget(), []);
  const [savingGlobalId, setSavingGlobalId] = useState<string | null>(null);
  const [savingBuiltInTab, setSavingBuiltInTab] = useState<ToggleableBuiltInTab | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);

  // Combine registered extensions + any globally enabled pluginIds that are not currently loaded.
  const globalPluginList = useMemo(() => {
    const byId = new Map(allExtensions.map((ext) => [ext.pluginId, ext]));
    const ids = new Set<string>([
      ...allExtensions.map((ext) => ext.pluginId),
      ...hierarchy.enabledPlugins,
    ]);
    return Array.from(ids)
      .map((pluginId) => ({
        pluginId,
        extension: byId.get(pluginId) ?? null,
      }))
      .sort((a, b) => (a.extension?.name ?? a.pluginId).localeCompare(b.extension?.name ?? b.pluginId));
  }, [allExtensions, hierarchy.enabledPlugins]);

  const toggleGlobalPlugin = async (pluginId: string, nextEnabled: boolean) => {
    setSavingGlobalId(pluginId);
    setSaveError(null);
    try {
      await mutate({
        action: "set_global_plugin_enabled",
        pluginId,
        enabled: nextEnabled,
      });
    } catch (cause) {
      setSaveError(errorMessage(cause));
    } finally {
      setSavingGlobalId(null);
    }
  };

  const toggleGlobalBuiltInTab = async (tab: ToggleableBuiltInTab, nextEnabled: boolean) => {
    setSavingBuiltInTab(tab);
    setSaveError(null);
    try {
      await mutate({
        action: "set_global_builtin_tab_enabled",
        tab,
        enabled: nextEnabled,
      });
    } catch (cause) {
      setSaveError(errorMessage(cause));
    } finally {
      setSavingBuiltInTab(null);
    }
  };

  const openWorkspace = () => {
    if (initialTarget?.kind === "space" && hierarchy.spaces.some((s) => s.id === initialTarget.id)) {
      navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceSettingsPath(initialTarget.id) });
      return;
    }
    if (initialTarget?.kind === "environment" && hierarchy.environments.some((e) => e.id === initialTarget.id)) {
      navigate.toPluginPanel(WORKSPACE_PATH, { subPath: environmentThreadsPath(initialTarget.id) });
      return;
    }
    if (initialTarget?.kind === "project") {
      navigate.toPluginPanel(WORKSPACE_PATH, { subPath: projectViewPath(initialTarget.id, "threads") });
      return;
    }
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH });
  };

  return (
    <div className="space-y-6">
      {(hierarchyError || saveError) && (
        <p role="alert" className="text-xs text-destructive">{saveError ?? hierarchyError}</p>
      )}

      <section className="rounded-lg border border-border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">Built-in tabs for all workspaces</h4>
            <p className="text-xs text-muted-foreground">
              Enable or disable built-in project tabs across all workspaces. Individual workspaces can still turn off enabled tabs in their own Settings tab — those overrides are remembered if you disable and re-enable a tab globally.
            </p>
          </div>
          <Button type="button" variant="outline" size="sm" onClick={openWorkspace}>
            Open in Workspace
          </Button>
        </div>

        {!hierarchyLoaded ? (
          <p className="text-xs text-muted-foreground">Loading workspace settings…</p>
        ) : (
          <div className="space-y-2">
            {TOGGLEABLE_BUILT_IN_TABS.map((tab) => {
              const meta = builtInTabMeta[tab];
              const enabled = isGlobalBuiltInTabEnabled(hierarchy, tab);
              const busy = savingBuiltInTab === tab;
              const disabledInCount = hierarchy.spaces.filter((space) =>
                isSpaceBuiltInTabDisabledOverride(hierarchy, space.id, tab),
              ).length;
              return (
                <label
                  key={tab}
                  className="flex cursor-pointer items-start gap-3 rounded-md border border-border bg-background/60 p-3 text-sm hover:bg-accent/40"
                >
                  <Checkbox
                    checked={enabled}
                    disabled={savingBuiltInTab !== null}
                    onCheckedChange={() => void toggleGlobalBuiltInTab(tab, !enabled)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium">
                      <Icon name={meta.icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="truncate">{meta.title}</span>
                      {busy ? <span className="text-[11px] font-normal text-muted-foreground">Saving…</span> : null}
                      {enabled && disabledInCount > 0 ? (
                        <span className="ml-auto shrink-0 text-[11px] font-normal text-muted-foreground">
                          Off in {disabledInCount} {disabledInCount === 1 ? "workspace" : "workspaces"}
                        </span>
                      ) : null}
                    </div>
                    <p className="mt-0.5 text-xs text-muted-foreground">{meta.description}</p>
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </section>

      <section className="rounded-lg border border-border bg-card p-4 space-y-4">
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div>
            <h4 className="text-sm font-medium">Plugins for all workspaces</h4>
            <p className="text-xs text-muted-foreground">
              Enable a plugin here to turn it on across all workspaces, their environments, and their projects. Individual workspaces can still turn it off in their own Settings tab — those overrides are remembered if you disable and re-enable the plugin globally.
            </p>
          </div>
        </div>

        {!hierarchyLoaded ? (
          <p className="text-xs text-muted-foreground">Loading workspace settings…</p>
        ) : globalPluginList.length === 0 ? (
          <div className="rounded-md border border-dashed border-border p-3 text-xs text-muted-foreground">
            <p className="font-medium text-foreground">No external plugins registered yet</p>
            <p className="mt-1">
              Install a BB plugin that registers with Project Workspace, then enable it here.
            </p>
          </div>
        ) : (
          <div className="space-y-2">
            {globalPluginList.map(({ pluginId, extension }) => {
              const enabled = isGlobalPluginEnabled(hierarchy, pluginId);
              const busy = savingGlobalId === pluginId;
              const disabledInCount = hierarchy.spaces.filter((space) =>
                isSpacePluginDisabledOverride(hierarchy, space.id, pluginId),
              ).length;
              return (
                <label
                  key={pluginId}
                  className="flex cursor-pointer items-start gap-3 rounded-md border border-border bg-background/60 p-3 text-sm hover:bg-accent/40"
                >
                  <Checkbox
                    checked={enabled}
                    disabled={savingGlobalId !== null}
                    onCheckedChange={() => void toggleGlobalPlugin(pluginId, !enabled)}
                    className="mt-0.5"
                  />
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5 font-medium">
                      <span className="truncate">{extension?.name ?? pluginId}</span>
                      {extension && extension.name !== pluginId ? (
                        <span className="font-mono text-[11px] font-normal text-muted-foreground">({pluginId})</span>
                      ) : null}
                      {!extension ? (
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">Not loaded</span>
                      ) : null}
                      {busy ? <span className="text-[11px] font-normal text-muted-foreground">Saving…</span> : null}
                      {enabled && disabledInCount > 0 ? (
                        <span className="ml-auto shrink-0 text-[11px] font-normal text-muted-foreground">
                          Off in {disabledInCount} {disabledInCount === 1 ? "workspace" : "workspaces"}
                        </span>
                      ) : null}
                    </div>
                    {extension?.description ? (
                      <p className="mt-0.5 text-xs text-muted-foreground">{extension.description}</p>
                    ) : null}
                    {extension && extension.tabs.length > 0 ? (
                      <p className="mt-1 text-[11px] text-muted-foreground">
                        Tabs: {extension.tabs.map((tab) => `${tab.title} (${tab.scopes.map((s) => SCOPE_LABELS[s]).join(", ")})`).join(" · ")}
                      </p>
                    ) : null}
                  </div>
                </label>
              );
            })}
          </div>
        )}
      </section>
    </div>
  );
}
