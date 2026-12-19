import type { ComponentType } from "react";
import { z } from "zod";

export const WORKSPACE_EXTENSIONS_REGISTRY_KEY = "bb.project-workspace.extensions.v1";

export const WORKSPACE_EXTENSION_SCOPES = ["space", "environment", "project"] as const;
export type WorkspaceExtensionScope = (typeof WORKSPACE_EXTENSION_SCOPES)[number];

export const workspaceExtensionScopeSchema = z.enum(WORKSPACE_EXTENSION_SCOPES);

export const PLUGIN_ID_REGEX = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const TAB_ID_REGEX = /^[a-zA-Z0-9_-]{1,64}$/;
export const PLUGIN_TAB_KEY_REGEX = /^[a-z0-9][a-z0-9-]{0,63}:[a-zA-Z0-9_-]{1,64}$/;

export const workspacePluginTabKeySchema = z.string().regex(
  PLUGIN_TAB_KEY_REGEX,
  "Plugin tab key must have the form <pluginId>:<tabId>",
);

export function formatWorkspacePluginTabKey(pluginId: string, tabId: string): string {
  return `${pluginId}:${tabId}`;
}

export function parseWorkspacePluginTabKey(key: string): { pluginId: string; tabId: string } | null {
  const match = /^([a-z0-9][a-z0-9-]{0,63}):([a-zA-Z0-9_-]{1,64})$/.exec(key);
  if (!match) return null;
  return { pluginId: match[1], tabId: match[2] };
}

export function workspaceScopeKey(scopeKind: WorkspaceExtensionScope, scopeId: string): string {
  return `${scopeKind}:${scopeId}`;
}

export interface WorkspaceTabContext {
  /** Which workspace level is currently open. */
  scopeKind: WorkspaceExtensionScope;
  /** ID of the active space (`spc_...`), environment (`wenv_...`), or project (`proj_...`). */
  scopeId: string;
  /** Human-readable name of the active space, environment, or project. */
  scopeName: string;
  /** Real BB project ID when `scopeKind === "project"`, otherwise `null`. */
  projectId: string | null;
  /** BB project backing the active scope (same as `projectId` for projects). */
  backingProjectId: string | null;
  /** Active or parent space ID when inside a space/environment or assigned project. */
  spaceId: string | null;
  /** Active or parent environment ID when inside an environment or assigned project. */
  environmentId: string | null;
}

/**
 * Optional tab contribution declared by a Project Workspace extension.
 */
export interface WorkspaceTabContribution {
  /** Unique tab id within this plugin (e.g. `"board"`). */
  id: string;
  /** Label shown on the tab button. */
  title: string;
  /** Optional BB icon name. */
  icon?: string;
  /** Optional short description shown in Project Workspace settings. */
  description?: string;
  /** Levels where this tab can be displayed. Defaults to all three levels. */
  scopes?: readonly WorkspaceExtensionScope[];
  /** React component rendered inside the isolated tab container. */
  component: ComponentType<WorkspaceTabContext>;
}

/**
 * General extension registration contract for external BB plugins.
 * Tabs are an optional capability so extensions are not limited to tabs.
 */
export interface WorkspaceExtensionRegistration {
  /** BB plugin id (e.g. `"orchestrator"`). */
  pluginId: string;
  /** Optional human-readable extension name shown in settings. */
  name?: string;
  /** Optional short description of the extension. */
  description?: string;
  /** Optional tabs contributed to space, environment, and/or project levels. */
  tabs?: readonly WorkspaceTabContribution[];
}

/**
 * Convenience single-tab registration shape (backward-compatible alias).
 */
export interface WorkspaceTabRegistration extends WorkspaceTabContribution {
  /** BB plugin id (e.g. `"my-notes"`). */
  pluginId: string;
}

export interface RegisteredWorkspaceTab {
  readonly key: string;
  readonly pluginId: string;
  readonly id: string;
  readonly title: string;
  readonly icon?: string;
  readonly description?: string;
  readonly scopes: readonly WorkspaceExtensionScope[];
  readonly component: ComponentType<WorkspaceTabContext>;
  readonly registrationId: number;
}

export interface RegisteredWorkspaceExtension {
  readonly pluginId: string;
  readonly name: string;
  readonly description?: string;
  readonly tabs: readonly RegisteredWorkspaceTab[];
  readonly registrationId: number;
}

export interface WorkspacePluginActivationTarget {
  /** Check activation for a specific workspace space (`spc_...`). Takes precedence over `projectId`. */
  spaceId?: string | null;
  /** Check activation for a BB project (`proj_...`), including space/environment backing projects. */
  projectId?: string | null;
}

export interface WorkspacePluginStateSnapshot {
  /** `true` once Project Workspace has loaded its workspace hierarchy and plugin toggles. */
  readonly loaded: boolean;
  /** Plugin IDs enabled globally in Project Workspace Settings. */
  readonly enabledPlugins: readonly string[];
  /** Per-space disable overrides: `spaceId -> disabled plugin IDs`. */
  readonly disabledSpacePlugins: Readonly<Record<string, readonly string[]>>;
  /** Map from known BB `projectId` (backing projects and assigned projects) to owning `spaceId`. */
  readonly projectSpaceIds: Readonly<Record<string, string>>;
  /** Default space ID for projects not explicitly assigned to a workspace environment. */
  readonly defaultSpaceId: string | null;
}

export const EMPTY_WORKSPACE_PLUGIN_STATE: WorkspacePluginStateSnapshot = {
  loaded: false,
  enabledPlugins: [],
  disabledSpacePlugins: {},
  projectSpaceIds: {},
  defaultSpaceId: null,
};

export function evaluateWorkspacePluginEnabled(
  state: WorkspacePluginStateSnapshot,
  pluginId: string,
  target?: WorkspacePluginActivationTarget,
): boolean {
  if (!state.loaded) return false;
  if (!state.enabledPlugins.includes(pluginId)) return false;
  const explicitSpaceId = target?.spaceId ?? null;
  const resolvedSpaceId = explicitSpaceId !== null && explicitSpaceId !== ""
    ? explicitSpaceId
    : target?.projectId
      ? (state.projectSpaceIds[target.projectId] ?? state.defaultSpaceId)
      : null;
  if (resolvedSpaceId !== null) {
    const disabled = state.disabledSpacePlugins[resolvedSpaceId];
    if (disabled?.includes(pluginId)) return false;
  }
  return true;
}

export interface WorkspaceExtensionRegistry {
  readonly version: 1;
  registerExtension(registration: WorkspaceExtensionRegistration): () => void;
  /** Convenience wrapper around `registerExtension` for a single tab. */
  registerTab(registration: WorkspaceTabRegistration): () => void;
  listExtensions(): readonly RegisteredWorkspaceExtension[];
  listTabs(scope?: WorkspaceExtensionScope): readonly RegisteredWorkspaceTab[];
  getTab(key: string): RegisteredWorkspaceTab | undefined;
  subscribe(listener: () => void): () => void;
  getSnapshot(): readonly RegisteredWorkspaceTab[];
  getExtensionsSnapshot(): readonly RegisteredWorkspaceExtension[];
  /** Check whether a plugin is enabled globally or for a specific space/project in Project Workspace. */
  isPluginEnabled(pluginId: string, target?: WorkspacePluginActivationTarget): boolean;
  /** Current immutable snapshot of plugin enablement state. */
  getPluginStateSnapshot(): WorkspacePluginStateSnapshot;
  /** Update the published plugin enablement state (called by Project Workspace). */
  setPluginState(state: WorkspacePluginStateSnapshot): void;
}

type PendingRegistryEntry =
  | {
      kind: "extension";
      registration: WorkspaceExtensionRegistration;
      disposed: boolean;
      dispose?: () => void;
    }
  | {
      kind?: "tab";
      registration: WorkspaceTabRegistration;
      disposed: boolean;
      dispose?: () => void;
    };

interface PendingListenerEntry {
  listener: () => void;
  disposed: boolean;
  dispose?: () => void;
}

interface PendingRegistryBuffer {
  readonly version: 1;
  pending: PendingRegistryEntry[];
  pendingListeners?: PendingListenerEntry[];
}

function sameStringArray(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function samePluginState(a: WorkspacePluginStateSnapshot, b: WorkspacePluginStateSnapshot): boolean {
  if (a === b) return true;
  if (a.loaded !== b.loaded || a.defaultSpaceId !== b.defaultSpaceId) return false;
  if (!sameStringArray(a.enabledPlugins, b.enabledPlugins)) return false;

  const aDisabledKeys = Object.keys(a.disabledSpacePlugins);
  const bDisabledKeys = Object.keys(b.disabledSpacePlugins);
  if (aDisabledKeys.length !== bDisabledKeys.length) return false;
  for (const key of aDisabledKeys) {
    const bVal = b.disabledSpacePlugins[key];
    if (!bVal || !sameStringArray(a.disabledSpacePlugins[key], bVal)) return false;
  }

  const aProjectKeys = Object.keys(a.projectSpaceIds);
  const bProjectKeys = Object.keys(b.projectSpaceIds);
  if (aProjectKeys.length !== bProjectKeys.length) return false;
  for (const key of aProjectKeys) {
    if (a.projectSpaceIds[key] !== b.projectSpaceIds[key]) return false;
  }

  return true;
}

function isFullRegistry(value: unknown): value is WorkspaceExtensionRegistry {
  return (
    value !== null
    && typeof value === "object"
    && (value as { version?: unknown }).version === 1
    && typeof (value as { registerExtension?: unknown }).registerExtension === "function"
    && typeof (value as { registerTab?: unknown }).registerTab === "function"
    && typeof (value as { getSnapshot?: unknown }).getSnapshot === "function"
    && typeof (value as { isPluginEnabled?: unknown }).isPluginEnabled === "function"
    && typeof (value as { getPluginStateSnapshot?: unknown }).getPluginStateSnapshot === "function"
    && typeof (value as { setPluginState?: unknown }).setPluginState === "function"
  );
}

function isPendingBuffer(value: unknown): value is PendingRegistryBuffer {
  return (
    value !== null
    && typeof value === "object"
    && (value as { version?: unknown }).version === 1
    && Array.isArray((value as { pending?: unknown }).pending)
  );
}

function normalizeTabContribution(
  pluginId: string,
  tab: WorkspaceTabContribution,
  registrationId: number,
): RegisteredWorkspaceTab {
  if (typeof tab.id !== "string" || !TAB_ID_REGEX.test(tab.id)) {
    throw new Error(`Invalid workspace extension tab id: ${String(tab.id)}`);
  }
  const title = typeof tab.title === "string" ? tab.title.trim() : "";
  if (title === "") {
    throw new Error("Workspace extension tab title must be a non-empty string");
  }
  if (typeof tab.component !== "function") {
    throw new Error("Workspace extension tab component must be a React component");
  }

  const rawScopes = tab.scopes && tab.scopes.length > 0
    ? tab.scopes
    : WORKSPACE_EXTENSION_SCOPES;
  const scopes: WorkspaceExtensionScope[] = [];
  for (const scope of rawScopes) {
    if (WORKSPACE_EXTENSION_SCOPES.includes(scope) && !scopes.includes(scope)) {
      scopes.push(scope);
    }
  }
  if (scopes.length === 0) {
    scopes.push(...WORKSPACE_EXTENSION_SCOPES);
  }

  const icon = typeof tab.icon === "string" && tab.icon.trim() !== ""
    ? tab.icon.trim()
    : undefined;
  const description = typeof tab.description === "string" && tab.description.trim() !== ""
    ? tab.description.trim()
    : undefined;

  return {
    key: formatWorkspacePluginTabKey(pluginId, tab.id),
    pluginId,
    id: tab.id,
    title,
    icon,
    description,
    scopes,
    component: tab.component,
    registrationId,
  };
}

function normalizeExtension(
  registration: WorkspaceExtensionRegistration,
  registrationId: number,
): RegisteredWorkspaceExtension {
  if (typeof registration.pluginId !== "string" || !PLUGIN_ID_REGEX.test(registration.pluginId)) {
    throw new Error(`Invalid workspace extension pluginId: ${String(registration.pluginId)}`);
  }
  const name = typeof registration.name === "string" && registration.name.trim() !== ""
    ? registration.name.trim()
    : registration.pluginId;
  const description = typeof registration.description === "string" && registration.description.trim() !== ""
    ? registration.description.trim()
    : undefined;

  const seenTabIds = new Set<string>();
  const tabs: RegisteredWorkspaceTab[] = [];
  for (const rawTab of registration.tabs ?? []) {
    const normalized = normalizeTabContribution(registration.pluginId, rawTab, registrationId);
    if (seenTabIds.has(normalized.id)) {
      throw new Error(`Duplicate workspace extension tab id "${normalized.id}" in plugin "${registration.pluginId}"`);
    }
    seenTabIds.add(normalized.id);
    tabs.push(normalized);
  }

  return {
    pluginId: registration.pluginId,
    name,
    description,
    tabs,
    registrationId,
  };
}

function createRegistry(): WorkspaceExtensionRegistry {
  let nextId = 1;
  const extensionsById = new Map<number, RegisteredWorkspaceExtension>();
  const tabsByKey = new Map<string, RegisteredWorkspaceTab>();
  const listeners = new Set<() => void>();
  let tabsSnapshot: readonly RegisteredWorkspaceTab[] = [];
  let extensionsSnapshot: readonly RegisteredWorkspaceExtension[] = [];
  let pluginStateSnapshot: WorkspacePluginStateSnapshot = EMPTY_WORKSPACE_PLUGIN_STATE;

  const notifyListeners = () => {
    for (const listener of listeners) {
      try {
        listener();
      } catch {
        // Isolate subscriber errors.
      }
    }
  };

  const emit = () => {
    tabsByKey.clear();
    // Newer registrations win if the same plugin reloads before the prior disposer runs.
    const orderedExtensions = Array.from(extensionsById.values()).sort(
      (a, b) => a.registrationId - b.registrationId,
    );
    for (const ext of orderedExtensions) {
      for (const tab of ext.tabs) {
        tabsByKey.set(tab.key, tab);
      }
    }

    tabsSnapshot = Array.from(tabsByKey.values()).sort((a, b) => {
      const byTitle = a.title.localeCompare(b.title);
      return byTitle !== 0 ? byTitle : a.key.localeCompare(b.key);
    });

    // Group active extensions by pluginId for the settings overview (latest metadata wins).
    const grouped = new Map<string, { name: string; description?: string; tabs: Map<string, RegisteredWorkspaceTab>; registrationId: number }>();
    for (const ext of orderedExtensions) {
      const prev = grouped.get(ext.pluginId);
      const tabMap = prev?.tabs ?? new Map<string, RegisteredWorkspaceTab>();
      for (const tab of ext.tabs) tabMap.set(tab.key, tab);
      grouped.set(ext.pluginId, {
        name: ext.name !== ext.pluginId || !prev ? ext.name : prev.name,
        description: ext.description ?? prev?.description,
        tabs: tabMap,
        registrationId: ext.registrationId,
      });
    }
    extensionsSnapshot = Array.from(grouped.entries())
      .map(([pluginId, entry]) => ({
        pluginId,
        name: entry.name,
        description: entry.description,
        tabs: Array.from(entry.tabs.values()).sort((a, b) => a.title.localeCompare(b.title)),
        registrationId: entry.registrationId,
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    notifyListeners();
  };

  const registerExtension = (registration: WorkspaceExtensionRegistration): () => void => {
    const registrationId = nextId++;
    const entry = normalizeExtension(registration, registrationId);
    extensionsById.set(registrationId, entry);
    emit();

    let disposed = false;
    return () => {
      if (disposed) return;
      disposed = true;
      if (extensionsById.delete(registrationId)) {
        emit();
      }
    };
  };

  return {
    version: 1,
    registerExtension,
    registerTab(registration: WorkspaceTabRegistration): () => void {
      const { pluginId, ...tab } = registration;
      return registerExtension({ pluginId, tabs: [tab] });
    },
    listExtensions(): readonly RegisteredWorkspaceExtension[] {
      return extensionsSnapshot;
    },
    listTabs(scope?: WorkspaceExtensionScope): readonly RegisteredWorkspaceTab[] {
      if (!scope) return tabsSnapshot;
      return tabsSnapshot.filter((tab) => tab.scopes.includes(scope));
    },
    getTab(key: string): RegisteredWorkspaceTab | undefined {
      return tabsByKey.get(key);
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot(): readonly RegisteredWorkspaceTab[] {
      return tabsSnapshot;
    },
    getExtensionsSnapshot(): readonly RegisteredWorkspaceExtension[] {
      return extensionsSnapshot;
    },
    isPluginEnabled(pluginId: string, target?: WorkspacePluginActivationTarget): boolean {
      return evaluateWorkspacePluginEnabled(pluginStateSnapshot, pluginId, target);
    },
    getPluginStateSnapshot(): WorkspacePluginStateSnapshot {
      return pluginStateSnapshot;
    },
    setPluginState(next: WorkspacePluginStateSnapshot): void {
      if (samePluginState(pluginStateSnapshot, next)) return;
      pluginStateSnapshot = next;
      notifyListeners();
    },
  };
}

export function getWorkspaceExtensionRegistry(): WorkspaceExtensionRegistry {
  const sym = Symbol.for(WORKSPACE_EXTENSIONS_REGISTRY_KEY);
  const host = globalThis as Record<symbol, unknown>;
  const existing = host[sym];
  if (isFullRegistry(existing)) {
    return existing;
  }

  const registry = createRegistry();
  host[sym] = registry;

  // Upgrade an older v1 registry left on globalThis across a hot reload without losing registered extensions.
  if (
    existing !== null
    && typeof existing === "object"
    && (existing as { version?: unknown }).version === 1
    && typeof (existing as { listExtensions?: unknown }).listExtensions === "function"
  ) {
    try {
      const legacyExtensions = (existing as { listExtensions: () => readonly RegisteredWorkspaceExtension[] }).listExtensions();
      for (const ext of legacyExtensions) {
        try {
          registry.registerExtension({
            pluginId: ext.pluginId,
            name: ext.name,
            description: ext.description,
            tabs: ext.tabs.map((tab) => ({
              id: tab.id,
              title: tab.title,
              icon: tab.icon,
              description: tab.description,
              scopes: tab.scopes,
              component: tab.component,
            })),
          });
        } catch {
          // Ignore malformed legacy registrations.
        }
      }
    } catch {
      // Ignore errors from older registry instances.
    }
  }

  // Hydrate any registrations and subscribers queued by external plugins that loaded before Project Workspace.
  if (isPendingBuffer(existing)) {
    for (const item of existing.pending) {
      if (item.disposed) continue;
      try {
        item.dispose = item.kind === "extension"
          ? registry.registerExtension(item.registration)
          : registry.registerTab(item.registration);
      } catch {
        // Ignore malformed early registrations so core startup cannot fail.
      }
    }
    existing.pending.length = 0;

    if (Array.isArray(existing.pendingListeners)) {
      for (const item of existing.pendingListeners) {
        if (item.disposed) continue;
        item.dispose = registry.subscribe(item.listener);
        try {
          item.listener();
        } catch {
          // Isolate subscriber errors.
        }
      }
      existing.pendingListeners.length = 0;
    }
  }

  return registry;
}

export function registerWorkspaceExtension(registration: WorkspaceExtensionRegistration): () => void {
  return getWorkspaceExtensionRegistry().registerExtension(registration);
}

export function registerWorkspaceTab(registration: WorkspaceTabRegistration): () => void {
  return getWorkspaceExtensionRegistry().registerTab(registration);
}
