import { parseWorkspaceRoute } from "./workspace-route";

export const PROJECT_PICKER_PATH = "projects";
export const GLOBAL_AGENTS_PATH = "agent-profiles";
const locationKey = "project-workspace:workspace-location";
const tabsKey = "project-workspace:workspace-tabs";

export interface WorkspaceTab {
  projectId: string;
  path: string;
}

function read(key: string): string | null {
  try { return window.localStorage.getItem(key); } catch { return null; }
}

function write(key: string, value: string): void {
  try { window.localStorage.setItem(key, value); } catch {}
}

export function workspaceSubPath(subPath: string): string {
  if (subPath !== "" && subPath !== "/") return subPath;
  const last = read(locationKey);
  return last !== null && (last === PROJECT_PICKER_PATH || last === GLOBAL_AGENTS_PATH || parseWorkspaceRoute(last) !== null) ? last : subPath;
}

export function rememberWorkspaceSubPath(subPath: string): void {
  if (subPath === PROJECT_PICKER_PATH || subPath === GLOBAL_AGENTS_PATH || parseWorkspaceRoute(subPath) !== null) write(locationKey, subPath);
}

export function readWorkspaceTabs(): WorkspaceTab[] {
  try {
    const saved: unknown = JSON.parse(read(tabsKey) ?? "[]");
    if (!Array.isArray(saved)) return [];
    const tabs = new Map<string, WorkspaceTab>();
    for (const path of saved) {
      if (typeof path !== "string") continue;
      const project = parseWorkspaceRoute(path);
      if (project !== null) tabs.set(project.id, { projectId: project.id, path });
    }
    return [...tabs.values()];
  } catch {
    return [];
  }
}

export function rememberWorkspaceTabs(tabs: readonly WorkspaceTab[]): void {
  write(tabsKey, JSON.stringify(tabs.map((tab) => tab.path)));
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
