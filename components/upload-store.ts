import { useSyncExternalStore } from "react";
import { uploadFile } from "./upload";
import { TransferControl, type TransferStatus } from "./transfer-control";
import { errorMessage, joinRel } from "./utils";

export interface TransferView {
  id: string;
  direction: "upload" | "download";
  mount: string;
  projectId?: string;
  target: string;
  path: string;
  name: string;
  size: number | null;
  transferred: number;
  status: TransferStatus;
  currentFile?: string;
  error: string | null;
}

export type UploadView = TransferView;

type Job = { view: TransferView; control?: TransferControl; start?: () => Promise<void> };
type TransferDetails = Pick<TransferView, "direction" | "mount" | "projectId" | "target" | "path" | "name" | "size">;
export type DownloadProgress = {
  control: TransferControl;
  report: (bytes: number, total: number | null) => void;
  current: (file: string) => void;
};

let jobs: Job[] = [];
let snapshot: TransferView[] = [];
let uploads: TransferView[] = [];
const listeners = new Set<() => void>();
let draining = false;
let sequence = 0;

function emit(): void {
  snapshot = jobs.map(({ view }) => ({ ...view }));
  uploads = snapshot.filter(({ direction }) => direction === "upload");
  for (const listener of listeners) listener();
}

export function subscribeUploads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getUploads(): UploadView[] {
  return uploads;
}

const getTransfers = () => snapshot;

export function useTransfers(): TransferView[] {
  return useSyncExternalStore(subscribeUploads, getTransfers, getTransfers);
}

export function isActive(status: TransferStatus): boolean {
  return status !== "done" && status !== "error" && status !== "canceled";
}

function addJob(details: TransferDetails): Job {
  const job = {
    view: { ...details, id: `transfer-${++sequence}`, status: "queued" as const, transferred: 0, error: null },
  };
  jobs.push(job);
  return job;
}

async function runJob<T>(job: Job, run: (progress: DownloadProgress) => Promise<T>): Promise<T> {
  const running = job.view.direction === "upload" ? "uploading" : "downloading";
  const control = new TransferControl(running, (status) => {
    job.view.status = status;
    emit();
  });
  job.control = control;
  job.view.status = running;
  emit();
  try {
    const result = await run({
      control,
      report(bytes, total) {
        job.view.transferred += bytes;
        job.view.size = total;
        emit();
      },
      current(file) {
        if (job.view.currentFile === file) return;
        job.view.currentFile = file;
        emit();
      },
    });
    job.view.status = "done";
    return result;
  } catch (error) {
    job.view.status = control.signal.aborted ? "canceled" : "error";
    if (job.view.status === "error") job.view.error = errorMessage(error);
    throw error;
  } finally {
    job.control = undefined;
    job.start = undefined;
    emit();
  }
}

type QueuedUpload = {
  pluginId: string;
  mount: string;
  target: string;
  projectId?: string;
  createOnly?: boolean;
};

function queueUpload(options: QueuedUpload, file: File): Promise<void> {
  const { pluginId, mount, target, projectId, createOnly } = options;
  const job = addJob({
    direction: "upload", mount, projectId, target,
    path: joinRel(target, file.name), name: file.name, size: file.size,
  });
  return new Promise((resolve, reject) => {
    job.start = async () => {
      try {
        await runJob(job, ({ control, report }) => uploadFile({
          pluginId, mount, target, file, createOnly, staged: true, control,
          onProgress: (bytes) => report(bytes, file.size),
        }));
        resolve();
      } catch (error) {
        reject(error);
      }
    };
    job.control = new TransferControl("uploading", (status) => {
      job.view.status = status === "uploading" ? "queued" : status;
      if (status === "canceling") {
        job.view.status = "canceled";
        job.start = undefined;
        job.control = undefined;
        reject(new DOMException("Upload canceled", "AbortError"));
      }
      emit();
      if (job.view.status === "queued") void drain();
    });
  });
}

export function enqueueUploads(options: QueuedUpload & { files: File[] }): void {
  for (const file of options.files) void queueUpload(options, file).catch(() => {});
  emit();
  void drain();
}

export function uploadWithProgress(options: QueuedUpload & { file: File }): Promise<void> {
  const result = queueUpload(options, options.file);
  emit();
  void drain();
  return result;
}

async function drain(): Promise<void> {
  if (draining) return;
  draining = true;
  try {
    for (;;) {
      const job = jobs.find(({ view }) => view.direction === "upload" && view.status === "queued");
      if (job === undefined) break;
      await job.start?.();
    }
  } finally {
    draining = false;
  }
}

export function runDownload<T>(
  details: Omit<TransferDetails, "direction" | "size">,
  run: (progress: DownloadProgress) => Promise<T>,
): Promise<T> {
  return runJob(addJob({ ...details, direction: "download", size: null }), run);
}

export function pauseTransfer(id: string): void {
  jobs.find(({ view }) => view.id === id)?.control?.pause();
}

export function resumeTransfer(id: string): void {
  jobs.find(({ view }) => view.id === id)?.control?.resume();
}

export function cancelTransfer(id: string): void {
  jobs.find(({ view }) => view.id === id)?.control?.cancel();
}

export function cancelAllTransfers(projectId?: string, direction: TransferView["direction"] = "upload"): void {
  for (const { view, control } of jobs) {
    if (view.projectId === projectId && view.direction === direction) control?.cancel();
  }
}

export function clearFinishedTransfers(projectId?: string, direction: TransferView["direction"] = "upload"): void {
  jobs = jobs.filter(({ view }) => view.projectId !== projectId || view.direction !== direction || isActive(view.status));
  emit();
}

export function resetUploadStore(): void {
  jobs = [];
  draining = false;
  sequence = 0;
  emit();
}
