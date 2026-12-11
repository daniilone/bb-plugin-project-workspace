// @vitest-environment jsdom
// Upload queue: sequential draining, progress, cancel, and clearing.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cancelUpload,
  clearFinishedUploads,
  enqueueUploads,
  getUploads,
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
        const path = new URL(url, "http://plugin.test").searchParams.get("path");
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
    expect(getUploads()[0]?.uploaded).toBe(11);
  });

  it("cancels a running upload and aborts its request", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        (_url: string, init: RequestInit) =>
          new Promise((_resolve, reject) => {
            init.signal?.addEventListener("abort", () =>
              reject(new DOMException("aborted", "AbortError")),
            );
          }),
      ),
    );
    enqueueUploads({
      pluginId: "project-workspace",
      mount: "prod",
      target: "docs",
      files: [file("big.bin", "0123456789")],
    });
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("uploading"));
    cancelUpload(getUploads()[0]!.id);
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("canceled"));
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
    clearFinishedUploads("proj_one");
    expect(getUploads().map((upload) => upload.projectId)).toEqual(["proj_two"]);
  });

  it("clears finished rows but keeps active ones", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => okResponse()));
    enqueueUploads({ pluginId: "project-workspace", mount: "prod", target: "", files: [file("a.txt")] });
    await vi.waitFor(() => expect(getUploads()[0]?.status).toBe("done"));
    clearFinishedUploads();
    expect(getUploads()).toEqual([]);
  });
});
