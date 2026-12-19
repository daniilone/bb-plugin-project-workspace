// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { BbPluginApi } from "@get-bb/plugin-sdk";
import { installTestPluginRuntime } from "@get-bb/plugin-sdk/testing/app";
import {
  WORKSPACE_EXTENSIONS_REGISTRY_KEY,
  getWorkspaceExtensionRegistry,
  registerWorkspaceExtension,
  registerWorkspaceTab,
  type WorkspaceTabContext,
} from "../lib/workspace-extensions";
import {
  WORKSPACE_HIERARCHY_ROUTE,
  isGlobalPluginEnabled,
  isSpacePluginDisabledOverride,
  isSpacePluginEnabled,
  pluginTabsForScope,
  workspaceHierarchyResponseSchema,
  workspacePluginStateFromHierarchy,
} from "../lib/workspace-hierarchy";
import { registerWorkspaceHierarchy } from "../lib/workspace-hierarchy-server";
import {
  environmentPluginTabPath,
  parseWorkspaceRoute,
  parseWorkspaceScopeRoute,
  projectPluginTabPath,
  spacePluginsPath,
  spacePluginTabPath,
} from "../components/workspace-route";
import { WorkspacePluginTabHost, WorkspacePluginTabsDialog } from "../components/workspace-plugin-tab";

function clearGlobalRegistry() {
  const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
  delete (globalThis as Record<symbol, unknown>)[sym];
}

beforeAll(() => {
  installTestPluginRuntime();
});

afterEach(() => {
  cleanup();
  clearGlobalRegistry();
});

describe("workspace extension registry", () => {
  it("registers, lists by scope, and disposes cleanly without clobbering newer reloads", () => {
    const CompA = () => <div>v1</div>;
    const CompB = () => <div>v2</div>;

    const dispose1 = registerWorkspaceTab({
      pluginId: "my-notes",
      id: "notes",
      title: "Notes",
      scopes: ["space", "project"],
      component: CompA,
    });

    const registry = getWorkspaceExtensionRegistry();
    expect(registry.listTabs("space").map((t) => t.key)).toEqual(["my-notes:notes"]);
    expect(registry.listTabs("environment")).toEqual([]);
    expect(registry.listTabs("project").map((t) => t.key)).toEqual(["my-notes:notes"]);

    // Simulate reload: new registration arrives before old disposer runs.
    const dispose2 = registerWorkspaceTab({
      pluginId: "my-notes",
      id: "notes",
      title: "Notes v2",
      scopes: ["space", "project"],
      component: CompB,
    });

    dispose1();
    expect(registry.getTab("my-notes:notes")?.title).toBe("Notes v2");

    dispose2();
    expect(registry.getTab("my-notes:notes")).toBeUndefined();
  });

  it("hydrates early pending registrations queued before Project Workspace loads", () => {
    clearGlobalRegistry();
    const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
    const EarlyComp = () => <div>early</div>;
    (globalThis as Record<symbol, unknown>)[sym] = {
      version: 1,
      pending: [
        {
          registration: {
            pluginId: "early-plugin",
            id: "board",
            title: "Board",
            component: EarlyComp,
          },
          disposed: false,
        },
      ],
    };

    const registry = getWorkspaceExtensionRegistry();
    expect(registry.getTab("early-plugin:board")?.title).toBe("Board");
  });

  it("supports general registerWorkspaceExtension with optional tabs and level scopes", () => {
    const SpaceView = () => <div>space</div>;
    const ProjectView = () => <div>project</div>;

    const disposeNoTabs = registerWorkspaceExtension({
      pluginId: "headless-ext",
      name: "Headless Helper",
      description: "No UI tabs yet",
    });

    const disposeWithTabs = registerWorkspaceExtension({
      pluginId: "orchestrator",
      name: "Orchestrator",
      description: "Multi-agent teams",
      tabs: [
        { id: "overview", title: "Orchestrator", scopes: ["space", "environment"], component: SpaceView },
        { id: "agents", title: "Project Agents", scopes: ["project"], component: ProjectView },
      ],
    });

    const registry = getWorkspaceExtensionRegistry();
    expect(registry.listExtensions().map((ext) => ext.pluginId)).toEqual(["headless-ext", "orchestrator"]);
    expect(registry.listTabs("space").map((t) => t.key)).toEqual(["orchestrator:overview"]);
    expect(registry.listTabs("environment").map((t) => t.key)).toEqual(["orchestrator:overview"]);
    expect(registry.listTabs("project").map((t) => t.key)).toEqual(["orchestrator:agents"]);

    disposeWithTabs();
    expect(registry.listTabs()).toEqual([]);
    expect(registry.listExtensions().map((ext) => ext.pluginId)).toEqual(["headless-ext"]);

    disposeNoTabs();
    expect(registry.listExtensions()).toEqual([]);
  });

  it("hydrates early pending extension registrations queued before Project Workspace loads", () => {
    clearGlobalRegistry();
    const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
    const TabComp = () => <div>early ext</div>;
    (globalThis as Record<symbol, unknown>)[sym] = {
      version: 1,
      pending: [
        {
          kind: "extension",
          registration: {
            pluginId: "early-ext",
            name: "Early Extension",
            tabs: [{ id: "main", title: "Main", scopes: ["project"], component: TabComp }],
          },
          disposed: false,
        },
      ],
    };

    const registry = getWorkspaceExtensionRegistry();
    expect(registry.listExtensions().map((ext) => ext.name)).toEqual(["Early Extension"]);
    expect(registry.getTab("early-ext:main")?.scopes).toEqual(["project"]);
  });

  it("publishes global and per-space plugin enablement state and resolves projects to their owning space", () => {
    const registry = getWorkspaceExtensionRegistry();
    expect(registry.isPluginEnabled("orchestrator")).toBe(false);

    const listener = vi.fn();
    const unsubscribe = registry.subscribe(listener);

    const state = workspacePluginStateFromHierarchy({
      spaces: [
        { id: "spc_default", name: "Default", backingProjectId: "proj_spc_default", isDefault: true },
        { id: "spc_a", name: "Space A", backingProjectId: "proj_spc_a" },
        { id: "spc_b", name: "Space B", backingProjectId: "proj_spc_b" },
      ],
      environments: [
        { id: "wenv_default", spaceId: "spc_default", name: "Projects", backingProjectId: "proj_env_default", isDefault: true },
        { id: "wenv_a", spaceId: "spc_a", name: "Prod A", backingProjectId: "proj_env_a" },
        { id: "wenv_b", spaceId: "spc_b", name: "Prod B", backingProjectId: "proj_env_b" },
      ],
      projectAssignments: {
        proj_in_a: "wenv_a",
        proj_in_b: "wenv_b",
      },
      archivedBackingProjectIds: [],
      scopePluginTabs: {},
      enabledPlugins: ["orchestrator"],
      disabledSpacePlugins: {
        spc_a: ["orchestrator"],
      },
    });

    registry.setPluginState(state);
    expect(listener).toHaveBeenCalledTimes(1);

    // Identical state update does not re-notify subscribers.
    registry.setPluginState({ ...state });
    expect(listener).toHaveBeenCalledTimes(1);

    expect(registry.isPluginEnabled("orchestrator")).toBe(true);
    expect(registry.isPluginEnabled("other-plugin")).toBe(false);

    // Space A and all its environments/projects are disabled via per-space override.
    expect(registry.isPluginEnabled("orchestrator", { spaceId: "spc_a" })).toBe(false);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_spc_a" })).toBe(false);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_env_a" })).toBe(false);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_in_a" })).toBe(false);

    // Space B and unassigned projects (default space) remain enabled.
    expect(registry.isPluginEnabled("orchestrator", { spaceId: "spc_b" })).toBe(true);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_spc_b" })).toBe(true);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_env_b" })).toBe(true);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_in_b" })).toBe(true);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_unassigned" })).toBe(true);

    // Disabling in the default space also disables unassigned projects.
    registry.setPluginState({
      ...state,
      disabledSpacePlugins: { spc_a: ["orchestrator"], spc_default: ["orchestrator"] },
    });
    expect(listener).toHaveBeenCalledTimes(2);
    expect(registry.isPluginEnabled("orchestrator", { projectId: "proj_unassigned" })).toBe(false);

    unsubscribe();
  });

  it("hydrates early pendingListeners queued before Project Workspace loads and cleans up on dispose", () => {
    clearGlobalRegistry();
    const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
    const earlyListener = vi.fn();
    const entry: { listener: () => void; disposed: boolean; dispose?: () => void } = {
      listener: earlyListener,
      disposed: false,
    };
    (globalThis as Record<symbol, unknown>)[sym] = {
      version: 1,
      pending: [],
      pendingListeners: [entry],
    };

    const registry = getWorkspaceExtensionRegistry();
    expect(earlyListener).toHaveBeenCalledTimes(1);

    registry.setPluginState({
      loaded: true,
      enabledPlugins: ["orchestrator"],
      disabledSpacePlugins: {},
      projectSpaceIds: {},
      defaultSpaceId: null,
    });
    expect(earlyListener).toHaveBeenCalledTimes(2);

    // Unsubscribing via the hydrated disposer stops future notifications.
    entry.dispose?.();
    registry.setPluginState({
      loaded: true,
      enabledPlugins: [],
      disabledSpacePlugins: {},
      projectSpaceIds: {},
      defaultSpaceId: null,
    });
    expect(earlyListener).toHaveBeenCalledTimes(2);
  });

  it("upgrades an older v1 registry without plugin-state methods while preserving registered extensions", () => {
    clearGlobalRegistry();
    const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
    const LegacyTab = () => <div>legacy</div>;
    (globalThis as Record<symbol, unknown>)[sym] = {
      version: 1,
      registerExtension: () => () => {},
      registerTab: () => () => {},
      getSnapshot: () => [],
      listExtensions: () => [
        {
          pluginId: "orchestrator",
          name: "Orchestrator",
          description: "Teams",
          registrationId: 1,
          tabs: [
            {
              key: "orchestrator:orchestrator",
              pluginId: "orchestrator",
              id: "orchestrator",
              title: "Orchestrator",
              scopes: ["space"],
              component: LegacyTab,
              registrationId: 1,
            },
          ],
        },
      ],
    };

    const registry = getWorkspaceExtensionRegistry();
    expect(typeof registry.setPluginState).toBe("function");
    expect(typeof registry.isPluginEnabled).toBe("function");
    expect(registry.listExtensions().map((ext) => ext.pluginId)).toEqual(["orchestrator"]);
    expect(registry.getTab("orchestrator:orchestrator")?.title).toBe("Orchestrator");
  });
});

describe("workspace extension routes", () => {
  it("parses and formats plugin tab routes for space, environment, and project", () => {
    const spacePath = spacePluginTabPath("spc_1", "my-notes", "board");
    expect(spacePath).toBe("space/spc_1/ext/my-notes/board");
    expect(parseWorkspaceScopeRoute(spacePath)).toEqual({
      kind: "space",
      id: "spc_1",
      threadId: undefined,
      pluginTab: { pluginId: "my-notes", tabId: "board" },
    });

    const envPath = environmentPluginTabPath("wenv_2", "deploy-dash", "status");
    expect(envPath).toBe("environment/wenv_2/ext/deploy-dash/status");
    expect(parseWorkspaceScopeRoute(envPath)).toEqual({
      kind: "environment",
      id: "wenv_2",
      threadId: undefined,
      pluginTab: { pluginId: "deploy-dash", tabId: "status" },
    });

    const projPath = projectPluginTabPath("proj_3", "kanban", "tasks");
    expect(projPath).toBe("project/proj_3/ext/kanban/tasks");
    expect(parseWorkspaceRoute(projPath)).toEqual({
      id: "proj_3",
      view: "plugin",
      pluginTab: { pluginId: "kanban", tabId: "tasks" },
    });

    const pluginsPath = spacePluginsPath("spc_1");
    expect(pluginsPath).toBe("space/spc_1/plugins");
    expect(parseWorkspaceScopeRoute(pluginsPath)).toEqual({
      kind: "space",
      id: "spc_1",
      view: "plugins",
    });
  });
});

describe("workspace hierarchy scopePluginTabs persistence", () => {
  function createFakeApi() {
    const kv = new Map<string, unknown>();
    const routes = new Map<string, (ctx: { req: Request }) => Promise<Response>>();
    let nextProjNum = 1;

    const bb = {
      storage: {
        kv: {
          get: vi.fn(async (key: string) => kv.get(key)),
          set: vi.fn(async (key: string, value: unknown) => { kv.set(key, structuredClone(value)); }),
        },
      },
      http: {
        route: vi.fn((method: string, path: string, handler: (ctx: { req: Request }) => Promise<Response>) => {
          routes.set(`${method} ${path}`, handler);
        }),
      },
      realtime: { publish: vi.fn() },
      sdk: {
        hosts: { list: vi.fn(async () => [{ id: "host_1", name: "Local", status: "connected" }]) },
        projects: {
          list: vi.fn(async () => []),
          get: vi.fn(async ({ projectId }: { projectId: string }) => ({ id: projectId, name: projectId, sources: [] })),
          create: vi.fn(async () => ({ id: `proj_scope_${nextProjNum++}` })),
          delete: vi.fn(async () => ({})),
          update: vi.fn(async () => ({})),
          sources: {
            experimental_folders: {
              list: vi.fn(async () => []),
              add: vi.fn(async () => ({})),
              remove: vi.fn(async () => ({})),
            },
          },
        },
        threads: {
          list: vi.fn(async () => []),
          archive: vi.fn(async () => ({})),
        },
      },
    };

    registerWorkspaceHierarchy(bb as unknown as BbPluginApi);

    const post = async (body: unknown) => {
      const handler = routes.get(`POST ${WORKSPACE_HIERARCHY_ROUTE}`)!;
      const res = await handler({
        req: new Request("http://localhost" + WORKSPACE_HIERARCHY_ROUTE, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      });
      return { status: res.status, data: await res.json() };
    };

    return { post };
  }

  it("saves plugin tabs per space, environment, and project and cleans up on scope delete", async () => {
    const api = createFakeApi();
    const createdSpace = await api.post({ action: "create_space", name: "Platform" });
    expect(createdSpace.status).toBe(200);
    const spaceId = workspaceHierarchyResponseSchema.parse(createdSpace.data).spaces.find((s) => !s.isDefault)!.id;

    const createdEnv = await api.post({ action: "create_environment", spaceId, name: "Staging" });
    expect(createdEnv.status).toBe(200);
    const envId = workspaceHierarchyResponseSchema.parse(createdEnv.data).environments.find((e) => e.spaceId === spaceId)!.id;

    const savedSpace = await api.post({
      action: "set_scope_plugin_tabs",
      scopeKind: "space",
      scopeId: spaceId,
      tabKeys: ["notes:overview", "notes:overview"],
    });
    expect(savedSpace.status).toBe(200);
    expect(pluginTabsForScope(workspaceHierarchyResponseSchema.parse(savedSpace.data), "space", spaceId))
      .toEqual(["notes:overview"]);

    const savedEnv = await api.post({
      action: "set_scope_plugin_tabs",
      scopeKind: "environment",
      scopeId: envId,
      tabKeys: ["deploy:panel"],
    });
    expect(savedEnv.status).toBe(200);
    expect(pluginTabsForScope(workspaceHierarchyResponseSchema.parse(savedEnv.data), "environment", envId))
      .toEqual(["deploy:panel"]);

    const savedProject = await api.post({
      action: "set_scope_plugin_tabs",
      scopeKind: "project",
      scopeId: "proj_app",
      tabKeys: ["kanban:board"],
    });
    expect(savedProject.status).toBe(200);
    expect(pluginTabsForScope(workspaceHierarchyResponseSchema.parse(savedProject.data), "project", "proj_app"))
      .toEqual(["kanban:board"]);

    const deletedSpace = await api.post({ action: "delete_space", spaceId, threadDisposal: "delete" });
    expect(deletedSpace.status).toBe(200);
    const finalState = workspaceHierarchyResponseSchema.parse(deletedSpace.data);
    expect(pluginTabsForScope(finalState, "space", spaceId)).toEqual([]);
    expect(pluginTabsForScope(finalState, "environment", envId)).toEqual([]);
    expect(pluginTabsForScope(finalState, "project", "proj_app")).toEqual(["kanban:board"]);
  });

  it("enables plugins globally across spaces while preserving per-space disable overrides across global toggles", async () => {
    const api = createFakeApi();
    const spaceA = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "create_space", name: "Space A" })).data,
    ).spaces.find((s) => s.name === "Space A")!.id;
    const spaceB = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "create_space", name: "Space B" })).data,
    ).spaces.find((s) => s.name === "Space B")!.id;

    // 1. Enable globally -> active in both Space A and Space B
    const afterGlobalOn = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "set_global_plugin_enabled", pluginId: "orchestrator", enabled: true })).data,
    );
    expect(isGlobalPluginEnabled(afterGlobalOn, "orchestrator")).toBe(true);
    expect(isSpacePluginEnabled(afterGlobalOn, spaceA, "orchestrator")).toBe(true);
    expect(isSpacePluginEnabled(afterGlobalOn, spaceB, "orchestrator")).toBe(true);

    // 2. Disable specifically in Space A -> off in A, still on in B
    const afterDisableA = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "set_space_plugin_enabled", spaceId: spaceA, pluginId: "orchestrator", enabled: false })).data,
    );
    expect(isSpacePluginEnabled(afterDisableA, spaceA, "orchestrator")).toBe(false);
    expect(isSpacePluginEnabled(afterDisableA, spaceB, "orchestrator")).toBe(true);
    expect(isSpacePluginDisabledOverride(afterDisableA, spaceA, "orchestrator")).toBe(true);

    // 3. Disable globally -> disappears from both spaces, but Space A override is preserved
    const afterGlobalOff = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "set_global_plugin_enabled", pluginId: "orchestrator", enabled: false })).data,
    );
    expect(isGlobalPluginEnabled(afterGlobalOff, "orchestrator")).toBe(false);
    expect(isSpacePluginEnabled(afterGlobalOff, spaceA, "orchestrator")).toBe(false);
    expect(isSpacePluginEnabled(afterGlobalOff, spaceB, "orchestrator")).toBe(false);
    expect(isSpacePluginDisabledOverride(afterGlobalOff, spaceA, "orchestrator")).toBe(true);

    // 4. Re-enable globally -> Space B is back on, Space A remains off!
    const afterGlobalReOn = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "set_global_plugin_enabled", pluginId: "orchestrator", enabled: true })).data,
    );
    expect(isSpacePluginEnabled(afterGlobalReOn, spaceA, "orchestrator")).toBe(false);
    expect(isSpacePluginEnabled(afterGlobalReOn, spaceB, "orchestrator")).toBe(true);

    // 5. Re-enable in Space A -> active in Space A again
    const afterReEnableA = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "set_space_plugin_enabled", spaceId: spaceA, pluginId: "orchestrator", enabled: true })).data,
    );
    expect(isSpacePluginEnabled(afterReEnableA, spaceA, "orchestrator")).toBe(true);
    expect(isSpacePluginDisabledOverride(afterReEnableA, spaceA, "orchestrator")).toBe(false);

    // 6. Deleting Space A cleans up any disabled override
    await api.post({ action: "set_space_plugin_enabled", spaceId: spaceA, pluginId: "orchestrator", enabled: false });
    const afterDeleteA = workspaceHierarchyResponseSchema.parse(
      (await api.post({ action: "delete_space", spaceId: spaceA, threadDisposal: "delete" })).data,
    );
    expect(afterDeleteA.disabledSpacePlugins[spaceA]).toBeUndefined();
  });
});

describe("WorkspacePluginTabHost & WorkspacePluginTabsDialog", () => {
  const sampleContext: WorkspaceTabContext = {
    scopeKind: "project",
    scopeId: "proj_demo",
    scopeName: "Demo",
    projectId: "proj_demo",
    backingProjectId: "proj_demo",
    spaceId: "spc_1",
    environmentId: "wenv_1",
  };

  it("renders a registered plugin inside an isolated container with data-bb-plugin", () => {
    registerWorkspaceTab({
      pluginId: "demo-ext",
      id: "board",
      title: "Board",
      component: (ctx) => <div data-testid="ext-body">Scope: {ctx.scopeKind}:{ctx.scopeName}</div>,
    });

    const { container } = render(
      <WorkspacePluginTabHost tabKey="demo-ext:board" context={sampleContext} />,
    );

    const body = screen.getByTestId("ext-body");
    expect(body.textContent).toBe("Scope: project:Demo");
    const wrapper = container.querySelector('[data-bb-plugin="demo-ext"]');
    expect(wrapper).not.toBeNull();
    expect(wrapper?.hasAttribute("data-bb-plugin-root")).toBe(true);
  });

  it("isolates crashes inside the plugin error boundary without crashing the host", () => {
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      registerWorkspaceTab({
        pluginId: "buggy-ext",
        id: "crash",
        title: "Crash Tab",
        component: () => {
          throw new Error("boom from plugin");
        },
      });

      render(<WorkspacePluginTabHost tabKey="buggy-ext:crash" context={sampleContext} />);
      expect(screen.getByText(/Plugin tab “Crash Tab” crashed/)).toBeTruthy();
      expect(screen.getByText(/buggy-ext: boom from plugin/)).toBeTruthy();
    } finally {
      consoleError.mockRestore();
    }
  });

  it("renders unavailable notice when a configured plugin is not loaded", () => {
    render(<WorkspacePluginTabHost tabKey="missing-ext:tab" context={sampleContext} />);
    expect(screen.getByText("Plugin tab unavailable")).toBeTruthy();
    expect(screen.getByText(/missing-ext/)).toBeTruthy();
  });

  it("allows enabling and disabling plugin tabs in the settings dialog", async () => {
    registerWorkspaceTab({
      pluginId: "ext-a",
      id: "notes",
      title: "Notes",
      description: "Project notes",
      scopes: ["project"],
      component: () => <div />,
    });
    registerWorkspaceTab({
      pluginId: "ext-b",
      id: "space-only",
      title: "Space Only",
      scopes: ["space"],
      component: () => <div />,
    });

    const onSave = vi.fn(async () => {});
    const onClose = vi.fn();

    render(
      <WorkspacePluginTabsDialog
        scopeKind="project"
        scopeName="Demo"
        enabledTabKeys={["unloaded-ext:old"]}
        onSave={onSave}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("Notes")).toBeTruthy();
    expect(screen.queryByText("Space Only")).toBeNull();
    expect(screen.getByText("Unavailable")).toBeTruthy();

    fireEvent.click(screen.getByText("Notes"));
    fireEvent.click(screen.getByRole("button", { name: "Save tabs" }));

    await waitFor(() => {
      expect(onSave).toHaveBeenCalledWith(["unloaded-ext:old", "ext-a:notes"]);
      expect(onClose).toHaveBeenCalled();
    });
  });
});
