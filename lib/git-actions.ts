import type { GitCommand } from "./git-contract";

type Field = { label: string; optional?: boolean; multiline?: boolean };
type CommandDefinition = {
  label: string;
  fields?: readonly Field[];
  confirm?: string;
  args: (value: string, extra: string) => string[];
};

const ref = (label: string): Field => ({ label });
const optional = (label: string): Field => ({ label, optional: true });
const message = (label: string): Field => ({ label, multiline: true });
const command = (label: string, ...args: string[]): CommandDefinition => ({ label, args: () => args });

export const gitCommands: Record<GitCommand, CommandDefinition> = {
  init: command("Initialize repository", "init"),
  "stage-all": command("Stage all", "add", "-A"),
  "unstage-all": command("Unstage all", "reset", "--", "."),
  commit: { label: "Commit", fields: [message("Commit message")], args: (value) => ["commit", "-m", value] },
  amend: {
    label: "Amend commit", fields: [{ ...message("New commit message"), optional: true }],
    confirm: "Replace the most recent commit with an amended commit.",
    args: (value) => ["commit", "--amend", ...(value ? ["-m", value] : ["--no-edit"])],
  },
  fetch: command("Fetch all", "fetch", "--all"),
  pull: command("Pull (fast-forward)", "pull", "--ff-only"),
  "pull-rebase": command("Pull with rebase", "pull", "--rebase"),
  push: command("Push", "push"),
  publish: { label: "Publish branch", fields: [ref("Remote")], args: (value) => ["push", "-u", "--", value, "HEAD"] },
  "force-push": {
    label: "Force push with lease", fields: [ref("Remote"), ref("Remote branch")],
    confirm: "Replace history on the remote branch if it still matches your remote-tracking ref.",
    args: (value, extra) => ["push", "--force-with-lease", "--", value, "HEAD:refs/heads/" + extra],
  },
  switch: { label: "Switch branch", fields: [ref("Local branch")], args: (value) => ["switch", "--", value] },
  track: { label: "Track remote branch", fields: [ref("Remote branch")], args: (value) => ["switch", "--track", "--", value] },
  detach: { label: "Checkout detached", fields: [ref("Commit or ref")], args: (value) => ["switch", "--detach", "--", value] },
  branch: {
    label: "Create and switch branch", fields: [ref("Branch name"), optional("Start point (default HEAD)")],
    args: (value, extra) => ["switch", "-c", value, "--", ...(extra ? [extra] : [])],
  },
  "rename-branch": {
    label: "Rename branch", fields: [ref("Branch name"), ref("New name")], args: (value, extra) => ["branch", "-m", "--", value, extra],
  },
  "delete-branch": {
    label: "Delete merged branch", fields: [ref("Branch name")], confirm: "Delete this local branch if it has been merged.",
    args: (value) => ["branch", "-d", "--", value],
  },
  merge: { label: "Merge", fields: [ref("Branch or commit")], args: (value) => ["merge", "--no-edit", "--", value] },
  "merge-squash": { label: "Squash merge", fields: [ref("Branch or commit")], args: (value) => ["merge", "--squash", "--", value] },
  rebase: {
    label: "Rebase", fields: [ref("New base")], confirm: "Replay commits from the current branch onto the selected base.",
    args: (value) => ["rebase", "--", value],
  },
  "cherry-pick": { label: "Cherry-pick", fields: [ref("Commit")], args: (value) => ["cherry-pick", "--", value] },
  revert: { label: "Revert commit", fields: [ref("Commit")], args: (value) => ["revert", "--no-edit", "--", value] },
  "reset-soft": {
    label: "Reset (soft)", fields: [ref("Commit or ref")], confirm: "Move HEAD. Keep the index and working tree.",
    args: (value) => ["reset", "--soft", value, "--"],
  },
  "reset-mixed": {
    label: "Reset (mixed)", fields: [ref("Commit or ref")], confirm: "Move HEAD and reset the index. Keep working files.",
    args: (value) => ["reset", "--mixed", value, "--"],
  },
  "reset-hard": {
    label: "Reset (hard)", fields: [ref("Commit or ref")], confirm: "Move HEAD and replace tracked changes in the index and working tree.",
    args: (value) => ["reset", "--hard", value, "--"],
  },
  "clean-preview": command("Preview clean", "clean", "-nd"),
  clean: { label: "Clean untracked files", confirm: "Permanently remove untracked, non-ignored files and directories.", args: () => ["clean", "-fd"] },
  stash: {
    label: "Stash changes", fields: [{ ...message("Stash message"), optional: true }],
    args: (value) => ["stash", "push", "--include-untracked", ...(value ? ["-m", value] : [])],
  },
  "stash-apply": { label: "Apply stash", fields: [ref("Stash ref")], args: (value) => ["stash", "apply", "--", value] },
  "stash-pop": { label: "Pop stash", fields: [ref("Stash ref")], args: (value) => ["stash", "pop", "--", value] },
  "stash-drop": {
    label: "Drop stash", fields: [ref("Stash ref")], confirm: "Permanently remove the selected stash entry.",
    args: (value) => ["stash", "drop", "--", value],
  },
  tag: {
    label: "Create lightweight tag", fields: [ref("Tag name"), optional("Commit or ref (default HEAD)")],
    args: (value, extra) => ["tag", "--", value, ...(extra ? [extra] : [])],
  },
  "tag-annotated": {
    label: "Create annotated tag", fields: [ref("Tag name"), message("Tag message")],
    args: (value, extra) => ["tag", "-a", "-m", extra, "--", value],
  },
  "delete-tag": { label: "Delete local tag", fields: [ref("Tag name")], confirm: "Delete this local tag.", args: (value) => ["tag", "-d", "--", value] },
  "push-tags": { label: "Push tags", fields: [ref("Remote")], args: (value) => ["push", "--tags", "--", value] },
  "add-remote": { label: "Add remote", fields: [ref("Remote name"), ref("Remote URL")], args: (value, extra) => ["remote", "add", "--", value, extra] },
  "set-remote": { label: "Change remote URL", fields: [ref("Remote name"), ref("New remote URL")], args: (value, extra) => ["remote", "set-url", "--", value, extra] },
  "remove-remote": { label: "Remove remote", fields: [ref("Remote name")], confirm: "Remove this remote and its remote-tracking branches.", args: (value) => ["remote", "remove", "--", value] },
  "prune-remote": { label: "Prune remote-tracking branches", fields: [ref("Remote name")], args: (value) => ["remote", "prune", "--", value] },
  "submodule-update": command("Initialize and update submodules", "submodule", "update", "--init", "--recursive"),
  "worktree-add": {
    label: "Add worktree", fields: [ref("Worktree path"), optional("Existing branch or commit")],
    args: (value, extra) => ["worktree", "add", "--", value, ...(extra ? [extra] : [])],
  },
  "worktree-prune": command("Prune stale worktrees", "worktree", "prune"),
  "bisect-start": command("Start bisect", "bisect", "start"),
  "bisect-good": command("Mark good", "bisect", "good"),
  "bisect-bad": command("Mark bad", "bisect", "bad"),
  "bisect-reset": command("End bisect", "bisect", "reset"),
  continue: command("Continue", "--continue"),
  abort: { label: "Abort", confirm: "Abort the current operation and restore its pre-operation state.", args: () => ["--abort"] },
  skip: { label: "Skip commit", confirm: "Skip the current commit in the operation.", args: () => ["--skip"] },
};

export function gitCommandArgs(command: GitCommand, value = "", extra = "") {
  const definition = gitCommands[command];
  definition.fields?.forEach((field, index) => {
    const input = index === 0 ? value : extra;
    if (!field.optional && !input.trim()) throw new Error(field.label + " is required.");
    if (!field.multiline && (input.startsWith("-") || /[\r\n]/.test(input))) {
      throw new Error("Invalid " + field.label.toLowerCase() + ".");
    }
  });
  return definition.args(value, extra);
}

export const gitCommandGroups: ReadonlyArray<{ label: string; commands: readonly GitCommand[] }> = [
  { label: "Synchronize", commands: ["fetch", "pull", "pull-rebase", "push", "publish", "force-push"] },
  { label: "Branches", commands: ["switch", "track", "detach", "branch", "rename-branch", "delete-branch", "merge", "merge-squash", "rebase"] },
  { label: "Commits", commands: ["amend", "cherry-pick", "revert", "reset-soft", "reset-mixed", "reset-hard", "clean-preview", "clean"] },
  { label: "Stashes", commands: ["stash", "stash-apply", "stash-pop", "stash-drop"] },
  { label: "Tags", commands: ["tag", "tag-annotated", "delete-tag", "push-tags"] },
  { label: "Remotes", commands: ["add-remote", "set-remote", "remove-remote", "prune-remote"] },
  { label: "Repository", commands: ["submodule-update", "worktree-add", "worktree-prune", "bisect-start", "bisect-good", "bisect-bad", "bisect-reset"] },
];
