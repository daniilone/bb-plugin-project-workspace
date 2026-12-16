import { mkdtemp, mkdir, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { copyProjectEntry } from "../lib/project-copy";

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
