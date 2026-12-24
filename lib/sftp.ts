// SFTP session abstraction + connection manager.
//
// The manager keys one connection per mount (config name), mirrors
// vscode-sshfs's "existing connections are reused" behavior, and closes idle
// connections after a configurable timeout. Every operation takes a lease so
// an in-flight call is never cut off by the idle timer.
import { createHash } from "node:crypto";
import { Client, type ConnectConfig, type SFTPWrapper, type Stats } from "ssh2";
import type { ConnectionOptions } from "./config";
import { connectFtpSession } from "./ftp";
import type { Readable } from "node:stream";
import { kindFromMode, sortEntries } from "./paths";
import type { FsEntry, SshFsConfig } from "../contract";

/** Normalized error thrown for every failed SFTP operation. */
export class SftpError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "SftpError";
  }
}

const NO_SUCH_FILE = 2;
const PERMISSION_DENIED = 3;

function friendlySftpError(name: string, error: unknown): SftpError {
  const code = (error as { code?: number | string } | null)?.code;
  if (code === NO_SUCH_FILE) return new SftpError(`${name}: not found`, { cause: error });
  if (code === PERMISSION_DENIED) return new SftpError(`${name}: permission denied`, { cause: error });
  const message = error instanceof Error ? error.message : String(error);
  return new SftpError(`${name}: ${message}`, { cause: error });
}

const TRANSPORT_ERROR_CODE =
  /^(ECONNRESET|ECONNABORTED|ECONNREFUSED|ETIMEDOUT|EPIPE|ENETUNREACH|EHOSTUNREACH|ENOTCONN|ERR_SOCKET_CLOSED)$/;
const TRANSPORT_ERROR_MESSAGE =
  /not connected|connection (?:lost|reset|closed)|socket hang up|channel (?:closed|not open)|keepalive (?:timeout|failed)|no response|network is unreachable|broken pipe|timed? ?out|econnreset|econnaborted|econnrefused|etimedout|epipe|enotconn|enetunreach|ehostunreach|err_socket_closed/i;

/**
 * Whether an operation failed because the SSH transport is gone rather than
 * because the remote rejected the request. Walks `cause` because SFTP calls
 * wrap the original error. A transport failure must invalidate the mount so
 * the next operation reconnects instead of reusing a dead socket.
 */
export function isTransportError(error: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = error;
  while (current !== null && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    const candidate = current as { code?: unknown; message?: unknown; cause?: unknown };
    if (typeof candidate.code === "string" && TRANSPORT_ERROR_CODE.test(candidate.code)) return true;
    if (typeof candidate.message === "string" && TRANSPORT_ERROR_MESSAGE.test(candidate.message)) {
      return true;
    }
    current = candidate.cause;
  }
  return false;
}

// -- Promisified ssh2 SFTP primitives ---------------------------------------

function connectClient(options: ConnectConfig): Promise<Client> {
  const { promise, resolve, reject } = Promise.withResolvers<Client>();
  const client = new Client();
  const onError = (error: Error) => {
    client.removeListener("ready", onReady);
    reject(error);
  };
  const onReady = () => {
    client.removeListener("error", onError);
    // Keep a persistent error listener: after the handshake ssh2 can still
    // emit `error` when the socket breaks, and an EventEmitter `error` with no
    // listener would crash the server. The `close` event (see `realSession`)
    // is what drives dead-connection detection.
    client.on("error", () => undefined);
    resolve(client);
  };
  client.once("ready", onReady);
  client.once("error", onError);
  client.connect(options);
  return promise;
}

function openSftp(client: Client): Promise<SFTPWrapper> {
  const { promise, resolve, reject } = Promise.withResolvers<SFTPWrapper>();
  client.sftp((error, sftp) => {
    if (error) reject(error);
    else resolve(sftp);
  });
  return promise;
}

/** ssh2 callback convention (errors may be null). */
type NodeCallback<Result> = (error: Error | null | undefined, result?: Result) => void;

/** Invoke one ssh2 operation and await its callback. */
function call<Result>(invoke: (callback: NodeCallback<Result>) => void): Promise<Result> {
  const { promise, resolve, reject } = Promise.withResolvers<Result>();
  invoke((error, result) => {
    if (error) reject(error);
    else resolve(result as Result);
  });
  return promise;
}

// -- Session abstraction ----------------------------------------------------

/** One interactive shell (PTY) channel on an SSH connection. */
export interface ShellChannel {
  /** Unique ID shared with the frontend for RPC routing. */
  id: string;
  /** Write data (keystrokes or pasted text) to the shell's stdin. */
  write(data: string): void;
  /** Resize the PTY. */
  resize(cols: number, rows: number): void;
  /** Close the shell channel (idempotent). */
  close(): void;
  /** Register a listener for shell output (stdout + stderr merged). */
  onData(callback: (data: string) => void): void;
  /** Register a listener that fires when the channel closes. */
  onClose(callback: () => void): void;
}

/** Everything the server needs from a live SSH connection (SFTP + shell). */
export interface SftpSession {
  /** Literal `~`/`~/...` root expansion via a remote shell (POSIX servers). */
  expandHome(root: string): Promise<string>;
  listDir(absPath: string): Promise<FsEntry[]>;
  /** Read a file; refuses files larger than `maxBytes` before transferring them. */
  readFile(
    absPath: string,
    maxBytes: number,
  ): Promise<{ buffer: Buffer; size: number; mtimeMs: number | null; mode: number | null }>;
  writeFile(absPath: string, content: Buffer): Promise<{ size: number; mtimeMs: number | null }>;
  /**
   * Write one upload chunk at `position`. The first chunk truncates the file
   * (creating it); later chunks open it for update and land at their offset,
   * so a chunked upload never buffers the whole file in memory.
   */
  writeChunk(
    absPath: string,
    content: Buffer,
    position: number,
    truncate: boolean,
    createOnly?: boolean,
    createMode?: number,
  ): Promise<{ size: number; mtimeMs: number | null }>;
  /** Entry metadata for one path (used to choose file vs. folder downloads). */
  stat(absPath: string): Promise<{ kind: FsEntry["kind"]; size: number; mtimeMs: number | null; mode?: number }>;
  setPermissions?(absPath: string, mode: number): Promise<void>;
  /** Stream a file's bytes without buffering it in memory. */
  createReadStream(absPath: string): Readable;
  /**
   * Open a file for streaming, resolving `null` when it cannot be read
   * (missing permissions, for example). The ZIP builder uses this to skip
   * unreadable entries instead of stalling on a stream that never starts.
   */
  openReadStream(absPath: string): Promise<Readable | null>;
  mkdir(absPath: string): Promise<void>;
  delete(absPath: string): Promise<void>;
  rename(from: string, to: string, replace?: boolean): Promise<void>;
  /** Open a PTY shell on the remote server. */
  shell(cols: number, rows: number): Promise<ShellChannel>;
  /** Run one command on the remote host (no PTY); returns output and exit code. */
  exec(command: string, options?: { signal?: AbortSignal; maxOutputBytes?: number; timeoutMs?: number }): Promise<{ stdout: string; stderr: string; code: number | null }>;
  /** Tear down the underlying SSH transport (idempotent). */
  close(): void;
  /**
   * Register a listener that fires when the SSH transport closes on its own
   * (network loss, keepalive timeout, server drop). Deliberate `close()` calls
   * also emit, so the manager ignores the callback once the mount is closed.
   */
  onClose?(callback: () => void): void;
}

interface ReadDirEntry {
  filename: string;
  attrs: Stats;
}

export function realSession(sftp: SFTPWrapper, client: Client): SftpSession {
  const readdirP = (path: string) =>
    call<ReadDirEntry[]>((callback) => sftp.readdir(path, callback));
  const lstatP = (path: string) =>
    call<Stats>((callback) => sftp.lstat(path, callback));

  async function statKind(absPath: string): Promise<FsEntry["kind"]> {
    const stats = await lstatP(absPath);
    return kindFromMode(stats.mode);
  }

  async function writeAt(
    absPath: string,
    content: Buffer,
    position: number,
    truncate: boolean,
    createOnly = false,
    createMode = 0o644,
  ): Promise<{ size: number; mtimeMs: number | null }> {
    let existing: Stats | null = null;
    try {
      existing = await lstatP(absPath);
    } catch {
      existing = null;
    }
    if (createOnly && existing !== null) throw new SftpError(`File already exists: ${absPath}`);
    const mode = existing ? existing.mode & 0o777 : createMode;
    const flags = createOnly ? "wx" : truncate ? "w" : "r+";
    let handle: Buffer;
    try {
      // Flags must be the string "w"/"r+", not the numeric mode: ssh2 treats
      // a number as raw SSH_FXF bits, so mode 0644 (420) reaches real servers
      // as READ|WRITE|CREAT|TRUNC all unset — opens fail with "not found" or
      // leave files truncated/empty. Attr mode keeps the original permissions
      // on overwrite.
      handle = await call<Buffer>((callback) =>
        sftp.open(absPath, flags, { mode }, callback),
      );
    } catch (error) {
      throw friendlySftpError(`write ${absPath}`, error);
    }
    const close = () => call<void>((callback) => sftp.close(handle, callback));
    try {
      await call<void>((callback) =>
        sftp.write(handle, content, 0, content.length, position, callback),
      );
    } catch (error) {
      await close().catch(() => undefined);
      throw friendlySftpError(`write ${absPath}`, error);
    }
    try {
      await close();
    } catch (error) {
      throw friendlySftpError(`close ${absPath}`, error);
    }
    let after: Stats | null = null;
    try {
      after = await lstatP(absPath);
    } catch {
      after = null;
    }
    return {
      size: after?.size ?? position + content.length,
      mtimeMs: after?.mtime ? after.mtime * 1000 : null,
    };
  }

  return {
    async expandHome(root) {
      if (root === "/" || !root.startsWith("~")) return root;
      const { promise, resolve, reject } = Promise.withResolvers<string>();
      client.exec('printf %s "$HOME"', (error, stream) => {
        if (error) {
          reject(new SftpError(`Cannot expand ~: ${error.message}`, { cause: error }));
          return;
        }
        let out = "";
        stream.on("data", (chunk: Buffer) => {
          out += chunk.toString("utf8");
        });
        stream.stderr.on("data", () => undefined);
        stream.on("close", (code: number) => {
          if (code !== 0 || out.trim() === "") {
            reject(new SftpError("Cannot expand ~: remote HOME is empty"));
            return;
          }
          resolve(out.trim());
        });
        stream.on("error", reject);
      });
      const home = await promise;
      const rest = root.slice(1); // "/..." or ""
      return rest === "" ? home : `${home}${rest}`;
    },

    async listDir(absPath) {
      let raw: ReadDirEntry[];
      try {
        raw = await readdirP(absPath);
      } catch (error) {
        throw friendlySftpError(`list ${absPath}`, error);
      }
      const entries: FsEntry[] = [];
      for (const { filename, attrs } of raw) {
        if (filename === "." || filename === "..") continue;
        let kind = kindFromMode(attrs.mode);
        if (attrs.mode === 0) kind = await statKind(`${absPath}/${filename}`);
        entries.push({
          name: filename,
          kind,
          size: attrs.size,
          mtimeMs: attrs.mtime ? attrs.mtime * 1000 : null,
          mode: attrs.mode || null,
        });
      }
      return sortEntries(entries);
    },

    async readFile(absPath, maxBytes) {
      let stats: Stats;
      try {
        stats = await lstatP(absPath);
      } catch (error) {
        throw friendlySftpError(`read ${absPath}`, error);
      }
      if (stats.isDirectory()) throw new SftpError(`read ${absPath}: is a directory`);
      if (stats.size > maxBytes) {
        throw new SftpError(
          `read ${absPath}: file is ${stats.size} bytes (max ${maxBytes})`,
        );
      }
      let buffer: Buffer;
      try {
        buffer = await call<Buffer>((callback) => sftp.readFile(absPath, callback));
      } catch (error) {
        throw friendlySftpError(`read ${absPath}`, error);
      }
      return {
        buffer,
        size: buffer.length,
        mtimeMs: stats.mtime ? stats.mtime * 1000 : null,
        mode: stats.mode || null,
      };
    },

    async writeFile(absPath, content) {
      return writeAt(absPath, content, 0, true);
    },

    async writeChunk(absPath, content, position, truncate, createOnly, createMode) {
      return writeAt(absPath, content, position, truncate, createOnly, createMode);
    },

    async stat(absPath) {
      let stats: Stats;
      try {
        stats = await lstatP(absPath);
      } catch (error) {
        throw friendlySftpError(`stat ${absPath}`, error);
      }
      return {
        kind: kindFromMode(stats.mode),
        size: stats.size,
        mode: stats.mode,
        mtimeMs: stats.mtime ? stats.mtime * 1000 : null,
      };
    },

    async setPermissions(absPath, mode) {
      try {
        await call<void>((callback) => sftp.chmod(absPath, mode, callback));
      } catch (error) {
        throw friendlySftpError(`chmod ${absPath}`, error);
      }
    },

    createReadStream(absPath) {
      return sftp.createReadStream(absPath);
    },

    openReadStream(absPath) {
      return new Promise<Readable | null>((resolve) => {
        let stream: Readable;
        try {
          stream = sftp.createReadStream(absPath);
        } catch {
          resolve(null);
          return;
        }
        const cleanup = () => {
          stream.off("open", onOpen);
          stream.off("error", onError);
        };
        const onOpen = () => {
          cleanup();
          resolve(stream);
        };
        const onError = () => {
          cleanup();
          stream.destroy();
          resolve(null);
        };
        stream.once("open", onOpen);
        stream.once("error", onError);
      });
    },

    async mkdir(absPath) {
      try {
        await call<void>((callback) => sftp.mkdir(absPath, callback));
      } catch (error) {
        throw friendlySftpError(`mkdir ${absPath}`, error);
      }
    },

    async delete(absPath) {
      let stats: Stats;
      try {
        stats = await lstatP(absPath);
      } catch (error) {
        throw friendlySftpError(`delete ${absPath}`, error);
      }
      if (stats.isDirectory()) {
        let entries: ReadDirEntry[];
        try {
          entries = await readdirP(absPath);
        } catch (error) {
          throw friendlySftpError(`delete ${absPath}`, error);
        }
        for (const { filename } of entries) {
          if (filename === "." || filename === "..") continue;
          await this.delete(`${absPath}/${filename}`);
        }
        try {
          await call<void>((callback) => sftp.rmdir(absPath, callback));
        } catch (error) {
          throw friendlySftpError(`delete ${absPath}`, error);
        }
        return;
      }
      try {
        await call<void>((callback) => sftp.unlink(absPath, callback));
      } catch (error) {
        throw friendlySftpError(`delete ${absPath}`, error);
      }
    },

    async rename(from, to, replace = false) {
      try {
        if (replace) {
          try {
            await call<void>((callback) => sftp.ext_openssh_rename(from, to, callback));
            return;
          } catch (cause) {
            if (!(cause instanceof Error && cause.message === "Server does not support this extended request")) throw cause;
          }
        }
        await call<void>((callback) => sftp.rename(from, to, callback));
      } catch (error) {
        throw friendlySftpError(`rename ${from}`, error);
      }
    },

    close() {
      client.end();
    },

    onClose(callback) {
      client.once("close", callback);
    },

    async shell(cols, rows) {
      const { promise, resolve, reject } = Promise.withResolvers<ShellChannel>();
      client.shell(
        { cols, rows, term: "xterm-256color" },
        (err, stream) => {
          if (err) {
            reject(new SftpError(`Cannot open shell: ${err.message}`, { cause: err }));
            return;
          }
          const id = crypto.randomUUID();
          const dataCallbacks = new Set<(data: string) => void>();
          const closeCallbacks = new Set<() => void>();
          stream.on("data", (chunk: Buffer) => {
            const data = chunk.toString("utf8");
            for (const cb of dataCallbacks) cb(data);
          });
          stream.stderr.on("data", (chunk: Buffer) => {
            const data = chunk.toString("utf8");
            for (const cb of dataCallbacks) cb(data);
          });
          stream.on("close", () => {
            for (const cb of closeCallbacks) cb();
          });
          const channel: ShellChannel = {
            id,
            write(data: string) {
              stream.write(data);
            },
            resize(cols: number, rows: number) {
              stream.setWindow(rows, cols, 0, 0);
            },
            close() {
              stream.close();
            },
            onData(callback: (data: string) => void) {
              dataCallbacks.add(callback);
            },
            onClose(callback: () => void) {
              closeCallbacks.add(callback);
            },
          };
          resolve(channel);
        },
      );
      return promise;
    },
    async exec(command: string, options) {
      const { promise, resolve, reject } = Promise.withResolvers<{
        stdout: string;
        stderr: string;
        code: number | null;
      }>();
      let stdout = "";
      let stderr = "";
      options?.signal?.throwIfAborted();
      client.exec(command, (error, stream) => {
        if (error) {
          reject(new SftpError(`Cannot run command: ${error.message}`, { cause: error }));
          return;
        }
        let bytes = 0;
        const fail = (cause: Error) => { if (timer) clearTimeout(timer); options?.signal?.removeEventListener("abort", abort); stream.close(); reject(cause); };
        const abort = () => fail(new Error("Command aborted"));
        const timer = options?.timeoutMs === undefined ? undefined : setTimeout(() => fail(new Error("Command timed out")), options.timeoutMs);
        options?.signal?.addEventListener("abort", abort, { once: true });
        if (options?.signal?.aborted) abort();
        stream.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (options?.maxOutputBytes !== undefined && bytes > options.maxOutputBytes) { fail(new Error("Command output limit exceeded")); return; }
          stdout += chunk.toString("utf8");
        });
        stream.stderr.on("data", (chunk: Buffer) => {
          bytes += chunk.length;
          if (options?.maxOutputBytes !== undefined && bytes > options.maxOutputBytes) { fail(new Error("Command output limit exceeded")); return; }
          stderr += chunk.toString("utf8");
        });
        stream.on("close", (exitCode: number | null) => {
          if (timer) clearTimeout(timer);
          options?.signal?.removeEventListener("abort", abort);
          resolve({ stdout, stderr, code: exitCode ?? null });
        });
        stream.on("error", (error: Error) => { if (timer) clearTimeout(timer); options?.signal?.removeEventListener("abort", abort); reject(error); });
      });
      return promise;
    },
  };

}

// -- Live connection ---------------------------------------------------------

export interface MountInfo {
  name: string;
  host: string;
  user: string;
  port: number;
  root: string;
  connectedAt: number;
}

interface Mount {
  name: string;
  rootRaw: string;
  session: SftpSession;
  root: string;
  info: MountInfo;
  leases: number;
  /** Number of open shell (PTY) channels pinning the connection. */
  shellCount: number;
  idleTimer: ReturnType<typeof setTimeout> | null;
  closed: boolean;
}

type ConnectSession = (options: ConnectionOptions) => Promise<SftpSession>;

/** One open shell (PTY) channel, tracked by the manager. */
interface ShellEntry {
  channel: ShellChannel;
  mount: Mount;
  closed: boolean;
}

/** Real ssh2-backed session factory (also used by the smoke test). */
export const connectSession: ConnectSession = async (options) => {
  if (options.protocol === "ftp") return connectFtpSession(options);
  const client = await connectClient(options);
  try {
    const sftp = await openSftp(client);
    return realSession(sftp, client);
  } catch (error) {
    client.end();
    throw error;
  }
};

export type ConnectionState = "disconnected" | "connecting" | "connected" | "reconnecting";
type Control = { state: ConnectionState; generation: number; auto: boolean; fingerprint: string; promise?: Promise<Mount>; timer?: ReturnType<typeof setTimeout>; recovery?: Promise<Mount>; resolve?: (mount: Mount) => void; reject?: (error: Error) => void; attempt: number };

export interface SftpManagerOptions {
  resolveConnect?: (name: string) => Promise<{ config: SshFsConfig; connectOptions: ConnectionOptions } | null>;
  onStateChange?: (name: string, state: ConnectionState, reason?: string) => void;
  reconnectDelays?: number[];
  reconnectJitter?: number;
  /** Close a mount's connection after this many ms with no operations. 0 = never. */
  idleTimeoutMs?: number;
  log?: (line: string) => void;
  connectSession?: ConnectSession;
  /**
   * Called when a mount's transport closes without an explicit disconnect
   * (network loss / keepalive timeout), so the host can publish the new,
   * disconnected state to the UI.
   */
  onClose?: (name: string) => void;
}

/** One connection per mount, lazily opened, idle-closed, config-change aware. */
export class SftpManager {
  private readonly mounts = new Map<string, Mount>();
  private readonly controls = new Map<string, Control>();
  private readonly options: SftpManagerOptions;
  private control(name: string): Control {
    let c = this.controls.get(name);
    if (!c) { c = { state: "disconnected", generation: 0, auto: false, fingerprint: "", attempt: 0 }; this.controls.set(name, c); }
    return c;
  }
  connectionState(name: string): ConnectionState { return this.control(name).state; }
  private state(name: string, state: ConnectionState, reason?: string): void {
    const c = this.control(name);
    if (c.state === state) return;
    c.state = state;
    this.options.onStateChange?.(name, state, reason);
  }
  private fingerprint(config: SshFsConfig, options: ConnectionOptions): string {
    return createHash("sha256").update(JSON.stringify([options.protocol, config.host, config.port, config.user, config.root, config.keyPath, options.host, options.port, options.username, options.password, options.passphrase, options.privateKey, options.agent])).digest("hex");
  }
  /** Invalidate a connection if its connection settings or credentials changed. */
  reconcile(name: string, config: SshFsConfig | null, options?: ConnectionOptions): void {
    const c = this.controls.get(name);
    if (c && (!config || !options || c.fingerprint !== this.fingerprint(config, options))) void this.disconnect(name);
  }
  trackedNames(): string[] { return [...this.controls.keys()]; }
  private cancel(name: string, reason: string): boolean {
    const c = this.control(name); const active = c.state !== "disconnected";
    c.generation++; c.auto = false; c.attempt = 0;
    if (c.timer) clearTimeout(c.timer);
    c.timer = undefined; c.promise = undefined;
    c.reject?.(new SftpError(`Connection ${name} cancelled: ${reason}`));
    c.recovery = undefined; c.resolve = undefined; c.reject = undefined;
    const mount = this.mounts.get(name); if (mount && !mount.closed) this.closeMount(mount, reason);
    this.state(name, "disconnected", reason);
    this.controls.delete(name);
    return active;
  }
  private recover(name: string): void {
    const c = this.control(name);
    if (!c.auto || !this.options.resolveConnect) { this.cancel(name, "lost"); return; }
    if (c.recovery) return;
    const gen = c.generation;
    c.recovery = new Promise<Mount>((resolve, reject) => { c.resolve = resolve; c.reject = reject; });
    void c.recovery.catch(() => undefined);
    this.state(name, "reconnecting", "lost");
    const schedule = () => {
      const delays = this.options.reconnectDelays ?? [1000, 2000, 5000, 10000, 30000];
      const delay = delays[Math.min(c.attempt++, delays.length - 1)] ?? 30000;
      const jitter = this.options.reconnectJitter ?? 0.15;
      c.timer = setTimeout(() => { void attempt(); }, Math.max(0, delay * (1 + (Math.random() * 2 - 1) * jitter)));
    };
    const attempt = async () => {
      if (c.generation !== gen) return;
      try {
        const fresh = await this.options.resolveConnect!(name);
        if (c.generation !== gen) return;
        if (!fresh) { this.cancel(name, "config removed"); return; }
        if (this.fingerprint(fresh.config, fresh.connectOptions) !== c.fingerprint) { this.cancel(name, "config changed"); return; }
        const mount = await this.ensureConnected(name, fresh.config, fresh.connectOptions, true);
        if (c.generation !== gen) return;
        c.resolve?.(mount); c.recovery = undefined; c.resolve = undefined; c.reject = undefined; c.attempt = 0;
      } catch { if (c.generation === gen) schedule(); }
    };
    schedule();
  }
  private idleTimeoutMs: number;
  private readonly shells = new Map<string, ShellEntry>();
  private readonly log: (line: string) => void;
  private readonly connectSession: ConnectSession;
  private readonly onClose: ((name: string) => void) | undefined;

  constructor(options: SftpManagerOptions = {}) {
    this.options = options;
    this.idleTimeoutMs = options.idleTimeoutMs ?? 0;
    this.log = options.log ?? (() => undefined);
    this.connectSession = options.connectSession ?? connectSession;
    this.onClose = options.onClose;
  }

  resolvedRoot(name: string): string | undefined {
    const mount = this.mounts.get(name);
    return mount?.closed === false ? mount.root : undefined;
  }

  isConnected(name: string): boolean {
    const mount = this.mounts.get(name);
    return mount !== undefined && !mount.closed;
  }

  /** Change the idle-close timeout (0 = never close idle connections). */
  setIdleTimeoutMs(ms: number): void {
    this.idleTimeoutMs = Math.max(0, ms);
    for (const mount of this.mounts.values()) {
      this.cancelIdleClose(mount);
      if (ms > 0) this.scheduleIdleClose(mount);
    }
  }

  connectedNames(): string[] {
    return [...this.mounts.values()].filter((mount) => !mount.closed).map((mount) => mount.name);
  }

  /** Open (or reuse) the mount's connection and run one operation against it. */
  async withSession<T>(
    name: string,
    config: SshFsConfig,
    connectOptions: ConnectionOptions,
    fn: (session: SftpSession, root: string) => Promise<T>,
    options: { retry?: "read" } = {},
  ): Promise<T> {
    const lease = await this.lease(name, config, connectOptions);
    try {
      return await fn(lease.session, lease.root);
    } catch (error) {
      // An operation that fails because the transport died must not leave the
      // dead mount mounted as "connected": invalidate it so the next call
      // reconnects, and tell the host so the UI can drop to disconnected.
      if (isTransportError(error)) {
        this.invalidate(name, "transport error", lease.session);
        lease.release();
        const recovery = this.control(name).recovery;
        if (options.retry === "read" && !recovery && this.isConnected(name) && this.mounts.get(name)?.session !== lease.session) {
          return this.withSession(name, config, connectOptions, fn);
        }
        if (options.retry === "read" && recovery) {
          let timeout: ReturnType<typeof setTimeout> | undefined;
          try {
            await Promise.race([recovery, new Promise<never>((_, reject) => { timeout = setTimeout(() => reject(new SftpError("Reconnect timed out")), 60_000); })]);
          } finally { if (timeout) clearTimeout(timeout); }
          return this.withSession(name, config, connectOptions, fn);
        }
      }
      throw error;
    } finally {
      lease.release();
    }
  }

  /**
   * Close a mount because its transport is gone. Idempotent, and notifies the
   * host only when a live mount was actually torn down.
   */
  private invalidate(name: string, reason: string, session?: SftpSession): void {
    const mount = this.mounts.get(name);
    if (mount === undefined || mount.closed || (session && mount.session !== session)) return;
    this.closeMount(mount, reason);
    this.onClose?.(name);
    this.recover(name);
  }

  /**
   * Hold the mount open across work that outlives the call that started it
   * (a streamed download). The caller must call `release` when the stream
   * finishes or is aborted; the idle timer cannot close the mount until then.
   */
  async lease(
    name: string,
    config: SshFsConfig,
    connectOptions: ConnectionOptions,
  ): Promise<{ session: SftpSession; root: string; release(): void }> {
    const mount = await this.ensureConnected(name, config, connectOptions);
    mount.leases += 1;
    this.cancelIdleClose(mount);
    let released = false;
    return {
      session: mount.session,
      root: mount.root,
      release: () => {
        if (released) return;
        released = true;
        mount.leases -= 1;
        this.scheduleIdleClose(mount);
      },
    };
  }

  private async ensureConnected(name: string, config: SshFsConfig, connectOptions: ConnectionOptions, reconnect = false, auto = true): Promise<Mount> {
    const c = this.control(name);
    const fingerprint = this.fingerprint(config, connectOptions);
    if (c.fingerprint && c.fingerprint !== fingerprint) { this.cancel(name, "config changed"); this.controls.set(name, c); }
    c.fingerprint = fingerprint;
    if (auto) c.auto = true;
    const existing = this.mounts.get(name);
    if (existing && !existing.closed) return existing;
    if (!reconnect && c.recovery) return c.recovery;
    if (c.promise) return c.promise;
    const gen = c.generation;
    if (!reconnect) this.state(name, "connecting");
    let promise!: Promise<Mount>;
    promise = (async () => {
      try {
        const mount = await this.open(name, config, connectOptions);
        if (c.generation !== gen) { this.closeMount(mount, "cancelled"); throw new SftpError("Connection cancelled"); }
        this.mounts.set(name, mount);
        this.state(name, "connected");
        this.scheduleIdleClose(mount);
        void this.log(`connected ${name} (${connectOptions.username}@${connectOptions.host}:${connectOptions.port})`);
        return mount;
      } catch (error) {
        if (c.generation === gen && !reconnect) { c.auto = false; this.state(name, "disconnected"); }
        throw error;
      } finally { if (c.promise === promise) c.promise = undefined; if (!c.auto && !this.isConnected(name) && this.controls.get(name) === c) this.controls.delete(name); }
    })();
    c.promise = promise;
    return promise;
  }

  private async open(
    name: string,
    config: SshFsConfig,
    connectOptions: ConnectionOptions,
  ): Promise<Mount> {
    let session: SftpSession;
    try {
      session = await this.connectSession(connectOptions);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new SftpError(
        `Connection to ${connectOptions.username}@${connectOptions.host} failed: ${message}`,
        { cause: error },
      );
    }
    let root: string;
    try {
      root = await session.expandHome(config.root ?? "/");
    } catch (error) {
      try { session.close(); } catch { /* preserve the expansion error */ }
      throw error;
    }
    const mount: Mount = {
      name,
      rootRaw: config.root ?? "/",
      session,
      root,
      info: {
        name,
        host: connectOptions.host ?? "",
        user: connectOptions.username ?? "",
        port: connectOptions.port ?? 22,
        root,
        connectedAt: Date.now(),
      },
      leases: 0,
      shellCount: 0,
      idleTimer: null,
      closed: false,
    };
    // A transport that closes on its own (Wi-Fi drop, keepalive timeout, server
    // restart) marks the mount closed immediately and tells the host, instead
    // of leaving a zombie that still reads as connected. Deliberate closes set
    // `closed` first, so this callback is a no-op for them.
    session.onClose?.(() => {
      if (mount.closed) return;
      this.invalidate(name, "connection lost", session);
    });
    return mount;
  }

  /** Reconnect a mount and return the fresh mount's identity (CLI/UI connect). */
  async connect(
    name: string,
    config: SshFsConfig,
    connectOptions: ConnectionOptions,
    options: { autoReconnect?: boolean } = {},
  ): Promise<MountInfo> {
    const mount = await this.ensureConnected(name, config, connectOptions, false, options.autoReconnect !== false);
    return mount.info;
  }

  /** Close the connection for one mount. Returns whether it was open. */
  async disconnect(name: string): Promise<boolean> {
    return this.cancel(name, "disconnect");
  }

  /**
   * Open a PTY shell on a mount. Reuses the existing SSH connection (or
   * opens one). The caller is responsible for resolving paths and sending
   * `cd <path>` via the returned channel's `write` method before publishing
   * the session ID to the frontend.
   */
  async openShell(
    name: string,
    config: SshFsConfig,
    connectOptions: ConnectionOptions,
    cols: number,
    rows: number,
  ): Promise<{ channel: ShellChannel; root: string }> {
    const mount = await this.ensureConnected(name, config, connectOptions);
    mount.shellCount += 1;
    this.cancelIdleClose(mount);
    const channel = await mount.session.shell(cols, rows);
    const entry: ShellEntry = { channel, mount, closed: false };
    this.shells.set(channel.id, entry);
    channel.onClose(() => {
      if (entry.closed) return;
      entry.closed = true;
      this.shells.delete(channel.id);
      mount.shellCount = Math.max(0, mount.shellCount - 1);
      this.scheduleIdleClose(mount);
    });
    return { channel, root: mount.root };
  }

  /** Write data (keystrokes) to an open shell session. */
  shellWrite(sessionId: string, data: string): void {
    const entry = this.shells.get(sessionId);
    if (entry === undefined || entry.closed) {
      throw new SftpError(`Shell session not found: ${sessionId}`);
    }
    entry.channel.write(data);
  }

  /** Resize the PTY of an open shell session. */
  shellResize(sessionId: string, cols: number, rows: number): void {
    const entry = this.shells.get(sessionId);
    if (entry === undefined || entry.closed) {
      throw new SftpError(`Shell session not found: ${sessionId}`);
    }
    entry.channel.resize(cols, rows);
  }

  /** Close a shell session, releasing its lease on the mount. */
  shellClose(sessionId: string): boolean {
    const entry = this.shells.get(sessionId);
    if (entry === undefined || entry.closed) return false;
    entry.closed = true;
    entry.channel.close();
    this.shells.delete(sessionId);
    entry.mount.shellCount = Math.max(0, entry.mount.shellCount - 1);
    this.scheduleIdleClose(entry.mount);
    void this.log(`closed shell ${sessionId}`);
    return true;
  }

  closeAll(): void {
    for (const name of this.controls.keys()) this.cancel(name, "shutdown");
    for (const entry of this.shells.values()) {
      if (!entry.closed) entry.channel.close();
    }
    this.shells.clear();
    for (const mount of this.mounts.values()) {
      if (!mount.closed) this.closeMount(mount, "shutdown");
    }
  }

  private scheduleIdleClose(mount: Mount): void {
    if (mount.leases > 0 || mount.closed || this.idleTimeoutMs <= 0 || mount.shellCount > 0) return;
    mount.idleTimer = setTimeout(() => {
      if (mount.leases === 0 && !mount.closed) this.cancel(mount.name, "idle");
    }, this.idleTimeoutMs);
  }

  private cancelIdleClose(mount: Mount): void {
    if (mount.idleTimer !== null) {
      clearTimeout(mount.idleTimer);
      mount.idleTimer = null;
    }
  }

  private closeMount(mount: Mount, reason: string): void {
    if (mount.closed) return;
    mount.closed = true;
    this.cancelIdleClose(mount);
    // Close any open shell channels for this mount before tearing down the SSH transport.
    for (const [id, entry] of this.shells) {
      if (entry.mount === mount && !entry.closed) {
        entry.closed = true;
        entry.channel.close();
        this.shells.delete(id);
      }
    }
    mount.shellCount = 0;
    try {
      mount.session.close();
    } catch (error) {
      void this.log(
        `close ${mount.name} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    void this.log(`closed ${mount.name} (${reason})`);
  }
}
