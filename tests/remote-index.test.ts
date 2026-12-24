import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { scanRemoteChangesSince, scanRemoteTree } from "../lib/remote-index";
import { RemoteIndexDb } from "../lib/remote-index-db";
import type { SftpSession } from "../lib/sftp";

const signal = new AbortController().signal;
const entry = (name: string, kind: "file" | "dir", size = 1, mtimeMs = 1000) => ({ name, kind, size, mtimeMs, mode: null });

function makeTestDb() {
  const db = new Database(":memory:");
  return {
    raw: db,
    indexDb: new RemoteIndexDb(
      () => db,
      (handle, statements) => {
        for (const sql of statements) handle.exec(sql);
      },
    ),
  };
}

describe("remote-index scanning", () => {
  it("parses NUL records with spaces, birth time, nested includes and limits", async () => {
    const session = { exec: vi.fn() } as unknown as SftpSession;
    vi.mocked(session.exec).mockResolvedValue({
      code: 0,
      stdout: [
        "hidden", "d", "0", "1", "0.5",
        "hidden/nested", "d", "0", "1", "0.5",
        "hidden/nested/a b", "f", "2", "10", "5",
        "other", "f", "1", "1", "",
        "",
      ].join("\0"),
      stderr: "",
    });
    const result = await scanRemoteTree(session, "/root with 'quote", {
      signal,
      excludes: ["hidden"],
      includes: ["hidden/nested/a b"],
      maxEntries: 1,
    });
    expect(result.entries).toEqual([
      { path: "hidden/nested/a b", kind: "file", size: 2, mtimeMs: 10_000, ctimeMs: 5_000 },
    ]);
    expect(result).toMatchObject({ complete: false, truncated: true });
    expect(session.exec).toHaveBeenCalledWith(expect.stringContaining("'\\''"), expect.any(Object));
  });

  it("falls back to SFTP/FTP spider and reports each directory via onDirectory", async () => {
    const listDir = vi.fn(async (path: string) =>
      path === "/r" ? [entry("folder", "dir"), entry("a b", "file", 42, 2000)] : [entry("leaf", "file", 7, 3000)],
    );
    const session = { exec: vi.fn().mockRejectedValue(new Error("unsupported")), listDir } as unknown as SftpSession;
    const visited: string[] = [];
    const result = await scanRemoteTree(session, "/r", {
      signal,
      onDirectory: (relDir) => { visited.push(relDir); },
    });
    expect(result.entries.map((e) => e.path)).toEqual(["folder", "a b", "folder/leaf"]);
    expect(visited).toEqual(["", "folder"]);
  });

  it("interrupts a hanging SFTP listing on abort and timeout", async () => {
    const session = { exec: vi.fn().mockRejectedValue(new Error("unsupported")), listDir: vi.fn(() => new Promise(() => {})) } as unknown as SftpSession;
    const controller = new AbortController();
    const aborted = scanRemoteTree(session, "/r", { signal: controller.signal });
    await vi.waitFor(() => expect(session.listDir).toHaveBeenCalled());
    controller.abort();
    await expect(aborted).rejects.toThrow();
    await expect(scanRemoteTree(session, "/r", { signal, timeoutMs: 10 })).rejects.toThrow("timed out");
  });

  it("prunes excluded directories in find unless they contain nested includes", async () => {
    const session = { exec: vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" }) } as unknown as SftpSession;
    await scanRemoteTree(session, "/var/www/", {
      signal,
      excludes: ["node_modules", "bitrix/cache", "hidden"],
      includes: ["hidden/keep.txt"],
    });
    const command = vi.mocked(session.exec).mock.calls[0]?.[0] ?? "";
    expect(command).toContain("-path '/var/www/node_modules'");
    expect(command).toContain("-path '/var/www/bitrix/cache'");
    expect(command).toContain("-prune -o");
    expect(command).not.toContain("-path '/var/www/hidden'");
  });

  it("performs fast incremental SSH checks via -newermt and refreshes modified directories for deletions", async () => {
    const session = {
      exec: vi.fn().mockResolvedValue({ code: 0, stdout: "", stderr: "" }),
      stat: vi.fn().mockResolvedValue({ kind: "dir", size: 0, mtimeMs: 10_000, mode: null }),
      listDir: vi.fn(),
    } as unknown as SftpSession;

    const unchanged = await scanRemoteChangesSince(session, "/var/www", 20_000, { signal });
    expect(unchanged).toEqual({ kind: "unchanged" });
    expect(vi.mocked(session.exec).mock.calls[0]?.[0]).toContain("-newermt '@18'");

    vi.mocked(session.exec).mockResolvedValueOnce({
      code: 0,
      stdout: ["src", "d", "0", "30", "10", "src/new.ts", "f", "123", "30", "30", ""].join("\0"),
      stderr: "",
    });
    vi.mocked(session.listDir).mockResolvedValueOnce([entry("new.ts", "file", 123, 30_000)]);

    const delta = await scanRemoteChangesSince(session, "/var/www", 20_000, { signal });
    expect(delta.kind).toBe("delta");
    if (delta.kind === "delta") {
      expect(delta.changedEntries.map((e) => e.path)).toEqual(["src", "src/new.ts"]);
      expect(delta.refreshedDirs).toHaveLength(1);
      expect(delta.refreshedDirs[0]?.relDir).toBe("src");
    }

    // FTP / unavailable exec falls back to full scan.
    vi.mocked(session.exec).mockRejectedValueOnce(new Error("SSH command execution is unavailable on FTP connections."));
    const fallback = await scanRemoteChangesSince(session, "/var/www", 20_000, { signal });
    expect(fallback).toEqual({ kind: "full-required" });
  });
});

describe("RemoteIndexDb (SQLite)", () => {
  it("stores unified entries with size, created_at, modified_at, indexed_at and removes deleted files", () => {
    const { raw, indexDb } = makeTestDb();
    try {
      indexDb.replaceSubtree("prod", "", [
        { path: "src", kind: "dir", size: 0, mtimeMs: 1000, ctimeMs: 500 },
        { path: "src/a.ts", kind: "file", size: 10, mtimeMs: 2000, ctimeMs: 1500 },
        { path: "src/old.ts", kind: "file", size: 5, mtimeMs: 1000, ctimeMs: 800 },
      ], { complete: true, indexedAt: 5000 });

      const scope = indexDb.getScope("prod", "");
      expect(scope).toEqual({ scopePath: "", complete: true, maxModifiedAt: 2000, indexedAt: 5000 });

      // Apply incremental delta: update a.ts, refresh src listing without old.ts -> old.ts is deleted!
      indexDb.applyIncrementalDelta(
        "prod",
        "",
        [{ path: "src/a.ts", kind: "file", size: 25, mtimeMs: 6000, ctimeMs: 1500 }],
        [{ relDir: "src", entries: [entry("a.ts", "file", 25, 6000)], complete: true }],
        { indexedAt: 7000 },
      );

      const snap = indexDb.readSnapshot("prod", "");
      expect(snap.complete).toBe(true);
      expect(snap.entries).toEqual([
        { path: "src", kind: "dir", size: 0, mtimeMs: 1000, ctimeMs: 500, indexedAt: 7000 },
        { path: "src/a.ts", kind: "file", size: 25, mtimeMs: 6000, ctimeMs: 1500, indexedAt: 7000 },
      ]);
      expect(indexDb.getScope("prod", "")?.maxModifiedAt).toBe(6000);

      // Invalidation marks scope stale without losing stored entries.
      indexDb.invalidate("prod", ["src/a.ts"]);
      expect(indexDb.getScope("prod", "")?.indexedAt).toBe(0);
      expect(indexDb.readSnapshot("prod", "").entries).toHaveLength(2);

      // clearMount removes all entries and scopes for that mount.
      indexDb.clearMount("prod");
      expect(indexDb.readSnapshot("prod", "").entries).toHaveLength(0);
      expect(indexDb.getScope("prod", "")).toBeNull();
    } finally {
      raw.close();
    }
  });
});
