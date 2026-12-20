import { useEffect, useRef, useState, type ReactNode } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import { cn } from "@/lib/utils";
import { gitCommandGroups, gitCommands } from "@/lib/git-actions";
import { workspaceGitContract, type GitAction, type GitCommand, type GitDestination, type GitSnapshot } from "@/lib/git-contract";
import { EmptyState, LoadingState } from "./empty-state";
import { GitActionDialog, GitHistory, GitResources, gitBody, gitColumns, gitList, useGitChanges } from "./project-git-views";
import { GitReview } from "./project-git-review";
import { errorMessage } from "./utils";
import { RepositorySelectors, type ProjectRepositories } from "./project-repositories";

const selectClass = "h-7 min-w-0 max-w-32 rounded-md border border-input bg-background px-2 text-xs";
const sections = { changes: "Changes", history: "History", refs: "Branches & tags", review: "Review", repository: "Repository" };
const emptySnapshot: GitSnapshot = {
  initialized: false, branch: null, head: null, upstream: null, ahead: 0, behind: 0,
  operation: null, files: [], fileCount: 0, remotes: [],
};
const emptyDestination: GitDestination = { projectId: "" };
const emptyCheckout = { hostId: "", path: "" };

export type GitFileLocation = { hostId: string; checkoutPath: string; rootPath: string };
export type GitFileActions = {
  onOpenFile?: (path: string) => void;
  onUpload?: (location: GitFileLocation, paths: string[]) => Promise<void>;
};

export type RunGitAction = (action: GitAction, label: string) => Promise<boolean>;
export type ChooseGitCommand = (command: GitCommand, values?: [string?, string?]) => void;

export interface UseProjectGitViewOptions extends GitFileActions {
  enabled: boolean;
  repositories: ProjectRepositories;
  onSshTerminal?: () => void;
  externalRefresh?: number;
  editorOpen?: boolean;
  openTabCount?: number;
  onSetEditorOpen?: (open: boolean) => void;
}

export interface ProjectGitViewParts {
  header: ReactNode;
  left: ReactNode;
  right: ReactNode;
  full: ReactNode;
  dialogs: ReactNode;
  hasSplit: boolean;
  compactShowingDetail: boolean;
}

export function useProjectGitView({
  enabled,
  repositories,
  onSshTerminal,
  onOpenFile,
  onUpload,
  externalRefresh = 0,
  editorOpen = false,
  openTabCount = 0,
  onSetEditorOpen,
}: UseProjectGitViewOptions): ProjectGitViewParts {
  const compact = useIsCompactViewport();
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const { checkout, destination } = repositories;
  const destinationKey = destination ? JSON.stringify(destination) : "";

  const snapshot = experimental_useRpcQuery({
    contract: workspaceGitContract,
    method: "git_snapshot",
    input: destination ?? emptyDestination,
    enabled: enabled && destination !== undefined,
  });
  const action = experimental_useRpcMutation({ contract: workspaceGitContract, method: "git_action" });
  const [section, setSection] = useState<keyof typeof sections>("changes");
  const [command, setCommand] = useState<{ id: GitCommand; values?: [string?, string?] }>();
  const [feedback, setFeedback] = useState<{ ok: boolean; label: string; output?: string }>();
  const [revision, setRevision] = useState(0);
  const [terminalBusy, setTerminalBusy] = useState(false);
  const actionLock = useRef(false);
  const terminalId = useRef<string>(undefined);
  const previousDestination = useRef(destinationKey);
  const previousExternalRefresh = useRef(externalRefresh);

  useEffect(() => {
    if (previousDestination.current === destinationKey) return;
    previousDestination.current = destinationKey;
    setSection("changes");
    setCommand(undefined);
    setFeedback(undefined);
    setRevision(0);
    terminalId.current = undefined;
  }, [destinationKey]);

  useEffect(() => {
    if (previousExternalRefresh.current === externalRefresh) return;
    previousExternalRefresh.current = externalRefresh;
    if (!enabled || !destination) return;
    void snapshot.refetch();
    setRevision((value) => value + 1);
  }, [externalRefresh, enabled, destination, snapshot.refetch]);

  const data = destination ? snapshot.data : undefined;

  const refresh = async () => {
    if (!destination) return;
    await snapshot.refetch();
    setRevision((value) => value + 1);
  };

  const run: RunGitAction = async (input, label) => {
    if (actionLock.current || !destination) return false;
    actionLock.current = true;
    setFeedback(undefined);
    try {
      const result = await action.mutate({ ...destination, action: input });
      setFeedback({ ok: result.exitCode === 0, label: result.exitCode === 0 ? label : label + " · exit " + result.exitCode, output: result.output });
      return result.exitCode === 0;
    } catch (cause) {
      setFeedback({ ok: false, label, output: errorMessage(cause) });
      return false;
    } finally {
      try { await refresh(); } finally { actionLock.current = false; }
    }
  };

  const choose: ChooseGitCommand = (id, values) => {
    if (actionLock.current) return;
    const item = gitCommands[id];
    if (item.fields || item.confirm) setCommand({ id, values });
    else void run({ kind: "command", command: id }, item.label);
  };

  const openTerminal = async () => {
    if (!checkout || !destination) return;
    setTerminalBusy(true);
    try {
      if (terminalId.current && await navigate.experimental_openTerminal({ terminalId: terminalId.current })) return;
      const path = destination.repository ?? checkout.path;
      const terminal = await sdk.terminals.create({
        cols: 120, rows: 35, title: "Git · " + (path.split(/[/\\]/).filter(Boolean).at(-1) ?? checkout.label),
        scope: destination.environmentId && !destination.repository
          ? { kind: "environment", environmentId: destination.environmentId }
          : { kind: "host_path", hostId: checkout.hostId, cwd: path },
      });
      terminalId.current = terminal.id;
      if (!await navigate.experimental_openTerminal({ terminalId: terminal.id })) {
        await sdk.terminals.close({ terminalId: terminal.id, mode: "if-clean" });
        terminalId.current = undefined;
        throw new Error("BB could not open a terminal on this surface.");
      }
    } catch (cause) {
      setFeedback({ ok: false, label: "Git terminal", output: errorMessage(cause) });
    } finally {
      setTerminalBusy(false);
    }
  };

  const busy = action.isPending || snapshot.isFetching;
  const changes = useGitChanges({
    destination: destination ?? emptyDestination,
    checkout: checkout ?? emptyCheckout,
    snapshot: data ?? emptySnapshot,
    busy,
    revision,
    run,
    choose,
    onOpenFile,
    onUpload,
    onSelectFile: () => onSetEditorOpen?.(false),
  });

  if (!enabled) {
    return { header: null, left: null, right: null, full: null, dialogs: null, hasSplit: false, compactShowingDetail: false };
  }

  const path = destination && checkout ? (destination.repository ?? checkout.path) : "";
  const canReview = destination?.environmentId !== undefined && destination.repository === undefined;
  const choices = Object.entries(sections).filter(([id]) => id !== "review" || canReview);
  const showingChanges = Boolean(checkout && destination && data?.initialized && section === "changes");

  const header = (
    <div className="shrink-0">
      <div className={cn("flex flex-wrap items-center gap-1.5 border-b border-border bg-card/40 px-2.5 py-1.5", compact && "gap-1 px-2 py-1")}>
        <RepositorySelectors repositories={repositories} />
        {checkout && destination && data?.initialized && (
          <div className="flex min-w-0 items-center gap-1.5 text-xs">
            <Icon name="GitBranch" className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            <span className="truncate font-semibold">{data.branch ?? "Detached " + (data.head?.slice(0, 8) ?? "HEAD")}</span>
            {data.upstream && (
              <span className="shrink-0 rounded bg-muted px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                {data.upstream} · ↑{data.ahead} ↓{data.behind}
              </span>
            )}
            {data.operation && (
              <span className="shrink-0 rounded border border-amber-500/40 bg-amber-500/10 px-1.5 py-0.5 text-[11px] text-amber-700 dark:text-amber-300">
                {data.operation} in progress
              </span>
            )}
            {data.operation && data.operation !== "bisect" && (
              <div className="flex items-center gap-1">
                <Button variant="outline" size="sm" className="h-6 px-2 text-xs" disabled={busy || data.files.some((file) => file.conflict)} onClick={() => choose("continue")}>Continue</Button>
                {data.operation !== "merge" && <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" disabled={busy} onClick={() => choose("skip")}>Skip commit</Button>}
                <Button variant="ghost" size="sm" className="h-6 px-2 text-xs" disabled={busy} onClick={() => choose("abort")}>Abort</Button>
              </div>
            )}
          </div>
        )}
        <div className={cn("flex items-center gap-1", compact ? "w-full overflow-x-auto pb-0.5" : "ml-auto flex-wrap")}>
          {checkout && destination && <>
            <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" disabled={busy} onClick={() => void refresh()}>Refresh</Button>
            {data?.initialized && <>
              <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" disabled={busy || data.remotes.length === 0} onClick={() => choose("fetch")}>Fetch</Button>
              <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" disabled={busy || !data.upstream || !!data.operation} onClick={() => choose("pull")}>Pull</Button>
              {data.upstream
                ? <Button size="sm" variant="outline" className="h-7 shrink-0 px-2 text-xs" disabled={busy || !!data.operation} onClick={() => choose("push")}>Push</Button>
                : <Button size="sm" variant="outline" className="h-7 shrink-0 px-2 text-xs" disabled={busy || !data.branch || !data.head || data.remotes.length === 0 || !!data.operation} onClick={() => choose("publish", [data.remotes[0]])}>Publish</Button>}
              <select className={cn(selectClass, "shrink-0")} aria-label="Git actions" disabled={busy} value="" onChange={(event) => choose(event.target.value as GitCommand)}>
                <option value="" disabled>Git actions</option>
                {gitCommandGroups.map(({ label, commands }) => (
                  <optgroup key={label} label={label}>{commands.map((id) => <option key={id} value={id}>{gitCommands[id].label}</option>)}</optgroup>
                ))}
              </select>
            </>}
            <Button size="sm" variant="outline" className="h-7 shrink-0 gap-1 px-2 text-xs" disabled={terminalBusy} onClick={() => void openTerminal()}>
              <Icon name="Terminal" className="size-3.5" aria-hidden="true" /> Git terminal
            </Button>
          </>}
          {onSshTerminal && <Button size="sm" variant="ghost" className="h-7 shrink-0 px-2 text-xs" onClick={onSshTerminal}>SSH Git terminal</Button>}
        </div>
      </div>
      {checkout && destination && data?.initialized && (
        <div className="flex items-center gap-1.5 border-b border-border bg-muted/20 px-2.5 py-1">
          <nav aria-label="Git sections" className={cn("flex min-w-0 items-center gap-0.5", compact ? "overflow-x-auto" : "flex-wrap")}>
            {choices.map(([id, label]) => (
              <Button
                key={id}
                size="sm"
                className="h-6 shrink-0 px-2 text-xs"
                variant={section === id ? "secondary" : "ghost"}
                aria-pressed={section === id}
                onClick={() => {
                  setSection(id as keyof typeof sections);
                  if (id !== "changes") onSetEditorOpen?.(false);
                }}
              >
                {label}{id === "changes" ? " (" + data.fileCount + ")" : ""}
              </Button>
            ))}
          </nav>
          {showingChanges && onSetEditorOpen && openTabCount > 0 && (
            <div role="group" aria-label="Git right pane" className="ml-auto flex shrink-0 items-center gap-0.5 rounded-md border border-border bg-background p-0.5">
              <Button
                size="sm"
                variant={!editorOpen ? "secondary" : "ghost"}
                aria-pressed={!editorOpen}
                className="h-5 px-2 text-[11px]"
                onClick={() => onSetEditorOpen(false)}
              >
                Diff
              </Button>
              <Button
                size="sm"
                variant={editorOpen ? "secondary" : "ghost"}
                aria-pressed={editorOpen}
                className="h-5 gap-1 px-2 text-[11px]"
                onClick={() => onSetEditorOpen(true)}
              >
                <Icon name="FileText" className="size-3" aria-hidden="true" />
                Open files ({openTabCount})
              </Button>
            </div>
          )}
        </div>
      )}
      {checkout && destination && snapshot.error && (
        <p role="alert" className="border-b border-border px-2.5 py-1.5 text-xs text-destructive">{errorMessage(snapshot.error)}</p>
      )}
      {checkout && destination && feedback && (
        <details open={!feedback.ok || feedback.label === gitCommands["clean-preview"].label} className="border-b border-border bg-muted/20 px-2.5 py-1.5 text-xs">
          <summary className="flex cursor-pointer items-center gap-2">
            <span className={feedback.ok ? "min-w-0 flex-1" : "min-w-0 flex-1 text-destructive"} role={feedback.ok ? "status" : "alert"}>
              {feedback.label}
            </span>
            <button
              type="button"
              aria-label="Dismiss Git output"
              className="rounded p-0.5 text-muted-foreground hover:bg-state-hover hover:text-foreground"
              onClick={(event) => {
                event.preventDefault();
                setFeedback(undefined);
              }}
            >
              <Icon name="X" className="size-3" aria-hidden="true" />
            </button>
          </summary>
          {feedback.output && <pre className="mt-1.5 max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px]">{feedback.output}</pre>}
        </details>
      )}
    </div>
  );

  let full: ReactNode = null;
  if (!checkout || !destination) {
    if (!repositories.checkoutLoading && !repositories.error && repositories.checkouts.length === 0) {
      full = <EmptyState icon="GitBranch" title="No checkout available" description="Add a project source or open a project environment in BB." />;
    } else {
      full = <div className="min-h-0 flex-1" />;
    }
  } else if (data === undefined) {
    full = snapshot.error ? <div className="min-h-0 flex-1" /> : <LoadingState label="Loading Git status…" />;
  } else if (!data.initialized) {
    full = <EmptyState icon="GitBranch" title="This folder has no Git repository" description={path}
      action={<Button variant="outline" disabled={busy} onClick={() => choose("init")}>Initialize repository</Button>} />;
  } else if (section === "history") {
    full = <GitHistory destination={destination} revision={revision} choose={choose} busy={busy} hasHead={data.head !== null} />;
  } else if (section === "review" && destination.environmentId) {
    full = <GitReview destination={destination} environmentId={destination.environmentId} snapshot={data} defaultBase={checkout.mergeBaseBranch} />;
  } else if (section !== "changes") {
    full = <GitResources key={section} destination={destination} section={section === "refs" ? "refs" : "repository"} revision={revision} choose={choose} busy={busy} />;
  }

  const dialogs = <>
    {changes.confirmDialog}
    {command && <GitActionDialog key={command.id} command={command.id} initial={command.values} busy={action.isPending}
      onClose={() => setCommand(undefined)} onRun={(value, extra) => {
        void run({ kind: "command", command: command.id, value, extra }, gitCommands[command.id].label);
        setCommand(undefined);
      }} />}
  </>;

  return {
    header,
    left: showingChanges ? changes.left : null,
    right: showingChanges ? changes.right : null,
    full,
    dialogs,
    hasSplit: showingChanges,
    compactShowingDetail: showingChanges && (changes.showingDiff || editorOpen),
  };
}

export function ProjectGit({ repositories, onSshTerminal, onOpenFile, onUpload }: {
  repositories: ProjectRepositories;
  onSshTerminal?: () => void;
} & GitFileActions) {
  const compact = useIsCompactViewport();
  const git = useProjectGitView({ enabled: true, repositories, onSshTerminal, onOpenFile, onUpload });
  return (
    <section aria-label="Git workspace" className={cn("flex min-h-0 min-w-0 flex-1 flex-col", compact && "overflow-y-auto")}>
      {git.header}
      {git.hasSplit ? (
        <div className={compact ? "flex min-w-0 flex-1 flex-col" : gitColumns}>
          <div className={compact ? (git.compactShowingDetail ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col") : cn(gitList, "flex flex-col")}>
            {git.left}
          </div>
          {(!compact || git.compactShowingDetail) && (
            <div className={compact ? "flex min-h-0 min-w-0 flex-1 flex-col" : cn(gitBody, "flex flex-col")}>
              {git.right}
            </div>
          )}
        </div>
      ) : git.full}
      {git.dialogs}
    </section>
  );
}
