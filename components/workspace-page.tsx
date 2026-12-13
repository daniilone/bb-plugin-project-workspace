import { useCallback, useEffect, useState } from "react";
import { useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { EmptyState, LoadingState } from "./empty-state";
import { ProjectAgents } from "./project-agents";
import { SshFsPage } from "./sshfs-page";
import { errorMessage } from "./utils";
import { parseWorkspaceRoute, projectViewPath, workspaceViews, type WorkspaceView, WORKSPACE_PATH } from "./workspace-route";
import { GLOBAL_AGENTS_PATH, PROJECT_PICKER_PATH, readWorkspaceTabs, rememberWorkspaceSubPath, rememberWorkspaceTabs, workspaceSubPath } from "./workspace-state";

type WorkspaceProject = { id: string; name: string };

export function WorkspacePage({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const path = workspaceSubPath(subPath);
  const project = parseWorkspaceRoute(path);
  const projectId = project?.id;
  const projectSection = project?.view;
  const [tabs, setTabs] = useState(readWorkspaceTabs);
  const [projects, setProjects] = useState<WorkspaceProject[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [revision, setRevision] = useState(0);
  const revealActiveTab = useCallback((element: HTMLLIElement | null) => {
    element?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, []);

  useEffect(() => {
    if (path !== subPath) navigate.toPluginPanel(WORKSPACE_PATH, { subPath: path, replace: true });
    rememberWorkspaceSubPath(path);
  }, [navigate, path, subPath]);

  useEffect(() => {
    if (projectId === undefined || projectSection === undefined) return;
    const sectionPath = projectViewPath(projectId, projectSection);
    setTabs((previous) => {
      const current = previous.find((tab) => tab.projectId === projectId);
      if (current?.path === sectionPath) return previous;
      const tab = { projectId, path: sectionPath };
      return current === undefined ? [...previous, tab] : previous.map((entry) => entry === current ? tab : entry);
    });
  }, [projectId, projectSection]);

  useEffect(() => { rememberWorkspaceTabs(tabs); }, [tabs]);

  useEffect(() => {
    const controller = new AbortController();
    setError(null);
    void sdk.projects.list({ includePersonal: true, signal: controller.signal }).then((items) => {
      if (!controller.signal.aborted) setProjects(items.map(({ id, name }) => ({ id, name })));
    }).catch((cause) => {
      if (!controller.signal.aborted) setError(errorMessage(cause));
    });
    return () => controller.abort();
  }, [sdk, revision]);

  const projectNames = new Map(projects?.map(({ id, name }) => [id, name]));
  const openProject = (id: string) => {
    const existing = tabs.find((tab) => tab.projectId === id);
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: existing?.path ?? `project/${id}/threads` });
  };
  const closeProject = (index: number) => {
    const remaining = tabs.filter((_, tabIndex) => tabIndex !== index);
    setTabs(remaining);
    rememberWorkspaceTabs(remaining);
    if (tabs[index].projectId === projectId) {
      const nextPath = (remaining[index] ?? remaining[index - 1])?.path ?? PROJECT_PICKER_PATH;
      rememberWorkspaceSubPath(nextPath);
      navigate.toPluginPanel(WORKSPACE_PATH, { subPath: nextPath, replace: true });
    }
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      {tabs.length > 0 ? (
        <nav aria-label="Open projects" className="shrink-0 border-b border-border bg-card/40 px-2 py-1.5">
          <ul className="flex min-w-0 items-center gap-1 overflow-x-auto p-1">
            {tabs.map((tab, index) => {
              const active = tab.projectId === projectId;
              const name = projectNames.get(tab.projectId) ?? tab.projectId;
              return (
                <li key={tab.projectId} ref={active ? revealActiveTab : undefined} className={cn("flex max-w-56 shrink-0 items-center rounded-md border border-transparent transition-colors hover:bg-state-hover", active && "border-border bg-accent")}>
                  <Button variant="ghost" size="sm" className="min-w-0 justify-start px-2 hover:bg-transparent" aria-current={active ? "page" : undefined} title={name} onClick={() => { if (!active) openProject(tab.projectId); }}>
                    <span className="truncate">{name}</span>
                  </Button>
                  <Button variant="ghost" size="icon" className="mr-0.5 size-7 shrink-0 text-muted-foreground hover:bg-transparent" aria-label={`Close ${name}`} title={`Close ${name}`} onClick={() => closeProject(index)}>
                    <Icon name="X" aria-hidden="true" />
                  </Button>
                </li>
              );
            })}
            <li className="shrink-0">
              <Button variant="ghost" size="sm" className="px-2" aria-current={path === PROJECT_PICKER_PATH ? "page" : undefined} onClick={() => {
                if (path === PROJECT_PICKER_PATH) return;
                setRevision((value) => value + 1);
                navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH });
              }}>
                <Icon name="Plus" aria-hidden="true" />
                Open project
              </Button>
            </li>
          </ul>
        </nav>
      ) : null}
      <div className="min-h-0 min-w-0 flex-1">
        {path === GLOBAL_AGENTS_PATH ? (
          <main className="flex h-full min-h-0 flex-col">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 py-3">
              <h1 className="text-xl font-semibold">Global agent profiles</h1>
              <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH })}>Back to projects</Button>
            </div>
            <ProjectAgents />
          </main>
        ) : project === null ? (
          <ProjectPicker projects={projects} error={error} onOpen={openProject} onRetry={() => setRevision((value) => value + 1)} />
        ) : <SshFsPage key={project.id} subPath={path} projectName={projectNames.get(project.id)} />}
      </div>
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
            <Button variant="ghost" size="sm" onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: GLOBAL_AGENTS_PATH })}>Global agent profiles</Button>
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

export function WorkspaceSidebar({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const project = parseWorkspaceRoute(workspaceSubPath(subPath));
  if (project === null) return null;
  return (
    <nav aria-label="Project navigation" className="space-y-1 p-2">
      {(Object.keys(workspaceViews) as WorkspaceView[]).map((view) => (
        <Button
          key={view}
          variant="ghost"
          size="sm"
          aria-current={project.view === view ? "page" : undefined}
          className={cn("w-full justify-start", project.view === view && "bg-accent")}
          onClick={() => navigate.toPluginPanel(WORKSPACE_PATH, { subPath: projectViewPath(project.id, view) })}
        >
          {workspaceViews[view]}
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
