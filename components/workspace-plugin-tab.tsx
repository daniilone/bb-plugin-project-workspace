import { Component, useEffect, useMemo, useState, useSyncExternalStore, type ErrorInfo, type ReactNode } from "react";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Icon } from "@/components/ui/icon";
import {
  getWorkspaceExtensionRegistry,
  parseWorkspacePluginTabKey,
  type RegisteredWorkspaceExtension,
  type RegisteredWorkspaceTab,
  type WorkspaceExtensionScope,
  type WorkspaceTabContext,
} from "../lib/workspace-extensions";
import { EmptyState } from "./empty-state";
import { errorMessage } from "./utils";

function subscribeRegistry(listener: () => void) {
  return getWorkspaceExtensionRegistry().subscribe(listener);
}

function registrySnapshot() {
  return getWorkspaceExtensionRegistry().getSnapshot();
}

function extensionsSnapshot() {
  return getWorkspaceExtensionRegistry().getExtensionsSnapshot();
}

export function useWorkspaceExtensions(): readonly RegisteredWorkspaceExtension[] {
  return useSyncExternalStore(subscribeRegistry, extensionsSnapshot, extensionsSnapshot);
}

export function useWorkspaceExtensionTabs(scope?: WorkspaceExtensionScope): readonly RegisteredWorkspaceTab[] {
  const all = useSyncExternalStore(subscribeRegistry, registrySnapshot, registrySnapshot);
  return useMemo(
    () => (scope ? all.filter((tab) => tab.scopes.includes(scope)) : all),
    [all, scope],
  );
}

type ErrorBoundaryProps = {
  pluginId: string;
  tabTitle: string;
  children: ReactNode;
};

type ErrorBoundaryState = {
  error: Error | null;
  retryCount: number;
};

class WorkspacePluginErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null, retryCount: 0 };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo) {
    // Error is rendered inside the isolated tab boundary; core workspace stays unaffected.
  }

  override render() {
    if (this.state.error !== null) {
      return (
        <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
          <EmptyState
            icon="AlertTriangle"
            title={`Plugin tab “${this.props.tabTitle}” crashed`}
            description={`${this.props.pluginId}: ${this.state.error.message || "Unexpected render error"}`}
            action={(
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => this.setState((prev) => ({ error: null, retryCount: prev.retryCount + 1 }))}
              >
                Retry
              </Button>
            )}
          />
        </div>
      );
    }
    return <div key={this.state.retryCount} className="flex min-h-0 min-w-0 flex-1 flex-col">{this.props.children}</div>;
  }
}

export function WorkspacePluginTabHost({
  tabKey,
  context,
}: {
  tabKey: string;
  context: WorkspaceTabContext;
}) {
  const tabs = useWorkspaceExtensionTabs();
  const tab = useMemo(() => tabs.find((item) => item.key === tabKey), [tabs, tabKey]);

  if (!tab) {
    const parsed = parseWorkspacePluginTabKey(tabKey);
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
        <EmptyState
          icon="Blocks"
          title="Plugin tab unavailable"
          description={
            parsed
              ? `Plugin “${parsed.pluginId}” is not currently loaded or did not register tab “${parsed.tabId}”.`
              : `Tab “${tabKey}” is not currently registered.`
          }
        />
      </div>
    );
  }

  if (!tab.scopes.includes(context.scopeKind)) {
    return (
      <div className="flex min-h-0 flex-1 flex-col overflow-auto p-6">
        <EmptyState
          icon="Blocks"
          title={`“${tab.title}” is not available on this level`}
          description={`This plugin tab only supports: ${tab.scopes.join(", ")}.`}
        />
      </div>
    );
  }

  const PluginComponent = tab.component;

  return (
    <div
      key={`${tab.key}:${tab.registrationId}`}
      data-bb-plugin={tab.pluginId}
      data-bb-plugin-root=""
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <WorkspacePluginErrorBoundary pluginId={tab.pluginId} tabTitle={tab.title}>
        <PluginComponent {...context} />
      </WorkspacePluginErrorBoundary>
    </div>
  );
}

const SCOPE_LABELS: Record<WorkspaceExtensionScope, string> = {
  space: "workspace",
  environment: "environment",
  project: "project",
};

export function WorkspacePluginTabsDialog({
  scopeKind,
  scopeName,
  enabledTabKeys,
  onSave,
  onClose,
}: {
  scopeKind: WorkspaceExtensionScope;
  scopeName: string;
  enabledTabKeys: readonly string[];
  onSave: (tabKeys: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const availableTabs = useWorkspaceExtensionTabs(scopeKind);
  const [selected, setSelected] = useState<Set<string>>(() => new Set(enabledTabKeys));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setSelected(new Set(enabledTabKeys));
  }, [enabledTabKeys]);

  const availableKeySet = useMemo(() => new Set(availableTabs.map((tab) => tab.key)), [availableTabs]);
  const unavailableEnabledKeys = useMemo(
    () => enabledTabKeys.filter((key) => !availableKeySet.has(key)),
    [enabledTabKeys, availableKeySet],
  );

  const toggle = (key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  };

  const handleSave = async () => {
    setSaving(true);
    setError(null);
    try {
      // Preserve existing order for already-enabled keys, append newly enabled keys in catalog order.
      const ordered: string[] = [];
      for (const key of enabledTabKeys) {
        if (selected.has(key) && !ordered.includes(key)) ordered.push(key);
      }
      for (const tab of availableTabs) {
        if (selected.has(tab.key) && !ordered.includes(tab.key)) ordered.push(tab.key);
      }
      await onSave(ordered);
      onClose();
    } catch (cause) {
      setError(errorMessage(cause));
      setSaving(false);
    }
  };

  return (
    <Dialog open onOpenChange={(open) => { if (!open && !saving) onClose(); }}>
      <DialogContent className="max-w-md">
        <DialogHeader>
          <DialogTitle>Plugin tabs</DialogTitle>
          <DialogDescription>
            Choose which installed plugin tabs appear in {SCOPE_LABELS[scopeKind]} “{scopeName}”.
          </DialogDescription>
        </DialogHeader>

        <div className="max-h-80 space-y-2 overflow-y-auto py-1">
          {availableTabs.length === 0 && unavailableEnabledKeys.length === 0 ? (
            <div className="rounded-md border border-dashed border-border p-4 text-sm text-muted-foreground">
              <p className="font-medium text-foreground">No plugin tabs registered yet</p>
              <p className="mt-1 text-xs">
                External BB plugins can register isolated tabs for workspaces, environments, and projects using the Project Workspace extension registry.
              </p>
            </div>
          ) : (
            <>
              {availableTabs.map((tab) => {
                const checked = selected.has(tab.key);
                return (
                  <label
                    key={tab.key}
                    className="flex cursor-pointer items-start gap-3 rounded-md border border-border bg-card/50 p-3 text-sm hover:bg-accent/40"
                  >
                    <Checkbox
                      checked={checked}
                      disabled={saving}
                      onCheckedChange={() => toggle(tab.key)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium">
                        {tab.icon ? <Icon name={tab.icon} className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" /> : null}
                        <span className="truncate">{tab.title}</span>
                        <span className="ml-auto shrink-0 font-mono text-[11px] font-normal text-muted-foreground">{tab.pluginId}</span>
                      </div>
                      {tab.description ? (
                        <p className="mt-0.5 text-xs text-muted-foreground">{tab.description}</p>
                      ) : null}
                    </div>
                  </label>
                );
              })}

              {unavailableEnabledKeys.map((key) => {
                const checked = selected.has(key);
                const parsed = parseWorkspacePluginTabKey(key);
                return (
                  <label
                    key={key}
                    className="flex cursor-pointer items-start gap-3 rounded-md border border-border/60 bg-muted/30 p-3 text-sm opacity-80 hover:opacity-100"
                  >
                    <Checkbox
                      checked={checked}
                      disabled={saving}
                      onCheckedChange={() => toggle(key)}
                      className="mt-0.5"
                    />
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5 font-medium">
                        <span className="truncate">{parsed ? parsed.tabId : key}</span>
                        <span className="rounded bg-muted px-1.5 py-0.5 text-[10px] font-normal text-muted-foreground">Unavailable</span>
                        {parsed ? (
                          <span className="ml-auto shrink-0 font-mono text-[11px] font-normal text-muted-foreground">{parsed.pluginId}</span>
                        ) : null}
                      </div>
                      <p className="mt-0.5 text-xs text-muted-foreground">
                        This plugin is currently not loaded. Uncheck to remove its tab from this {SCOPE_LABELS[scopeKind]}.
                      </p>
                    </div>
                  </label>
                );
              })}
            </>
          )}
        </div>

        {error !== null && <p role="alert" className="text-sm text-destructive">{error}</p>}

        <DialogFooter>
          <Button type="button" variant="outline" disabled={saving} onClick={onClose}>Cancel</Button>
          <Button
            type="button"
            disabled={saving || (availableTabs.length === 0 && unavailableEnabledKeys.length === 0)}
            onClick={() => void handleSave()}
          >
            {saving ? "Saving…" : "Save tabs"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
