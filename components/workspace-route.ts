import type { ToggleableBuiltInTab } from "../lib/workspace-hierarchy";

export const WORKSPACE_PATH = "workspace";

export const workspaceViews = {
  threads: { title: "Threads", icon: "MessageSquare" },
  files: { title: "Files", icon: "FolderOpen" },
  git: { title: "Git", icon: "GitBranch" },
  "ai-usage": { title: "AI Usage", icon: "ChartColumn" },
} as const;
export type WorkspaceView = keyof typeof workspaceViews;

export const builtInTabMeta: Record<ToggleableBuiltInTab, { title: string; icon: string; description: string }> = {
  files: {
    title: workspaceViews.files.title,
    icon: workspaceViews.files.icon,
    description: "Browse, compare, edit, and transfer local and remote SSH/SFTP project files.",
  },
  git: {
    title: workspaceViews.git.title,
    icon: workspaceViews.git.icon,
    description: "Inspect repository changes, diffs, commits, branches, and history.",
  },
  "ai-usage": {
    title: workspaceViews["ai-usage"].title,
    icon: workspaceViews["ai-usage"].icon,
    description: "Track token usage, sessions, and estimated API cost for projects.",
  },
};

export type SpaceSettingsTab = "general" | "plugins";

export type WorkspacePluginTabRef = {
  pluginId: string;
  tabId: string;
};

export type WorkspaceScopeRoute = {
  kind: "space" | "environment";
  id: string;
  view?: "settings";
  settingsTab?: SpaceSettingsTab;
  threadId?: string;
  pluginTab?: WorkspacePluginTabRef;
};

export function projectViewPath(id: string, view: WorkspaceView) {
  return view === "files" ? "project/" + id : "project/" + id + "/" + view;
}

export function projectPluginTabPath(id: string, pluginId: string, tabId: string) {
  return `project/${id}/ext/${pluginId}/${tabId}`;
}

export function spaceThreadsPath(spaceId: string, threadId?: string) {
  return threadId ? `space/${spaceId}/thread/${threadId}` : `space/${spaceId}/threads`;
}

export function spaceSettingsPath(spaceId: string, tab: SpaceSettingsTab = "general") {
  return tab === "general" ? `space/${spaceId}/settings` : `space/${spaceId}/settings/${tab}`;
}

export function spacePluginsPath(spaceId: string) {
  return spaceSettingsPath(spaceId, "plugins");
}

export function spacePluginTabPath(spaceId: string, pluginId: string, tabId: string) {
  return `space/${spaceId}/ext/${pluginId}/${tabId}`;
}

export function environmentThreadsPath(environmentId: string, threadId?: string) {
  return threadId ? `environment/${environmentId}/thread/${threadId}` : `environment/${environmentId}/threads`;
}

export function environmentPluginTabPath(environmentId: string, pluginId: string, tabId: string) {
  return `environment/${environmentId}/ext/${pluginId}/${tabId}`;
}

export function parseWorkspaceScopeRoute(subPath: string): WorkspaceScopeRoute | null {
  const clean = subPath.replace(/^\//, "");
  const spaceSettings = /^space\/([a-zA-Z0-9_-]+)\/settings(?:\/(general|plugins))?$/.exec(clean);
  if (spaceSettings !== null) {
    return {
      kind: "space",
      id: spaceSettings[1],
      view: "settings",
      settingsTab: (spaceSettings[2] as SpaceSettingsTab | undefined) ?? "general",
    };
  }
  const spacePlugins = /^space\/([a-zA-Z0-9_-]+)\/plugins$/.exec(clean);
  if (spacePlugins !== null) {
    return {
      kind: "space",
      id: spacePlugins[1],
      view: "settings",
      settingsTab: "plugins",
    };
  }
  const route = /^(space|environment)\/([a-zA-Z0-9_-]+)(?:\/threads|\/thread\/([a-zA-Z0-9_-]+)|\/ext\/([a-z0-9][a-z0-9-]{0,63})\/([a-zA-Z0-9_-]{1,64}))?$/.exec(clean);
  if (route === null) return null;
  return {
    kind: route[1] as "space" | "environment",
    id: route[2],
    threadId: route[3],
    ...(route[4] && route[5] ? { pluginTab: { pluginId: route[4], tabId: route[5] } } : {}),
  };
}

export function parseWorkspaceRoute(subPath: string): {
  id: string;
  view: WorkspaceView | "plugin";
  threadId?: string;
  pluginTab?: WorkspacePluginTabRef;
} | null {
  const route = /^project\/([a-zA-Z0-9_-]+)(?:\/(threads|git|ai-usage)|\/thread\/([a-zA-Z0-9_-]+)|\/ext\/([a-z0-9][a-z0-9-]{0,63})\/([a-zA-Z0-9_-]{1,64}))?$/.exec(subPath.replace(/^\//, ""));
  if (route === null) return null;
  if (route[4] && route[5]) {
    return { id: route[1], view: "plugin", pluginTab: { pluginId: route[4], tabId: route[5] } };
  }
  const section = route[2] as WorkspaceView | undefined;
  return { id: route[1], view: route[3] ? "threads" : section ?? "files", threadId: route[3] };
}
