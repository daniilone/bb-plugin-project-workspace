import { execFileSync } from "node:child_process";
import { File } from "node:buffer";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { readLocalGit } from "../components/local-git";

function folder(path: string): FileSystemDirectoryHandle {
  const metadata = async (name: string) => {
    try { return await stat(join(path, name)); }
    catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") throw new DOMException("File does not exist", "NotFoundError");
      throw cause;
    }
  };
  return {
    async getDirectoryHandle(name: string) {
      if (!(await metadata(name)).isDirectory()) throw new DOMException("Not a folder", "TypeMismatchError");
      return folder(join(path, name));
    },
    async getFileHandle(name: string) {
      const info = await metadata(name);
      if (!info.isFile()) throw new DOMException("Not a file", "TypeMismatchError");
      return { getFile: async () => new File([await readFile(join(path, name))], name, { lastModified: info.mtimeMs }) };
    },
    async *keys() { yield* await readdir(path); },
  } as unknown as FileSystemDirectoryHandle;
}

describe("local Git colors", () => {
  it("distinguishes staged and unstaged changes, untracked files and nested ignores", async () => {
    const root = await mkdtemp(join(tmpdir(), "sshfs-git-"));
    const git = (...args: string[]) => execFileSync("git", ["-C", root, ...args], { stdio: "ignore" });
    try {
      git("init");
      await mkdir(join(root, "src"));
      await writeFile(join(root, "src/.gitignore"), "*.log\ntracked.txt\n");
      await writeFile(join(root, "src/tracked.txt"), "old");
      await writeFile(join(root, "clean.txt"), "old");
      await writeFile(join(root, "staged.txt"), "old");
      git("add", ".");
      git("add", "-f", "src/tracked.txt");
      git("-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "Initial files");
      await writeFile(join(root, "src/tracked.txt"), "modified");
      await writeFile(join(root, "staged.txt"), "new version");
      git("add", "staged.txt");
      await writeFile(join(root, "src/new.txt"), "new");
      await writeFile(join(root, "src/ignored.log"), "ignored");

      const status = await readLocalGit(folder(root), ["src/new.txt", "src/tracked.txt", "src/ignored.log", "clean.txt", "staged.txt"]);
      expect(Object.fromEntries(status)).toEqual({
        "src/new.txt": "untracked",
        "src/tracked.txt": "modified",
        "src/ignored.log": "ignored",
        "staged.txt": "modified",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
