export const WORKSPACE_PATH = "workspace";

export function parseWorkspaceRoute(subPath: string): {
  id: string;
  view: "files" | "threads";
  threadId?: string;
} | null {
  const route = /^project\/([a-zA-Z0-9_-]+)(?:\/(threads)|\/thread\/([a-zA-Z0-9_-]+))?$/.exec(subPath.replace(/^\//, ""));
  if (route === null) return null;
  return { id: route[1], view: route[2] || route[3] ? "threads" : "files", threadId: route[3] };
}
