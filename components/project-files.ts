import type { useSdk } from "@get-bb/plugin-sdk/app";
import type { LocalFileHandle, LocalFolderHandle } from "./local-files";
import { errorMessage } from "./utils";

type Sdk = ReturnType<typeof useSdk>;
type DirectoryListing = Awaited<ReturnType<Sdk["hosts"]["directory"]>>;
type FileContent = Awaited<ReturnType<Sdk["files"]["read"]>>;

const projectSources = new WeakMap<LocalFolderHandle, string>();

export function projectSourceId(root: LocalFolderHandle | null | undefined) {
  return root == null ? undefined : projectSources.get(root);
}

// BB's host write API accepts a single payload of up to 25 MiB.
const MAX_WRITE_BYTES = 25 * 1024 * 1024;

function encodeBase64(chunks: BlobPart[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result).split(",", 2)[1]);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(new Blob(chunks, { type: "application/octet-stream" }));
  });
}

async function resolveEntry<T>(operation: Promise<T>): Promise<T> {
  try {
    return await operation;
  } catch (cause) {
    const message = errorMessage(cause);
    if (/\bENOENT\b|path does not exist|no such file or directory/i.test(message)) {
      throw new DOMException(message, "NotFoundError");
    }
    if (/\bENOTDIR\b|not a directory|not a (regular )?file/i.test(message)) {
      throw new DOMException(message, "TypeMismatchError");
    }
    throw cause;
  }
}

export async function openProjectFolder(sdk: Sdk, projectId: string, signal: AbortSignal): Promise<LocalFolderHandle> {
  const project = await sdk.projects.get({ projectId, signal });
  const source = project.sources.find((item) => item.isDefault) ?? project.sources[0];
  if (source === undefined) throw new Error("This project has no source folder.");
  signal.throwIfAborted();

  const { hostId } = source;
  const initial = await sdk.hosts.directory({ hostId, path: source.path, signal });
  const rootPath = initial.directory;
  const windows = /^[a-z]:[/\\]|^\\\\/i.test(rootPath);
  const separator = windows ? "\\" : "/";
  const normalize = (path: string) => windows ? path.replaceAll("/", "\\").toLowerCase() : path;

  function childPath(parent: string, name: string) {
    if (!name || name === "." || name === ".." || name.includes("/") || name.includes("\0") ||
      (windows && /[\\:]/.test(name))) {
      throw new DOMException("Invalid filename", "TypeMismatchError");
    }
    return parent.endsWith(separator) ? parent + name : parent + separator + name;
  }

  function file(name: string, path: string, firstRead?: FileContent, creating = false): LocalFileHandle {
    let pending = firstRead;
    let sha256 = firstRead?.sha256;
    const read = () => resolveEntry(sdk.files.read({ hostId, rootPath, path }));

    return {
      kind: "file",
      name,
      async getFile() {
        const content = pending ?? await read();
        pending = undefined;
        sha256 = content.sha256;
        const bytes = content.contentEncoding === "base64"
          ? Uint8Array.from(atob(content.content), (byte) => byte.charCodeAt(0))
          : new TextEncoder().encode(content.content);
        return new File([bytes], name, { type: content.mimeType, lastModified: content.modifiedAtMs });
      },
      async createWritable() {
        const expectedSha256 = creating ? null : sha256 ?? (await read()).sha256;
        const chunks: BlobPart[] = [];
        let size = 0;
        return new WritableStream<Uint8Array<ArrayBuffer>>({
          write(chunk) {
            size += chunk.byteLength;
            if (size > MAX_WRITE_BYTES) throw new Error("Project file writes are limited to 25 MiB.");
            chunks.push(chunk.slice());
          },
          async close() {
            const result = await sdk.files.write({
              hostId, rootPath, path, expectedSha256,
              content: await encodeBase64(chunks), contentEncoding: "base64",
            });
            if (result.outcome === "conflict") throw new Error(name + " changed on disk. Reload before writing.");
            pending = undefined;
            sha256 = result.sha256;
          },
        });
      },
    };
  }

  async function readDirectory(path: string) {
    const listing = await resolveEntry(sdk.hosts.directory({ hostId, path }));
    // Directory browsing can follow symlinks. Keep navigation inside the project tree.
    if (normalize(listing.directory) !== normalize(path)) {
      throw new DOMException("Linked folders cannot be opened in the project tree.", "TypeMismatchError");
    }
    return listing;
  }

  function folder(name: string, path: string, initialListing?: DirectoryListing): LocalFolderHandle {
    let pending: DirectoryListing | undefined = initialListing;
    async function entries() {
      const listing = pending ?? await readDirectory(path);
      pending = undefined;
      return listing.entries;
    }

    return {
      kind: "directory",
      name,
      async *keys() {
        for (const entry of await entries()) yield entry.name;
      },
      async *values() {
        for (const entry of await entries()) {
          const child = childPath(path, entry.name);
          if (entry.kind === "file") yield file(entry.name, child);
          else yield folder(entry.name, child);
        }
      },
      async getDirectoryHandle(name, { create = false } = {}) {
        const child = childPath(path, name);
        try {
          return folder(name, child, await readDirectory(child));
        } catch (cause) {
          if (!create || !(cause instanceof DOMException) || cause.name !== "NotFoundError") throw cause;
          await sdk.files.mkdir({ hostId, rootPath, path: child, recursive: true });
          return folder(name, child, await readDirectory(child));
        }
      },
      async getFileHandle(name, { create = false } = {}) {
        const child = childPath(path, name);
        if (create) return file(name, child, undefined, true);
        const content = await resolveEntry(sdk.files.read({ hostId, rootPath, path: child }));
        return file(name, child, content);
      },
    };
  }

  const handle = folder(source.path.split(windows ? /[/\\]/ : "/").filter(Boolean).at(-1) ?? source.path, rootPath, initial);
  projectSources.set(handle, source.id);
  return handle;
}
