// Streamed downloads from a mount: one file as-is, a folder as a ZIP.
//
// Nothing is buffered in memory. Files stream straight from SFTP, and a
// folder ZIP walks the tree first (names only) then pumps one file at a time,
// so only one SFTP read stream is open at once.
import { Readable } from "node:stream";
import { ZipFile } from "yazl";
import type { FsEntry } from "../contract";
import type { SftpSession } from "./sftp";

/** Last path segment; "" for the mount root. */
function baseName(relPath: string): string {
  const clean = relPath.replace(/\/+$/, "");
  if (clean === "" || clean === ".") return "";
  return clean.slice(clean.lastIndexOf("/") + 1);
}

/** Name the browser saves the download as. Folders always become a ZIP. */
export function downloadName(
  mountName: string,
  relPath: string,
  kind: FsEntry["kind"],
): string {
  const base = baseName(relPath) || mountName || "download";
  return kind === "dir" ? `${base}.zip` : base;
}

/** HTTP Content-Disposition value that also survives non-ASCII file names. */
export function contentDisposition(fileName: string): string {
  const fallback = fileName.replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
  const encoded = encodeURIComponent(fileName).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

function childPath(dir: string, name: string): string {
  return dir === "/" ? `/${name}` : `${dir}/${name}`;
}

type PlannedEntry =
  | { kind: "dir"; rel: string }
  | { kind: "file"; rel: string; abs: string; mtimeMs: number | null };

/**
 * List a folder tree without reading any file contents. Unreadable
 * subdirectories are skipped (their entry stays in the archive) so one
 * permission problem does not sink the whole download.
 */
async function collectTree(
  session: SftpSession,
  absDir: string,
  prefix: string,
  plan: PlannedEntry[],
  stopped: () => boolean,
): Promise<void> {
  const entries = await session.listDir(absDir);
  for (const entry of entries) {
    if (stopped()) return;
    if (entry.name === "." || entry.name === "..") continue;
    const rel = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
    const abs = childPath(absDir, entry.name);
    if (entry.kind === "dir") {
      plan.push({ kind: "dir", rel });
      try {
        await collectTree(session, abs, rel, plan, stopped);
      } catch {
        // The directory is listed but cannot be opened: keep the empty
        // folder entry and move on.
      }
      continue;
    }
    if (entry.kind !== "file") continue;
    plan.push({ kind: "file", rel, abs, mtimeMs: entry.mtimeMs });
  }
}

/**
 * ZIP a remote folder. Entries are relative to the folder itself, so
 * extracting `<folder>.zip` yields the folder's contents.
 *
 * Symlinks, special files, and entries the SSH user cannot read are skipped:
 * one bad file must not abort (or worse, stall) the whole archive.
 */
export function createFolderZip(session: SftpSession, absDir: string, onFile?: (name: string) => void): Readable {
  const zip = new ZipFile();
  const output = zip.outputStream as Readable;
  let failed = false;
  let current: Readable | null = null;
  const stopped = () => failed || output.destroyed;
  output.once("close", () => current?.destroy());
  const fail = (error: unknown) => {
    if (failed) return;
    failed = true;
    const cause = error instanceof Error ? error : new Error(String(error));
    output.destroy(cause);
  };
  zip.on("error", fail);

  void (async () => {
    try {
      const plan: PlannedEntry[] = [];
      await collectTree(session, absDir, "", plan, stopped);
      for (const item of plan) {
        if (stopped()) return;
        if (item.kind === "dir") {
          zip.addEmptyDirectory(`${item.rel}/`);
          continue;
        }
        // Open before enqueueing: yazl does not watch its input streams for
        // errors, so a file that fails to open would otherwise leave the ZIP
        // waiting forever (the browser shows "Failed - No file").
        const stream = await session.openReadStream(item.abs).catch(() => null);
        if (stream === null) continue;
        if (stopped()) {
          stream.destroy();
          return;
        }
        current = stream;
        onFile?.(item.rel);
        stream.once("error", fail);
        const finished = new Promise<void>((resolve) => {
          stream.once("end", resolve);
          stream.once("close", resolve);
          stream.once("error", resolve);
        });
        const options =
          item.mtimeMs === null ? undefined : { mtime: new Date(item.mtimeMs) };
        if (options === undefined) zip.addReadStream(stream, item.rel);
        else zip.addReadStream(stream, item.rel, options);
        await finished;
        current = null;
      }
      if (!stopped()) zip.end();
    } catch (error) {
      fail(error);
    }
  })();

  return output;
}
