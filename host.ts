import { experimental_defineHostEntry, experimental_runVcsProcess } from "@get-bb/plugin-sdk/host";
import { execFile } from "node:child_process";
import { randomUUID, createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { lstat, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { createTwoFilesPatch } from "diff";
import { setGitignoreRule, validateGitignorePath } from "./lib/git-ignore";
import { gitCommandArgs } from "./lib/git-actions";
import { gitHostContract, projectWatchSignals, type GitAction, type GitDetail, type GitDetailResult, type GitDiff, type GitFile, type GitSnapshot, type GitFileRevision, type GitTreeStatus } from "./lib/git-contract";
import { copyProjectEntry, listProjectDirectory } from "./lib/project-fs";
import { scanLocalTree } from "./lib/project-index";
import { searchLocalFiles } from "./lib/local-search";
import { splitGitPatch } from "./lib/git-patch";
import { parseGitBlame, treeStatus } from "./lib/git-file";

const MAX_FILES = 2_000;
const PAGE_SIZE = 50;
const DIFF_ARGS = ["--no-ext-diff", "--no-textconv", "--no-color"];
const LOG_FORMAT = "%H%x00%P%x00%an%x00%aI%x00%D%x00%s";

type GitResult = { code: number; stdout: string; stderr: string; truncated: boolean };

function runGit(cwd: string, args: string[], signal: AbortSignal, stdin?: string): Promise<GitResult> {
  const argv = ["--no-pager", "-c", "core.editor=true", ...args];
  const env: NodeJS.ProcessEnv = {
    ...process.env, LC_ALL: "C", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true",
  };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_PREFIX"] as const) {
    delete env[key];
  }
  return experimental_runVcsProcess("git", argv, () => new Promise<GitResult>((resolve, reject) => {
    const child = execFile("git", argv, {
      cwd, signal, encoding: "utf8", timeout: 90_000, maxBuffer: 2 * 1024 * 1024, windowsHide: true,
      env,
    }, (error, stdout, stderr) => {
      if (!error) return resolve({ code: 0, stdout, stderr, truncated: false });
      if (typeof error.code === "number") return resolve({ code: error.code, stdout, stderr, truncated: false });
      if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") return resolve({ code: 1, stdout, stderr, truncated: true });
      reject(error);
    });
    child.stdin?.on("error", () => {});
    child.stdin?.end(stdin);
  }), { signal });
}

function requireSuccess(result: GitResult) {
  if (result.truncated) throw new Error("Git output exceeded the display limit. Open the Git terminal to inspect it.");
  if (result.code !== 0) throw new Error(result.stderr.trim() || "Git exited with code " + result.code + ".");
  return result.stdout;
}

async function repositoryRoot(cwd: string, signal: AbortSignal) {
  const result = await runGit(cwd, ["rev-parse", "--show-toplevel"], signal);
  if (result.code !== 0 && result.stderr.includes("not a git repository")) return false;
  const reported = requireSuccess(result).replace(/\r?\n$/, "");
  const [selected, root] = await Promise.all([realpath(cwd), realpath(reported)]);
  const comparable = (path: string) => process.platform === "win32" ? path.toLowerCase() : path;
  if (comparable(selected) !== comparable(root)) {
    throw new Error("The selected directory is inside another repository. Select the repository root in Project sources.");
  }
  return true;
}

async function gitOperation(cwd: string, signal: AbortSignal) {
  const operations = ["rebase-merge", "rebase-apply", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_LOG"];
  const output = requireSuccess(await runGit(cwd, ["rev-parse", ...operations.flatMap((name) => ["--git-path", name])], signal));
  const names = output.trimEnd().split(/\r?\n/);
  const position = names.findIndex((path) => existsSync(resolve(cwd, path)));
  if (position === 1 && existsSync(resolve(cwd, names[1], "applying"))) return "am";
  return ["rebase", "rebase", "merge", "cherry-pick", "revert", "bisect"][position] ?? null;
}

export function parseGitStatus(output: string, limit = MAX_FILES, onIgnored?: (path: string) => void): Omit<GitSnapshot, "initialized" | "remotes" | "operation"> {
  let branch = null;
  let head = null;
  let upstream = null;
  let ahead = 0;
  let behind = 0;
  const files: GitFile[] = [];
  let fileCount = 0;
  const records = output.split("\0");
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record.startsWith("# branch.head ")) {
      branch = record.slice(14);
      if (branch === "(detached)") branch = null;
    } else if (record.startsWith("# branch.oid ")) {
      head = record.slice(13);
      if (head === "(initial)") head = null;
    } else if (record.startsWith("# branch.upstream ")) {
      upstream = record.slice(18);
    } else if (record.startsWith("# branch.ab ")) {
      const [plus, minus] = record.slice(12).split(" ");
      ahead = Number(plus.slice(1));
      behind = Number(minus.slice(1));
    } else if (record.startsWith("! ")) {
      onIgnored?.(record.slice(2));
    } else if (record.startsWith("? ")) {
      fileCount += 1;
      if (files.length < limit) files.push({ path: record.slice(2), previousPath: null, index: ".", working: "?", conflict: false, untracked: true });
    } else if (/^[12u] /.test(record)) {
      const type = record[0];
      // Porcelain v2 puts a fixed number of fields before the raw path.
      // A rename's old path follows as a separate NUL-delimited record.
      const fields = type === "1" ? 8 : type === "2" ? 9 : 10;
      let start = 0;
      for (let field = 0; field < fields; field += 1) start = record.indexOf(" ", start) + 1;
      const previousPath = type === "2" ? records[++index] : null;
      fileCount += 1;
      if (files.length < limit) {
        files.push({ path: record.slice(start), previousPath, index: record[2], working: record[3], conflict: type === "u", untracked: false });
      }
    }
  }
  return { branch, head, upstream, ahead, behind, files, fileCount };
}

function checkPath(path: string) {
  if (isAbsolute(path) || path.split(sep).join("/").split("/").some((part) => !part || part === "." || part === "..") ||
      (process.platform === "win32" && path.includes(":"))) {
    throw new Error("Expected a file path relative to the repository.");
  }
  return path;
}

function gitPaths(path: string, previous: string | null) {
  return previous !== null && previous !== path ? [checkPath(path), checkPath(previous)] : [checkPath(path)];
}

function diffArgs(diff: GitDiff) {
  const options = [...DIFF_ARGS, ...(diff.ignoreWhitespace ? ["--ignore-all-space"] : [])];
  const paths = gitPaths(diff.path, diff.previousPath);
  if (diff.kind === "commit") return ["--literal-pathspecs", "show", "--format=", "--first-parent", "--diff-merges=first-parent", ...options, diff.sha, "--", ...paths];
  if (diff.kind === "compare") return ["--literal-pathspecs", "diff", ...options, diff.base, ...(diff.committedOnly ? ["HEAD"] : []), "--", ...paths];
  if (diff.side === "untracked") return ["diff", ...options, "--no-index", "--", "/dev/null", paths[0]];
  return ["--literal-pathspecs", "diff", ...options, ...(diff.side === "staged" ? ["--cached"] : []), "--", ...paths];
}

function diffFingerprint(patch: string) {
  return createHash("sha256").update(patch).digest("hex");
}

async function readDiff(cwd: string, diff: GitDiff, signal: AbortSignal) {
  const args = diffArgs(diff);
  if (diff.kind === "file" && diff.side === "untracked") {
    const path = resolve(cwd, diff.path);
    const [root, parent, stat] = await Promise.all([realpath(cwd), realpath(dirname(path)), lstat(path)]);
    const child = relative(root, parent);
    if (isAbsolute(child) || child === ".." || child.startsWith(".." + sep) || !(stat.isFile() || stat.isSymbolicLink())) {
      throw new Error("The untracked path must be a file in this checkout.");
    }
  }
  const result = await runGit(cwd, args, signal);
  if (result.truncated) return { patch: "", truncated: true, fingerprint: null };
  const patch = diff.kind === "file" && diff.side === "untracked" && result.code === 1 && result.stdout
    ? result.stdout
    : requireSuccess(result);
  return { patch, truncated: false, fingerprint: diffFingerprint(patch) };
}

async function readFileRevision(cwd: string, filePath: string, signal: AbortSignal): Promise<GitFileRevision> {
  const path = checkPath(filePath);
  const get = (...args: string[]) => runGit(cwd, ["--literal-pathspecs", ...args], signal);
  const head = await get("rev-parse", "--verify", "--quiet", "HEAD");
  const sha = head.code === 1 ? null : requireSuccess(head).trim();
  let baselinePath = path;
  const entryAt = async (name: string) => {
    if (sha === null) return "";
    return requireSuccess(await get("ls-tree", "-z", sha, "--", name));
  };
  let entry = await entryAt(path);
  if (!entry) {
    const ignored = await runGit(cwd, ["check-ignore", "-q", "--", "./" + path], signal);
    if (ignored.code === 0) return { kind: "ignored" };
    if (ignored.code !== 1) requireSuccess(ignored);
    if (sha !== null && requireSuccess(await get("ls-files", "--stage", "--", path))) {
      const renames = requireSuccess(await get("diff", ...DIFF_ARGS, "--cached", "--name-status", "-z",
        "--diff-filter=R", "--find-renames", sha, "--")).split("\0");
      for (let index = 0; index + 2 < renames.length; index += 3) {
        if (renames[index + 2] !== path) continue;
        baselinePath = renames[index + 1];
        entry = await entryAt(baselinePath);
        break;
      }
    }
  }
  if (!entry || sha === null) return { kind: "text", baseline: null, baselinePath, annotations: [], blameAvailable: true };
  const blob = /^100(?:644|755) blob ([a-f0-9]+)\t/.exec(entry)?.[1];
  if (!blob) return { kind: "unsupported" };
  const content = await get("cat-file", "blob", blob);
  if (content.truncated || content.stdout.includes("\0") || content.stdout.includes("\ufffd")) return { kind: "unsupported" };
  const baseline = requireSuccess(content);
  if (baseline === "") return { kind: "text", baseline, baselinePath, annotations: [], blameAvailable: true };
  const blame = await get("-c", "blame.ignoreRevsFile=", "blame", "--incremental", "--no-textconv", sha, "--", baselinePath);
  const blameAvailable = blame.code === 0 && !blame.truncated;
  return { kind: "text", baseline, baselinePath, annotations: blameAvailable ? parseGitBlame(blame.stdout) : [], blameAvailable };
}

async function gitDetail(cwd: string, detail: GitDetail, signal: AbortSignal): Promise<GitDetailResult> {
  const get = async (args: string[]) => requireSuccess(await runGit(cwd, args, signal));
  switch (detail.kind) {
    case "history": {
      const records = (await get(["log", "--all", "HEAD", "--date-order", "-z", "--format=" + LOG_FORMAT,
        "--max-count=" + (PAGE_SIZE + 1), "--skip=" + detail.page * PAGE_SIZE,
        ...(detail.query ? ["--fixed-strings", "--regexp-ignore-case", "--grep=" + detail.query] : []), "--"])).split("\0");
      const commits = [];
      for (let index = 0; index + 5 < records.length; index += 6) {
        const [sha, parents, author, date, refs, subject] = records.slice(index, index + 6);
        commits.push({ sha, parents, author, date, refs, subject });
      }
      return { history: { commits: commits.slice(0, PAGE_SIZE), more: commits.length > PAGE_SIZE } };
    }
    case "commit": {
      const [text, names] = await Promise.all([
        get(["show", "-s", "--format=fuller", detail.sha, "--"]),
        get(["show", "--format=", "--name-status", "-z", "--first-parent", "--diff-merges=first-parent", "--find-renames", detail.sha, "--"]),
      ]);
      const records = names.split("\0");
      const files = [];
      for (let index = 0; records[index] && index + 1 < records.length; index += 1) {
        const status = records[index];
        const from = records[++index];
        const rename = /^[RC]/.test(status);
        files.push({ status, path: rename ? records[++index] : from, previousPath: rename ? from : null });
        if (files.length >= MAX_FILES) break;
      }
      return { text, files };
    }
    case "refs": {
      const output = await get(["for-each-ref", "--count=2000", "--sort=refname", "--format=%(refname:short)%00%(refname)%00%(objectname)%00%(subject)",
        "refs/heads", "refs/remotes", "refs/tags"]);
      const refs = output.trimEnd().split("\n").filter(Boolean).map((line) => {
        const [name, fullName, sha, subject] = line.split("\0");
        return { name, fullName, sha, subject: subject ?? "" };
      });
      return { refs };
    }
    case "stashes": return { text: await get(["stash", "list", "--format=%gd%x09%cr%x09%gs"]) };
    case "worktrees": return { text: await get(["worktree", "list"]) };
    case "reflog": return { text: await get(["reflog", "-n", "200", "--date=iso", "--all"]) };
    case "graph": return { text: await get(["log", "--all", "--graph", "--oneline", "--decorate", "-n", "200", "--"]) };
    case "submodules": return { text: await get(["submodule", "status", "--recursive"]) };
    case "remotes": return { text: await get(["remote", "-v"]) };
  }
}

async function gitIgnoreAction(cwd: string, action: Extract<GitAction, { kind: "set-ignore" }>, signal: AbortSignal): Promise<GitResult> {
  const { directory, ignored } = action;
  const path = checkPath(action.path);
  validateGitignorePath(path);
  if (process.platform === "win32" && path.split("/").some((part) => part.includes("\\") || /[. ]$/.test(part))) {
    throw new Error("Expected a repository-relative path.");
  }
  const root = await realpath(cwd);
  const parentPath = posix.dirname(path);
  const parent = resolve(root, parentPath);
  const target = await lstat(resolve(root, path));
  if (relative(parent, await realpath(parent)) !== "" || (directory ? !target.isDirectory() : !target.isFile())) {
    throw new Error("Select a regular file or folder in this repository.");
  }
  const parentRoot = requireSuccess(await runGit(parent, ["rev-parse", "--show-toplevel"], signal)).replace(/\r?\n$/, "");
  if (relative(root, await realpath(parentRoot)) !== "") throw new Error("Open the nested repository to edit its ignore rules.");

  const isIgnored = async (entry: string) => {
    const result = await runGit(cwd, ["check-ignore", "-q", "--no-index", "--", "./" + entry], signal);
    return result.code === 1 ? false : requireSuccess(result) === "";
  };
  if (!directory && requireSuccess(await runGit(cwd, ["--literal-pathspecs", "ls-files", "-z", "--", path], signal))) {
    throw new Error("Git already tracks this file. Ignore rules apply to untracked files.");
  }
  const success = { code: 0, stdout: "", stderr: "", truncated: false };
  if (await isIgnored(path + (directory ? "/" : "")) === ignored) return success;
  if (parentPath !== "." && await isIgnored(parentPath + "/")) {
    throw new Error("Remove the parent folder from .gitignore first.");
  }

  const ignorePath = posix.join(parentPath, ".gitignore");
  const absolute = resolve(root, ignorePath);
  const existing = await lstat(absolute).catch((cause: NodeJS.ErrnoException) => {
    if (cause.code === "ENOENT") return null;
    throw cause;
  });
  if (existing && (!existing.isFile() || existing.size > 1024 * 1024)) {
    throw new Error("Expected a regular .gitignore file smaller than 1 MiB.");
  }
  const before = existing ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(absolute)) : "";
  const after = setGitignoreRule(before, posix.basename(path), directory, ignored);
  if (before === after) return success;
  const patch = createTwoFilesPatch(existing ? "a/" + ignorePath : "/dev/null", "b/" + ignorePath,
    before, after, "", "", { context: Infinity });
  return runGit(cwd, ["apply", "--whitespace=nowarn", "--"], signal, patch);
}

async function gitAction(cwd: string, action: GitAction, signal: AbortSignal) {
  if (action.kind === "set-ignore") return gitIgnoreAction(cwd, action, signal);
  if (action.kind === "command") {
    const { command, value, extra } = action;
    let args = gitCommandArgs(command, value, extra);
    if (command === "continue" || command === "abort" || command === "skip") {
      const operation = await gitOperation(cwd, signal);
      if (operation === null || operation === "bisect") throw new Error("There is no merge, rebase or sequencer operation in progress.");
      args = [operation, ...args];
    }
    return runGit(cwd, args, signal);
  }
  if (action.kind === "hunk") {
    const current = await readDiff(cwd, { kind: "file", path: action.path, previousPath: null, side: action.side, ignoreWhitespace: false }, signal);
    const split = splitGitPatch(current.patch);
    const hunk = split?.hunks[action.index];
    if (current.fingerprint !== action.fingerprint || split === null || hunk === undefined) {
      throw new Error("The patch changed. Refresh the diff and select the hunk again.");
    }
    return runGit(cwd, ["apply", "--cached", ...(action.side === "staged" ? ["--reverse"] : []), "--"], signal, split.header + hunk);
  }
  switch (action.kind) {
    case "stage-files":
    case "unstage-files": {
      const paths = [...new Set(action.files.flatMap((file) => gitPaths(file.path, file.previousPath)))];
      return runGit(
        cwd,
        action.kind === "stage-files"
          ? ["--literal-pathspecs", "add", "-A", "--", ...paths]
          : ["--literal-pathspecs", "reset", "--", ...paths],
        signal,
      );
    }
    case "commit-files": {
      if (!action.message.trim()) throw new Error("Commit message is required.");
      const paths = [...new Set(action.files.flatMap((file) => gitPaths(file.path, file.previousPath)))];
      const untracked = [...new Set(action.files.filter((file) => file.untracked).map((file) => file.path))];
      if (untracked.length > 0) {
        const added = await runGit(cwd, ["--literal-pathspecs", "add", "-N", "--", ...untracked], signal);
        if (added.code !== 0) return added;
      }
      const committed = await runGit(cwd, ["--literal-pathspecs", "commit", "--only", "-m", action.message, "--", ...paths], signal);
      if (committed.code !== 0 && untracked.length > 0) {
        await runGit(cwd, ["--literal-pathspecs", "reset", "--", ...untracked], signal).catch(() => {});
      }
      return committed;
    }
    case "stage": return runGit(cwd, ["--literal-pathspecs", "add", "-A", "--", ...gitPaths(action.path, action.previousPath)], signal);
    case "unstage": return runGit(cwd, ["--literal-pathspecs", "reset", "--", ...gitPaths(action.path, action.previousPath)], signal);
    case "discard": return runGit(cwd, ["--literal-pathspecs", "restore", "--worktree", "--", ...gitPaths(action.path, action.previousPath)], signal);
    case "ours":
    case "theirs": return runGit(cwd, ["--literal-pathspecs", "checkout", "--" + action.kind, "--", action.path], signal);
  }
}

type SharedWatch = { cwd: string; root: string; leases: Set<string>; ready: Promise<{ dispose(): Promise<void> }> };
const watches = new Map<string, { cwd: string; shared: SharedWatch; timer: ReturnType<typeof setTimeout> }>();
const sharedWatches = new Map<string, SharedWatch>();
const WATCH_TTL = 240_000;
async function stopWatch(id: string) {
  const watch = watches.get(id);
  if (!watch) return false;
  watches.delete(id); clearTimeout(watch.timer);
  watch.shared.leases.delete(id);
  if (!watch.shared.leases.size) {
    const key = JSON.stringify([watch.shared.cwd, watch.shared.root]);
    if (sharedWatches.get(key) === watch.shared) sharedWatches.delete(key);
    await (await watch.shared.ready).dispose();
  }
  return true;
}

export default experimental_defineHostEntry({
  experimental_signals: projectWatchSignals,
  dispose: async () => { await Promise.all([...watches.keys()].map(stopWatch)); },
  contract: gitHostContract,
  handlers: {
    project_search: ({ cwd, ...input }, { signal }) => searchLocalFiles(cwd, input, signal),
    project_index: ({ cwd, path, excludes, includes }, { signal }) => scanLocalTree(cwd, path, { excludes, includes, signal }),
    async project_watch_start({ cwd, path, watchId: requestedId }, context) {
      path = path === "." ? "" : path;
      const { directory } = await listProjectDirectory(cwd, path, context.signal);
      const existing = requestedId ? watches.get(requestedId) : undefined;
      if (existing && existing.cwd === cwd && existing.shared.root === path) {
        clearTimeout(existing.timer);
        existing.timer = setTimeout(() => { void stopWatch(requestedId!); }, WATCH_TTL);
        existing.timer.unref();
        return { watchId: requestedId! };
      }
      const key = JSON.stringify([cwd, path]);
      let shared = sharedWatches.get(key);
      if (!shared) {
        const leases = new Set<string>();
        const ready = context.experimental_watch({ rootPath: directory, debounceMs: 200 }, async (event) => {
          await Promise.all([...leases].map(watchId => context.experimental_emitSignal("projectWatch", {
            watchId, root: path, kind: event.kind,
            ...(event.kind === "changed" ? { paths: event.changes.map(change => change.path.replaceAll("\\", "/")) } : {}),
            ...(event.kind === "watch-error" ? { error: event.message } : {}),
          })));
        });
        shared = { cwd, root: path, leases, ready };
        sharedWatches.set(key, shared);
      }
      const watchId = randomUUID();
      shared.leases.add(watchId);
      const timer = setTimeout(() => { void stopWatch(watchId); }, WATCH_TTL);
      timer.unref();
      watches.set(watchId, { cwd, shared, timer });
      try { await shared.ready; } catch (error) {
        watches.delete(watchId); clearTimeout(timer); shared.leases.delete(watchId);
        if (!shared.leases.size && sharedWatches.get(key) === shared) sharedWatches.delete(key);
        throw error;
      }
      return { watchId };
    },
    async project_watch_stop({ cwd, watchId }) { return { stopped: watches.get(watchId)?.cwd === cwd && await stopWatch(watchId) }; },
    projectDirectory: ({ cwd, path }, { signal }) => listProjectDirectory(cwd, path, signal),
    async projectCopy({ cwd, from, to }, { signal }) {
      await copyProjectEntry(cwd, from, to, signal);
      return { ok: true as const };
    },
    async snapshot({ cwd }, { signal }) {
      if (!await repositoryRoot(cwd, signal)) {
        return { initialized: false, ...parseGitStatus(""), operation: null, remotes: [] };
      }
      const [status, operation, remotes] = await Promise.all([
        runGit(cwd, ["--no-optional-locks", "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all"], signal),
        gitOperation(cwd, signal),
        runGit(cwd, ["remote"], signal),
      ]);
      return { initialized: true, ...parseGitStatus(requireSuccess(status)), operation, remotes: requireSuccess(remotes).trimEnd().split(/\r?\n/).filter(Boolean) };
    },
    async tree({ cwd }, { signal }) {
      if (!await repositoryRoot(cwd, signal)) return [];
      const status = requireSuccess(await runGit(cwd, ["--no-optional-locks", "status", "--porcelain=v2", "-z",
        "--untracked-files=normal", "--ignored=matching"], signal));
      const entries: { path: string; status: GitTreeStatus }[] = [];
      const { files } = parseGitStatus(status, Infinity, (path) => {
        entries.push({ path: path.replace(/\/$/, ""), status: "ignored" });
      });
      for (const file of files) {
        if (file.index === "R" && file.previousPath !== null && posix.dirname(file.previousPath) !== posix.dirname(file.path)) {
          entries.push({ path: file.previousPath, status: "deleted" });
        }
      }
      return entries.concat(files.map((file) => ({
        path: file.path.replace(/\/$/, ""), status: treeStatus(file),
      })));
    },
    async fileRevision({ cwd, path }, { signal }) {
      if (!await repositoryRoot(cwd, signal)) return { kind: "outside" as const };
      return readFileRevision(cwd, path, signal);
    },
    async detail({ cwd, detail }, { signal }) {
      if (!await repositoryRoot(cwd, signal)) throw new Error("This folder is not a Git repository.");
      return gitDetail(cwd, detail, signal);
    },
    async diff({ cwd, diff }, { signal }) {
      if (!await repositoryRoot(cwd, signal)) throw new Error("This folder is not a Git repository.");
      return readDiff(cwd, diff, signal);
    },
    async action({ cwd, action }, { signal }) {
      if (!await repositoryRoot(cwd, signal) && !(action.kind === "command" && action.command === "init")) {
        throw new Error("Initialize a Git repository first.");
      }
      const result = await gitAction(cwd, action, signal);
      const output = [result.stdout.trimEnd(), result.stderr.trimEnd()].filter(Boolean).join("\n");
      return { exitCode: result.code, output: output.slice(-12000) || (result.truncated ? "Git output exceeded the display limit." : "") };
    },
  },
});
