import { posix } from "node:path";
import type { SftpSession } from "./sftp";
import type { TreeSnapshot, IndexEntry } from "./comparison-index-contract";

export type IndexOptions = {
  excludes?: string[];
  includes?: string[];
  maxEntries?: number;
  maxDepth?: number;
  maxSpiderDirs?: number;
  signal: AbortSignal;
  timeoutMs?: number;
  onDirectory?: (relDir: string, entries: readonly { name: string; kind: string; size: number; mtimeMs: number | null }[], complete: boolean) => void;
};

export type IncrementalScanResult =
  | { kind: "unchanged" }
  | {
    kind: "delta";
    changedEntries: IndexEntry[];
    refreshedDirs: Array<{
      relDir: string;
      entries: readonly { name: string; kind: string; size: number; mtimeMs: number | null }[];
      complete: boolean;
    }>;
  }
  | { kind: "full-required" };

let generation = 0;
const quote = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

function ruleState(path: string, options: Pick<IndexOptions, "excludes" | "includes">) {
  const contains = (rule: string, item: string) => item === rule || item.startsWith(rule + "/");
  const excludes = (options.excludes ?? []).map((p) => p.replace(/^\/+|\/+$/g, ""));
  const includes = (options.includes ?? []).map((p) => p.replace(/^\/+|\/+$/g, ""));
  const excluded = excludes.some((rule) => contains(rule, path));
  const included = includes.some((rule) => contains(rule, path));
  return {
    visible: !excluded || included,
    descend: !excluded || included || includes.some((rule) => rule.startsWith(path + "/")),
  };
}

function buildPruneExpr(searchRoot: string, options: Pick<IndexOptions, "excludes" | "includes">): string {
  const normalizedExcludes = (options.excludes ?? []).map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
  const normalizedIncludes = (options.includes ?? []).map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
  const prunePaths = normalizedExcludes.filter((rule) =>
    !/[*?[\]\\]/.test(rule) && !normalizedIncludes.some((inc) => inc === rule || inc.startsWith(rule + "/")),
  );
  return prunePaths.length > 0
    ? `\\( ${prunePaths.map((rule) => `-path ${quote(posix.join(searchRoot, rule))}`).join(" -o ")} \\) -prune -o `
    : "";
}

function buildFindCommand(searchRoot: string, depth: number, pruneExpr: string, extraFilter = ""): string {
  const filter = extraFilter ? `${extraFilter} ` : "";
  return `if find /dev/null -maxdepth 0 -printf '%B@' >/dev/null 2>&1; then FMT='%P\\0%y\\0%s\\0%T@\\0%B@\\0'; else FMT='%P\\0%y\\0%s\\0%T@\\0\\0'; fi; find ${quote(searchRoot)} -mindepth 1 -maxdepth ${depth + 1} ${pruneExpr}${filter}-printf "$FMT"`;
}

function parseFindOutput(
  stdout: string,
  options: Pick<IndexOptions, "excludes" | "includes" | "maxEntries" | "maxDepth">,
  check: () => void,
): { entries: IndexEntry[]; truncated: boolean } {
  const max = options.maxEntries ?? 100_000;
  const depth = options.maxDepth ?? 32;
  const parts = stdout ? stdout.slice(0, -1).split("\0") : [];
  if (parts.length === 0) return { entries: [], truncated: false };

  // Support both 5-field (with birth time) and legacy 4-field NUL outputs.
  const stride = parts.length % 5 === 0 && (parts[1] === "d" || parts[1] === "f" || parts[1] === "l" || parts.length % 4 !== 0)
    ? 5
    : parts.length % 4 === 0
      ? 4
      : 0;
  if (stride === 0) throw new Error("Unsupported find format");

  const entries: IndexEntry[] = [];
  let truncated = false;
  for (let i = 0; i < parts.length; i += stride) {
    check();
    const path = parts[i];
    const kind = parts[i + 1];
    const size = parts[i + 2];
    const time = parts[i + 3];
    const birth = stride === 5 ? parts[i + 4] : "";
    if (
      !path ||
      path.startsWith("/") ||
      path.split("/").some((p) => !p || p === "." || p === "..") ||
      !Number.isFinite(Number(size)) ||
      !Number.isFinite(Number(time))
    ) {
      throw new Error("Unsupported find format");
    }
    if (kind !== "d" && kind !== "f") continue;
    const state = ruleState(path, options);
    if (path.split("/").length > depth) {
      if (state.visible || state.descend) truncated = true;
      continue;
    }
    if (!state.visible) continue;
    if (entries.length >= max) {
      truncated = true;
      break;
    }
    const birthNum = birth !== "" ? Number(birth) : NaN;
    entries.push({
      path,
      kind: kind === "d" ? "dir" : "file",
      size: kind === "d" ? 0 : Number(size),
      mtimeMs: Math.round(Number(time) * 1000),
      ...(Number.isFinite(birthNum) && birthNum > 0 ? { ctimeMs: Math.round(birthNum * 1000) } : {}),
    });
  }
  return { entries, truncated };
}

/**
 * Fast incremental check over SSH using `find -newermt`.
 * Returns `unchanged` when no file or folder changed since `sinceMs`,
 * `delta` with modified entries + refreshed parent listings (to catch deletions),
 * or `full-required` when SSH `find` is unavailable (e.g. FTP) or too many folders changed.
 */
export async function scanRemoteChangesSince(
  session: SftpSession,
  root: string,
  sinceMs: number,
  options: IndexOptions,
): Promise<IncrementalScanResult> {
  const signal = options.signal;
  const depth = options.maxDepth ?? 32;
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const check = () => {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new Error("Index scan timed out");
  };
  const searchRoot = root.length > 1 ? root.replace(/\/+$/, "") : root;
  const pruneExpr = buildPruneExpr(searchRoot, options);
  // 2-second safety margin for 1s filesystem timestamp granularity.
  const sinceSec = Math.max(0, Math.floor(sinceMs / 1000) - 2);

  try {
    check();
    const command = buildFindCommand(searchRoot, depth, pruneExpr, `-newermt '@${sinceSec}'`);
    const [result, rootStat] = await Promise.all([
      session.exec(command, { signal, timeoutMs: options.timeoutMs ?? 30_000, maxOutputBytes: 32 * 1024 * 1024 }),
      session.stat(searchRoot).catch(() => null),
    ]);
    check();
    const validOutput = result.stdout.length === 0
      ? result.code === 0
      : result.stdout.endsWith("\0") && (result.code === 0 || result.code === 1);
    if (!validOutput) return { kind: "full-required" };

    const { entries: changedEntries, truncated } = parseFindOutput(result.stdout, options, check);
    if (truncated) return { kind: "full-required" };

    const dirsToRefresh = new Set<string>();
    if (rootStat?.mtimeMs != null && rootStat.mtimeMs >= sinceSec * 1000) {
      dirsToRefresh.add("");
    }
    for (const entry of changedEntries) {
      if (entry.kind === "dir") dirsToRefresh.add(entry.path);
    }

    if (changedEntries.length === 0 && dirsToRefresh.size === 0) {
      return { kind: "unchanged" };
    }
    if (dirsToRefresh.size > 50) {
      return { kind: "full-required" };
    }

    const refreshedDirs: Array<{
      relDir: string;
      entries: readonly { name: string; kind: string; size: number; mtimeMs: number | null }[];
      complete: boolean;
    }> = [];
    for (const relDir of dirsToRefresh) {
      check();
      const absDir = relDir ? posix.join(searchRoot, relDir) : searchRoot;
      try {
        const listing = await session.listDir(absDir);
        refreshedDirs.push({ relDir, entries: listing, complete: true });
      } catch {
        // Directory may have been deleted; parent refresh will remove it.
      }
    }

    return { kind: "delta", changedEntries, refreshedDirs };
  } catch {
    signal.throwIfAborted();
    return { kind: "full-required" };
  }
}

export async function scanRemoteTree(session: SftpSession, root: string, options: IndexOptions): Promise<TreeSnapshot> {
  const signal = options.signal;
  const max = options.maxEntries ?? 100_000;
  const depth = options.maxDepth ?? 32;
  const deadline = Date.now() + (options.timeoutMs ?? 30_000);
  const check = () => {
    signal.throwIfAborted();
    if (Date.now() > deadline) throw new Error("Index scan timed out");
  };
  const searchRoot = root.length > 1 ? root.replace(/\/+$/, "") : root;
  const pruneExpr = buildPruneExpr(searchRoot, options);
  let entries: IndexEntry[] = [];
  let truncated = false;

  try {
    check();
    const command = buildFindCommand(searchRoot, depth, pruneExpr);
    const result = await session.exec(command, { signal, timeoutMs: options.timeoutMs ?? 30_000, maxOutputBytes: 32 * 1024 * 1024 });
    check();
    const validOutput = result.stdout.length === 0
      ? result.code === 0
      : result.stdout.endsWith("\0") && (result.code === 0 || result.code === 1);
    if (!validOutput) throw new Error("Unsupported find format");
    ({ entries, truncated } = parseFindOutput(result.stdout, options, check));
  } catch (error) {
    signal.throwIfAborted();
    if (Date.now() > deadline) {
      return { root, generation: ++generation, entries: [], complete: false, truncated: true, error: String(error), scannedAt: Date.now() };
    }
    // SFTP / FTP spider fallback: crawl directories and optionally persist each directory level immediately.
    entries = [];
    truncated = false;
    let visitedDirs = 0;
    const maxSpiderDirs = options.maxSpiderDirs ?? Number.POSITIVE_INFINITY;
    const queue = [{ absolute: root, prefix: "", level: 0 }];
    while (queue.length) {
      check();
      if (visitedDirs >= maxSpiderDirs) {
        truncated = true;
        break;
      }
      visitedDirs += 1;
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
      try {
        listing = await Promise.race([session.listDir(item.absolute), interrupted]);
      } catch (listError) {
        if (item.level === 0 || signal.aborted || Date.now() > deadline) throw listError;
        continue;
      } finally {
        if (timer) clearTimeout(timer);
        if (abort) signal.removeEventListener("abort", abort);
      }
      check();
      options.onDirectory?.(item.prefix, listing, true);
      for (const entry of listing) {
        if (!entry.name || entry.name === "." || entry.name === ".." || entry.name.includes("/")) {
          throw new Error("Invalid SFTP entry name");
        }
        if (entry.kind !== "file" && entry.kind !== "dir") continue;
        const path = item.prefix ? `${item.prefix}/${entry.name}` : entry.name;
        const state = ruleState(path, options);
        if (!state.visible && !state.descend) continue;
        if (item.level + 1 > depth) {
          truncated = true;
          continue;
        }
        if (state.visible) {
          if (entries.length >= max) {
            truncated = true;
            queue.length = 0;
            break;
          }
          entries.push({ path, kind: entry.kind, size: entry.kind === "dir" ? 0 : entry.size, mtimeMs: entry.mtimeMs });
        }
        if (entry.kind === "dir" && state.descend) {
          queue.push({ absolute: posix.join(item.absolute, entry.name), prefix: path, level: item.level + 1 });
        }
      }
    }
  }
  return {
    root,
    generation: ++generation,
    entries,
    complete: !truncated,
    ...(truncated ? { truncated: true } : {}),
    scannedAt: Date.now(),
  };
}
