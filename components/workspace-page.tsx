import { useEffect, useMemo, useState } from "react";
import { useBbNavigate } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import {
  effectiveAssignmentForProject,
  environmentsForSpace,
  findScopeByBackingProjectId,
  type HierarchyAction,
  type WorkspaceHierarchy,
} from "../lib/workspace-hierarchy";
import { EmptyState, LoadingState } from "./empty-state";
import { SshFsPage } from "./sshfs-page";
import { useWorkspaceHierarchy } from "./workspace-hierarchy";
import { HierarchyDialog, type HierarchyDialogAction } from "./workspace-hierarchy-dialogs";
import { refreshWorkspaceProjects, useWorkspaceProjects, visibleWorkspaceProjects, type WorkspaceProject } from "./workspace-projects";
import {
  environmentThreadsPath,
  parseWorkspaceRoute,
  parseWorkspaceScopeRoute,
  spaceThreadsPath,
  WORKSPACE_PATH,
} from "./workspace-route";
import { WorkspaceScopePage } from "./workspace-scope-page";
import {
  PROJECT_PICKER_PATH,
  rememberWorkspaceProjectPath,
  rememberWorkspaceSubPath,
  workspaceProjectPath,
  workspaceSubPath,
} from "./workspace-state";

export function WorkspacePage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const path = workspaceSubPath(subPath);
  const project = parseWorkspaceRoute(path);
  const scope = parseWorkspaceScopeRoute(path);
  const projectId = project?.id;
  const projectSection = project?.view;
  const projectPluginTab = project?.pluginTab;
  const projectThreadId = project?.threadId;
  const isPicker = project === null && scope === null;
  const { projects, error } = useWorkspaceProjects(isPicker);
  const { hierarchy, loaded: hierarchyLoaded, mutate: mutateHierarchy } = useWorkspaceHierarchy();

  const backingScope = useMemo(
    () => (projectId ? findScopeByBackingProjectId(hierarchy, projectId) : null),
    [hierarchy, projectId],
  );

  useEffect(() => {
    if (backingScope !== null && projectId !== undefined) {
      const target = backingScope.kind === "space"
        ? spaceThreadsPath(backingScope.space.id, projectThreadId)
        : environmentThreadsPath(backingScope.environment.id, projectThreadId);
      navigate.toPluginPanel(WORKSPACE_PATH, { subPath: target, replace: true });
      return;
    }
    if (path !== subPath) navigate.toPluginPanel(WORKSPACE_PATH, { subPath: path, replace: true });
    rememberWorkspaceSubPath(path);
  }, [backingScope, navigate, path, projectId, projectThreadId, subPath]);

  useEffect(() => {
    if (projectId !== undefined && projectSection !== undefined && backingScope === null) {
      rememberWorkspaceProjectPath(projectId, projectSection, projectPluginTab);
    }
  }, [backingScope, projectId, projectPluginTab, projectSection]);

  const openProject = (id: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: workspaceProjectPath(id) });
  };

  return (
    <div className="h-full min-h-0 min-w-0">
      {scope !== null ? (
        <WorkspaceScopePage
          route={scope}
          hierarchy={hierarchy}
          hierarchyLoaded={hierarchyLoaded}
          projects={projects}
          onMutate={mutateHierarchy}
        />
      ) : project === null ? (
        <ProjectPicker
          projects={projects}
          hierarchy={hierarchy}
          error={error}
          onOpen={openProject}
          onOpenSpace={(spaceId) => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceThreadsPath(spaceId) })}
          onOpenEnvironment={(envId) => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: environmentThreadsPath(envId) })}
          onMutate={mutateHierarchy}
          onRetry={refreshWorkspaceProjects}
        />
      ) : backingScope !== null ? (
        <LoadingState label="Opening workspace…" />
      ) : (
        <SshFsPage
          key={project.id}
          subPath={path}
          projectName={projects?.find(({ id }) => id === project.id)?.name}
          hierarchy={hierarchy}
          hierarchyLoaded={hierarchyLoaded}
          onMutateHierarchy={mutateHierarchy}
        />
      )}
    </div>
  );
}

function ProjectPicker({ projects, hierarchy, error, onOpen, onOpenSpace, onOpenEnvironment, onMutate, onRetry }: {
  projects: WorkspaceProject[] | null;
  hierarchy: WorkspaceHierarchy;
  error: string | null;
  onOpen: (id: string) => void;
  onOpenSpace: (spaceId: string) => void;
  onOpenEnvironment: (envId: string) => void;
  onMutate: (action: HierarchyAction) => Promise<unknown>;
  onRetry: () => void;
}) {
  const [dialog, setDialog] = useState<HierarchyDialogAction | null>(null);
  const visibleProjects = useMemo(
    () => visibleWorkspaceProjects(projects, hierarchy),
    [projects, hierarchy],
  );
  const unassignedProjects = useMemo(
    () => visibleProjects.filter((project) => effectiveAssignmentForProject(hierarchy, project.id) === null),
    [visibleProjects, hierarchy],
  );

  return (
    <main className="h-full overflow-auto p-5 md:p-8">
      <div className="mx-auto max-w-3xl space-y-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-xl font-semibold">Projects</h1>
          <div className="flex flex-wrap gap-1">
            <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: "create_space" })}>New workspace</Button>
          </div>
        </div>
        {error !== null ? (
          <EmptyState icon="FolderOpen" title="Could not load projects" description={error} action={<Button variant="outline" onClick={onRetry}>Retry</Button>} />
        ) : projects === null ? (
          <LoadingState label="Loading projects…" />
        ) : visibleProjects.length === 0 && hierarchy.spaces.length === 0 ? (
          <EmptyState icon="FolderOpen" title="No projects" />
        ) : (
          <div className="space-y-6">
            {hierarchy.spaces.length > 0 && (
              <section aria-label="Workspaces" className="space-y-3">
                <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Workspaces</h2>
                <div className="space-y-3">
                  {hierarchy.spaces.map((space) => {
                    const envs = environmentsForSpace(hierarchy, space.id);
                    const directProjects = visibleProjects.filter((project) => {
                      const assignment = effectiveAssignmentForProject(hierarchy, project.id);
                      return assignment?.kind === "space" && assignment.spaceId === space.id;
                    });
                    return (
                      <div key={space.id} className="rounded-lg border border-border bg-card p-4 space-y-3">
                        <div className="flex items-center justify-between gap-2">
                          <button
                            type="button"
                            className="flex min-w-0 items-center gap-2 text-left text-base font-semibold hover:underline"
                            onClick={() => onOpenSpace(space.id)}
                          >
                            <span className="truncate">{space.name}</span>
                            <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" />
                          </button>
                          <Button variant="ghost" size="sm" onClick={() => setDialog({ kind: "create_environment", space })}>
                            + Environment
                          </Button>
                        </div>
                        {directProjects.length === 0 && envs.length === 0 ? (
                          <p className="text-xs text-muted-foreground">No projects or environments yet.</p>
                        ) : (
                          <div className="space-y-3">
                            {directProjects.length > 0 && (
                              <ul className="grid gap-1.5 sm:grid-cols-2">
                                {directProjects.map((project) => (
                                  <li key={project.id}>
                                    <button
                                      type="button"
                                      className="flex w-full min-w-0 items-center gap-2 rounded-md border border-border/70 bg-background/60 px-3 py-2 text-left text-xs font-medium hover:bg-accent"
                                      onClick={() => onOpen(project.id)}
                                    >
                                      <Icon name="FolderOpen" className="size-3.5 shrink-0 text-muted-foreground" />
                                      <span className="min-w-0 flex-1 truncate">{project.name}</span>
                                    </button>
                                  </li>
                                ))}
                              </ul>
                            )}
                            {envs.length > 0 && (
                              <div className="grid gap-2 sm:grid-cols-2">
                                {envs.map((env) => {
                                  const envProjects = visibleProjects.filter((project) => {
                                    const assignment = effectiveAssignmentForProject(hierarchy, project.id);
                                    return assignment?.kind === "environment" && assignment.environmentId === env.id;
                                  });
                                  return (
                                    <div key={env.id} className="rounded-md border border-border/70 bg-background/60 p-3 space-y-2">
                                      <button
                                        type="button"
                                        className="flex w-full min-w-0 items-center justify-between gap-2 text-left text-sm font-medium hover:underline"
                                        onClick={() => onOpenEnvironment(env.id)}
                                      >
                                        <span className="truncate">{env.name}</span>
                                        <Icon name="ChevronRight" className="size-3.5 shrink-0 text-muted-foreground" />
                                      </button>
                                      {envProjects.length === 0 ? (
                                        <p className="text-xs text-muted-foreground">No projects</p>
                                      ) : (
                                        <ul className="space-y-1">
                                          {envProjects.map((project) => (
                                            <li key={project.id}>
                                              <button
                                                type="button"
                                                className="flex w-full min-w-0 items-center gap-2 rounded px-2 py-1 text-left text-xs hover:bg-accent"
                                                onClick={() => onOpen(project.id)}
                                              >
                                                <Icon name="FolderOpen" className="size-3.5 shrink-0 text-muted-foreground" />
                                                <span className="min-w-0 flex-1 truncate">{project.name}</span>
                                              </button>
                                            </li>
                                          ))}
                                        </ul>
                                      )}
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </section>
            )}
            {unassignedProjects.length > 0 && (
              <section aria-label="Projects" className="space-y-2">
                {hierarchy.spaces.length > 0 && (
                  <h2 className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Other projects</h2>
                )}
                <ul aria-label="Projects" className="grid gap-2 sm:grid-cols-2">
                  {unassignedProjects.map((project) => (
                    <li key={project.id}>
                      <button type="button" className="flex w-full min-w-0 items-center gap-3 rounded-lg border border-border bg-card px-4 py-3 text-left text-sm font-medium hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" onClick={() => onOpen(project.id)}>
                        <Icon name="FolderOpen" className="size-4 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 flex-1 truncate">{project.name}</span>
                        <Icon name="ChevronRight" className="size-4 shrink-0 text-muted-foreground" />
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </div>
        )}
      </div>
      {dialog !== null && (
        <HierarchyDialog
          action={dialog}
          hierarchy={hierarchy}
          onMutate={onMutate}
          onClose={() => setDialog(null)}
        />
      )}
    </main>
  );
}
