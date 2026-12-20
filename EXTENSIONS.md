# Extending Project Workspace with External BB Plugins

Any external BB plugin can extend **Project Workspace** without modifying `bb-plugin-project-workspace`.

The extension contract is **not limited to tabs**: a plugin registers itself once with `registerExtension({ pluginId, name?, description?, tabs? })`, where `tabs` is an optional capability declaring which tabs to add and on which levels (**Space**, **Environment**, **Project**) they can appear.

## Enabling plugins across levels

Project Workspace is **only responsible for regulating whether a plugin is enabled or disabled** globally and per workspace (space) — and publishing that state through the extension registry:

- Enable a plugin globally in **Project Workspace Settings** (**Plugins for all workspaces**) to turn it on across all workspaces, their environments, and their projects (on every level the plugin declared in `scopes`).
- Each workspace has its own **Plugins** tab where users can disable or re-enable that plugin for that workspace (and its environments/projects). Per-workspace disable overrides are preserved if the plugin is turned off and back on globally.
- The gear icon in any Workspace, Environment, or Project tab bar opens **Project Workspace Settings** directly.
- **Each connected plugin is responsible for checking whether it is enabled** (globally or for the current space/project) via the extension registry and enabling or disabling its own behavior accordingly (for example, composer buttons, thread actions, or background hooks). Project Workspace automatically hides disabled plugins' registered tabs, while any UI your plugin renders outside Project Workspace tabs (such as BB composer customizations) must check `isPluginEnabled(...)` itself.

## How it works

1. Your BB plugin registers itself in `app.tsx` inside `app.contentScripts.register(...)` using the global registry at `globalThis[Symbol.for("bb.project-workspace.extensions.v1")]`.
2. If your extension declares `tabs`, each tab specifies `scopes` (`["space", "environment", "project"]` or any subset) and a React `component`.
3. Project Workspace renders your tab component inside:
   - its own `ErrorBoundary` (errors inside your tab never crash Project Workspace), and
   - a scoped container `<div data-bb-plugin="<your-plugin-id>" data-bb-plugin-root="">` so your plugin's Tailwind CSS rules apply cleanly.
4. When your plugin reloads, is disabled, or is uninstalled, the disposer returned from `mount` unregisters the extension cleanly.

## Minimal example (`app.tsx` in your external BB plugin)

Your plugin does **not** need to install `bb-plugin-project-workspace` as an npm dependency. Copy this helper into your plugin's `app.tsx`:

```tsx
import type { ComponentType } from "react";
import { definePluginApp, useSdk } from "@get-bb/plugin-sdk/app";

type WorkspaceScope = "space" | "environment" | "project";

interface WorkspaceTabContext {
  scopeKind: WorkspaceScope;
  scopeId: string;
  scopeName: string;
  projectId: string | null;
  backingProjectId: string | null;
  spaceId: string | null;
  environmentId: string | null;
}

interface WorkspaceTabContribution {
  id: string;
  title: string;
  icon?: string;
  description?: string;
  scopes?: readonly WorkspaceScope[];
  component: ComponentType<WorkspaceTabContext>;
}

interface WorkspaceExtensionRegistration {
  pluginId: string;
  name?: string;
  description?: string;
  tabs?: readonly WorkspaceTabContribution[];
}

function registerProjectWorkspaceExtension(registration: WorkspaceExtensionRegistration): () => void {
  const sym = Symbol.for("bb.project-workspace.extensions.v1");
  const host = globalThis as Record<symbol, any>;
  const existing = host[sym];

  if (existing?.version === 1 && typeof existing.registerExtension === "function") {
    return existing.registerExtension(registration);
  }

  // Project Workspace hasn't loaded yet — queue the registration so it hydrates on load.
  const buffer = existing?.version === 1 && Array.isArray(existing.pending)
    ? existing
    : (host[sym] = { version: 1, pending: [] as any[] });
  const entry: { kind: "extension"; registration: WorkspaceExtensionRegistration; disposed: boolean; dispose?: () => void } = {
    kind: "extension",
    registration,
    disposed: false,
  };
  buffer.pending.push(entry);

  return () => {
    entry.disposed = true;
    entry.dispose?.();
    const index = buffer.pending.indexOf(entry);
    if (index !== -1) buffer.pending.splice(index, 1);
  };
}

function MyIsolatedTab(ctx: WorkspaceTabContext) {
  const sdk = useSdk();
  // Call your own plugin's backend RPC via sdk.plugins.callRpc({ pluginId: "my-plugin", ... })
  // rather than useRpc(), because this component renders inside Project Workspace's tree.
  return (
    <div className="p-4">
      <h2 className="text-base font-semibold">My plugin in {ctx.scopeKind}: {ctx.scopeName}</h2>
      <p className="text-xs text-muted-foreground">Scope ID: {ctx.scopeId}</p>
    </div>
  );
}

export default definePluginApp((app) => {
  app.contentScripts.register({
    id: "register-workspace-extension",
    mount({ pluginId }) {
      return registerProjectWorkspaceExtension({
        pluginId,
        name: "My Plugin",
        description: "Adds an isolated tab to Project Workspace.",
        tabs: [
          {
            id: "main",
            title: "My Tab",
            icon: "Blocks",
            scopes: ["space", "environment", "project"],
            component: MyIsolatedTab,
          },
        ],
      });
    },
  });
});
```

## Tab icons

Set `icon` on a tab contribution to a BB icon name such as `"Blocks"`. Project Workspace displays it alongside the tab title in each scope where the tab appears.

For custom artwork, register a shared icon with `app.experimental_icons.register({ name: "my-plugin/board", component: BoardIcon })` during `definePluginApp` setup and set the tab's `icon` to `"my-plugin/board"`. The icon component receives a `className` for sizing. For an icon declared under `bb.branding.experimental_icons` in your plugin manifest, use `"<pluginId>/<name>"`.

Omit `icon` to display the tab title by itself.

## Checking whether your plugin is enabled

Plugins that contribute features outside Project Workspace tabs (such as BB composer buttons, thread banners, or background behaviors scoped to Project Workspace) **must** check whether they are enabled in Project Workspace and subscribe to changes so they react immediately when toggled globally or per workspace.

The registry at `globalThis[Symbol.for("bb.project-workspace.extensions.v1")]` exposes:

- `isPluginEnabled(pluginId: string, target?: { spaceId?: string | null; projectId?: string | null }): boolean`
  - With `target.spaceId`: returns `true` only if the plugin is enabled globally **and** not disabled in that space.
  - With `target.projectId`: resolves the owning space (works for regular projects, space/environment backing projects, and unassigned projects via the default space) and checks that space; falls back to global enablement if no space exists.
  - With no `target`: returns `true` if the plugin is enabled globally in Project Workspace.
  - Returns `false` before Project Workspace finishes loading its hierarchy state.
- `subscribe(listener: () => void): () => void`
  - Notifies subscribers whenever extensions or plugin enablement toggles change.
- `getPluginStateSnapshot()`
  - Returns the raw immutable snapshot `{ loaded, enabledPlugins, disabledSpacePlugins, projectSpaceIds, defaultSpaceId }`.

Copy these helpers alongside `registerProjectWorkspaceExtension` in your plugin (safe regardless of load order):

```tsx
import { useCallback, useSyncExternalStore } from "react";

interface WorkspacePluginActivationTarget {
  spaceId?: string | null;
  projectId?: string | null;
}

export function isProjectWorkspacePluginEnabled(
  pluginId: string,
  target?: WorkspacePluginActivationTarget,
): boolean {
  const sym = Symbol.for("bb.project-workspace.extensions.v1");
  const existing = (globalThis as Record<symbol, any>)[sym];
  if (existing?.version === 1 && typeof existing.isPluginEnabled === "function") {
    return existing.isPluginEnabled(pluginId, target);
  }
  return false;
}

export function subscribeProjectWorkspacePluginState(listener: () => void): () => void {
  const sym = Symbol.for("bb.project-workspace.extensions.v1");
  const host = globalThis as Record<symbol, any>;
  const existing = host[sym];
  if (existing?.version === 1 && typeof existing.subscribe === "function") {
    return existing.subscribe(listener);
  }

  // Queue subscriber until Project Workspace loads and hydrates the registry.
  const buffer = existing?.version === 1 && Array.isArray(existing.pending)
    ? existing
    : (host[sym] = { version: 1, pending: [] as any[] });
  if (!Array.isArray(buffer.pendingListeners)) {
    buffer.pendingListeners = [];
  }
  const entry: { listener: () => void; disposed: boolean; dispose?: () => void } = {
    listener,
    disposed: false,
  };
  buffer.pendingListeners.push(entry);

  return () => {
    entry.disposed = true;
    entry.dispose?.();
    const index = buffer.pendingListeners.indexOf(entry);
    if (index !== -1) buffer.pendingListeners.splice(index, 1);
  };
}

export function useProjectWorkspacePluginEnabled(
  pluginId: string,
  target?: WorkspacePluginActivationTarget,
): boolean {
  const spaceId = target?.spaceId ?? null;
  const projectId = target?.projectId ?? null;
  const getSnapshot = useCallback(
    () => isProjectWorkspacePluginEnabled(pluginId, { spaceId, projectId }),
    [pluginId, spaceId, projectId],
  );
  return useSyncExternalStore(subscribeProjectWorkspacePluginState, getSnapshot, () => false);
}
```

Example usage in a BB composer action rendered inside Project Workspace:

```tsx
function MyWorkspaceComposerButton() {
  const composer = useComposer();
  const pluginId = usePluginId();
  const projectId = composer.scope.kind === "thread" || composer.scope.kind === "new-thread"
    ? composer.scope.projectId ?? undefined
    : undefined;
  const enabled = useProjectWorkspacePluginEnabled(pluginId, { projectId });

  if (!enabled) return null;
  return <Button type="button">My action</Button>;
}
```

## Important notes for plugin authors

- **Calling your own backend RPC:** Because your component mounts inside Project Workspace's React tree, calling `useRpc()` would target `project-workspace`. Use `useSdk().plugins.callRpc({ pluginId: "your-plugin-id", method, input })` (or `fetch("/api/v1/plugins/your-plugin-id/http/...")`) to talk to your own backend.
- **Load order:** The helper above works regardless of whether your plugin loads before or after `bb-plugin-project-workspace`.
- **Cleanup:** Always return the disposer from `app.contentScripts.register({ mount })` so hot reloads (`bb plugin dev`) and plugin disable/uninstall clean up cleanly.
