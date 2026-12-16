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
