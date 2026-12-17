import { mkdtemp, mkdir, writeFile, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { scanLocalTree } from "../lib/project-index";

let root = "";
afterEach(async () => { if (root) await rm(root, { recursive: true, force: true }); });
it("scans nested files and permits an included descendant of an excluded folder", async () => {
  root = await mkdtemp(join(tmpdir(), "project-index-"));
  await mkdir(join(root, "hidden", "nested"), { recursive: true });
  await writeFile(join(root, "hidden", "nested", "a b"), "hello");
  await writeFile(join(root, "hidden", "skip"), "x");
  await symlink(tmpdir(), join(root, "link"));
  const result = await scanLocalTree(root, "", { excludes: ["hidden"], includes: ["hidden/nested/a b"], signal: new AbortController().signal });
  expect(result.entries.map(e => e.path)).toEqual(["hidden/nested/a b"]);
  expect(result.complete).toBe(true);
  const limited = await scanLocalTree(root, "", { maxEntries: 1, signal: new AbortController().signal });
  expect(limited).toMatchObject({ complete: false, truncated: true });
  await expect(scanLocalTree(root, "link", { signal: new AbortController().signal })).rejects.toThrow();
});

it("scans the project root for empty and dot paths and rejects dot segments", async () => {
  root = await mkdtemp(join(tmpdir(), "project-index-"));
  await writeFile(join(root, "a"), "a");
  const options = { signal: new AbortController().signal };
  expect((await scanLocalTree(root, "", options)).entries.map(e => e.path)).toEqual(["a"]);
  expect((await scanLocalTree(root, ".", options)).entries.map(e => e.path)).toEqual(["a"]);
  await expect(scanLocalTree(root, "a/./b", options)).rejects.toThrow();
  await expect(scanLocalTree(root, "..", options)).rejects.toThrow();
});
