import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { experimental_Diff, experimental_FileLink, experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { ContextMenu, ContextMenuContent, ContextMenuItem, ContextMenuSeparator, ContextMenuTrigger } from "@/components/ui/context-menu";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useIsCompactViewport } from "@/components/ui/hooks/use-compact-viewport";
import { Icon } from "@/components/ui/icon";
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
import { baseName, errorMessage, parentRel } from "./utils";

const textAreaClass = "min-h-14 w-full resize-y rounded-md border border-input bg-background px-2 py-1.5 text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring";
const controlClass = "h-6 rounded-md border border-input bg-background px-1.5 text-xs";
export const gitColumns = "grid min-h-0 flex-1 grid-rows-[auto_minmax(12rem,1fr)] overflow-auto @4xl:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)] @4xl:grid-rows-1 @4xl:overflow-hidden";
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

export function GitPatch({ destination, diff, revision = 0, busy, run, headerActions }: {
  destination: GitDestination;
  diff: GitDiff;
  revision?: number;
  busy?: boolean;
  run?: RunGitAction;
  headerActions?: ReactNode;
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
    <div className="flex flex-wrap items-center gap-1.5 border-b border-border bg-muted/20 px-2.5 py-1.5">
      <FileTypeIcon name={diff.path} />
      <span className="mr-auto min-w-0 truncate font-mono text-xs" title={diff.path}>{diff.path}</span>
      {headerActions}
      <label className="flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><input type="checkbox" checked={ignoreWhitespace} onChange={(event) => {
        setIgnoreWhitespace(event.target.checked);
        setSelectedHunk(null);
      }} /> Ignore whitespace</label>
      <Button size="sm" variant={split ? "secondary" : "ghost"} className="h-6 px-2 text-xs" aria-pressed={split} onClick={() => setSplit((value) => !value)}>Split diff</Button>
    </div>
    {query.error && <p role="alert" className="p-3 text-sm text-destructive">{errorMessage(query.error)}</p>}
    {data === undefined ? query.error ? null : <LoadingState label="Loading diff…" /> : data.truncated ? (
      <p className="p-3 text-sm text-muted-foreground">This diff exceeds the display limit. Open it in the Git terminal.</p>
    ) : !data.patch ? <p className="p-3 text-sm text-muted-foreground">No textual changes.</p> : <>
      {hunks && hunkMode && data.fingerprint && <div className="flex flex-wrap items-center gap-2 border-b border-border px-2.5 py-1 text-xs">
        <label className="flex items-center gap-1">
          Hunk
          <select className={controlClass} value={selectedHunk ?? ""} onChange={(event) => setSelectedHunk(event.target.value === "" ? null : Number(event.target.value))}>
            <option value="">All hunks</option>
            {hunks.hunks.map((hunk, index) => <option value={index} key={index}>{hunk.split("\n", 1)[0]}</option>)}
          </select>
        </label>
        <Button size="sm" variant="outline" className="h-6 px-2 text-xs" disabled={busy || query.isFetching || selectedHunk === null || hunks.hunks[selectedHunk] === undefined}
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

function statusBadgeColor(code: string, conflict: boolean): string {
  if (conflict) return "text-destructive";
  switch (code) {
    case "A":
    case "?": return "text-emerald-600 dark:text-emerald-400";
    case "D": return "text-red-600 dark:text-red-400";
    case "R":
    case "C": return "text-sky-600 dark:text-sky-400";
    default: return "text-amber-600 dark:text-amber-400";
  }
}

function GroupCheckbox({ checked, indeterminate, disabled, label, onChange }: {
  checked: boolean;
  indeterminate: boolean;
  disabled: boolean;
  label: string;
  onChange: (checked: boolean) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (ref.current) ref.current.indeterminate = indeterminate;
  }, [indeterminate]);
  return <input
    ref={ref}
    type="checkbox"
    className="size-3.5 shrink-0 cursor-pointer"
    aria-label={label}
    checked={checked}
    disabled={disabled}
    onClick={(event) => event.stopPropagation()}
    onChange={(event) => onChange(event.target.checked)}
  />;
}

export interface GitChangesProps extends GitFileActions {
  destination: GitDestination;
  checkout: CheckoutLocation;
  snapshot: GitSnapshot;
  busy: boolean;
  revision: number;
  run: RunGitAction;
  choose: ChooseGitCommand;
  onSelectFile?: () => void;
}

export function useGitChanges({
  destination, checkout, snapshot, busy, revision, run, choose, onOpenFile, onUpload, onSelectFile,
}: GitChangesProps) {
  const compact = useIsCompactViewport();
  const [filter, setFilter] = useState("");
  const [selection, setSelection] = useState<FileSelection>();
  const [checked, setChecked] = useState<string[]>([]);
  const [fileError, setFileError] = useState<string>();
  const [preparingUpload, setPreparingUpload] = useState(false);
  const uploadLock = useRef(false);
  const [confirm, setConfirm] = useState<{ file: GitFile; kind: "discard" | "ours" | "theirs" }>();
  const [message, setMessage] = useState("");
  const { files, fileCount } = snapshot;
  const staged = useMemo(() => files.filter(({ index, conflict }) => index !== "." && !conflict), [files]);
  const working = useMemo(() => files.filter(({ working, untracked, conflict }) => working !== "." && !untracked && !conflict), [files]);
  const untracked = useMemo(() => files.filter((file) => file.untracked), [files]);
  const conflicts = useMemo(() => files.filter((file) => file.conflict), [files]);
  const currentFiles = selection?.side === "staged" ? staged : selection?.side === "untracked" ? untracked : [...working, ...conflicts];
  const selectedFile = currentFiles.find((file) => file.path === selection?.path);
  const allPaths = useMemo(() => new Set(files.map(({ path }) => path)), [files]);
  const availablePaths = useMemo(() => new Set(files.filter(hasWorkingFile).map(({ path }) => path)), [files]);
  const selectedPaths = useMemo(() => checked.filter((path) => allPaths.has(path)), [checked, allPaths]);
  const selectedSet = useMemo(() => new Set(selectedPaths), [selectedPaths]);
  const selectedUploadPaths = useMemo(() => selectedPaths.filter((path) => availablePaths.has(path)), [selectedPaths, availablePaths]);
  const selectedFiles = useMemo(() => files.filter((file) => selectedSet.has(file.path)), [files, selectedSet]);
  const selectedStageable = useMemo(
    () => selectedFiles.filter((file) => !file.conflict && (file.working !== "." || file.untracked)),
    [selectedFiles],
  );
  const selectedUnstageable = useMemo(
    () => selectedFiles.filter((file) => !file.conflict && file.index !== "."),
    [selectedFiles],
  );

  useEffect(() => {
    setChecked((previous) => {
      const next = previous.filter((path) => allPaths.has(path));
      return next.length === previous.length ? previous : next;
    });
  }, [allPaths]);

  const location: GitFileLocation = {
    hostId: checkout.hostId, checkoutPath: checkout.path, rootPath: destination.repository ?? checkout.path,
  };
  const upload = async (paths: string[]) => {
    if (!onUpload || uploadLock.current || paths.length === 0) return;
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
  const stageFiles = (items: GitFile[], label: string) => {
    if (items.length === 0) return;
    void run({
      kind: "stage-files",
      files: items.map((file) => ({ path: file.path, previousPath: file.working === "R" ? file.previousPath : null })),
    }, label);
  };
  const unstageFiles = (items: GitFile[], label: string) => {
    if (items.length === 0) return;
    void run({
      kind: "unstage-files",
      files: items.map((file) => ({ path: file.path, previousPath: file.previousPath })),
    }, label);
  };

  const toggleGroupSelection = (items: GitFile[], selectAll: boolean) => {
    const groupPaths = items.map(({ path }) => path);
    const groupSet = new Set(groupPaths);
    setChecked((previous) => selectAll
      ? [...previous, ...groupPaths.filter((path) => !previous.includes(path))]
      : previous.filter((path) => !groupSet.has(path)));
  };

  const fileActions = (file: GitFile, side: FileSide, alwaysVisible = false) => {
    const { path, previousPath, conflict } = file;
    const visibility = alwaysVisible
      ? "flex shrink-0 items-center gap-0.5"
      : "flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 pointer-coarse:opacity-100";
    if (conflict) return <div className="flex shrink-0 items-center gap-0.5">
      <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[11px]" disabled={busy} onClick={() => setConfirm({ kind: "ours", file })}>Ours</Button>
      <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[11px]" disabled={busy} onClick={() => setConfirm({ kind: "theirs", file })}>Theirs</Button>
      <Button size="sm" variant="outline" className="h-5 px-1.5 text-[11px]" disabled={busy} onClick={() => void run({ kind: "stage", path, previousPath }, "Stage resolution")}>Stage resolution</Button>
    </div>;
    if (side === "staged") return <div className={visibility}>
      <Button size="icon" variant="ghost" className="size-5" aria-label="Unstage" title="Unstage" disabled={busy}
        onClick={() => void run({ kind: "unstage", path, previousPath }, "Unstage")}>
        <Icon name="Minus" className="size-3" aria-hidden="true" />
      </Button>
    </div>;
    return <div className={visibility}>
      {side === "working" && (
        <Button size="icon" variant="ghost" className="size-5" aria-label="Discard" title="Discard changes" disabled={busy}
          onClick={() => setConfirm({ kind: "discard", file })}>
          <Icon name="RotateCcw" className="size-3" aria-hidden="true" />
        </Button>
      )}
      <Button size="icon" variant="ghost" className="size-5" aria-label="Stage" title="Stage" disabled={busy}
        onClick={() => void run({ kind: "stage", path, previousPath: side === "working" && file.working === "R" ? previousPath : null }, "Stage")}>
        <Icon name="Plus" className="size-3" aria-hidden="true" />
      </Button>
    </div>;
  };

  const group = (title: string, side: FileSide, items: GitFile[]) => {
    const matches = items.filter(({ path, previousPath }) => (path + " " + (previousPath ?? "")).toLowerCase().includes(filter.toLowerCase()));
    if (matches.length === 0) return null;
    const matchedSelectedCount = matches.filter(({ path }) => selectedSet.has(path)).length;
    const allSelected = matchedSelectedCount === matches.length;
    const someSelected = matchedSelectedCount > 0;
    const groupUploadable = matches.filter(hasWorkingFile).map(({ path }) => path);
    const groupUploadTargets = someSelected ? selectedUploadPaths : groupUploadable;
    const groupUploadLabel = groupUploadTargets.length > 1
      ? `Upload ${groupUploadTargets.length} ${someSelected ? "selected " : ""}files to server`
      : "Upload to server";

    return <section key={title} aria-label={title} className="border-b border-border/60 last:border-b-0">
      <ContextMenu>
        <ContextMenuTrigger asChild>
          <div className="flex items-center gap-1.5 bg-muted/40 px-2 py-1 text-xs font-medium select-none">
            <GroupCheckbox
              label={`Select all in ${title}`}
              checked={allSelected}
              indeterminate={someSelected && !allSelected}
              disabled={preparingUpload}
              onChange={(selectAll) => toggleGroupSelection(matches, selectAll)}
            />
            <h3 className="min-w-0 flex-1 truncate text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">{title}</h3>
            <span className="rounded bg-muted px-1.5 py-0.2 text-[10px] tabular-nums text-muted-foreground">{matches.length}</span>
            {side === "staged" && (
              <Button size="icon" variant="ghost" className="size-5 shrink-0" aria-label={`Unstage all in ${title}`} title={`Unstage all in ${title}`}
                disabled={busy || conflicts.length > 0} onClick={() => unstageFiles(matches, `Unstage ${title.toLowerCase()}`)}>
                <Icon name="Minus" className="size-3" aria-hidden="true" />
              </Button>
            )}
            {(side === "working" || side === "untracked") && title !== "Conflicts" && (
              <Button size="icon" variant="ghost" className="size-5 shrink-0" aria-label={`Stage all in ${title}`} title={`Stage all in ${title}`}
                disabled={busy || conflicts.length > 0} onClick={() => stageFiles(matches, `Stage ${title.toLowerCase()}`)}>
                <Icon name="Plus" className="size-3" aria-hidden="true" />
              </Button>
            )}
          </div>
        </ContextMenuTrigger>
        <ContextMenuContent>
          <ContextMenuItem
            disabled={groupUploadTargets.length === 0 || !onUpload || busy || preparingUpload}
            onSelect={() => void upload(groupUploadTargets)}
          >
            {groupUploadTargets.length > 0 && !onUpload ? groupUploadLabel + " (SSH disconnected)" : groupUploadLabel}
          </ContextMenuItem>
          <ContextMenuSeparator />
          <ContextMenuItem onSelect={() => toggleGroupSelection(matches, !allSelected)}>
            {allSelected ? `Deselect all in ${title}` : `Select all in ${title}`}
          </ContextMenuItem>
          {side === "staged" && (
            <ContextMenuItem disabled={busy || conflicts.length > 0} onSelect={() => unstageFiles(matches, `Unstage ${title.toLowerCase()}`)}>
              Unstage all in {title}
            </ContextMenuItem>
          )}
          {(side === "working" || side === "untracked") && title !== "Conflicts" && (
            <ContextMenuItem disabled={busy || conflicts.length > 0} onSelect={() => stageFiles(matches, `Stage ${title.toLowerCase()}`)}>
              Stage all in {title}
            </ContextMenuItem>
          )}
        </ContextMenuContent>
      </ContextMenu>
      <ul>{matches.map((file) => {
        const available = hasWorkingFile(file);
        const isChecked = selectedSet.has(file.path);
        const uploadTargets = isChecked ? selectedUploadPaths : (available ? [file.path] : []);
        const uploadLabel = uploadTargets.length > 1
          ? `Upload ${uploadTargets.length} selected files to server`
          : "Upload to server";
        const isActiveRow = selection?.path === file.path && selection.side === side;
        const statusCode = file.conflict ? "!" : side === "staged" ? file.index : file.working;
        const dir = parentRel(file.path);
        const name = baseName(file.path);
        return <ContextMenu key={file.path}>
          <ContextMenuTrigger asChild>
            <li className={cn(
              "group flex items-center gap-1 border-t border-border/30 px-2 py-0.5 hover:bg-accent/50",
              isActiveRow && "bg-accent",
            )}>
              <input
                type="checkbox"
                className="size-3.5 shrink-0 cursor-pointer"
                aria-label={`Select ${file.path}`}
                checked={isChecked}
                disabled={preparingUpload}
                onChange={(event) => {
                  const selected = event.target.checked;
                  setChecked((previous) => selected
                    ? (previous.includes(file.path) ? previous : [...previous, file.path])
                    : previous.filter((path) => path !== file.path));
                }}
              />
              <button
                type="button"
                className="flex min-w-0 flex-1 items-center gap-1.5 rounded px-1 py-0.5 text-left text-xs focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
                title={file.path}
                aria-pressed={isActiveRow}
                onClick={() => {
                  setSelection({ path: file.path, side });
                  onSelectFile?.();
                }}
              >
                <FileTypeIcon name={file.path} />
                <span className="truncate font-medium text-foreground">{name}</span>
                {dir && <span className="min-w-0 truncate text-[11px] text-muted-foreground">{dir}</span>}
                {file.previousPath && (
                  <span className="shrink-0 truncate text-[11px] text-muted-foreground">← {baseName(file.previousPath)}</span>
                )}
              </button>
              <span className={cn("shrink-0 font-mono text-[11px] font-semibold", statusBadgeColor(statusCode, file.conflict))}>
                {statusCode}
              </span>
              {fileActions(file, side, isActiveRow)}
            </li>
          </ContextMenuTrigger>
          <ContextMenuContent>
            <ContextMenuItem disabled={!available || !onOpenFile} onSelect={() => onOpenFile?.(file.path)}>Open working file</ContextMenuItem>
            <ContextMenuItem disabled={uploadTargets.length === 0 || !onUpload || busy || preparingUpload} onSelect={() => void upload(uploadTargets)}>
              {uploadTargets.length > 0 && !onUpload ? uploadLabel + " (SSH disconnected)" : uploadLabel}
            </ContextMenuItem>
            {!file.conflict && <>
              <ContextMenuSeparator />
              {side === "staged" ? (
                <ContextMenuItem disabled={busy} onSelect={() => {
                  if (isChecked && selectedUnstageable.length > 1) unstageFiles(selectedUnstageable, `Unstage ${selectedUnstageable.length} files`);
                  else void run({ kind: "unstage", path: file.path, previousPath: file.previousPath }, "Unstage");
                }}>
                  {isChecked && selectedUnstageable.length > 1 ? `Unstage ${selectedUnstageable.length} selected` : "Unstage"}
                </ContextMenuItem>
              ) : (
                <ContextMenuItem disabled={busy} onSelect={() => {
                  if (isChecked && selectedStageable.length > 1) stageFiles(selectedStageable, `Stage ${selectedStageable.length} files`);
                  else void run({ kind: "stage", path: file.path, previousPath: side === "working" && file.working === "R" ? file.previousPath : null }, "Stage");
                }}>
                  {isChecked && selectedStageable.length > 1 ? `Stage ${selectedStageable.length} selected` : "Stage"}
                </ContextMenuItem>
              )}
              {side === "working" && (
                <ContextMenuItem disabled={busy} onSelect={() => setConfirm({ kind: "discard", file })}>Discard changes</ContextMenuItem>
              )}
            </>}
          </ContextMenuContent>
        </ContextMenu>;
      })}</ul>
    </section>;
  };

  const canCommitSelected = selectedFiles.length > 0 && !busy && message.trim().length > 0 && conflicts.length === 0;
  const canCommitStaged = selectedFiles.length === 0 && staged.length > 0 && !busy && message.trim().length > 0 && conflicts.length === 0;
  const canCommit = canCommitSelected || canCommitStaged;

  const submitCommit = async () => {
    if (!canCommit) return;
    if (selectedFiles.length > 0) {
      const ok = await run({
        kind: "commit-files",
        message,
        files: selectedFiles.map(({ path, previousPath, untracked }) => ({ path, previousPath, untracked })),
      }, `Commit ${selectedFiles.length} selected`);
      if (ok) {
        setMessage("");
        setChecked([]);
      }
      return;
    }
    if (await run({ kind: "command", command: "commit", value: message }, "Commit")) setMessage("");
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    void submitCommit();
  };

  const showingDiff = compact && selection !== undefined && selectedFile !== undefined;

  const left = (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      <form className="shrink-0 space-y-1.5 border-b border-border p-2" onSubmit={submit}>
        <textarea
          aria-label="Commit message"
          className={textAreaClass}
          value={message}
          onChange={(event) => setMessage(event.target.value)}
          onKeyDown={(event) => {
            if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
              event.preventDefault();
              void submitCommit();
            }
          }}
          placeholder="Commit message (Ctrl+Enter)"
        />
        <div className="flex flex-wrap items-center gap-1">
          <Button size="sm" type="submit" className="h-7 px-2.5 text-xs" disabled={!canCommit}>
            {selectedFiles.length > 0 ? `Commit selected (${selectedFiles.length})` : "Commit"}
          </Button>
          <Button size="sm" type="button" variant="outline" className="h-7 px-2 text-xs" disabled={busy || !snapshot.head || conflicts.length > 0} onClick={() => choose("amend", [message])}>
            Amend
          </Button>
          {selectedFiles.length === 0 && staged.length === 0 && working.length + untracked.length > 0 && conflicts.length === 0 && (
            <span className="truncate text-[11px] text-muted-foreground">Select or stage files</span>
          )}
        </div>
      </form>
      <div className="shrink-0 space-y-1.5 border-b border-border px-2 py-1.5">
        <div className="flex items-center gap-1">
          <Input className="h-7 min-w-0 flex-1 text-xs" aria-label="Filter changed files" placeholder="Filter files…" value={filter} onChange={(event) => setFilter(event.target.value)} />
          <Button size="sm" variant="outline" className="h-7 shrink-0 px-2 text-xs" disabled={busy || working.length + untracked.length === 0 || conflicts.length > 0} onClick={() => choose("stage-all")}>Stage all</Button>
          <Button size="sm" variant="outline" className="h-7 shrink-0 px-2 text-xs" disabled={busy || staged.length === 0 || conflicts.length > 0} onClick={() => choose("unstage-all")}>Unstage all</Button>
        </div>
        {selectedPaths.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 rounded-md bg-muted/60 px-2 py-1 text-[11px]">
            <span className="font-medium text-foreground">{selectedPaths.length} selected</span>
            {selectedStageable.length > 0 && conflicts.length === 0 && (
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[11px]" disabled={busy}
                onClick={() => stageFiles(selectedStageable, `Stage ${selectedStageable.length} files`)}>
                Stage
              </Button>
            )}
            {selectedUnstageable.length > 0 && conflicts.length === 0 && (
              <Button size="sm" variant="ghost" className="h-5 px-1.5 text-[11px]" disabled={busy}
                onClick={() => unstageFiles(selectedUnstageable, `Unstage ${selectedUnstageable.length} files`)}>
                Unstage
              </Button>
            )}
            {onUpload && selectedUploadPaths.length > 0 && (
              <Button size="sm" variant="ghost" className="h-5 gap-1 px-1.5 text-[11px]" disabled={busy || preparingUpload}
                onClick={() => void upload(selectedUploadPaths)}>
                <Icon name="Upload" className="size-3" aria-hidden="true" />
                Upload
              </Button>
            )}
            <Button size="icon" variant="ghost" className="ml-auto size-5" aria-label="Clear selection" title="Clear selection"
              onClick={() => setChecked([])}>
              <Icon name="X" className="size-3" aria-hidden="true" />
            </Button>
          </div>
        )}
        {fileCount > files.length && <p className="text-[11px] text-muted-foreground">Showing {files.length} of {fileCount} changed files.</p>}
        {preparingUpload && <p role="status" className="text-[11px] text-muted-foreground">Reading files for upload…</p>}
        {fileError && <p role="alert" className="break-words text-xs text-destructive">{fileError}</p>}
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        {fileCount === 0 && <p className="p-3 text-xs text-muted-foreground">Working tree is clean.</p>}
        {fileCount > 0 && filter && !files.some(({ path, previousPath }) => (path + " " + (previousPath ?? "")).toLowerCase().includes(filter.toLowerCase())) && (
          <p className="p-3 text-xs text-muted-foreground">No matching files.</p>
        )}
        {group("Conflicts", "working", conflicts)}
        {group("Staged", "staged", staged)}
        {group("Unstaged", "working", working)}
        {group("Untracked", "untracked", untracked)}
      </div>
    </div>
  );

  const right = selection && selectedFile ? (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto">
      {compact && (
        <div className="flex flex-wrap items-center gap-1 border-b border-border bg-muted/30 px-2 py-1">
          <Button type="button" size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={() => setSelection(undefined)}>
            <Icon name="ChevronLeft" className="size-4" aria-hidden="true" />
            Changes
          </Button>
          <div className="ml-auto flex flex-wrap items-center gap-1">
            {fileActions(selectedFile, selection.side, true)}
          </div>
        </div>
      )}
      <GitPatch
        key={JSON.stringify(selection)}
        destination={destination}
        busy={busy}
        revision={revision}
        run={!selectedFile.conflict ? run : undefined}
        diff={{ kind: "file", path: selection.path, previousPath: selectedFile.previousPath, side: selection.side, ignoreWhitespace: false }}
        headerActions={hasWorkingFile(selectedFile) ? <>
          {onOpenFile && (
            <Button variant="outline" size="sm" className="h-6 gap-1 px-2 text-xs" onClick={() => onOpenFile(selection.path)}>
              <Icon name="FileText" className="size-3" aria-hidden="true" />
              Open working file
            </Button>
          )}
          <GitFileLink
            target={{ kind: "host", hostId: location.hostId, path: projectFilePath(location.rootPath, selection.path) }}
            className="shrink-0 text-xs text-primary underline"
          >
            Open working file in BB
          </GitFileLink>
        </> : undefined}
      />
    </div>
  ) : (
    <EmptyState icon="GitBranch" title="Select a changed file" description="Review its diff or open it in the editor." />
  );

  const confirmDialog = confirm ? (
    <ConfirmDialog
      open
      title={confirm.kind === "discard" ? "Discard unstaged changes?" : "Use " + confirm.kind + " for this conflict?"}
      description={confirm.file.path}
      confirmLabel={confirm.kind === "discard" ? "Discard changes" : "Use " + confirm.kind}
      onClose={() => setConfirm(undefined)}
      onConfirm={() => void run({
        kind: confirm.kind, path: confirm.file.path, previousPath: confirm.kind === "discard" && confirm.file.working === "R" ? confirm.file.previousPath : null,
      }, confirm.kind === "discard" ? "Discard changes" : "Use " + confirm.kind)}
    />
  ) : null;

  return { left, right, confirmDialog, showingDiff, clearSelection: () => setSelection(undefined) };
}

export function GitChanges(props: GitChangesProps) {
  const compact = useIsCompactViewport();
  const { left, right, confirmDialog, showingDiff } = useGitChanges(props);
  return <div className={compact ? "flex min-w-0 flex-1 flex-col" : gitColumns}>
    <div className={compact ? (showingDiff ? "hidden" : "flex min-h-0 min-w-0 flex-1 flex-col") : cn(gitList, "flex flex-col")}>
      {left}
    </div>
    {(!compact || showingDiff) && (
      <div className={compact ? "flex min-h-0 min-w-0 flex-1 flex-col" : cn(gitBody, "flex flex-col")}>
        {right}
      </div>
    )}
    {confirmDialog}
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
  const compact = useIsCompactViewport();
  const [query, setQuery] = useState("");
  const [search, setSearch] = useState("");
  const [page, setPage] = useState(0);
  const [commit, setCommit] = useState<GitCommit>();
  const history = useGitDetail(destination, { kind: "history", page, query: search }, revision, hasHead);
  const commits = history.data?.history;
  const setSearchPage = (next: number) => { setPage(next); setCommit(undefined); };
  const showingCommit = compact && commit !== undefined;

  return <div className={compact ? "flex min-w-0 flex-1 flex-col" : gitColumns}>
    <div className={compact ? (showingCommit ? "hidden" : "min-w-0") : gitList}>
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
    {(!compact || showingCommit) && (
      <div className={compact ? "min-w-0 flex-1" : gitBody}>
        {commit ? <>
          {compact && (
            <div className="flex items-center gap-1 border-b border-border bg-muted/30 px-2 py-1.5">
              <Button type="button" size="sm" variant="ghost" className="gap-1 px-2" onClick={() => setCommit(undefined)}>
                <Icon name="ChevronLeft" className="size-4" aria-hidden="true" />
                History
              </Button>
            </div>
          )}
          <CommitDetails key={commit.sha} destination={destination} commit={commit} choose={choose} busy={busy} />
        </> : <EmptyState icon="GitBranch" title="Select a commit" description="Open its metadata and changed files." />}
      </div>
    )}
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
  const compact = useIsCompactViewport();
  const [tab, setTab] = useState<keyof typeof resources>("remotes");
  const [filter, setFilter] = useState("");
  const detail = useGitDetail(destination, { kind: section === "refs" ? "refs" : tab }, revision);
  const commandButton = (command: GitCommand, label = gitCommands[command].label, values?: [string?, string?]) =>
    <Button key={command} size="sm" variant="outline" disabled={busy} onClick={() => choose(command, values)}>{label}</Button>;
  const refs = detail.data?.refs?.filter((entry) => entry.fullName.toLowerCase().includes(filter.toLowerCase())) ?? [];
  const text = detail.data?.text;

  return <div className={cn("min-h-0 flex-1", !compact && "overflow-auto")}>
    {section === "refs" ? <div className="flex flex-wrap items-center gap-2 border-b border-border p-3">
      <Input className="max-w-64" aria-label="Filter refs" placeholder="Filter branches and tags" value={filter} onChange={(event) => setFilter(event.target.value)} />
      {commandButton("branch")}{commandButton("tag")}{commandButton("tag-annotated")}
    </div> : <nav aria-label="Repository sections" className={cn("flex gap-1 border-b border-border p-2", compact ? "overflow-x-auto" : "flex-wrap")}>
      {Object.entries(resources).map(([id, label]) => <Button key={id} size="sm" className={cn(compact && "shrink-0")} variant={tab === id ? "secondary" : "ghost"}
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
