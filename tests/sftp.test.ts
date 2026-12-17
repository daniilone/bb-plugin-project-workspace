// SftpManager lifecycle + realSession behavior against an in-memory SFTP
// implementation (no real SSH needed).
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isTransportError, realSession, SftpError, SftpManager } from "../lib/sftp";
import type { SftpManagerOptions, SftpSession } from "../lib/sftp";

// -- Memory SFTP wrapper mimicking ssh2's SFTPWrapper callback API -----------

interface MemFile {
  data: Buffer;
  mode: number;
  mtime: number;
}

class MemorySftp {
  files = new Map<string, MemFile>(); // absolute path -> entry
  private nextHandle = 1;
  private handles = new Map<number, { path: string; append: boolean }>();

  seed(path: string, data: string, mode = 0o100644): void {
    this.files.set(path, { data: Buffer.from(data, "utf8"), mode, mtime: 1_700_000_000 });
  }

  private isDirPath(path: string): boolean {
    if (path === "/") return this.files.size > 0;
    const prefix = `${path}/`;
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) return true;
    }
    return false;
  }

  private attrs(path: string) {
    const file = this.files.get(path);
    const isDir = file === undefined && this.isDirPath(path);
    return {
      mode: file?.mode ?? (isDir ? 0o040755 : 0),
      size: file?.data.length ?? 0,
      mtime: file?.mtime ?? 0,
      isDirectory: () => isDir,
    };
  }

  readdir(path: string, cb: (err: Error | null, list?: { filename: string; attrs: unknown }[]) => void): void {
    if (!this.isDirPath(path)) {
      cb(Object.assign(new Error("ENOENT"), { code: 2 }));
      return;
    }
    const prefix = path === "/" ? "/" : `${path}/`;
    const names = new Set<string>();
    for (const key of this.files.keys()) {
      if (key.startsWith(prefix)) {
        const name = key.slice(prefix.length).split("/")[0];
        if (name !== "") names.add(name);
      }
    }
    cb(null, [...names].map((filename) => ({ filename, attrs: this.attrs(`${prefix}${filename}`) })));
  }

  lstat(path: string, cb: (err: Error | null, attrs?: unknown) => void): void {
    if (this.files.get(path) === undefined && !this.isDirPath(path)) {
      cb(Object.assign(new Error("ENOENT"), { code: 2 }));
      return;
    }
    cb(null, this.attrs(path));
  }

  readFile(path: string, cb: (err: Error | null, data?: Buffer) => void): void {
    const file = this.files.get(path);
    if (file === undefined) {
      cb(Object.assign(new Error("ENOENT"), { code: 2 }));
      return;
    }
    cb(null, Buffer.from(file.data));
  }

  open(
    path: string,
    flags: string | number,
    attrs: { mode?: number } | ((err: Error | null, handle?: Buffer) => void),
    maybeCb?: (err: Error | null, handle?: Buffer) => void,
  ): void {
    let cb = maybeCb;
    let mode = 0o644;
    if (typeof attrs === "function") {
      cb = attrs;
    } else if (attrs !== null && typeof attrs === "object") {
      mode = attrs.mode ?? 0o644;
    }
    const callback = cb ?? (() => undefined);
    // Model real flag parsing: ssh2 forwards NUMBERS as raw SSH_FXF bits, so
    // a mode like 0644 (420) has no WRITE|TRUNC bit set and real servers
    // reject it (or open read-only). String flags are the correct API.
    const WRITE = 2;
    const TRUNC = 16;
    const flagString = typeof flags === "string" ? flags : null;
    const writable =
      flagString === "w" ||
      flagString === "wx" ||
      flagString === "a" ||
      flagString === "r+" ||
      (typeof flags === "number" && (flags & (WRITE | TRUNC)) !== 0);
    if (flagString !== null && flagString !== "r" && !writable) {
      callback(new Error(`unsupported flags: ${flags}`));
      return;
    }
    if (!writable && typeof flags === "number") {
      callback(Object.assign(new Error("EINVAL"), { code: 4 }));
      return;
    }
    // An existing file keeps its mode; a brand-new file takes the requested mode.
    if (!this.files.has(path)) {
      this.files.set(path, { data: Buffer.alloc(0), mode: 0o100000 | (mode & 0o777), mtime: 0 });
    } else if (flagString === "wx") {
      callback(Object.assign(new Error("Already exists"), { code: 4 }));
      return;
    } else if (flagString === "w") {
      const existing = this.files.get(path)!;
      existing.data = Buffer.alloc(0);
    }
    const id = this.nextHandle++;
    this.handles.set(id, { path, append: flagString === "a" });
    callback(null, Buffer.from(String(id)));
  }

  write(
    handle: Buffer,
    data: Buffer,
    off: number,
    length: number,
    position: number,
    cb: (err: Error | null) => void,
  ): void {
    const entry = this.handles.get(Number(handle.toString()));
    const file = entry === undefined ? undefined : this.files.get(entry.path);
    if (file === undefined || entry === undefined) {
      cb(new Error("EINVAL"));
      return;
    }
    const chunk = Buffer.from(data.subarray(off, off + length));
    const at = entry.append ? file.data.length : position;
    if (at + chunk.length > file.data.length) {
      const grown = Buffer.alloc(at + chunk.length);
      file.data.copy(grown);
      file.data = grown;
    }
    chunk.copy(file.data, at);
    file.mtime = 1_700_000_001;
    cb(null);
  }

  close(handle: Buffer, cb: (err: Error | null) => void): void {
    this.handles.delete(Number(handle.toString()));
    cb(null);
  }

  unlink(path: string, cb: (err: Error | null) => void): void {
    if (this.files.delete(path)) cb(null);
    else cb(Object.assign(new Error("ENOENT"), { code: 2 }));
  }

  rmdir(path: string, cb: (err: Error | null) => void): void {
    const prefix = `${path}/`;
    const hasChildren = [...this.files.keys()].some((key) => key.startsWith(prefix));
    if (hasChildren) {
      cb(new Error("ENOTEMPTY"));
      return;
    }
    cb(null);
  }

  rename(from: string, to: string, cb: (err: Error | null) => void): void {
    const file = this.files.get(from);
    if (file === undefined) {
      cb(Object.assign(new Error("ENOENT"), { code: 2 }));
      return;
    }
    this.files.delete(from);
    this.files.set(to, file);
    cb(null);
  }
}

function memorySession(): SftpSession {
  const sftp = new MemorySftp();
  const client = { exec: () => { throw new Error("expandHome not used here"); } } as never;
  return realSession(sftp as never, client);
}

function fakeSession(calls: string[]): SftpSession {
  return {
    expandHome: async (root) => root,
    listDir: async () => {
      calls.push("listDir");
      return [];
    },
    readFile: async () => ({ buffer: Buffer.from("x"), size: 1, mtimeMs: 1, mode: 0o100644 }),
    writeFile: async () => ({ size: 1, mtimeMs: 1 }),
    writeChunk: async () => ({ size: 1, mtimeMs: 1 }),
    stat: async () => ({ kind: "file", size: 1, mtimeMs: 1 }),
    createReadStream: () => Readable.from([Buffer.from("x")]),
    openReadStream: async () => Readable.from([Buffer.from("x")]),
    mkdir: async () => undefined,
    delete: async () => undefined,
    rename: async () => undefined,
    exec: async () => ({ stdout: "", stderr: "", code: 0 }),
    close: () => undefined,
    shell: async () => ({
      id: "fake-shell",
      write: () => undefined,
      resize: () => undefined,
      close: () => undefined,
      onData: () => undefined,
      onClose: () => undefined,
    }),
  };
}

// -- Manager lifecycle --------------------------------------------------------

describe("SftpManager", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function createManager(options: SftpManagerOptions = {}) {
    const calls: string[] = [];
    let connects = 0;
    return {
      calls,
      connects: () => connects,
      manager: new SftpManager({
        connectSession: async () => {
          connects += 1;
          return fakeSession(calls);
        },
        ...options,
      }),
    };
  }

  it("cleans temporary controls and hashes credentials", async () => {
    const { manager } = createManager();
    const cfg = { name: "__config_test_1", host: "host" };
    await manager.connect(cfg.name, cfg, { password: "secret-password", passphrase: "secret-phrase", privateKey: "secret-key" }, { autoReconnect: false });
    expect(JSON.stringify([...((manager as any).controls as Map<string, unknown>).values()])).not.toMatch(/secret-password|secret-phrase|secret-key/);
    await manager.disconnect(cfg.name);
    expect(manager.trackedNames()).not.toContain(cfg.name);
    const broken = new SftpManager({ connectSession: async () => { throw new Error("failed"); } });
    await expect(broken.connect(cfg.name, cfg, {}, { autoReconnect: false })).rejects.toThrow();
    expect(broken.trackedNames()).not.toContain(cfg.name);
  });

  it("deduplicates concurrent connections and closes a late result after disconnect", async () => {
    const gate = Promise.withResolvers<SftpSession>();
    const close = vi.fn();
    const factory = vi.fn(() => gate.promise);
    const mgr = new SftpManager({ connectSession: factory });
    const cfg = { name: "dev", host: "host" };
    const a = mgr.connect("dev", cfg, {});
    const b = mgr.connect("dev", cfg, {});
    const results = Promise.allSettled([a, b]);
    expect(factory).toHaveBeenCalledTimes(1);
    await mgr.disconnect("dev");
    gate.resolve({ ...fakeSession([]), close });
    expect((await results).map((r) => r.status)).toEqual(["rejected", "rejected"]);
    expect(close).toHaveBeenCalledOnce();
    expect(mgr.connectionState("dev")).toBe("disconnected");
  });

  it("reconnects with backoff, refreshes config and retries a read only once", async () => {
    let fire = () => {};
    const cfg = { name: "dev", host: "host" };
    const resolveConnect = vi.fn(async () => ({ config: cfg, connectOptions: {} }));
    let calls = 0;
    const factory = vi.fn(async () => {
      calls++;
      if (calls === 2 || calls === 3) throw new Error("offline");
      return { ...fakeSession([]), onClose: (cb: () => void) => { fire = cb; } };
    });
    const mgr = new SftpManager({ connectSession: factory, resolveConnect, reconnectJitter: 0 });
    await mgr.connect("dev", cfg, {});
    const op = vi.fn().mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce("ok");
    const pending = mgr.withSession("dev", cfg, {}, op, { retry: "read" });
    await vi.advanceTimersByTimeAsync(0);
    expect(mgr.connectionState("dev")).toBe("reconnecting");
    await vi.advanceTimersByTimeAsync(999); expect(factory).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1); expect(factory).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(2000); expect(factory).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toBe("ok");
    expect(op).toHaveBeenCalledTimes(2);
    expect(resolveConnect).toHaveBeenCalledTimes(3);
    expect(mgr.connectionState("dev")).toBe("connected");
    fire();
    mgr.closeAll();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(factory).toHaveBeenCalledTimes(4);
  });

  it("does not retry writes and cancels scheduled reconnect on disconnect or config change", async () => {
    const cfg = { name: "dev", host: "host" };
    const factory = vi.fn(async () => fakeSession([]));
    const mgr = new SftpManager({ connectSession: factory, resolveConnect: async () => ({ config: cfg, connectOptions: {} }), reconnectJitter: 0 });
    await mgr.connect("dev", cfg, {});
    const write = vi.fn(async () => { throw new Error("ECONNRESET"); });
    await expect(mgr.withSession("dev", cfg, {}, write)).rejects.toThrow("ECONNRESET");
    expect(write).toHaveBeenCalledOnce();
    mgr.reconcile("dev", { ...cfg, host: "new" }, {});
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory).toHaveBeenCalledTimes(1);
    await mgr.connect("dev", cfg, {});
    await expect(mgr.withSession("dev", cfg, {}, write)).rejects.toThrow();
    await mgr.disconnect("dev");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(factory).toHaveBeenCalledTimes(2);
  });

  it("idle close clears reconnect intent", async () => {
    let fire = () => {};
    const cfg = { name: "dev", host: "host" };
    const factory = vi.fn(async () => ({ ...fakeSession([]), onClose: (cb: () => void) => { fire = cb; } }));
    const mgr = new SftpManager({ idleTimeoutMs: 100, connectSession: factory, resolveConnect: async () => ({ config: cfg, connectOptions: {} }), reconnectJitter: 0 });
    await mgr.connect("dev", cfg, {});
    await vi.advanceTimersByTimeAsync(100);
    expect(mgr.connectionState("dev")).toBe("disconnected");
    fire();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(factory).toHaveBeenCalledOnce();
  });

  it("closes the socket if home expansion fails", async () => {
    const close = vi.fn();
    const mgr = new SftpManager({ connectSession: async () => ({ ...fakeSession([]), close, expandHome: async () => { throw new Error("bad HOME"); } }) });
    await expect(mgr.connect("dev", { name: "dev", host: "host", root: "~" }, {})).rejects.toThrow("bad HOME");
    expect(close).toHaveBeenCalledOnce();
  });

  it("reuses one connection and reopens when the root changes", async () => {
    const { calls, connects, manager: mgr } = createManager();
    const cfg = { name: "dev", host: "user@host", root: "/" };
    await mgr.withSession("dev", cfg, {}, (session) => session.listDir("/"));
    await mgr.withSession("dev", cfg, {}, (session) => session.listDir("/"));
    expect(connects()).toBe(1);
    expect(calls).toEqual(["listDir", "listDir"]);

    await mgr.withSession("dev", { ...cfg, root: "/other" }, {}, (session) => session.listDir("/"));
    expect(connects()).toBe(2);
    mgr.closeAll();
  });

  it("expands ~ roots once per connection and reuses them", async () => {
    let expands = 0;
    const sessions = new SftpManager({
      connectSession: async () => ({
        ...fakeSession([]),
        expandHome: async (root) => {
          expands += 1;
          return root === "~" ? "/home/me" : root;
        },
      }),
    });
    const cfg = { name: "dev", host: "user@host", root: "~" };
    await sessions.withSession("dev", cfg, {}, () => Promise.resolve());
    await sessions.withSession("dev", cfg, {}, () => Promise.resolve());
    expect(expands).toBe(1);
    sessions.closeAll();
  });

  it("closes idle connections after the timeout but never leased work", async () => {
    const { manager: mgr } = createManager({ idleTimeoutMs: 30_000 });
    const cfg = { name: "dev", host: "user@host", root: "/" };
    await mgr.withSession("dev", cfg, {}, () => Promise.resolve());
    expect(mgr.isConnected("dev")).toBe(true);

    const { promise: gate, resolve: release } = Promise.withResolvers<void>();
    const op = mgr.withSession("dev", cfg, {}, async () => {
      await gate;
      return undefined;
    });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mgr.isConnected("dev")).toBe(true); // lease protects the session
    release();
    await op;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(mgr.isConnected("dev")).toBe(false);
    mgr.closeAll();
  });

  it("disconnect, reconnect, and closeAll are idempotent", async () => {
    const { manager: mgr } = createManager();
    const cfg = { name: "dev", host: "user@host", root: "/" };
    await mgr.connect("dev", cfg, {});
    expect(mgr.isConnected("dev")).toBe(true);
    expect(await mgr.disconnect("dev")).toBe(true);
    expect(await mgr.disconnect("dev")).toBe(false);
    await mgr.connect("a", cfg, {});
    await mgr.connect("b", { ...cfg, name: "b" }, {});
    mgr.closeAll();
    expect(mgr.connectedNames()).toEqual([]);
  });

  it("reports connection failures with host context", async () => {
    const broken = new SftpManager({
      connectSession: async () => {
        throw new Error("timed out");
      },
    });
    await expect(broken.connect("dev", { name: "dev", host: "h" }, { username: "u", host: "h" })).rejects.toThrow(
      /Connection to u@h failed: timed out/,
    );
    expect(broken.isConnected("dev")).toBe(false);
  });

  it("marks a mount disconnected when its transport closes on its own", async () => {
    let fire: (() => void) | undefined;
    const closedNames: string[] = [];
    const session: SftpSession = {
      ...fakeSession([]),
      onClose: (callback) => {
        fire = callback;
      },
    };
    const mgr = new SftpManager({
      connectSession: async () => session,
      onClose: (name) => closedNames.push(name),
    });
    const cfg = { name: "dev", host: "user@host", root: "/" };
    await mgr.withSession("dev", cfg, {}, () => Promise.resolve());
    expect(mgr.isConnected("dev")).toBe(true);

    fire?.(); // simulated Wi-Fi drop / keepalive timeout
    expect(mgr.isConnected("dev")).toBe(false);
    expect(closedNames).toEqual(["dev"]);

    // A later explicit disconnect must not notify twice.
    expect(await mgr.disconnect("dev")).toBe(false);
    expect(closedNames).toEqual(["dev"]);
    mgr.closeAll();
  });

  it("invalidates the mount when an operation fails on a dead transport", async () => {
    const closedNames: string[] = [];
    let dead = false;
    const mgr = new SftpManager({
      connectSession: async () => ({
        ...fakeSession([]),
        listDir: async () => {
          if (dead) throw Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
          return [];
        },
      }),
      onClose: (name) => closedNames.push(name),
    });
    const cfg = { name: "dev", host: "user@host", root: "/" };
    await mgr.withSession("dev", cfg, {}, (session) => session.listDir("/"));
    expect(mgr.isConnected("dev")).toBe(true);

    dead = true;
    await expect(
      mgr.withSession("dev", cfg, {}, (session) => session.listDir("/")),
    ).rejects.toThrow(/ECONNRESET/);
    expect(mgr.isConnected("dev")).toBe(false);
    expect(closedNames).toEqual(["dev"]);
    mgr.closeAll();
  });
});

// -- transport error classification -------------------------------------------

describe("isTransportError", () => {
  it("recognizes dead-transport failures and ignores remote rejections", () => {
    expect(isTransportError(new Error("read ECONNRESET"))).toBe(true);
    expect(isTransportError(new Error("Client is not connected"))).toBe(true);
    expect(isTransportError(Object.assign(new Error("x"), { code: "ETIMEDOUT" }))).toBe(true);
    expect(
      isTransportError(
        new SftpError("list /srv: permission denied", {
          cause: Object.assign(new Error("denied"), { code: 3 }),
        }),
      ),
    ).toBe(false);
    expect(isTransportError(Object.assign(new Error("not found"), { code: 2 }))).toBe(false);
    expect(isTransportError("something odd")).toBe(false);
  });
});

// -- realSession ops ----------------------------------------------------------

describe("realSession", () => {
  it("lists dirs first with kinds, skipping dot entries", async () => {
    const sftp = new MemorySftp();
    sftp.seed("/srv/a.txt", "a");
    sftp.seed("/srv/.hidden", "h");
    sftp.seed("/srv/src/x.js", "x");
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    const entries = await session.listDir("/srv");
    expect(entries.map((entry) => [entry.name, entry.kind])).toEqual([
      ["src", "dir"],
      [".hidden", "file"],
      ["a.txt", "file"],
    ]);
    const a = entries.find((entry) => entry.name === "a.txt");
    expect(a?.size).toBe(1);
    expect(a?.mtimeMs).toBe(1_700_000_000 * 1000);
  });

  it("refuses oversized and directory reads", async () => {
    const sftp = new MemorySftp();
    sftp.seed("/big.txt", "x".repeat(100));
    sftp.seed("/d/file.txt", "y");
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    await expect(session.readFile("/big.txt", 10)).rejects.toThrow(/max 10/);
    await expect(session.readFile("/d", 1000)).rejects.toThrow(/is a directory/);
  });

  it("writes preserving the existing mode", async () => {
    const sftp = new MemorySftp();
    sftp.seed("/doc.txt", "old", 0o100600);
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    const result = await session.writeFile("/doc.txt", Buffer.from("new content"));
    expect(result.size).toBe(11);
    expect(sftp.files.get("/doc.txt")?.data.toString()).toBe("new content");
    expect(sftp.files.get("/doc.txt")?.mode).toBe(0o100600);
  });

  it("overwrites plain 0644 files with real write flags (regression)", async () => {
    // The flags arg must be the string "w" + attrs mode, never the numeric
    // mode: ssh2 forwards numbers as SSH_FXF bits, so 0644 (420) opens fail
    // on real servers with "not found" / empty files.
    const sftp = new MemorySftp();
    sftp.seed("/config.xml", "old data", 0o100644);
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    const result = await session.writeFile("/config.xml", Buffer.from("<new/>"));
    expect(result.size).toBe(6);
    expect(sftp.files.get("/config.xml")?.data.toString()).toBe("<new/>");
    expect(sftp.files.get("/config.xml")?.mode).toBe(0o100644);
  });

  it("creates new files with a default mode", async () => {
    const sftp = new MemorySftp();
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    await session.writeFile("/fresh.txt", Buffer.from("hi"));
    expect(sftp.files.get("/fresh.txt")?.mode).toBe(0o100644);
  });

  it("writes upload chunks at their offsets, truncating only the first", async () => {
    const sftp = new MemorySftp();
    sftp.seed("/doc.txt", "stale content", 0o100640);
    const session = realSession(sftp as never, { exec: () => undefined } as never);

    await session.writeChunk("/doc.txt", Buffer.from("hello "), 0, true);
    await session.writeChunk("/doc.txt", Buffer.from("world"), 6, false);
    expect(sftp.files.get("/doc.txt")?.data.toString()).toBe("hello world");
    expect(sftp.files.get("/doc.txt")?.mode).toBe(0o100640);

    // An empty first chunk creates an empty file.
    await session.writeChunk("/empty.txt", Buffer.alloc(0), 0, true);
    expect(sftp.files.get("/empty.txt")?.data.length).toBe(0);
    expect(sftp.files.get("/empty.txt")?.mode).toBe(0o100644);
  });

  it("exclusively creates a local-panel upload without replacing existing files", async () => {
    const sftp = new MemorySftp();
    const session = realSession(sftp as never, { exec: () => undefined } as never);

    const first = session.writeChunk("/copy.txt", Buffer.from("first"), 0, true, true);
    const second = session.writeChunk("/copy.txt", Buffer.from("second"), 0, true, true);
    const results = await Promise.allSettled([first, second]);
    expect(results.map((result) => result.status)).toEqual(["fulfilled", "rejected"]);
    expect(sftp.files.get("/copy.txt")?.data.toString()).toBe("first");
  });

  it("deletes recursively and renames", async () => {
    const sftp = new MemorySftp();
    sftp.seed("/tree/a.txt", "a");
    sftp.seed("/tree/sub/b.txt", "b");
    const session = realSession(sftp as never, { exec: () => undefined } as never);
    await session.delete("/tree");
    expect([...sftp.files.keys()]).toEqual([]);

    sftp.seed("/old.txt", "o");
    await session.rename("/old.txt", "/new.txt");
    expect(sftp.files.has("/old.txt")).toBe(false);
    expect(sftp.files.has("/new.txt")).toBe(true);
  });

  it("maps missing files to a friendly error and throws SftpError", async () => {
    const session = memorySession();
    await expect(session.readFile("/missing", 1000)).rejects.toThrow(/not found/);
    await expect(session.listDir("/missing")).rejects.toThrow(/not found/);
    await expect(session.delete("/missing")).rejects.toThrow(/not found/);
    await expect(session.readFile("/missing", 1000)).rejects.toBeInstanceOf(SftpError);
  });
});