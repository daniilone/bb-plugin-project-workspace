import { Client, FTPError, type FileInfo } from "basic-ftp";
import { posix } from "node:path";
import { PassThrough, Readable, Writable } from "node:stream";
import type { FsEntry } from "../contract";
import type { ConnectionOptions } from "./config";
import { sortEntries } from "./paths";
import type { SftpSession } from "./sftp";

function argument(value: string): string {
  if (/[\r\n\0]/.test(value)) throw new Error("Invalid FTP command argument");
  return value;
}

function fileEntry(file: FileInfo): FsEntry {
  const mode = file.permissions
    ? (file.permissions.user << 6) | (file.permissions.group << 3) | file.permissions.world
    : null;
  return {
    name: file.name,
    kind: file.isDirectory ? "dir" : file.isFile ? "file" : file.isSymbolicLink ? "link" : "other",
    size: Number.isSafeInteger(file.size) ? Math.max(0, file.size) : 0,
    mtimeMs: file.modifiedAt && Number.isFinite(+file.modifiedAt) ? Math.max(0, +file.modifiedAt) : null,
    mode,
  };
}

export async function connectFtpSession(options: ConnectionOptions): Promise<SftpSession> {
  const client = new Client(20_000);
  try {
    await client.access({
      host: options.host,
      port: options.port,
      user: argument(options.username ?? ""),
      password: argument(options.password ?? ""),
    });
  } catch (error) {
    client.close();
    // Login error responses are supplied by the server and can echo credentials.
    if (error instanceof FTPError) throw new Error(`FTP login failed (status ${error.code})`);
    throw error;
  }

  // FTP permits one command or transfer at a time per control connection.
  let pending: Promise<unknown> = Promise.resolve();
  const run = <T>(operation: () => Promise<T>): Promise<T> => {
    const result = pending.then(operation);
    pending = result.catch(() => undefined);
    return result;
  };

  let rootPath: string | undefined;
  type EntryStat = Pick<FsEntry, "kind" | "size" | "mtimeMs"> & { mode?: number };
  async function lookup(path: string): Promise<EntryStat | undefined> {
    const parent = posix.dirname(path);
    const name = posix.basename(path);
    if (path === "/" || path === rootPath) return { kind: "dir" as const, size: 0, mtimeMs: null };
    let files: FileInfo[];
    try {
      files = await client.list(argument(parent));
    } catch (error) {
      // LIST/MLSD may reject a missing parent with the same status as denied access.
      if (error instanceof FTPError && error.code === 550 && parent !== path && await lookup(parent) === undefined) {
        return undefined;
      }
      throw error;
    }
    const file = files.find((item) => item.name === name);
    if (file === undefined) return undefined;
    const { kind, size, mtimeMs, mode } = fileEntry(file);
    return { kind, size, mtimeMs, ...(mode === null ? {} : { mode }) };
  }

  async function stat(path: string) {
    const entry = await lookup(path);
    if (entry === undefined) throw new Error(`${path}: not found`);
    return entry;
  }

  function download(path: string) {
    const stream = new PassThrough();
    // The caller may register listeners after an awaited stat.
    stream.on("error", () => {});
    stream.on("close", () => {
      if (active && !completed) client.close();
    });
    let active = false;
    let completed = false;
    void run(async () => {
      if (stream.destroyed) return;
      active = true;
      try {
        const destination = new Writable({
          write(chunk, _encoding, callback) { stream.write(chunk, callback); },
        });
        await client.downloadTo(destination, argument(path));
        stream.end();
      } finally {
        completed = true;
      }
    }).catch((error) => stream.destroy(error));
    return stream;
  }

  async function write(path: string, content: Buffer, position = 0, append = false) {
    const data = Readable.from([content]);
    if (append) await client.appendFrom(data, argument(path));
    else await client.uploadFrom(data, argument(path));
    return { size: position + content.length, mtimeMs: null };
  }

  return {
    expandHome: (root) => run(async () => {
      const home = await client.pwd();
      const path = root === "~" ? home : root.startsWith("~/") ? posix.join(home, root.slice(2)) : root;
      await client.cd(argument(path));
      rootPath = await client.pwd();
      return rootPath;
    }),
    listDir: (path) => run(async () => sortEntries((await client.list(argument(path)))
      .filter(({ name }) => name && name !== "." && name !== ".." && !/[/\\\r\n\0]/.test(name))
      .map(fileEntry))),
    stat: (path) => run(() => stat(path)),
    async readFile(path, maxBytes) {
      const entry = await run(() => stat(path));
      if (entry.kind !== "file" && entry.kind !== "link") throw new Error(`${path}: not a regular file`);
      if (entry.kind === "file" && entry.size > maxBytes) throw new Error(`File too large (max ${maxBytes} bytes)`);
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of download(path)) {
        size += chunk.length;
        if (size > maxBytes) throw new Error(`File too large (max ${maxBytes} bytes)`);
        chunks.push(chunk);
      }
      return { ...entry, size, buffer: Buffer.concat(chunks, size), mode: entry.mode ?? null };
    },
    writeFile: (path, content) => run(() => write(path, content)),
    writeChunk: (path, content, position, truncate, createOnly) => run(async () => {
      if (createOnly && await lookup(path)) throw new Error(`File already exists: ${path}`);
      if (!truncate && (await stat(path)).size !== position) throw new Error("FTP upload has a different offset");
      return write(path, content, position, !truncate);
    }),
    createReadStream: download,
    async openReadStream(path) {
      const entry = await run(() => lookup(path));
      return entry?.kind === "file" ? download(path) : null;
    },
    mkdir: (path) => run(async () => { await client.send(`MKD ${argument(path)}`); }),
    delete: (path) => run(async () => {
      if ((await stat(path)).kind === "dir") await client.removeDir(argument(path));
      else await client.remove(argument(path));
    }),
    rename: (from, to, replace) => run(async () => {
      if (!replace && await lookup(to)) throw new Error(`File already exists: ${to}`);
      await client.rename(argument(from), argument(to));
    }),
    async shell() { throw new Error("FTP connections do not support a terminal."); },
    async exec() { throw new Error("SSH command execution is unavailable on FTP connections."); },
    close: () => client.close(),
    onClose: (callback) => { client.ftp.socket.once("close", callback); },
  };
}
