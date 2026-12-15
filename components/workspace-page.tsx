import { useEffect } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { EmptyState, LoadingState } from "./empty-state";
import { ProjectAgents } from "./project-agents";
import { SshFsPage } from "./sshfs-page";
import { refreshWorkspaceProjects, useWorkspaceProjects, type WorkspaceProject } from "./workspace-projects";
import { parseWorkspaceRoute, WORKSPACE_PATH } from "./workspace-route";
import { GLOBAL_AGENTS_PATH, PROJECT_PICKER_PATH, rememberWorkspaceProjectPath, rememberWorkspaceSubPath, workspaceProjectPath, workspaceSubPath } from "./workspace-state";

export function WorkspacePage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const path = workspaceSubPath(subPath);
  const project = parseWorkspaceRoute(path);
  const projectId = project?.id;
  const projectSection = project?.view;
  const { projects, error } = useWorkspaceProjects(project === null && path !== GLOBAL_AGENTS_PATH);

  useEffect(() => {
    if (path !== subPath) navigate.toPluginPanel(WORKSPACE_PATH, { subPath: path, replace: true });
    rememberWorkspaceSubPath(path);
  }, [navigate, path, subPath]);

  useEffect(() => {
    if (projectId !== undefined && projectSection !== undefined) rememberWorkspaceProjectPath(projectId, projectSection);
  }, [projectId, projectSection]);

  const openProject = (id: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: workspaceProjectPath(id) });
  };

  return (
    <div className="h-full min-h-0 min-w-0">
      {path === GLOBAL_AGENTS_PATH ? (
        <main className="flex h-full min-h-0 flex-col">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-3">
            <h1 className="text-xl font-semibold">Orchestrator</h1>
            <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH })}>Back to projects</Button>
          </div>
          <ProjectAgents />
        </main>
      ) : project === null ? (
        <ProjectPicker projects={projects} error={error} onOpen={openProject} onRetry={refreshWorkspaceProjects} />
      ) : <SshFsPage key={project.id} subPath={path} projectName={projects?.find(({ id }) => id === project.id)?.name} />}
    </div>
  );
}

function ProjectPicker({ projects, error, onOpen, onRetry }: {
  projects: WorkspaceProject[] | null;
  error: string | null;
  onOpen: (id: string) => void;
  onRetry: () => void;
}) {
  const navigate = useBbNavigate();
  return (
    <main className="h-full overflow-auto p-5 md:p-8">
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold">Projects</h1>
          <div className="flex flex-wrap gap-1">
            <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: GLOBAL_AGENTS_PATH })}>Orchestrator</Button>
            <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel("mounts")}>Manage SSH connections</Button>
          </div>
        </div>
        {error !== null ? (
          <EmptyState icon="FolderOpen" title="Could not load projects" description={error} action={<Button variant="outline" onClick={onRetry}>Retry</Button>} />
        ) : projects === null ? (
          <LoadingState label="Loading projects…" />
        ) : projects.length === 0 ? (
          <EmptyState icon="FolderOpen" title="No projects" />
        ) : (
          <ul aria-label="Projects" className="grid gap-2 sm:grid-cols-2">
            {projects.map((project) => (
              <li key={project.id}>
                <button type="button" className="flex w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onOpen(project.id)}>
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

export function LegacySshPage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const project = parseWorkspaceRoute(subPath);
  useEffect(() => {
    if (project !== null) navigate.toPluginPanel(WORKSPACE_PATH, { subPath, replace: true });
  }, [navigate, project?.id, subPath]);
  return project === null ? <SshFsPage subPath={subPath} /> : null;
}
