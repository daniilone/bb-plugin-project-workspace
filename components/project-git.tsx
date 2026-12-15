import { useRef, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { gitCommandGroups, gitCommands } from "@/lib/git-actions";
import { workspaceGitContract, type GitAction, type GitCommand, type GitDestination } from "@/lib/git-contract";
import { EmptyState, LoadingState } from "./empty-state";
import { GitActionDialog, GitChanges, GitHistory, GitResources } from "./project-git-views";
import { GitReview } from "./project-git-review";
import { errorMessage } from "./utils";
import { RepositorySelectors, type ProjectCheckout, type ProjectRepositories } from "./project-repositories";

const selectClass = "min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm";
const sections = { changes: "Changes", history: "History", refs: "Branches & tags", review: "Review", repository: "Repository" };

export type GitFileLocation = { hostId: string; checkoutPath: string; rootPath: string };
export type GitFileActions = {
  onOpenFile?: (path: string) => void;
  onUpload?: (location: GitFileLocation, paths: string[]) => Promise<void>;
};

export function ProjectGit({ repositories, onSshTerminal, onOpenFile, onUpload }: {
  repositories: ProjectRepositories;
  onSshTerminal?: () => void;
} & GitFileActions) {
  const { checkout, destination } = repositories;
  return (
    <section aria-label="Git workspace" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <RepositorySelectors repositories={repositories} />
        {onSshTerminal && <Button size="sm" variant="ghost" onClick={onSshTerminal}>SSH Git terminal</Button>}
      </div>
      {checkout && destination ? (
        <CheckoutGit key={JSON.stringify(destination)} checkout={checkout} destination={destination}
          onOpenFile={onOpenFile} onUpload={onUpload} />
      ) : !repositories.checkoutLoading && !repositories.error && repositories.checkouts.length === 0 ? (
        <EmptyState icon="GitBranch" title="No checkout available" description="Add a project source or open a project environment in BB." />
      ) : null}
    </section>
  );
}

export type RunGitAction = (action: GitAction, label: string) => Promise<boolean>;
export type ChooseGitCommand = (command: GitCommand, values?: [string?, string?]) => void;

function CheckoutGit({ checkout, destination, onOpenFile, onUpload }: {
  checkout: ProjectCheckout;
  destination: GitDestination;
} & GitFileActions) {
  const sdk = useSdk();
  const navigate = useBbNavigate();
  const snapshot = experimental_useRpcQuery({ contract: workspaceGitContract, method: "git_snapshot", input: destination });
  const action = experimental_useRpcMutation({ contract: workspaceGitContract, method: "git_action" });
  const [section, setSection] = useState<keyof typeof sections>("changes");
  const [command, setCommand] = useState<{ id: GitCommand; values?: [string?, string?] }>();
  const [feedback, setFeedback] = useState<{ ok: boolean; label: string; output?: string }>();
  const [revision, setRevision] = useState(0);
  const [terminalBusy, setTerminalBusy] = useState(false);
  const actionLock = useRef(false);
  const terminalId = useRef<string>(undefined);
  const data = snapshot.data;

  const refresh = async () => {
    await snapshot.refetch();
    setRevision((value) => value + 1);
  };

  const run: RunGitAction = async (input, label) => {
    if (actionLock.current) return false;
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
  const path = destination.repository ?? checkout.path;
  const busy = action.isPending || snapshot.isFetching;
  const canReview = destination.environmentId !== undefined && destination.repository === undefined;
  const choices = Object.entries(sections).filter(([id]) => id !== "review" || canReview);

  return <>
    <div className="shrink-0 space-y-2 border-b border-border bg-card/40 px-3 py-2">
      <div className="flex flex-wrap items-center gap-2">
        {data?.initialized ? <div className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
          <Icon name="GitBranch" className="size-4 shrink-0" />
          <span className="break-all font-medium">{data.branch ?? "Detached " + (data.head?.slice(0, 8) ?? "HEAD")}</span>
          {data.upstream && <span className="break-all text-xs text-muted-foreground">{data.upstream} · ↑{data.ahead} ↓{data.behind}</span>}
          {data.operation && <span className="rounded border border-border px-2 py-0.5 text-xs">{data.operation} in progress</span>}
        </div> : null}
        <div className="ml-auto flex flex-wrap items-center gap-1">
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void refresh()}>Refresh</Button>
          {data?.initialized && <>
            <Button size="sm" variant="ghost" disabled={busy || data.remotes.length === 0} onClick={() => choose("fetch")}>Fetch</Button>
            <Button size="sm" variant="ghost" disabled={busy || !data.upstream || !!data.operation} onClick={() => choose("pull")}>Pull</Button>
            {data.upstream
              ? <Button size="sm" variant="outline" disabled={busy || !!data.operation} onClick={() => choose("push")}>Push</Button>
              : <Button size="sm" variant="outline" disabled={busy || !data.branch || !data.head || data.remotes.length === 0 || !!data.operation} onClick={() => choose("publish", [data.remotes[0]])}>Publish</Button>}
          </>}
          <Button size="sm" variant="outline" disabled={terminalBusy} onClick={() => void openTerminal()}>
            <Icon name="Terminal" className="size-4" /> Git terminal
          </Button>
        </div>
      </div>
      {data?.initialized && <div className="flex flex-wrap items-center gap-2">
        <nav aria-label="Git sections" className="flex flex-wrap items-center gap-1">
          {choices.map(([id, label]) => <Button key={id} size="sm" variant={section === id ? "secondary" : "ghost"} aria-pressed={section === id} onClick={() => setSection(id as keyof typeof sections)}>
            {label}{id === "changes" ? " (" + data.fileCount + ")" : ""}
          </Button>)}
        </nav>
        <select className={selectClass + " ml-auto"} aria-label="Git actions" disabled={busy} value="" onChange={(event) => choose(event.target.value as GitCommand)}>
          <option value="" disabled>Git actions</option>
          {gitCommandGroups.map(({ label, commands }) => (
            <optgroup key={label} label={label}>{commands.map((id) => <option key={id} value={id}>{gitCommands[id].label}</option>)}</optgroup>
          ))}
        </select>
      </div>}
      {data?.operation && data.operation !== "bisect" && <div className="flex flex-wrap gap-1">
        <Button variant="outline" size="sm" disabled={busy || data.files.some((file) => file.conflict)} onClick={() => choose("continue")}>Continue</Button>
        {data.operation !== "merge" && <Button variant="ghost" size="sm" disabled={busy} onClick={() => choose("skip")}>Skip commit</Button>}
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => choose("abort")}>Abort</Button>
      </div>}
    </div>
    {snapshot.error && <p role="alert" className="border-b border-border px-3 py-2 text-sm text-destructive">{errorMessage(snapshot.error)}</p>}
    {feedback && <details open={!feedback.ok || feedback.label === gitCommands["clean-preview"].label} className="shrink-0 border-b border-border px-3 py-2 text-sm">
      <summary className={feedback.ok ? "cursor-pointer" : "cursor-pointer text-destructive"} role={feedback.ok ? "status" : "alert"}>{feedback.label}</summary>
      {feedback.output && <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-xs">{feedback.output}</pre>}
    </details>}
    {data === undefined ? snapshot.error ? null : <LoadingState label="Loading Git status…" /> : !data.initialized ? (
      <EmptyState icon="GitBranch" title="This folder has no Git repository" description={path}
        action={<Button variant="outline" disabled={busy} onClick={() => choose("init")}>Initialize repository</Button>} />
    ) : section === "changes" ? <GitChanges destination={destination} checkout={checkout} snapshot={data} busy={busy}
      revision={revision} run={run} choose={choose} onOpenFile={onOpenFile} onUpload={onUpload} />
      : section === "history" ? <GitHistory destination={destination} revision={revision} choose={choose} busy={busy} hasHead={data.head !== null} />
      : section === "review" && destination.environmentId ? <GitReview destination={destination} environmentId={destination.environmentId} snapshot={data} defaultBase={checkout.mergeBaseBranch} />
      : <GitResources key={section} destination={destination} section={section === "refs" ? "refs" : "repository"} revision={revision} choose={choose} busy={busy} />}
    {command && <GitActionDialog key={command.id} command={command.id} initial={command.values} busy={action.isPending}
      onClose={() => setCommand(undefined)} onRun={(value, extra) => {
        void run({ kind: "command", command: command.id, value, extra }, gitCommands[command.id].label);
        setCommand(undefined);
      }} />}
  </>;
}
