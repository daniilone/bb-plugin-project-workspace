import { expect, it, vi } from "vitest";
import { RemoteIndexCache, scanRemoteTree } from "../lib/remote-index";
import type { SftpSession } from "../lib/sftp";

const signal = new AbortController().signal;
const entry = (name: string, kind: "file" | "dir") => ({ name, kind, size: 1, mtimeMs: 1000, mode: null });
it("parses NUL records with spaces, nested includes and limits", async () => {
  const session = { exec: vi.fn() } as unknown as SftpSession;
  // Assemble records explicitly to avoid ambiguity between NUL and digits.
  vi.mocked(session.exec).mockResolvedValue({ code: 0, stdout: ["hidden", "d", "1", "1", "hidden/nested", "d", "1", "1", "hidden/nested/a b", "f", "2", "1", "other", "f", "1", "1", ""].join("\0"), stderr: "" });
  const result = await scanRemoteTree(session, "/root with 'quote", { signal, excludes: ["hidden"], includes: ["hidden/nested/a b"], maxEntries: 1 });
  expect(result.entries.map(e => e.path)).toEqual(["hidden/nested/a b"]);
  expect(result).toMatchObject({ complete: false, truncated: true });
  expect(session.exec).toHaveBeenCalledWith(expect.stringContaining("'\\''"), expect.any(Object));
});
it("falls back to SFTP and caches with path invalidation", async () => {
  const listDir = vi.fn(async (path: string) => path === "/r" ? [entry("folder", "dir"), entry("a b", "file")] : [entry("leaf", "file")]);
  const session = { exec: vi.fn().mockRejectedValue(new Error("unsupported")), listDir } as unknown as SftpSession;
  const cache = new RemoteIndexCache();
  const scan = vi.fn(() => scanRemoteTree(session, "/r", { signal }));
  const first = await cache.get("m", "folder", { signal }, scan);
  expect(first.entries.map(e => e.path)).toEqual(["folder", "a b", "folder/leaf"]);
  await cache.get("m", "folder", { signal }, scan);
  cache.invalidate("m", ["elsewhere"]);
  await cache.get("m", "folder", { signal }, scan);
  expect(scan).toHaveBeenCalledTimes(1);
  cache.invalidate("m", ["folder/leaf"]);
  await cache.get("m", "folder", { signal }, scan);
  expect(scan).toHaveBeenCalledTimes(2);
});

it("evicts oldest entries and expires cached snapshots", async () => {
  vi.useFakeTimers();
  try {
    const cache = new RemoteIndexCache(100, 2);
    const scan = vi.fn(async () => ({ root: "", generation: 1, entries: [], complete: true, scannedAt: Date.now() }));
    await cache.get("m", "a", { signal }, scan);
    await cache.get("m", "b", { signal }, scan);
    await cache.get("m", "c", { signal }, scan);
    await cache.get("m", "a", { signal }, scan);
    expect(scan).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(101);
    await cache.get("m", "a", { signal }, scan);
    expect(scan).toHaveBeenCalledTimes(5);
  } finally { vi.useRealTimers(); }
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
