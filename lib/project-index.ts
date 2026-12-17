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
  const excludes = (options.excludes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const includes = (options.includes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const contains = (rule: string, p: string) => p === rule || p.startsWith(rule + "/");
  async function visit(dir: string, prefix: string, depth: number): Promise<void> {
    signal.throwIfAborted();
    for (const name of await readdir(dir)) {
      signal.throwIfAborted();
      const path = prefix ? `${prefix}/${name}` : name;
      const excluded = excludes.some(rule => contains(rule, path));
      const included = includes.some(rule => contains(rule, path));
      const descendant = includes.some(rule => rule.startsWith(path + "/"));
      if (excluded && !included && !descendant) continue;
      const stat = await lstat(join(dir, name));
      if (!stat.isFile() && !stat.isDirectory()) continue;
      if (!excluded || included) {
        if (entries.length >= (options.maxEntries ?? 20000)) { truncated = true; return; }
        entries.push({ path, kind: stat.isDirectory() ? "dir" : "file", size: stat.size, mtimeMs: stat.mtimeMs });
      }
      if (stat.isDirectory()) {
        if (depth >= (options.maxDepth ?? 32)) { truncated = true; continue; }
        await visit(join(dir, name), path, depth + 1);
        if (truncated && entries.length >= (options.maxEntries ?? 20000)) return;
      }
    }
  }
  await visit(root, "", 1);
  return { root: relRoot, generation: ++generation, entries, complete: !truncated, ...(truncated ? { truncated: true } : {}), scannedAt: Date.now() };
}
