import { DOWNLOAD_ROUTE } from "../contract";

const permission = { mode: "readwrite" } as const;

export interface LocalDirectory extends FileSystemDirectoryHandle {
  queryPermission(options: typeof permission): Promise<PermissionState>;
  requestPermission(options: typeof permission): Promise<PermissionState>;
}

function directoryPicker() {
  if (typeof window === "undefined") return undefined;
  return (window as Window & {
    showDirectoryPicker?: (options: typeof permission & { id: string }) => Promise<LocalDirectory>;
  }).showDirectoryPicker;
}

export function canPickLocalDirectory(): boolean {
  return typeof directoryPicker() === "function";
}

export function pickLocalDirectory(): Promise<LocalDirectory> {
  const pick = directoryPicker();
  if (pick === undefined) return Promise.reject(new Error("Local folders are unavailable in this client"));
  return pick.call(window, { ...permission, id: "project-workspace-local" });
}

async function openFolderStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("project-workspace-local", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("folders");
    request.onerror = () => reject(request.error);
    request.onsuccess = () => resolve(request.result);
  });
}

export async function restoreLocalDirectory(key = "root"): Promise<LocalDirectory | undefined> {
  const db = await openFolderStore();
  try {
    return await new Promise((resolve, reject) => {
      const request = db.transaction("folders").objectStore("folders").get(key);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

export async function rememberLocalDirectory(directory: FileSystemDirectoryHandle, key = "root"): Promise<void> {
  const db = await openFolderStore();
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = db.transaction("folders", "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onabort = () => reject(transaction.error);
      transaction.objectStore("folders").put(directory, key);
    });
  } finally {
    db.close();
  }
}

export function localPermission(directory: LocalDirectory, request = false) {
  return request ? directory.requestPermission(permission) : directory.queryPermission(permission);
}

export interface LocalFileHandle {
  readonly kind: "file";
  readonly name: string;
  getFile(): Promise<File>;
  createWritable(): Promise<WritableStream<Uint8Array<ArrayBuffer>>>;
}

export interface LocalFolderHandle {
  readonly kind: "directory";
  readonly name: string;
  keys(): AsyncIterableIterator<string>;
  values(): AsyncIterable<{ readonly kind: "directory" | "file"; readonly name: string }>;
  getDirectoryHandle(name: string, options?: { create?: boolean }): Promise<LocalFolderHandle>;
  getFileHandle(name: string, options?: { create?: boolean }): Promise<LocalFileHandle>;
}

export type LocalEntry =
  | { kind: "directory"; handle: LocalFolderHandle }
  | { kind: "file"; handle: LocalFileHandle };

export async function listLocalDirectory(directory: LocalFolderHandle): Promise<LocalEntry[]> {
  const entries: LocalEntry[] = [];
  for await (const handle of directory.values()) {
    if (handle.kind === "directory") entries.push({ kind: "directory", handle: handle as LocalFolderHandle });
    else entries.push({ kind: "file", handle: handle as LocalFileHandle });
  }
  return entries.sort((a, b) =>
    Number(b.kind === "directory") - Number(a.kind === "directory") || a.handle.name.localeCompare(b.handle.name),
  );
}

export function downloadUrl(pluginId: string, mount: string, path: string, fingerprint = false): string {
  const query = new URLSearchParams({ mount, path: path || "." });
  if (fingerprint) query.set("fingerprint", "true");
  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${DOWNLOAD_ROUTE}?${query}`;
}

async function unusedLocalName(directory: LocalFolderHandle, name: string): Promise<string> {
  const dot = name.lastIndexOf(".");
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : "";
  let candidate = name;
  for (let index = 1; ; index++) {
    try {
      await directory.getFileHandle(candidate);
    } catch (cause) {
      if (!(cause instanceof DOMException)) throw cause;
      if (cause.name === "NotFoundError") return candidate;
      if (cause.name !== "TypeMismatchError") throw cause;
    }
    candidate = `${base} (${index})${extension}`;
  }
}

let localWriteQueue = Promise.resolve();

export function copyRemoteToLocal(
  directory: LocalFolderHandle,
  fileName: string,
  url: string,
  mode: "keep-both" | "create" | "replace" = "keep-both",
): Promise<string> {
  const copy = localWriteQueue.then(async () => {
    const response = await fetch(url);
    if (!response.ok) {
      const body = await response.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error ?? `Download failed (${response.status})`);
    }
    if (response.body === null) throw new Error("Download stream is unavailable");
    try {
      const name = mode === "replace" ? fileName : await unusedLocalName(directory, fileName);
      if (mode === "create" && name !== fileName) throw new Error(`${fileName} already exists locally`);
      const file = await directory.getFileHandle(name, { create: mode !== "replace" });
      const writer = await file.createWritable();
      await response.body.pipeTo(writer);
      return name;
    } catch (cause) {
      if (!response.body.locked) await response.body.cancel().catch(() => {});
      throw cause;
    }
  });
  localWriteQueue = copy.then(() => {}, () => {});
  return copy;
}

export async function lookupLocalDirectory(root: LocalFolderHandle, relative: string, create = false): Promise<LocalFolderHandle | null> {
  let directory = root;
  try {
    for (const name of relative.split("/").filter(Boolean)) {
      directory = await directory.getDirectoryHandle(name, { create });
    }
    return directory;
  } catch (cause) {
    if (cause instanceof DOMException && (cause.name === "NotFoundError" || cause.name === "TypeMismatchError")) return null;
    throw cause;
  }
}
