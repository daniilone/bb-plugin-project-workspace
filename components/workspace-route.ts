export const WORKSPACE_PATH = "workspace";

export const workspaceViews = {
  threads: "Threads",
  agents: "Agent profiles",
  files: "Files",
  git: "Git",
  "ai-usage": "AI Usage",
} as const;
export type WorkspaceView = keyof typeof workspaceViews;

export function projectViewPath(id: string, view: WorkspaceView) {
  return view === "files" ? "project/" + id : "project/" + id + "/" + view;
}

export function parseWorkspaceRoute(subPath: string): {
  id: string;
  view: WorkspaceView;
  threadId?: string;
} | null {
  const route = /^project\/([a-zA-Z0-9_-]+)(?:\/(threads|git|ai-usage)|\/thread\/([a-zA-Z0-9_-]+)|\/(agents)(?:\/([a-zA-Z0-9_-]+))?)?$/.exec(subPath.replace(/^\//, ""));
  if (route === null) return null;
  if (route[4]) return { id: route[1], view: route[5] ? "threads" : "agents", threadId: route[5] };
  const section = route[2] as WorkspaceView | undefined;
  return { id: route[1], view: route[3] ? "threads" : section ?? "files", threadId: route[3] };
}
