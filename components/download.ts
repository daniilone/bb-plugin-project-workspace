import type { DownloadProgress } from "./upload-store";

export async function openDownload(url: string, signal?: AbortSignal): Promise<Response> {
  const response = signal ? await fetch(url, { signal }) : await fetch(url);
  if (!response.ok) {
    const body = await response.json().catch(() => null) as { error?: string } | null;
    throw new Error(body?.error ?? `Download failed (${response.status})`);
  }
  if (response.body === null) throw new Error("Download stream is unavailable");
  return response;
}

/** Pull one chunk at a time so pausing applies backpressure to the response. */
export async function* readDownload(
  response: Response,
  progress: DownloadProgress,
  aggregate = false,
): AsyncGenerator<Uint8Array<ArrayBuffer>> {
  const reader = response.body!.getReader();
  const signal = progress.control.signal;
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  const length = response.headers.get("content-encoding") ? null : response.headers.get("content-length");
  const total = length !== null && /^\d+$/.test(length) ? Number(length) : null;
  let received = 0;
  let complete = false;
  progress.report(0, aggregate ? null : total);
  try {
    for (;;) {
      await progress.control.checkpoint();
      const chunk = await reader.read();
      await progress.control.checkpoint();
      if (chunk.done) {
        if (total !== null && received !== total) throw new Error("The download ended at an unexpected size");
        complete = true;
        return;
      }
      received += chunk.value.byteLength;
      progress.report(chunk.value.byteLength, aggregate ? null : total);
      yield chunk.value;
    }
  } finally {
    signal.removeEventListener("abort", cancel);
    if (!complete) await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

export function trackZipFile(url: string, progress: DownloadProgress): () => void {
  const controller = new AbortController();
  let pending = false;
  const timer = setInterval(() => {
    if (pending) return;
    pending = true;
    void fetch(`${url}&progress=true`, { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const { file } = await response.json() as { file?: string };
        if (file && !controller.signal.aborted) progress.current(file);
      })
      .catch(() => {})
      .finally(() => { pending = false; });
  }, 500);
  return () => {
    clearInterval(timer);
    controller.abort();
  };
}

export async function collectDownload(response: Response, progress: DownloadProgress, aggregate = false): Promise<Blob> {
  const chunks: BlobPart[] = [];
  for await (const chunk of readDownload(response, progress, aggregate)) chunks.push(chunk);
  return new Blob(chunks, { type: response.headers.get("content-type") ?? "" });
}
