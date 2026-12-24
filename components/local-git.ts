import { useEffect, useMemo, useState } from "react";
import ignore from "ignore";
import { setGitignoreRule, validateGitignorePath } from "../lib/git-ignore";
import type { PromiseFsClient } from "isomorphic-git";
import { lookupLocalDirectory, type LocalFolderHandle } from "./local-files";
import { baseName, joinRel, parentRel } from "./utils";

export type LocalGitStatus = "modified" | "untracked" | "ignored";
const workdir = "/work";

function filesystemError(code: string, path: string) {
  return Object.assign(new Error(`${code}: ${path}`), { code });
}

function readOnlyFilesystem(root: LocalFolderHandle): PromiseFsClient {
  const directories = new Map<string, Promise<LocalFolderHandle | null>>();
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

export async function readLocalGit(
  root: LocalFolderHandle,
  filepaths: readonly string[],
  directoryPaths: readonly string[] = [],
): Promise<Map<string, LocalGitStatus>> {
  const result = new Map<string, LocalGitStatus>();
  if ((filepaths.length === 0 && directoryPaths.length === 0) || await lookupLocalDirectory(root, ".git") === null) return result;
  const git = await import("isomorphic-git");
  const fs = readOnlyFilesystem(root);
  const visible = new Set(filepaths);
  const matrix = visible.size === 0 ? []
    : await git.statusMatrix({ fs, dir: workdir, filepaths: [...visible], refresh: false, filter: (path) => visible.has(path) });
  for (const [path, head, working, index] of matrix) {
    visible.delete(path);
    if (head === 0 && index === 0 && working !== 0) result.set(path, "untracked");
    else if (working !== head || index !== head) result.set(path, "modified");
  }
  for (const path of visible) {
    if (await git.isIgnored({ fs, dir: workdir, filepath: path })) result.set(path, "ignored");
  }
  if (directoryPaths.length === 0) return result;
  const readRules = async (path: string) => {
    try {
      return await fs.promises.readFile(joinRel(workdir, path), "utf8") as string;
    } catch (cause) {
      if ((cause as { code?: string })?.code === "ENOENT") return "";
      throw cause;
    }
  };
  const rules = new Map<string, Promise<ReturnType<typeof ignore>>>();
  const rulesAt = (parent: string) => {
    let pending = rules.get(parent);
    if (!pending) {
      pending = Promise.all([
        parent === "" ? readRules(".git/info/exclude") : "",
        readRules(joinRel(parent, ".gitignore")),
      ]).then((patterns) => ignore().add(patterns.join("\n")));
      rules.set(parent, pending);
    }
    return pending;
  };
  const ignoredDirectories = new Map<string, Promise<boolean>>();
  const ignoresDirectory = (path: string): Promise<boolean> => {
    let pending = ignoredDirectories.get(path);
    if (!pending) {
      pending = (async () => {
        const parent = parentRel(path);
        if (parent !== "" && await ignoresDirectory(parent)) return true;
        const parts = path.split("/");
        let ignored = false;
        for (let index = 0; index < parts.length; index += 1) {
          const matcher = await rulesAt(parts.slice(0, index).join("/"));
          const match = matcher.test(parts.slice(index).join("/") + "/");
          if (match.ignored || match.unignored) ignored = match.ignored;
        }
        return ignored;
      })();
      ignoredDirectories.set(path, pending);
    }
    return pending;
  };
  for (const path of directoryPaths) {
    if (await ignoresDirectory(path)) result.set(path, "ignored");
  }
  return result;
}

export async function editLocalGitignore(root: LocalFolderHandle, path: string, directory: boolean, ignored: boolean) {
  validateGitignorePath(path);
  const parentPath = parentRel(path);
  const statuses = await readLocalGit(root, directory ? [] : [path], directory ? [parentPath, path].filter(Boolean) : [parentPath].filter(Boolean));
  if (statuses.get(parentPath) === "ignored") throw new Error("Remove the parent folder from .gitignore first.");
  if ((statuses.get(path) === "ignored") === ignored) return;
  if (!directory && ignored && statuses.get(path) !== "untracked") {
    throw new Error("Git already tracks this file. Ignore rules apply to untracked files.");
  }
  const parent = await lookupLocalDirectory(root, parentPath);
  if (parent === null) throw new Error("The folder is no longer available.");
  const handle = await parent.getFileHandle(".gitignore", { create: true });
  const file = await handle.getFile();
  if (file.size > 1024 * 1024) throw new Error("Expected a .gitignore file smaller than 1 MiB.");
  const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await file.arrayBuffer());
  const after = setGitignoreRule(before, baseName(path), directory, ignored);
  await new Blob([after]).stream().pipeTo(await handle.createWritable());
}

export function useLocalGit(
  root: LocalFolderHandle | null,
  rows: readonly { path: string; entry: { kind: "file" | "directory" } }[],
  directory: string,
  refresh: number,
) {
  const paths = useMemo(() => {
    const files: string[] = [];
    const directories: string[] = [];
    for (const { path, entry } of rows) {
      const repositoryPath = joinRel(directory, path);
      if (repositoryPath === ".git" || repositoryPath.startsWith(".git/")) continue;
      (entry.kind === "file" ? files : directories).push(repositoryPath);
    }
    return { files, directories };
  }, [directory, rows]);
  const [result, setResult] = useState<{ root: LocalFolderHandle; statuses: ReadonlyMap<string, LocalGitStatus> }>();
  useEffect(() => {
    if (root === null) return;
    let active = true;
    void lookupLocalDirectory(root, ".git").then(async (gitDirectory) => {
      if (!active) return;
      if (gitDirectory === null) setResult(undefined);
      else {
        const statuses = await readLocalGit(root, paths.files, paths.directories);
        if (active) setResult({ root, statuses });
      }
    }).catch(() => {
      if (active) setResult(undefined);
    });
    return () => { active = false; };
  }, [root, paths, refresh]);
  const current = result?.root === root ? result : undefined;
  return { initialized: current !== undefined, statuses: current?.statuses ?? new Map<string, LocalGitStatus>() };
}
