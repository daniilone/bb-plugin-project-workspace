import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, realpath, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";

function isWithin(parent: string, child: string) {
  const path = relative(parent, child);
  return path !== ".." && !path.startsWith(".." + sep) && !isAbsolute(path);
}

function resolveEntry(root: string, path: string) {
  const parts = path.split("/");
  if (parts.some((part) => !part || part === "." || part === ".." ||
    part.includes("\0") || (process.platform === "win32" && (/[\\:]/.test(part) || /[. ]$/.test(part))))) {
    throw new Error("Expected a path relative to the project folder.");
  }
  return join(root, ...parts);
}

export async function listProjectDirectory(cwd: string, path: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const root = await realpath(cwd);
  const requested = path === "" ? root : resolveEntry(root, path);
  const directory = await realpath(requested);
  if (relative(requested, directory) !== "") {
    throw new Error("Linked folders cannot be opened in the project tree.");
  }
  const listing = await readdir(directory, { withFileTypes: true });
  const entries: Array<{ name: string; kind: "directory" | "file"; size?: number; gitRepository?: boolean }> = [];
  const batchSize = 32;
  for (let offset = 0; offset < listing.length; offset += batchSize) {
    signal.throwIfAborted();
    const batch = await Promise.all(listing.slice(offset, offset + batchSize).map(async (entry) => {
      if (entry.isDirectory()) {
        const marker = await lstat(join(directory, entry.name, ".git")).catch(() => null);
        return {
          name: entry.name, kind: "directory" as const,
          ...(marker?.isDirectory() || marker?.isFile() ? { gitRepository: true } : {}),
        };
      }
      if (!entry.isFile()) return null;
      let stat;
      try {
        stat = await lstat(join(directory, entry.name));
      } catch (cause) {
        if ((cause as NodeJS.ErrnoException).code === "ENOENT") return null;
        return { name: entry.name, kind: "file" as const };
      }
      return stat.isFile() ? { name: entry.name, kind: "file" as const, size: stat.size } : null;
    }));
    for (const entry of batch) {
      if (entry !== null) entries.push(entry);
    }
  }
  signal.throwIfAborted();
  return { directory, entries };
}

async function copyEntry(source: string, target: string, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  const stat = await lstat(source);
  if (stat.isFile()) {
    await copyFile(source, target, constants.COPYFILE_EXCL);
    return;
  }
  if (!stat.isDirectory()) throw new Error("Only regular files and folders can be copied.");

  await mkdir(target);
  try {
    for (const name of await readdir(source)) {
      await copyEntry(join(source, name), join(target, name), signal);
    }
  } catch (cause) {
    await rm(target, { recursive: true, force: true });
    throw cause;
  }
}

export async function copyProjectEntry(cwd: string, from: string, to: string, signal: AbortSignal) {
  const root = await realpath(cwd);
  const source = resolveEntry(root, from);
  const target = resolveEntry(root, to);
  const [sourceParent, targetParent] = await Promise.all([realpath(dirname(source)), realpath(dirname(target))]);
  if (relative(dirname(source), sourceParent) !== "" || relative(dirname(target), targetParent) !== "" ||
    !isWithin(root, sourceParent) || !isWithin(root, targetParent)) {
    throw new Error("Linked folders cannot be used for project file operations.");
  }
  if (isWithin(source, target)) throw new Error("Choose a destination outside the item being copied.");
  await copyEntry(source, target, signal);
}
