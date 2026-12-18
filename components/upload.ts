// Frontend upload transport: base64-encode a File and stream it to the
// plugin's chunked upload HTTP route, one slice at a time.
//
// RPC carries JSON only and multipart would trip the local-route content-type
// guard, so each chunk is a JSON body with the bytes base64-encoded.
import { UPLOAD_CHUNK_BYTES, UPLOAD_ROUTE } from "../contract";
import type { TransferControl } from "./transfer-control";
import { joinRel } from "./utils";

/** Base64-encode bytes without spreading a huge array onto the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const step = 0x8000;
  for (let index = 0; index < bytes.length; index += step) {
    binary += String.fromCharCode(...bytes.subarray(index, index + step));
  }
  return btoa(binary);
}

/** URL of the upload route for one root-relative path at one offset. */
export function uploadUrl(
  pluginId: string,
  mount: string,
  path: string,
  offset: number,
  createOnly = false,
): string {
  const query = new URLSearchParams({
    mount,
    path,
    offset: String(offset),
  });
  if (createOnly && offset === 0) query.set("createOnly", "true");
  return `/api/v1/plugins/${encodeURIComponent(pluginId)}/http${UPLOAD_ROUTE}?${query.toString()}`;
}

async function postChunk(
  url: string,
  bytes: Uint8Array,
  signal: AbortSignal | undefined,
): Promise<void> {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ data: bytesToBase64(bytes) }),
    signal,
  });
  if (response.ok) return;
  let message = `Upload failed (${response.status})`;
  try {
    const body = (await response.json()) as { error?: unknown };
    if (typeof body.error === "string") message = body.error;
  } catch {
    // Non-JSON error body: keep the status message.
  }
  throw new Error(message);
}

function aborted(): DOMException {
  return new DOMException("Upload canceled", "AbortError");
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw aborted();
}

export type UploadFileOptions = {
  pluginId: string;
  mount: string;
  /** Root-relative target directory ("" = the mount root). */
  target: string;
  /** Browser File to send; its name becomes the remote file name. */
  file: File;
  signal?: AbortSignal;
  createOnly?: boolean;
  staged?: boolean;
  control?: TransferControl;
  /** Raw bytes accepted by the server since the previous call. */
  onProgress?: (bytes: number) => void;
};

/**
 * Managed uploads stage chunks and publish the complete file in a separate request.
 */
export async function uploadFile(options: UploadFileOptions): Promise<void> {
  const remote = joinRel(options.target, options.file.name);
  const size = options.file.size;
  const staging = options.staged ? crypto.randomUUID() : undefined;
  const chunkUrl = (offset: number, final: boolean, action?: "discard" | "commit") => {
    const url = uploadUrl(options.pluginId, options.mount, remote, offset, options.createOnly);
    if (staging === undefined) return url;
    const params = new URLSearchParams({ staging });
    if (final) params.set("final", "true");
    if (options.createOnly) params.set("keepExisting", "true");
    if (action) params.set(action, "true");
    return `${url}&${params}`;
  };
  let offset = 0;
  let started = false;
  try {
    do {
      await options.control?.checkpoint();
      throwIfAborted(options.signal);
      const end = Math.min(offset + UPLOAD_CHUNK_BYTES, size);
      const bytes = end === offset ? new Uint8Array() : new Uint8Array(await options.file.slice(offset, end).arrayBuffer());
      await options.control?.checkpoint();
      throwIfAborted(options.signal);
      started = true;
      // Wait for the chunk to settle before discarding its staging file.
      await postChunk(chunkUrl(offset, end === size && options.control === undefined), bytes, options.signal);
      offset = end;
      if (bytes.length > 0) options.onProgress?.(bytes.length);
    } while (offset < size);
    if (options.control) {
      await options.control.checkpoint();
      options.control.beginCommit();
      await postChunk(chunkUrl(size, true, "commit"), new Uint8Array(), undefined);
    }
  } catch (cause) {
    if (staging !== undefined && started) {
      await postChunk(chunkUrl(0, false, "discard"), new Uint8Array(), undefined).catch(() => {});
    }
    throw cause;
  }
}
