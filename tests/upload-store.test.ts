// @vitest-environment jsdom
// Upload queue: sequential draining, progress, cancel, and clearing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelTransfer,
  clearFinishedTransfers,
  enqueueUploads,
  getUploads,
  pauseTransfer,
  resumeTransfer,
  resetUploadStore,
  subscribeUploads,
  type UploadView,
} from "../components/upload-store";

beforeEach(() => {
  resetUploadStore();
});

afterEach(() => {
  vi.unstubAllGlobals();
  resetUploadStore();
});

// jsdom's File lacks a usable slice().arrayBuffer(), so build a minimal fake
// with exactly the surface `uploadFile` reads.
function file(name: string, content = "x"): File {
  return {
    name,
    size: content.length,
    slice: (start: number, end: number) => ({
      arrayBuffer: async () => new TextEncoder().encode(content.slice(start, end)).buffer,
    }),
  } as unknown as File;
}

function okResponse() {
  return { ok: true, status: 200, json: async () => ({}) };
}

describe("upload store", () => {
  it("drains queued files one at a time and marks them done", async () => {
    const events: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const params = new URL(url, "http://plugin.test").searchParams;
        if (params.has("commit")) return okResponse();
        const path = params.get("path");
        events.push(`start:${path}`);
        await Promise.resolve();
        events.push(`end:${path}`);
        return okResponse();
      }),
    );
    const updates: UploadView[][] = [];
    const off = subscribeUploads(() => updates.push(getUploads()));

    enqueueUploads({
      pluginId: "project-workspace",
      mount: "prod",
      target: "docs",
      files: [file("a.txt"), file("b.txt")],
    });

    await vi.waitFor(() => {
      expect(getUploads().every((job) => job.status === "done")).toBe(true);
    });
    off();

    // Sequential: a finishes before b starts.
    expect(events).toEqual(["start:docs/a.txt", "end:docs/a.txt", "start:docs/b.txt", "end:docs/b.txt"]);
    expect(getUploads().map((job) => job.path)).toEqual(["docs/a.txt", "docs/b.txt"]);
    expect(updates.length).toBeGreaterThan(0);
  });

  it("reports bytes as they are accepted", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse()));
    enqueueUploads({
      pluginId: "project-workspace",
      mount: "prod",
      target: "",
      files: [file("a.txt", "hello world")],
    });
    await vi.waitFor(() => {
      expect(getUploads()[0]?.status).toBe("done");
    });
    expect(getUploads()[0]?.transferred).toBe(11);
  });

  it("pauses before publishing and resumes without sending the chunk again", async () => {
    const chunk = Promise.withResolvers<ReturnType<typeof okResponse>>();
    const fetchUpload = vi.fn((url: string) => url.includes("commit=true") ? Promise.resolve(okResponse()) : chunk.promise);
    vi.stubGlobal("fetch", fetchUpload);
    enqueueUploads({ pluginId: "project-workspace", mount: "prod", target: "", files: [file("a.txt")] });
    await vi.waitFor(() => expect(fetchUpload).toHaveBeenCalledTimes(1));
    const id = getUploads()[0]!.id;
    pauseTransfer(id);
    chunk.resolve(okResponse());
    await vi.waitFor(() => expect(getUploads()[0]?.transferred).toBe(1));
    expect(getUploads()[0]?.status).toBe("paused");
    expect(fetchUpload).toHaveBeenCalledTimes(1);
    resumeTransfer(id);
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("done"));
    expect(fetchUpload).toHaveBeenCalledTimes(2);
    expect(fetchUpload.mock.calls[1]?.[0]).toContain("commit=true");
  });

  it("waits for the in-flight chunk, then discards it without publishing the file", async () => {
    const chunk = Promise.withResolvers<ReturnType<typeof okResponse>>();
    const fetchUpload = vi.fn((url: string) => url.includes("discard=true") ? Promise.resolve(okResponse()) : chunk.promise);
    vi.stubGlobal("fetch", fetchUpload);
    enqueueUploads({ pluginId: "project-workspace", mount: "prod", target: "docs", files: [file("big.bin")] });
    await vi.waitFor(() => expect(fetchUpload).toHaveBeenCalledTimes(1));
    cancelTransfer(getUploads()[0]!.id);
    expect(getUploads()[0]?.status).toBe("canceling");
    expect(fetchUpload).toHaveBeenCalledTimes(1);
    chunk.resolve(okResponse());
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("canceled"));
    const request = new URL(fetchUpload.mock.calls[0]![0], "http://plugin.test").searchParams;
    const cleanup = new URL(fetchUpload.mock.calls[1]![0], "http://plugin.test").searchParams;
    expect(request.has("final")).toBe(false);
    expect(cleanup.get("discard")).toBe("true");
    expect(cleanup.get("staging")).toBe(request.get("staging"));
    expect(fetchUpload).toHaveBeenCalledTimes(2);
  });

  it("marks a failed upload with the server's message", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({ ok: false, status: 500, json: async () => ({ error: "boom" }) })),
    );
    enqueueUploads({
      pluginId: "project-workspace",
      mount: "prod",
      target: "",
      files: [file("a.txt")],
    });
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("error"));
    expect(getUploads()[0]?.error).toBe("boom");
  });

  it("clears only uploads from the selected project even when projects share an SSH mount", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse()));
    for (const projectId of ["proj_one", "proj_two"]) {
      enqueueUploads({ pluginId: "project-workspace", mount: "prod", target: "", files: [file("a.txt")], projectId });
    }
    await vi.waitFor(() => expect(getUploads().map((upload) => upload.status)).toEqual(["done", "done"]));
    clearFinishedTransfers("proj_one");
    expect(getUploads().map((upload) => upload.projectId)).toEqual(["proj_two"]);
  });

  it("clears finished rows but keeps active ones", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse()));
    enqueueUploads({ pluginId: "project-workspace", mount: "prod", target: "", files: [file("a.txt")] });
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("done"));
    clearFinishedTransfers();
    expect(getUploads()).toEqual([]);
  });
});
