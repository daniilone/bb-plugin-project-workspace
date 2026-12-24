import { lstat, readdir, realpath } from "node:fs/promises";
import { join, relative, isAbsolute, sep } from "node:path";
import type { TreeSnapshot } from "./comparison-index-contract";

let generation = 0;

/** Scan regular files and directories without following symbolic links. Rules are relative paths. */
export async function scanLocalTree(rootCwd: string, relRoot: string, options: {
  excludes?: string[]; includes?: string[]; maxEntries?: number; maxDepth?: number; signal: AbortSignal;
}): Promise<TreeSnapshot> {
  const { signal } = options;
  signal.throwIfAborted();
  if (relRoot === ".") relRoot = "";
  if (relRoot && relRoot.split("/").some(p => !p || p === "." || p === ".." || p.includes("\0") || (process.platform === "win32" && (/[\\:]/.test(p) || /[. ]$/.test(p))))) {
    throw new Error("Expected a path relative to the project folder.");
  }
  const base = await realpath(rootCwd);
  const requested = join(base, ...relRoot.split("/").filter(Boolean));
  const root = await realpath(requested);
  const rel = relative(base, root);
  if (relative(requested, root) || rel === ".." || rel.startsWith(".." + sep) || isAbsolute(rel)) throw new Error("Linked folders cannot be opened in the project tree.");
  const entries: TreeSnapshot["entries"] = [];
  let truncated = false;
  const maxEntries = options.maxEntries ?? 100_000;
  const maxDepth = options.maxDepth ?? 32;
  const excludes = (options.excludes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const includes = (options.includes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const contains = (rule: string, p: string) => p === rule || p.startsWith(rule + "/");
  async function visit(dir: string, prefix: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    let dirents;
    try {
      dirents = await readdir(dir, { withFileTypes: true });
    } catch (error) {
      if (depth === 1) throw error;
      return;
    }
    const filesToStat: Array<{ name: string; path: string }> = [];
    const dirsToVisit: Array<{ name: string; path: string }> = [];
    for (const dirent of dirents) {
      signal.throwIfAborted();
      if (!dirent.isFile() && !dirent.isDirectory()) continue;
      const name = dirent.name;
      const path = prefix ? `${prefix}/${name}` : name;
      const excluded = excludes.some(rule => contains(rule, path));
      const included = includes.some(rule => contains(rule, path));
      const descendant = includes.some(rule => rule.startsWith(path + "/"));
      if (excluded && !included && !descendant) continue;
      if (dirent.isDirectory()) {
        if (!excluded || included) {
          if (entries.length >= maxEntries) { truncated = true; return; }
          entries.push({ path, kind: "dir", size: 0, mtimeMs: null });
        }
        if (depth >= maxDepth) { truncated = true; continue; }
        dirsToVisit.push({ name, path });
      } else if (!excluded || included) {
        filesToStat.push({ name, path });
      }
    }
    const batchSize = 64;
    for (let offset = 0; offset < filesToStat.length; offset += batchSize) {
      signal.throwIfAborted();
      const batch = filesToStat.slice(offset, offset + batchSize);
      const stats = await Promise.all(batch.map(async (item) => {
        try {
          const stat = await lstat(join(dir, item.name));
          return stat.isFile() ? { path: item.path, size: stat.size, mtimeMs: stat.mtimeMs } : null;
        } catch {
          return null;
        }
      }));
      for (const item of stats) {
        if (!item) continue;
        if (entries.length >= maxEntries) { truncated = true; return; }
        entries.push({ path: item.path, kind: "file", size: item.size, mtimeMs: item.mtimeMs });
      }
    }
    for (const sub of dirsToVisit) {
      await visit(join(dir, sub.name), sub.path, depth + 1);
      if (truncated && entries.length >= maxEntries) return;
    }
  }
  await visit(root, "", 1);
  return { root: relRoot, generation: ++generation, entries, complete: !truncated, ...(truncated ? { truncated: true } : {}), scannedAt: Date.now() };
}
