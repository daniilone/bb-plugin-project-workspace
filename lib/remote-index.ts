import { posix } from "node:path";
import type { SftpSession } from "./sftp";
import type { TreeSnapshot, IndexEntry } from "./comparison-index-contract";

export type IndexOptions = { excludes?: string[]; includes?: string[]; maxEntries?: number; maxDepth?: number; signal: AbortSignal; timeoutMs?: number };
let generation = 0;
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";
function ruleState(path: string, options: IndexOptions) {
  const contains = (rule: string, item: string) => item === rule || item.startsWith(rule + "/");
  const excludes = (options.excludes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const includes = (options.includes ?? []).map(p => p.replace(/^\/+|\/+$/g, ""));
  const excluded = excludes.some(rule => contains(rule, path));
  const included = includes.some(rule => contains(rule, path));
  return { visible: !excluded || included, descend: !excluded || included || includes.some(rule => rule.startsWith(path + "/")) };
}
export async function scanRemoteTree(session: SftpSession, root: string, options: IndexOptions): Promise<TreeSnapshot> {
  const signal = options.signal;
  const max = options.maxEntries ?? 20_000, depth = options.maxDepth ?? 32;
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const check = () => { signal.throwIfAborted(); if (Date.now() > deadline) throw new Error("Index scan timed out"); };
  let entries: IndexEntry[] = [], truncated = false;
  try {
    check();
    const command = `find ${quote(root)} -mindepth 1 -maxdepth ${depth + 1} -printf '%P\\0%y\\0%s\\0%T@\\0'`;
    const result = await session.exec(command, { signal, timeoutMs: options.timeoutMs ?? 30_000, maxOutputBytes: 8 * 1024 * 1024 });
    check();
    if (result.code !== 0 || (result.stdout && !result.stdout.endsWith("\0"))) throw new Error("Unsupported find format");
    const parts = result.stdout ? result.stdout.slice(0, -1).split("\0") : [];
    if (parts.length % 4) throw new Error("Unsupported find format");
    for (let i = 0; i < parts.length; i += 4) {
      check();
      const [path, kind, size, time] = parts.slice(i, i + 4);
      if (!path || path.startsWith("/") || path.split("/").some(p => !p || p === "." || p === "..") || !Number.isFinite(Number(size)) || !Number.isFinite(Number(time))) throw new Error("Unsupported find format");
      if (kind !== "d" && kind !== "f") continue;
      const state = ruleState(path, options);
      if (path.split("/").length > depth) { if (state.visible || state.descend) truncated = true; continue; }
      if (!state.visible) continue;
      if (entries.length >= max) { truncated = true; break; }
      entries.push({ path, kind: kind === "d" ? "dir" : "file", size: Number(size), mtimeMs: Number(time) * 1000 });
    }
  } catch (error) {
    signal.throwIfAborted();
    if (Date.now() > deadline) return { root, generation: ++generation, entries: [], complete: false, truncated: true, error: String(error), scannedAt: Date.now() };
    entries = []; truncated = false;
    const queue = [{ absolute: root, prefix: "", level: 0 }];
    while (queue.length) {
      check();
      const item = queue.shift()!;
      let timer: ReturnType<typeof setTimeout> | undefined;
      let abort: (() => void) | undefined;
      const interrupted = new Promise<never>((_, reject) => {
        abort = () => reject(signal.reason ?? new Error("Index scan aborted"));
        signal.addEventListener("abort", abort, { once: true });
        if (signal.aborted) abort();
        timer = setTimeout(() => reject(new Error("Index scan timed out")), Math.max(0, deadline - Date.now()));
      });
      let listing: Awaited<ReturnType<SftpSession["listDir"]>>;
      try { listing = await Promise.race([session.listDir(item.absolute), interrupted]); }
      finally { if (timer) clearTimeout(timer); if (abort) signal.removeEventListener("abort", abort); }
      check();
      for (const entry of listing) {
        if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) throw new Error("Invalid SFTP entry name");
        if (entry.kind !== "file" && entry.kind !== "dir") continue;
        const path = item.prefix ? `${item.prefix}/${entry.name}` : entry.name;
        const state = ruleState(path, options);
        if (!state.visible && !state.descend) continue;
        if (item.level + 1 > depth) { truncated = true; continue; }
        if (state.visible) {
          if (entries.length >= max) { truncated = true; queue.length = 0; break; }
          entries.push({ path, kind: entry.kind, size: entry.size, mtimeMs: entry.mtimeMs });
        }
        if (entry.kind === "dir" && state.descend) queue.push({ absolute: posix.join(item.absolute, entry.name), prefix: path, level: item.level + 1 });
      }
    }
  }
  return { root, generation: ++generation, entries, complete: !truncated, ...(truncated ? { truncated: true } : {}), scannedAt: Date.now() };
}

export class RemoteIndexCache {
  private revision = 0;
  private cache = new Map<string, { mount: string; root: string; snapshot: TreeSnapshot; expires: number }>();
  constructor(private ttlMs = 45_000, private maxEntries = 64) {}
  private prune() {
    for (const [key, item] of this.cache) if (item.expires <= Date.now()) this.cache.delete(key);
    while (this.cache.size > this.maxEntries) this.cache.delete(this.cache.keys().next().value!);
  }
  clear() { this.revision++; this.cache.clear(); }
  invalidate(mount: string, paths?: string[]) {
    this.revision++;
    for (const [key, item] of this.cache) {
      if (item.mount !== mount) continue;
      const root = posix.normalize(item.root).replace(/^\.\/?$/, "").replace(/\/$/, "");
      if (!paths || paths.some(p => { const path = posix.normalize(p).replace(/^\.\/?$/, ""); return !root || !path || path === root || path.startsWith(root + "/") || root.startsWith(path + "/"); })) this.cache.delete(key);
    }
  }
  async get(mount: string, root: string, options: IndexOptions & { force?: boolean }, scan: () => Promise<TreeSnapshot>) {
    this.prune();
    const key = JSON.stringify([mount, root, options.excludes ?? [], options.includes ?? []]);
    const item = this.cache.get(key);
    if (!options.force && item && item.expires > Date.now()) return item.snapshot;
    const revision = this.revision;
    const snapshot = await scan();
    if (snapshot.complete && revision === this.revision) this.cache.set(key, { mount, root, snapshot, expires: Date.now() + this.ttlMs });
    this.prune();
    return snapshot;
  }
}
