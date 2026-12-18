export type TransferStatus =
  | "queued" | "uploading" | "downloading" | "paused" | "canceling" | "committing"
  | "done" | "error" | "canceled";

export class TransferControl {
  private readonly controller = new AbortController();
  private pauseGate?: ReturnType<typeof Promise.withResolvers<void>>;

  constructor(
    private readonly running: "uploading" | "downloading",
    private readonly setStatus: (status: TransferStatus) => void,
  ) {}

  readonly signal = this.controller.signal;
  committing = false;

  pause() {
    if (this.committing || this.signal.aborted || this.pauseGate) return;
    this.pauseGate = Promise.withResolvers<void>();
    this.setStatus("paused");
  }

  resume() {
    if (!this.pauseGate || this.signal.aborted) return;
    this.releasePause();
    this.setStatus(this.running);
  }

  private releasePause() {
    this.pauseGate?.resolve();
    this.pauseGate = undefined;
  }

  cancel() {
    if (this.committing || this.signal.aborted) return;
    this.setStatus("canceling");
    this.controller.abort();
    this.releasePause();
  }

  async checkpoint() {
    while (this.pauseGate) await this.pauseGate.promise;
    this.signal.throwIfAborted();
  }

  beginCommit() {
    this.signal.throwIfAborted();
    this.committing = true;
    this.setStatus("committing");
  }

  endCommit() {
    this.committing = false;
    this.setStatus(this.running);
  }
}
