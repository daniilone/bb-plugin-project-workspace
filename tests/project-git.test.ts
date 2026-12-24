import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { experimental_createHostEntryHarness } from "@get-bb/plugin-sdk/testing/host";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import host from "../host";
import { splitGitPatch } from "../lib/git-patch";
import { gitLineChanges, gitTreeIndex } from "../components/git-file-data";

describe("Git on the checkout host", () => {
  let cwd: string;
  const createHarness = () => experimental_createHostEntryHarness(host);
  let harness: ReturnType<typeof createHarness>;

  const git = (...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  const write = (path: string, value: string) => writeFile(join(cwd, path), value);
  const action = (action: Parameters<typeof host.handlers.action>[0]["action"]) => harness.experimental_call("action", { cwd, action });
  const snapshot = () => harness.experimental_call("snapshot", { cwd });

  beforeEach(async () => {
    cwd = await mkdtemp(join(tmpdir(), "project-workspace-git-"));
    harness = createHarness();
  });

  afterEach(async () => {
    await harness.experimental_dispose();
    await rm(cwd, { force: true, recursive: true });
  });

  async function init() {
    expect(await action({ kind: "command", command: "init" })).toMatchObject({ exitCode: 0 });
    git("config", "user.name", "Workspace Test");
    git("config", "user.email", "workspace@example.invalid");
    git("config", "commit.gpgsign", "false");
    git("config", "core.autocrlf", "false");
  }

  it("initializes, stages and unstages an unborn branch, and reads history and a renamed path", async () => {
    expect(await snapshot()).toMatchObject({ initialized: false });
    await init();
    await write("a space.txt", "original\n");
    expect(await snapshot()).toMatchObject({ initialized: true, head: null, files: [{ path: "a space.txt", untracked: true }] });
    const newDiff = await harness.experimental_call("diff", {
      cwd, diff: { kind: "file", side: "untracked", path: "a space.txt", previousPath: null, ignoreWhitespace: false },
    });
    expect(newDiff.patch).toContain("+original");
    expect(await action({ kind: "stage", path: "a space.txt", previousPath: null })).toMatchObject({ exitCode: 0 });
    expect(await action({ kind: "command", command: "unstage-all" })).toMatchObject({ exitCode: 0 });
    expect((await snapshot()).files[0].untracked).toBe(true);
    expect(await action({ kind: "command", command: "stage-all" })).toMatchObject({ exitCode: 0 });
    expect(await action({ kind: "command", command: "commit", value: "Initial commit\n\nSecond paragraph" })).toMatchObject({ exitCode: 0 });
    await rename(join(cwd, "a space.txt"), join(cwd, "new name.txt"));
    expect(await action({ kind: "command", command: "stage-all" })).toMatchObject({ exitCode: 0 });
    expect((await snapshot()).files).toEqual([{ path: "new name.txt", previousPath: "a space.txt", index: "R", working: ".", conflict: false, untracked: false }]);
    expect(await action({ kind: "command", command: "commit", value: "Rename" })).toMatchObject({ exitCode: 0 });
    const sha = git("rev-parse", "HEAD");
    const detail = await harness.experimental_call("detail", { cwd, detail: { kind: "commit", sha } });
    expect(detail.files).toEqual([{ status: "R100", path: "new name.txt", previousPath: "a space.txt" }]);
    const history = await harness.experimental_call("detail", { cwd, detail: { kind: "history", page: 0, query: "" } });
    expect(history.history?.commits.map(({ subject }) => subject)).toEqual(["Rename", "Initial commit"]);
  });

  it("reads collapsed folders, Git blame, renames and working-copy line changes", async () => {
    await init();
    await mkdir(join(cwd, "src"));
    await mkdir(join(cwd, "new"));
    await mkdir(join(cwd, "cache"));
    await write(".gitignore", "cache/\n");
    await write("src/file.txt", "first\nold second\nold third\nlast\n");
    git("add", ".");
    git("commit", "-m", "Original lines");
    const sha = git("rev-parse", "HEAD");
    await rename(join(cwd, "src/file.txt"), join(cwd, "src/renamed.txt"));
    git("add", "-A");
    const text = "first\nnew second\nnew third\nlast\n";
    await write("src/renamed.txt", text);
    await write("new/file.txt", "untracked\n");
    await write("cache/output", "ignored\n");

    const lookup = gitTreeIndex(await harness.experimental_call("tree", { cwd }));
    expect(lookup("src")).toBe("renamed");
    expect(lookup("src/renamed.txt")).toBe("renamed");
    expect(lookup("new/file.txt")).toBe("untracked");
    expect(lookup("cache/output")).toBe("ignored");

    const revision = await harness.experimental_call("fileRevision", { cwd, path: "src/renamed.txt" });
    expect(revision).toMatchObject({
      kind: "text", baselinePath: "src/file.txt", blameAvailable: true,
      annotations: [{ start: 1, count: 4, sha, author: "Workspace Test", subject: "Original lines" }],
    });
    if (revision.kind !== "text") throw new Error("Expected a text revision");
    const model = gitLineChanges(revision.baseline ?? "", text, revision.annotations);
    expect(model?.changes).toEqual([{
      kind: "modified", start: 2, end: 3, before: "old second\nold third\n", after: "new second\nnew third\n",
    }]);
    expect([...model!.authors.keys()]).toEqual([1, 4]);
    expect(gitLineChanges("first\nlast\n", "first\n", [])?.changes[0]).toMatchObject({ kind: "deleted", start: 2 });
    expect(await harness.experimental_call("fileRevision", { cwd, path: "new/file.txt" })).toMatchObject({ kind: "text", baseline: null });
    expect(await harness.experimental_call("fileRevision", { cwd, path: "cache/output" })).toEqual({ kind: "ignored" });
  });

  it("changes ignore rules for individual files and folders without widening their scope", async () => {
    await init();
    await mkdir(join(cwd, "nested space"));
    await mkdir(join(cwd, "nested space/cache"));
    await write("nested space/keep[1].log", "one");
    await write("nested space/keep1.log", "two");
    await write("nested space/cache/output", "three");
    const toggle = (path: string, directory: boolean, ignored: boolean) => action({ kind: "set-ignore", path, directory, ignored });
    const check = async (path: string) => gitTreeIndex(await harness.experimental_call("tree", { cwd }))(path);

    expect(await toggle("nested space/keep[1].log", false, true)).toMatchObject({ exitCode: 0 });
    expect(await check("nested space/keep[1].log")).toBe("ignored");
    expect(await check("nested space/keep1.log")).toBe("untracked");
    expect(await toggle("nested space/keep[1].log", false, true)).toMatchObject({ exitCode: 0 });
    expect(await readFile(join(cwd, "nested space/.gitignore"), "utf8")).toBe("/keep\\[1\\].log\n");

    await write("nested space/.gitignore", "*.log\r\n");
    expect(await toggle("nested space/keep[1].log", false, false)).toMatchObject({ exitCode: 0 });
    expect(await check("nested space/keep[1].log")).toBe("untracked");
    expect(await check("nested space/keep1.log")).toBe("ignored");
    expect(await readFile(join(cwd, "nested space/.gitignore"), "utf8")).toBe("*.log\r\n!/keep\\[1\\].log\r\n");

    expect(await toggle("nested space/cache", true, true)).toMatchObject({ exitCode: 0 });
    expect(await check("nested space/cache/output")).toBe("ignored");
    await expect(toggle("nested space/cache/output", false, false)).rejects.toThrow("parent folder");
    expect(await toggle("nested space/cache", true, false)).toMatchObject({ exitCode: 0 });
    expect(await check("nested space/cache/output")).toBe("untracked");

    git("add", "--", "nested space/keep[1].log");
    await expect(toggle("nested space/keep[1].log", false, true)).rejects.toThrow("already tracks");
  });

  it("stages one hunk, rejects stale patches and unstages the same hunk", async () => {
    await init();
    const lines = Array.from({ length: 30 }, (_, index) => "Line " + index);
    await write("hunks.txt", lines.join("\n") + "\n");
    git("add", "hunks.txt");
    git("commit", "-m", "Original");
    lines[1] = "First edit";
    lines[25] = "Second edit";
    await write("hunks.txt", lines.join("\n") + "\n");
    const diff = (side: "working" | "staged") => harness.experimental_call("diff", {
      cwd, diff: { kind: "file", side, path: "hunks.txt", previousPath: null, ignoreWhitespace: false },
    });
    const working = await diff("working");
    expect(splitGitPatch(working.patch)?.hunks).toHaveLength(2);
    const stage = { kind: "hunk", side: "working", path: "hunks.txt", index: 0, fingerprint: working.fingerprint! } as const;
    expect(await action(stage)).toMatchObject({ exitCode: 0 });
    await expect(action(stage)).rejects.toThrow("The patch changed");
    const staged = await diff("staged");
    expect(staged.patch).toContain("+First edit");
    expect(staged.patch).not.toContain("+Second edit");
    expect(await action({ ...stage, side: "staged", fingerprint: staged.fingerprint! })).toMatchObject({ exitCode: 0 });
    expect((await diff("staged")).patch).toBe("");
  });

  it("switches branches, resolves a merge and manages tags and stashes", async () => {
    await init();
    await write("merge.txt", "common\n");
    git("add", "merge.txt");
    git("commit", "-m", "Common");
    const main = git("branch", "--show-current");
    expect(await action({ kind: "command", command: "branch", value: "topic" })).toMatchObject({ exitCode: 0 });
    await write("merge.txt", "topic\n");
    git("commit", "-am", "Topic");
    expect(await action({ kind: "command", command: "switch", value: main })).toMatchObject({ exitCode: 0 });
    await write("merge.txt", "main\n");
    git("commit", "-am", "Main");
    expect(await action({ kind: "command", command: "merge", value: "topic" })).toMatchObject({ exitCode: 1 });
    expect(await snapshot()).toMatchObject({ operation: "merge", files: [{ path: "merge.txt", conflict: true }] });
    const file = { path: "merge.txt", previousPath: null };
    expect(await action({ kind: "ours", ...file })).toMatchObject({ exitCode: 0 });
    expect(await action({ kind: "stage", ...file })).toMatchObject({ exitCode: 0 });
    expect(await action({ kind: "command", command: "continue" })).toMatchObject({ exitCode: 0 });
    expect(await snapshot()).toMatchObject({ operation: null, files: [] });
    expect(await action({ kind: "command", command: "tag-annotated", value: "v1", extra: "First release" })).toMatchObject({ exitCode: 0 });
    const refs = await harness.experimental_call("detail", { cwd, detail: { kind: "refs" } });
    expect(refs.refs?.map(({ fullName }) => fullName)).toContain("refs/tags/v1");
    await write("new.txt", "stash me\n");
    expect(await action({ kind: "command", command: "stash", value: "Save untracked" })).toMatchObject({ exitCode: 0 });
    expect(await snapshot()).toMatchObject({ files: [] });
    expect(await action({ kind: "command", command: "stash-pop", value: "stash@{0}" })).toMatchObject({ exitCode: 0 });
    expect(await snapshot()).toMatchObject({ files: [{ path: "new.txt", untracked: true }] });
  });

  it("commits only selected files (including untracked and deleted) without committing other staged changes", async () => {
    await init();
    await write("keep-staged.txt", "base\n");
    await write("edit-me.txt", "before\n");
    await write("delete-me.txt", "gone\n");
    git("add", ".");
    git("commit", "-m", "Base");

    await write("keep-staged.txt", "staged-change\n");
    git("add", "keep-staged.txt");
    await write("edit-me.txt", "after\n");
    await write("new-selected.txt", "brand new\n");
    await rm(join(cwd, "delete-me.txt"));

    expect(await action({
      kind: "commit-files",
      message: "Commit selected subset",
      files: [
        { path: "edit-me.txt", previousPath: null, untracked: false },
        { path: "new-selected.txt", previousPath: null, untracked: true },
        { path: "delete-me.txt", previousPath: null, untracked: false },
      ],
    })).toMatchObject({ exitCode: 0 });

    const headFiles = git("show", "--name-status", "--format=", "HEAD").split(/\r?\n/).sort();
    expect(headFiles).toEqual(["A\tnew-selected.txt", "D\tdelete-me.txt", "M\tedit-me.txt"]);
    const remaining = await snapshot();
    expect(remaining.files).toEqual([
      { path: "keep-staged.txt", previousPath: null, index: "M", working: ".", conflict: false, untracked: false },
    ]);

    expect(await action({
      kind: "unstage-files",
      files: [{ path: "keep-staged.txt", previousPath: null }],
    })).toMatchObject({ exitCode: 0 });
    expect((await snapshot()).files).toEqual([
      { path: "keep-staged.txt", previousPath: null, index: ".", working: "M", conflict: false, untracked: false },
    ]);

    expect(await action({
      kind: "stage-files",
      files: [{ path: "keep-staged.txt", previousPath: null }],
    })).toMatchObject({ exitCode: 0 });
    expect((await snapshot()).files).toEqual([
      { path: "keep-staged.txt", previousPath: null, index: "M", working: ".", conflict: false, untracked: false },
    ]);
  });

  it("refuses to operate on an enclosing repository and validates command fields", async () => {
    await init();
    const child = join(cwd, "child");
    await mkdir(child);
    await expect(harness.experimental_call("snapshot", { cwd: child })).rejects.toThrow("inside another repository");
    await expect(action({ kind: "command", command: "switch", value: "--discard-changes" })).rejects.toThrow("Invalid local branch");
  });
});
