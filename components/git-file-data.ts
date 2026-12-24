import { useEffect, useMemo, useState } from "react";
import { useRpc } from "@get-bb/plugin-sdk/app";
import { diffLines } from "diff";
import { workspaceGitContract, type GitAnnotation, type GitDestination, type GitFileRevision, type GitTreeStatus } from "../lib/git-contract";
import { errorMessage, parentRel } from "./utils";

export const gitStatusLabels: Record<GitTreeStatus, string> = {
  ignored: "Ignored", untracked: "Untracked", staged: "Staged", added: "Added", modified: "Modified",
  renamed: "Renamed", deleted: "Deleted", conflict: "Conflict",
};

export const gitStatusColors: Record<GitTreeStatus, string> = {
  ignored: "text-orange-800 dark:text-orange-300",
  untracked: "text-emerald-700 dark:text-emerald-400",
  staged: "text-teal-700 dark:text-teal-400",
  added: "text-emerald-700 dark:text-emerald-400",
  modified: "text-blue-700 dark:text-blue-400",
  renamed: "text-violet-700 dark:text-violet-400",
  deleted: "text-red-700 dark:text-red-400",
  conflict: "text-orange-700 dark:text-orange-400",
};

const priority: GitTreeStatus[] = ["ignored", "untracked", "staged", "added", "modified", "renamed", "deleted", "conflict"];
type TreeEntry = { path: string; status: GitTreeStatus };

export function gitTreeIndex(entries: readonly TreeEntry[]) {
  const direct = new Map(entries.map(({ path, status }) => [path, status]));
  const parents = new Map<string, GitTreeStatus>();
  for (const { path, status } of entries) {
    if (status === "ignored") continue;
    for (let parent = parentRel(path); parent !== ""; parent = parentRel(parent)) {
      const current = parents.get(parent);
      if (current === undefined || priority.indexOf(current) < priority.indexOf(status)) parents.set(parent, status);
    }
  }
  return (path: string) => {
    const status = direct.get(path) ?? parents.get(path);
    if (status !== undefined) return status;
    for (let parent = parentRel(path); parent !== ""; parent = parentRel(parent)) {
      const inherited = direct.get(parent);
      if (inherited === "untracked" || inherited === "ignored") return inherited;
    }
  };
}

export function useProjectGitTree(destination: GitDestination | undefined, refresh: number) {
  const rpc = useRpc<typeof workspaceGitContract>();
  const { projectId, sourceId, environmentId, repository } = destination ?? {};
  const key = JSON.stringify([projectId, sourceId, environmentId, repository]);
  const [result, setResult] = useState<{ key: string; entries: TreeEntry[] }>();
  useEffect(() => {
    if (projectId === undefined) return;
    let active = true;
    let request = 0;
    const load = () => {
      const current = ++request;
      const input = sourceId !== undefined ? { projectId, sourceId }
        : { projectId, environmentId, ...(repository !== undefined ? { repository } : {}) };
      void rpc.call("git_tree", input).then((entries) => {
        if (active && current === request) setResult({ key, entries });
      }).catch(() => {
        if (active && current === request) setResult(undefined);
      });
    };
    load();
    window.addEventListener("focus", load);
    return () => { active = false; window.removeEventListener("focus", load); };
  }, [rpc, key, projectId, sourceId, environmentId, repository, refresh]);
  return useMemo(() => gitTreeIndex(result?.key === key ? result.entries : []), [result, key]);
}

export type ProjectGitFile = GitDestination & { path: string };
export function useProjectGitFile(file: ProjectGitFile | undefined, refresh: number) {
  const rpc = useRpc<typeof workspaceGitContract>();
  const [result, setResult] = useState<{ file: ProjectGitFile; refresh: number; revision?: GitFileRevision; error?: string }>();
  useEffect(() => {
    if (file === undefined) return;
    let active = true;
    void rpc.call("git_file_revision", file).then((revision) => {
      if (active) setResult({ file, refresh, revision });
    }).catch((cause) => {
      if (active) setResult({ file, refresh, error: errorMessage(cause) });
    });
    return () => { active = false; };
  }, [rpc, file, refresh]);
  return result?.file === file && result?.refresh === refresh ? result : undefined;
}

export type GitLineChange = { kind: "added" | "modified" | "deleted"; start: number; end: number; before: string; after: string };
export const gitChangeLabels = { added: "Added", modified: "Modified", deleted: "Deleted" } as const;

export function gitLineChanges(baseline: string, value: string, annotations: readonly GitAnnotation[]) {
  if (baseline.length + value.length > 4 * 1024 * 1024) return null;
  const parts = diffLines(baseline.replace(/\r\n/g, "\n"), value.replace(/\r\n/g, "\n"), { timeout: 150 });
  if (!parts) return null;
  const changes: GitLineChange[] = [];
  const authors = new Map<number, GitAnnotation>();
  let oldLine = 1;
  let newLine = 1;
  let annotationIndex = 0;
  let pending: GitLineChange | undefined;
  for (const part of parts) {
    const count = part.count ?? 0;
    if (part.added || part.removed) {
      pending ??= { kind: "added", start: newLine, end: newLine, before: "", after: "" };
      if (part.removed) {
        pending.before += part.value;
        oldLine += count;
      } else {
        pending.after += part.value;
        newLine += count;
        pending.end = newLine - 1;
      }
    } else {
      if (pending) {
        pending.kind = pending.before ? pending.after ? "modified" : "deleted" : "added";
        changes.push(pending);
        pending = undefined;
      }
      for (let offset = 0; offset < count && annotationIndex < annotations.length; offset++) {
        const previous = oldLine + offset;
        while (annotations[annotationIndex] && previous >= annotations[annotationIndex].start + annotations[annotationIndex].count) annotationIndex++;
        const annotation = annotations[annotationIndex];
        if (annotation && previous >= annotation.start) authors.set(newLine + offset, annotation);
      }
      oldLine += count;
      newLine += count;
    }
  }
  if (pending) {
    pending.kind = pending.before ? pending.after ? "modified" : "deleted" : "added";
    // CodeMirror still has an empty line when the file is empty or ends with a newline.
    if (pending.kind === "deleted" && value !== "" && !value.endsWith("\n")) pending.start = pending.end = Math.max(1, newLine - 1);
    changes.push(pending);
  }
  return { changes, authors };
}
