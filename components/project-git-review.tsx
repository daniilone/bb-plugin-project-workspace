import { useState, type FormEvent } from "react";
import { experimental_useRpcMutation, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
import { Input } from "@/components/ui/input";
import { bbGitPlugin, bbGitReviewContract, objectId, type BbGitTarget, type GitDestination, type GitDiff, type GitSnapshot } from "@/lib/git-contract";
import { EmptyState } from "./empty-state";
import { FileTypeIcon } from "./file-type-icon";
import { GitPatch, QueryStatus, gitBody, gitColumns, gitList } from "./project-git-views";
import { errorMessage } from "./utils";

export function GitReview({ destination, environmentId, snapshot, defaultBase }: {
  destination: GitDestination; environmentId: string; snapshot: GitSnapshot; defaultBase?: string;
}) {
  const [mode, setMode] = useState<"uncommitted" | "branch_committed" | "all">("uncommitted");
  const [base, setBase] = useState(defaultBase ?? snapshot.upstream ?? "");
  const [input, setInput] = useState(base);
  const target: BbGitTarget = mode === "uncommitted" ? { type: mode } : { type: mode, mergeBaseBranch: base };
  const submit = (event: FormEvent) => { event.preventDefault(); setBase(input.trim()); };

  return <div className="flex min-h-0 flex-1 flex-col">
    <form className="flex flex-wrap items-center gap-2 border-b border-border p-3" onSubmit={submit}>
      <label className="flex items-center gap-2 text-sm">
        Compare
        <select className="rounded-md border border-input bg-background px-2 py-1 text-sm" value={mode}
          onChange={(event) => setMode(event.target.value as typeof mode)}>
          <option value="uncommitted">Uncommitted changes</option>
          <option value="branch_committed">Branch commits</option>
          <option value="all">Branch and working tree</option>
        </select>
      </label>
      {mode !== "uncommitted" && <>
        <Input aria-label="Base branch" className="max-w-64" placeholder="Base branch, e.g. origin/main" value={input} onChange={(event) => setInput(event.target.value)} />
        <Button type="submit" variant="outline" size="sm" disabled={!input.trim()}>Compare</Button>
      </>}
    </form>
    {mode !== "uncommitted" && !base
      ? <EmptyState icon="GitBranch" title="Enter a base branch" />
      : <ReviewFiles key={JSON.stringify(target)} destination={destination} environmentId={environmentId} snapshot={snapshot} target={target} />}
  </div>;
}

function ReviewFiles({ destination, environmentId, snapshot, target }: {
  destination: GitDestination; environmentId: string; snapshot: GitSnapshot; target: BbGitTarget;
}) {
  const compact = useIsCompactViewport();
  const [active, setActive] = useState("");
  const [hideViewed, setHideViewed] = useState(false);
  const [error, setError] = useState<string>();
  const input = { environmentId, target };
  const files = experimental_useRpcQuery({
    contract: bbGitReviewContract, pluginId: bbGitPlugin, method: "files", input: { ...input, ignoreWhitespace: false },
  });
  const marks = experimental_useRpcQuery({ contract: bbGitReviewContract, pluginId: bbGitPlugin, method: "viewed", input });
  const mark = experimental_useRpcMutation({ contract: bbGitReviewContract, pluginId: bbGitPlugin, method: "markViewed" });
  const clear = experimental_useRpcMutation({ contract: bbGitReviewContract, pluginId: bbGitPlugin, method: "clearViewed" });
  const data = files.data;
  const available = data && "files" in data ? data : undefined;
  const entries = available?.files ?? [];
  const marked = new Map(marks.data?.files.map(({ path, revision }) => [path, revision]));
  const file = entries.find(({ path }) => path === active);
  const viewed = file !== undefined && marked.get(file.path) === file.revision;
  const busy = mark.isPending || clear.isPending || marks.isFetching;
  const toggle = async (path: string, revision: string, wasViewed: boolean) => {
    setError(undefined);
    try {
      if (wasViewed) await clear.mutate({ ...input, path });
      else await mark.mutate({ ...input, path, revision });
      await marks.refetch();
    } catch (cause) {
      setError(errorMessage(cause));
    }
  };

  let diff: GitDiff | null = null;
  if (file) {
    const base = target.type === "uncommitted" ? snapshot.head : available?.mergeBaseRef;
    const common = { path: file.path, previousPath: file.previousPath, ignoreWhitespace: false };
    if (file.origin === "untracked") diff = { ...common, kind: "file", side: "untracked" };
    else if (objectId.safeParse(base).success && base) {
      diff = { ...common, kind: "compare", base, committedOnly: target.type === "branch_committed" };
    } else if (target.type === "uncommitted") {
      const current = snapshot.files.find(({ path }) => path === file.path);
      diff = { ...common, kind: "file", side: current?.index && current.index !== "." ? "staged" : "working" };
    }
  }

  const showingFile = compact && file !== undefined;

  return <div className={compact ? "flex min-w-0 flex-1 flex-col" : gitColumns}>
    <div className={compact ? (showingFile ? "hidden" : "min-w-0") : gitList}>
      <div className="flex flex-wrap items-center justify-between gap-1 border-b border-border p-2 text-sm">
        <label className="flex items-center gap-1"><input type="checkbox" checked={hideViewed} onChange={(event) => setHideViewed(event.target.checked)} /> Hide viewed files</label>
        <Button size="sm" variant="ghost" onClick={() => void Promise.all([files.refetch(), marks.refetch()])}>Refresh review</Button>
      </div>
      <QueryStatus error={files.error ?? marks.error} loading={files.isLoading} label="Loading BB review…" />
      {error && <p role="alert" className="p-3 text-sm text-destructive">{error}</p>}
      {data && "failure" in data && <p role="alert" className="p-3 text-sm text-destructive">{data.failure.message}</p>}
      {available?.truncated && <p className="px-3 py-2 text-xs text-muted-foreground">BB reached the changed-file limit for this comparison.</p>}
      {available?.files.length === 0 && <p className="p-3 text-sm text-muted-foreground">No changed files in this comparison.</p>}
      <ul>{entries.filter((entry) => !hideViewed || marked.get(entry.path) !== entry.revision).map((entry) => (
        <li key={entry.path} className="flex items-center gap-1 border-t border-border px-1">
          <Button size="sm" variant="ghost" className="min-w-0 flex-1 justify-start" aria-pressed={active === entry.path} onClick={() => setActive(entry.path)}>
            <FileTypeIcon name={entry.path} />
            <span className="truncate">{entry.path}</span>
            <span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">{entry.binary ? "binary" : "+" + entry.additions + " −" + entry.deletions}</span>
          </Button>
        </li>
      ))}</ul>
    </div>
    {(!compact || showingFile) && (
      <div className={compact ? "min-w-0 flex-1" : gitBody}>
        {file ? <>
          <div className="flex items-center justify-between gap-2 border-b border-border p-2">
            {compact ? (
              <Button type="button" size="sm" variant="ghost" className="gap-1 px-2" onClick={() => setActive("")}>
                <Icon name="ChevronLeft" className="size-4" aria-hidden="true" />
                Files
              </Button>
            ) : <span />}
            <Button size="sm" variant="outline" aria-pressed={viewed} disabled={busy || marks.data === undefined}
              onClick={() => void toggle(file.path, file.revision, viewed)}>{viewed ? "Unmark viewed" : "Mark viewed"}</Button>
          </div>
          {diff ? <GitPatch key={JSON.stringify([file.path, file.revision, target])} destination={destination} diff={diff} /> :
            <p className="p-3 text-sm text-muted-foreground">No diff is available for this comparison.</p>}
        </> : <EmptyState icon="GitBranch" title="Select a file to review" />}
      </div>
    )}
  </div>;
}
