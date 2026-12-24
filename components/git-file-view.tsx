import { useEffect, useMemo, useState } from "react";
import { experimental_Diff as Diff } from "@get-bb/plugin-sdk/app";
import { formatPatch, structuredPatch } from "diff";
import { Button } from "./ui/button";
import { useIsCompactViewport } from "./ui/hooks/use-compact-viewport";
import { RemoteCodeEditor, type EditorRevealTarget, type RemoteCodeEditorProps } from "./code-editor";
import { gitEditorGutter } from "./git-editor-gutter";
import { gitChangeLabels, gitLineChanges, type GitLineChange } from "./git-file-data";
import type { GitFileRevision } from "../lib/git-contract";

type TextRevision = Extract<GitFileRevision, { kind: "text" }>;

function changeName(change: GitLineChange) {
  if (change.kind === "deleted") return `Deleted lines near line ${change.start}`;
  return change.start === change.end
    ? `${gitChangeLabels[change.kind]} line ${change.start}`
    : `${gitChangeLabels[change.kind]} lines ${change.start}–${change.end}`;
}

export function GitFileEditor({ revision, ...editor }: RemoteCodeEditorProps & { revision: TextRevision }) {
  const [line, setLine] = useState(1);
  const [selected, setSelected] = useState<number | null>(null);
  const [reveal, setReveal] = useState<EditorRevealTarget | undefined>(editor.reveal);
  useEffect(() => { setReveal(editor.reveal); }, [editor.reveal]);
  const model = useMemo(() => gitLineChanges(revision.baseline ?? "", editor.value, revision.annotations), [revision, editor.value]);
  // Keep the gutter mounted even when there are no changes yet. This reserves
  // its width while the comparison is calculated, so the editor text does not
  // shift when change markers become available.
  const gutter = useMemo(() => gitEditorGutter(model?.changes ?? [], setSelected), [model]);
  const change = selected === null ? undefined : model?.changes[selected];
  const author = model?.authors.get(line);
  const date = author && new Date(author.date * 1000).toLocaleDateString();
  const changed = model?.changes.some((item) => item.kind !== "deleted" && item.start <= line && line <= item.end);
  const move = (offset: number) => {
    if (!model?.changes.length) return;
    const index = selected === null ? offset < 0 ? model.changes.length - 1 : 0
      : (selected + offset + model.changes.length) % model.changes.length;
    setSelected(index);
    setReveal({ line: model.changes[index].start });
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="min-h-0 flex-1">
        <RemoteCodeEditor {...editor} extensions={gutter} onLineChange={setLine} reveal={reveal} />
      </div>
      {change !== undefined && selected !== null && model !== null ? (
        <section aria-label="Git change preview" className="flex max-h-[42%] min-h-0 shrink-0 flex-col border-t border-border">
          <div className="flex flex-wrap items-center gap-2 bg-muted/40 px-3 py-1 text-xs">
            <h3 className="mr-auto font-medium">{changeName(change)} · {selected + 1}/{model.changes.length}</h3>
            <Button size="sm" variant="ghost" onClick={() => setSelected(null)}>Close preview</Button>
          </div>
          <div className="overflow-auto font-mono text-xs leading-5">
            {change.before ? <pre aria-label="Removed lines" className="whitespace-pre-wrap break-words bg-red-500/10 px-4 py-1 text-red-800 dark:text-red-300">{change.before}</pre> : null}
            {change.after ? <pre aria-label="Added lines" className="whitespace-pre-wrap break-words bg-emerald-500/10 px-4 py-1 text-emerald-800 dark:text-emerald-300">{change.after}</pre> : null}
          </div>
        </section>
      ) : null}
      <div className="flex min-h-8 shrink-0 flex-wrap items-center gap-x-3 border-t border-border px-3 py-1 text-xs text-muted-foreground" aria-label="Git line information">
        <span className="min-w-0 flex-1 truncate" title={author ? `${author.author} · ${date} · ${author.sha} · ${author.subject}` : undefined}>
          {model === null ? "Git line comparison exceeded the display limit." : author ? (
            <>Line {line} · {author.author} · {date} · <code>{author.sha.slice(0, 8)}</code> · {author.subject}</>
          ) : changed || revision.baseline === null ? (
            <>Line {line} · Uncommitted</>
          ) : revision.blameAvailable ? <>Line {line}</> : "Git blame unavailable for this file."}
        </span>
        {model?.changes.length ? (
          <div className="flex items-center gap-1">
            <span>{model.changes.length} {model.changes.length === 1 ? "change" : "changes"}</span>
            <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => move(-1)}>Previous</Button>
            <Button size="sm" variant="ghost" className="h-6 px-2" onClick={() => move(1)}>Next</Button>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function GitFileDiff({ path, value, revision, dirty }: { path: string; value: string; revision: TextRevision; dirty: boolean }) {
  const compact = useIsCompactViewport();
  const before = (revision.baseline ?? "").replace(/\r\n/g, "\n");
  const after = value.replace(/\r\n/g, "\n");
  const patch = useMemo(() => {
    if (before === after) return "";
    if (before.length + after.length > 4 * 1024 * 1024) return null;
    const result = structuredPatch(revision.baseline === null ? "/dev/null" : revision.baselinePath, path,
      before, after, undefined, undefined, { context: 3, timeout: 350 });
    return result ? formatPatch(result) : null;
  }, [before, after, path, revision]);

  return patch ? (
    <>
      <div className="grid grid-cols-1 gap-1 border-b border-border bg-muted px-4 py-2 text-xs font-medium md:grid-cols-2">
        <span>{compact ? "− " : ""}{revision.baseline === null ? "New file" : "HEAD"}</span>
        <span>{compact ? "+ " : ""}{dirty ? "Unsaved draft" : "Current file"}</span>
      </div>
      <Diff path={path} patch={patch} view={compact ? "unified" : "split"} overflow={compact ? "wrap" : "scroll"} experimental_fullFileContents={{
        old: { path: revision.baselinePath, content: before }, new: { path, content: after },
      }} />
    </>
  ) : (
    <p className="p-4 text-sm text-muted-foreground" role="status">
      {patch === null ? "Git diff exceeded the display limit." : revision.baseline === null ? "New empty file." :
        revision.baselinePath !== path ? `Renamed from ${revision.baselinePath}. No line changes.` : "No line changes from HEAD."}
    </p>
  );
}
