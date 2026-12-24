import type Database from "better-sqlite3";
import type { IndexEntry, TreeSnapshot } from "./comparison-index-contract";

export const REMOTE_INDEX_MIGRATIONS: string[] = [
  `CREATE TABLE IF NOT EXISTS remote_index_entries (
    mount TEXT NOT NULL,
    path TEXT NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('file', 'dir')),
    size INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER,
    modified_at INTEGER,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (mount, path)
  );
  CREATE INDEX IF NOT EXISTS idx_remote_index_entries_mount_modified
    ON remote_index_entries (mount, modified_at);
  CREATE TABLE IF NOT EXISTS remote_index_scopes (
    mount TEXT NOT NULL,
    scope_path TEXT NOT NULL,
    complete INTEGER NOT NULL DEFAULT 0,
    max_modified_at INTEGER,
    indexed_at INTEGER NOT NULL,
    PRIMARY KEY (mount, scope_path)
  );`,
];

export interface RemoteScopeRecord {
  scopePath: string;
  complete: boolean;
  maxModifiedAt: number | null;
  indexedAt: number;
}

export interface RemoteIndexRow {
  path: string;
  kind: "file" | "dir";
  size: number;
  createdAt: number | null;
  modifiedAt: number | null;
  indexedAt: number;
}

function normalizeScopePath(path: string): string {
  const cleaned = path.replace(/^\/+|\/+$/g, "");
  return cleaned === "." ? "" : cleaned;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (ch) => "\\" + ch);
}

function scopeLikePattern(scopePath: string): string {
  return `${escapeLike(scopePath)}/%`;
}

function parentPath(path: string): string {
  const idx = path.lastIndexOf("/");
  return idx === -1 ? "" : path.slice(0, idx);
}

function ruleVisible(path: string, excludes: readonly string[], includes: readonly string[]): boolean {
  if (excludes.length === 0) return true;
  const contains = (rule: string, item: string) => item === rule || item.startsWith(rule + "/");
  const excluded = excludes.some((rule) => contains(rule, path));
  if (!excluded) return true;
  return includes.some((rule) => contains(rule, path));
}

let generation = 0;

export class RemoteIndexDb {
  private migrated = false;

  constructor(
    private readonly getDb: () => Database.Database,
    private readonly migrate: (db: Database.Database, statements: string[]) => void,
  ) {}

  private db(): Database.Database {
    const db = this.getDb();
    if (!this.migrated) {
      this.migrate(db, REMOTE_INDEX_MIGRATIONS);
      this.migrated = true;
    }
    return db;
  }

  getScope(mount: string, rawScopePath: string): RemoteScopeRecord | null {
    const db = this.db();
    const scopePath = normalizeScopePath(rawScopePath);
    const select = db.prepare<[string, string], { scope_path: string; complete: number; max_modified_at: number | null; indexed_at: number }>(
      `SELECT scope_path, complete, max_modified_at, indexed_at FROM remote_index_scopes WHERE mount = ? AND scope_path = ?`,
    );
    let candidate = scopePath;
    for (;;) {
      const row = select.get(mount, candidate);
      if (row) {
        return {
          scopePath: row.scope_path,
          complete: row.complete === 1,
          maxModifiedAt: row.max_modified_at,
          indexedAt: row.indexed_at,
        };
      }
      if (candidate === "") return null;
      candidate = parentPath(candidate);
    }
  }

  touchScope(mount: string, rawScopePath: string, indexedAt: number, maxModifiedAt?: number | null): void {
    const db = this.db();
    const scopePath = normalizeScopePath(rawScopePath);
    if (maxModifiedAt !== undefined) {
      db.prepare(
        `UPDATE remote_index_scopes SET indexed_at = ?, max_modified_at = COALESCE(?, max_modified_at) WHERE mount = ? AND scope_path = ?`,
      ).run(indexedAt, maxModifiedAt, mount, scopePath);
    } else {
      db.prepare(
        `UPDATE remote_index_scopes SET indexed_at = ? WHERE mount = ? AND scope_path = ?`,
      ).run(indexedAt, mount, scopePath);
    }
  }

  /** Replace all entries under `rawScopePath` from a full subtree scan. */
  replaceSubtree(
    mount: string,
    rawScopePath: string,
    entries: readonly IndexEntry[],
    options: { complete: boolean; indexedAt: number },
  ): void {
    const db = this.db();
    const scopePath = normalizeScopePath(rawScopePath);
    const { complete, indexedAt } = options;

    const upsertEntry = db.prepare(
      `INSERT INTO remote_index_entries (mount, path, kind, size, created_at, modified_at, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mount, path) DO UPDATE SET
         kind = excluded.kind,
         size = excluded.size,
         created_at = COALESCE(excluded.created_at, remote_index_entries.created_at),
         modified_at = COALESCE(excluded.modified_at, remote_index_entries.modified_at),
         indexed_at = excluded.indexed_at`,
    );
    const upsertScope = db.prepare(
      `INSERT INTO remote_index_scopes (mount, scope_path, complete, max_modified_at, indexed_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (mount, scope_path) DO UPDATE SET
         complete = excluded.complete,
         max_modified_at = excluded.max_modified_at,
         indexed_at = excluded.indexed_at`,
    );

    const tx = db.transaction(() => {
      let maxModifiedAt: number | null = null;
      if (scopePath !== "") {
        upsertEntry.run(mount, scopePath, "dir", 0, null, null, indexedAt);
      }
      for (const entry of entries) {
        const fullPath = scopePath ? `${scopePath}/${entry.path}` : entry.path;
        const mtime = entry.mtimeMs ?? null;
        const ctime = entry.ctimeMs ?? null;
        if (mtime !== null && (maxModifiedAt === null || mtime > maxModifiedAt)) {
          maxModifiedAt = mtime;
        }
        upsertEntry.run(mount, fullPath, entry.kind, entry.kind === "dir" ? 0 : entry.size, ctime, mtime, indexedAt);
      }
      if (complete) {
        if (scopePath === "") {
          db.prepare(`DELETE FROM remote_index_entries WHERE mount = ? AND indexed_at < ?`).run(mount, indexedAt);
        } else {
          db.prepare(
            `DELETE FROM remote_index_entries WHERE mount = ? AND path LIKE ? ESCAPE '\\' AND indexed_at < ?`,
          ).run(mount, scopeLikePattern(scopePath), indexedAt);
        }
      }
      upsertScope.run(mount, scopePath, complete ? 1 : 0, maxModifiedAt, indexedAt);
    });
    tx();
  }

  /** Upsert direct children of a single directory (from fs_list, spider, or delta dir refresh). */
  upsertDirectoryLevel(
    mount: string,
    rawDirPath: string,
    entries: readonly { name: string; kind: string; size: number; mtimeMs: number | null; ctimeMs?: number | null }[],
    options: { complete: boolean; indexedAt: number },
  ): void {
    const db = this.db();
    const dirPath = normalizeScopePath(rawDirPath);
    const { complete, indexedAt } = options;

    const upsertEntry = db.prepare(
      `INSERT INTO remote_index_entries (mount, path, kind, size, created_at, modified_at, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mount, path) DO UPDATE SET
         kind = excluded.kind,
         size = excluded.size,
         created_at = COALESCE(excluded.created_at, remote_index_entries.created_at),
         modified_at = COALESCE(excluded.modified_at, remote_index_entries.modified_at),
         indexed_at = excluded.indexed_at`,
    );

    const tx = db.transaction(() => {
      if (dirPath !== "") {
        upsertEntry.run(mount, dirPath, "dir", 0, null, null, indexedAt);
      }
      for (const entry of entries) {
        if (entry.kind !== "file" && entry.kind !== "dir") continue;
        const fullPath = dirPath ? `${dirPath}/${entry.name}` : entry.name;
        upsertEntry.run(
          mount,
          fullPath,
          entry.kind,
          entry.kind === "dir" ? 0 : entry.size,
          entry.ctimeMs ?? null,
          entry.mtimeMs ?? null,
          indexedAt,
        );
      }
      if (complete) {
        const directRows = dirPath === ""
          ? db.prepare<[string, number], { path: string; kind: string }>(
            `SELECT path, kind FROM remote_index_entries WHERE mount = ? AND path NOT LIKE '%/%' AND indexed_at < ?`,
          ).all(mount, indexedAt)
          : db.prepare<[string, string, string, number], { path: string; kind: string }>(
            `SELECT path, kind FROM remote_index_entries
             WHERE mount = ? AND path LIKE ? ESCAPE '\\' AND path NOT LIKE ? ESCAPE '\\' AND indexed_at < ?`,
          ).all(mount, scopeLikePattern(dirPath), `${escapeLike(dirPath)}/%/%`, indexedAt);

        const deleteOne = db.prepare(`DELETE FROM remote_index_entries WHERE mount = ? AND path = ?`);
        const deleteSubtree = db.prepare(`DELETE FROM remote_index_entries WHERE mount = ? AND path LIKE ? ESCAPE '\\'`);
        const deleteScope = db.prepare(`DELETE FROM remote_index_scopes WHERE mount = ? AND (scope_path = ? OR scope_path LIKE ? ESCAPE '\\')`);
        for (const row of directRows) {
          deleteOne.run(mount, row.path);
          if (row.kind === "dir") {
            deleteSubtree.run(mount, scopeLikePattern(row.path));
            deleteScope.run(mount, row.path, scopeLikePattern(row.path));
          }
        }
      }
    });
    tx();
  }

  /** Apply an incremental SSH delta (newer files/dirs + refreshed parent listings for deletions). */
  applyIncrementalDelta(
    mount: string,
    rawScopePath: string,
    changedEntries: readonly IndexEntry[],
    refreshedDirs: readonly {
      relDir: string;
      entries: readonly { name: string; kind: string; size: number; mtimeMs: number | null }[];
      complete: boolean;
    }[],
    options: { indexedAt: number },
  ): void {
    const db = this.db();
    const scopePath = normalizeScopePath(rawScopePath);
    const { indexedAt } = options;

    const upsertEntry = db.prepare(
      `INSERT INTO remote_index_entries (mount, path, kind, size, created_at, modified_at, indexed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (mount, path) DO UPDATE SET
         kind = excluded.kind,
         size = excluded.size,
         created_at = COALESCE(excluded.created_at, remote_index_entries.created_at),
         modified_at = COALESCE(excluded.modified_at, remote_index_entries.modified_at),
         indexed_at = excluded.indexed_at`,
    );

    const tx = db.transaction(() => {
      let maxModifiedAt: number | null = null;
      for (const entry of changedEntries) {
        const fullPath = scopePath ? `${scopePath}/${entry.path}` : entry.path;
        const mtime = entry.mtimeMs ?? null;
        if (mtime !== null && (maxModifiedAt === null || mtime > maxModifiedAt)) {
          maxModifiedAt = mtime;
        }
        upsertEntry.run(
          mount,
          fullPath,
          entry.kind,
          entry.kind === "dir" ? 0 : entry.size,
          entry.ctimeMs ?? null,
          mtime,
          indexedAt,
        );
      }
      for (const refreshed of refreshedDirs) {
        const fullDir = scopePath
          ? (refreshed.relDir ? `${scopePath}/${refreshed.relDir}` : scopePath)
          : refreshed.relDir;
        this.upsertDirectoryLevel(mount, fullDir, refreshed.entries, {
          complete: refreshed.complete,
          indexedAt,
        });
      }
      db.prepare(
        `UPDATE remote_index_scopes
         SET indexed_at = ?,
             max_modified_at = CASE
               WHEN ? IS NULL THEN max_modified_at
               WHEN max_modified_at IS NULL OR ? > max_modified_at THEN ?
               ELSE max_modified_at
             END
         WHERE mount = ? AND scope_path = ?`,
      ).run(indexedAt, maxModifiedAt, maxModifiedAt, maxModifiedAt, mount, scopePath);
    });
    tx();
  }

  /** Read a TreeSnapshot for `rawScopePath` from SQLite, applying exclude/include rules. */
  readSnapshot(
    mount: string,
    rawScopePath: string,
    options?: { excludes?: readonly string[]; includes?: readonly string[] },
  ): TreeSnapshot {
    const db = this.db();
    const scopePath = normalizeScopePath(rawScopePath);
    const excludes = (options?.excludes ?? []).map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);
    const includes = (options?.includes ?? []).map((p) => p.replace(/^\/+|\/+$/g, "")).filter(Boolean);

    const rows = scopePath === ""
      ? db.prepare<[string], { path: string; kind: "file" | "dir"; size: number; created_at: number | null; modified_at: number | null; indexed_at: number }>(
        `SELECT path, kind, size, created_at, modified_at, indexed_at FROM remote_index_entries WHERE mount = ?`,
      ).all(mount)
      : db.prepare<[string, string], { path: string; kind: "file" | "dir"; size: number; created_at: number | null; modified_at: number | null; indexed_at: number }>(
        `SELECT path, kind, size, created_at, modified_at, indexed_at FROM remote_index_entries WHERE mount = ? AND path LIKE ? ESCAPE '\\'`,
      ).all(mount, scopeLikePattern(scopePath));

    const prefixLen = scopePath === "" ? 0 : scopePath.length + 1;
    const entries: IndexEntry[] = [];
    for (const row of rows) {
      const relPath = prefixLen === 0 ? row.path : row.path.slice(prefixLen);
      if (!relPath) continue;
      if (!ruleVisible(relPath, excludes, includes)) continue;
      entries.push({
        path: relPath,
        kind: row.kind,
        size: row.size,
        mtimeMs: row.modified_at,
        ...(row.created_at !== null ? { ctimeMs: row.created_at } : {}),
        indexedAt: row.indexed_at,
      });
    }

    const scope = this.getScope(mount, scopePath);
    return {
      root: rawScopePath,
      generation: ++generation,
      entries,
      complete: scope?.complete ?? false,
      scannedAt: scope?.indexedAt ?? Date.now(),
    };
  }

  /** Mark affected scopes stale so the next check refreshes them (keeps entries until refreshed). */
  invalidate(mount: string, paths?: readonly string[]): void {
    const db = this.db();
    if (!paths || paths.length === 0) {
      db.prepare(`UPDATE remote_index_scopes SET indexed_at = 0 WHERE mount = ?`).run(mount);
      return;
    }
    const scopes = db.prepare<[string], { scope_path: string }>(
      `SELECT scope_path FROM remote_index_scopes WHERE mount = ?`,
    ).all(mount);
    const update = db.prepare(`UPDATE remote_index_scopes SET indexed_at = 0 WHERE mount = ? AND scope_path = ?`);
    const normalizedPaths = paths.map(normalizeScopePath);
    const tx = db.transaction(() => {
      for (const { scope_path: scope } of scopes) {
        const affected = normalizedPaths.some((p) =>
          !scope || !p || p === scope || p.startsWith(scope + "/") || scope.startsWith(p + "/"),
        );
        if (affected) update.run(mount, scope);
      }
    });
    tx();
  }

  clearMount(mount: string): void {
    const db = this.db();
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM remote_index_entries WHERE mount = ?`).run(mount);
      db.prepare(`DELETE FROM remote_index_scopes WHERE mount = ?`).run(mount);
    });
    tx();
  }

  clearAll(): void {
    const db = this.db();
    const tx = db.transaction(() => {
      db.prepare(`DELETE FROM remote_index_entries`).run();
      db.prepare(`DELETE FROM remote_index_scopes`).run();
    });
    tx();
  }
}
