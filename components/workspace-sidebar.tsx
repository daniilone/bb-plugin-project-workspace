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
import { LoadingState } from "./empty-state";
import { errorMessage } from "./utils";
import { WorkspaceProjectEditor, type WorkspaceProjectAction } from "./workspace-project-editor";
import { refreshWorkspaceProjects, useWorkspaceProjects } from "./workspace-projects";
import { parseWorkspaceRoute, WORKSPACE_PATH } from "./workspace-route";
import { GLOBAL_AGENTS_PATH, PROJECT_PICKER_PATH, readPinnedWorkspaceProjects, rememberPinnedWorkspaceProjects, rememberWorkspaceSubPath, workspaceProjectPath, workspaceSubPath } from "./workspace-state";

const menuItemClass = "cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active data-[disabled]:opacity-50";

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
  const isPicker = projectId === undefined && path !== GLOBAL_AGENTS_PATH;
  const { projects, error, refreshing } = useWorkspaceProjects(isPicker);
  const [query, setQuery] = useState("");
  const [pinned, setPinned] = useState(readPinnedWorkspaceProjects);
  const [editor, setEditor] = useState<WorkspaceProjectAction | null>(null);
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState<string | null>(null);
  const [draggedId, setDraggedId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  const search = query.trim().toLocaleLowerCase();
  const matches = (projects ?? []).filter(({ name }) => name.toLocaleLowerCase().includes(search));
  const personalProjects = matches.filter(({ kind }) => kind === "personal");
  const standardProjects = matches.filter(({ kind }) => kind !== "personal");
  const groups = [
    { pinned: true, projects: [...personalProjects, ...standardProjects.filter(({ id }) => pinned.has(id))] },
    { pinned: false, projects: standardProjects.filter(({ id }) => !pinned.has(id)) },
  ];
  const order = (projects ?? []).filter(({ kind }) => kind !== "personal").map(({ id }) => id);
  const canReorder = !moving && !refreshing && error === null;
  const revealActiveProject = useCallback((element: HTMLLIElement | null) => {
    element?.scrollIntoView({ block: "nearest" });
  }, []);

  const selectProject = (id: string) => {
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: workspaceProjectPath(id) });
  };

  const togglePin = (id: string) => {
    const next = new Set(pinned);
    if (!next.delete(id)) next.add(id);
    rememberPinnedWorkspaceProjects(next);
    setPinned(next);
  };

  const canDropOn = (id: string) => draggedId !== null && draggedId !== id && canReorder
    && pinned.has(draggedId) === pinned.has(id);

  const endDrag = () => {
    setDraggedId(null);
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

  const finishEdit = (id: string) => {
    if (editor?.kind === "create") {
      setQuery("");
      selectProject(id);
    }
    if (editor?.kind === "delete") {
      if (pinned.has(id)) togglePin(id);
      if (id === projectId) {
        rememberWorkspaceSubPath(PROJECT_PICKER_PATH);
        navigate.toPluginPanel(WORKSPACE_PATH, { subPath: PROJECT_PICKER_PATH, replace: true });
      }
    }
    setEditor(null);
    refreshWorkspaceProjects();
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
        {projects === null ? (
          error === null && <LoadingState label="Loading projects…" className="py-3" />
        ) : matches.length === 0 ? (
          <p className="px-2 py-1 text-xs text-muted-foreground">{search ? "No matching projects" : "No projects"}</p>
        ) : groups.map((group) => {
          if (group.projects.length === 0) return null;
          const movable = group.projects.filter(({ kind }) => kind !== "personal").map(({ id }) => id);
          return (
            <ul key={String(group.pinned)} aria-label={group.pinned ? "Pinned projects" : "Other projects"} className="space-y-1">
              {group.projects.map((project) => {
                const { id, name, kind, sourcePath } = project;
                const active = id === projectId;
                const activity = projectActivity.get(id);
                const activityDescription = [
                  activity?.isWorking && "Active threads",
                  activity?.isUnread && "Unread threads",
                ].filter(Boolean).join(". ");
                const index = movable.indexOf(id);
                const previousId = movable[index - 1];
                const nextId = movable[index + 1];
                const standard = kind !== "personal";
                const draggable = standard && canReorder && movable.length > 1;
                const projectButton = (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="min-w-0 flex-1 justify-start px-2"
                    aria-current={active ? "page" : undefined}
                    aria-description={activityDescription || undefined}
                    onClick={() => { if (!active) selectProject(id); }}
                  >
                    <Icon name={group.pinned ? "Pin" : "FolderOpen"} aria-hidden="true" />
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
                      event.dataTransfer.setData("application/x-project-workspace-id", id);
                      event.dataTransfer.effectAllowed = "move";
                      setDraggedId(id);
                    }}
                    onDragEnd={endDrag}
                    onDragOver={(event) => {
                      if (!standard || !canDropOn(id)) return;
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
                      if (!standard || draggedId === null || !canDropOn(id)) return;
                      event.preventDefault();
                      void moveProject(draggedId, id);
                      endDrag();
                    }}
                    className={cn("flex min-w-0 items-center rounded-md", active && "bg-accent", dropTarget === id && "ring-1 ring-inset ring-ring")}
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
                          <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-40 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                            <DropdownMenu.Item className={menuItemClass} onSelect={() => togglePin(id)}>
                              {group.pinned ? "Unpin" : "Pin"}
                            </DropdownMenu.Item>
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
              })}
            </ul>
          );
        })}
        {editor !== null && <WorkspaceProjectEditor action={editor} onClose={() => setEditor(null)} onSaved={finishEdit} />}
      </nav>
    </Tooltip.Provider>
  );
}
