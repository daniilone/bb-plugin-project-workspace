// Upload transport: base64 encoding, chunk offsets, progress, and aborts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { UPLOAD_CHUNK_BYTES } from "../contract";
import { bytesToBase64, uploadFile, uploadUrl } from "../components/upload";

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubFetch(
  respond: (url: string, init: RequestInit) => { ok: boolean; status: number; json?: () => Promise<unknown> } = () => ({
    ok: true,
    status: 200,
    json: async () => ({}),
  }),
): Array<{ url: string; bytes: Uint8Array }> {
  const calls: Array<{ url: string; bytes: Uint8Array }> = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as { data: string };
      const binary = atob(body.data);
      calls.push({ url, bytes: Uint8Array.from(binary, (char) => char.charCodeAt(0)) });
      return respond(url, init);
    }),
  );
  return calls;
}

describe("upload transport", () => {
  it("base64-encodes binary bytes", () => {
    expect(bytesToBase64(Uint8Array.from([0, 1, 2, 253, 254, 255]))).toBe("AAEC/f7/");
  });

  it("builds the route URL with an encoded path and offset", () => {
    const url = uploadUrl("project-workspace", "prod", "docs/a b.txt", 1024);
    expect(url).toContain("/api/v1/plugins/project-workspace/http/upload?");
    expect(url).toContain("mount=prod");
    expect(url).toContain("path=docs%2Fa+b.txt");
    expect(url).toContain("offset=1024");
  });

  it("splits a file into chunks at increasing offsets and reports progress", async () => {
    const calls = stubFetch();
    const payload = new Uint8Array(UPLOAD_CHUNK_BYTES + 10);
    payload.fill(7);
    const file = new File([payload], "big.bin");
    const progress: number[] = [];

    await uploadFile({
      pluginId: "project-workspace",
      mount: "prod",
      target: "docs",
      file,
      createOnly: true,
      onProgress: (bytes) => progress.push(bytes),
    });

    expect(calls).toHaveLength(2);
    expect(calls[0]!.url).toContain("path=docs%2Fbig.bin");
    expect(calls[0]!.url).toContain("offset=0");
    expect(calls[0]!.url).toContain("createOnly=true");
    expect(calls[1]!.url).toContain(`offset=${UPLOAD_CHUNK_BYTES}`);
    expect(calls[1]!.url).not.toContain("createOnly");
    expect(calls[0]!.bytes.byteLength).toBe(UPLOAD_CHUNK_BYTES);
    expect(calls[1]!.bytes.byteLength).toBe(10);
    expect(calls[0]!.bytes[0]).toBe(7);
    expect(calls[1]!.bytes[9]).toBe(7);
    expect(progress).toEqual([UPLOAD_CHUNK_BYTES, 10]);
  });

  it("sends one empty chunk for an empty file", async () => {
    const calls = stubFetch();
    await uploadFile({
      pluginId: "project-workspace",
      mount: "prod",
      target: "",
      file: new File([], "empty.txt"),
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("path=empty.txt");
    expect(calls[0]!.url).toContain("offset=0");
    expect(calls[0]!.bytes.byteLength).toBe(0);
  });

  it("surfaces the server's error message", async () => {
    stubFetch(() => ({ ok: false, status: 400, json: async () => ({ error: "nope" }) }));
    await expect(
      uploadFile({ pluginId: "project-workspace", mount: "prod", target: "", file: new File(["x"], "a.txt") }),
    ).rejects.toThrow("nope");
  });

  it("stops immediately when the signal is already aborted", async () => {
    const calls = stubFetch();
    const controller = new AbortController();
    controller.abort();
    await expect(
      uploadFile({
        pluginId: "project-workspace",
        mount: "prod",
        target: "",
        file: new File(["x"], "a.txt"),
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toHaveLength(0);
  });
});
