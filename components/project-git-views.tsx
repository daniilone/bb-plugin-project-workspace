import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { experimental_Diff, experimental_FileLink, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { gitCommandArgs, gitCommands } from "@/lib/git-actions";
import { workspaceGitContract, type GitCommand, type GitCommit, type GitDestination, type GitDetail, type GitDiff, type GitFile, type GitSnapshot } from "@/lib/git-contract";
import { splitGitPatch } from "@/lib/git-patch";
import { cn } from "@/lib/utils";
import { ConfirmDialog } from "./confirm-dialog";
import { EmptyState, LoadingState } from "./empty-state";
import { FileTypeIcon } from "./file-type-icon";
import type { ChooseGitCommand, GitFileActions, GitFileLocation, RunGitAction } from "./project-git";
import { projectFilePath } from "./project-files";
import { errorMessage } from "./utils";

const textAreaClass = "min-h-20 w-full resize-y rounded-md border border-input bg-background p-2 text-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const controlClass = "rounded-md border border-input bg-background px-2 py-1 text-sm";
export const gitColumns = "grid min-h-0 flex-1 grid-rows-[auto_minmax(12rem,1fr)] overflow-auto @4xl:grid-cols-[minmax(19rem,24rem)_minmax(0,1fr)] @4xl:grid-rows-1 @4xl:overflow-hidden";
export const gitList = "max-h-80 min-w-0 overflow-auto border-b border-border @4xl:max-h-none @4xl:border-r @4xl:border-b-0";
export const gitBody = "min-w-0 @4xl:overflow-auto";

export function GitActionDialog({ command, initial, busy, onClose, onRun }: {
  command: GitCommand;
  initial?: [string?, string?];
  busy: boolean;
  onClose: () => void;
  onRun: (value: string, extra: string) => void;
}) {
  const definition = gitCommands[command];
  const [values, setValues] = useState([initial?.[0] ?? "", initial?.[1] ?? ""]);
  const [error, setError] = useState<string>();
  const submit = (event: FormEvent) => {
    event.preventDefault();
    try {
      gitCommandArgs(command, values[0], values[1]);
      onRun(values[0], values[1]);
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };
  return <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
    <DialogContent>
      <form className="space-y-4" onSubmit={submit}>
        <DialogHeader>
          <DialogTitle>{definition.label}</DialogTitle>
          {definition.confirm && <DialogDescription>{definition.confirm}</DialogDescription>}
        </DialogHeader>
        {definition.fields?.map((field, index) => {
          const change = (value: string) => setValues((previous) => previous.map((entry, position) => position === index ? value : entry));
          return <label key={field.label} className="block space-y-1 text-sm">
            <span>{field.label}</span>
            {field.multiline
              ? <textarea className={textAreaClass} required={!field.optional} value={values[index]} onChange={(event) => change(event.target.value)} />
              : <Input required={!field.optional} value={values[index]} onChange={(event) => change(event.target.value)} />}
          </label>;
        })}
        {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
          <Button type="submit" variant={definition.confirm ? "destructive" : "default"} disabled={busy}>{definition.label}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export function useGitDetail(destination: GitDestination, detail: GitDetail, revision: number, enabled = true) {
  const query = experimental_useRpcQuery({ contract: workspaceGitContract, method: "git_detail", input: { ...destination, detail }, enabled });
  useRefreshAfterAction(revision, query.refetch, enabled);
  return query;
}

function useRefreshAfterAction(revision: number, refetch: () => Promise<void>, enabled: boolean) {
  const previous = useRef(revision);
  useEffect(() => {
    if (previous.current === revision || !enabled) return;
    previous.current = revision;
    void refetch();
  }, [revision, refetch, enabled]);
}

export function GitPatch({ destination, diff, revision = 0, busy, run }: {
  destination: GitDestination;
  diff: GitDiff;
  revision?: number;
  busy?: boolean;
  run?: RunGitAction;
}) {
  const [split, setSplit] = useState(false);
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [selectedHunk, setSelectedHunk] = useState<number | null>(null);
  const query = experimental_useRpcQuery({
    contract: workspaceGitContract, method: "git_diff", input: { ...destination, diff: { ...diff, ignoreWhitespace } },
  });
  useRefreshAfterAction(revision, query.refetch, true);
  const data = query.data;
  const hunkMode = run && diff.kind === "file" && diff.side !== "untracked" && !ignoreWhitespace && !diff.previousPath ? diff.side : null;
  const hunks = hunkMode && data ? splitGitPatch(data.patch) : null;
  const stageHunk = async (side: "working" | "staged", index: number, fingerprint: string) => {
    if (await run?.({ kind: "hunk", path: diff.path, side, index, fingerprint }, side === "working" ? "Stage hunk" : "Unstage hunk")) setSelectedHunk(null);
  };
  return <div className="min-w-0">
    <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
      <span className="mr-auto min-w-0 break-all font-mono text-xs">{diff.path}</span>
      <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={ignoreWhitespace} onChange={(event) => {
        setIgnoreWhitespace(event.target.checked);
        setSelectedHunk(null);
      }} /> Ignore whitespace</label>
      <Button size="sm" variant="ghost" aria-pressed={split} onClick={() => setSplit((value) => !value)}>Split diff</Button>
    </div>
    {query.error && <p role="alert" className="p-3 text-sm text-destructive">{errorMessage(query.error)}</p>}
    {data === undefined ? query.error ? null : <LoadingState label="Loading diff…" /> : data.truncated ? (
      <p className="p-3 text-sm text-muted-foreground">This diff exceeds the display limit. Open it in the Git terminal.</p>
    ) : !data.patch ? <p className="p-3 text-sm text-muted-foreground">No textual changes.</p> : <>
      {hunks && hunkMode && data.fingerprint && <div className="flex flex-wrap items-center gap-2 border-b border-border p-2 text-xs">
        <label className="flex items-center gap-1">
          Hunk
          <select className={controlClass} value={selectedHunk ?? ""} onChange={(event) => setSelectedHunk(event.target.value === "" ? null : Number(event.target.value))}>
            <option value="">All hunks</option>
            {hunks.hunks.map((hunk, index) => <option value={index} key={index}>{hunk.split("\n", 1)[0]}</option>)}
          </select>
        </label>
        <Button size="sm" variant="outline" disabled={busy || query.isFetching || selectedHunk === null || hunks.hunks[selectedHunk] === undefined}
          onClick={() => {
            if (selectedHunk !== null && data.fingerprint) void stageHunk(hunkMode, selectedHunk, data.fingerprint);
          }}>{hunkMode === "staged" ? "Unstage hunk" : "Stage hunk"}</Button>
      </div>}
      <GitDiffView patch={hunks && selectedHunk !== null && hunks.hunks[selectedHunk] !== undefined ? hunks.header + hunks.hunks[selectedHunk] : data.patch}
        path={diff.path} view={split ? "split" : "unified"} />
    </>}
  </div>;
}

const GitDiffView = experimental_Diff;

type FileSide = Extract<GitDiff, { kind: "file" }>["side"];
type FileSelection = { path: string; side: FileSide };
type CheckoutLocation = { hostId: string; path: string };

function hasWorkingFile(file: GitFile): boolean {
  if (file.conflict) return file.working !== "D" || file.index !== "D";
  return file.working !== "D" && file.index !== "D";
}

export function GitChanges({ destination, checkout, snapshot, busy, revision, run, choose, onOpenFile, onUpload }: {
  destination: GitDestination;
  checkout: CheckoutLocation;
  snapshot: GitSnapshot;
  busy: boolean;
  revision: number;
  run: RunGitAction;
  choose: ChooseGitCommand;
} & GitFileActions) {
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState<FileSelection>();
  const [checked, setChecked] = useState<string[]>([]);
  const [fileError, setFileError] = useState<string>();
  const [preparingUpload, setPreparingUpload] = useState(false);
  const uploadLock = useRef(false);
  const [confirm, setConfirm] = useState<{ file: GitFile; kind: "discard" | "ours" | "theirs" }>();
  const [message, setMessage] = useState("");
  const { files, fileCount } = snapshot;
  const staged = files.filter(({ index, conflict }) => index !== "." && !conflict);
  const working = files.filter(({ working, untracked, conflict }) => working !== "." && !untracked && !conflict);
  const untracked = files.filter((file) => file.untracked);
  const conflicts = files.filter((file) => file.conflict);
  const currentFiles = selection?.side === "staged" ? staged : selection?.side === "untracked" ? untracked : [...working, ...conflicts];
  const selectedFile = currentFiles.find((file) => file.path === selection?.path);
  const availablePaths = useMemo(() => new Set(files.filter(hasWorkingFile).map(({ path }) => path)), [files]);
  const selectedPaths = checked.filter((path) => availablePaths.has(path));
  useEffect(() => {
    setChecked((previous) => {
      const next = previous.filter((path) => availablePaths.has(path));
      return next.length === previous.length ? previous : next;
    });
  }, [availablePaths]);

  const location: GitFileLocation = {
    hostId: checkout.hostId, checkoutPath: checkout.path, rootPath: destination.repository ?? checkout.path,
  };
  const upload = async (paths: string[]) => {
    if (!onUpload || uploadLock.current) return;
    uploadLock.current = true;
    setPreparingUpload(true);
    setFileError(undefined);
    try {
      await onUpload(location, paths);
    } catch (cause) {
      setFileError(errorMessage(cause));
    } finally {
      uploadLock.current = false;
      setPreparingUpload(false);
    }
  };
  const fileActions = (file: GitFile, side: FileSide) => {
    const { path, previousPath, conflict } = file;
    if (conflict) return <>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ kind: "ours", file })}>Ours</Button>
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ kind: "theirs", file })}>Theirs</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => void run({ kind: "stage", path, previousPath }, "Stage resolution")}>Stage resolution</Button>
    </>;
    if (side === "staged") return <Button size="sm" variant="ghost" disabled={busy}
      onClick={() => void run({ kind: "unstage", path, previousPath }, "Unstage")}>Unstage</Button>;
    return <>
      {side === "working" && <Button size="sm" variant="ghost" disabled={busy} onClick={() => setConfirm({ kind: "discard", file })}>Discard</Button>}
      <Button size="sm" variant="ghost" disabled={busy} onClick={() => void run({ kind: "stage", path, previousPath: side === "working" && file.working === "R" ? previousPath : null }, "Stage")}>Stage</Button>
    </>;
  };
  const group = (title: string, side: FileSide, items: GitFile[]) => {
    const matches = items.filter(({ path, previousPath }) => (path + " " + (previousPath ?? "")).toLowerCase().includes(filter.toLowerCase()));
    if (matches.length === 0) return null;
    return <section aria-label={title} className="border-t border-border">
      <h3 className="bg-muted/40 px-3 py-1.5 text-xs font-medium">{title} · {matches.length}</h3>
      <ul>{matches.map((file) => {
        const available = hasWorkingFile(file);
        const checkedForUpload = available && selectedPaths.includes(file.path);
        const paths = checkedForUpload ? selectedPaths : [file.path];
        const uploadLabel = paths.length > 1 ? `Upload ${paths.length} selected files to server` : "Upload to server";
        return <ContextMenu key={file.path}>
          <ContextMenuTrigger asChild>
            <li className="flex flex-wrap items-center gap-0.5 border-t border-border/50 px-1">
              <input type="checkbox" className="mx-1" aria-label={`Select ${file.path} for upload`} checked={checkedForUpload}
                disabled={!available || preparingUpload} onChange={(event) => {
                  const selected = event.target.checked;
                  setChecked((previous) => selected ? [...previous, file.path] : previous.filter((path) => path !== file.path));
                }} />
              <Button variant="ghost" size="sm" className="min-w-0 flex-1 justify-start" title={file.path}
                aria-pressed={selection?.path === file.path && selection.side === side}
                onClick={() => setSelection({ path: file.path, side })}>
                <span className="font-mono text-muted-foreground">{file.conflict ? "!" : side === "staged" ? file.index : file.working}</span>
                <FileTypeIcon name={file.path} />
                <span className="truncate">{file.previousPath ? file.previousPath + " → " : ""}{file.path}</span>
              </Button>
              {fileActions(file, side)}
            </li>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem disabled={!available || !onOpenFile} onSelect={() => onOpenFile?.(file.path)}>Open working file</ContextMenuItem>
            <ContextMenuItem disabled={!available || !onUpload || busy || preparingUpload} onSelect={() => void upload(paths)}>
              {available && !onUpload ? uploadLabel + " (SSH disconnected)" : uploadLabel}
            </ContextMenuItem>
          </ContextMenuContent>
        </ContextMenu>;
      })}</ul>
    </section>;
  };
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (await run({ kind: "command", command: "commit", value: message }, "Commit")) setMessage("");
  };

  return <div className={gitColumns}>
    <div className={gitList}>
      <form className="space-y-2 p-3" onSubmit={(event) => void submit(event)}>
        <label className="block space-y-1 text-sm">
          <span>Commit message</span>
          <textarea className={textAreaClass} value={message} onChange={(event) => setMessage(event.target.value)} placeholder="Describe this change" />
        </label>
        <div className="flex flex-wrap gap-1">
          <Button size="sm" type="submit" disabled={busy || !message.trim() || staged.length === 0 || conflicts.length > 0}>Commit</Button>
          <Button size="sm" type="button" variant="outline" disabled={busy || !snapshot.head || conflicts.length > 0} onClick={() => choose("amend", [message])}>Amend</Button>
        </div>
      </form>
      <div className="space-y-2 border-t border-border p-3">
        <Input aria-label="Filter changed files" placeholder="Filter files" value={filter} onChange={(event) => setFilter(event.target.value)} />
        <div className="flex flex-wrap gap-1">
          <Button size="sm" variant="outline" disabled={busy || working.length + untracked.length === 0 || conflicts.length > 0} onClick={() => choose("stage-all")}>Stage all</Button>
          <Button size="sm" variant="outline" disabled={busy || staged.length === 0 || conflicts.length > 0} onClick={() => choose("unstage-all")}>Unstage all</Button>
        </div>
        {fileCount > files.length && <p className="text-xs text-muted-foreground">Showing {files.length} of {fileCount} changed files.</p>}
        {selectedPaths.length > 0 && <p className="text-xs text-muted-foreground">{selectedPaths.length} selected for upload</p>}
        {preparingUpload && <p role="status" className="text-xs text-muted-foreground">Reading files for upload…</p>}
        {fileError && <p role="alert" className="break-words text-sm text-destructive">{fileError}</p>}
        {fileCount === 0 && <p className="text-sm text-muted-foreground">Working tree is clean.</p>}
        {fileCount > 0 && filter && !files.some(({ path, previousPath }) => (path + " " + (previousPath ?? "")).toLowerCase().includes(filter.toLowerCase())) &&
          <p className="text-sm text-muted-foreground">No matching files.</p>}
      </div>
      {group("Conflicts", "working", conflicts)}
      {group("Staged", "staged", staged)}
      {group("Unstaged", "working", working)}
      {group("Untracked", "untracked", untracked)}
    </div>
    <div className={gitBody}>
      {selection && selectedFile ? <>
        {hasWorkingFile(selectedFile) && <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2 text-xs">
          {onOpenFile && <Button variant="outline" size="sm" onClick={() => onOpenFile(selection.path)}>Open working file</Button>}
          <GitFileLink target={{ kind: "host", hostId: location.hostId, path: projectFilePath(location.rootPath, selection.path) }}
            className="text-primary underline">Open working file in BB</GitFileLink>
        </div>}
        <GitPatch key={JSON.stringify(selection)} destination={destination} busy={busy} revision={revision} run={!selectedFile.conflict ? run : undefined}
          diff={{ kind: "file", path: selection.path, previousPath: selectedFile.previousPath, side: selection.side, ignoreWhitespace: false }} />
      </> : <EmptyState icon="GitBranch" title="Select a changed file" description="Review its diff before committing." />}
    </div>
    {confirm && <ConfirmDialog open title={confirm.kind === "discard" ? "Discard unstaged changes?" : "Use " + confirm.kind + " for this conflict?"}
      description={confirm.file.path} confirmLabel={confirm.kind === "discard" ? "Discard changes" : "Use " + confirm.kind}
      onClose={() => setConfirm(undefined)} onConfirm={() => void run({
        kind: confirm.kind, path: confirm.file.path, previousPath: confirm.kind === "discard" && confirm.file.working === "R" ? confirm.file.previousPath : null,
      }, confirm.kind === "discard" ? "Discard changes" : "Use " + confirm.kind)} />}
  </div>;
}

const GitFileLink = experimental_FileLink;

export function GitHistory({ destination, revision, choose, busy, hasHead }: {
  destination: GitDestination;
  revision: number;
  choose: ChooseGitCommand;
  busy: boolean;
  hasHead: boolean;
}) {
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [commit, setCommit] = useState<GitCommit>();
  const history = useGitDetail(destination, { kind: "history", page, query: search }, revision, hasHead);
  const commits = history.data?.history;
  const setSearchPage = (next: number) => { setPage(next); setCommit(undefined); };

  return <div className={gitColumns}>
    <div className={gitList}>
      <form className="flex gap-2 p-3" onSubmit={(event) => { event.preventDefault(); setSearch(query); setSearchPage(0); }}>
        <Input aria-label="Search commit messages" placeholder="Search commit messages" value={query} onChange={(event) => setQuery(event.target.value)} />
        <Button type="submit" size="sm" variant="outline">Search</Button>
      </form>
      <QueryStatus error={history.error} loading={history.isLoading} label="Loading history…" />
      {!hasHead || commits?.commits.length === 0 ? <p className="px-3 py-2 text-sm text-muted-foreground">{search ? "No matching commits." : "No commits yet."}</p> : null}
      <ul>{commits?.commits.map((entry) => <li key={entry.sha} className="border-t border-border">
        <button type="button" className={cn("block w-full px-3 py-2 text-left text-sm hover:bg-accent", commit?.sha === entry.sha && "bg-accent")}
          aria-pressed={commit?.sha === entry.sha} onClick={() => setCommit(entry)}>
          <span className="block break-words font-medium">{entry.subject || "(empty message)"}</span>
          <span className="block text-xs text-muted-foreground"><code>{entry.sha.slice(0, 8)}</code> · {entry.author} · {entry.date.slice(0, 10)}</span>
          {entry.refs && <span className="block break-all text-xs text-primary">{entry.refs}</span>}
        </button>
      </li>)}</ul>
      {page > 0 || commits?.more ? <div className="flex items-center justify-between gap-2 border-t border-border p-2">
        <Button size="sm" variant="ghost" disabled={page === 0} onClick={() => setSearchPage(page - 1)}>Previous</Button>
        <span className="text-xs text-muted-foreground">Page {page + 1}</span>
        <Button size="sm" variant="ghost" disabled={!commits?.more || page >= 10000} onClick={() => setSearchPage(page + 1)}>Next</Button>
      </div> : null}
    </div>
    <div className={gitBody}>{commit ? <CommitDetails key={commit.sha} destination={destination} commit={commit} choose={choose} busy={busy} /> :
      <EmptyState icon="GitBranch" title="Select a commit" description="Open its metadata and changed files." />}</div>
  </div>;
}

function CommitDetails({ destination, commit, choose, busy }: {
  destination: GitDestination; commit: GitCommit; choose: ChooseGitCommand; busy: boolean;
}) {
  const [selected, setSelected] = useState<{ path: string; previousPath: string | null }>();
  const query = useGitDetail(destination, { kind: "commit", sha: commit.sha }, 0);
  return <>
    <div className="flex flex-wrap gap-1 border-b border-border p-2">
      <Button size="sm" variant="outline" disabled={busy} onClick={() => choose("branch", ["", commit.sha])}>Branch here</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => choose("tag", ["", commit.sha])}>Tag</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => choose("cherry-pick", [commit.sha])}>Cherry-pick</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => choose("revert", [commit.sha])}>Revert</Button>
      <Button size="sm" variant="outline" disabled={busy} onClick={() => choose("detach", [commit.sha])}>Checkout detached</Button>
    </div>
    <QueryStatus error={query.error} loading={query.isLoading} label="Loading commit…" />
    {query.data?.text && <pre className="overflow-auto whitespace-pre-wrap break-all p-3 text-xs">{query.data.text}</pre>}
    <ul className="border-y border-border">{query.data?.files?.map((file) => <li key={file.path}>
      <Button size="sm" variant="ghost" className="w-full justify-start" aria-pressed={selected?.path === file.path} onClick={() => setSelected(file)}>
        <code>{file.status}</code>
        <FileTypeIcon name={file.path} />
        <span className="truncate">{file.path}</span>
      </Button>
    </li>)}</ul>
    {selected && <GitPatch key={selected.path} destination={destination}
      diff={{ kind: "commit", sha: commit.sha, path: selected.path, previousPath: selected.previousPath, ignoreWhitespace: false }} />}
  </>;
}

const resources = { remotes: "Remotes", stashes: "Stashes", worktrees: "Worktrees", graph: "Commit graph", reflog: "Reflog", submodules: "Submodules" } as const;

export function GitResources({ destination, section, revision, choose, busy }: {
  destination: GitDestination; section: "refs" | "repository"; revision: number; choose: ChooseGitCommand; busy: boolean;
}) {
  const [tab, setTab] = useState<keyof typeof resources>("remotes");
  const [filter, setFilter] = useState("");
  const detail = useGitDetail(destination, { kind: section === "refs" ? "refs" : tab }, revision);
  const commandButton = (command: GitCommand, label = gitCommands[command].label, values?: [string?, string?]) =>
    <Button key={command} size="sm" variant="outline" disabled={busy} onClick={() => choose(command, values)}>{label}</Button>;
  const refs = detail.data?.refs?.filter((entry) => entry.fullName.toLowerCase().includes(filter.toLowerCase())) ?? [];
  const text = detail.data?.text;

  return <div className="min-h-0 flex-1 overflow-auto">
    {section === "refs" ? <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
      <Input className="max-w-64" aria-label="Filter refs" placeholder="Filter branches and tags" value={filter} onChange={(event) => setFilter(event.target.value)} />
      {commandButton("branch")}{commandButton("tag")}{commandButton("tag-annotated")}
    </div> : <nav aria-label="Repository sections" className="flex flex-wrap gap-1 border-b border-border p-2">
      {Object.entries(resources).map(([id, label]) => <Button key={id} size="sm" variant={tab === id ? "secondary" : "ghost"}
        aria-pressed={tab === id} onClick={() => setTab(id as keyof typeof resources)}>{label}</Button>)}
    </nav>}
    <QueryStatus error={detail.error} loading={detail.isLoading} label="Loading repository data…" />
    {section === "refs" ? <>
      {(["refs/heads/", "refs/remotes/", "refs/tags/"] as const).map((prefix, index) => {
        const entries = refs.filter((entry) => entry.fullName.startsWith(prefix));
        if (entries.length === 0) return null;
        return <section key={prefix}>
          <h3 className="border-b border-border bg-muted/40 px-3 py-2 text-sm font-medium">{["Local branches", "Remote branches", "Tags"][index]}</h3>
          <ul>{entries.map(({ fullName, sha, subject }) => {
            const name = fullName.slice(prefix.length);
            return <li key={fullName} className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
              <div className="min-w-0 flex-1">
                <p className="break-all text-sm font-medium">{name}</p>
                <p className="truncate text-xs text-muted-foreground">{sha.slice(0, 8)} · {subject}</p>
              </div>
              {index === 0 ? <>{commandButton("switch", "Switch", [name])}{commandButton("merge", "Merge", [fullName])}{commandButton("rebase", "Rebase", [fullName])}
                {commandButton("rename-branch", "Rename", [name])}{commandButton("delete-branch", "Delete", [name])}</> : index === 1 ?
                <>{commandButton("track", "Track", [name])}{commandButton("merge", "Merge", [fullName])}{commandButton("rebase", "Rebase", [fullName])}</> :
                <>{commandButton("detach", "Checkout", [fullName])}{commandButton("delete-tag", "Delete", [name])}</>}
            </li>;
          })}</ul>
        </section>;
      })}
      {detail.data && refs.length === 0 && <p className="p-3 text-sm text-muted-foreground">No matching branches or tags.</p>}
    </> : <>
      <div className="flex flex-wrap gap-1 px-3 py-2">
        {tab === "remotes" && <>{commandButton("add-remote")}{commandButton("set-remote")}{commandButton("remove-remote")}{commandButton("prune-remote")}</>}
        {tab === "stashes" && commandButton("stash")}
        {tab === "worktrees" && <>{commandButton("worktree-add")}{commandButton("worktree-prune")}</>}
        {tab === "submodules" && commandButton("submodule-update")}
      </div>
      {text ? tab === "stashes" ? <ul>{text.trimEnd().split("\n").map((line) => {
        const [ref, age, ...message] = line.split("\t");
        return <li key={ref} className="flex flex-wrap items-center gap-2 border-t border-border px-3 py-2">
          <div className="min-w-0 flex-1 text-sm"><code>{ref}</code> · {message.join("\t")} <small className="text-muted-foreground">{age}</small></div>
          {commandButton("stash-apply", "Apply", [ref])}{commandButton("stash-pop", "Pop", [ref])}{commandButton("stash-drop", "Drop", [ref])}
        </li>;
      })}</ul> : <pre className="overflow-auto whitespace-pre-wrap break-all border-t border-border p-3 text-xs">{text}</pre> :
        detail.data ? <p className="p-3 text-sm text-muted-foreground">No entries.</p> : null}
    </>}
  </div>;
}

export function QueryStatus({ error, loading, label }: { error: unknown; loading: boolean; label: ReactNode }) {
  if (error) return <p role="alert" className="px-3 py-2 text-sm text-destructive">{errorMessage(error)}</p>;
  return loading ? <LoadingState label={label} /> : null;
}
