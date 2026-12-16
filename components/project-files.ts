import type { useSdk } from "@get-bb/plugin-sdk/app";
import type { LocalFileHandle, LocalFolderHandle } from "./local-files";
import { baseName, errorMessage } from "./utils";

type Sdk = ReturnType<typeof useSdk>;
type DirectoryListing = Awaited<ReturnType<Sdk["hosts"]["directory"]>>;
type FileContent = Awaited<ReturnType<Sdk["files"]["read"]>>;

export interface ProjectFolderHandle extends LocalFolderHandle {
  fileAt(relativePath: string): LocalFileHandle;
}

export function isWindowsProjectPath(rootPath: string): boolean {
  return /^[a-z]:|^\\\\/i.test(rootPath);
}

export function validProjectEntryName(name: string, windows: boolean): boolean {
  return name.trim() !== "" && name !== "." && name !== ".." && !/[/\0]/.test(name) &&
    !(windows && (/[<>:"\\|?*\x00-\x1f]|[ .]$/.test(name) || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name)));
}

export function projectFilePath(rootPath: string, relativePath: string): string {
  const windows = isWindowsProjectPath(rootPath);
  const separator = windows ? "\\" : "/";
  const root = windows ? rootPath.replaceAll("/", separator) : rootPath;
  return (root.endsWith(separator) ? root : root + separator) + relativePath.replaceAll("/", separator);
}

export function openProjectFile(sdk: Sdk, hostId: string, rootPath: string, relativePath: string): LocalFileHandle {
  return fileHandle(sdk, hostId, rootPath, baseName(relativePath), projectFilePath(rootPath, relativePath));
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

function fileHandle(sdk: Sdk, hostId: string, rootPath: string, name: string, path: string, firstRead?: FileContent, creating = false): LocalFileHandle {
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

export async function openProjectFolder(sdk: Sdk, hostId: string, path: string, signal: AbortSignal): Promise<ProjectFolderHandle> {
  const initial = await sdk.hosts.directory({ hostId, path, signal });
  return projectFolderHandle(sdk, hostId, initial.directory, initial);
}

export function projectFolderHandle(sdk: Sdk, hostId: string, rootPath: string, initial?: DirectoryListing): ProjectFolderHandle {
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
          if (entry.kind === "file") yield fileHandle(sdk, hostId, rootPath, entry.name, child);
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
        if (create) return fileHandle(sdk, hostId, rootPath, name, child, undefined, true);
        const content = await resolveEntry(sdk.files.read({ hostId, rootPath, path: child }));
        return fileHandle(sdk, hostId, rootPath, name, child, content);
      },
    };
  }

  return {
    ...folder(rootPath.split(windows ? /[/\\]/ : "/").filter(Boolean).at(-1) ?? rootPath, rootPath, initial),
    fileAt: (relativePath) => openProjectFile(sdk, hostId, rootPath, relativePath),
  };
}
