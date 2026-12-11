import { afterEach, describe, expect, it, vi } from "vitest";
import { copyRemoteToLocal, downloadUrl } from "../components/local-files";

afterEach(() => vi.unstubAllGlobals());

describe("copy from SSH FS to a local folder", () => {
  it("streams a file under a free name when a local entry already exists", async () => {
    const chunks: Uint8Array[] = [];
    const writer = new WritableStream<Uint8Array>({
      write(chunk) { chunks.push(chunk); },
    });
    const getFileHandle = vi.fn(async (name: string, options?: FileSystemGetFileOptions) => {
      if (name === "data.bin") return {};
      if (name === "data (1).bin") throw new DOMException("Is a directory", "TypeMismatchError");
      if (!options?.create) throw new DOMException("Missing", "NotFoundError");
      return { createWritable: async () => writer };
    });
    const folder = { getFileHandle } as unknown as FileSystemDirectoryHandle;
    const content = Uint8Array.of(0, 255, 3);
    const fetchFile = vi.fn(async () => new Response(content));
    vi.stubGlobal("fetch", fetchFile);

    const url = downloadUrl("project-workspace", "prod", "docs/data.bin");
    await expect(copyRemoteToLocal(folder, "data.bin", url)).resolves.toBe("data (2).bin");
    expect(getFileHandle).toHaveBeenLastCalledWith("data (2).bin", { create: true });
    expect(fetchFile).toHaveBeenCalledWith("/api/v1/plugins/project-workspace/http/download?mount=prod&path=docs%2Fdata.bin");
    expect(chunks).toEqual([content]);
  });

  it("leaves the folder alone when the server rejects the download", async () => {
    const getFileHandle = vi.fn();
    const folder = { getFileHandle } as unknown as FileSystemDirectoryHandle;
    vi.stubGlobal("fetch", async () => Response.json({ error: "SFTP unavailable" }, { status: 502 }));
    await expect(copyRemoteToLocal(folder, "data.bin", "/download")).rejects.toThrow("SFTP unavailable");
    expect(getFileHandle).not.toHaveBeenCalled();
  });
});
