// Download helpers: file/folder names, header encoding, and the folder ZIP
// walker over a fake SFTP session.
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import type { FsEntry } from "../contract";
import { contentDisposition, createFolderZip, downloadName } from "../lib/download";
import type { SftpSession } from "../lib/sftp";

const A: FsEntry = { name: "a.txt", kind: "file", size: 5, mtimeMs: 1, mode: 0o100644 };
const SUB: FsEntry = { name: "sub", kind: "dir", size: 0, mtimeMs: 1, mode: 0o040755 };
const LINK: FsEntry = { name: "link", kind: "link", size: 3, mtimeMs: 1, mode: 0o120777 };
const B: FsEntry = { name: "b.txt", kind: "file", size: 3, mtimeMs: 1, mode: 0o100644 };
const C: FsEntry = { name: "c.txt", kind: "file", size: 6, mtimeMs: 1, mode: 0o100600 };

function sessionWith(
  tree: Record<string, FsEntry[]>,
  files: Record<string, string>,
  options: { unreadable?: Set<string>; deniedDirs?: Set<string> } = {},
): SftpSession {
  const streamOf = (path: string) =>
    Readable.from([Buffer.from(files[path] ?? "", "utf8")]);
  return {
    listDir: async (path: string) => {
      if (options.deniedDirs?.has(path) === true) {
        throw new Error(`Permission denied: ${path}`);
      }
      return tree[path] ?? [];
    },
    openReadStream: async (path: string) =>
      options.unreadable?.has(path) === true ? null : streamOf(path),
    createReadStream: streamOf,
  } as unknown as SftpSession;
}

/** Entry names in a ZIP, read from its local file headers. */
function zipNames(zip: Buffer): string[] {
  const names: string[] = [];
  const signature = Buffer.from("PK\x03\x04", "binary");
  let offset = 0;
  while ((offset = zip.indexOf(signature, offset)) !== -1) {
    const nameLength = zip.readUInt16LE(offset + 26);
    names.push(zip.subarray(offset + 30, offset + 30 + nameLength).toString("utf8"));
    offset += 30 + nameLength;
  }
  return names;
}

async function readAll(stream: Readable): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  return Buffer.concat(chunks);
}

describe("download names", () => {
  it("uses the entry name, and the mount name for the root folder", () => {
    expect(downloadName("prod", "a.txt", "file")).toBe("a.txt");
    expect(downloadName("prod", "docs", "dir")).toBe("docs.zip");
    expect(downloadName("prod", ".", "dir")).toBe("prod.zip");
  });

  it("encodes non-ASCII names in Content-Disposition", () => {
    const header = contentDisposition("résumé.pdf");
    expect(header).toContain('filename="r_sum_.pdf"');
    expect(header).toContain("filename*=UTF-8''r%C3%A9sum%C3%A9.pdf");
  });
});

describe("createFolderZip", () => {
  it("walks nested folders, adds files, and skips symlinks", async () => {
    const session = sessionWith(
      {
        "/root/docs": [A, SUB, LINK],
        "/root/docs/sub": [B],
      },
      {
        "/root/docs/a.txt": "hello",
        "/root/docs/sub/b.txt": "bye",
      },
    );

    const files: string[] = [];
    const zip = await readAll(createFolderZip(session, "/root/docs", (file) => files.push(file)));
    expect(zip.subarray(0, 2).toString("utf8")).toBe("PK");
    expect(zipNames(zip)).toEqual(["a.txt", "sub/", "sub/b.txt"]);
    expect(files).toEqual(["a.txt", "sub/b.txt"]);
  });

  it("skips unreadable files and subfolders instead of stalling", async () => {
    const session = sessionWith(
      {
        "/root/docs": [A, C, SUB],
        // `sub` is listed (the empty entry stays) but cannot be opened.
      },
      {
        "/root/docs/a.txt": "hello",
        "/root/docs/c.txt": "secret",
      },
      {
        unreadable: new Set(["/root/docs/c.txt"]),
        deniedDirs: new Set(["/root/docs/sub"]),
      },
    );

    const zip = await readAll(createFolderZip(session, "/root/docs"));
    expect(zip.subarray(0, 2).toString("utf8")).toBe("PK");
    // c.txt is unreadable and skipped; sub/ is kept with no contents.
    expect(zipNames(zip)).toEqual(["a.txt", "sub/"]);
    expect(zip.includes(Buffer.from("secret"))).toBe(false);
  });
});
