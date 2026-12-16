import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyProjectEntry, listProjectDirectory } from "../lib/project-fs";

describe("copyProjectEntry", () => {
  let temp: string;
  let root: string;
  const signal = () => new AbortController().signal;

  beforeEach(async () => {
    temp = await mkdtemp(join(tmpdir(), "project-copy-"));
    root = join(temp, "project");
    await mkdir(join(root, "source", "empty"), { recursive: true });
    await mkdir(join(root, "target"));
    await writeFile(join(root, "source", "data.bin"), Buffer.from([0, 255, 10]));
  });

  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });

  it("lists hidden entries one folder at a time and confines browsing to the project", async () => {
    await mkdir(join(root, ".config"));
    await writeFile(join(root, ".gitignore"), "");
    await writeFile(join(root, ".config", ".settings"), "");
    await mkdir(join(root, "source", ".git"));
    await writeFile(join(root, "target", ".git"), "gitdir: ../source/.git/worktrees/target\n");
    await symlink(temp, join(root, ".linked"), "junction");

    expect((await listProjectDirectory(root, "", signal())).entries).toEqual(expect.arrayContaining([
      { name: ".config", kind: "directory" },
      { name: ".gitignore", kind: "file", size: 0 },
      { name: "source", kind: "directory", gitRepository: true },
      { name: "target", kind: "directory", gitRepository: true },
    ]));
    expect((await listProjectDirectory(root, ".config", signal())).entries).toEqual([
      { name: ".settings", kind: "file", size: 0 },
    ]);
    expect((await listProjectDirectory(root, "source", signal())).entries).toContainEqual({
      name: "data.bin", kind: "file", size: 3,
    });
    await expect(listProjectDirectory(root, "..", signal())).rejects.toThrow("relative to");
    await expect(listProjectDirectory(root, ".linked", signal())).rejects.toThrow("Linked folders");
  });

  it("copies binary files and empty folders without changing the source", async () => {
    await copyProjectEntry(root, "source", "target/source", signal());
    expect(await readdir(join(root, "target", "source"))).toEqual(["data.bin", "empty"]);
    expect(await readdir(join(root, "target", "source", "empty"))).toEqual([]);
    const bytes = Buffer.from([0, 255, 10]);
    expect(await readFile(join(root, "target", "source", "data.bin"))).toEqual(bytes);
    expect(await readFile(join(root, "source", "data.bin"))).toEqual(bytes);
  });

  it("rejects collisions and recursive destinations without changing either folder", async () => {
    await writeFile(join(root, "target", "data.bin"), "existing");
    await expect(copyProjectEntry(root, "source/data.bin", "target/data.bin", signal())).rejects.toMatchObject({ code: "EEXIST" });
    await expect(copyProjectEntry(root, "source", "target", signal())).rejects.toMatchObject({ code: "EEXIST" });
    await expect(copyProjectEntry(root, "source", "source/empty/copy", signal())).rejects.toThrow("outside the item");
    expect(await readFile(join(root, "target", "data.bin"), "utf8")).toBe("existing");
    expect(await readdir(join(root, "source", "empty"))).toEqual([]);
  });

  it("rejects traversal and linked folders and cleans up interrupted tree copies", async () => {
    const outside = join(temp, "outside");
    await mkdir(outside);
    await symlink(outside, join(root, "source", "link"), "junction");
    await expect(copyProjectEntry(root, "source", "../outside/copied", signal())).rejects.toThrow("relative to");
    await expect(copyProjectEntry(root, "source/data.bin", "source/link/data.bin", signal())).rejects.toThrow("Linked folders");
    await expect(copyProjectEntry(root, "source", "target/copy", signal())).rejects.toThrow("Only regular files and folders");
    expect(await readdir(outside)).toEqual([]);
    expect(await readdir(join(root, "target"))).toEqual([]);
    expect(await readdir(join(root, "source"))).toEqual(["data.bin", "empty", "link"]);
  });
});
