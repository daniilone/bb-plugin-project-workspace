import { defineRpcContract } from "@get-bb/plugin-sdk";
import { z } from "zod";
import { treeSnapshotSchema, localWatchSignalSchema } from "./comparison-index-contract";

import { fileSearchOptionsSchema, fileSearchResultSchema } from "./file-search-contract";

const id = z.string().min(1).max(256);
const text = z.string().max(65536).refine((value) => !value.includes("\0"));
const path = z.string().min(1).max(8192).refine((value) => !value.includes("\0"));
const page = z.number().int().min(0).max(10000);
export const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const destination = z.object({
  projectId: id,
  sourceId: id.optional(),
  environmentId: id.optional(),
  repository: path.optional(),
});
const file = z.object({
  path,
  previousPath: path.nullable(),
  index: z.string(),
  working: z.string(),
  conflict: z.boolean(),
  untracked: z.boolean(),
});
export const gitTreeStatus = z.enum(["ignored", "untracked", "staged", "added", "modified", "renamed", "deleted", "conflict"]);
const tree = z.array(z.object({ path, status: gitTreeStatus }));
const annotation = z.object({
  start: z.number().int().positive(),
  count: z.number().int().positive(),
  sha: objectId,
  author: z.string(),
  date: z.number(),
  subject: z.string(),
});
const fileRevision = z.discriminatedUnion("kind", [
  z.object({ kind: z.enum(["outside", "ignored", "unsupported"]) }),
  z.object({
    kind: z.literal("text"),
    baseline: z.string().nullable(),
    baselinePath: path,
    annotations: z.array(annotation),
    blameAvailable: z.boolean(),
  }),
]);
export type GitTreeStatus = z.infer<typeof gitTreeStatus>;
export type GitAnnotation = z.infer<typeof annotation>;
export type GitFileRevision = z.infer<typeof fileRevision>;

const snapshot = z.object({
  initialized: z.boolean(),
  branch: z.string().nullable(),
  head: z.string().nullable(),
  upstream: z.string().nullable(),
  ahead: z.number(),
  behind: z.number(),
  operation: z.string().nullable(),
  files: z.array(file),
  fileCount: z.number(),
  remotes: z.array(z.string()),
});
const commit = z.object({
  sha: objectId,
  parents: z.string(),
  author: z.string(),
  date: z.string(),
  refs: z.string(),
  subject: z.string(),
});
const ref = z.object({ name: z.string(), fullName: z.string(), sha: objectId, subject: z.string() });
const history = z.object({ commits: z.array(commit), more: z.boolean() });
const patch = z.object({ patch: z.string(), truncated: z.boolean(), fingerprint: z.string().nullable() });
const result = z.object({ exitCode: z.number(), output: z.string() });

const side = z.enum(["working", "staged", "untracked"]);
const diff = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("file"), path, previousPath: path.nullable(), side, ignoreWhitespace: z.boolean() }),
  z.object({ kind: z.literal("commit"), sha: objectId, path, previousPath: path.nullable(), ignoreWhitespace: z.boolean() }),
  z.object({ kind: z.literal("compare"), base: objectId, committedOnly: z.boolean(), path, previousPath: path.nullable(), ignoreWhitespace: z.boolean() }),
]);
const action = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("set-ignore"), path, directory: z.boolean(), ignored: z.boolean() }),
  z.object({
    kind: z.enum(["stage", "unstage", "discard", "ours", "theirs"]),
    path, previousPath: path.nullable(),
  }),
  z.object({
    kind: z.enum(["stage-files", "unstage-files"]),
    files: z.array(z.object({ path, previousPath: path.nullable() })).min(1),
  }),
  z.object({
    kind: z.literal("commit-files"),
    message: text,
    files: z.array(z.object({ path, previousPath: path.nullable(), untracked: z.boolean() })).min(1),
  }),
  z.object({ kind: z.literal("hunk"), path, side: z.enum(["working", "staged"]), index: z.number().int().nonnegative(), fingerprint: z.string() }),
  z.object({ kind: z.literal("command"), command: z.enum([
    "init", "stage-all", "unstage-all", "commit", "amend", "fetch", "pull", "pull-rebase", "push", "publish", "force-push",
    "switch", "track", "detach", "branch", "rename-branch", "delete-branch", "merge", "merge-squash", "rebase",
    "cherry-pick", "revert", "reset-soft", "reset-mixed", "reset-hard", "clean-preview", "clean",
    "stash", "stash-apply", "stash-pop", "stash-drop", "tag", "tag-annotated", "delete-tag", "push-tags",
    "add-remote", "set-remote", "remove-remote", "prune-remote", "submodule-update", "worktree-add", "worktree-prune",
    "bisect-start", "bisect-good", "bisect-bad", "bisect-reset", "continue", "abort", "skip",
  ]), value: text.optional(), extra: text.optional() }),
]);
const detail = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("history"), page, query: text }),
  z.object({ kind: z.literal("commit"), sha: objectId }),
  z.object({ kind: z.enum(["refs", "stashes", "worktrees", "reflog", "submodules", "remotes", "graph"]) }),
]);
const detailResult = z.object({
  history: history.optional(),
  refs: z.array(ref).optional(),
  files: z.array(z.object({ path, previousPath: path.nullable(), status: z.string() })).optional(),
  text: z.string().optional(),
});

const projectCopy = z.object({ from: path, to: path });
const projectCopyResult = z.object({ ok: z.literal(true) });

const directoryPath = z.object({ path: z.union([z.literal(""), path]) });
const projectDirectory = z.object({
  directory: path,
  entries: z.array(z.object({
    name: z.string(),
    kind: z.enum(["directory", "file"]),
    size: z.number().int().nonnegative().optional(),
    gitRepository: z.boolean().optional(),
  })),
});
export type ProjectDirectory = z.infer<typeof projectDirectory>;

const indexInput = directoryPath.extend({ excludes: z.array(z.string()).optional(), includes: z.array(z.string()).optional() });
const watchIdInput = z.object({ watchId: id });
export const projectWatchSignals = { projectWatch: { payload: localWatchSignalSchema } };

export const gitHostContract = defineRpcContract({
  project_search: { input: fileSearchOptionsSchema.extend({ cwd: path }), output: fileSearchResultSchema },
  project_index: { input: indexInput.extend({ cwd: path }), output: treeSnapshotSchema },
  project_watch_start: { input: directoryPath.extend({ cwd: path, watchId: id.optional() }), output: watchIdInput },
  project_watch_stop: { input: watchIdInput.extend({ cwd: path }), output: z.object({ stopped: z.boolean() }) },
  projectDirectory: { input: directoryPath.extend({ cwd: path }), output: projectDirectory },
  projectCopy: { input: projectCopy.extend({ cwd: path }), output: projectCopyResult },
  snapshot: { input: z.object({ cwd: path }), output: snapshot },
  tree: { input: z.object({ cwd: path }), output: tree },
  fileRevision: { input: z.object({ cwd: path, path }), output: fileRevision },
  detail: { input: z.object({ cwd: path, detail }), output: detailResult },
  diff: { input: z.object({ cwd: path, diff }), output: patch },
  action: { input: z.object({ cwd: path, action }), output: result },
});

export const workspaceGitContract = defineRpcContract({
  project_search: { input: destination.extend(fileSearchOptionsSchema.shape), output: fileSearchResultSchema },
  project_index: { input: destination.extend(indexInput.shape), output: treeSnapshotSchema },
  project_watch_start: { input: destination.extend({ ...directoryPath.shape, watchId: id.optional() }), output: watchIdInput },
  project_watch_stop: { input: destination.extend(watchIdInput.shape), output: z.object({ stopped: z.boolean() }) },
  project_directory: { input: destination.extend(directoryPath.shape), output: projectDirectory },
  project_copy: { input: destination.extend(projectCopy.shape), output: projectCopyResult },
  git_snapshot: { input: destination, output: snapshot },
  git_tree: { input: destination, output: tree },
  git_file_revision: { input: destination.extend({ path }), output: fileRevision },
  git_detail: { input: destination.extend({ detail }), output: detailResult },
  git_diff: { input: destination.extend({ diff }), output: patch },
  git_action: { input: destination.extend({ action }), output: result },
});

export type GitDestination = z.infer<typeof destination>;
export type GitSnapshot = z.infer<typeof snapshot>;
export type GitFile = z.infer<typeof file>;
export type GitCommit = z.infer<typeof commit>;
export type GitRef = z.infer<typeof ref>;
export type GitDiff = z.infer<typeof diff>;
export type GitAction = z.infer<typeof action>;
export type GitDetail = z.infer<typeof detail>;
export type GitDetailResult = z.infer<typeof detailResult>;
export type GitCommand = Extract<GitAction, { kind: "command" }>["command"];

export const bbGitPlugin = "bb--git";

const changeTotals = z.object({
  fileCount: z.number(),
  insertions: z.number(),
  deletions: z.number(),
  lineStatsComplete: z.boolean(),
});
const fileChanges = changeTotals.extend({
  files: z.array(z.object({
    path: z.string(),
    status: z.string(),
    insertions: z.number().nullable(),
    deletions: z.number().nullable(),
  })),
});
export const bbGitStatusContract = defineRpcContract({
  status: {
    input: z.object({ keys: z.array(id) }),
    output: z.record(z.string(), z.object({
      outcome: z.string(),
      workspace: z.object({
        workingTree: fileChanges,
        mergeBase: fileChanges.nullable(),
        allChanges: changeTotals,
      }).optional(),
    })),
  },
});
export type BbGitFileChanges = z.infer<typeof fileChanges>;
const gitTarget = z.union([
  z.object({ type: z.literal("uncommitted") }),
  z.object({ type: z.enum(["branch_committed", "all"]), mergeBaseBranch: z.string().min(1) }),
  z.object({ type: z.literal("commit"), sha: z.string() }),
]);
const bbDiffInput = z.object({ environmentId: id, target: gitTarget });
const ok = z.object({ ok: z.literal(true) });
export const bbGitReviewContract = defineRpcContract({
  files: {
    input: bbDiffInput.extend({ ignoreWhitespace: z.boolean() }),
    output: z.object({
      files: z.array(z.object({
        path: z.string(), previousPath: z.string().nullable(), changeKind: z.string(), additions: z.number(),
        deletions: z.number(), binary: z.boolean(), revision: z.string(), origin: z.string(),
      })),
      mergeBaseRef: objectId.nullable(),
      truncated: z.boolean(),
    }).or(z.object({ failure: z.object({ message: z.string() }) })),
  },
  viewed: {
    input: bbDiffInput,
    output: z.object({ files: z.array(z.object({ path: z.string(), revision: z.string() })) }),
  },
  markViewed: { input: bbDiffInput.extend({ path, revision: z.string() }), output: ok },
  clearViewed: { input: bbDiffInput.extend({ path: path.optional() }), output: ok },
});
export type BbGitTarget = z.infer<typeof gitTarget>;
