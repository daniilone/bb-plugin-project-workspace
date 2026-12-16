import { useState } from "react";
import { experimental_useRpcQuery } from "@get-bb/plugin-sdk/app";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { workspaceGitContract, type GitDestination, type GitDiff } from "../lib/git-contract";
import { GitPatch } from "./project-git-views";
import { errorMessage } from "./utils";

export function ProjectSelectionDiff({ destination, paths, onClose }: {
  destination: GitDestination;
  paths: readonly string[];
  onClose: () => void;
}) {
  const snapshot = experimental_useRpcQuery({ contract: workspaceGitContract, method: "git_snapshot", input: destination });
  const [selected, setSelected] = useState(0);
  const matches = (file: string) => paths.some((path) => file === path || file.startsWith(path + "/"));
  const diffs: Extract<GitDiff, { kind: "file" }>[] = [];
  for (const { path, previousPath, untracked, working, index, conflict } of snapshot.data?.files ?? []) {
    if (!matches(path) && (previousPath === null || !matches(previousPath))) continue;
    const base = { kind: "file" as const, path, previousPath, ignoreWhitespace: false };
    if (untracked || working !== "." || conflict) diffs.push({ ...base, side: untracked ? "untracked" : "working" });
    if (!untracked && index !== "." && !conflict) diffs.push({ ...base, side: "staged" });
  }
  const diff = diffs[selected] ?? diffs[0];
  return (
    <Dialog open onOpenChange={(open) => { if (!open) onClose(); }}>
      <DialogContent className="flex max-h-[85dvh] w-full max-w-4xl flex-col">
        <DialogHeader>
          <DialogTitle>Git diff</DialogTitle>
          <DialogDescription>Review changes in the selected files and folders.</DialogDescription>
        </DialogHeader>
        {snapshot.error !== null && snapshot.error !== undefined ? <p role="alert" className="text-sm text-destructive">{errorMessage(snapshot.error)}</p> : null}
        {snapshot.isFetching && snapshot.data === undefined ? <p role="status" className="text-sm">Loading Git changes…</p> : null}
        {snapshot.data !== undefined && diffs.length === 0 ? <p className="text-sm text-muted-foreground">No Git changes found in the selection.</p> : null}
        {snapshot.data !== undefined && snapshot.data.fileCount > snapshot.data.files.length ? (
          <p className="text-xs text-muted-foreground">Git status is incomplete. Some selected changes may be missing.</p>
        ) : null}
        {diff !== undefined ? <>
          <select aria-label="Changed file" className="w-full rounded-md border border-input bg-background px-2 py-1.5 text-sm"
            value={diffs.indexOf(diff)} onChange={(event) => setSelected(Number(event.target.value))}>
            {diffs.map((item, index) => (
              <option key={item.side + ":" + item.path} value={index}>{item.path} ({item.side})</option>
            ))}
          </select>
          <div className="min-h-0 overflow-auto rounded-md border border-border">
            <GitPatch key={diff.side + ":" + diff.path} destination={destination} diff={diff} />
          </div>
        </> : null}
        <DialogFooter><Button variant="outline" onClick={onClose}>Done</Button></DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
