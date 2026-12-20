import { useEffect, useMemo, useRef, useState, type CSSProperties, type ReactElement, type ReactNode } from "react";
import * as DropdownMenu from "@radix-ui/react-dropdown-menu";
import * as Tooltip from "@radix-ui/react-tooltip";
import { toast } from "sonner";
import {
  experimental_NewThreadComposer as NewThreadComposer,
  experimental_ProviderIcon as ProviderIcon,
  experimental_resolveThreadStatus as resolveThreadStatus,
  experimental_ThreadActionsContextMenu as ThreadActionsContextMenu,
  experimental_ThreadActionsMenu as ThreadActionsMenu,
  experimental_ThreadStatusGlyph as ThreadStatusGlyph,
  experimental_ThreadTitleText as ThreadTitleText,
  experimental_useProviders as useProviders,
  experimental_useRpcKeyedQuery as useRpcKeyedQuery,
  experimental_useRpcQuery as useRpcQuery,
  experimental_useSidebarThreads as useSidebarThreads,
  experimental_useThread as useThread,
  experimental_useThreadRequests as useThreadRequests,
  ThreadTitle,
  useBbNavigate,
  useSdk,
  useSidebarThreadDraft,
  useSidebarThreadRowStatus,
  type NewThreadRequest,
  type PluginSidebarThread,
} from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { cn } from "@/lib/utils";
import { usePortalScopeProps } from "@/lib/portal-scope";
import { workspaceSectionId } from "../lib/project-sections";
import { agentTeamRpc, defaultThreadBadgeColors, ORCHESTRATOR_ID, ORCHESTRATOR_UNAVAILABLE, type ThreadBadges } from "../lib/agent-team-contract";
import { ConfirmDialog } from "./confirm-dialog";
import { useProjectSections } from "./project-sections";
import { useAgentTeams } from "./thread-team";
import { WorkspaceThreadPane } from "./workspace-thread-pane";
import { errorMessage } from "./utils";
import { WORKSPACE_PATH } from "./workspace-route";
import { readWorkspaceThread, rememberWorkspaceThread } from "./workspace-state";

const pageSize = 40;
const threadIndent = 16;
type BadgeKind = keyof typeof defaultThreadBadgeColors;

const badgeDarkColors: Record<BadgeKind, string> = {
  orchestrator: "dark:text-blue-400",
  team: "dark:text-emerald-400",
  agent: "dark:text-violet-400",
};

function ThreadBadgeTooltip({ content, onOpenChange, children }: {
  content: ReactNode;
  onOpenChange?: (open: boolean) => void;
  children: ReactElement;
}) {
  const portalScope = usePortalScopeProps();
  return (
    <Tooltip.Root onOpenChange={onOpenChange}>
      <Tooltip.Trigger asChild>{children}</Tooltip.Trigger>
      <Tooltip.Portal>
        <Tooltip.Content {...portalScope} side="right" sideOffset={6}
          className="z-50 max-w-64 break-words rounded-md border border-border bg-popover px-2.5 py-1.5 text-xs text-popover-foreground shadow-md">
          {content}
        </Tooltip.Content>
      </Tooltip.Portal>
    </Tooltip.Root>
  );
}

function ThreadInitial({ kind, name, color }: { kind: BadgeKind; name: string; color?: string }) {
  return (
    <span data-thread-badge={kind} aria-hidden="true"
      className="relative grid size-5 shrink-0 place-items-center text-[10px] leading-none font-semibold text-foreground">
      <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth={2} strokeLinejoin="round"
        className={cn("pointer-events-none absolute inset-0 size-full text-[color:var(--thread-badge-color)]", !color && badgeDarkColors[kind])}
        style={{ "--thread-badge-color": color ?? defaultThreadBadgeColors[kind] } as CSSProperties}>
        {kind === "orchestrator" ? <polygon points="6.27,1 13.73,1 19,6.27 19,13.73 13.73,19 6.27,19 1,13.73 1,6.27" />
          : kind === "team" ? <polygon points="5.5,2.2 14.5,2.2 19,10 14.5,17.8 5.5,17.8 1,10" />
          : <circle cx="10" cy="10" r="9" />}
      </svg>
      {Array.from(name.trim())[0]?.toLocaleUpperCase()}
    </span>
  );
}

type ThreadListRow = {
  thread: PluginSidebarThread;
  depth: number;
  hasChildren: boolean;
  hiddenChildren: readonly PluginSidebarThread[];
};

function comparePinned(first: PluginSidebarThread, second: PluginSidebarThread) {
  if (first.pinSortKey !== second.pinSortKey) {
    if (first.pinSortKey === null) return 1;
    if (second.pinSortKey === null) return -1;
    return first.pinSortKey < second.pinSortKey ? -1 : 1;
  }
  return (second.pinnedAt ?? 0) - (first.pinnedAt ?? 0);
}

function ThreadRow({ thread, depth, hasChildren, hiddenChildren, badges, provider, current, selecting, bulkThreads, onSelect, onToggle, onToggleChildren }: ThreadListRow & {
  badges?: ThreadBadges;
  provider?: ReturnType<typeof useProviders>["providers"][number];
  current: boolean;
  selecting: boolean;
  bulkThreads: readonly PluginSidebarThread[];
  onSelect: () => void;
  onToggle: () => void;
  onToggleChildren: () => void;
}) {
  const draft = useSidebarThreadDraft(thread.id);
  const rowStatus = useSidebarThreadRowStatus(thread.id);
  const status = resolveThreadStatus({ thread, hiddenThreads: hiddenChildren, hasUnsubmittedDraft: draft.hasUnsubmittedDraft, rowStatus });
  const checked = bulkThreads.some((row) => row.id === thread.id);
  const title = badges?.topic ?? thread.displayTitle;
  const profile = badges?.profile;
  const agent = badges?.agent;
  const badgeKind = profile?.kind ?? (agent?.role === "Team lead" ? "team" : "agent");
  const badgeName = profile?.name ?? (agent?.role === "Team lead" ? agent.team : agent?.name);
  const badgeColor = profile ? profile.color : agent?.color;
  const [badgeOpen, setBadgeOpen] = useState(false);
  const [rowFocused, setRowFocused] = useState(false);
  const { data: lastModel, isLoading: loadingModel } = useRpcQuery({
    contract: agentTeamRpc, pluginId: ORCHESTRATOR_ID, method: "agent_thread_last_model", input: { projectId: thread.projectId, threadId: thread.id },
    enabled: !badgeName && (badgeOpen || rowFocused),
  });
  const providerName = provider?.displayName ?? thread.providerId;
  const model = profile?.kind === "orchestrator" ? profile.detail : agent?.model;
  const reasoningLevel = profile?.kind === "orchestrator" ? profile.reasoningLevel : agent?.reasoningLevel;
  const sdk = useSdk();
  const projectId = thread.projectId;
  const environmentId = thread.environment?.id;
  const modelProviderId = profile?.providerId ?? thread.providerId;
  const catalogKey = JSON.stringify([projectId, environmentId, modelProviderId, model]);
  const [catalog, setCatalog] = useState<{
    key: string;
    result: Awaited<ReturnType<typeof sdk.providers.models>>;
  }>();
  const showBadgeDetails = badgeOpen || rowFocused;
  useEffect(() => {
    if (!model || !showBadgeDetails || catalog?.key === catalogKey) return;
    const controller = new AbortController();
    void sdk.providers.models({
      ...(environmentId ? { environmentId } : { projectId }),
      providerId: modelProviderId,
      selectedModel: model,
      preferCached: true,
      signal: controller.signal,
    }).then((result) => {
      if (!controller.signal.aborted) setCatalog({ key: catalogKey, result });
    }).catch(() => {
      // The configured identifiers remain available when the catalog cannot be loaded.
    });
    return () => controller.abort();
  }, [sdk, showBadgeDetails, catalog?.key, catalogKey, environmentId, projectId, modelProviderId, model]);

  const modelCatalog = catalog?.key === catalogKey ? catalog.result : undefined;
  const catalogModel = modelCatalog?.models.find((item) => item.model === model)
    ?? modelCatalog?.selectedOnlyModels.find((item) => item.model === model);
  const effort = reasoningLevel || catalogModel?.defaultReasoningEffort;
  const effortLabel = catalogModel?.supportedReasoningEfforts.find((item) => item.reasoningEffort === effort)?.label
    ?? modelCatalog?.providers.find((item) => item.id === modelProviderId)?.reasoningLevels?.find((item) => item.id === effort)?.label
    ?? effort;
  const modelLabel = [catalogModel?.displayName || model, effortLabel].filter(Boolean).join(" ") || "Unavailable";
  const badgeFields: [label: string, value: string][] = [];
  if (profile?.kind === "orchestrator") {
    badgeFields.push(["Orchestrator", profile.name], ["Model", modelLabel]);
  } else if (badgeKind === "team" && badgeName) {
    const lead = agent?.role === "Team lead" && agent.team === badgeName ? agent : undefined;
    badgeFields.push(
      ["Team", badgeName], ["Team lead", lead?.name ?? profile?.detail ?? "Unavailable"],
      ["Model", modelLabel],
    );
  } else if (agent) {
    badgeFields.push(["Worker", agent.name], ["Team", agent.team], ["Role", agent.role], ["Model", modelLabel]);
  }
  const lastModelDetail = !badgeName && lastModel ? "Last used model " + lastModel : undefined;
  const statusLabel = thread.isArchived ? "Archived" : status.label;
  const identityDetails = badgeName ? badgeFields.map(([label, value]) => `${label}: ${value}`) : [providerName, lastModelDetail];
  const description = [statusLabel, ...identityDetails].filter(Boolean).join(". ");
  return (
    <ThreadActionsContextMenu thread={thread} experimental_bulkThreads={checked ? bulkThreads : undefined}>
      <div style={depth > 0 ? { marginInlineStart: depth * threadIndent } : undefined} draggable={!selecting && !thread.isArchived} onDragStart={(event) => { event.dataTransfer.setData("application/x-project-workspace-thread", thread.id); event.dataTransfer.effectAllowed = "move"; }} className={cn("group/thread relative flex min-w-0 items-center gap-1 rounded hover:bg-accent", current && "bg-accent")}>
        {Array.from({ length: depth }, (_, level) => (
          <span key={level} data-thread-guide={level} aria-hidden="true"
            style={{ insetInlineStart: (level - depth) * threadIndent + threadIndent / 2 }}
            className="pointer-events-none absolute inset-y-0 border-s border-muted-foreground/30" />
        ))}
        {hasChildren ? (
          <Button type="button" size="icon" variant="ghost" className="size-7 shrink-0 justify-end pe-0.5"
            aria-label={`${hiddenChildren.length ? "Expand" : "Collapse"} ${title} threads`}
            aria-expanded={hiddenChildren.length === 0} onClick={onToggleChildren}>
            <Icon name="ChevronRight" className={cn("size-3", hiddenChildren.length === 0 && "rotate-90")} aria-hidden="true" />
          </Button>
        ) : <span className="size-7 shrink-0" aria-hidden="true" />}
        {selecting ? (
          <input type="checkbox" className="ml-2 size-4 shrink-0" aria-label={"Select " + title} checked={checked} onChange={onToggle} />
        ) : null}
        <button
          type="button"
          aria-label={title}
          aria-description={description || undefined}
          aria-current={current ? "true" : undefined}
          className={cn("flex min-w-0 flex-1 items-center gap-2 rounded pe-2 py-1.5 text-left text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring", thread.isUnread && "font-semibold")}
          onClick={selecting ? onToggle : onSelect}
          onFocus={() => setRowFocused(true)}
          onBlur={() => setRowFocused(false)}
        >
          <Tooltip.Provider delayDuration={0}>
            {badgeName ? (
              <ThreadBadgeTooltip onOpenChange={setBadgeOpen} content={badgeFields.map(([label, value]) => (
                <div key={label}>{label}: <strong>{value}</strong></div>
              ))}>
                <span className="size-5 shrink-0">
                  <ThreadInitial kind={badgeKind} name={badgeName} color={badgeColor} />
                </span>
              </ThreadBadgeTooltip>
            ) : (
              <ThreadBadgeTooltip onOpenChange={setBadgeOpen} content={<>
                <div className="font-semibold">{providerName}</div>
                <div>{lastModelDetail ?? (loadingModel ? "Loading model…" : "Last used model unavailable")}</div>
              </>}>
                <span className="size-5 shrink-0" aria-hidden="true">
                  <ProviderIcon providerKind="agent" provider={provider ?? { id: thread.providerId }} className="size-5" aria-hidden="true" />
                </span>
              </ThreadBadgeTooltip>
            )}
          </Tooltip.Provider>
          <span className="min-w-0 flex-1 truncate">
            {badges?.topic ? <ThreadTitleText title={badges.topic} /> : <ThreadTitle threadId={thread.id} />}
          </span>
          <span className="grid size-5 shrink-0 place-items-center">
            <ThreadStatusGlyph indicator={status.indicator} rowStatus={status.rowStatus} archived={thread.isArchived} size="compact" />
          </span>
        </button>
        <ThreadActionsMenu thread={thread} align="end" trigger={({ className, ...props }) => (
          <Button
            {...props}
            type="button"
            variant="ghost"
            size="icon"
            className={cn("mr-1 size-7 shrink-0", className)}
            aria-label={"Actions for " + title}
          >
            <Icon name="MoreHorizontal" aria-hidden="true" />
          </Button>
        )} />
      </div>
    </ThreadActionsContextMenu>
  );
}

export function ProjectThreads({ projectId, initialThread, routeBase }: { projectId: string; initialThread?: string; routeBase?: string }) {
  const effectiveRouteBase = routeBase ?? ("project/" + projectId);
  const sdk = useSdk();
  const { providers } = useProviders();
  const { error: teamsError } = useAgentTeams(projectId);
  const orchestratorUnavailable = teamsError?.includes(ORCHESTRATOR_UNAVAILABLE) === true;
  const portalScope = usePortalScopeProps();
  const navigate = useBbNavigate();
  const requests = useThreadRequests();
  const [selected, setSelected] = useState(() => initialThread ?? readWorkspaceThread(projectId));
  const [showThreadPane, setShowThreadPane] = useState(initialThread !== undefined);
  const [composing, setComposing] = useState(false);
  const [composeSection, setComposeSection] = useState<string | null>(null);
  const [archived, setArchived] = useState(false);
  const [searchOpen, setSearchOpen] = useState(false);
  const searchButton = useRef<HTMLButtonElement>(null);
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(pageSize);
  const [selecting, setSelecting] = useState(false);
  const [checked, setChecked] = useState<ReadonlySet<string>>(() => new Set());
  const [runningAction, setRunningAction] = useState(false);
  const [sectionEditor, setSectionEditor] = useState<{ id?: string; name: string } | null>(null);
  const [deleteSection, setDeleteSection] = useState<{ id: string; name: string } | null>(null);
  const [sectionError, setSectionError] = useState<string | null>(null);
  const [sectionBusy, setSectionBusy] = useState(false);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [sectionOrder, setSectionOrder] = useState<string[]>(() => {
    try {
      const saved: unknown = JSON.parse(window.localStorage.getItem(`project-workspace:section-order:${projectId}`) ?? "[]");
      return Array.isArray(saved) ? saved.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  });
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(() => new Set());
  const [collapsedThreads, setCollapsedThreads] = useState<ReadonlySet<string>>(() => new Set());
  const sidebar = useSidebarThreads({ experimental_lifecycles: archived ? ["archived"] : ["active"] });
  const { state: sectionState, loadError: sectionLoadError, refresh: refreshSections, change: changeSection } = useProjectSections(projectId);
  const projectThreads = useMemo(() => sidebar.threads.filter((thread) => thread.projectId === projectId), [projectId, sidebar.threads]);
  const projectSections = useMemo(() => {
    if (sectionState === null) return [];
    const membership = new Set(projectThreads.map((thread) => workspaceSectionId(sectionState, thread)));
    const legacy = sidebar.sections.flatMap(({ id, name }) => {
      const override = sectionState.legacyNames[id];
      return membership.has(id) && override !== null ? [{ id, name: override ?? name, legacy: true }] : [];
    });
    return [...legacy, ...sectionState.sections.map((section) => ({ ...section, legacy: false }))];
  }, [projectThreads, sectionState, sidebar.sections]);
  const selectedSection = projectSections.find(({ id }) => id === composeSection);
  const selectedThread = useThread(selected ?? "");
  const invalidSelection = selected !== undefined && (selectedThread.status === "notFound" ||
    (selectedThread.status === "ready" && selectedThread.thread.projectId !== projectId));
  const showComposer = composing || selected === undefined || invalidSelection;
  const startComposer = (section: string | null) => {
    setComposeSection(section);
    setComposing(true);
    setShowThreadPane(true);
  };
  const archivePage = archived ? sidebar.experimental_archived : null;
  const status = archivePage?.status ?? sidebar.status;

  useEffect(() => {
    if (invalidSelection) {
      setSelected(undefined);
      if (initialThread === selected) {
        navigate.toPluginPanel(WORKSPACE_PATH, { subPath: `${effectiveRouteBase}/threads`, replace: true });
      }
    }
    rememberWorkspaceThread(projectId, invalidSelection ? undefined : selected);
  }, [effectiveRouteBase, initialThread, invalidSelection, navigate, projectId, selected]);

  const search = query.trim().toLocaleLowerCase();
  const threadGroups = useMemo(() => {
    const filtered = projectThreads.filter((thread) => !thread.isHidden && thread.isArchived === archived);
    if (archived) return [{ name: null, id: "archive", rows: filtered.map((thread) => ({ thread, depth: 0, hasChildren: false, hiddenChildren: [] })) }];

    const byId = new Map(filtered.map((thread) => [thread.id, thread]));
    const childrenByParent = new Map<string, PluginSidebarThread[]>();
    const nestedIds = new Set<string>();
    if (!search) {
      for (const thread of filtered) {
        const parent = thread.parentThreadId ? byId.get(thread.parentThreadId) : undefined;
        if (!parent || thread.isPinned || Object.hasOwn(sectionState?.assignments ?? {}, thread.id)) continue;
        const section = workspaceSectionId(sectionState, thread);
        if (section !== null && section !== workspaceSectionId(sectionState, parent)) continue;
        const children = childrenByParent.get(parent.id) ?? [];
        children.push(thread);
        childrenByParent.set(parent.id, children);
        nestedIds.add(thread.id);
      }
    }

    const collectRows = (threads: readonly PluginSidebarThread[], depth = 0, expandAll = false): ThreadListRow[] =>
      threads.flatMap((thread) => {
        const children = childrenByParent.get(thread.id) ?? [];
        const collapsed = !expandAll && collapsedThreads.has(thread.id);
        const childRows = collectRows(children, depth + 1, expandAll || collapsed);
        return [{
          thread,
          depth,
          hasChildren: children.length > 0,
          hiddenChildren: collapsed ? childRows.map((row) => row.thread) : [],
        }, ...(collapsed ? [] : childRows)];
      });

    const pinned = filtered.filter((thread) => thread.isPinned).sort(comparePinned);
    const sections = new Map(projectSections.map(({ id, name }) => [id, { id, name, threads: [] as PluginSidebarThread[] }]));
    const other: PluginSidebarThread[] = [];
    for (const thread of filtered) {
      if (thread.isPinned || nestedIds.has(thread.id)) continue;
      const id = workspaceSectionId(sectionState, thread);
      const section = id === null ? undefined : sections.get(id);
      (section?.threads ?? other).push(thread);
    }
    return [
      { name: "Pinned", id: "pinned", threads: pinned },
      ...[...sections.values(), { name: "Threads", id: "project", threads: other }].sort((a, b) => {
        const first = sectionOrder.indexOf(a.id);
        const second = sectionOrder.indexOf(b.id);
        return (first < 0 ? Number.MAX_SAFE_INTEGER : first) - (second < 0 ? Number.MAX_SAFE_INTEGER : second);
      }),
    ].filter((group) => group.threads.length > 0 || (group.id !== "pinned" && !search))
      .map(({ id, name, threads }) => ({ id, name, rows: collectRows(threads) }));
  }, [archived, collapsedThreads, projectSections, projectThreads, search, sectionOrder, sectionState]);
  const badgeKeys = useMemo(() => {
    const rows = threadGroups.flatMap(({ rows }) => rows);
    const keys = (search ? rows : rows.slice(0, limit)).map(({ thread }) => thread.id);
    return selected && !invalidSelection && !keys.includes(selected) ? [...keys, selected] : keys;
  }, [threadGroups, limit, search, selected, invalidSelection]);
  const { data: threadBadges, isLoading: loadingBadges } = useRpcKeyedQuery({
    contract: agentTeamRpc, pluginId: ORCHESTRATOR_ID, method: "agent_thread_badges", keys: badgeKeys,
    enabled: !orchestratorUnavailable,
  });
  const groups = useMemo(() => search ? threadGroups.map((group) => ({
    ...group,
    rows: group.rows.filter(({ thread }) => (threadBadges?.[thread.id]?.topic ?? thread.displayTitle).toLocaleLowerCase().includes(search)),
  })).filter((group) => group.rows.length > 0) : threadGroups, [search, threadGroups, threadBadges]);
  const matchingThreads = useMemo(() => groups.flatMap(({ rows }) => rows.map(({ thread }) => thread)), [groups]);
  const providerById = useMemo(() => new Map(providers.map((provider) => [provider.id, provider])), [providers]);
  const bulkThreads = matchingThreads.filter((thread) => checked.has(thread.id));

  const resetSelection = () => {
    setSelecting(false);
    setChecked(new Set());
  };

  const runBulk = async (action: "archive" | "delete") => {
    setRunningAction(true);
    try {
      const ids = bulkThreads.map((thread) => thread.id);
      if (action === "archive") await requests.requestArchive(ids);
      else await requests.requestDelete(ids);
      resetSelection();
    } catch {
      // BB owns confirmation, Undo, and error notifications for these actions.
    } finally {
      setRunningAction(false);
    }
  };

  const createThread = async (request: NewThreadRequest) => {
    const section = request.projectId === projectId ? selectedSection : undefined;
    if (request.projectId === projectId && composeSection !== null && section === undefined) {
      throw new Error("This section is no longer available. Choose another section.");
    }
    const placedRequest = { ...request, ...(section?.legacy ? { sectionId: section.id } : {}) };
    const thread = await sdk.threads.spawn(placedRequest);
    if (section !== undefined && !section.legacy) {
      try {
        await changeSection({ action: "assign", threadId: thread.id, id: section.id });
      } catch {
        toast.error("Thread started, but it could not be added to the section.");
      }
    }
    const nextSubPath = request.projectId === projectId
      ? `${effectiveRouteBase}/thread/${thread.id}`
      : `project/${request.projectId}/thread/${thread.id}`;
    navigate.toPluginPanel(WORKSPACE_PATH, { subPath: nextSubPath });
  };

  const moveSection = (sectionId: string, targetId: string, after = false) => {
    const ordered = groups.filter((group) => group.id === "project" || projectSections.some((section) => section.id === group.id)).map((group) => group.id);
    if (sectionId === targetId || !ordered.includes(sectionId) || !ordered.includes(targetId)) return;
    const next = ordered.filter((id) => id !== sectionId);
    next.splice(next.indexOf(targetId) + (after ? 1 : 0), 0, sectionId);
    setSectionOrder(next);
    try { window.localStorage.setItem(`project-workspace:section-order:${projectId}`, JSON.stringify(next)); } catch {}
  };

  const moveThread = (event: React.DragEvent, sectionId: string | null) => {
    event.preventDefault();
    setDropTarget(null);
    const threadId = event.dataTransfer.getData("application/x-project-workspace-thread");
    const thread = projectThreads.find((item) => item.id === threadId && !item.isArchived);
    if (thread === undefined || workspaceSectionId(sectionState, thread) === sectionId) return;
    setSectionError(null);
    void changeSection({ action: "assign", threadId, id: sectionId }).catch((cause) => setSectionError(errorMessage(cause)));
  };

  const updateQuery = (value: string) => {
    setQuery(value);
    setLimit(pageSize);
    setChecked(new Set());
  };

  const closeSearch = () => {
    setSearchOpen(false);
    if (query) updateQuery("");
  };

  let remaining = limit;
  return (
    <section aria-label="Project threads" className="flex min-h-0 min-w-0 flex-1 flex-col @3xl:flex-row">
      <div className={cn("min-h-0 min-w-0 flex-1 flex-col @3xl:w-[27.3rem] @3xl:max-w-[50%] @3xl:flex-none @3xl:border-r @3xl:border-border", showThreadPane ? "hidden @3xl:flex" : "flex")}>
        <div className="shrink-0 space-y-2 border-b border-border p-2">
          <div className="flex flex-wrap items-center gap-1">
            <Button size="sm" onClick={() => startComposer(null)}>New thread</Button>
            <Button size="sm" variant="ghost" onClick={() => {
              setArchived(false);
              setSectionError(null);
              setSectionEditor({ name: "" });
            }}>New section</Button>
            <Button
              ref={searchButton}
              size="icon"
              variant="ghost"
              className="size-8"
              aria-label="Search threads"
              aria-expanded={searchOpen}
              onClick={() => {
                if (searchOpen) closeSearch();
                else setSearchOpen(true);
              }}
            >
              <Icon name="Search" aria-hidden="true" />
            </Button>
            <DropdownMenu.Root>
              <DropdownMenu.Trigger asChild>
                <Button size="icon" variant="ghost" className="size-8" aria-label="Thread list options"><Icon name="MoreHorizontal" aria-hidden="true" /></Button>
              </DropdownMenu.Trigger>
              <DropdownMenu.Portal>
                <DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-40 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                  <DropdownMenu.Item className="cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active" onSelect={() => {
                    setArchived(!archived);
                    setLimit(pageSize);
                    resetSelection();
                  }}>{archived ? "Show active threads" : "Archive"}</DropdownMenu.Item>
                  <DropdownMenu.Item className="cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active" onSelect={() => {
                    if (selecting) resetSelection();
                    else setSelecting(true);
                  }}>{selecting ? "Exit selection" : "Select"}</DropdownMenu.Item>
                </DropdownMenu.Content>
              </DropdownMenu.Portal>
            </DropdownMenu.Root>
          </div>
          {sectionError === null || sectionEditor !== null ? null : <p role="alert" className="text-xs text-destructive">{sectionError}</p>}
          {sectionLoadError === null ? null : <div className="flex items-center gap-1"><p role="alert" className="text-xs text-destructive">{sectionLoadError}</p><Button size="sm" variant="ghost" onClick={refreshSections}>Retry</Button></div>}
          {searchOpen ? (
            <Input
              type="search"
              aria-label="Filter threads by title"
              placeholder="Filter by title"
              autoFocus
              value={query}
              onChange={(event) => updateQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.preventDefault();
                closeSearch();
                searchButton.current?.focus();
              }}
            />
          ) : null}
          {bulkThreads.length > 0 ? (
            <div className="flex flex-wrap items-center gap-1" aria-label="Selected thread actions">
              <span className="mr-auto px-1 text-xs text-muted-foreground">{bulkThreads.length} selected</span>
              {archived ? null : <Button size="sm" variant="ghost" disabled={runningAction} onClick={() => void runBulk("archive")}>Archive selected</Button>}
              <Button size="sm" variant="ghost" disabled={runningAction} onClick={() => void runBulk("delete")}>Delete selected</Button>
            </div>
          ) : null}
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2" aria-label={archived ? "Archived threads" : "Active threads"}>
          {status === "loading" && matchingThreads.length === 0 ? <p className="p-2 text-xs text-muted-foreground">Loading threads…</p> : null}
          {status === "error" ? <p className="p-2 text-xs text-destructive" role="alert">Could not load threads.</p> : null}
          {status === "ready" && matchingThreads.length === 0 ? (
            <p className="p-2 text-xs text-muted-foreground">{search
              ? (loadingBadges ? "Searching thread topics…" : "No matching threads.")
              : archived ? "No archived threads on the loaded pages." : "No project threads yet."}</p>
          ) : null}
          {groups.map((group) => {
            const visible = group.rows.slice(0, remaining);
            remaining -= visible.length;
            const isSection = projectSections.some((section) => section.id === group.id) && !archived;
            if (visible.length === 0 && !isSection && !(group.id === "project" && group.name !== null)) return null;
            return (
              <div key={group.id} className={cn("mb-1 rounded", dropTarget === group.id && "bg-accent ring-1 ring-ring")} onDragOver={isSection || group.id === "project" ? (event) => { if (event.dataTransfer.types.includes("application/x-project-workspace-thread") || event.dataTransfer.types.includes("application/x-project-workspace-section")) { event.preventDefault(); event.dataTransfer.dropEffect = "move"; setDropTarget(group.id); } } : undefined} onDragLeave={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDropTarget(null); }} onDrop={isSection || group.id === "project" ? (event) => {
                const sectionId = event.dataTransfer.getData("application/x-project-workspace-section");
                if (sectionId) {
                  event.preventDefault();
                  event.stopPropagation();
                  const bounds = event.currentTarget.getBoundingClientRect();
                  moveSection(sectionId, group.id, event.clientY > bounds.top + bounds.height / 2);
                  setDropTarget(null);
                } else moveThread(event, isSection ? group.id : null);
              } : undefined}>
                {group.name === null ? null : isSection || group.id === "project" ? (
                  <div className="flex items-center gap-1" draggable={!query.trim()} onDragStart={(event) => { event.stopPropagation(); event.dataTransfer.setData("application/x-project-workspace-section", group.id); event.dataTransfer.effectAllowed = "move"; }} onDragEnd={() => setDropTarget(null)}>
                    <button type="button" className="flex min-w-0 flex-1 items-center gap-1 px-2 py-1 text-left text-xs font-medium text-muted-foreground" aria-expanded={!collapsed.has(group.id)} onClick={() => setCollapsed((previous) => { const next = new Set(previous); if (next.has(group.id)) next.delete(group.id); else next.add(group.id); return next; })}>
                      <Icon name="ChevronRight" className={cn("size-3", !collapsed.has(group.id) && "rotate-90")} /><h2 className="truncate">{group.name}</h2>
                    </button>
                    <Button size="icon" variant="ghost" className="size-7 max-md:size-9" aria-label={"New thread in " + group.name} onClick={() => startComposer(isSection ? group.id : null)}><Icon name="MessageSquarePlus" aria-hidden="true" /></Button>
                    <DropdownMenu.Root>
                      <DropdownMenu.Trigger asChild><Button size="icon" variant="ghost" className="size-7" aria-label={"Section actions for " + group.name}><Icon name="MoreHorizontal" aria-hidden="true" /></Button></DropdownMenu.Trigger>
                      <DropdownMenu.Portal><DropdownMenu.Content {...portalScope} align="end" sideOffset={4} className="z-50 min-w-40 rounded-md border border-border bg-card p-1 text-foreground shadow-md">
                        {(() => {
                          const sectionGroups = groups.filter((item) => item.id === "project" || projectSections.some((section) => section.id === item.id));
                          const index = sectionGroups.findIndex((item) => item.id === group.id);
                          return <>
                            <DropdownMenu.Item disabled={index <= 0 || !!query.trim()} className="cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active data-[disabled]:opacity-50" onSelect={() => moveSection(group.id, sectionGroups[index - 1].id)}>Move up</DropdownMenu.Item>
                            <DropdownMenu.Item disabled={index >= sectionGroups.length - 1 || !!query.trim()} className="cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active data-[disabled]:opacity-50" onSelect={() => moveSection(group.id, sectionGroups[index + 1].id, true)}>Move down</DropdownMenu.Item>
                          </>;
                        })()}
                        {isSection ? <>
                          <DropdownMenu.Item className="cursor-pointer rounded-sm px-2 py-1.5 text-sm outline-none focus:bg-state-active" onSelect={() => { setSectionError(null); setSectionEditor({ id: group.id, name: group.name! }); }}>Rename</DropdownMenu.Item>
                          <DropdownMenu.Item className="cursor-pointer rounded-sm px-2 py-1.5 text-sm text-destructive outline-none focus:bg-state-active" onSelect={() => setDeleteSection({ id: group.id, name: group.name! })}>Delete</DropdownMenu.Item>
                        </> : null}
                      </DropdownMenu.Content></DropdownMenu.Portal>
                    </DropdownMenu.Root>
                  </div>
                ) : <h2 className="px-2 py-1 text-xs font-medium text-muted-foreground">{group.name}</h2>}
                {((isSection || group.id === "project") && collapsed.has(group.id) ? [] : visible).map((row) => (
                  <ThreadRow
                    key={row.thread.id}
                    {...row}
                    badges={threadBadges?.[row.thread.id]}
                    provider={providerById.get(row.thread.providerId)}
                    current={!showComposer && selected === row.thread.id}
                    selecting={selecting}
                    bulkThreads={bulkThreads}
                    onSelect={() => { setSelected(row.thread.id); setComposing(false); setShowThreadPane(true); }}
                    onToggle={() => setChecked((previous) => {
                      const next = new Set(previous);
                      if (next.has(row.thread.id)) next.delete(row.thread.id);
                      else next.add(row.thread.id);
                      return next;
                    })}
                    onToggleChildren={() => setCollapsedThreads((previous) => {
                      const next = new Set(previous);
                      if (!next.delete(row.thread.id)) next.add(row.thread.id);
                      return next;
                    })}
                  />
                ))}
              </div>
            );
          })}
          {matchingThreads.length > limit ? (
            <Button variant="ghost" size="sm" onClick={() => setLimit((count) => count + pageSize)}>More threads</Button>
          ) : archivePage?.hasNextPage || archivePage?.isFetchNextPageError ? (
            <Button variant="ghost" size="sm" disabled={archivePage.isFetchingNextPage} onClick={() => {
              void archivePage.fetchNextPage().catch(() => {});
            }}>{archivePage.isFetchNextPageError ? "Retry loading archive" : "Load more archived threads"}</Button>
          ) : null}
        </div>
      </div>
      <div className={cn("min-h-0 min-w-0 flex-1 flex-col", showThreadPane ? "flex" : "hidden @3xl:flex")}>
        <div className="shrink-0 border-b border-border px-2 @3xl:hidden">
          <Button type="button" size="sm" variant="ghost" onClick={() => setShowThreadPane(false)}>
            <Icon name="ChevronLeft" aria-hidden="true" /> Back to threads
          </Button>
        </div>
        {showComposer ? (
          <div className="mx-auto flex min-h-0 w-full max-w-[760px] flex-1 flex-col overflow-y-auto px-4 pb-4 pt-2">
            {selected === undefined || invalidSelection ? null : (
              <div className="flex shrink-0 justify-end">
                <Button size="sm" variant="ghost" onClick={() => setComposing(false)}>Cancel</Button>
              </div>
            )}
            {selectedSection === undefined ? null : <p className="px-1 text-xs text-muted-foreground">New thread in {selectedSection.name}</p>}
            <NewThreadComposer
              defaultProjectId={projectId}
              draftKey={"project-workspace:new-thread:" + projectId}
              focusRequest={composing ? 1 : undefined}
              className="min-h-56 flex-1"
              onSubmit={createThread}
            />
          </div>
        ) : (
          <WorkspaceThreadPane
            projectId={projectId}
            threadId={selected}
            topic={threadBadges?.[selected]?.topic}
            thread={selectedThread.status === "ready" ? selectedThread.thread : null}
            orchestratorUnavailable={orchestratorUnavailable}
          />
        )}
      </div>
      <Dialog open={sectionEditor !== null} onOpenChange={(open) => { if (!open && !sectionBusy) { setSectionEditor(null); setSectionError(null); } }}>
        <DialogContent className="max-w-sm">
          <DialogHeader>
            <DialogTitle>{sectionEditor?.id === undefined ? "New section" : "Rename section"}</DialogTitle>
            <DialogDescription>Sections organize threads in this project.</DialogDescription>
          </DialogHeader>
          {sectionEditor === null ? null : (
            <form className="space-y-4" onSubmit={(event) => {
              event.preventDefault();
              const name = sectionEditor.name.trim();
              if (!name || sectionBusy) return;
              setSectionBusy(true);
              setSectionError(null);
              const operation = sectionEditor.id === undefined
                ? changeSection({ action: "create", name })
                : changeSection({ action: "rename", id: sectionEditor.id, name });
              void operation.then(() => setSectionEditor(null)).catch((cause) => setSectionError(errorMessage(cause))).finally(() => setSectionBusy(false));
            }}>
              <Input autoFocus aria-label="Section name" placeholder="Section name" maxLength={160} value={sectionEditor.name} onChange={(event) => setSectionEditor({ ...sectionEditor, name: event.target.value })} />
              {sectionError === null ? null : <p role="alert" className="text-xs text-destructive">{sectionError}</p>}
              <DialogFooter>
                <Button variant="outline" type="button" disabled={sectionBusy} onClick={() => { setSectionEditor(null); setSectionError(null); }}>Cancel</Button>
                <Button type="submit" disabled={sectionBusy || !sectionEditor.name.trim()}>{sectionEditor.id === undefined ? "Create" : "Save"}</Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>
      <ConfirmDialog open={deleteSection !== null} title="Delete section?" description="Threads in this section will remain available in the project’s Threads group." onClose={() => setDeleteSection(null)} onConfirm={() => {
        if (deleteSection === null) return;
        void changeSection({ action: "delete", id: deleteSection.id }).catch((cause) => setSectionError(errorMessage(cause)));
      }} />
    </section>
  );
}
