import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";

vi.mock("@get-bb/plugin-sdk/host", () => ({ experimental_defineHostEntry: (entry: unknown) => entry, experimental_runVcsProcess: vi.fn() }));

it("shares a watcher while keeping independent renewable leases", async () => {
  const { default: entry } = await import("../host");
  const host = entry as unknown as { handlers: { project_watch_start: (args: any, context: any) => Promise<{ watchId: string }>; project_watch_stop: (args: any) => Promise<{ stopped: boolean }> }; dispose: () => Promise<void> };
  const cwd = await mkdtemp(join(tmpdir(), "watch-"));
  const dispose = vi.fn(async () => {});
  const emit = vi.fn(async () => {});
  let onEvent!: (event: any) => Promise<void>;
  const watch = vi.fn(async (_options, callback) => { onEvent = callback; return { dispose }; });
  const context = { signal: new AbortController().signal, experimental_watch: watch, experimental_emitSignal: emit };
  try {
    const a = await host.handlers.project_watch_start({ cwd, path: "." }, context);
    const b = await host.handlers.project_watch_start({ cwd, path: "" }, context);
    expect(a.watchId).not.toBe(b.watchId);
    expect(watch).toHaveBeenCalledOnce();
    expect(await host.handlers.project_watch_start({ cwd, path: "", watchId: b.watchId }, context)).toEqual(b);
    expect(await host.handlers.project_watch_stop({ cwd, watchId: a.watchId })).toEqual({ stopped: true });
    expect(dispose).not.toHaveBeenCalled();
    await onEvent({ kind: "changed", changes: [{ path: "a" }] });
    expect(emit).toHaveBeenCalledWith("projectWatch", expect.objectContaining({ watchId: b.watchId }));
    await host.handlers.project_watch_stop({ cwd, watchId: b.watchId });
    expect(dispose).toHaveBeenCalledOnce();
  } finally { await host.dispose(); await rm(cwd, { recursive: true, force: true }); }
});
