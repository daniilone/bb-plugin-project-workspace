// Frontend-only upload queue. Uploads run in the plugin page's background so
// they keep going while the user navigates the file tree or switches mounts;
// the left sidebar's "Upload Status" section renders this store's snapshot.
//
// Jobs run one at a time. Each job keeps its own AbortController, so a single
// upload can be canceled without touching the rest of the queue.
import { useSyncExternalStore } from "react";
import { uploadFile } from "./upload";
import { errorMessage, joinRel } from "./utils";

export type UploadStatus = "queued" | "uploading" | "done" | "error" | "canceled";

/** UI-facing snapshot of one upload. Never holds the File handle. */
export interface UploadView {
  id: string;
  mount: string;
  projectId?: string;
  /** Root-relative target directory ("" = mount root). */
  target: string;
  /** Root-relative full destination path. */
  path: string;
  name: string;
  size: number;
  /** Bytes the server has accepted so far. */
  uploaded: number;
  status: UploadStatus;
  error: string | null;
}

interface InternalJob extends UploadView {
  file: File;
  createOnly: boolean;
  staged: boolean;
  controller: AbortController | null;
}

let jobs: InternalJob[] = [];
let snapshot: UploadView[] = [];
const listeners = new Set<() => void>();
/** True while the pump loop is draining `jobs`. */
let draining = false;
let seq = 0;

function emit(): void {
  snapshot = jobs.map((job) => ({
    id: job.id,
    mount: job.mount,
    projectId: job.projectId,
    target: job.target,
    path: job.path,
    name: job.name,
    size: job.size,
    uploaded: job.uploaded,
    status: job.status,
    error: job.error,
  }));
  for (const listener of listeners) listener();
}

export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getUploads(): UploadView[] {
  return snapshot;
}

/** Subscribe a component to the upload queue. */
export function useUploads(): UploadView[] {
  return useSyncExternalStore(subscribeUploads, getUploads, getUploads);
}

export function isActive(status: UploadStatus): boolean {
  return status === "queued" || status === "uploading";
}

/**
 * Queue one upload per file and start draining. Files with the same name in
 * the same target overwrite each other on the server, matching the previous
 * single-file behavior.
 */
export function enqueueUploads(options: {
  pluginId: string;
  mount: string;
  target: string;
  files: File[];
  projectId?: string;
  createOnly?: boolean;
  staged?: boolean;
}): void {
  if (options.files.length === 0) return;
  const added: InternalJob[] = options.files.map((file) => {
    const path = joinRel(options.target, file.name);
    return {
      id: `upload-${++seq}`,
      mount: options.mount,
      projectId: options.projectId,
      target: options.target,
      path,
      name: file.name,
      size: file.size,
      uploaded: 0,
      status: "queued",
      error: null,
      file,
      createOnly: options.createOnly ?? false,
      staged: options.staged ?? false,
      controller: null,
    };
  });
  jobs = [...jobs, ...added];
  emit();
  void drain(options.pluginId);
}

async function drain(pluginId: string): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      const job = jobs.find((candidate) => candidate.status === "queued");
      if (job === undefined) break;
      await runJob(pluginId, job);
    }
  } finally {
    draining = false;
    emit();
  }
}

async function runJob(pluginId: string, job: InternalJob): Promise<void> {
  const controller = new AbortController();
  job.controller = controller;
  job.status = "uploading";
  job.uploaded = 0;
  emit();
  try {
    await uploadFile({
      pluginId,
      mount: job.mount,
      target: job.target,
      file: job.file,
      createOnly: job.createOnly,
      staged: job.staged,
      signal: controller.signal,
      onProgress: (bytes) => {
        job.uploaded += bytes;
        emit();
      },
    });
    job.uploaded = job.size;
    job.status = "done";
  } catch (error) {
    if (controller.signal.aborted) {
      job.status = "canceled";
    } else {
      job.status = "error";
      job.error = errorMessage(error);
    }
  } finally {
    job.controller = null;
    emit();
  }
}

/** Cancel one upload: a queued job is dropped, a running one is aborted. */
export function cancelUpload(id: string): void {
  const job = jobs.find((candidate) => candidate.id === id);
  if (job === undefined) return;
  if (job.status === "queued") {
    job.status = "canceled";
    emit();
    return;
  }
  job.controller?.abort();
}

/** Cancel every queued and running upload. */
export function cancelAllUploads(projectId?: string): void {
  for (const job of jobs) {
    if (job.projectId !== projectId) continue;
    if (job.status === "queued") job.status = "canceled";
    else job.controller?.abort();
  }
  emit();
}

/** Drop finished (done/error/canceled) rows, keeping queued and running ones. */
export function clearFinishedUploads(projectId?: string): void {
  const next = jobs.filter((job) => job.projectId !== projectId || isActive(job.status));
  if (next.length === jobs.length) return;
  jobs = next;
  emit();
}

/** Test hook: wipe the queue. Subscriptions are left alone. */
export function resetUploadStore(): void {
  jobs = [];
  draining = false;
  seq = 0;
  emit();
}
