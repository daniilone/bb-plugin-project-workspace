import { useEffect, useState } from "react";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { EmptyState, LoadingState } from "./empty-state";
import { SshFsPage } from "./sshfs-page";
import { errorMessage } from "./utils";
import { parseWorkspaceRoute, WORKSPACE_PATH } from "./workspace-route";
import { PROJECT_PICKER_PATH, rememberWorkspaceSubPath, workspaceSubPath } from "./workspace-state";

export function WorkspacePage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const path = workspaceSubPath(subPath);
  const project = parseWorkspaceRoute(path);
  useEffect(() => {
    if (path !== subPath) navigate.toPluginPanel(WORKSPACE_PATH, { subPath: path, replace: true });
    rememberWorkspaceSubPath(path);
  }, [navigate, path, subPath]);
  if (project !== null) return <SshFsPage key={project.id} subPath={path} />;
  return <ProjectPicker />;
}

function ProjectPicker() {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const [projects, setProjects] = useState<{ id: string; name: string }[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    let active = true;
    setError(null);
    void sdk.projects.list({ includePersonal: true }).then((items) => {
      if (active) setProjects(items.map(({ id, name }) => ({ id, name })));
    }).catch((cause) => {
      if (active) setError(errorMessage(cause));
    });
    return () => { active = false; };
  }, [sdk, revision]);

  return (
    <main className="h-full overflow-auto p-5 md:p-8">
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold">Projects</h1>
          <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel("mounts")}>Manage SSH connections</Button>
        </div>
        {error !== null ? (
          <EmptyState icon="FolderOpen" title="Could not load projects" description={error} action={<Button variant="outline" onClick={() => setRevision((value) => value + 1)}>Retry</Button>} />
        ) : projects === null ? (
          <LoadingState label="Loading projects…" />
        ) : projects.length === 0 ? (
          <EmptyState icon="FolderOpen" title="No projects" />
        ) : (
          <ul aria-label="Projects" className="grid gap-2 sm:grid-cols-2">
            {projects.map((project) => (
              <li key={project.id}>
                <button type="button" className="flex w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: `project/${project.id}` })}>
                  <Icon name="FolderOpen" className="size-4 shrink-0 text-muted-foreground" />
                  <span className="min-w-0 flex-1 truncate">{project.name}</span>
                  <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>
    </main>
  );
}

export function WorkspaceSidebar({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const project = parseWorkspaceRoute(workspaceSubPath(subPath));
  if (project === null) return null;
  return (
    <nav aria-label="Project navigation" className="space-y-1 p-2">
      <Button variant="ghost" size="sm" className="w-full justify-start" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH })}>All projects</Button>
      {(["files", "threads"] as const).map((view) => (
        <Button
          key={view}
          variant="ghost"
          size="sm"
          aria-current={project.view === view ? "page" : undefined}
          className={cn("w-full justify-start", project.view === view && "bg-accent")}
          onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: `project/${project.id}${view === "threads" ? "/threads" : ""}` })}
        >
          {view === "files" ? "Files" : "Threads"}
        </Button>
      ))}
    </nav>
  );
}

export function LegacySshPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const project = parseWorkspaceRoute(subPath);
  useEffect(() => {
    if (project !== null) navigate.toPluginPanel(WORKSPACE_PATH, { subPath, replace: true });
  }, [navigate, project?.id, subPath]);
  return project === null ? <SshFsPage subPath={subPath} /> : null;
}
