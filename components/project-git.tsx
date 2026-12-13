import { useEffect, useRef, useState } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery, useBbNavigate, useSdk } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Icon } from "@/components/ui/icon";
import { gitCommandGroups, gitCommands } from "@/lib/git-actions";
import { workspaceGitContract, type GitAction, type GitCommand, type GitDestination } from "@/lib/git-contract";
import { EmptyState, LoadingState } from "./empty-state";
import { GitActionDialog, GitChanges, GitHistory, GitResources } from "./project-git-views";
import { GitReview } from "./project-git-review";
import { errorMessage } from "./utils";

type Sdk = ReturnType<typeof useSdk>;
type Environment = Awaited<ReturnType<Sdk["environments"]["get"]>>;
type Repository = {
  key: string;
  label: string;
  path: string;
  hostId: string;
  environmentId?: string;
  sourceId?: string;
  mergeBaseBranch?: string;
};

const selectClass = "min-w-0 max-w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm";
const sections = { changes: "Changes", history: "History", refs: "Branches & tags", review: "Review", repository: "Repository" };

async function readyEnvironments(sdk: Sdk, projectId: string, signal: AbortSignal) {
  const environments: Environment[] = [];
  const limit = 100;
  for (let offset = 0; ; offset += limit) {
    const page = await sdk.environments.list({ projectId, status: "ready", limit, offset, signal });
    environments.push(...page);
    if (page.length < limit) return environments;
  }
}

function checkoutOptions(
  sources: Awaited<ReturnType<Sdk["projects"]["get"]>>["sources"],
  environments: Environment[],
): Repository[] {
  const options = new Map<string, Repository>();
  const keyOf = (hostId: string, path: string) => JSON.stringify([hostId, path]);
  for (const source of [...sources].sort((a, b) => Number(b.isDefault) - Number(a.isDefault))) {
    const key = keyOf(source.hostId, source.path);
    options.set(key, { key, sourceId: source.id, label: source.isDefault ? "Project checkout" : "Project source", hostId: source.hostId, path: source.path });
  }
  for (const environment of environments) {
    const { path, hostId } = environment;
    if (path === null || environment.lifecycle.phase !== "active") continue;
    const key = keyOf(hostId, path);
    if (options.get(key)?.environmentId !== undefined) continue;
    const label = environment.name ?? (environment.isWorktree ? "Worktree" : options.get(key)?.label ?? "Environment");
    options.set(key, {
      key, label, hostId, path, environmentId: environment.id,
      mergeBaseBranch: environment.mergeBaseBranch ?? environment.defaultBranch ?? undefined,
    });
  }
  return [...options.values()];
}

export function ProjectGit({ projectId, onSshTerminal }: { projectId: string; onSshTerminal?: () => void }) {
  const sdk = useSdk();
  const [repositories, setRepositories] = useState<Repository[] | null>(null);
  const [selected, setSelected] = useState("");
  const [nestedPath, setNestedPath] = useState("");
  const [nested, setNested] = useState<Awaited<ReturnType<Sdk["environments"]["experimental_repos"]>>>();
  const [nestedError, setNestedError] = useState<string>();
  const [error, setError] = useState<string>();
  const [revision, setRevision] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setError(undefined);
    void Promise.allSettled([sdk.projects.get({ projectId, signal }), readyEnvironments(sdk, projectId, signal)]).then(([project, environmentResult]) => {
      if (signal.aborted) return;
      if (project.status === "rejected") {
        setError(errorMessage(project.reason));
        return;
      }
      if (environmentResult.status === "rejected") setError(errorMessage(environmentResult.reason));
      const options = checkoutOptions(project.value.sources, environmentResult.status === "fulfilled" ? environmentResult.value : []);
      setRepositories(options);
      setSelected((previous) => options.some(({ key }) => key === previous) ? previous : options[0]?.key ?? "");
    });
    return () => controller.abort();
  }, [sdk, projectId, revision]);

  const checkout = repositories?.find(({ key }) => key === selected);
  const environmentId = checkout?.environmentId;
  useEffect(() => {
    if (environmentId === undefined) return;
    const controller = new AbortController();
    const { signal } = controller;
    setNestedError(undefined);
    void sdk.environments.experimental_repos({ environmentId, signal }).then((result) => {
      if (signal.aborted) return;
      setNested(result);
      setNestedPath((previous) => result.repos.some(({ path, source }) => source !== "main" && path === previous) ? previous : "");
    }).catch((cause) => { if (!signal.aborted) setNestedError(errorMessage(cause)); });
    return () => controller.abort();
  }, [sdk, environmentId, revision]);

  const choices = nested?.repos.filter(({ source, path }) => source !== "main" && path !== checkout?.path) ?? [];
  const repository = choices.find(({ path }) => path === nestedPath)?.path;
  return (
    <section aria-label="Git workspace" className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        {checkout && repositories ? <>
          <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            Checkout
            <select className={selectClass} value={selected} onChange={(event) => {
              setSelected(event.target.value);
              setNested(undefined);
              setNestedError(undefined);
              setNestedPath("");
            }}>
              {repositories.map((entry) => <option key={entry.key} value={entry.key}>{entry.label} · {entry.path} ({entry.hostId})</option>)}
            </select>
          </label>
          {choices.length > 0 ? <label className="flex min-w-0 flex-wrap items-center gap-2 text-sm">
            Repository
            <select className={selectClass} value={repository ?? ""} onChange={(event) => setNestedPath(event.target.value)}>
              <option value="">Main repository</option>
              {choices.map(({ label, path }) => <option key={path} value={path}>{label || path}</option>)}
            </select>
          </label> : null}
        </> : null}
        <Button size="sm" variant="ghost" onClick={() => setRevision((value) => value + 1)}>Reload checkouts</Button>
        {onSshTerminal && <Button size="sm" variant="ghost" onClick={onSshTerminal}>SSH Git terminal</Button>}
      </div>
      {error || nestedError ? <p role="alert" className="border-b border-border px-3 py-2 text-sm text-destructive">{error ?? nestedError}</p> : null}
      {nested?.truncated ? <p className="px-3 py-2 text-xs text-muted-foreground">BB found more repositories than can be listed here.</p> : null}
      {checkout ? (
        <CheckoutGit key={JSON.stringify([checkout.key, environmentId, repository])} checkout={checkout} destination={
          environmentId !== undefined
            ? { projectId, environmentId, ...(repository !== undefined ? { repository } : {}) }
            : { projectId, sourceId: checkout.sourceId! }
        } />
      ) : repositories === null && error === undefined ? <LoadingState label="Loading project checkouts…" /> : (
        <EmptyState icon="GitBranch" title="No checkout available" description="Add a project source or open a project environment in BB." />
      )}
    </section>
  );
}

export type RunGitAction = (action: GitAction, label: string) => Promise<boolean>;
export type ChooseGitCommand = (command: GitCommand, values?: [string?, string?]) => void;

function CheckoutGit({ checkout, destination }: { checkout: Repository; destination: GitDestination }) {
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
          {data.upstream && <span className="text-xs text-muted-foreground">{data.upstream} · ↑{data.ahead} ↓{data.behind}</span>}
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
    ) : section === "changes" ? <GitChanges destination={destination} checkout={checkout} snapshot={data} busy={busy} revision={revision} run={run} choose={choose} />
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
