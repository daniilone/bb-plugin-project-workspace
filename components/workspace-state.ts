import {
  parseWorkspaceRoute,
  parseWorkspaceScopeRoute,
  projectPluginTabPath,
  projectViewPath,
  type WorkspacePluginTabRef,
  type WorkspaceView,
} from "./workspace-route";

export const PROJECT_PICKER_PATH = "projects";
const locationKey = "project-workspace:workspace-location";
const projectPathsKey = "project-workspace:workspace-tabs";

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch {}
}

export function workspaceSubPath(subPath: string): string {
  if (subPath !== "" && subPath !== "/") return subPath;
  const last = read(locationKey);
  return last !== null && (last === PROJECT_PICKER_PATH || parseWorkspaceRoute(last) !== null || parseWorkspaceScopeRoute(last) !== null) ? last : subPath;
}

export function rememberWorkspaceSubPath(subPath: string): void {
  if (subPath === PROJECT_PICKER_PATH || parseWorkspaceRoute(subPath) !== null || parseWorkspaceScopeRoute(subPath) !== null) write(locationKey, subPath);
}

function readWorkspaceProjectPaths(): Map<string, string> {
  const paths = new Map<string, string>();
  try {
    const saved: unknown = JSON.parse(read(projectPathsKey) ?? "[]");
    if (Array.isArray(saved)) {
      for (const path of saved) {
        if (typeof path !== "string") continue;
        const project = parseWorkspaceRoute(path);
        if (project !== null) paths.set(project.id, path);
      }
    }
  } catch {}
  return paths;
}

export function workspaceProjectPath(projectId: string): string {
  return readWorkspaceProjectPaths().get(projectId) ?? projectViewPath(projectId, "threads");
}

export function rememberWorkspaceProjectPath(
  projectId: string,
  view: WorkspaceView | "plugin",
  pluginTab?: WorkspacePluginTabRef,
): void {
  const paths = readWorkspaceProjectPaths();
  const path = view === "plugin" && pluginTab
    ? projectPluginTabPath(projectId, pluginTab.pluginId, pluginTab.tabId)
    : view === "plugin"
      ? projectViewPath(projectId, "files")
      : projectViewPath(projectId, view);
  if (paths.get(projectId) === path) return;
  paths.set(projectId, path);
  write(projectPathsKey, JSON.stringify([...paths.values()]));
}

export function readWorkspaceThread(projectId: string): string | undefined {
  return read(`project-workspace:workspace-thread:${projectId}`) ?? undefined;
}

export function rememberWorkspaceThread(projectId: string, threadId: string | undefined): void {
  const key = `project-workspace:workspace-thread:${projectId}`;
  if (threadId === undefined) {
    try { window.localStorage.removeItem(key); } catch {}
    return;
  }
  write(key, threadId);
}

export function readWorkspaceFolders(projectId: string): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(read(`project-workspace:workspace-folders:${projectId}`) ?? "{}");
    if (saved === null || typeof saved !== "object" || Array.isArray(saved)) return {};
    return Object.fromEntries(Object.entries(saved).filter((entry): entry is [string, string] =>
      typeof entry[1] === "string" && entry[1].split("/").every((part) => part !== ".." && part !== "."),
    ));
  } catch {
    return {};
  }
}

export function rememberWorkspaceFolder(projectId: string, key: string, path: string): void {
  write(`project-workspace:workspace-folders:${projectId}`, JSON.stringify({ ...readWorkspaceFolders(projectId), [key]: path }));
}

const collapsedHierarchyKey = "project-workspace:collapsed-hierarchy";

export function readCollapsedHierarchyNodes(): Set<string> {
  try {
    const saved: unknown = JSON.parse(read(collapsedHierarchyKey) ?? "[]");
    if (Array.isArray(saved)) return new Set(saved.filter((id): id is string => typeof id === "string"));
  } catch {}
  return new Set();
}

export function rememberCollapsedHierarchyNodes(nodes: ReadonlySet<string>): void {
  write(collapsedHierarchyKey, JSON.stringify([...nodes]));
}

export type SettingsScopeTarget = {
  kind: "space" | "environment" | "project";
  id: string;
};

const settingsScopeTargetKey = "project-workspace:settings-scope-target";

export function readSettingsScopeTarget(): SettingsScopeTarget | null {
  try {
    const saved: unknown = JSON.parse(read(settingsScopeTargetKey) ?? "null");
    if (
      saved !== null
      && typeof saved === "object"
      && !Array.isArray(saved)
      && ((saved as { kind?: unknown }).kind === "space"
        || (saved as { kind?: unknown }).kind === "environment"
        || (saved as { kind?: unknown }).kind === "project")
      && typeof (saved as { id?: unknown }).id === "string"
      && (saved as { id: string }).id.length > 0
    ) {
      return {
        kind: (saved as { kind: "space" | "environment" | "project" }).kind,
        id: (saved as { id: string }).id,
      };
    }
  } catch {}
  return null;
}

export function rememberSettingsScopeTarget(target: SettingsScopeTarget | null): void {
  if (target === null) {
    try { window.localStorage.removeItem(settingsScopeTargetKey); } catch {}
    return;
  }
  write(settingsScopeTargetKey, JSON.stringify(target));
}
