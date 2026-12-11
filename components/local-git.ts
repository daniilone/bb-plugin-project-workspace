import { useEffect, useMemo, useState } from "react";
import type { PromiseFsClient } from "isomorphic-git";
import { lookupLocalDirectory } from "./local-files";
import { baseName, parentRel } from "./utils";

export type LocalGitStatus = "modified" | "untracked" | "ignored";
const workdir = "/work";

function filesystemError(code: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function readOnlyFilesystem(root: FileSystemDirectoryHandle): PromiseFsClient {
  const directories = new Map<string, Promise<FileSystemDirectoryHandle | null>>();
  const directory = (path: string) => {
    if (path === workdir || path === `${workdir}/`) return Promise.resolve(root);
    if (!path.startsWith(`${workdir}/`) || path.split("/").includes("..")) return Promise.reject(filesystemError("ENOENT", path));
    let handle = directories.get(path);
    if (!handle) {
      handle = lookupLocalDirectory(root, path.slice(workdir.length + 1));
      directories.set(path, handle);
    }
    return handle;
  };
  const files = new Map<string, Promise<File>>();
  const file = (path: string) => {
    let result = files.get(path);
    if (!result) {
      result = (async () => {
        const folder = await directory(parentRel(path));
        if (folder === null) throw filesystemError("ENOENT", path);
        try {
          return await (await folder.getFileHandle(baseName(path))).getFile();
        } catch (cause) {
          if (cause instanceof DOMException && cause.name === "NotFoundError") throw filesystemError("ENOENT", path);
          if (cause instanceof DOMException && cause.name === "TypeMismatchError") throw filesystemError("EISDIR", path);
          throw cause;
        }
      })();
      files.set(path, result);
    }
    return result;
  };

  const stat = async (path: string) => {
    let info: File | null;
    try {
      info = await file(path);
    } catch (cause) {
      if (path !== workdir && (cause as { code?: string })?.code !== "EISDIR") throw cause;
      info = null;
    }
    const mtimeMs = info?.lastModified ?? 0;
    return {
      mode: info ? 0o100644 : 0o040755,
      size: info?.size ?? 0,
      mtimeMs,
      ctimeMs: mtimeMs,
      dev: 0, ino: 0, uid: 0, gid: 0,
      isFile: () => info !== null,
      isDirectory: () => info === null,
      isSymbolicLink: () => false,
    };
  };

  const rejectWrite = async () => { throw filesystemError("EROFS", workdir); };
  return {
    promises: {
      readFile: async (path: string, options?: string | { encoding?: string }) => {
        const info = await file(path);
        const encoding = typeof options === "string" ? options : options?.encoding;
        return encoding ? info.text() : new Uint8Array(await info.arrayBuffer());
      },
      readdir: async (path: string) => {
        const folder = await directory(path);
        if (folder === null) throw filesystemError("ENOENT", path);
        const names: string[] = [];
        for await (const name of folder.keys()) names.push(name);
        return names;
      },
      stat,
      lstat: stat,
      readlink: async (path: string) => { throw filesystemError("EINVAL", path); },
      writeFile: rejectWrite, mkdir: rejectWrite, rmdir: rejectWrite, unlink: rejectWrite, symlink: rejectWrite,
    },
  };
}

export async function readLocalGit(root: FileSystemDirectoryHandle, filepaths: readonly string[]): Promise<Map<string, LocalGitStatus>> {
  const result = new Map<string, LocalGitStatus>();
  if (filepaths.length === 0 || await lookupLocalDirectory(root, ".git") === null) return result;
  const git = await import("isomorphic-git");
  const fs = readOnlyFilesystem(root);
  const visible = new Set(filepaths);
  const matrix = await git.statusMatrix({ fs, dir: workdir, filepaths: [...visible], refresh: false, filter: (path) => visible.has(path) });
  for (const [path, head, working, index] of matrix) {
    visible.delete(path);
    if (head === 0 && index === 0 && working !== 0) result.set(path, "untracked");
    else if (working !== head || index !== head) result.set(path, "modified");
  }
  for (const path of visible) {
    if (await git.isIgnored({ fs, dir: workdir, filepath: path })) result.set(path, "ignored");
  }
  return result;
}

export function useLocalGit(
  root: FileSystemDirectoryHandle | null,
  rows: readonly { path: string; entry: { kind: "file" | "directory" } }[],
  refresh: number,
) {
  const filepaths = useMemo(() => rows.filter(({ entry, path }) => entry.kind === "file" && path !== ".git" && !path.startsWith(".git/")).map(({ path }) => path), [rows]);
  const [statuses, setStatuses] = useState<ReadonlyMap<string, LocalGitStatus>>(new Map());
  useEffect(() => {
    let active = true;
    if (root === null) setStatuses(new Map());
    else void readLocalGit(root, filepaths).then((result) => {
      if (active) setStatuses(result);
    }).catch(() => {
      if (active) setStatuses(new Map());
    });
    return () => { active = false; };
  }, [root, filepaths, refresh]);
  return statuses;
}
