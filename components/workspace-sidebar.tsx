import { useCallback, useMemo, useState } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import {
  experimental_resolveThreadStatus as resolveThreadStatus,
  experimental_useSidebarThreads as useSidebarThreads,
  useBbNavigate,
  useSdk,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { cn } from "@/lib/utils";
import {
  defaultSpaceForHierarchy,
  effectiveAssignmentForProject,
  environmentsForSpace,
  projectIdsForEnvironment,
  projectIdsForSpace,
  type WorkspaceEnvironment,
  type WorkspaceSpace,
} from "../lib/workspace-hierarchy";
import { LoadingState } from "./empty-state";
import { errorMessage } from "./utils";
import { useWorkspaceHierarchy } from "./workspace-hierarchy";
import { HierarchyDialog, type HierarchyDialogAction } from "./workspace-hierarchy-dialogs";
import { WorkspaceProjectEditor, type WorkspaceProjectAction } from "./workspace-project-editor";
import { refreshWorkspaceProjects, useWorkspaceProjects, visibleWorkspaceProjects, type WorkspaceProject } from "./workspace-projects";
import {
  environmentThreadsPath,
  parseWorkspaceRoute,
  parseWorkspaceScopeRoute,
  spaceThreadsPath,
  WORKSPACE_PATH,
} from "./workspace-route";
import {
  PROJECT_PICKER_PATH,
  readCollapsedHierarchyNodes,
  rememberCollapsedHierarchyNodes,
  rememberSettingsScopeTarget,
  rememberWorkspaceSubPath,
  workspaceProjectPath,
  workspaceSubPath,
} from "./workspace-state";

const menuItemClass = "cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active data-[disabled]:opacity-50";

function SpaceGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cn("size-4 shrink-0", className)} aria-hidden="true">
      <polygon points="12 2 2 7 12 12 22 7 12 2" />
      <polyline points="2 12 12 17 22 12" />
      <polyline points="2 17 12 22 22 17" />
    </svg>
  );
}

function EnvironmentGlyph({ className }: { className?: string }) {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" className={cn("size-4 shrink-0", className)} aria-hidden="true">
      <rect x="3" y="4" width="18" height="6" rx="1.5" />
      <rect x="3" y="14" width="18" height="6" rx="1.5" />
      <line x1="7" y1="7" x2="7.01" y2="7" />
      <line x1="7" y1="17" x2="7.01" y2="17" />
    </svg>
  );
}

function summarizeProjectActivity(threads: readonly PluginSidebarThread[]) {
  const threadsByProject = new Map<string, PluginSidebarThread[]>();
  for (const thread of threads) {
    if (thread.isArchived || thread.isHidden) continue;
    const projectThreads = threadsByProject.get(thread.projectId);
    if (projectThreads === undefined) threadsByProject.set(thread.projectId, [thread]);
    else projectThreads.push(thread);
  }
  return new Map(Array.from(threadsByProject, ([projectId, projectThreads]) => {
    const { isWorking } = resolveThreadStatus({
      thread: null,
      hiddenThreads: projectThreads,
      hasUnsubmittedDraft: false,
      rowStatus: null,
    });
    return [projectId, { isWorking, isUnread: projectThreads.some((thread) => thread.isUnread) }];
  }));
}

export function WorkspaceSidebar({ subPath }: { subPath: string }) {
  const navigate = useBbNavigate();
  const sdk = useSdk();
  const portalScope = usePortalScopeProps();
  const { threads } = useSidebarThreads();
  const projectActivity = useMemo(() => summarizeProjectActivity(threads), [threads]);
  const path = workspaceSubPath(subPath);
  const projectId = parseWorkspaceRoute(path)?.id;
  const scopeRoute = parseWorkspaceScopeRoute(path);
  const isPicker = projectId === undefined && scopeRoute === null;
  const { projects, error, refreshing } = useWorkspaceProjects(isPicker);
  const { hierarchy, mutate: mutateHierarchy } = useWorkspaceHierarchy();
  const [query, setQuery] = useState("");
  const [collapsedNodes, setCollapsedNodes] = useState(readCollapsedHierarchyNodes);
  const [editor, setEditor] = useState<WorkspaceProjectAction | null>(null);
  const [hierarchyDialog, setHierarchyDialog] = useState<HierarchyDialogAction | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [draggedSpaceId, setDraggedSpaceId] = useState<string | null>(null);
  const [draggedEnv, setDraggedEnv] = useState<{ id: string; spaceId: string } | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const visibleProjects = useMemo(
    () => visibleWorkspaceProjects(projects, hierarchy),
    [projects, hierarchy],
  );
  const hasEnvironments = hierarchy.environments.length > 0;
  const hasSpaces = hierarchy.spaces.length > 0;

  const search = query.trim().toLocaleLowerCase();
  const matches = useMemo(
    () => visibleProjects.filter(({ name }) => name.toLocaleLowerCase().includes(search)),
    [visibleProjects, search],
  );
  const assignmentFor = useCallback(
    (id: string) => effectiveAssignmentForProject(hierarchy, id),
    [hierarchy],
  );
  const assignmentKeyFor = useCallback((id: string): string => {
    const assignment = assignmentFor(id);
    if (!assignment) return "unassigned";
    return assignment.kind === "environment"
      ? `env:${assignment.environmentId}`
      : `space:${assignment.spaceId}`;
  }, [assignmentFor]);

  const unassignedMatches = useMemo(
    () => matches.filter(({ id }) => assignmentFor(id) === null),
    [matches, assignmentFor],
  );
  const order = visibleProjects.filter(({ kind }) => kind !== "personal").map(({ id }) => id);
  const canReorder = !moving && !refreshing && error === null;
  const revealActiveProject = useCallback((element: HTMLLIElement | null) => {
    element?.scrollIntoView({ block: "nearest" });
  }, []);

  const selectProject = (id: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: workspaceProjectPath(id) });
  };

  const selectSpace = (spaceId: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: spaceThreadsPath(spaceId) });
  };

  const selectEnvironment = (environmentId: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: environmentThreadsPath(environmentId) });
  };

  const toggleCollapse = (nodeId: string) => {
    setCollapsedNodes((prev) => {
      const next = new Set(prev);
      if (!next.delete(nodeId)) next.add(nodeId);
      rememberCollapsedHierarchyNodes(next);
      return next;
    });
  };

  const canDropOnProject = (id: string) => draggedId !== null && draggedId !== id && canReorder
    && assignmentKeyFor(draggedId) === assignmentKeyFor(id);

  const endDrag = () => {
    setDraggedId(null);
    setDraggedSpaceId(null);
    setDraggedEnv(null);
    setDropTarget(null);
  };

  const moveProject = async (id: string, targetId: string) => {
    if (!canReorder || id === targetId) return;
    const remaining = order.filter((entry) => entry !== id);
    const targetIndex = remaining.indexOf(targetId);
    if (targetIndex === -1 || !order.includes(id)) return;
    const position = targetIndex + Number(order.indexOf(id) < order.indexOf(targetId));

    setMoving(true);
    setMoveError(null);
    try {
      await sdk.projects.reorder({
        projectId: id,
        previousProjectId: remaining[position - 1] ?? null,
        nextProjectId: remaining[position] ?? null,
      });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      refreshWorkspaceProjects();
      setMoving(false);
    }
  };

  const assignProjectToEnv = async (id: string, environmentId: string | null) => {
    const current = assignmentFor(id);
    const currentEnvId = current?.kind === "environment" ? current.environmentId : null;
    if (moving || (environmentId !== null && currentEnvId === environmentId)) return;
    setMoving(true);
    setMoveError(null);
    try {
      await mutateHierarchy({ action: "assign_project", projectId: id, environmentId });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      setMoving(false);
    }
  };

  const assignProjectToSpace = async (id: string, spaceId: string) => {
    const current = assignmentFor(id);
    if (moving || (current?.kind === "space" && current.spaceId === spaceId)) return;
    setMoving(true);
    setMoveError(null);
    try {
      await mutateHierarchy({ action: "assign_project", projectId: id, spaceId });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      setMoving(false);
    }
  };

  const reorderSpace = async (spaceId: string, targetSpaceId: string, after = false) => {
    setMoving(true);
    setMoveError(null);
    try {
      await mutateHierarchy({ action: "reorder_space", spaceId, targetSpaceId, after });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      setMoving(false);
    }
  };

  const reorderEnvironment = async (environmentId: string, targetEnvironmentId: string, after = false) => {
    setMoving(true);
    setMoveError(null);
    try {
      await mutateHierarchy({ action: "reorder_environment", environmentId, targetEnvironmentId, after });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      setMoving(false);
    }
  };

  const syncScopeFolders = async (target: { spaceId?: string; environmentId?: string }) => {
    setMoving(true);
    setMoveError(null);
    try {
      await mutateHierarchy({ action: "sync_folders", ...target });
    } catch (cause) {
      setMoveError(errorMessage(cause));
    } finally {
      setMoving(false);
    }
  };

  const finishEdit = (id: string) => {
    const currentEditor = editor;
    if (currentEditor?.kind === "create") {
      setQuery("");
      if (currentEditor.target?.environmentId) {
        void assignProjectToEnv(id, currentEditor.target.environmentId);
      } else if (currentEditor.target?.spaceId) {
        void assignProjectToSpace(id, currentEditor.target.spaceId);
      } else {
        const defaultSpace = defaultSpaceForHierarchy(hierarchy);
        if (defaultSpace) {
          void mutateHierarchy({ action: "assign_project", projectId: id, spaceId: defaultSpace.id }).catch(() => {});
        }
      }
      selectProject(id);
    }
    if (currentEditor?.kind === "delete") {
      if (id === projectId) {
        rememberWorkspaceSubPath(PROJECT_PICKER_PATH);
        navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true });
      }
    }
    setEditor(null);
    refreshWorkspaceProjects();
  };

  const renderProjectItem = (
    project: WorkspaceProject,
    siblings: readonly string[],
    options: { environmentId: string | null; spaceId?: string | null; indented?: boolean },
  ) => {
    const { id, name, kind, sourcePath } = project;
    const active = id === projectId;
    const activity = projectActivity.get(id);
    const activityDescription = [
      activity?.isWorking && "Active threads",
      activity?.isUnread && "Unread threads",
    ].filter(Boolean).join(". ");
    const index = siblings.indexOf(id);
    const previousId = siblings[index - 1];
    const nextId = siblings[index + 1];
    const standard = kind !== "personal";
    const draggable = standard && canReorder && (siblings.length > 1 || hasEnvironments || hasSpaces);
    const projectButton = (
      <Button
        variant="ghost"
        size="sm"
        className="min-w-0 flex-1 justify-start px-2"
        aria-current={active ? "page" : undefined}
        aria-description={activityDescription || undefined}
        onClick={() => selectProject(id)}
      >
        <Icon name="FolderOpen" aria-hidden="true" />
        <span className="flex-1 truncate text-left">{name}</span>
        {activity?.isWorking && (
          <span className="flex shrink-0 text-muted-foreground" aria-hidden="true">
            <Icon name="Spinner" className="size-4 motion-safe:animate-spin" />
          </span>
        )}
        {activity?.isUnread && (
          <span className="size-2 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" />
        )}
      </Button>
    );
    return (
      <li
        key={id}
        ref={active ? revealActiveProject : undefined}
        draggable={draggable}
        onDragStart={(event) => {
          event.stopPropagation();
          event.dataTransfer.setData("application/x-project-workspace-id", id);
          event.dataTransfer.effectAllowed = "move";
          setDraggedId(id);
        }}
        onDragEnd={endDrag}
        onDragOver={(event) => {
          if (!standard || !canDropOnProject(id)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "move";
          setDropTarget(id);
        }}
        onDragLeave={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
            setDropTarget((target) => target === id ? null : target);
          }
        }}
        onDrop={(event) => {
          if (!standard || draggedId === null || !canDropOnProject(id)) return;
          event.preventDefault();
          event.stopPropagation();
          void moveProject(draggedId, id);
          endDrag();
        }}
        className={cn(
          "flex min-w-0 items-center rounded-md",
          options.indented && "pl-6",
          active && "bg-accent",
          dropTarget === id && "ring-1 ring-inset ring-ring",
        )}
      >
        {sourcePath ? (
          <Tooltip.Root>
            <Tooltip.Trigger asChild>{projectButton}</Tooltip.Trigger>
            <Tooltip.Portal>
              <Tooltip.Content
                {...portalScope}
                side="right"
                sideOffset={8}
                className="z-50 max-w-[min(28rem,var(--radix-tooltip-content-available-width))] whitespace-pre-wrap break-all rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md"
              >
                {sourcePath}
              </Tooltip.Content>
            </Tooltip.Portal>
          </Tooltip.Root>
        ) : projectButton}
        {standard && (
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label={`Actions for ${name}`}>
                <Icon name="MoreHorizontal" aria-hidden="true" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                {(hasSpaces || hasEnvironments) && (
                  <DropdownMenu.Item className={menuItemClass} onSelect={() => setHierarchyDialog({ kind: "move_project", project, currentTargetId: options.environmentId ?? options.spaceId ?? null })}>
                    Move to workspace…
                  </DropdownMenu.Item>
                )}
                <DropdownMenu.Item className={menuItemClass} disabled={!canReorder || previousId === undefined} onSelect={() => void moveProject(id, previousId)}>
                  Move up
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={!canReorder || nextId === undefined} onSelect={() => void moveProject(id, nextId)}>
                  Move down
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setEditor({ kind: "rename", project })}>
                  Rename
                </DropdownMenu.Item>
                <DropdownMenu.Item className={cn(menuItemClass, "text-destructive")} onSelect={() => setEditor({ kind: "delete", project })}>
                  Delete from BB
                </DropdownMenu.Item>
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        )}
      </li>
    );
  };

  const renderSpaceNode = (space: WorkspaceSpace, spaceIndex: number) => {
    const spaceEnvs = environmentsForSpace(hierarchy, space.id);
    const spaceNameMatches = space.name.toLocaleLowerCase().includes(search);
    const directProjects = visibleProjects.filter((project) => {
      const assignment = assignmentFor(project.id);
      if (assignment?.kind !== "space" || assignment.spaceId !== space.id) return false;
      if (!search || spaceNameMatches) return true;
      return project.name.toLocaleLowerCase().includes(search);
    });
    const matchingEnvs = spaceEnvs.filter((env) => {
      if (!search || spaceNameMatches || env.name.toLocaleLowerCase().includes(search)) return true;
      return visibleProjects.some((p) => {
        const assignment = assignmentFor(p.id);
        return assignment?.kind === "environment" && assignment.environmentId === env.id && p.name.toLocaleLowerCase().includes(search);
      });
    });
    if (search && !spaceNameMatches && matchingEnvs.length === 0 && directProjects.length === 0) return null;

    const expanded = search !== "" || !collapsedNodes.has(space.id);
    const activeSpace = scopeRoute?.kind === "space" && scopeRoute.id === space.id;
    const spaceActivity = projectActivity.get(space.backingProjectId);
    const prevSpace = hierarchy.spaces[spaceIndex - 1];
    const nextSpace = hierarchy.spaces[spaceIndex + 1];
    const spaceDropKey = `space:${space.id}`;
    const canDropSpaceHere = draggedSpaceId !== null && draggedSpaceId !== space.id && !moving;
    const draggedAssignment = draggedId !== null ? assignmentFor(draggedId) : null;
    const canDropProjectHere = draggedId !== null && !moving
      && !(draggedAssignment?.kind === "space" && draggedAssignment.spaceId === space.id);
    const directMovable = directProjects.filter(({ kind }) => kind !== "personal").map(({ id }) => id);

    return (
      <li key={space.id} className="space-y-0.5">
        <div
          draggable={!moving && hierarchy.spaces.length > 1}
          onDragStart={(event) => {
            event.stopPropagation();
            event.dataTransfer.setData("application/x-project-workspace-space-id", space.id);
            event.dataTransfer.effectAllowed = "move";
            setDraggedSpaceId(space.id);
          }}
          onDragEnd={endDrag}
          onDragOver={(event) => {
            if (!canDropSpaceHere && !canDropProjectHere) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropTarget(spaceDropKey);
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
              setDropTarget((target) => target === spaceDropKey ? null : target);
            }
          }}
          onDrop={(event) => {
            if (canDropSpaceHere && draggedSpaceId !== null) {
              event.preventDefault();
              event.stopPropagation();
              const fromIndex = hierarchy.spaces.findIndex((item) => item.id === draggedSpaceId);
              void reorderSpace(draggedSpaceId, space.id, fromIndex !== -1 && fromIndex < spaceIndex);
              endDrag();
              return;
            }
            if (!canDropProjectHere || draggedId === null) return;
            event.preventDefault();
            event.stopPropagation();
            void assignProjectToSpace(draggedId, space.id);
            endDrag();
          }}
          className={cn(
            "flex min-w-0 items-center rounded-md",
            activeSpace && "bg-accent",
            dropTarget === spaceDropKey && "bg-accent/60 ring-1 ring-inset ring-ring",
          )}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 shrink-0"
            aria-label={`${expanded ? "Collapse" : "Expand"} ${space.name}`}
            aria-expanded={expanded}
            onClick={() => toggleCollapse(space.id)}
          >
            <Icon name="ChevronRight" className={cn("size-3 transition-transform", expanded && "rotate-90")} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 flex-1 justify-start gap-1.5 px-1.5 font-medium"
            aria-current={activeSpace ? "page" : undefined}
            onClick={() => selectSpace(space.id)}
          >
            <SpaceGlyph className="size-3.5 text-muted-foreground" />
            <span className="flex-1 truncate text-left">{space.name}</span>
            {spaceActivity?.isWorking && (
              <span className="flex shrink-0 text-muted-foreground" aria-hidden="true">
                <Icon name="Spinner" className="size-3.5 motion-safe:animate-spin" />
              </span>
            )}
            {spaceActivity?.isUnread && (
              <span className="size-2 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" />
            )}
          </Button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label={`Actions for workspace ${space.name}`}>
                <Icon name="MoreHorizontal" aria-hidden="true" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setEditor({ kind: "create", target: { spaceId: space.id, label: space.name } })}>
                  New project
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setHierarchyDialog({ kind: "create_environment", space })}>
                  New environment
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving || prevSpace === undefined} onSelect={() => void reorderSpace(space.id, prevSpace.id, false)}>
                  Move up
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving || nextSpace === undefined} onSelect={() => void reorderSpace(space.id, nextSpace.id, true)}>
                  Move down
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving} onSelect={() => void syncScopeFolders({ spaceId: space.id })}>
                  Sync folders
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setHierarchyDialog({ kind: "rename_space", space })}>
                  Rename
                </DropdownMenu.Item>
                {!space.isDefault && (
                  <DropdownMenu.Item
                    className={cn(menuItemClass, "text-destructive")}
                    onSelect={() => setHierarchyDialog({
                      kind: "delete_space",
                      space,
                      environmentCount: spaceEnvs.length,
                      projectCount: projectIdsForSpace(hierarchy, space.id).length,
                    })}
                  >
                    Delete workspace
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {expanded && (
          <ul aria-label={`Items in ${space.name}`} className="ml-3 space-y-0.5 border-l border-border/60 pl-1.5">
            {directProjects.map((project) =>
              renderProjectItem(project, directMovable, { environmentId: null, spaceId: space.id, indented: true }),
            )}
            {matchingEnvs.map((env, envIndex) => renderEnvironmentNode(space, env, spaceEnvs, envIndex, spaceNameMatches))}
            {directProjects.length === 0 && matchingEnvs.length === 0 && (
              <li className="flex items-center justify-between px-2 py-1 text-xs text-muted-foreground">
                <span>Drop projects here</span>
                <Button type="button" variant="ghost" size="sm" className="h-6 px-1.5 text-xs" onClick={() => setHierarchyDialog({ kind: "create_environment", space })}>
                  + Env
                </Button>
              </li>
            )}
          </ul>
        )}
      </li>
    );
  };

  const renderEnvironmentNode = (
    space: WorkspaceSpace,
    env: WorkspaceEnvironment,
    allSpaceEnvs: readonly WorkspaceEnvironment[],
    envIndex: number,
    spaceNameMatches: boolean,
  ) => {
    const envNameMatches = env.name.toLocaleLowerCase().includes(search);
    const envProjects = visibleProjects.filter((project) => {
      const assignment = assignmentFor(project.id);
      if (assignment?.kind !== "environment" || assignment.environmentId !== env.id) return false;
      if (!search || spaceNameMatches || envNameMatches) return true;
      return project.name.toLocaleLowerCase().includes(search);
    });
    const envExpanded = search !== "" || !collapsedNodes.has(env.id);
    const activeEnv = scopeRoute?.kind === "environment" && scopeRoute.id === env.id;
    const envActivity = projectActivity.get(env.backingProjectId);
    const envDropKey = `env:${env.id}`;
    const draggedEnvAssignment = draggedId !== null ? assignmentFor(draggedId) : null;
    const canDropProjectHere = draggedId !== null
      && !(draggedEnvAssignment?.kind === "environment" && draggedEnvAssignment.environmentId === env.id)
      && !moving;
    const canDropEnvHere = draggedEnv !== null && draggedEnv.id !== env.id && draggedEnv.spaceId === env.spaceId && !moving;
    const prevEnv = allSpaceEnvs[envIndex - 1];
    const nextEnv = allSpaceEnvs[envIndex + 1];
    const envMovable = envProjects.filter(({ kind }) => kind !== "personal").map(({ id }) => id);

    return (
      <li key={env.id} className="space-y-0.5">
        <div
          draggable={!moving && allSpaceEnvs.length > 1}
          onDragStart={(event) => {
            event.stopPropagation();
            event.dataTransfer.setData("application/x-project-workspace-env-id", env.id);
            event.dataTransfer.effectAllowed = "move";
            setDraggedEnv({ id: env.id, spaceId: env.spaceId });
          }}
          onDragEnd={endDrag}
          className={cn(
            "flex min-w-0 items-center rounded-md",
            activeEnv && "bg-accent",
            dropTarget === envDropKey && "bg-accent/60 ring-1 ring-inset ring-ring",
          )}
          onDragOver={(event) => {
            if (!canDropProjectHere && !canDropEnvHere) return;
            event.preventDefault();
            event.dataTransfer.dropEffect = "move";
            setDropTarget(envDropKey);
          }}
          onDragLeave={(event) => {
            const next = event.relatedTarget;
            if (!(next instanceof Node) || !event.currentTarget.contains(next)) {
              setDropTarget((target) => target === envDropKey ? null : target);
            }
          }}
          onDrop={(event) => {
            if (canDropEnvHere && draggedEnv !== null) {
              event.preventDefault();
              event.stopPropagation();
              const fromIndex = allSpaceEnvs.findIndex((item) => item.id === draggedEnv.id);
              void reorderEnvironment(draggedEnv.id, env.id, fromIndex !== -1 && fromIndex < envIndex);
              endDrag();
              return;
            }
            if (!canDropProjectHere || draggedId === null) return;
            event.preventDefault();
            event.stopPropagation();
            void assignProjectToEnv(draggedId, env.id);
            endDrag();
          }}
        >
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-6 shrink-0"
            aria-label={`${envExpanded ? "Collapse" : "Expand"} ${env.name}`}
            aria-expanded={envExpanded}
            onClick={() => toggleCollapse(env.id)}
          >
            <Icon name="ChevronRight" className={cn("size-3 transition-transform", envExpanded && "rotate-90")} aria-hidden="true" />
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-w-0 flex-1 justify-start gap-1.5 px-1.5"
            aria-current={activeEnv ? "page" : undefined}
            onClick={() => selectEnvironment(env.id)}
          >
            <EnvironmentGlyph className="size-3.5 text-muted-foreground" />
            <span className="flex-1 truncate text-left">{env.name}</span>
            {envActivity?.isWorking && (
              <span className="flex shrink-0 text-muted-foreground" aria-hidden="true">
                <Icon name="Spinner" className="size-3.5 motion-safe:animate-spin" />
              </span>
            )}
            {envActivity?.isUnread && (
              <span className="size-2 shrink-0 rounded-full bg-blue-500 dark:bg-blue-400" aria-hidden="true" />
            )}
          </Button>
          <DropdownMenu.Root>
            <DropdownMenu.Trigger asChild>
              <Button variant="ghost" size="icon" className="size-7 shrink-0" aria-label={`Actions for environment ${env.name}`}>
                <Icon name="MoreHorizontal" aria-hidden="true" />
              </Button>
            </DropdownMenu.Trigger>
            <DropdownMenu.Portal>
              <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-44 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setEditor({ kind: "create", target: { environmentId: env.id, label: `${space.name} / ${env.name}` } })}>
                  New project
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving || prevEnv === undefined} onSelect={() => void reorderEnvironment(env.id, prevEnv.id, false)}>
                  Move up
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving || nextEnv === undefined} onSelect={() => void reorderEnvironment(env.id, nextEnv.id, true)}>
                  Move down
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} disabled={moving} onSelect={() => void syncScopeFolders({ environmentId: env.id })}>
                  Sync folders
                </DropdownMenu.Item>
                <DropdownMenu.Item className={menuItemClass} onSelect={() => setHierarchyDialog({ kind: "rename_environment", environment: env, spaceName: space.name })}>
                  Rename
                </DropdownMenu.Item>
                {!env.isDefault && (
                  <DropdownMenu.Item
                    className={cn(menuItemClass, "text-destructive")}
                    onSelect={() => setHierarchyDialog({
                      kind: "delete_environment",
                      environment: env,
                      spaceName: space.name,
                      projectCount: projectIdsForEnvironment(hierarchy, env.id).length,
                    })}
                  >
                    Delete environment
                  </DropdownMenu.Item>
                )}
              </DropdownMenu.Content>
            </DropdownMenu.Portal>
          </DropdownMenu.Root>
        </div>

        {envExpanded && (
          <ul aria-label={`Projects in ${env.name}`} className="ml-3 space-y-0.5 border-l border-border/50 pl-1">
            {envProjects.length === 0 ? (
              <li className="px-2 py-1 text-xs text-muted-foreground">Drop projects here</li>
            ) : envProjects.map((project) => renderProjectItem(project, envMovable, { environmentId: env.id, indented: true }))}
          </ul>
        )}
      </li>
    );
  };

  return (
    <Tooltip.Provider delayDuration={350} disableHoverableContent>
      <nav aria-label="Projects" className="space-y-2 p-2">
        <div className="flex items-center gap-1">
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 flex-1 justify-start px-2"
            aria-current={isPicker ? "page" : undefined}
            onClick={() => { if (!isPicker) navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH }); }}
          >
            <span className="truncate">Projects overview</span>
          </Button>
          <Button
            type="button"
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="Project Workspace settings"
            title="Project Workspace settings"
            onClick={() => {
              rememberSettingsScopeTarget(
                scopeRoute === null
                  ? (projectId === undefined ? null : { kind: "project", id: projectId })
                  : { kind: scopeRoute.kind, id: scopeRoute.id },
              );
              navigate.experimental_toSettings();
            }}
          >
            <Icon name="Settings" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            className="size-8 shrink-0"
            aria-label="New workspace"
            title="New workspace"
            onClick={() => setHierarchyDialog({ kind: "create_space" })}
          >
            <SpaceGlyph className="size-4" />
          </Button>
          <Button variant="ghost" size="icon" className="size-8 shrink-0" aria-label="New project" title="New project" onClick={() => setEditor({ kind: "create" })}>
            <Icon name="Plus" aria-hidden="true" />
          </Button>
        </div>
        <Input type="search" aria-label="Search projects" placeholder="Search projects" value={query} onChange={(event) => setQuery(event.target.value)} className="h-8 text-sm" />
        {moveError !== null && <p role="alert" className="px-2 text-xs text-destructive">{moveError}</p>}
        {error !== null && (
          <div className="px-2 py-1 text-xs text-muted-foreground">
            <p>Could not load projects</p>
            <Button variant="ghost" size="sm" onClick={refreshWorkspaceProjects}>Retry</Button>
          </div>
        )}
        {hasSpaces && (
          <div className="space-y-1">
            <p className="px-2 text-[11px] font-medium uppercase tracking-wide text-muted-foreground">Workspaces</p>
            <ul aria-label="Workspaces" className="space-y-1">
              {hierarchy.spaces.map((space, index) => renderSpaceNode(space, index))}
            </ul>
          </div>
        )}
        {projects === null ? (
          error === null && <LoadingState label="Loading projects…" className="py-3" />
        ) : visibleProjects.length === 0 && !hasSpaces ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">No projects</p>
        ) : matches.length === 0 && !hasSpaces ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">No matching projects</p>
        ) : unassignedMatches.length > 0 ? (
          <ul aria-label="Projects" className="space-y-1">
            {unassignedMatches.map((project) =>
              renderProjectItem(
                project,
                unassignedMatches.filter(({ kind }) => kind !== "personal").map(({ id }) => id),
                { environmentId: null },
              ),
            )}
          </ul>
        ) : null}
        {editor !== null && <WorkspaceProjectEditor action={editor} onClose={() => setEditor(null)} onSaved={finishEdit} />}
        {hierarchyDialog !== null && (
          <HierarchyDialog
            action={hierarchyDialog}
            hierarchy={hierarchy}
            onMutate={mutateHierarchy}
            onClose={() => setHierarchyDialog(null)}
            onCompleted={({ kind }) => {
              if (kind === "delete_space" && scopeRoute?.kind === "space" && hierarchyDialog.kind === "delete_space" && scopeRoute.id === hierarchyDialog.space.id) {
                rememberWorkspaceSubPath(PROJECT_PICKER_PATH);
                navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true });
              }
              if (kind === "delete_environment" && scopeRoute?.kind === "environment" && hierarchyDialog.kind === "delete_environment" && scopeRoute.id === hierarchyDialog.environment.id) {
                rememberWorkspaceSubPath(PROJECT_PICKER_PATH);
                navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true });
              }
            }}
          />
        )}
      </nav>
    </Tooltip.Provider>
  );
}
